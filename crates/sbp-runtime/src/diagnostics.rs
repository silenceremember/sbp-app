use std::time::Duration;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpStream, UdpSocket},
};

/// Actual DNS datagram through the stable SOCKS frontend and the selected engine.
pub async fn udp_dns(port: u16) -> bool {
    tokio::time::timeout(Duration::from_secs(15), async move {
        let mut control = TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, port)).await?;
        control.write_all(&[5, 1, 0]).await?;
        let mut reply = [0; 2];
        control.read_exact(&mut reply).await?;
        if reply != [5, 0] {
            return Ok::<_, std::io::Error>(false);
        }
        control.write_all(&[5, 3, 0, 1, 0, 0, 0, 0, 0, 0]).await?;
        let mut bound = [0; 10];
        control.read_exact(&mut bound).await?;
        if bound[..8] != [5, 0, 0, 1, 127, 0, 0, 1] {
            return Ok(false);
        }
        let udp = UdpSocket::bind("127.0.0.1:0").await?;
        udp.connect((
            std::net::Ipv4Addr::LOCALHOST,
            u16::from_be_bytes([bound[8], bound[9]]),
        ))
        .await?;
        let mut packet = vec![0, 0, 0, 1, 1, 1, 1, 1, 0, 53];
        packet.extend([0x53, 0x50, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 7]);
        packet.extend(b"example");
        packet.push(3);
        packet.extend(b"com");
        packet.extend([0, 0, 1, 0, 1]);
        let mut response = [0; 4096];
        // UDP can lose a datagram; DNS clients retransmit within a bounded deadline.
        for _ in 0..3 {
            udp.send(&packet).await?;
            let received =
                tokio::time::timeout(Duration::from_secs(4), udp.recv(&mut response)).await;
            let Ok(received) = received else { continue };
            let size = received?;
            return Ok(size > 22
                && response[..4] == [0, 0, 0, 1]
                && response[10..12] == [0x53, 0x50]
                && response[12] & 0x80 != 0
                && response[13] & 15 == 0
                && u16::from_be_bytes([response[16], response[17]]) > 0);
        }
        Ok(false)
    })
    .await
    .is_ok_and(|r| r.unwrap_or(false))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn dns_probe_recovers_from_a_lost_first_datagram() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (mut control, _) = listener.accept().await.unwrap();
            let mut greeting = [0; 3];
            control.read_exact(&mut greeting).await.unwrap();
            control.write_all(&[5, 0]).await.unwrap();
            let mut associate = [0; 10];
            control.read_exact(&mut associate).await.unwrap();
            let udp = UdpSocket::bind("127.0.0.1:0").await.unwrap();
            let mut bound = vec![5, 0, 0, 1, 127, 0, 0, 1];
            bound.extend(udp.local_addr().unwrap().port().to_be_bytes());
            control.write_all(&bound).await.unwrap();
            let mut packet = [0; 4096];
            udp.recv_from(&mut packet).await.unwrap(); // Deliberately drop the first query.
            let (len, peer) = udp.recv_from(&mut packet).await.unwrap();
            let mut reply = packet[..len].to_vec();
            reply[12] = 0x81;
            reply[13] = 0x80;
            reply[17] = 1;
            reply.extend([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 93, 184, 216, 34]);
            udp.send_to(&reply, peer).await.unwrap();
            let mut byte = [0];
            let _ = control.read(&mut byte).await;
        });
        assert!(udp_dns(port).await);
        server.await.unwrap();
    }
}

#[derive(Clone, serde::Serialize)]
pub struct EngineEvent {
    pub id: u64,
    pub time: i64,
    pub level: String,
    pub engine: String,
    pub code: String,
    #[serde(flatten)]
    pub details: Details,
}

