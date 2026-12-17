//! Manual XHTTP startup is separate from route failover. Each local startup
//! has its own deadline. A full built-in HTTPS round needs 1.5 s + 5 s,
//! even when the first origin never responds.
use super::{Details, Endpoint, Engine, EngineSession, Probe, Profile, check_connection};
use std::time::Duration;
use tokio::time::{Instant, sleep, timeout, timeout_at};

pub(super) const LOCAL_BUDGET: Duration = Duration::from_secs(5);
pub(super) const RETRY_DELAY: Duration = Duration::from_millis(350);
const ROUND_BUDGET: Duration = Duration::from_secs(7);

pub(super) fn eligible(profile: &Profile, count: usize, shared: bool) -> bool {
    count == 1
        && !shared
        && profile.engine == Engine::Xray
        && profile.protocol == "vless"
        && profile.config["streamSettings"]["network"] == "xhttp"
}

#[derive(Debug, PartialEq, Eq)]
enum Decision {
    Restart,
    Repeat,
    Stop(&'static str),
}

fn decide(failure: &Probe, last_round: bool) -> Decision {
    let codes = failure.earlier_error.into_iter().chain([failure.code]);
    for code in codes {
        if !matches!(
            code,
            "probe_timeout" | "probe_connect_failed" | "probe_transport_failed"
        ) {
            return Decision::Stop(code);
        }
    }
    let timed_out = failure.code == "probe_timeout"
        && failure.earlier_error.is_none_or(|e| e == "probe_timeout");
    match (last_round, timed_out) {
        (false, true) => Decision::Restart,
        (false, false) => Decision::Repeat,
        (true, true) => Decision::Stop("xhttp_probe_timeout"),
        (true, false) => Decision::Stop("connection_probe_failed"),
    }
}

pub(super) async fn check(
    engine: &mut EngineSession,
    endpoint: &Endpoint,
    url: &str,
    local_deadline: Instant,
    restarted: bool,
) -> Result<u64, &'static str> {
    timeout_at(local_deadline, async {
        engine.wait_for_listener().await?;
        // A routed profile has a local sing-box listener and a second,
        // private Xray listener. Only the latter is used for HTTPS.
        if let Some(child) = engine.children.first_mut() {
            child.wait_for_listener().await?;
        }
        Ok(())
    })
    .await
    .unwrap_or(Err("xhttp_listener_timeout"))?;

