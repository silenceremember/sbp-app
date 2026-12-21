use sha2::{Digest, Sha256};
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

async fn subscription_server<F, Fut>(handler: F) -> (String, String, tokio::task::JoinHandle<()>)
where
    F: Fn(String) -> Fut + Send + Sync + 'static,
    Fut: std::future::Future<Output = String> + Send,
{
    let cert = rcgen::generate_simple_self_signed(vec!["localhost".into()]).unwrap();
    let pin = format!("{:x}", Sha256::digest(cert.cert.der()));
    let tls = rustls::ServerConfig::builder_with_provider(Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .unwrap()
    .with_no_client_auth()
    .with_single_cert(
        vec![cert.cert.der().clone()],
        rustls::pki_types::PrivateKeyDer::Pkcs8(cert.signing_key.serialize_der().into()),
    )
    .unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!(
        "https://127.0.0.1:{}",
        listener.local_addr().unwrap().port()
    );
    let reply = Arc::new(handler);
    let server = tokio::spawn(async move {
        let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(tls));
        loop {
            let (tcp, _) = listener.accept().await.unwrap();
            let acceptor = acceptor.clone();
            let reply = reply.clone();
            tokio::spawn(async move {
                let Ok(mut stream) = acceptor.accept(tcp).await else {
                    return;
                };
                let mut input = Vec::new();
                let mut byte = [0];
                while input.len() < 8192 && !input.ends_with(b"\r\n\r\n") {
                    if stream.read_exact(&mut byte).await.is_err() {
                        return;
                    };
                    input.push(byte[0]);
                }
                let message = reply(String::from_utf8(input).unwrap()).await;
                let _ = stream.write_all(message.as_bytes()).await;
                let _ = stream.shutdown().await;
            });
        }
    });
    (url, pin, server)
}

