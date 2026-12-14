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

pub struct Control {
    stream: TcpStream,
    dns_reset: bool,
    pub(super) bootstrap: Option<super::Bootstrap>,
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
            // Legacy helpers shut down on any input line after the handshake.
            dns_reset: result["dns_reset"] == true,
        })
    }

    /// Called only between sessions with exclusive ownership of the socket.
    /// An unacknowledged reset invalidates the control channel; the caller
    /// drops it so the helper removes its routes rather than silently persisting.
    pub async fn reset_dns(&mut self) -> Result<bool, &'static str> {
        if !self.dns_reset {
            return Ok(false);
        }
        let reset = async {
            self.stream.write_all(b"reset_dns\n").await?;
            let mut line = String::new();
            BufReader::new(&mut self.stream)
                .take(128)
                .read_line(&mut line)
                .await?;
            Ok::<_, std::io::Error>(
                line.ends_with('\n')
                    && serde_json::from_str::<serde_json::Value>(&line)
                        .is_ok_and(|reply| reply["dns_reset"] == true),
            )
        };
        match tokio::time::timeout(Duration::from_secs(2), reset).await {
            Ok(Ok(true)) => Ok(true),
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

/// Only the short-lived TUN helper is elevated. The UI and protocol engines keep normal privileges.
pub async fn start(
    root: &Path,
    settings: &sbp_core::storage::Settings,
    targets: &std::collections::BTreeMap<String, serde_json::Value>,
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
    let session = tokio::time::timeout(Duration::from_secs(120), async {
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
            let compiled=super::windows_policy(settings,targets)?;
            let configuration=serde_json::json!({
                "port":settings.proxy_port,"routing_mode":settings.advanced.routing_mode,"rules":[],
                "dns":settings.dns,"dns_mode":settings.advanced.dns_mode,"dns_strategy":settings.advanced.dns_strategy,
                "network":settings.advanced.network,"default_route":settings.advanced.default_route,
                "bootstrap_dns":settings.advanced.network.dns_bootstrap,
                "rule_sets":sbp_core::advanced::rule_sets(&settings.advanced.rules,"transport"),
                "compiled_rules":compiled.rules,"compiled_outbounds":compiled.outbounds,
                "experimental":controller.config(),
                "dns_config":sbp_core::network::dns(settings,"tunnel","transport")?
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
            return Control::ready(reader.into_inner(), &result);
        }
    })
    .await
    .map_err(|_| "vpn_start_timeout")?;
    session
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn pair(ready: serde_json::Value) -> (Control, TcpStream) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let control = TcpStream::connect(listener.local_addr().unwrap())
            .await
            .unwrap();
        let (helper, _) = listener.accept().await.unwrap();
        (Control::ready(control, &ready).unwrap(), helper)
    }

    #[tokio::test]
    async fn fresh_start_waits_for_the_previous_helper_to_finish() {
        let (control, mut helper) = pair(serde_json::json!({"ready":true})).await;
        let close = tokio::spawn(control.stop());
        assert_eq!(helper.read(&mut [0]).await.unwrap(),0);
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