/// Only typed metadata can cross the diagnostics boundary. Never store request
/// URLs, profile names, credentials or arbitrary strings from the engines here.
#[derive(Clone, Default, PartialEq, serde::Serialize)]
pub struct Details {
    #[serde(skip_serializing_if = "Option::is_none")]
    protocol: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    requested_port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    mode: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    elapsed_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    http_status: Option<u16>,
}
impl Details {
    pub(crate) fn connection(settings: &sbp_core::storage::Settings) -> Self {
        Self {
            port: Some(settings.proxy_port),
            mode: Some(if settings.connection_mode == "vpn" {
                "vpn"
            } else if settings.system_proxy {
                "system_proxy"
            } else {
                "proxy"
            }),
            ..Default::default()
        }
    }
    pub(crate) fn port_changed(settings: &sbp_core::storage::Settings, requested_port: u16) -> Self {
        Self {
            requested_port: Some(requested_port),
            ..Self::connection(settings)
        }
    }
    pub(crate) fn engine(profile: &sbp_core::profiles::Profile) -> Self {
        let protocol = match profile.protocol.as_str() {
            "vless" if profile.config["streamSettings"]["network"] == "xhttp" => "XHTTP",
            "vless" => "VLESS",
            "vmess" => "VMess",
            "trojan" => "Trojan",
            "ss" | "shadowsocks" => "SS",
            "hysteria2" => "HY2",
            "wireguard" => "WG",
            "awg" | "amneziawg" => "AWG",
            "bypass-bitrix" => "Bitrix",
            "bypass-telemost" => "Telemost",
            "bypass-vk" => "VK",
            "bypass-wb" => "WB",
            "tuic" => "TUIC",
            "anytls" => "AnyTLS",
            "naive" => "Naive",
            "http" => "HTTP",
            "socks" => "SOCKS",
            "policy" => "Policy",
            "chain" => "Chain",
            "custom" => "Custom",
            _ => match profile.engine {
                sbp_core::profiles::Engine::AmneziaWg => "AWG",
                sbp_core::profiles::Engine::Bypass => "WebRTC",
                _ => "Proxy",
            },
        };
        Self {
            protocol: Some(protocol),
            ..Default::default()
        }
    }
    pub(crate) fn probe(elapsed_ms: u64, http_status: Option<u16>) -> Self {
        Self {
            elapsed_ms: Some(elapsed_ms),
            http_status,
            ..Default::default()
        }
    }
    pub(crate) fn info(self, code: &'static str) {
        emit("runtime", "info", code, self);
    }
    pub(crate) fn warn(self, code: &'static str) {
        emit("runtime", "warn", code, self);
    }
}

static EVENTS: std::sync::OnceLock<std::sync::Mutex<std::collections::VecDeque<EngineEvent>>> =
    std::sync::OnceLock::new();
static SEQUENCE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
/// Never export raw engine output: it can embed URLs, UUIDs, passwords and auth headers.
/// Classify known failures into an allowlist of useful, non-sensitive diagnostics.
pub fn record(engine: &str, message: &str) {
    if engine == "runtime"
        && (crate::BITRIX_ERRORS.contains(&message)
            || matches!(
                message,
                "transport_join_failed"
                    | "room_dns_failed"
                    | "telemost_signal_failed"
                    | "telemost_media_failed"
                    | "telemost_room_rejected"
                    | "telemost_network_failed"
                    | "vpn_adapter_not_ready"
                    | "telemost_waiting"
                    | "transport_captcha_required"
                    | "connection_probe_failed"
                    | "engine_exited"
                    | "system_proxy_failed"
                    | "system_proxy_restore_failed"
                    | "system_proxy_replaced"
                    | "system_proxy_guardian_exited"
                    | "vpn_helper_exited"
                    | "awg_upstream_failed"
                    | "chain_upstream_unavailable"
            ))
    {
        return push_event(engine, message);
    }
    let message = if let Ok(value) = serde_json::from_str::<serde_json::Value>(message) {
        let Some(error) = value["error"].as_str() else {
            return;
        };
        format!("error: {}", error.to_ascii_lowercase())
    } else {
        message.to_ascii_lowercase()
    };
    if ![
        "error",
        "warn",
        "failed",
        "fatal",
        "refused",
        "timeout",
        "timed out",
        "unreachable",
        "exited",
    ]
    .iter()
    .any(|s| message.contains(s))
    {
        return;
    }
    let code = if message.contains("certificate") || message.contains("x509") {
        "tls_certificate_failed"
    } else if message.contains("handshake") {
        "tls_handshake_failed"
    } else if message.contains("authentication")
        || message.contains("unauthorized")
        || message.contains("invalid user")
    {
        "authentication_failed"
    } else if message.contains("dns") || message.contains("lookup") {
        "dns_lookup_failed"
    } else if message.contains("refused") {
        "connection_refused"
    } else if message.contains("timeout") || message.contains("timed out") {
        "connection_timeout"
    } else if message.contains("unreachable") {
        "network_unreachable"
    } else if message.contains("config") || message.contains("unknown field") {
        "engine_configuration_failed"
    } else if message.contains("error")
        || message.contains("failed")
        || message.contains("fatal")
        || message.contains("exited")
    {
        "engine_failure"
    } else {
        return;
    };
    push_event(engine, code);
}

