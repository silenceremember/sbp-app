use super::AppState;
#[cfg(any(windows, target_os = "android"))]
mod https_batch;
#[cfg(any(windows, target_os = "android"))]
pub use https_batch::*;
use sbp_core::{
    profile_actions as actions,
    profiles::Profile,
    storage::{LibraryView, Settings},
};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use tauri::State;

// Only failed manual HTTPS checks can nominate a profile for cleanup.
pub struct RecordedTest {
    fingerprint: Vec<u8>,
}

fn fingerprint(profile: &Profile, settings: &Settings) -> Result<Vec<u8>, String> {
    Ok(
        Sha256::digest(serde_json::to_vec(&(profile, settings)).map_err(|_| "state_unavailable")?)
            .to_vec(),
    )
}

fn update_cleanup(
    results: &mut BTreeMap<String, RecordedTest>,
    id: String,
    result: &sbp_runtime::TestResult,
    manual_fingerprint: Option<Vec<u8>>,
) {
    if result.kind != "delay" {
        return;
    }
    if result.ok
        || matches!(
            result.error.as_deref(),
            Some("profile_test_in_use" | "profile_test_no_response" | "test_route_unverified")
        )
    {
        results.remove(&id);
    } else if let Some(fingerprint) = manual_fingerprint {
        results.insert(id, RecordedTest { fingerprint });
    }
}

#[tauri::command]
pub fn profile_action(
    ids: Vec<String>,
    action: String,
    value: Option<String>,
    state: State<'_, AppState>,
) -> Result<LibraryView, String> {
    let mut guard = state.store.lock().map_err(|_| "state_unavailable")?;
    let store = guard.as_mut().ok_or("settings_loading")?;
    store.transaction(|lib| match action.as_str() {
        "clone" => actions::clone_selected(lib, &ids),
        "group" => actions::move_group(lib, &ids, value.as_deref().unwrap_or("")),
        "up" | "down" | "top" | "bottom" => actions::reorder(lib, &ids, &action),
        _ => Err("invalid_profile_action"),
    })?;
    Ok(store.library.view())
}
#[tauri::command]
pub async fn profile_cleanup_candidates(
    ids: Vec<String>,
    kind: String,
    state: State<'_, AppState>,
) -> Result<Vec<String>, String> {
    if kind == "duplicates" {
        let guard = state.store.lock().map_err(|_| "state_unavailable")?;
        return actions::duplicate_ids(&guard.as_ref().ok_or("settings_loading")?.library, &ids)
            .map_err(str::to_owned);
    }
    if kind != "failed" {
        return Err("invalid_profile_action".into());
    }
    let mut in_use = std::collections::HashSet::new();
    for id in &ids {
        if state.runtime.uses_profile(id).await {
            in_use.insert(id.clone());
        }
    }
    let results = state.profile_results.lock().await;
    let guard = state.store.lock().map_err(|_| "state_unavailable")?;
    let lib = &guard.as_ref().ok_or("settings_loading")?.library;
    actions::selected(lib, &ids)?;
    Ok(ids
        .into_iter()
        .filter(|id| !in_use.contains(id))
        .filter(|id| {
            results.get(id).is_some_and(|r| {
                lib.connection_profile(id)
                    .is_ok_and(|p| fingerprint(&p, &lib.settings).is_ok_and(|f| f == r.fingerprint))
            })
        })
        .collect())
}
// Android excludes SBP itself from its VpnService. The app's default
// network can still be a third-party VPN, or change during a download.
#[cfg(target_os = "android")]
pub(crate) async fn direct_network(app: &tauri::AppHandle) -> Option<String> {
    let n = crate::mobile::network(app, false).await.ok()?;
    if n["direct"] != true {
        return None;
    }
    n["network"]
        .as_str()
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
}

pub(crate) async fn measure(
    _app: &tauri::AppHandle,
    state: &AppState,
    profile: &Profile,
    settings: &Settings,
    kind: &str,
) -> sbp_runtime::TestResult {
    #[cfg(target_os = "android")]
    if matches!(kind, "delay" | "speed") {
        let skipped = || sbp_runtime::TestResult {
            kind: kind.to_owned(),
            ok: false,
            latency_ms: None,
            mbps: None,
            bytes: 0,
            error: Some("test_route_unverified".into()),
            tested_at: sbp_core::subscription::now(),
        };
        let Some(before) = direct_network(_app).await else {
            return skipped();
        };
        let result = state.runtime.test_profile(profile, settings, kind).await;
        return if direct_network(_app).await.as_ref() == Some(&before) {
            result
        } else {
            skipped()
        };
    }
    state.runtime.test_profile(profile, settings, kind).await
}

