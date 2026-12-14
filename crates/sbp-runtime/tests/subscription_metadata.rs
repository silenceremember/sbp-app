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
