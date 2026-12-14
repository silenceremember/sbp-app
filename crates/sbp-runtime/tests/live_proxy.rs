use sbp_core::{profiles::import_link, storage::Settings};
use sbp_runtime::Runtime;
use serde_json::json;
use std::{
    path::Path,
    process::Stdio,
    time::{Duration, Instant},
};
use tokio::{
    io::AsyncWriteExt,
    net::TcpListener,
    process::{Child, Command},
};

async fn port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .await
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

async fn server(root: &Path, port: u16) -> Child {
    let mut command = Command::new(root.join(format!("xray{}", std::env::consts::EXE_SUFFIX)));
    command
        .args(["run", "-config", "stdin:"])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let mut process = command.spawn().unwrap();
    let config = json!({"log":{"loglevel":"none"},"inbounds":[{"listen":"127.0.0.1","port":port,"protocol":"vless","settings":{"clients":[{"id":"00000000-0000-4000-8000-000000000001"}],"decryption":"none"}}],"outbounds":[{"protocol":"freedom"}]});
    process
        .stdin
        .as_mut()
        .unwrap()
        .write_all(config.to_string().as_bytes())
        .await
        .unwrap();
    process.stdin.take();
    process
}

async fn connected(runtime: &Runtime, id: &str) {
    let deadline = Instant::now() + Duration::from_secs(100);
    while Instant::now() < deadline {
        let state = runtime.status().await;
        assert_ne!(
            state.state, "failed",
            "Connection failed: {:?}",
            state.error
        );
        if state.state == "connected" && state.profile_id.as_deref() == Some(id) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    panic!("connection timed out");
}

#[tokio::test]
#[ignore = "Requires packaged Xray and HTTPS internet; run in Windows acceptance job"]
async fn actual_vless_https_socks_http_and_failover() {
    let root = std::env::var_os("SBP_TEST_ENGINE_DIR").expect("SBP_TEST_ENGINE_DIR is required");
    let root = Path::new(&root);
    let first_port = port().await;
    let second_port = port().await;
    let proxy_port = port().await;
    let mut first = server(root, first_port).await;
    let mut second = server(root, second_port).await;
    let profile1 = import_link(&format!(
        "vless://00000000-0000-4000-8000-000000000001@127.0.0.1:{first_port}?security=none#first"
    ))
    .unwrap();
    let profile2 = import_link(&format!(
        "vless://00000000-0000-4000-8000-000000000001@127.0.0.1:{second_port}?security=none#second"
    ))
    .unwrap();
    let id1 = profile1.id.clone();
    let id2 = profile2.id.clone();
    let runtime = Runtime::new(root.into());
    let settings = Settings {
        proxy_port,
        auto_switch: true,
        ..Settings::default()
    };
    runtime
        .connect(vec![profile1, profile2], settings)
        .await
        .unwrap();
    connected(&runtime, &id1).await;
    assert!(
        sbp_runtime::diagnostics::udp_dns(proxy_port).await,
        "UDP DNS did not cross VLESS"
    );
    for scheme in ["socks5h", "http"] {
        let client = reqwest::Client::builder()
            .no_proxy()
            .proxy(reqwest::Proxy::all(format!("{scheme}://127.0.0.1:{proxy_port}")).unwrap())
            .timeout(Duration::from_secs(15))
            .build()
            .unwrap();
        assert_eq!(
            client
                .get("https://www.gstatic.com/generate_204")
                .send()
                .await
                .unwrap()
                .status(),
            204
        );
    }
    first.kill().await.unwrap();
    first.wait().await.unwrap();
    connected(&runtime, &id2).await;
    assert!(
        sbp_runtime::diagnostics::udp_dns(proxy_port).await,
        "UDP did not recover after failover"
    );
    let client = reqwest::Client::builder()
        .no_proxy()
        .proxy(reqwest::Proxy::all(format!("socks5h://127.0.0.1:{proxy_port}")).unwrap())
        .timeout(Duration::from_secs(15))
        .build()
        .unwrap();
    assert_eq!(
        client
            .get("https://www.gstatic.com/generate_204")
            .send()
            .await
            .unwrap()
            .status(),
        204
    );
    let status = runtime.status().await;
    assert!(status.switches >= 1);
    assert!(status.sent > 0 && status.received > 0);
    runtime.disconnect().await;
    assert!(
        client
            .get("https://www.gstatic.com/generate_204")
            .send()
            .await
            .is_err()
    );
    second.kill().await.unwrap();
    second.wait().await.unwrap();
}
