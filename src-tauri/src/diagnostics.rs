use super::AppState;
use tauri::State;
static LAST_REPORT: std::sync::Mutex<Option<sbp_runtime::diagnostics::Report>> =
    std::sync::Mutex::new(None);

#[tauri::command]
pub fn engine_events(after: u64) -> Vec<sbp_runtime::diagnostics::EngineEvent> {
    sbp_runtime::diagnostics::events(after)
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
    *LAST_REPORT.lock().map_err(|_| "state_unavailable")? = Some(report.clone());
    Ok(report)
}
#[tauri::command]
pub async fn export_diagnostics(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    let mut report = sbp_runtime::diagnostics::report(&state.runtime.status().await, false).await;
    if let Some(previous) = LAST_REPORT
        .lock()
        .map_err(|_| "state_unavailable")?
        .as_ref()
    {
        report.checked_at = previous.checked_at;
        report.dns_udp = previous.dns_udp;
        report.https = previous.https;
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
