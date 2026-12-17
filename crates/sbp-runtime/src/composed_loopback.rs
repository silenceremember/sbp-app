//! Local acceptance tests against the packaged engines. No OS proxy, TUN,
//! saved profile, temporary trust root, or public HTTP service is involved.
use super::*;
use sbp_core::{
    editor::{Draft, resolve},
    storage::Library,
};
use std::{io, net::SocketAddr, sync::atomic::AtomicUsize};
use tokio::{io::AsyncReadExt, net::TcpStream};

struct Fixture {
    addr: SocketAddr,
    hits: Arc<AtomicUsize>,
    task: JoinHandle<()>,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Fixture {
    // A relay only accepts an HTTP CONNECT to the exact loopback destination
    // registered for the next hop. An origin only answers our own test path.
    async fn new(next: Option<SocketAddr>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let hits = Arc::new(AtomicUsize::new(0));
        let count = hits.clone();
        let task = tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let hits = count.clone();
                tokio::spawn(async move {
                    let _ = respond(stream, next, hits).await;
                });
            }
        });
        Self { addr, hits, task }
    }

    fn hits(&self) -> usize {
        self.hits.load(Ordering::SeqCst)
    }

    fn profile(&self) -> Profile {
        Draft {
            group: "Loopback".into(),
            name: self.addr.to_string(),
            protocol: "http".into(),
            server: self.addr.ip().to_string(),
            port: self.addr.port(),
            ..Default::default()
        }
        .build()
        .unwrap()
    }

    fn sing_box_profile(&self) -> Profile {
        Draft {
            group: "Loopback".into(),
            name: self.addr.to_string(),
            protocol: "http".into(),
            raw_mode: true,
            raw_outbound: json!({
                "type":"http", "server": self.addr.ip().to_string(), "server_port": self.addr.port()
            })
            .to_string(),
            ..Default::default()
        }
        .build()
        .unwrap()
    }

    async fn stop(&self) {
        self.task.abort();
        while !self.task.is_finished() {
            tokio::task::yield_now().await;
        }
    }

    fn url(&self) -> String {
        format!("http://{}/health", self.addr)
    }
}

async fn respond(
    mut stream: TcpStream,
    next: Option<SocketAddr>,
    hits: Arc<AtomicUsize>,
) -> io::Result<()> {
    let mut head = Vec::new();
    while head.len() < 8192 && !head.ends_with(b"\r\n\r\n") {
        head.push(stream.read_u8().await?);
    }
    if !head.ends_with(b"\r\n\r\n") {
        return Ok(());
    }
    if let Some(dest) = next {
        if !head.starts_with(format!("CONNECT {dest} HTTP/").as_bytes()) {
            stream
                .write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n")
                .await?;
            return Ok(());
        }
        let mut upstream = TcpStream::connect(dest).await?;
        hits.fetch_add(1, Ordering::SeqCst);
        stream
            .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            .await?;
        tokio::io::copy_bidirectional(&mut stream, &mut upstream).await?;
    } else if head.starts_with(b"GET /speed HTTP/") {
        hits.fetch_add(1, Ordering::SeqCst);
        stream
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 1048576\r\nConnection: close\r\n\r\n")
            .await?;
        for _ in 0..64 {
            stream.write_all(&[0x5a; 16384]).await?;
        }
    } else if head.starts_with(b"GET /health HTTP/") {
        hits.fetch_add(1, Ordering::SeqCst);
        stream
            .write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n")
            .await?;
    }
    Ok(())
}

#[tokio::test]
#[ignore = "Requires SBP_TEST_ENGINE_DIR with packaged engines and a direct interface"]
async fn four_probes_use_their_own_relays_and_download_through_the_selected_one() {
    let runtime = Runtime::new(std::env::var_os("SBP_TEST_ENGINE_DIR").unwrap().into());
    let origin = Fixture::new(None).await;
    let a = Fixture::new(Some(origin.addr)).await;
    let b = Fixture::new(Some(origin.addr)).await;
    let c = Fixture::new(Some(origin.addr)).await;
    let d = Fixture::new(Some(origin.addr)).await;
    let profiles = [
        a.profile(),
        b.sing_box_profile(),
        c.profile(),
        d.sing_box_profile(),
    ];
    let settings = Settings {
        test_url: origin.url(),
        speed_test_url: origin.url().replace("/health", "/speed"),
        system_proxy: true,
        ..Default::default()
    };
    let test = |n: usize| runtime.test_profile(&profiles[n], &settings, "delay");
    let (a1, b1, c1, d1) = tokio::join!(test(0), test(1), test(2), test(3));
    for r in [a1, b1, c1, d1] {
        assert!(r.ok && r.latency_ms.is_some(), "{:?}", r.error);
    }
    assert_eq!(
        [a.hits(), b.hits(), c.hits(), d.hits(), origin.hits()],
        [1, 1, 1, 1, 4]
    );
    let speed = runtime.test_profile(&profiles[1], &settings, "speed").await;
    assert!(
        speed.ok && speed.mbps.is_some_and(|v| v > 0.0),
        "{:?}",
        speed.error
    );
    assert_eq!(speed.bytes, 1_048_576);
    assert_eq!(
        [a.hits(), b.hits(), c.hits(), d.hits(), origin.hits()],
        [1, 3, 1, 1, 6]
    );
}

