use rand::RngCore;
use std::{path::Path, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
};

#[link(name = "shell32")]
unsafe extern "system" {
    fn ShellExecuteW(
        window: *mut core::ffi::c_void,
        operation: *const u16,
        file: *const u16,
        parameters: *const u16,
        directory: *const u16,
        show: i32,
    ) -> *mut core::ffi::c_void;
}

fn wide(value: &std::ffi::OsStr) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    value.encode_wide().chain(Some(0)).collect()
}

// Only the first hop of a chain opens a physical connection. Do not resolve
// hostnames here: an unrelated CDN address must not become a host route.
pub fn peer_ips<'a>(
    profiles: impl Iterator<Item = &'a sbp_core::profiles::Profile>,
) -> Vec<std::net::IpAddr> {
    fn collect(
        protocol: &str,
        server: &str,
        config: &serde_json::Value,
        ips: &mut std::collections::BTreeSet<std::net::IpAddr>,
    ) {
        if matches!(protocol, "chain" | "policy") {
            if let Some(members) = config["resolved_members"].as_array() {
                for member in members {
                    collect(
                        member["protocol"].as_str().unwrap_or_default(),
                        member["server"].as_str().unwrap_or_default(),
                        &member["config"],
                        ips,
                    );
                    if protocol == "chain" {
                        break;
                    }
                }
            }
        } else if protocol != "custom"
            && !protocol.starts_with("bypass-")
            && let Ok(ip) = server.trim_matches(['[', ']']).parse::<std::net::IpAddr>()
        {
            ips.insert(ip);
        }
    }
    let mut ips = std::collections::BTreeSet::new();
    for profile in profiles {
        collect(
            &profile.protocol,
            &profile.server,
            &profile.config,
            &mut ips,
        );
    }
    ips.into_iter().collect()
}

pub struct Control {
    stream: TcpStream,
    dns_reset: bool,
    peer_routes: bool,
    pub(super) bootstrap: Option<super::Bootstrap>,
    // The adapter and its selectors outlive individual transports. Keep
    // monitoring them during reconnects and handoffs to another profile.
    zapret: Option<super::zapret::Watch>,
}

impl Control {
    // The helper closes the control stream after shutting down its adapter.
    // Wait for that acknowledgement before a fresh session reuses the GUID.
    pub(super) async fn stop(mut self) -> Result<(), &'static str> {
        let close = async {
            self.stream.shutdown().await?;
            self.stream.read(&mut [0u8; 1]).await
        };
        match tokio::time::timeout(Duration::from_secs(3), close).await {
            Ok(Ok(0)) => Ok(()),
            _ => Err("vpn_shutdown_failed"),
        }
    }

    fn ready(stream: TcpStream, result: &serde_json::Value) -> Result<Self, &'static str> {
        if result["ready"] != true {
            if result["error"] == "vpn_adapter_not_ready" {
                return Err("vpn_adapter_not_ready");
            }
            return Err("vpn_start_failed");
        }
        let bootstrap = if let Some(info) = result.get("bootstrap") {
            let key = info["key"]
                .as_str()
                .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
                .ok_or("vpn_control_failed")?;
            let port = info["port"]
                .as_u64()
                .and_then(|p| u16::try_from(p).ok())
                .filter(|&p| p >= 1024)
                .ok_or("vpn_control_failed")?;
            Some(super::Bootstrap {
                key: key.to_owned(),
                port,
            })
        } else {
            None
        };
        Ok(Self {
            stream,
            bootstrap,
            zapret: None,
            // Legacy helpers shut down on any input line after the handshake.
            dns_reset: result["dns_reset"] == true,
            peer_routes: result["peer_routes"] == true,
        })
    }

    /// Called only between sessions with exclusive ownership of the socket.
    /// An unacknowledged reset invalidates the control channel; the caller
    /// drops it so the helper removes its routes rather than silently persisting.
    pub async fn reset_dns(&mut self) -> Result<bool, &'static str> {
        if !self.dns_reset {
            return Ok(false);
        }
        self.command(b"reset_dns\n", "dns_reset").await?;
        Ok(true)
    }

    pub async fn set_peers(&mut self, peers: &[std::net::IpAddr]) -> Result<(), &'static str> {
        if !self.peer_routes {
            return Ok(());
        }
        let line = format!("{}\n", serde_json::json!({"peers":peers}));
        self.command(line.as_bytes(), "peer_routes")
            .await
            .map_err(|_| "vpn_peer_route_failed")
    }

    async fn command(&mut self, request: &[u8], key: &str) -> Result<(), &'static str> {
        let reset = async {
            self.stream.write_all(request).await?;
            let mut line = String::new();
            BufReader::new(&mut self.stream)
                .take(128)
                .read_line(&mut line)
                .await?;
            Ok::<_, std::io::Error>(
                line.ends_with('\n')
                    && serde_json::from_str::<serde_json::Value>(&line)
                        .is_ok_and(|reply| reply[key] == true),
            )
        };
        match tokio::time::timeout(Duration::from_secs(2), reset).await {
            Ok(Ok(true)) => Ok(()),
            _ => Err("vpn_control_failed"),
        }
    }
}

