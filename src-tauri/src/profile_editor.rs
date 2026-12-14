use super::AppState;
use sbp_core::{
    editor::{self, Draft},
    storage::{Library, LibraryView},
};
use tauri::State;

#[tauri::command]
pub fn get_profile(id: String, state: State<'_, AppState>) -> Result<Draft, String> {
    let guard = state.store.lock().map_err(|_| "state_unavailable")?;
    let store = guard.as_ref().ok_or("settings_loading")?;
    let p = store
        .library
        .profiles
        .iter()
        .find(|p| p.id == id)
        .ok_or("profile_not_found")?;
    Ok(editor::draft(p))
}
fn prepare(lib: &Library, draft: &Draft) -> Result<sbp_core::profiles::Profile, String> {
    let mut d = draft.clone();
    if let Some(id) = &d.id {
        let p = lib
            .profiles
            .iter()
            .find(|p| &p.id == id)
            .ok_or("profile_not_found")?;
        if p.source.is_some() {
            d.id = None;
        }
    }
    let p = d.build()?;
    let mut next = lib.clone();
    next.profiles.retain(|old| old.id != p.id);
    next.profiles.push(p.clone());
    editor::resolve(&next, &p)?;
    Ok(p)
}
#[tauri::command]
pub async fn validate_profile(draft: Draft, state: State<'_, AppState>) -> Result<(), String> {
    let (p, settings) = {
        let guard = state.store.lock().map_err(|_| "state_unavailable")?;
        let lib = &guard.as_ref().ok_or("settings_loading")?.library;
        let p = prepare(lib, &draft)?;
        let mut next = lib.clone();
        next.profiles.retain(|old| old.id != p.id);
        next.profiles.push(p.clone());
        (editor::resolve(&next, &p)?, lib.settings.clone())
    };
    state
        .runtime
        .validate(&p, &settings)
        .await
        .map_err(str::to_owned)
}
#[tauri::command]
pub async fn save_profile(
    draft: Draft,
    state: State<'_, AppState>,
    app: tauri::AppHandle,
) -> Result<LibraryView, String> {
    let _operation = state.connection.lock().await;
    let (p, resolved, settings, baseline) = {
        let guard = state.store.lock().map_err(|_| "state_unavailable")?;
        let lib = &guard.as_ref().ok_or("settings_loading")?.library;
        let p = prepare(lib, &draft)?;
        let mut next = lib.clone();
        next.profiles.retain(|old| old.id != p.id);
        next.profiles.push(p.clone());
        (
            p.clone(),
            editor::resolve(&next, &p)?,
            lib.settings.clone(),
            serde_json::to_vec(lib).map_err(|_| "state_unavailable")?,
        )
    };
    state.runtime.validate(&resolved, &settings).await?;
    let used = state.runtime.uses_profile(&p.id).await;
    let view = {
        let mut guard = state.store.lock().map_err(|_| "state_unavailable")?;
        let store = guard.as_mut().ok_or("settings_loading")?;
        if serde_json::to_vec(&store.library).map_err(|_| "state_unavailable")? != baseline {
            return Err("profiles_changed_retry".into());
        }
        store.transaction(|lib| {
            if lib.profiles.len() >= 4096 && !lib.profiles.iter().any(|old| old.id == p.id) {
                return Err("too_many_profiles");
            }
            lib.profiles.retain(|old| old.id != p.id);
            lib.selected = Some(p.id.clone());
            lib.profiles.push(p);
            Ok(())
        })?;
        store.library.view()
    };
    // A changed member may be used by a running nested chain; retire that snapshot.
    if used {
        super::replan_session(&state, app, &[]).await?;
    }
    Ok(view)
}

#[tauri::command]
pub fn profile_configuration(draft: Draft) -> Result<Draft, String> {
    let mut p = draft.build()?;
    p.editor = None;
    Ok(editor::draft(&p))
}
