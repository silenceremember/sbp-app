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

/// Only the short-lived TUN helper is elevated. The UI and protocol engines keep normal privileges.
pub async fn start(
    root: &Path,
    settings: &sbp_core::storage::Settings,
    targets: &std::collections::BTreeMap<String, serde_json::Value>,
    controller: &crate::connections::Controller,
) -> Result<TcpStream, &'static str> {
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
            if result["ready"] != true {
                return Err("vpn_start_failed");
            }
            return Ok(reader.into_inner());
        }
    })
    .await
    .map_err(|_| "vpn_start_timeout")?;
    session
}