// Between commands the only permitted helper response is EOF. The old
// worker is joined before reset_dns so it cannot consume the acknowledgement.
pub fn alive(control: &Control) -> bool {
    matches!(control.stream.try_read(&mut [0]), Err(e) if e.kind() == std::io::ErrorKind::WouldBlock)
}

pub async fn wait_for_exit(control: &Control) -> &'static str {
    while control.stream.readable().await.is_ok() && alive(control) {}
    "vpn_helper_exited"
}

// Windows sends system DNS to the TUN adapter. For the untouched automatic
// setting use the helper's encrypted resolver over the selected SOCKS transport.
// A numeric DoH endpoint avoids resolving its own hostname through the TUN.
// Explicit server lists, direct DNS and manual remote resolvers take precedence.
fn device_dns(settings: &sbp_core::storage::Settings) -> Result<serde_json::Value, &'static str> {
    if settings.advanced.dns_mode == "engine"
        && settings.advanced.network.dns_remote.is_empty()
        && settings.dns == sbp_core::storage::Settings::default().dns
    {
        let mut automatic = settings.clone();
        automatic.advanced.network.dns_remote = "https://1.1.1.1/dns-query".into();
        return sbp_core::network::dns(&automatic, "tunnel", "transport");
    }
    sbp_core::network::dns(settings, "tunnel", "transport")
}