#[tauri::command]
pub async fn test_profile(
    app: tauri::AppHandle,
    id: String,
    kind: String,
    background: Option<bool>,
    state: State<'_, AppState>,
) -> Result<sbp_runtime::TestResult, String> {
    let starting = state
        .connection
        .try_lock()
        .map_err(|_| "profile_test_busy")?;
    let cancelled = state.cancel_test.notified();
    tokio::pin!(cancelled);
    cancelled.as_mut().enable();
    let _slot = state
        .profile_testing
        .try_lock()
        .map_err(|_| "profile_test_busy")?;
    drop(starting);
    let (p, settings, hash) = {
        let guard = state.store.lock().map_err(|_| "state_unavailable")?;
        let lib = &guard.as_ref().ok_or("settings_loading")?.library;
        let p = lib
            .profiles
            .iter()
            .find(|p| p.id == id)
            .ok_or("profile_not_found")?;
        if !lib.profile_available(p, sbp_core::subscription::now()) {
            return Err("subscription_expired".into());
        }
        let profile = sbp_core::editor::resolve(lib, p)?;
        let hash = (kind == "delay" && !background.unwrap_or(false))
            .then(|| fingerprint(&profile, &lib.settings))
            .transpose()?;
        (profile, lib.settings.clone(), hash)
    };
    let result = tokio::select! {
        result=measure(&app,&state,&p,&settings,&kind)=>result,
        _=cancelled=>return Err("test_cancelled".into()),
    };
    update_cleanup(&mut *state.profile_results.lock().await, id, &result, hash);
    Ok(result)
}
#[tauri::command]
pub fn cancel_profile_tests(state: State<'_, AppState>) {
    state.cancel_test.notify_waiters();
}
#[derive(Serialize)]
pub struct SharedProfile {
    text: String,
    svg: Option<String>,
}
#[tauri::command]
pub fn share_profile(id: String, state: State<'_, AppState>) -> Result<SharedProfile, String> {
    let guard = state.store.lock().map_err(|_| "state_unavailable")?;
    let text = actions::share(&guard.as_ref().ok_or("settings_loading")?.library, &id)?;
    let svg = qrcode::QrCode::new(text.as_bytes()).ok().map(|code| {
        code.render::<qrcode::render::svg::Color>()
            .min_dimensions(320, 320)
            .build()
    });
    Ok(SharedProfile { text, svg })
}
#[tauri::command]
pub async fn export_profiles(
    ids: Vec<String>,
    format: String,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    let (data, extension) = {
        let guard = state.store.lock().map_err(|_| "state_unavailable")?;
        let lib = &guard.as_ref().ok_or("settings_loading")?.library;
        let data = match format.as_str() {
            "archive" => actions::export(lib, &ids)?,
            "links" => actions::selected(lib, &ids)?
                .iter()
                .map(|p| actions::share(lib, &p.id))
                .collect::<Result<Vec<_>, _>>()?
                .join("\n"),
            _ => return Err("invalid_export_format".into()),
        };
        (data, if format == "archive" { "json" } else { "txt" })
    };
    #[cfg(desktop)]
    {
        use tauri_plugin_dialog::DialogExt;
        let filename = format!("SBP-profiles.{extension}");
        let destination = tauri::async_runtime::spawn_blocking(move || {
            app.dialog()
                .file()
                .set_file_name(filename)
                .add_filter("Профили", &[extension])
                .blocking_save_file()
        })
        .await
        .map_err(|_| "export_failed")?;
        let Some(destination) = destination else {
            return Ok(false);
        };
        let path = destination.into_path().map_err(|_| "export_failed")?;
        use std::io::Write;
        let mut temp = tempfile::NamedTempFile::new_in(path.parent().ok_or("export_failed")?)
            .map_err(|_| "export_failed")?;
        temp.write_all(data.as_bytes())
            .map_err(|_| "export_failed")?;
        temp.persist(path).map_err(|_| "export_failed")?;
        Ok(true)
    }
    #[cfg(not(desktop))]
    {
        let _ = (data, extension, app);
        Err("desktop_only".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn background_checks_can_clear_but_never_create_cleanup_candidates() {
        let mut results = BTreeMap::new();
        let mut probe = sbp_runtime::TestResult {
            kind: "delay".into(),
            ok: false,
            latency_ms: None,
            mbps: None,
            bytes: 0,
            error: Some("connection_probe_failed".into()),
            tested_at: 0,
        };
        update_cleanup(&mut results, "a".into(), &probe, None);
        assert!(results.is_empty());

        update_cleanup(&mut results, "a".into(), &probe, Some(vec![1]));
        update_cleanup(&mut results, "b".into(), &probe, Some(vec![2]));
        update_cleanup(&mut results, "a".into(), &probe, None);
        assert_eq!(results["a"].fingerprint, vec![1]);

        probe.ok = true;
        probe.error = None;
        probe.kind = "tcp".into();
        update_cleanup(&mut results, "a".into(), &probe, None);
        assert!(results.contains_key("a"));
        probe.kind = "delay".into();
        update_cleanup(&mut results, "a".into(), &probe, None);
        assert!(!results.contains_key("a"));
        assert_eq!(results["b"].fingerprint, vec![2]);

        probe.ok = false;
        for error in [
            "profile_test_in_use",
            "profile_test_no_response",
            "test_route_unverified",
        ] {
            probe.error = Some(error.into());
            update_cleanup(&mut results, "b".into(), &probe, Some(vec![2]));
            assert!(results.is_empty());
        }
    }
}
