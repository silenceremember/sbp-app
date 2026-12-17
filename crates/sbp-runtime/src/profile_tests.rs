use super::*;

#[derive(Clone, Serialize)]
pub struct TestResult {
    pub kind: String,
    pub ok: bool,
    pub latency_ms: Option<u64>,
    pub mbps: Option<f64>,
    pub bytes: u64,
    pub error: Option<String>,
    pub tested_at: i64,
}
impl Runtime {
    /// Reuse the active transport for probes. A second instance could take over
    /// the device's WireGuard session or join the same conference twice.
    pub async fn test_profile(
        &self,
        profile: &Profile,
        settings: &Settings,
        kind: &str,
    ) -> TestResult {
        let mut result = TestResult {
            kind: kind.into(),
            ok: false,
            latency_ms: None,
            mbps: None,
            bytes: 0,
            error: None,
            tested_at: sbp_core::subscription::now(),
        };
        #[cfg(windows)]
        let check_route = matches!(kind, "delay" | "speed");
        #[cfg(windows)]
        if check_route && let Err(error) = probe_route::check(profile) {
            result.error = Some(error.into());
            return result;
        }
        let attempt = async {
            if kind == "tcp" {
                if profile.port == 0
                    || profile.server.is_empty()
                    || matches!(profile.engine, Engine::AmneziaWg)
                    || matches!(
                        profile.protocol.as_str(),
                        "hysteria2" | "tuic" | "wireguard"
                    )
                {
                    return Err("tcp_test_not_applicable");
                }
                let now = Instant::now();
                tokio::time::timeout(
                    Duration::from_secs(5),
                    tokio::net::TcpStream::connect((profile.server.as_str(), profile.port)),
                )
                .await
                .map_err(|_| "tcp_test_failed")?
                .map_err(|_| "tcp_test_failed")?;
                result.latency_ms = Some(now.elapsed().as_millis() as u64);
            } else if kind == "delay" || kind == "speed" {
                let peers = awg_identity::session(std::slice::from_ref(profile), &[])?;
                let session = self.operation.lock().await;
                let requested = session_profiles(std::iter::once(profile));
                let active = match session.as_ref() {
                    Some(s)
                        if !s.profile_ids.is_disjoint(&requested)
                            || !s.awg_peers.is_disjoint(&peers) =>
                    {
                        let backend = s.endpoint.borrow();
                        let (_, endpoint) = backend
                            .as_ref()
                            .and_then(|b| b.probe.as_ref())
                            .filter(|(id, _)| id == &profile.id)
                            .ok_or("profile_test_in_use")?;
                        Some(endpoint.clone())
                    }
                    _ => None,
                };
                #[cfg(windows)]
                let bootstrap = session
                    .as_ref()
                    .and_then(|s| s.vpn.as_ref())
                    .and_then(|c| c.bootstrap.clone());
                #[cfg(not(windows))]
                let bootstrap = None;
                drop(session);
                // Measure the selected transport's private SOCKS listener. A second
                // router would apply unrelated rules and waste a process per test.
                let (endpoint, _engine) = if let Some(endpoint) = active {
                    let probe = check_connection(&endpoint, &settings.test_url, false)
                        .await
                        .map_err(|_| "profile_test_no_response")?;
                    result.latency_ms = Some(probe.ms);
                    (endpoint, None)
                } else {
                    let mut isolated = settings.clone();
                    isolated.connection_mode = "proxy".into();
                    isolated.auto_switch = false;
                    isolated.system_proxy = false;
                    isolated.advanced.routing_mode = "global".into();
                    isolated.advanced.rules.clear();
                    isolated.advanced.dns_mode = "engine".into();
                    isolated.advanced.xray_template.clear();
                    isolated.advanced.singbox_template.clear();
                    let root = self.root.read().await.clone();
                    let context = EngineContext { root, bootstrap };
                    let mut engine = start_composed(&context, profile, &isolated, None, 0).await?;
                    let ready = wait_healthy(&mut engine, &settings.test_url);
                    // Do not wait out the full connection budget for unresponsive
                    // leaf transports. Rooms and composed profiles can need longer.
                    let health = if profile.engine == Engine::Bypass
                        || matches!(profile.protocol.as_str(), "chain" | "policy" | "custom")
                    {
                        ready.await
                    } else {
                        tokio::time::timeout(Duration::from_secs(12), ready)
                            .await
                            .unwrap_or(Err("connection_probe_failed"))
                    };
                    result.latency_ms = Some(match health {
                        Ok(ms) => ms,
                        Err(error) => {
                            let metrics = engine.metrics.read().await;
                            return Err(if profile.engine == Engine::AmneziaWg {
                                awg_startup_failure(error, &metrics)
                            } else {
                                room_failure(&profile.protocol, error, &metrics)
                            });
                        }
                    });
                    (engine.endpoint.clone(), Some(engine))
                };
                if kind == "speed" {
                    let proxy =
                        reqwest::Proxy::all(format!("socks5h://127.0.0.1:{}", endpoint.port))
                            .map_err(|_| "proxy_invalid")?
                            .basic_auth(&endpoint.username, &endpoint.password);
                    let client = reqwest::Client::builder()
                        .no_proxy()
                        .proxy(proxy)
                        .timeout(Duration::from_secs(
                            settings.advanced.network.test_timeout_secs.into(),
                        ))
                        .redirect(reqwest::redirect::Policy::none())
                        .build()
                        .map_err(|_| "probe_client_failed")?;
                    let now = Instant::now();
                    let mut response = client
                        .get(&settings.speed_test_url)
                        .header("Accept-Encoding", "identity")
                        .send()
                        .await
                        .map_err(|_| "speed_test_failed")?;
                    if !response.status().is_success() {
                        return Err("speed_test_failed");
                    }
                    let limit = u64::from(settings.advanced.network.speed_test_mib) * 1024 * 1024;
                    while result.bytes < limit
                        && now.elapsed()
                            < Duration::from_secs(
                                settings.advanced.network.test_timeout_secs.into(),
                            )
                    {
                        let Some(chunk) =
                            response.chunk().await.map_err(|_| "speed_test_failed")?
                        else {
                            break;
                        };
                        result.bytes += (chunk.len() as u64).min(limit - result.bytes);
                    }
                    if result.bytes < 65536 {
                        return Err("speed_test_too_small");
                    }
                    result.mbps =
                        Some(result.bytes as f64 * 8.0 / now.elapsed().as_secs_f64() / 1_000_000.0);
                }
            } else {
                return Err("invalid_test_kind");
            }
            Ok::<_, &'static str>(())
        };
        match tokio::time::timeout(
            Duration::from_secs(45 + u64::from(settings.advanced.network.test_timeout_secs)),
            attempt,
        )
        .await
        {
            Ok(Ok(())) => result.ok = true,
            Ok(Err(e)) => result.error = Some(e.into()),
            Err(_) => result.error = Some("test_timeout".into()),
        }
        #[cfg(windows)]
        if check_route && let Err(error) = probe_route::check(profile) {
            // A VPN or network change during the download invalidates its timing.
            result.ok = false;
            result.latency_ms = None;
            result.mbps = None;
            result.error = Some(error.into());
        }
        result
    }
}
