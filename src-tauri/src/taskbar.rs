use super::AppState;
use std::time::Duration;
use tauri::{
    Manager,
    window::{ProgressBarState, ProgressBarStatus},
};

/// Follow the native session even when the WebView is minimized or suspended.
pub async fn maintain(app: tauri::AppHandle) {
    // The development stand has no native VPN session; its WebView previews the indicator.
    if cfg!(debug_assertions) && std::env::var("VITE_SBP_DEMO").as_deref() == Ok("1") {
        return;
    }
    let mut previous = None;
    let mut timer = tokio::time::interval(Duration::from_millis(500));
    timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        timer.tick().await;
        let runtime = app.state::<AppState>().runtime.status().await;
        let indicator = match runtime.state.as_str() {
            "connected" if runtime.session_active => (ProgressBarStatus::Normal, Some(100)),
            "connecting" | "switching" => (ProgressBarStatus::Indeterminate, None),
            "failed" => (ProgressBarStatus::Error, Some(100)),
            _ => (ProgressBarStatus::None, None),
        };
        let key = (std::mem::discriminant(&indicator.0), indicator.1);
        if previous == Some(key) {
            continue;
        }
        let Some(window) = app.get_webview_window("main") else {
            return;
        };
        if window
            .set_progress_bar(ProgressBarState {
                status: Some(indicator.0),
                // SetProgressValue would turn None/Indeterminate back into a normal bar.
                progress: indicator.1,
            })
            .is_ok()
        {
            previous = Some(key);
        }
    }
}
