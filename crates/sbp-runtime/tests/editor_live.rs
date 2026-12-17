//! Local, disposable servers. The fixture private key is ONLY for localhost tests.
use sbp_core::{
    editor::{Draft, resolve},
    storage::{Library, Settings},
};
use sbp_runtime::Runtime;
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::{Duration, Instant},
};
use tokio::{
    io::AsyncWriteExt,
    net::TcpListener,
    process::{Child, Command},
};
const ID: &str = "00000000-0000-4000-8000-000000000001";
#[tokio::test]
#[ignore = "requires packaged Xray and HTTPS internet access"]
async fn automatic_https_sweep_preserves_active_session() {
    let root = root();
    let reserved = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let server_port = reserved.local_addr().unwrap().port();
    let spare_port = port().await;
    drop(reserved);
    let _server = server(
        &root,
        "xray",
        json!({
            "log": {"loglevel":"none"},
            "inbounds": [
                {"listen":"127.0.0.1","port":server_port,"protocol":"vless","settings":{"clients":[{"id":ID}],"decryption":"none"}},
                {"listen":"127.0.0.1","port":spare_port,"protocol":"socks","settings":{"auth":"password","accounts":[{"user":"test-user","pass":"test-pass"}]}}
            ],
            "outbounds":[{"protocol":"freedom"}]
        }),
    )
    .await;
    let p = draft("vless", server_port).build().unwrap();
    let settings = test_settings().await;
    let runtime = Runtime::new(root);
    runtime
        .connect(vec![p.clone()], settings.clone())
        .await
        .unwrap();
    connected(&runtime).await;
    // The automatic queue probes other protocols even during a live session.
    let spare = draft("socks", spare_port).build().unwrap();
    assert_ne!(spare.id, p.id);
    for candidate in [&p, &spare, &p] {
        let result = runtime.test_profile(candidate, &settings, "delay").await;
        assert!(result.ok, "HTTPS probe: {:?}", result.error);
        assert!(result.latency_ms.is_some());
        let current = runtime.status().await;
        assert_eq!(current.state, "connected");
        assert_eq!(current.profile_id.as_deref(), Some(p.id.as_str()));
        assert_eq!(current.port, Some(settings.proxy_port));
        assert!(fetch_204(settings.proxy_port, "http", "https://cp.cloudflare.com/generate_204").await);
    }
    runtime.disconnect().await;
}
#[tokio::test]
#[ignore = "starts packaged engines and transfers up to 10 MB"]
async fn isolated_profile_tests_preserve_active_session() {
    let root = root();
    let server_port = port().await;
    let _server=server(&root,"xray",json!({"log":{"loglevel":"none"},"inbounds":[{"listen":"127.0.0.1","port":server_port,"protocol":"vless","settings":{"clients":[{"id":ID}],"decryption":"none"}}],"outbounds":[{"protocol":"freedom"}]})).await;
    let p = draft("vless", server_port).build().unwrap();
    let settings = test_settings().await;
    let runtime = Runtime::new(root);
    runtime
        .connect(vec![p.clone()], settings.clone())
        .await
        .unwrap();
    connected(&runtime).await;
    for kind in ["tcp", "delay", "speed"] {
        let result = runtime.test_profile(&p, &settings, kind).await;
        assert!(result.ok, "{kind}: {:?}", result.error);
        if kind == "speed" {
            assert!(result.bytes >= 65536);
            assert!(result.mbps.unwrap() > 0.0);
        }
        let status = runtime.status().await;
        assert_eq!(status.state, "connected");
        assert_eq!(status.profile_id.as_deref(), Some(p.id.as_str()));
        assert_eq!(status.port, Some(settings.proxy_port));
        assert!(fetch(settings.proxy_port, "http").await);
    }
    let mut udp = p.clone();
    udp.protocol = "hysteria2".into();
    assert_eq!(
        runtime
            .test_profile(&udp, &settings, "tcp")
            .await
            .error
            .as_deref(),
        Some("tcp_test_not_applicable")
    );
    runtime.disconnect().await;
}
fn certificate() -> (String, String) {
    let mut params =
        rcgen::CertificateParams::new(vec!["localhost".into(), "127.0.0.1".into()]).unwrap();
    params.not_before = time::OffsetDateTime::now_utc() - time::Duration::days(1);
    params.not_after = time::OffsetDateTime::now_utc() + time::Duration::days(30);
    let key = rcgen::KeyPair::generate().unwrap();
    let cert = params.self_signed(&key).unwrap();
    (cert.pem(), key.serialize_pem())
}
async fn test_settings() -> Settings {
    Settings {
        proxy_port: port().await,
        auto_switch: false,
        ..Settings::default()
    }
}