async fn start(strategy: &str, profiles: Vec<Profile>, origin: &Fixture) -> EngineSession {
    let context = EngineContext {
        root: std::env::var_os("SBP_TEST_ENGINE_DIR")
            .expect("packaged engines")
            .into(),
        bootstrap: None,
    };
    let library = Library {
        profiles,
        ..Default::default()
    };
    let composition = Draft {
        group: "Loopback".into(),
        name: "Local test".into(),
        protocol: if strategy.is_empty() {
            "chain"
        } else {
            "policy"
        }
        .into(),
        members: library.profiles.iter().map(|p| p.id.clone()).collect(),
        strategy: strategy.into(),
        ..Default::default()
    }
    .build()
    .unwrap();
    let resolved = resolve(&library, &composition).unwrap();
    // Plain HTTP is used only by this in-memory engine fixture. Nothing is
    // persisted and the app's normal HTTPS URL validation is unchanged.
    let mut settings = Settings {
        test_url: origin.url(),
        dns: vec!["127.0.0.1".into()],
        ..Default::default()
    };
    settings.advanced.routing_mode = "global".into();
    settings.advanced.dns_mode = "engine".into();
    let mut session = start_routed(&context, &resolved, &settings, &Default::default())
        .await
        .unwrap();
    wait_healthy(&mut session, &settings.test_url)
        .await
        .unwrap();
    session
}

#[tokio::test]
#[ignore = "Requires SBP_TEST_ENGINE_DIR with packaged engines"]
async fn chain_obeys_order_and_never_skips_a_broken_hop() {
    let origin = Fixture::new(None).await;
    let second = Fixture::new(Some(origin.addr)).await;
    let first = Fixture::new(Some(second.addr)).await;
    let session = start("", vec![first.profile(), second.profile()], &origin).await;
    let before = [first.hits(), second.hits(), origin.hits()];
    probe(&session.endpoint, &origin.url()).await.unwrap();
    assert_eq!(
        [first.hits(), second.hits(), origin.hits()],
        before.map(|n| n + 1)
    );
    first.stop().await;
    let before = [second.hits(), origin.hits()];
    assert!(probe(&session.endpoint, &origin.url()).await.is_err());
    assert_eq!([second.hits(), origin.hits()], before);
}

#[tokio::test]
#[ignore = "Requires SBP_TEST_ENGINE_DIR with packaged engines"]
async fn round_robin_uses_both_exits() {
    let origin = Fixture::new(None).await;
    let first = Fixture::new(Some(origin.addr)).await;
    let second = Fixture::new(Some(origin.addr)).await;
    let session = start(
        "roundRobin",
        vec![first.profile(), second.profile()],
        &origin,
    )
    .await;
    let before = [first.hits(), second.hits(), origin.hits()];
    for _ in 0..6 {
        probe(&session.endpoint, &origin.url()).await.unwrap();
    }
    assert_eq!(first.hits() - before[0], 3);
    assert_eq!(second.hits() - before[1], 3);
    assert_eq!(origin.hits() - before[2], 6);
}

#[tokio::test]
#[ignore = "Requires SBP_TEST_ENGINE_DIR with packaged engines"]
async fn fallback_reaches_second_exit_when_first_is_down() {
    let origin = Fixture::new(None).await;
    let first = Fixture::new(Some(origin.addr)).await;
    let second = Fixture::new(Some(origin.addr)).await;
    first.stop().await;
    let session = start("fallback", vec![first.profile(), second.profile()], &origin).await;
    let before = [second.hits(), origin.hits()];
    probe(&session.endpoint, &origin.url()).await.unwrap();
    assert_eq!([second.hits(), origin.hits()], before.map(|n| n + 1));
    assert_eq!(first.hits(), 0);
}

#[tokio::test]
#[ignore = "Requires SBP_TEST_ENGINE_DIR with packaged engines"]
async fn mixed_chain_crosses_both_engines_and_fails_if_exit_stops() {
    let origin = Fixture::new(None).await;
    let exit = Fixture::new(Some(origin.addr)).await;
    let middle = Fixture::new(Some(exit.addr)).await;
    let first = Fixture::new(Some(middle.addr)).await;
    let session = start(
        "",
        vec![first.profile(), middle.sing_box_profile(), exit.profile()],
        &origin,
    )
    .await;
    let before = [first.hits(), middle.hits(), exit.hits(), origin.hits()];
    probe(&session.endpoint, &origin.url()).await.unwrap();
    assert_eq!(
        [first.hits(), middle.hits(), exit.hits(), origin.hits()],
        before.map(|n| n + 1)
    );
    exit.stop().await;
    let before = origin.hits();
    assert!(probe(&session.endpoint, &origin.url()).await.is_err());
    assert_eq!(origin.hits(), before);
}

async fn check_policy(strategy: &str) {
    let origin = Fixture::new(None).await;
    let first = Fixture::new(Some(origin.addr)).await;
    let second = Fixture::new(Some(origin.addr)).await;
    let session = start(
        strategy,
        vec![first.profile(), second.sing_box_profile()],
        &origin,
    )
    .await;
    let before = [first.hits(), second.hits(), origin.hits()];
    for _ in 0..6 {
        probe(&session.endpoint, &origin.url()).await.unwrap();
    }
    // Latency and load balancers can run their own health probes concurrently.
    assert!(first.hits() - before[0] + second.hits() - before[1] >= 6);
    assert!(origin.hits() - before[2] >= 6);
}

#[tokio::test]
#[ignore = "Requires SBP_TEST_ENGINE_DIR with packaged engines"]
async fn random_routes_requests_to_configured_exits() {
    check_policy("random").await;
}

#[tokio::test]
#[ignore = "Requires SBP_TEST_ENGINE_DIR with packaged engines"]
async fn least_ping_routes_requests_to_configured_exits() {
    check_policy("leastPing").await;
}

#[tokio::test]
#[ignore = "Requires SBP_TEST_ENGINE_DIR with packaged engines"]
async fn least_load_routes_requests_to_configured_exits() {
    check_policy("leastLoad").await;
}
