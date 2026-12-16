//! Acceptance check against the packaged router. All endpoints are loopback.
use super::*;
use sbp_core::advanced::RouteRule;
use std::collections::BTreeMap;
use tokio::{io::AsyncReadExt, net::TcpStream};

async fn listener() -> TcpListener {
    TcpListener::bind("127.0.0.1:0").await.unwrap()
}

fn port(listener: &TcpListener) -> u16 {
    listener.local_addr().unwrap().port()
}

async fn echo(listener: TcpListener) {
    let (mut client, _) = listener.accept().await.unwrap();
    let mut buf = [0; 4096];
    assert!(client.read(&mut buf).await.unwrap() > 0);
    client
        .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
        .await
        .unwrap();
    client.shutdown().await.unwrap();
}

#[tokio::test]
#[ignore = "Requires SBP_TEST_ENGINE_DIR with packaged sing-box"]
async fn real_router_http_connect_socks_and_reject() {
    tokio::time::timeout(Duration::from_secs(30), run())
        .await
        .unwrap();
}

async fn run() {
    let root = std::env::var_os("SBP_TEST_ENGINE_DIR").unwrap().into();
    let context = EngineContext {
        root,
        bootstrap: None,
    };
    let mut profile = sbp_core::profiles::import_link(
        "vless://11111111-1111-4111-8111-111111111111@127.0.0.1:443?security=none",
    )
    .unwrap();
    // The local SOCKS transport in this test replaces an external server.
    profile.engine = Engine::SingBox;
    profile.protocol = "custom".into();
    profile.config = json!({"outbounds":[{"type":"direct","tag":"loopback"}]});
    let direct = listener().await;
    let proxied = listener().await;
    let denied = listener().await;
    let direct_port = port(&direct);
    let proxy_port = port(&proxied);
    let deny_port = port(&denied);
    let mut settings = Settings {
        connection_mode: "proxy".into(),
        system_proxy: false,
        ..Settings::default()
    };
    settings.advanced.rules = [(direct_port, "direct"), (deny_port, "block")]
        .into_iter()
        .map(|(port, action)| RouteRule {
            kind: "port".into(),
            value: port.to_string(),
            action: action.into(),
            ..Default::default()
        })
        .collect();
    let mut engine = start_routed(&context, &profile, &settings, &BTreeMap::new())
        .await
        .unwrap();
    loop {
        engine.check_alive().unwrap();
        if proxy::open_authenticated(&engine.endpoint).await.is_ok()
            && proxy::open_authenticated(&engine.children[0].endpoint)
                .await
                .is_ok()
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    let log = traffic::Journal::default();
    let frontend = listener().await;
    let local = frontend.local_addr().unwrap();
    let (_tx, rx) = watch::channel(Some(proxy::Backend {
        endpoint: engine.endpoint.clone(),
        probe: None,
        registry: engine.registry.clone(),
    }));
    let server = tokio::spawn(proxy::serve(
        frontend,
        rx,
        Default::default(),
        None,
        false,
        Some(log.clone()),
    ));
    let direct_service = tokio::spawn(echo(direct));
    let proxy_service = tokio::spawn(echo(proxied));
    for (protocol, port) in [
        ("HTTP", direct_port),
        ("CONNECT", proxy_port),
        ("SOCKS5", deny_port),
    ] {
        let mut client = TcpStream::connect(local).await.unwrap();
        let dest = format!("127.0.0.1:{port}");
        let path = "/secret-path?key=secret-query";
        let target = if protocol == "HTTP" {
            format!("http://{dest}{path}")
        } else {
            path.to_string()
        };
        let req = format!("GET {target} HTTP/1.1\r\nHost: {dest}\r\nCookie: secret-cookie\r\n\r\n");
        let mut request = match protocol {
            "CONNECT" => format!("CONNECT {dest} HTTP/1.1\r\nHost: {dest}\r\n\r\n").into_bytes(),
            "SOCKS5" => {
                let mut bytes = vec![5, 1, 0, 5, 1, 0];
                bytes.extend(proxy::domain_address("127.0.0.1", port).unwrap());
                bytes
            }
            _ => Vec::new(),
        };
        request.extend_from_slice(req.as_bytes());
        client.write_all(&request).await.unwrap();
        let mut reply = Vec::new();
        let result = client.read_to_end(&mut reply).await;
        if port != deny_port {
            result.unwrap();
            assert!(reply.ends_with(b"\r\n\r\nok"));
        }
    }
    direct_service.await.unwrap();
    proxy_service.await.unwrap();
    tokio::time::sleep(Duration::from_millis(200)).await;
    server.abort();
    let entries = log.events(0);
    let text = serde_json::to_string(&entries).unwrap();
    assert!(!text.contains("secret"));
    assert_eq!(entries.len(), 3, "{text}");
    for (port, protocol, route, state) in [
        (direct_port, "HTTP", "direct", "connected"),
        (proxy_port, "CONNECT", "proxy", "connected"),
        (deny_port, "SOCKS5", "block", "failed"),
    ] {
        let event = entries.iter().find(|e| e.port == port).unwrap();
        assert_eq!(
            (event.protocol, event.route, event.state),
            (protocol, route, state),
            "{text}"
        );
        assert_eq!(event.host, "127.0.0.1");
        if route == "proxy" {
            assert_eq!(event.target, profile.id);
        }
    }
}
