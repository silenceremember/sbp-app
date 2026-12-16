use super::AppState;
use sbp_core::{profile_actions as actions, storage::LibraryView};
use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri::State;

pub struct RecordedTest {
    fingerprint: Vec<u8>,
    result: sbp_runtime::TestResult,
}
fn fingerprint(lib: &sbp_core::storage::Library, id: &str) -> Result<Vec<u8>, String> {
    let p = lib
        .profiles
        .iter()
        .find(|p| p.id == id)
        .ok_or("profile_not_found")?;
    let p = sbp_core::editor::resolve(lib, p)?;
    Ok(
        Sha256::digest(serde_json::to_vec(&(p, &lib.settings)).map_err(|_| "state_unavailable")?)
            .to_vec(),
    )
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
            results.get(&format!("{id}:delay")).is_some_and(|r| {
                !r.result.ok
                    && r.result.kind == "delay"
                    && fingerprint(lib, id).is_ok_and(|f| f == r.fingerprint)
            })
        })
        .collect())
}
#[tauri::command]
pub async fn test_profile(
    id: String,
    kind: String,
    state: State<'_, AppState>,
) -> Result<sbp_runtime::TestResult, String> {
    let starting = state
        .connection
        .try_lock()
        .map_err(|_| "profile_test_busy")?;
    let cancelled = state.cancel_test.notified();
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
        (
            sbp_core::editor::resolve(lib, p)?,
            lib.settings.clone(),
            fingerprint(lib, &id)?,
        )
    };
    let result = tokio::select! {
        result=state.runtime.test_profile(&p,&settings,&kind)=>result,
        _=cancelled=>return Err("test_cancelled".into()),
    };
    if matches!(
        result.error.as_deref(),
        Some("profile_test_in_use" | "profile_test_no_response")
    ) {
        state
            .profile_results
            .lock()
            .await
            .remove(&format!("{id}:{kind}"));
        return Ok(result);
    }
    state.profile_results.lock().await.insert(
        format!("{id}:{kind}"),
        RecordedTest {
            fingerprint: hash,
            result: result.clone(),
        },
    );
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