#[tokio::test]
async fn https_refresh_updates_usage_routing_and_keeps_profile_identity() {
    let response = Arc::new(Mutex::new(String::new()));
    let reply = response.clone();
    let (base, pin, server) = subscription_server(move |input| {
        assert!(!input.to_lowercase().contains("authorization:"));
        std::future::ready(reply.lock().unwrap().clone())
    })
    .await;
    let url = format!("{base}/subscription");
    let body = "vless://00000000-0000-4000-8000-000000000001@192.0.2.1:443?security=none#Node";
    let set = |used: u64, routing: &str| {
        *response.lock().unwrap() = format!(
            "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: {}\r\nprofile-title: Metadata test\r\nsubscription-userinfo: upload=10; download={used}; total=100; expire=1893456000\r\nrouting: {routing}\r\n\r\n{body}",
            body.len()
        );
    };
    set(
        20,
        r#"[{"kind":"domain_suffix","value":"example.org","action":"direct"}]"#,
    );
    let (first, profiles) = sbp_runtime::subscriptions::refresh("test", &url, &pin, None)
        .await
        .unwrap();
    assert_eq!(first.manifest.usage.download, Some(20));
    assert_eq!(first.manifest.routing[0].value, "example.org");
    set(60, r#"[{"kind":"geosite","value":"ru","action":"direct"}]"#);
    let (next, updated) =
        sbp_runtime::subscriptions::refresh("test", &url, &pin, Some(&first.manifest))
            .await
            .unwrap();
    assert_eq!(next.manifest.usage.download, Some(60));
    assert_eq!(next.manifest.routing[0].kind, "geosite");
    assert_eq!(profiles[0].id, updated[0].id);
    let mut library = sbp_core::storage::Library::default();
    library.replace_subscription(first, profiles).unwrap();
    library
        .settings
        .advanced
        .rules
        .push(sbp_core::advanced::RouteRule {
            kind: "domain".into(),
            value: "personal.test".into(),
            action: "block".into(),
            ..Default::default()
        });
    library.replace_subscription(next, updated).unwrap();
    assert_eq!(library.settings.advanced.rules[0].value, "personal.test");
    let mut settings = library.settings.clone();
    sbp_core::advanced::effective(&mut settings, library.subscriptions.first());
    assert_eq!(settings.advanced.rules[0].value, "personal.test");
    assert_eq!(settings.advanced.rules[1].value, "ru");
    set(90, "invalid-routing");
    assert!(
        sbp_runtime::subscriptions::refresh(
            "test",
            &url,
            &pin,
            Some(&library.subscriptions[0].manifest)
        )
        .await
        .is_err()
    );
    assert_eq!(library.subscriptions[0].manifest.usage.download, Some(60));
    server.abort();
}

#[tokio::test]
async fn personal_awg_assignment_updates_in_place_and_can_be_removed() {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    use serde_json::json;
    use std::sync::atomic::{AtomicU64, Ordering};

    let revision = Arc::new(AtomicU64::new(2));
    let current = revision.clone();
    let (base, pin, server) = subscription_server(move |input| {
        let version = current.load(Ordering::SeqCst);
        async move {
            let binding = 1u64 << 52;
            let profile_path = format!("/linker/client/v1/profile/{binding}/123456789012345");
            let path = input.split_whitespace().nth(1).unwrap();
            let body = if path == "/linker/client/v1/manifest" {
                let mut devices = vec![json!({
                    "binding_id":1, "device_id":1, "generation":1, "server":"Home",
                    "name":"Test", "method":"xray", "profile_path":"/linker/client/v1/profile/1/1"
                })];
                if version < 4 {
                    devices.push(json!({
                        "binding_id":binding, "device_id":123456789012345u64, "generation":version,
                        "server":"Amnezia Premium (Vienna)", "name":"Test",
                        "method":"amneziawg", "profile_path":profile_path
                    }));
                }
                json!({"schema":"linker.subscription.v1", "active":true, "name":"Test", "revision":version,
                    "expires_at":"9999-12-31T23:59:59Z","refresh_after_seconds":300, "devices":devices})
            } else if path == "/linker/client/v1/profile/1/1" {
                json!({"method":"xray","credential":"vless://00000000-0000-4000-8000-000000000001@192.0.2.1:443?security=none"})
            } else {
                assert_eq!(path, profile_path);
                let key = STANDARD.encode([version as u8;32]);
                let credential = format!(
                    "[Interface]\nPrivateKey = {key}\nAddress = 10.1.1.2/32\nJc = 4\nHeaderProtectionKey = {}\n\n[Peer]\nPublicKey = {}\nAllowedIPs = 0.0.0.0/0\nEndpoint = 192.0.2.{version}:51820",
                    STANDARD.encode([90;32]), STANDARD.encode([91;32])
                );
                json!({"method":"amneziawg","credential":credential})
            }.to_string();
            format!("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",body.len())
        }
    }).await;
    let url = format!("{base}/linker/s/{}/manifest.json", "A".repeat(43));
    let mut previous = None;
    let mut library = sbp_core::storage::Library::default();
    for version in 2..=4 {
        revision.store(version, Ordering::SeqCst);
        let (saved, profiles) =
            sbp_runtime::subscriptions::refresh("phone", &url, &pin, previous.as_ref())
                .await
                .unwrap();
        previous = Some(saved.manifest.clone());
        library.replace_subscription(saved, profiles).unwrap();
        assert_eq!(library.profiles[0].protocol, "vless");
        if version < 4 {
            let profile = &library.profiles[1];
            assert_eq!(profile.id, "phone:4503599627370496:123456789012345");
            assert_eq!(profile.protocol, "amneziawg");
            assert_eq!(profile.server, format!("192.0.2.{version}"));
        } else {
            assert_eq!(library.profiles.len(), 1);
        }
    }
    server.abort();
}

#[tokio::test]
async fn device_refresh_is_bounded_and_preserves_manifest_order_across_three_nodes() {
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::time::{Duration, sleep};

    let running = Arc::new(AtomicUsize::new(0));
    let peak = Arc::new(AtomicUsize::new(0));
    let observed = peak.clone();
    let (base, pin, server) = subscription_server(move |input| {
        let running = running.clone();
        let peak = peak.clone();
        async move {
            assert!(input.to_lowercase().contains(&format!("authorization: bearer {}", "a".repeat(43))));
            let path = input.split_whitespace().nth(1).unwrap();
            let body = if path == "/client/v1/manifest" {
                let devices: Vec<_> = (1..=12).map(|id| {
                    let node = 1 + (id-1)/4;
                    json!({"binding_id": node, "device_id": id, "generation": 1,
                        "server": format!("Node {node}"), "name":"Test", "method": "xray",
                        "profile_path": format!("/client/v1/profile/{node}/{id}")})
                }).collect();
                json!({"schema":"linker.subscription.v1", "active":true, "name":"Test", "revision":1,
                    "expires_at":"9999-12-31T23:59:59Z", "refresh_after_seconds":300, "devices":devices})
            } else {
                let id = path.rsplit('/').next().unwrap().parse::<usize>().unwrap();
                let count = running.fetch_add(1, Ordering::SeqCst) + 1;
                peak.fetch_max(count, Ordering::SeqCst);
                sleep(Duration::from_millis(if id == 1 {150} else {30})).await;
                running.fetch_sub(1, Ordering::SeqCst);
                if id == 9 {
                    return "HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n".to_string();
                }
                json!({"method":"xray","credential":format!("vless://00000000-0000-4000-8000-000000000001@192.0.2.{id}:443?security=none")})
            }.to_string();
            format!("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",body.len())
        }
    }).await;
    let url = format!("{base}/s/{}/manifest.json", "A".repeat(43));
    let (_, profiles) = sbp_runtime::subscriptions::refresh("device", &url, &pin, None)
        .await
        .unwrap();
    let ids: Vec<_> = profiles.iter().map(|p| p.id.clone()).collect();
    let expected: Vec<_> = (1..=12)
        .filter(|id| *id != 9)
        .map(|id| format!("device:{}:{id}", 1 + (id - 1) / 4))
        .collect();
    assert_eq!(ids, expected);
    assert!((2..=4).contains(&observed.load(Ordering::SeqCst)));
    server.abort();
}

mod replicated {
    use super::*;
    use sbp_core::subscription::PanelMirror;
    use sbp_runtime::subscriptions::refresh_replicated;
    use serde_json::json;
    use tokio::time::{Duration, timeout};

    const MANIFEST: &str = "/private/client/v1/manifest";
    const PROFILE: &str = "/private/client/v1/profile/1/1";

    fn link(authority: &str) -> String {
        format!(
            "https://{authority}/private/s/{}/manifest.json",
            "A".repeat(43)
        )
    }

    fn manifest(revision: u64, devices: u64) -> String {
        let devices: Vec<_> = (1..=devices)
            .map(|id| {
                json!({
                    "binding_id":1, "device_id":id, "generation":1, "server":"test", "name":"Test",
                    "method":"xray", "profile_path":format!("/private/client/v1/profile/1/{id}")
                })
            })
            .collect();
        json!({
            "schema":"linker.subscription.v1", "active":true, "name":"Test", "revision":revision,
            "expires_at":"9999-12-31T23:59:59Z", "refresh_after_seconds":300, "devices":devices
        })
        .to_string()
    }

    fn response(code: u16, body: &str) -> String {
        format!(
            "HTTP/1.1 {code} Test\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        )
    }

    struct Panel {
        endpoint: PanelMirror,
        requests: Arc<Mutex<Vec<String>>>,
        server: tokio::task::JoinHandle<()>,
    }

    impl Panel {
        async fn new(handler: impl Fn(&str) -> String + Send + Sync + 'static) -> Self {
            let requests = Arc::new(Mutex::new(Vec::new()));
            let seen = requests.clone();
            let (base, pin, server) = subscription_server(move |request| {
                let path = request.split_whitespace().nth(1).unwrap();
                seen.lock().unwrap().push(path.into());
                assert!(request.contains(&format!("Bearer {}", "A".repeat(43))));
                std::future::ready(handler(path))
            })
            .await;
            Self {
                endpoint: PanelMirror {
                    authority: base.strip_prefix("https://").unwrap().into(),
                    pin,
                },
                requests,
                server,
            }
        }

        fn paths(&self) -> Vec<String> {
            self.requests.lock().unwrap().clone()
        }

        fn url(&self) -> String {
            link(&self.endpoint.authority)
        }
    }

    impl Drop for Panel {
        fn drop(&mut self) {
            self.server.abort();
        }
    }

    #[tokio::test]
    async fn stalled_tls_then_503_then_healthy_replica_preserves_primary_identity() {
        let stalled = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = link(&stalled.local_addr().unwrap().to_string());
        let pin = "00".repeat(32);
        let busy = Panel::new(|_| response(503, "")).await;
        let healthy = Panel::new(|_| response(200, &manifest(2, 0))).await;
        let mirrors = [busy.endpoint.clone(), healthy.endpoint.clone()];
        let (saved, _) = timeout(
            Duration::from_secs(10),
            refresh_replicated("id", &url, &pin, None, None, &mirrors),
        )
        .await
        .expect("TLS connect timeout must be shorter than the HTTP timeout")
        .unwrap();
        assert_eq!(busy.paths(), [MANIFEST]);
        assert_eq!(healthy.paths(), [MANIFEST]);
        assert_eq!(saved.url, url);
        assert_eq!(saved.certificate_sha256, pin);
        assert_eq!(saved.mirrors, mirrors);
        assert_eq!(saved.last_authority, healthy.endpoint.authority);
    }

    #[tokio::test]
    async fn partial_download_restarts_on_one_replica_and_cannot_roll_back() {
        let primary = Panel::new(|path| match path {
            MANIFEST => response(200, &manifest(7, 1)),
            _ => response(502, ""),
        })
        .await;
        let good = Panel::new(|path| match path {
            MANIFEST => response(200, &manifest(8, 1)),
            PROFILE => response(
                200,
                r#"{"method":"xray","credential":"socks://192.0.2.1:1080#test"}"#,
            ),
            _ => response(404, ""),
        })
        .await;
        let (saved, profiles) = refresh_replicated(
            "id",
            &primary.url(),
            &primary.endpoint.pin,
            None,
            None,
            std::slice::from_ref(&good.endpoint),
        )
        .await
        .unwrap();
        assert_eq!(primary.paths(), [MANIFEST, PROFILE]);
        assert_eq!(good.paths(), [MANIFEST, PROFILE]);
        assert_eq!(saved.manifest.revision, 8);
        assert_eq!(profiles.len(), 1);
        assert_eq!(profiles[0].id, "id:1:1");
        let stale = Panel::new(|_| response(200, &manifest(6, 1))).await;
        let err = refresh_replicated(
            "id",
            &primary.url(),
            &primary.endpoint.pin,
            None,
            None,
            &[stale.endpoint.clone(), good.endpoint.clone()],
        )
        .await
        .err();
        assert_eq!(err, Some("subscription_revision_rollback"));
        assert_eq!(stale.paths(), [MANIFEST]);
        assert_eq!(good.paths(), [MANIFEST, PROFILE]);
    }

    #[tokio::test]
    async fn refusal_redirect_invalid_manifest_or_expiry_never_tries_another_authority() {
        let standby = Panel::new(|_| response(200, &manifest(1, 0))).await;
        let mirrors = [standby.endpoint.clone()];
        for (reply, expected) in [
            (response(401, ""), "subscription_access_denied"),
            (response(403, ""), "subscription_access_denied"),
            (response(404, ""), "subscription_access_denied"),
            (response(429, ""), "subscription_server_unavailable"),
            (
                format!(
                    "HTTP/1.1 302 Found\r\nLocation: https://{}{MANIFEST}\r\nContent-Length: 0\r\n\r\n",
                    standby.endpoint.authority
                ),
                "subscription_server_unavailable",
            ),
            (response(200, "{}"), "invalid_manifest"),
        ] {
            let primary = Panel::new(move |_| reply.clone()).await;
            let result = refresh_replicated(
                "id",
                &primary.url(),
                &primary.endpoint.pin,
                None,
                None,
                &mirrors,
            )
            .await;
            assert_eq!(result.err(), Some(expected));
            assert_eq!(primary.paths(), [MANIFEST]);
        }
        let expired = Panel::new(|_| {
            let mut value: serde_json::Value = serde_json::from_str(&manifest(2, 0)).unwrap();
            value["active"] = json!(false);
            value["expires_at"] = json!("2000-01-01T00:00:00Z");
            response(200, &value.to_string())
        })
        .await;
        let (saved, profiles) = refresh_replicated(
            "id",
            &expired.url(),
            &expired.endpoint.pin,
            None,
            None,
            &mirrors,
        )
        .await
        .unwrap();
        assert!(profiles.is_empty());
        assert_eq!(saved.last_authority, expired.endpoint.authority);
        assert_eq!(expired.paths(), [MANIFEST]);
        assert!(standby.paths().is_empty());
    }

    #[tokio::test]
    async fn wrong_pins_stop_before_http_and_outages_have_a_distinct_error() {
        let primary = Panel::new(|_| response(503, "")).await;
        let busy = Panel::new(|_| response(500, "")).await;
        let standby = Panel::new(|_| response(200, &manifest(1, 0))).await;
        let mut mirrors = [busy.endpoint.clone(), standby.endpoint.clone()];
        let url = primary.url();
        let pin = &primary.endpoint.pin;
        assert_eq!(
            refresh_replicated("id", &url, "", None, None, &mirrors)
                .await
                .err(),
            Some("invalid_certificate_pin")
        );
        assert_eq!(
            refresh_replicated("id", &url, &"00".repeat(32), None, None, &mirrors)
                .await
                .err(),
            Some("subscription_certificate_mismatch")
        );
        assert!(primary.paths().is_empty());
        mirrors[0].pin = pin.clone();
        assert_eq!(
            refresh_replicated("id", &url, pin, None, None, &mirrors)
                .await
                .err(),
            Some("subscription_certificate_mismatch")
        );
        assert!(busy.paths().is_empty());
        assert!(standby.paths().is_empty());
        assert_eq!(
            refresh_replicated(
                "id",
                &url,
                pin,
                None,
                None,
                std::slice::from_ref(&busy.endpoint)
            )
            .await
            .err(),
            Some("subscription_mirrors_unavailable")
        );
        assert_eq!(
            refresh_replicated("id", &url, pin, None, None, &[])
                .await
                .err(),
            Some("subscription_server_unavailable")
        );
    }

    #[tokio::test]
    async fn profile_revocation_prevents_failover_even_if_other_profile_fails() {
        let primary = Panel::new(|path| match path {
            MANIFEST => response(200, &manifest(1, 2)),
            PROFILE => response(503, ""),
            _ => response(403, ""),
        })
        .await;
        let standby = Panel::new(|_| response(200, &manifest(1, 0))).await;
        let result = refresh_replicated(
            "id",
            &primary.url(),
            &primary.endpoint.pin,
            None,
            None,
            std::slice::from_ref(&standby.endpoint),
        )
        .await;
        assert_eq!(result.err(), Some("subscription_server_unavailable"));
        assert_eq!(primary.paths().len(), 3);
        assert!(standby.paths().is_empty());
    }
}

mod external_import {
    use super::*;
    use sbp_core::subscription::SavedSubscription;
    use sbp_runtime::subscriptions::{refresh, refresh_replicated_as};

    const NODE: &str =
        "vless://00000000-0000-4000-8000-000000000001@192.0.2.1:443?security=none#Node";
    const HTML: &str = "<!doctype html><title>Open app</title>";

    fn agent(request: &str) -> &str {
        request
            .lines()
            .filter_map(|line| line.split_once(':'))
            .find(|(name, _)| name.eq_ignore_ascii_case("user-agent"))
            .and_then(|(_, value)| value.trim().split_once('/'))
            .map_or("", |(product, _)| product)
    }

    fn response(status: &str, body: &str) -> String {
        format!(
            "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: {}\r\nprofile-title: Hidden issuer\r\n\r\n{body}",
            body.len()
        )
    }

    fn check_summary(saved: &SavedSubscription, label: &str) {
        let summary = saved.summary();
        assert_eq!(saved.manifest.name, label);
        assert_eq!(summary.kind, "external");
        assert_eq!(summary.name, label);
        assert_eq!(
            summary.server,
            url::Url::parse(&saved.url).unwrap().host_str().unwrap()
        );
        assert!(summary.last_authority.is_empty());
        assert!(
            !serde_json::to_string(&summary)
                .unwrap()
                .contains("Hidden issuer")
        );
    }

    #[tokio::test]
    async fn html_retries_in_happ_mode_once_and_refresh_reuses_the_saved_mode() {
        let calls = Arc::new(Mutex::new(Vec::new()));
        let observed = calls.clone();
        let (base, pin, server) = subscription_server(move |input| {
            assert!(input.starts_with("GET /feed?key=hello%2Bworld HTTP/"));
            let mode = agent(&input);
            observed.lock().unwrap().push(mode.to_owned());
            let body = if mode == "Happ" { NODE } else { HTML };
            std::future::ready(response("200 OK", body))
        })
        .await;
        let url = format!("{base}/feed?key=hello%2Bworld#Office%20WiFi");
        let (saved, profiles) = refresh("id", &url, &pin, None).await.unwrap();
        assert_eq!(*calls.lock().unwrap(), ["v2rayN", "Happ"]);
        let saved: SavedSubscription =
            serde_json::from_slice(&serde_json::to_vec(&saved).unwrap()).unwrap();
        assert!(saved.preferences.happ);
        assert_eq!(saved.url, url);
        check_summary(&saved, "Office WiFi");
        assert_eq!(profiles[0].group, "Office WiFi");
        assert_eq!(profiles[0].name, "Node");
        assert_eq!(profiles[0].summary().server, "192.0.2.1");
        let (next, refreshed) = refresh_replicated_as(
            "id",
            &saved.url,
            &pin,
            Some(&saved.manifest),
            None,
            &[],
            saved.preferences.happ,
        )
        .await
        .unwrap();
        assert_eq!(*calls.lock().unwrap(), ["v2rayN", "Happ", "Happ"]);
        assert_eq!(profiles[0].id, refreshed[0].id);
        assert!(next.preferences.happ);
        check_summary(&next, "Office WiFi");
        server.abort();
    }

    #[tokio::test]
    async fn changed_format_does_not_revoke_an_existing_subscription() {
        let (base, pin, server) = subscription_server(|input| {
            let alternate = agent(&input) == "Happ";
            std::future::ready(match input.split_whitespace().nth(1) {
                Some("/first") => response("200 OK", NODE),
                Some("/changed") if !alternate => response("200 OK", NODE),
                Some("/denied") if alternate => response("403 Forbidden", HTML),
                _ => response("200 OK", HTML),
            })
        })
        .await;
        let (old, _) = refresh("id", &format!("{base}/first"), &pin, None)
            .await
            .unwrap();
        let (new, _) = refresh_replicated_as(
            "id",
            &format!("{base}/changed"),
            &pin,
            Some(&old.manifest),
            None,
            &[],
            true,
        )
        .await
        .unwrap();
        assert!(!new.preferences.happ);
        let err = refresh("id", &format!("{base}/denied"), &pin, Some(&old.manifest)).await;
        assert_eq!(err.err(), Some("subscription_html_response"));
        server.abort();
    }

    #[tokio::test]
    async fn ordinary_feed_and_access_denial_never_retry_and_html_stops_after_two_requests() {
        let calls = Arc::new(Mutex::new(Vec::new()));
        let observed = calls.clone();
        let (base, pin, server) = subscription_server(move |input| {
            observed.lock().unwrap().push(agent(&input).to_owned());
            std::future::ready(match input.split_whitespace().nth(1) {
                Some("/feed") => response("200 OK", NODE),
                Some("/denied") => response("403 Forbidden", HTML),
                _ => response("200 OK", HTML),
            })
        })
        .await;
        let (saved, profiles) = refresh("id", &format!("{base}/feed"), &pin, None)
            .await
            .unwrap();
        assert_eq!(*calls.lock().unwrap(), ["v2rayN"]);
        assert_eq!(profiles.len(), 1);
        assert_eq!(profiles[0].group, "SUB");
        assert!(!saved.preferences.happ);
        check_summary(&saved, "SUB");

        calls.lock().unwrap().clear();
        let denied = refresh("id", &format!("{base}/denied"), &pin, None).await;
        assert_eq!(denied.err(), Some("subscription_access_denied"));
        assert_eq!(*calls.lock().unwrap(), ["v2rayN"]);

        calls.lock().unwrap().clear();
        let html = refresh("id", &format!("{base}/html"), &pin, None).await;
        assert_eq!(html.err(), Some("subscription_html_response"));
        assert_eq!(*calls.lock().unwrap(), ["v2rayN", "Happ"]);
        server.abort();
    }
}

#[tokio::test]
async fn happ_negotiation_is_per_subscription_and_survives_reload() {
    use sbp_runtime::subscriptions::{refresh, refresh_replicated_as};
    let (base, pin, server) = subscription_server(|input| {
        let happ = input.lines().any(|v| v.to_ascii_lowercase().starts_with("user-agent: happ/"));
        let body = if happ {
            r#"[{"remarks":"Automatic","routing":{"balancers":[{"tag":"auto"}]},"outbounds":[{"protocol":"vless"}]},{"remarks":"Node 1","outbounds":[{"protocol":"vless","settings":{"vnext":[{"port":443}]},"streamSettings":{"network":"xhttp","security":"reality"}},{"protocol":"freedom"}]},{"remarks":"Node 2","outbounds":[{"protocol":"hysteria","settings":{"version":2,"port":8443},"streamSettings":{"network":"hysteria","security":"tls"}}]}]"#
        } else {
            "vless://00000000-0000-4000-8000-000000000001@192.0.2.1:443?security=none#Default"
        };
        std::future::ready(format!("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: {}\r\nprofile-title: Example\r\nrouting: \r\n\r\n{body}",body.len()))
    }).await;
    let url = format!("{base}/example");
    let (saved, profiles) = refresh_replicated_as("id", &url, &pin, None, None, &[], true)
        .await
        .unwrap();
    let saved: sbp_core::subscription::SavedSubscription =
        serde_json::from_slice(&serde_json::to_vec(&saved).unwrap()).unwrap();
    assert!(saved.preferences.happ);
    assert_eq!(profiles.len(), 3);
    assert_eq!(profiles[0].summary().protocol_hint.as_deref(), Some("auto"));
    assert_eq!(profiles[1].protocol, "custom");
    let meta = profiles[1].summary();
    assert_eq!(meta.transport, "xhttp");
    assert_eq!(meta.port, 443);
    assert_eq!(meta.tls, "reality");
    assert_eq!(
        profiles[2].summary().protocol_hint.as_deref(),
        Some("hysteria2")
    );
    assert_eq!(profiles[2].summary().transport, "udp");
    assert_eq!(profiles[2].summary().tls, "tls");
    let (_, next) = refresh_replicated_as(
        "id",
        &url,
        &pin,
        Some(&saved.manifest),
        None,
        &[],
        saved.preferences.happ,
    )
    .await
    .unwrap();
    assert_eq!(next.len(), 3);
    assert_eq!(profiles[0].id, next[0].id);
    let (ordinary, other) = refresh("other", &url, &pin, None).await.unwrap();
    assert!(!ordinary.preferences.happ);
    assert_eq!(other.len(), 1);
    let legacy: sbp_core::subscription::SubscriptionPreferences =
        serde_json::from_str("{}").unwrap();
    assert!(!legacy.happ);
    server.abort();
}

#[tokio::test]
async fn happ_handles_wrapped_rules_and_rejects_landing_pages() {
    use base64::Engine as _;
    let body = base64::engine::general_purpose::STANDARD.encode("happ://routing/off\nvless://00000000-0000-4000-8000-000000000001@192.0.2.1:443?security=none#Node");
    let (base, pin, server) = subscription_server(move |input| {
        let text = if input.starts_with("GET /html ") {
            "<!DOCTYPE html>".to_owned()
        } else if input.starts_with("GET /encrypted ") {
            "happ://crypt3/example".to_owned()
        } else {
            format!("{}\r\n{}", &body[..64], &body[64..])
        };
        std::future::ready(format!(
            "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{text}",
            text.len()
        ))
    })
    .await;
    for (path, err) in [
        ("html", "subscription_html_response"),
        ("encrypted", "unsupported_happ_subscription"),
    ] {
        assert_eq!(
            sbp_runtime::subscriptions::refresh("id", &format!("{base}/{path}"), &pin, None)
                .await
                .err(),
            Some(err)
        );
    }
    let (_, p) = sbp_runtime::subscriptions::refresh("id", &format!("{base}/wrapped"), &pin, None)
        .await
        .unwrap();
    assert_eq!(p.len(), 1);
    server.abort();
}