    // No detached work. Aborting the connection worker cancels both the
    // pending request and any retry delay. Worst case 2 * (5 + 7) + 0.35 s.
    let mut last_round = restarted;
    loop {
        engine.check_alive()?;
        Details::default().info(if last_round {
            "xhttp_probe_retry"
        } else {
            "probe_started"
        });
        let result = timeout(ROUND_BUDGET, check_connection(endpoint, url, true))
            .await
            .map_err(|_| "probe_timeout")?;
        engine.check_alive()?;
        match result {
            Ok(reply) => {
                Details::probe(reply.ms, reply.status).info("probe_ok");
                return Ok(reply.ms);
            }
            Err(error) => {
                error.warn();
                match decide(&error, last_round) {
                    Decision::Stop(reason) => return Err(reason),
                    Decision::Restart => return Err("xhttp_restart_required"),
                    Decision::Repeat => {
                        last_round = true;
                        sleep(RETRY_DELAY).await;
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sbp_core::profiles::import_link;

    fn error(code: &'static str, earlier_error: Option<&'static str>) -> Probe {
        Probe {
            code,
            earlier_error,
            ms: 5000,
            status: None,
        }
    }

    #[test]
    fn only_a_single_unshared_xhttp_profile_is_eligible() {
        let mut profile = import_link("vless://test@example.test:443?type=xhttp").unwrap();
        assert!(eligible(&profile, 1, false));
        assert!(!eligible(&profile, 2, false));
        assert!(!eligible(&profile, 1, true));
        profile.protocol = "chain".into();
        assert!(!eligible(&profile, 1, false));
        profile.protocol = "vless".into();
        profile.config["streamSettings"]["network"] = "ws".into();
        assert!(!eligible(&profile, 1, false));
    }

    #[test]
    fn timeouts_can_restart_once_only_if_all_origins_timed_out() {
        for first in [None, Some("probe_timeout")] {
            let failure = error("probe_timeout", first);
            assert_eq!(decide(&failure, false), Decision::Restart);
            assert_eq!(
                decide(&failure, true),
                Decision::Stop("xhttp_probe_timeout")
            );
        }
        for code in ["probe_connect_failed", "probe_transport_failed"] {
            let first = error(code, None);
            let second = error("probe_timeout", None);
            for failure in [error(code, None).after(&second), second.after(&first)] {
                assert_eq!(decide(&failure, false), Decision::Repeat);
                assert_eq!(
                    decide(&failure, true),
                    Decision::Stop("connection_probe_failed")
                );
            }
        }
    }

    #[test]
    fn failure_order_never_hides_a_tls_or_http_error() {
        for code in [
            "probe_tls_failed",
            "probe_http_status",
            "authentication_failed",
        ] {
            for failure in [
                error("probe_timeout", Some(code)),
                error(code, Some("probe_timeout")),
            ] {
                assert_eq!(decide(&failure, false), Decision::Stop(code));
                assert_eq!(decide(&failure, true), Decision::Stop(code));
            }
        }
    }

    #[tokio::test]
    #[ignore = "Requires SBP_TEST_ENGINE_DIR with packaged Xray and sing-box, loopback only"]
    async fn stalled_loopback_retries_once_and_disconnect_cancels_the_worker() {
        use crate::{Runtime, Settings, bind_proxy, diagnostics};
        // The socket completes TCP locally but intentionally never replies.
        // No real server, system proxy, TUN or user configuration is touched.
        let stalled = bind_proxy(0).await.unwrap();
        let profile = import_link(&format!(
            "vless://00000000-0000-4000-8000-000000000001@{}?type=xhttp",
            stalled.local_addr().unwrap()
        ))
        .unwrap();
        let port = bind_proxy(0).await.unwrap().local_addr().unwrap().port();
        let mut settings = Settings {
            test_url: "https://127.0.0.1/health".into(),
            dns: vec!["127.0.0.1".into()],
            proxy_port: port,
            ..Default::default()
        };
        settings.advanced.routing_mode = "global".into();
        settings.advanced.dns_mode = "engine".into();
        let runtime = Runtime::new(std::env::var_os("SBP_TEST_ENGINE_DIR").unwrap().into());
        for cancel in [false, true] {
            let after = diagnostics::events(0).last().map_or(0, |event| event.id);
            runtime
                .connect(vec![profile.clone()], settings.clone())
                .await
                .unwrap();
            timeout(Duration::from_secs(27), async {
                loop {
                    let state = runtime.status().await;
                    assert_eq!(state.profile_id.as_deref(), Some(profile.id.as_str()));
                    assert_eq!(state.switches, 0);
                    if cancel
                        && diagnostics::events(after)
                            .iter()
                            .any(|e| e.code == "xhttp_restart")
                    {
                        runtime.disconnect().await;
                        sleep(RETRY_DELAY + Duration::from_millis(100)).await;
                        assert_eq!(runtime.status().await.state, "disconnected");
                        break;
                    }
                    if state.state == "failed" {
                        assert!(!cancel);
                        assert_eq!(state.error.as_deref(), Some("xhttp_probe_timeout"));
                        break;
                    }
                    sleep(Duration::from_millis(20)).await;
                }
            })
            .await
            .unwrap();
            let events = diagnostics::events(after);
            let count = |code: &str| events.iter().filter(|e| e.code == code).count();
            assert_eq!(count("xhttp_restart"), 1);
            assert_eq!(count("xhttp_probe_retry"), usize::from(!cancel));
            assert_eq!(count("xhttp_probe_timeout"), usize::from(!cancel));
            assert_eq!(count("engine_starting"), if cancel { 1 } else { 2 });
            assert!(bind_proxy(port).await.is_ok());
        }
    }
}