fn push_event(engine: &str, code: &str) {
    emit(engine, "error", code, Details::default());
}
fn emit(engine: &str, level: &str, code: &str, details: Details) {
    let mut events = EVENTS
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let now = sbp_core::subscription::now();
    if level != "info"
        && events.iter().rev().take(16).any(|e| {
            e.code == code && e.engine == engine && e.details == details && now - e.time < 2
        })
    {
        return;
    }
    events.push_back(EngineEvent {
        id: SEQUENCE.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1,
        time: now,
        level: level.into(),
        details,
        engine: if ["xray", "sing-box", "sbp-transport", "runtime"].contains(&engine) {
            engine.into()
        } else {
            "engine".into()
        },
        code: code.into(),
    });
    while events.len() > 300 {
        events.pop_front();
    }
}
pub fn events(after: u64) -> Vec<EngineEvent> {
    EVENTS
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .filter(|e| e.id > after)
        .cloned()
        .collect()
}
pub async fn read_errors<R: tokio::io::AsyncRead + Unpin>(stream: R, engine: String) {
    read_engine_errors(stream, engine, None).await
}
pub(super) async fn read_engine_errors<R: tokio::io::AsyncRead + Unpin>(
    mut stream: R,
    engine: String,
    mut router: Option<crate::traffic::Router>,
) {
    let mut process = |line: &[u8]| {
        let line = String::from_utf8_lossy(line);
        if let Some(router) = &mut router {
            let line = line.trim_end_matches('\r');
            router.observe(line);
            if line.starts_with("INFO[") || line.starts_with("DEBUG[") {
                return;
            }
        }
        record(&engine, &line);
    };
    let mut chunk = [0; 4096];
    let mut line = Vec::new();
    loop {
        let Ok(size) = stream.read(&mut chunk).await else {
            break;
        };
        if size == 0 {
            break;
        }
        for b in &chunk[..size] {
            if *b == b'\n' {
                process(&line);
                line.clear();
            } else if line.len() < 8192 {
                line.push(*b);
            }
        }
    }
    if !line.is_empty() {
        process(&line);
    }
}

#[derive(Clone, serde::Serialize)]
pub struct Report {
    pub checked_at: Option<i64>,
    pub schema: &'static str,
    pub version: &'static str,
    pub platform: &'static str,
    pub state: String,
    pub mode: String,
    pub dns_udp: Option<bool>,
    pub https: Option<bool>,
    pub latency_ms: Option<u64>,
    pub switches: u64,
    pub events: Vec<EngineEvent>,
}
pub async fn report(status: &crate::Status, check: bool) -> Report {
    let (dns, https) = if check && status.state == "connected" {
        if let Some(port) = status.port {
            let dns = udp_dns(port);
            let local = crate::Endpoint {
                port,
                username: String::new(),
                password: String::new(),
            };
            let web =
                crate::check_connection(&local, "https://www.gstatic.com/generate_204", false);
            let (dns, https) = tokio::join!(dns, web);
            (Some(dns), Some(https.is_ok()))
        } else {
            (None, None)
        }
    } else {
        (None, None)
    };
    Report {
        checked_at: check.then(sbp_core::subscription::now),
        schema: "sbp.diagnostics.v1",
        version: env!("CARGO_PKG_VERSION"),
        platform: std::env::consts::OS,
        state: status.state.clone(),
        mode: status.mode.clone(),
        dns_udp: dns,
        https,
        latency_ms: status.latency_ms,
        switches: status.switches,
        events: events(0),
    }
}

#[cfg(test)]
mod privacy_tests {
    use super::*;
    #[tokio::test]
    async fn report_cannot_contain_raw_credentials_addresses_or_log_lines() {
        record(
            "xray",
            "TLS handshake failed vless://secret-user:secret-password@private.example:443/s/private-token",
        );
        let status = crate::Status {
            profile_id: Some("private.example".into()),
            error: Some("private-token".into()),
            ..Default::default()
        };
        let report = serde_json::to_string(&report(&status, false).await).unwrap();
        for secret in [
            "private.example",
            "private-token",
            "secret-password",
            "secret-user",
            "vless://",
        ] {
            assert!(!report.contains(secret));
        }
        assert!(report.contains("tls_handshake_failed"));
    }
}
