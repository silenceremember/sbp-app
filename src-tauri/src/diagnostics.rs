use super::AppState;
use tauri::State;
// Bind cached test results to the tested profile, without serializing its ID.
static LAST_REPORT: std::sync::Mutex<Option<(Option<String>, sbp_runtime::diagnostics::Report)>> =
    std::sync::Mutex::new(None);

#[derive(serde::Serialize)]
pub struct ProxyPortCheck {
    status: &'static str,
    active_port: Option<u16>,
    auto_select: bool,
}

#[tauri::command]
pub async fn check_proxy_port(
    port: u16,
    state: State<'_, AppState>,
) -> Result<ProxyPortCheck, String> {
    use std::{io::ErrorKind, net::Ipv4Addr};

    if port < 1024 {
        return Err("invalid_proxy_port".into());
    }
    // Serialize the short bind with connect/disconnect so this check cannot
    // claim a port while the runtime is starting its own listener.
    let _operation = state.connection.lock().await;
    let runtime = state.runtime.status().await;
    let active_port = runtime.port.filter(|_| runtime.session_active);
    let status = if active_port == Some(port) {
        "owned"
    } else if runtime.session_active && runtime.lan_port == Some(port) {
        "lan"
    } else {
        // Match sbp_runtime::reserve_proxy. SOCKS UDP relays use ephemeral ports.
        // No connection is made and a successful bind is released immediately.
        match tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await {
            Ok(_) => "free",
            Err(e) if e.kind() == ErrorKind::AddrInUse => "busy",
            Err(e) if e.kind() == ErrorKind::PermissionDenied => "restricted",
            Err(_) => "unknown",
        }
    };
    Ok(ProxyPortCheck {
        status,
        active_port,
        auto_select: cfg!(windows),
    })
}

#[tauri::command]
pub fn engine_events(after: u64) -> Vec<sbp_runtime::diagnostics::EngineEvent> {
    sbp_runtime::diagnostics::events(after)
}
#[tauri::command]
pub fn traffic_events(after: u64, state: State<'_, AppState>) -> Vec<sbp_runtime::TrafficEvent> {
    state.runtime.traffic_events(after)
}
#[tauri::command]
pub fn clear_traffic_events(state: State<'_, AppState>) {
    state.runtime.clear_traffic_events();
}
#[tauri::command]
pub async fn connection_diagnostics(
    state: State<'_, AppState>,
) -> Result<sbp_runtime::diagnostics::Report, String> {
    let status = state.runtime.status().await;
    if status.state != "connected" {
        return Err("not_connected".into());
    }
    let report = sbp_runtime::diagnostics::report(&status, true).await;
    let current = state.runtime.status().await;
    if current.state != "connected"
        || current.profile_id != status.profile_id
        || current.switches != status.switches
    {
        return Err("connection_changed".into());
    }
    *LAST_REPORT.lock().map_err(|_| "state_unavailable")? =
        Some((status.profile_id, report.clone()));
    Ok(report)
}
#[tauri::command]
pub async fn export_diagnostics(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    let current = state.runtime.status().await;
    let mut report = sbp_runtime::diagnostics::report(&current, false).await;
    if let Some((_, previous)) = LAST_REPORT
        .lock()
        .map_err(|_| "state_unavailable")?
        .as_ref()
        .filter(|(id, last)| {
            current.state == "connected"
                && *id == current.profile_id
                && current.mode == last.mode
                && current.switches == last.switches
                && last
                    .checked_at
                    .is_some_and(|at| (0..=300).contains(&(sbp_core::subscription::now() - at)))
        })
    {
        report.checked_at = previous.checked_at;
        report.dns_udp = previous.dns_udp;
        report.https = previous.https;
        report.youtube = previous.youtube.clone();
    }
    let text = serde_json::to_vec_pretty(&report).map_err(|_| "export_failed")?;
    #[cfg(desktop)]
    {
        use tauri_plugin_dialog::DialogExt;
        let path = tauri::async_runtime::spawn_blocking(move || {
            app.dialog()
                .file()
                .set_file_name("sbp-diagnostics.json")
                .add_filter("JSON", &["json"])
                .blocking_save_file()
        })
        .await
        .map_err(|_| "export_failed")?;
        let Some(path) = path else { return Ok(false) };
        let path = path.into_path().map_err(|_| "export_failed")?;
        use std::io::Write;
        let mut file = tempfile::NamedTempFile::new_in(path.parent().ok_or("export_failed")?)
            .map_err(|_| "export_failed")?;
        file.write_all(&text).map_err(|_| "export_failed")?;
        file.persist(path).map_err(|_| "export_failed")?;
        Ok(true)
    }
    #[cfg(not(desktop))]
    {
        let _ = (app, text);
        Err("desktop_only".into())
    }
}