/// Only the short-lived TUN helper is elevated. The UI and protocol engines keep normal privileges.
pub async fn start(
    root: &Path,
    settings: &sbp_core::storage::Settings,
    compiled: &sbp_core::route_policy::Compiled,
    controller: &crate::connections::Controller,
) -> Result<Control, &'static str> {
    let executable = root.join("sbp-tun.exe");
    if !executable.is_file() {
        return Err("vpn_engine_not_installed");
    }
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|_| "vpn_control_failed")?;
    let mut bytes = [0; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    let nonce: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    let arguments = format!(
        "--control 127.0.0.1:{} --nonce {nonce}",
        listener
            .local_addr()
            .map_err(|_| "vpn_control_failed")?
            .port()
    );
    let file = wide(executable.as_os_str());
    let operation = wide(std::ffi::OsStr::new("runas"));
    let parameters = wide(std::ffi::OsStr::new(&arguments));
    let result = tokio::task::spawn_blocking(move || unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            operation.as_ptr(),
            file.as_ptr(),
            parameters.as_ptr(),
            std::ptr::null(),
            0,
        ) as usize
    })
    .await
    .map_err(|_| "vpn_elevation_failed")?;
    if result <= 32 {
        return Err("vpn_elevation_denied");
    }

    tokio::time::timeout(Duration::from_secs(120), async {
        loop {
            let (stream, _) = listener.accept().await.map_err(|_| "vpn_control_failed")?;
            let mut reader = BufReader::new(stream);
            let mut line = String::new();
            let read = tokio::time::timeout(
                Duration::from_secs(2),
                (&mut reader).take(1024).read_line(&mut line),
            )
            .await;
            if !matches!(read, Ok(Ok(n)) if n > 0 && n < 1024) {
                continue;
            }
            let hello: serde_json::Value = serde_json::from_str(&line).unwrap_or_default();
            if hello["nonce"].as_str() != Some(&nonce) {
                continue;
            }
            let configuration=serde_json::json!({
                "port":settings.proxy_port,"routing_mode":settings.advanced.routing_mode,"rules":[],
                "dns":settings.dns,"dns_mode":settings.advanced.dns_mode,"dns_strategy":settings.advanced.dns_strategy,
                "network":settings.advanced.network,"default_route":settings.advanced.default_route,
                "bootstrap_dns":settings.advanced.network.dns_bootstrap,
                "rule_sets":sbp_core::advanced::rule_sets(&settings.advanced.rules,"transport"),
                "compiled_rules":compiled.rules,"compiled_outbounds":compiled.outbounds,
                "experimental":controller.config(),
                "dns_config":device_dns(settings)?
            }).to_string()+"\n";
            reader
                .get_mut()
                .write_all(configuration.as_bytes())
                .await
                .map_err(|_| "vpn_control_failed")?;
            line.clear();
            (&mut reader)
                .take(1024)
                .read_line(&mut line)
                .await
                .map_err(|_| "vpn_control_failed")?;
            let result: serde_json::Value =
                serde_json::from_str(&line).map_err(|_| "vpn_control_failed")?;
            let mut channel = Control::ready(reader.into_inner(), &result)?;
            if result["dns_ipv4_only"] == true {
                super::Details::default().info("tun_dns_ipv4_only");
            }
            channel.zapret = super::zapret::watch(settings, Some(controller.clone()));
            return Ok(channel);
        }
    })
    .await
    .map_err(|_| "vpn_start_timeout")?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn automatic_dns_uses_tunnel_without_a_recursive_lookup() {
        let s = sbp_core::storage::Settings::default();
        let cfg = device_dns(&s).unwrap();
        let resolver = cfg["servers"]
            .as_array()
            .unwrap()
            .iter()
            .find(|o| o["tag"] == "selected-dns")
            .unwrap();
        assert_eq!(resolver["type"], "https");
        assert_eq!(resolver["server"], "1.1.1.1");
        assert_eq!(resolver["path"], "/dns-query");
        assert_eq!(resolver["tls"]["enabled"], true);
        assert_eq!(resolver["detour"], "tunnel");
        assert!(resolver.get("domain_resolver").is_none());
        assert!(s.advanced.network.dns_remote.is_empty());
    }

    #[test]
    fn explicit_resolvers_are_not_replaced() {
        let mut s = sbp_core::storage::Settings::default();
        let unchanged = |s: &sbp_core::storage::Settings| {
            assert_eq!(
                device_dns(s).unwrap(),
                sbp_core::network::dns(s, "tunnel", "transport").unwrap()
            )
        };
        for mode in ["direct", "proxy"] {
            s.advanced.dns_mode = mode.into();
            unchanged(&s);
        }
        s.advanced.dns_mode = "engine".into();
        s.advanced.network.dns_remote = "tls://dns.example".into();
        unchanged(&s);
        s.advanced.network.dns_remote.clear();
        s.dns = vec!["9.9.9.9".into()];
        unchanged(&s);
    }

    async fn pair(ready: serde_json::Value) -> (Control, TcpStream) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let control = TcpStream::connect(listener.local_addr().unwrap())
            .await
            .unwrap();
        let (helper, _) = listener.accept().await.unwrap();
        (Control::ready(control, &ready).unwrap(), helper)
    }

    #[test]
    fn only_first_hops_require_physical_routes() {
        let mut p = sbp_core::profiles::import_link(
            "vless://11111111-1111-4111-8111-111111111111@example.test:443?security=tls",
        )
        .unwrap();
        assert!(peer_ips([&p].into_iter()).is_empty());
        p.protocol = "chain".into();
        p.config = serde_json::json!({"resolved_members":[
            {"protocol":"amneziawg","server":"192.0.2.1"},
            {"protocol":"vless","server":"192.0.2.2"}
        ]});
        assert_eq!(
            peer_ips([&p, &p].into_iter()),
            vec![std::net::IpAddr::from([192, 0, 2, 1])]
        );
        p.protocol = "policy".into();
        assert_eq!(peer_ips([&p].into_iter()).len(), 2);
    }

    #[tokio::test]
    async fn peer_switch_is_acknowledged_and_can_clear_the_last_route() {
        let (mut control, mut helper) =
            pair(serde_json::json!({"ready":true, "peer_routes":true})).await;
        let task = tokio::spawn(async move {
            let mut line = String::new();
            BufReader::new(&mut helper)
                .read_line(&mut line)
                .await
                .unwrap();
            assert_eq!(line, "{\"peers\":[]}\n");
            helper.write_all(b"{\"peer_routes\":true}\n").await.unwrap();
        });
        control.set_peers(&[]).await.unwrap();
        task.await.unwrap();
    }

    #[tokio::test]
    async fn fresh_start_waits_for_the_previous_helper_to_finish() {
        let (control, mut helper) = pair(serde_json::json!({"ready":true})).await;
        let close = tokio::spawn(control.stop());
        assert_eq!(helper.read(&mut [0]).await.unwrap(), 0);
        assert!(!close.is_finished());
        drop(helper);
        assert!(close.await.unwrap().is_ok());
    }

    #[tokio::test]
    async fn bootstrap_is_ephemeral_and_validated() {
        let key = "a".repeat(64);
        let (control, _) =
            pair(serde_json::json!({"ready":true, "bootstrap":{"key": key, "port":41000}})).await;
        let bootstrap = control.bootstrap.unwrap();
        assert_eq!(bootstrap.port, 41000);
        assert_eq!(bootstrap.key, key);
        for invalid in [
            serde_json::json!({"key":"abc","port":41000}),
            serde_json::json!({"key":key,"port":65536}),
        ] {
            let (control, _) = pair(serde_json::json!({"ready":true})).await;
            assert!(
                Control::ready(
                    control.stream,
                    &serde_json::json!({"ready":true,"bootstrap":invalid})
                )
                .is_err()
            );
        }
    }

    #[tokio::test]
    async fn legacy_helper_never_receives_a_command() {
        let (mut control, mut helper) = pair(serde_json::json!({"ready":true})).await;
        assert_eq!(control.reset_dns().await, Ok(false));
        assert!(alive(&control));
        drop(control);
        let mut bytes = Vec::new();
        helper.read_to_end(&mut bytes).await.unwrap();
        assert!(bytes.is_empty());
    }

    #[tokio::test]
    async fn reused_control_acknowledges_resets_before_monitoring() {
        let (mut control, mut helper) =
            pair(serde_json::json!({"ready":true,"dns_reset":true})).await;
        for _ in 0..2 {
            let (result, ()) = tokio::join!(control.reset_dns(), async {
                let mut request = [0; 10];
                helper.read_exact(&mut request).await.unwrap();
                assert_eq!(&request, b"reset_dns\n");
                helper.write_all(b"{\"dns_reset\":true}\n").await.unwrap();
            });
            assert_eq!(result, Ok(true));
            assert!(alive(&control));
        }
        drop(helper);
        assert_eq!(wait_for_exit(&control).await, "vpn_helper_exited");
    }

    #[tokio::test]
    async fn failed_reset_prevents_reuse() {
        let (mut control, mut helper) =
            pair(serde_json::json!({"ready":true,"dns_reset":true})).await;
        helper.write_all(b"{\"dns_reset\":false}\n").await.unwrap();
        assert_eq!(control.reset_dns().await, Err("vpn_control_failed"));
    }

    #[tokio::test]
    async fn control_loss_stops_the_session_and_prevents_reuse() {
        let (control, helper) = pair(serde_json::json!({"ready":true})).await;
        assert!(alive(&control));
        assert!(
            tokio::time::timeout(Duration::from_millis(20), wait_for_exit(&control))
                .await
                .is_err()
        );
        drop(helper);
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(2), wait_for_exit(&control))
                .await
                .unwrap(),
            "vpn_helper_exited"
        );
        assert!(!alive(&control));
    }
}