async fn port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .await
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}
fn root() -> PathBuf {
    std::env::var_os("SBP_TEST_ENGINE_DIR")
        .expect("SBP_TEST_ENGINE_DIR required")
        .into()
}
// Optional internet access for hosts where the public HTTPS probes are
// unreachable directly. This route runs only on the disposable *server*:
// clients still have to traverse SBP, their chosen engine and every hop.
// Keep explicit fixture rules first and leave UDP, DNS and local ports alone.
fn configure_https_exit(engine: &str, config: &mut Value) {
    let Ok(value) = std::env::var("SBP_TEST_HTTPS_PROXY_PORT") else {
        return;
    };
    let port = value
        .parse::<u16>()
        .expect("SBP_TEST_HTTPS_PROXY_PORT must be a port");
    assert!(port >= 1024, "Expected a local SOCKS5 proxy on a high port");
    let (outbound, routing, rule) = match engine {
        "xray" => (
            json!({"protocol":"socks","tag":"https-exit",
                "settings":{"servers":[{"address":"127.0.0.1","port":port}]}}),
            "routing",
            json!({"type":"field","network":"tcp","port":"443","outboundTag":"https-exit"}),
        ),
        "sing-box" => (
            json!({"type":"socks","tag":"https-exit","version":"5",
                "server":"127.0.0.1","server_port":port}),
            "route",
            json!({"network":"tcp","port":443,"action":"route","outbound":"https-exit"}),
        ),
        _ => panic!("Unknown test server: {engine}"),
    };
    config["outbounds"].as_array_mut().unwrap().push(outbound);
    let rules = &mut config[routing]["rules"];
    if rules.is_null() {
        *rules = json!([]);
    }
    rules.as_array_mut().unwrap().push(rule);
}
async fn server(root: &Path, engine: &str, mut config: Value) -> Child {
    configure_https_exit(engine, &mut config);
    let mut cmd = Command::new(root.join(format!("{engine}{}", std::env::consts::EXE_SUFFIX)));
    cmd.args(if engine == "xray" {
        vec!["run", "-config", "stdin:"]
    } else {
        vec!["run", "-c", "stdin"]
    });
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    let mut child = cmd.spawn().unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(config.to_string().as_bytes())
        .await
        .unwrap();
    child
}
fn draft(protocol: &str, port: u16) -> Draft {
    Draft {
        name: format!("test {protocol}"),
        group: "test".into(),
        protocol: protocol.into(),
        server: "127.0.0.1".into(),
        port,
        fields: [
            ("id", ID),
            ("password", "test-pass"),
            ("username", "test-user"),
            ("security", "none"),
            ("method", "aes-128-gcm"),
            ("sni", "localhost"),
        ]
        .into_iter()
        .map(|(k, v)| (k.into(), v.into()))
        .collect(),
        ..Default::default()
    }
}
async fn connected(runtime: &Runtime) {
    let deadline = Instant::now() + Duration::from_secs(65);
    loop {
        let s = runtime.status().await;
        assert_ne!(
            s.state,
            "failed",
            "runtime failure {:?}; events {}",
            s.error,
            serde_json::to_string(&sbp_runtime::diagnostics::events(0)).unwrap()
        );
        if s.state == "connected" {
            break;
        }
        assert!(Instant::now() < deadline, "connection timeout");
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
}
async fn fetch(port: u16, scheme: &str) -> bool {
    fetch_204(port, scheme, "https://www.gstatic.com/generate_204").await
}
async fn fetch_204(port: u16, scheme: &str, url: &str) -> bool {
    reqwest::Client::builder()
        .no_proxy()
        .proxy(reqwest::Proxy::all(format!("{scheme}://127.0.0.1:{port}")).unwrap())
        .timeout(Duration::from_secs(12))
        .build()
        .unwrap()
        .get(url)
        .send()
        .await
        .is_ok_and(|r| r.status() == 204)
}
#[tokio::test]
#[ignore = "Requires packaged engines and HTTPS internet"]
async fn form_profiles_through_actual_engines() {
    let root = root();
    let runtime = Runtime::new(root.clone());
    let (cert, key) = certificate();
    for protocol in [
        "vless",
        "vmess",
        "shadowsocks",
        "trojan",
        "socks",
        "http",
        "hysteria2",
        "tuic",
        "anytls",
        "naive",
    ] {
        let p = port().await;
        let mut d = draft(protocol, p);
        let is_xray =
            ["vless", "vmess", "shadowsocks", "trojan", "socks", "http"].contains(&protocol);
        let mut inbound = if is_xray {
            json!({"listen":"127.0.0.1","port":p,"protocol":protocol,"settings":match protocol{
   "vless"=>json!({"clients":[{"id":ID}],"decryption":"none"}),"vmess"=>json!({"clients":[{"id":ID}]}),"shadowsocks"=>json!({"method":"aes-128-gcm","password":"test-pass","network":"tcp,udp"}),"trojan"=>json!({"clients":[{"password":"test-pass"}]}),"socks"=>json!({"auth":"password","accounts":[{"user":"test-user","pass":"test-pass"}],"udp":true}),_=>json!({"accounts":[{"user":"test-user","pass":"test-pass"}]})}})
        } else {
            json!({"type":protocol,"listen":"127.0.0.1","listen_port":p,"users":if protocol=="tuic"{json!([{"uuid":ID,"password":"test-pass"}])}else if protocol=="naive"{json!([{"username":"test-user","password":"test-pass"}])}else{json!([{"name":"test-user","password":"test-pass"}])},"tls":{"enabled":true,"certificate":[cert],"key":[key]}})
        };
        if protocol == "trojan" {
            d.fields.insert("security".into(), "tls".into());
            inbound["streamSettings"] = json!({"security":"tls","tlsSettings":{"certificates":[{"certificate":cert.lines().collect::<Vec<_>>(),"key":key.lines().collect::<Vec<_>>()}]}});
        }
        let mut profile = d.build().unwrap();
        if protocol == "trojan" {
            profile.config["streamSettings"]["tlsSettings"]["certificates"] =
                json!([{"certificate":cert.lines().collect::<Vec<_>>(),"usage":"verify"}]);
            profile.config["streamSettings"]["tlsSettings"]["fingerprint"] = json!("");
        }
        if !is_xray {
            profile.config["tls"]["certificate"] = json!([cert]);
        }
        let config = if is_xray {
            json!({"log":{"loglevel":"none"},"inbounds":[inbound],"outbounds":[{"protocol":"freedom","settings":{"finalRules":[{"action":"allow","ip":["127.0.0.1/32"]}]}}]})
        } else {
            json!({"log":{"disabled":true},"inbounds":[inbound],"outbounds":[{"type":"direct"}]})
        };
        let mut peer = server(&root, if is_xray { "xray" } else { "sing-box" }, config).await;
        let settings = Settings {
            proxy_port: port().await,
            auto_switch: false,
            ..Default::default()
        };
        runtime
            .validate(&profile, &settings)
            .await
            .unwrap_or_else(|e| panic!("{protocol} validation: {e}"));
        println!("checking {protocol}");
        runtime
            .connect(vec![profile], settings.clone())
            .await
            .unwrap();
        connected(&runtime).await;
        for scheme in ["http", "socks5h"] {
            assert!(
                fetch(settings.proxy_port, scheme).await,
                "{protocol}: {scheme} traffic failed"
            );
        }
        runtime.disconnect().await;
        peer.kill().await.unwrap();
        let _ = peer.wait().await;
        println!("PASS {protocol}: actual HTTPS through HTTP + SOCKS frontends");
    }
}
#[tokio::test]
#[ignore = "Requires packaged Xray and HTTPS internet"]
async fn compositions_custom_config_and_failure() {
    let root = root();
    let runtime = Runtime::new(root.clone());
    let mut lib = Library::default();
    let mut servers = Vec::new();
    for _ in 0..2 {
        let p = port().await;
        let d = draft("vless", p);
        lib.profiles.push(d.build().unwrap());
        servers.push(server(&root,"xray",json!({"log":{"loglevel":"none"},"inbounds":[{"listen":"127.0.0.1","port":p,"protocol":"vless","settings":{"clients":[{"id":ID}],"decryption":"none"}}],"outbounds":[{"protocol":"freedom","settings":{"finalRules":[{"action":"allow","ip":["127.0.0.1/32"]}]}}]})).await);
    }
    let settings = Settings {
        proxy_port: port().await,
        auto_switch: false,
        ..Default::default()
    };
    for strategy in [
        "roundRobin",
        "random",
        "leastPing",
        "leastLoad",
        "fallback",
        "chain",
        "custom",
    ] {
        let mut d = Draft {
            name: strategy.into(),
            group: "test".into(),
            protocol: if strategy == "chain" {
                "chain"
            } else if strategy == "custom" {
                "custom"
            } else {
                "policy"
            }
            .into(),
            strategy: strategy.into(),
            members: lib.profiles.iter().map(|p| p.id.clone()).collect(),
            ..Default::default()
        };
        if strategy == "custom" {
            let mut outbound = lib.profiles[0].config.clone();
            outbound["tag"] = json!("proxy");
            d.configuration=json!({"inbounds":[{"tag":"my-inlet","protocol":"socks","port":4567}],"outbounds":[{"protocol":"blackhole","tag":"deny"},outbound],"routing":{"rules":[{"type":"field","inboundTag":["my-inlet"],"outboundTag":"proxy"}]}}).to_string();
        }
        let p = resolve(&lib, &d.build().unwrap()).unwrap();
        runtime.validate(&p, &settings).await.unwrap();
        println!("checking {strategy}");
        runtime.connect(vec![p], settings.clone()).await.unwrap();
        connected(&runtime).await;
        assert!(
            fetch(settings.proxy_port, "http").await,
            "{strategy} traffic"
        );
        runtime.disconnect().await;
        println!("PASS {strategy}: actual HTTPS");
    }
    // Prove a chain really traverses its entry, not just its last (still healthy) node.
    let chain = Draft {
        name: "chain".into(),
        group: "test".into(),
        protocol: "chain".into(),
        members: lib.profiles.iter().map(|p| p.id.clone()).collect(),
        ..Default::default()
    }
    .build()
    .unwrap();
    runtime
        .connect(vec![resolve(&lib, &chain).unwrap()], settings.clone())
        .await
        .unwrap();
    connected(&runtime).await;
    servers[0].kill().await.unwrap();
    let _ = servers[0].wait().await;
    assert!(
        !fetch(settings.proxy_port, "http").await,
        "chain bypassed dead entry!"
    );
    runtime.disconnect().await;
    let policy = Draft {
        name: "fallback".into(),
        group: "test".into(),
        protocol: "policy".into(),
        strategy: "fallback".into(),
        members: lib.profiles.iter().map(|p| p.id.clone()).collect(),
        ..Default::default()
    }
    .build()
    .unwrap();
    runtime
        .connect(vec![resolve(&lib, &policy).unwrap()], settings.clone())
        .await
        .unwrap();
    connected(&runtime).await;
    assert!(
        fetch(settings.proxy_port, "socks5h").await,
        "fallback did not skip dead node"
    );
    runtime.disconnect().await;
    servers[1].kill().await.unwrap();
    let _ = servers[1].wait().await;
    println!("PASS chain fails closed; policy skips failed entry");
}

#[tokio::test]
#[ignore = "Requires packaged engines and HTTPS internet"]
async fn wireguard_form_and_awg_configuration() {
    let root = root();
    let runtime = Runtime::new(root.clone());
    let p = port().await;
    const SERVER_KEY: &str = "uFbENyK1pvTKgM6ag2WsX1H8C9OPc0633lNWkxhUO3A=";
    const SERVER_PUBLIC: &str = "4Zvf8l5hzxcA2pDTPUvRsMGCPFK/frFchaMfld4jigc=";
    const CLIENT_KEY: &str = "II0hRXbJOsauRN+YgwnfHTcEed8/se7tzUfysAZc10M=";
    const CLIENT_PUBLIC: &str = "KSgUdkfEVGmq1jagefvIqmdKrIeuMCDP+p13eSy7zVU=";
    let mut peer=server(&root,"sing-box",json!({"log":{"disabled":true},"endpoints":[{"type":"wireguard","tag":"wg","system":false,"address":["10.77.0.1/24"],"private_key":SERVER_KEY,"listen_port":p,"peers":[{"public_key":CLIENT_PUBLIC,"allowed_ips":["10.77.0.2/32"]}]}],"outbounds":[{"type":"direct","tag":"direct"}],"route":{"final":"direct"}})).await;
    for protocol in ["wireguard", "amneziawg"] {
        let mut d = draft(protocol, p);
        if protocol == "wireguard" {
            for (k, v) in [
                ("private_key", CLIENT_KEY),
                ("public_key", SERVER_PUBLIC),
                ("address", "10.77.0.2/32"),
                ("allowed_ips", "0.0.0.0/0"),
            ] {
                d.fields.insert(k.into(), v.into());
            }
        } else {
            d.configuration = format!(
                "[Interface]\nPrivateKey = {CLIENT_KEY}\nAddress = 10.77.0.2/32\nDNS = 1.1.1.1\n[Peer]\nPublicKey = {SERVER_PUBLIC}\nEndpoint = 127.0.0.1:{p}\nAllowedIPs = 0.0.0.0/0\nPersistentKeepalive = 25\n"
            );
        }
        let profile = d.build().unwrap();
        let settings = Settings {
            proxy_port: port().await,
            auto_switch: false,
            ..Default::default()
        };
        runtime.validate(&profile, &settings).await.unwrap();
        println!("checking {protocol}");
        runtime
            .connect(vec![profile], settings.clone())
            .await
            .unwrap();
        connected(&runtime).await;
        assert!(fetch(settings.proxy_port, "http").await);
        assert!(fetch(settings.proxy_port, "socks5h").await);
        runtime.disconnect().await;
        println!("PASS {protocol}: actual HTTPS");
    }
    peer.kill().await.unwrap();
    let _ = peer.wait().await;
}

#[tokio::test]
#[ignore = "Requires packaged engines and HTTPS internet"]
async fn routing_dns_templates_and_statistics() {
    use sbp_core::advanced::RouteRule;
    use tokio::io::AsyncReadExt;
    let root = root();
    let runtime = Runtime::new(root.clone());
    let p = port().await;
    let mut peer=server(&root,"xray",json!({"log":{"loglevel":"none"},"inbounds":[{"listen":"127.0.0.1","port":p,"protocol":"vless","settings":{"clients":[{"id":ID}],"decryption":"none"}}],"outbounds":[{"protocol":"freedom"}]})).await;
    let profile = draft("vless", p).build().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let target = listener.local_addr().unwrap().port();
    let http = tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            tokio::spawn(async move {
                let mut bytes = [0; 2048];
                let _ = stream.read(&mut bytes).await;
                let _=stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 8\r\nConnection: close\r\n\r\nDIRECTOK").await;
            });
        }
    });
    let mut settings = Settings {
        proxy_port: port().await,
        auto_switch: false,
        ..Default::default()
    };
    let client = reqwest::Client::builder()
        .no_proxy()
        .proxy(reqwest::Proxy::all(format!("http://127.0.0.1:{}", settings.proxy_port)).unwrap())
        .timeout(Duration::from_secs(8))
        .build()
        .unwrap();
    for action in ["direct", "block"] {
        settings.advanced.rules = vec![RouteRule {
            kind: "ip_cidr".into(),
            value: "127.0.0.1/32".into(),
            action: action.into(),
            ..Default::default()
        }];
        runtime.validate(&profile, &settings).await.unwrap();
        runtime
            .connect(vec![profile.clone()], settings.clone())
            .await
            .unwrap();
        connected(&runtime).await;
        let result = client
            .get(format!("http://127.0.0.1:{target}"))
            .send()
            .await;
        if action == "direct" {
            assert_eq!(result.unwrap().text().await.unwrap(), "DIRECTOK");
        } else {
            assert!(result.is_err() || result.unwrap().status().is_server_error());
        }
        runtime.disconnect().await;
        println!("PASS actual routing {action}");
    }
    settings.advanced.rules.clear();
    settings.advanced.dns_mode = "proxy".into();
    runtime.validate(&profile, &settings).await.unwrap();
    runtime
        .connect(vec![profile.clone()], settings.clone())
        .await
        .unwrap();
    connected(&runtime).await;
    assert!(fetch(settings.proxy_port, "socks5h").await);
    assert!(runtime.status().await.received > 0);
    runtime.clear_statistics();
    assert_eq!(runtime.status().await.received, 0);
    runtime.disconnect().await;
    println!("PASS remote DNS + statistics reset");
    settings.advanced.dns_mode = "engine".into();
    settings.advanced.xray_template=json!({"outbounds":[{"tag":"reject-test","protocol":"blackhole"}],"routing":{"rules":[{"type":"field","ip":["127.0.0.1/32"],"outboundTag":"reject-test"}]}}).to_string();
    runtime.validate(&profile, &settings).await.unwrap();
    runtime.connect(vec![profile], settings).await.unwrap();
    connected(&runtime).await;
    let result = client
        .get(format!("http://127.0.0.1:{target}"))
        .send()
        .await;
    assert!(result.is_err() || result.unwrap().status().is_server_error());
    runtime.disconnect().await;
    peer.kill().await.unwrap();
    let _ = peer.wait().await;
    http.abort();
    println!("PASS template routing through Xray");
}

#[tokio::test]
#[ignore = "Requires packaged Xray and HTTPS internet"]
async fn policy_switches_after_active_peer_failure() {
    let root = root();
    let runtime = Runtime::new(root.clone());
    let mut lib = Library::default();
    let mut peers = Vec::new();
    for _ in 0..2 {
        let p = port().await;
        lib.profiles.push(draft("vless", p).build().unwrap());
        peers.push(server(&root,"xray",json!({"log":{"loglevel":"none"},"inbounds":[{"listen":"127.0.0.1","port":p,"protocol":"vless","settings":{"clients":[{"id":ID}],"decryption":"none"}}],"outbounds":[{"protocol":"freedom"}]})).await);
    }
    let policy = Draft {
        name: "fallback".into(),
        group: "test".into(),
        protocol: "policy".into(),
        strategy: "fallback".into(),
        members: lib.profiles.iter().map(|p| p.id.clone()).collect(),
        ..Default::default()
    }
    .build()
    .unwrap();
    let settings = Settings {
        proxy_port: port().await,
        auto_switch: false,
        ..Default::default()
    };
    runtime
        .connect(vec![resolve(&lib, &policy).unwrap()], settings.clone())
        .await
        .unwrap();
    connected(&runtime).await;
    peers[0].kill().await.unwrap();
    let _ = peers[0].wait().await;
    let deadline = Instant::now() + Duration::from_secs(100);
    loop {
        let status = runtime.status().await;
        assert_ne!(status.state, "failed", "{:?}", status.error);
        if status.state == "connected" && status.switches > 0 {
            break;
        }
        assert!(Instant::now() < deadline, "policy did not recover");
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    assert!(fetch(settings.proxy_port, "http").await);
    assert_eq!(
        runtime.status().await.profile_id.as_deref(),
        Some(policy.id.as_str())
    );
    runtime.disconnect().await;
    peers[1].kill().await.unwrap();
    let _ = peers[1].wait().await;
    println!("PASS active Policy Group failure recovered with auto_switch=false");
}

#[tokio::test]
#[ignore = "Requires packaged engines and HTTPS internet"]
async fn imported_subscriptions_routing_and_diagnostics_use_real_engines() {
    let root = root();
    let listener = port().await;
    // The test domain can be inaccessible on the host network. Redirect just
    // this domain on the disposable VLESS server and verify the exact response.
    let origin = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin_port = origin.local_addr().unwrap().port();
    let proof = tokio::spawn(async move {
        use tokio::io::AsyncReadExt;
        let (mut client, _) = origin.accept().await.unwrap();
        let mut request = [0; 4096];
        let _ = client.read(&mut request).await.unwrap();
        client
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 7\r\nConnection: close\r\n\r\nproxied")
            .await
            .unwrap();
    });
    let mut server_config = json!({
        "log":{"loglevel":"none"},
        "inbounds":[{"listen":"127.0.0.1","port":listener,"protocol":"vless",
            "settings":{"clients":[{"id":ID}],"decryption":"none"}}],
        "outbounds":[{"protocol":"freedom","tag":"internet"},{"protocol":"blackhole","tag":"blocked"},
            {"protocol":"freedom","tag":"fixture","settings":{
                "redirect":format!("127.0.0.1:{origin_port}"),
                "finalRules":[{"action":"allow","network":"tcp","ip":["127.0.0.1/32"],"port":origin_port}]}}],
        "routing":{"rules":[
            {"type":"field","domain":["full:example.org"],"port":"80","outboundTag":"fixture"},
            {"type":"field","ip":["127.0.0.0/8"],"outboundTag":"blocked"}]}
    });
    // On networks without access to the rules CDN, let the disposable peer
    // reach that host via a test SOCKS exit. No other destinations use it.
    if let Ok(value) = std::env::var("SBP_TEST_RULES_PROXY_PORT") {
        let port = value.parse::<u16>().unwrap();
        assert!(port >= 1024);
        server_config["outbounds"]
            .as_array_mut()
            .unwrap()
            .push(json!({
                "protocol":"socks","tag":"rules-exit",
                "settings":{"servers":[{"address":"127.0.0.1","port":port}]}
            }));
        server_config["routing"]["rules"].as_array_mut().unwrap().insert(0, json!({
            "type":"field","domain":["full:raw.githubusercontent.com"],"outboundTag":"rules-exit"
        }));
    }
    let _server = server(&root, "xray", server_config).await;
    let yaml = format!(
        "proxies:\n  - name: Test\n    type: vless\n    server: 127.0.0.1\n    port: {listener}\n    uuid: {ID}\nproxy-groups:\n  - name: Auto\n    type: select\n    proxies: [Test]\nrules:\n  - DOMAIN,example.org,REJECT\n  - MATCH,Auto\n"
    );
    let profiles = sbp_core::profiles::import(&yaml).unwrap();
    assert_eq!(profiles.len(), 2);
    let runtime = Runtime::new(root);
    let mut settings = test_settings().await;
    for (index, profile) in profiles.into_iter().enumerate() {
        runtime.validate(&profile, &settings).await.unwrap();
        runtime
            .connect(vec![profile], settings.clone())
            .await
            .unwrap();
        connected(&runtime).await;
        assert!(fetch(settings.proxy_port, "socks5h").await);
        assert!(fetch(settings.proxy_port, "http").await);
        let client = reqwest::Client::builder()
            .no_proxy()
            .proxy(
                reqwest::Proxy::all(format!("socks5h://127.0.0.1:{}", settings.proxy_port))
                    .unwrap(),
            )
            .timeout(Duration::from_secs(12))
            .build()
            .unwrap();
        let rejected = client.get("http://example.org").send().await;
        if index == 0 {
            assert!(
                rejected.is_err(),
                "Clash REJECT rule must block the request"
            );
        } else {
            let response = rejected.expect("individual server inherited a full-config REJECT rule");
            assert_eq!(response.text().await.unwrap(), "proxied");
        }
        let report = sbp_runtime::diagnostics::report(&runtime.status().await, true).await;
        assert_eq!(report.https, Some(true));
        assert_eq!(report.dns_udp, Some(true));
        runtime.disconnect().await;
    }
    proof.await.unwrap();
    // Rule sets are downloaded by the real router; it still forwards healthy traffic.
    let profile = draft("vless", listener).build().unwrap();
    let local = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let local_port = local.local_addr().unwrap().port();
    let http = tokio::spawn(async move {
        let (mut socket, _) = local.accept().await.unwrap();
        use tokio::io::AsyncReadExt;
        let mut request = [0; 1024];
        let _ = socket.read(&mut request).await;
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: close\r\n\r\ndirect")
            .await
            .unwrap();
    });
    settings.advanced.rules.push(sbp_core::advanced::RouteRule {
        kind: "geoip".into(),
        value: "private".into(),
        action: "direct".into(),
        ..Default::default()
    });
    settings.advanced.block_ads = true;
    sbp_core::advanced::effective(&mut settings, None);
    runtime.validate(&profile, &settings).await.unwrap();
    runtime
        .connect(vec![profile], settings.clone())
        .await
        .unwrap();
    connected(&runtime).await;
    assert!(fetch(settings.proxy_port, "socks5h").await);
    let response = reqwest::Client::builder()
        .no_proxy()
        .proxy(reqwest::Proxy::all(format!("socks5h://127.0.0.1:{}", settings.proxy_port)).unwrap())
        .timeout(Duration::from_secs(12))
        .build()
        .unwrap()
        .get(format!("http://127.0.0.1:{local_port}"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.text().await.unwrap(), "direct");
    http.await.unwrap();
    runtime.disconnect().await;
}

#[tokio::test]
#[ignore = "starts packaged engines and a disposable local VPN server"]
async fn settings_dns_hosts_and_engine_options_are_effective() {
    let root = root();
    let server_port = port().await;
    let http = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let http_port = http.local_addr().unwrap().port();
    let _server=server(&root,"xray",json!({"log":{"loglevel":"none"},"inbounds":[{"listen":"127.0.0.1","port":server_port,"protocol":"vless","settings":{"clients":[{"id":ID}],"decryption":"none"}}],"outbounds":[{"protocol":"freedom","settings":{"finalRules":[{"action":"allow","network":"tcp","ip":["127.0.0.1/32"],"port":http_port}]}}]})).await;
    let p = draft("vless", server_port).build().unwrap();
    let mut settings = test_settings().await;
    settings.advanced.network.dns_remote = "https://1.1.1.1/dns-query".into();
    settings.advanced.network.dns_hosts = "settings.sbp.invalid 127.0.0.1".into();
    settings.advanced.network.dns_block_https = true;
    settings.advanced.network.dns_disable_cache = true;
    settings.advanced.network.log_level = "debug".into();
    settings.advanced.network.sniff = false;
    settings.advanced.network.lan_enabled = true;
    settings.advanced.network.lan_port = port().await;
    settings.advanced.network.lan_username = "lan-test".into();
    settings.advanced.network.lan_password = "test-password".into();
    let runtime = Runtime::new(root);
    runtime.validate(&p, &settings).await.unwrap();
    let response = tokio::spawn(async move {
        use tokio::io::AsyncReadExt;
        for _ in 0..3 {
            let (mut c, _) = http.accept().await.unwrap();
            let mut b = [0; 2048];
            let mut used = 0;
            while !b[..used].windows(4).any(|s| s == b"\r\n\r\n") {
                assert!(used < b.len(), "test request headers too large");
                let count = c.read(&mut b[used..]).await.unwrap();
                assert_ne!(count, 0, "test client closed before sending the headers");
                used += count;
            }
            c.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Length: 11\r\nConnection: close\r\n\r\nsettings-ok",
            )
            .await
            .unwrap();
        }
    });
    runtime.connect(vec![p], settings.clone()).await.unwrap();
    connected(&runtime).await;
    let client = reqwest::Client::builder()
        .no_proxy()
        .proxy(reqwest::Proxy::all(format!("http://127.0.0.1:{}", settings.proxy_port)).unwrap())
        .timeout(Duration::from_secs(15))
        .build()
        .unwrap();
    let received = client
        .get(format!("http://settings.sbp.invalid:{http_port}/"))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert_eq!(received, "settings-ok");
    let lan_port = settings.advanced.network.lan_port;
    assert_eq!(runtime.status().await.lan_port, Some(lan_port));
    for scheme in ["http", "socks5h"] {
        let client = reqwest::Client::builder()
            .no_proxy()
            .proxy(
                reqwest::Proxy::all(format!("{scheme}://127.0.0.1:{lan_port}"))
                    .unwrap()
                    .basic_auth("lan-test", "test-password"),
            )
            .timeout(Duration::from_secs(10))
            .build()
            .unwrap();
        let response = client
            .get(format!("http://settings.sbp.invalid:{http_port}/"))
            .send()
            .await
            .unwrap();
        assert_eq!(response.text().await.unwrap(), "settings-ok");
    }
    for password in [None, Some("wrong-password")] {
        let mut proxy = reqwest::Proxy::all(format!("http://127.0.0.1:{lan_port}")).unwrap();
        if let Some(password) = password {
            proxy = proxy.basic_auth("lan-test", password);
        }
        let client = reqwest::Client::builder()
            .no_proxy()
            .proxy(proxy)
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap();
        assert_eq!(
            client
                .get("http://settings.sbp.invalid/")
                .send()
                .await
                .unwrap()
                .status(),
            407
        );
    }
    use tokio::io::AsyncReadExt;
    let mut unauthenticated = tokio::net::TcpStream::connect(("127.0.0.1", lan_port))
        .await
        .unwrap();
    unauthenticated.write_all(&[5, 1, 0]).await.unwrap();
    let mut reply = [0; 2];
    unauthenticated.read_exact(&mut reply).await.unwrap();
    assert_eq!(reply, [5, 255]);
    let mut control = tokio::net::TcpStream::connect(("127.0.0.1", lan_port))
        .await
        .unwrap();
    control.write_all(&[5, 1, 2]).await.unwrap();
    control.read_exact(&mut reply).await.unwrap();
    assert_eq!(reply, [5, 2]);
    control
        .write_all(b"\x01\x08lan-test\x0dtest-password")
        .await
        .unwrap();
    control.read_exact(&mut reply).await.unwrap();
    assert_eq!(reply, [1, 0]);
    control
        .write_all(&[5, 3, 0, 1, 0, 0, 0, 0, 0, 0])
        .await
        .unwrap();
    let mut bound = [0; 10];
    control.read_exact(&mut bound).await.unwrap();
    assert_eq!(bound[..8], [5, 0, 0, 1, 127, 0, 0, 1]);
    let udp = tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap();
    udp.connect(("127.0.0.1", u16::from_be_bytes([bound[8], bound[9]])))
        .await
        .unwrap();
    let mut packet = vec![0, 0, 0, 1, 1, 1, 1, 1, 0, 53];
    packet.extend(
        b"\x53\x50\x01\x00\x00\x01\x00\x00\x00\x00\x00\x00\x07example\x03com\x00\x00\x01\x00\x01",
    );
    let mut answer = [0; 4096];
    let mut answered = false;
    for _ in 0..3 {
        udp.send(&packet).await.unwrap();
        if let Ok(Ok(size)) =
            tokio::time::timeout(Duration::from_secs(4), udp.recv(&mut answer)).await
        {
            assert!(size > 22);
            assert_eq!(answer[10..12], [0x53, 0x50]);
            assert_ne!(answer[12] & 0x80, 0);
            answered = true;
            break;
        }
    }
    assert!(
        answered,
        "authenticated LAN UDP must carry a real DNS answer"
    );
    response.await.unwrap();
    runtime.disconnect().await;
    assert!(
        tokio::net::TcpStream::connect(("127.0.0.1", lan_port))
            .await
            .is_err()
    );
}

async fn routing_fixture(
    root: &Path,
    marker: &'static str,
) -> (
    Child,
    sbp_core::profiles::Profile,
    tokio::task::JoinHandle<()>,
) {
    let http = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let http_port = http.local_addr().unwrap().port();
    let task = tokio::spawn(async move {
        loop {
            let Ok((mut c, _)) = http.accept().await else {
                break;
            };
            tokio::spawn(async move {
                use tokio::io::AsyncReadExt;
                let mut data = Vec::new();
                while !data.ends_with(b"\r\n\r\n") && data.len() < 8192 {
                    match c.read_u8().await {
                        Ok(b) => data.push(b),
                        Err(_) => return,
                    }
                }
                let hold = String::from_utf8_lossy(&data).contains("/hold");
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{marker}",
                    if hold { 10000 } else { marker.len() }
                );
                if c.write_all(response.as_bytes()).await.is_err() {
                    return;
                }
                if hold {
                    let mut b = [0];
                    let _ = tokio::time::timeout(Duration::from_secs(45), c.read(&mut b)).await;
                }
            });
        }
    });
    let port = port().await;
    let peer=server(root,"xray",json!({"log":{"loglevel":"none"},"inbounds":[{"listen":"127.0.0.1","port":port,"protocol":"vless","settings":{"clients":[{"id":ID}],"decryption":"none"}}],"outbounds":[{"protocol":"freedom","tag":"internet"},{"protocol":"freedom","tag":"fixture","settings":{"redirect":format!("127.0.0.1:{http_port}"),"finalRules":[{"action":"allow","network":"tcp","ip":["127.0.0.1/32"],"port":http_port}]}}],"routing":{"rules":[{"type":"field","ip":["198.51.100.10/32"],"port":"18080-18081","outboundTag":"fixture"}]}})).await;
    (peer, draft("vless", port).build().unwrap(), task)
}
fn compound_target(id: &str, process: Option<&str>) -> sbp_core::advanced::RouteRule {
    use sbp_core::route_policy::Condition;
    let mut conditions = vec![
        Condition {
            kind: "ip_cidr".into(),
            values: vec!["198.51.100.10/32".into()],
            negate: false,
        },
        Condition {
            kind: "port".into(),
            values: vec!["18080".into()],
            negate: false,
        },
        Condition {
            kind: "network".into(),
            values: vec!["tcp".into()],
            negate: false,
        },
    ];
    if let Some(process) = process {
        conditions.push(Condition {
            kind: "process_name".into(),
            values: vec![process.into()],
            negate: false,
        });
    }
    sbp_core::advanced::RouteRule {
        id: "two-exits".into(),
        name: "Selected app and target".into(),
        action: "profile".into(),
        target: id.into(),
        conditions,
        ..Default::default()
    }
}
#[tokio::test]
#[ignore = "Starts two local VLESS servers and exercises actual sing-box routes and connection API"]
async fn compound_routes_connections_and_independent_exits() {
    let root = root();
    let (_a, pa, ha) = routing_fixture(&root, "exit-A").await;
    let (mut b, pb, hb) = routing_fixture(&root, "exit-B").await;
    let mut settings = test_settings().await;
    settings.advanced.rules = vec![
        compound_target(&pb.id, None),
        sbp_core::advanced::RouteRule {
            id: "udp-exit".into(),
            name: "UDP through B".into(),
            action: "profile".into(),
            target: pb.id.clone(),
            conditions: vec![sbp_core::route_policy::Condition {
                kind: "network".into(),
                values: vec!["udp".into()],
                negate: false,
            }],
            ..Default::default()
        },
    ];
    let runtime = Runtime::new(root);
    runtime.validate(&pa, &settings).await.unwrap();
    runtime
        .connect_with_targets(vec![pa.clone()], settings.clone(), vec![pb.clone()])
        .await
        .unwrap();
    connected(&runtime).await;
    let client = reqwest::Client::builder()
        .no_proxy()
        .proxy(reqwest::Proxy::all(format!("http://127.0.0.1:{}", settings.proxy_port)).unwrap())
        .timeout(Duration::from_secs(8))
        .build()
        .unwrap();
    // The auxiliary worker starts independently; wait for it through actual traffic.
    let mut ready = false;
    for _ in 0..20 {
        if let Ok(r) = client.get("http://198.51.100.10:18080/").send().await
            && r.text().await.unwrap_or_default() == "exit-B"
        {
            ready = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    assert!(ready, "compound rule must select exit B");
    assert_eq!(
        client
            .get("http://198.51.100.10:18081/")
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap(),
        "exit-A",
        "port mismatch must fall through to A"
    );
    let response = client
        .get("http://198.51.100.10:18080/hold")
        .send()
        .await
        .unwrap();
    let connections = runtime.connections().await.unwrap();
    let row = connections
        .iter()
        .find(|c| c.port == 18080)
        .expect("actual live connection");
    assert_eq!(row.rule_id, "two-exits");
    assert_eq!(row.target, pb.id);
    assert_eq!(row.network, "tcp");
    runtime.close_connection(&row.id).await.unwrap();
    assert!(
        response.bytes().await.is_err(),
        "closing from connections must interrupt the socket"
    );

    use tokio::io::AsyncReadExt;
    let mut control = tokio::net::TcpStream::connect(("127.0.0.1", settings.proxy_port))
        .await
        .unwrap();
    control.write_all(&[5, 1, 0]).await.unwrap();
    let mut greeting = [0; 2];
    control.read_exact(&mut greeting).await.unwrap();
    assert_eq!(greeting, [5, 0]);
    control
        .write_all(&[5, 3, 0, 1, 0, 0, 0, 0, 0, 0])
        .await
        .unwrap();
    let mut bound = [0; 10];
    control.read_exact(&mut bound).await.unwrap();
    assert_eq!(bound[1], 0);
    let udp = tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap();
    udp.connect(("127.0.0.1", u16::from_be_bytes([bound[8], bound[9]])))
        .await
        .unwrap();
    let mut packet = vec![0, 0, 0, 1, 1, 1, 1, 1, 0, 53];
    packet.extend(
        b"\x53\x50\x01\x00\x00\x01\x00\x00\x00\x00\x00\x00\x07example\x03com\x00\x00\x01\x00\x01",
    );
    let mut answer = [0; 4096];
    let mut answered = false;
    for _ in 0..3 {
        udp.send(&packet).await.unwrap();
        if let Ok(Ok(size)) =
            tokio::time::timeout(Duration::from_secs(4), udp.recv(&mut answer)).await
        {
            assert!(size > 22);
            assert_eq!(answer[10..12], [0x53, 0x50]);
            answered = true;
            break;
        }
    }
    assert!(answered, "UDP must traverse the selected real transport");
    let rows = runtime.connections().await.unwrap();
    let row = rows
        .iter()
        .find(|c| c.network == "udp" && c.port == 53)
        .expect("actual UDP connection");
    assert_eq!(row.rule_id, "udp-exit");
    assert_eq!(row.target, pb.id);
    drop(control);
    // The pinned target can become the primary too. Both the matching rule and
    // its fallback must reach B through the shared transport without a loop.
    runtime
        .connect_with_targets(vec![pb.clone()], settings.clone(), vec![pb.clone()])
        .await
        .unwrap();
    connected(&runtime).await;
    for port in [18080, 18081] {
        assert_eq!(
            client
                .get(format!("http://198.51.100.10:{port}/"))
                .send()
                .await
                .unwrap()
                .text()
                .await
                .unwrap(),
            "exit-B",
            "primary and pinned target must share the same working exit"
        );
    }
    runtime
        .connect_with_targets(vec![pa], settings.clone(), vec![pb.clone()])
        .await
        .unwrap();
    connected(&runtime).await;
    b.kill().await.unwrap();
    let _ = b.wait().await;

    let failed = client.get("http://198.51.100.10:18080/").send().await;
    assert!(
        failed.is_err() || !failed.unwrap().status().is_success(),
        "dead selected exit must not bypass the rule"
    );
    assert_eq!(
        client
            .get("http://198.51.100.10:18081/")
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap(),
        "exit-A",
        "independent exit stays usable"
    );
    runtime.disconnect().await;
    ha.abort();
    hb.abort();
}
#[cfg(windows)]
#[tokio::test]
#[ignore = "Actual Windows TUN. Requires approving the short-lived helper UAC prompt"]
async fn compound_process_rules_use_real_windows_tun() {
    let root = root();
    let (_a, pa, ha) = routing_fixture(&root, "exit-A").await;
    let (_b, pb, hb) = routing_fixture(&root, "exit-B").await;
    let temp = tempfile::tempdir().unwrap();
    let curl = PathBuf::from(std::env::var("SystemRoot").unwrap()).join("System32/curl.exe");
    let other = temp.path().join("sbp-rule-client.exe");
    std::fs::copy(&curl, &other).unwrap();
    let mut settings = test_settings().await;
    settings.connection_mode = "vpn".into();
    settings.advanced.rules = vec![compound_target(&pb.id, Some("sbp-rule-client.exe"))];
    let runtime = Runtime::new(root);
    runtime
        .connect_with_targets(vec![pa], settings, vec![pb])
        .await
        .unwrap();
    connected(&runtime).await;
    tokio::time::sleep(Duration::from_secs(3)).await;
    for (exe, expected) in [(&curl, "exit-A"), (&other, "exit-B")] {
        let output = Command::new(exe)
            .args([
                "--noproxy",
                "*",
                "--silent",
                "--show-error",
                "--max-time",
                "12",
                "http://198.51.100.10:18080/",
            ])
            .output()
            .await
            .unwrap();
        assert_eq!(
            String::from_utf8_lossy(&output.stdout),
            expected,
            "{}: {}",
            exe.display(),
            String::from_utf8_lossy(&output.stderr)
        );
    }
    let mut hold = Command::new(&other)
        .args([
            "--noproxy",
            "*",
            "--silent",
            "--max-time",
            "30",
            "http://198.51.100.10:18080/hold",
        ])
        .stdout(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    tokio::time::sleep(Duration::from_secs(1)).await;
    let rows = runtime.connections().await.unwrap();
    let row = rows
        .iter()
        .find(|r| r.process.to_lowercase().contains("sbp-rule-client.exe") && r.port == 18080)
        .expect("TUN reports actual source process");
    assert_eq!(row.rule_id, "two-exits");
    runtime.close_connection(&row.id).await.unwrap();
    let _ = hold.wait().await;
    runtime.disconnect().await;
    ha.abort();
    hb.abort();
}

#[tokio::test]
#[ignore = "Starts a disposable Xray server and simulates failures of the probe origins"]
async fn manual_connection_survives_probe_outage() {
    let dir = root();
    let port_in = port().await;
    let settings = Settings {
        proxy_port: port().await,
        auto_switch: false,
        ..Default::default()
    };
    let profile = draft("vless", port_in).build().unwrap();
    let runtime = Runtime::new(dir.clone());
    let config = |blocked: Vec<&str>| {
        json!({
            "log":{"loglevel":"none"},
            "inbounds":[{"listen":"127.0.0.1","port":port_in,"protocol":"vless","settings":{"clients":[{"id":ID}],"decryption":"none"}}],
            "outbounds":[{"protocol":"freedom","tag":"internet"},{"protocol":"blackhole","tag":"deny"}],
            "routing":{"rules":[{"type":"field","domain":blocked,"outboundTag":"deny"}]}
        })
    };
    let mut origin = server(&dir, "xray", config(vec!["full:www.gstatic.com"])).await;
    runtime
        .connect(vec![profile.clone()], settings.clone())
        .await
        .unwrap();
    connected(&runtime).await;
    let first = sbp_runtime::diagnostics::events(0);
    assert!(first.iter().any(|e| e.code == "probe_fallback"));
    let after = first.last().unwrap().id;
    origin.kill().await.unwrap();
    let mut origin = server(
        &dir,
        "xray",
        config(vec!["full:www.gstatic.com", "full:cp.cloudflare.com"]),
    )
    .await;
    let client = reqwest::Client::builder()
        .no_proxy()
        .proxy(reqwest::Proxy::all(format!("http://127.0.0.1:{}", settings.proxy_port)).unwrap())
        .timeout(Duration::from_secs(12))
        .build()
        .unwrap();
    for _ in 0..4 {
        tokio::time::sleep(Duration::from_secs(6)).await;
        let reply = client.get("https://example.org/").send().await.unwrap();
        assert_eq!(reply.status(), 200);
        let status = runtime.status().await;
        assert_eq!(status.state, "connected");
        assert_eq!(status.profile_id.as_ref(), Some(&profile.id));
        assert_eq!(status.switches, 0);
    }
    let events = sbp_runtime::diagnostics::events(after);
    assert!(events.iter().any(|e| e.code == "health_check_failed"));
    assert_eq!(runtime.status().await.latency_ms, None);
    origin.kill().await.unwrap();
    let _origin = server(&dir, "xray", config(vec!["full:unavailable.invalid"])).await;
    tokio::time::timeout(Duration::from_secs(18), async {
        while runtime.status().await.latency_ms.is_none() {
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    })
    .await
    .expect("healthy endpoint was not detected");
    assert!(
        sbp_runtime::diagnostics::events(after)
            .iter()
            .any(|e| e.code == "health_restored")
    );
    assert_eq!(runtime.status().await.switches, 0);
    runtime.disconnect().await;
}
