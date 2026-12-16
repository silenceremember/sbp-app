use super::AppState;
use sbp_core::{
    advanced::Advanced,
    storage::{Library, LibraryView},
};
use serde_json::{Value, json};
use tauri::{Manager, State};

#[tauri::command]
pub fn windows_proxy_exclusions() -> Result<String, String> {
    #[cfg(windows)]
    {
        sbp_runtime::windows_proxy_exclusions().map_err(str::to_owned)
    }
    #[cfg(not(windows))]
    {
        Err("windows_only".into())
    }
}

#[tauri::command]
pub async fn pick_route_application(app: tauri::AppHandle) -> Result<Option<String>, String> {
    #[cfg(desktop)]
    {
        use tauri_plugin_dialog::DialogExt;
        tauri::async_runtime::spawn_blocking(move || {
            let Some(path) = app
                .dialog()
                .file()
                .add_filter("Application", &["exe"])
                .blocking_pick_file()
            else {
                return Ok(None);
            };
            let path = path.into_path().map_err(|_| "invalid_application_path")?;
            Ok(Some(path.to_string_lossy().into_owned()))
        })
        .await
        .map_err(|_| "invalid_application_path")?
    }
    #[cfg(not(desktop))]
    {
        let _ = app;
        Err("desktop_only".into())
    }
}

#[cfg(desktop)]
pub fn hotkeys(app: &tauri::AppHandle, settings: &Advanced) -> Result<(), String> {
    use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut};
    let keys = [&settings.hotkey_toggle, &settings.hotkey_show]
        .into_iter()
        .filter(|s| !s.trim().is_empty())
        .map(|s| {
            s.parse::<Shortcut>()
                .map_err(|_| "invalid_hotkey".to_string())
        })
        .collect::<Result<Vec<_>, _>>()?;
    if keys.len() == 2 && keys[0] == keys[1] {
        return Err("duplicate_hotkey".into());
    }
    app.global_shortcut()
        .unregister_all()
        .map_err(|_| "hotkey_registration_failed")?;
    for key in keys {
        if app.global_shortcut().register(key).is_err() {
            let _ = app.global_shortcut().unregister_all();
            return Err("hotkey_registration_failed".into());
        }
    }
    Ok(())
}
#[cfg(not(desktop))]
pub fn hotkeys(_app: &tauri::AppHandle, _settings: &Advanced) -> Result<(), String> {
    Ok(())
}
#[cfg(desktop)]
pub fn show_main(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

#[cfg(desktop)]
pub fn plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    use tauri_plugin_global_shortcut::{Shortcut, ShortcutState};
    tauri_plugin_global_shortcut::Builder::new()
        .with_handler(|app, shortcut, event| {
            if event.state() != ShortcutState::Pressed {
                return;
            }
            let toggle = {
                let state = app.state::<AppState>();
                let Ok(guard) = state.store.lock() else {
                    return;
                };
                let Some(store) = guard.as_ref() else {
                    return;
                };
                store
                    .library
                    .settings
                    .advanced
                    .hotkey_toggle
                    .parse::<Shortcut>()
                    .is_ok_and(|s| &s == shortcut)
            };
            if toggle {
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    let state = app.state::<AppState>();
                    if state.runtime.status().await.session_active {
                        let _ = super::disconnect(state, app.clone()).await;
                    } else {
                        let selected = state
                            .store
                            .lock()
                            .ok()
                            .and_then(|g| g.as_ref().and_then(|s| s.library.selected.clone()));
                        if let Some(id) = selected {
                            let _ = super::connect_profile(id, None, state, app.clone()).await;
                        }
                    }
                });
            } else {
                show_main(app);
            }
        })
        .build()
}
#[tauri::command]
pub fn select_profile(id: String, state: State<'_, AppState>) -> Result<(), String> {
    let mut guard = state.store.lock().map_err(|_| "state_unavailable")?;
    let store = guard.as_mut().ok_or("settings_loading")?;
    store.transaction(|lib| {
        if !lib.profiles.iter().any(|p| p.id == id) {
            return Err("profile_not_found");
        }
        lib.selected = Some(id);
        Ok(())
    })?;
    Ok(())
}
#[tauri::command]
pub fn clear_statistics(state: State<'_, AppState>) {
    state.runtime.clear_statistics();
}
#[tauri::command]
pub async fn open_storage(state: State<'_, AppState>) -> Result<(), String> {
    #[cfg(windows)]
    {
        let path = state.path.parent().ok_or("settings_directory_failed")?;
        std::fs::create_dir_all(path).map_err(|_| "settings_directory_failed")?;
        std::process::Command::new("explorer.exe")
            .arg(path)
            .spawn()
            .map_err(|_| "folder_open_failed")?;
        Ok(())
    }
    #[cfg(not(windows))]
    Err("desktop_only".into())
}
#[tauri::command]
pub async fn export_backup(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    let data = {
        let guard = state.store.lock().map_err(|_| "state_unavailable")?;
        let lib = &guard.as_ref().ok_or("settings_loading")?.library;
        serde_json::to_vec_pretty(&json!({"schema":"sbp.backup.v1","library":lib}))
            .map_err(|_| "backup_failed")?
    };
    #[cfg(desktop)]
    {
        use tauri_plugin_dialog::DialogExt;
        tauri::async_runtime::spawn_blocking(move || {
            let Some(path) = app
                .dialog()
                .file()
                .set_file_name("SBP-App-backup.json")
                .add_filter("SBP backup", &["json"])
                .blocking_save_file()
            else {
                return Ok(false);
            };
            let path = path.into_path().map_err(|_| "backup_failed")?;
            let mut tmp = tempfile::NamedTempFile::new_in(path.parent().ok_or("backup_failed")?)
                .map_err(|_| "backup_failed")?;
            use std::io::Write;
            tmp.write_all(&data).map_err(|_| "backup_failed")?;
            tmp.as_file().sync_all().map_err(|_| "backup_failed")?;
            tmp.persist(path).map_err(|_| "backup_failed")?;
            Ok(true)
        })
        .await
        .map_err(|_| "backup_failed")?
    }
    #[cfg(not(desktop))]
    Err("desktop_only".into())
}
fn backup(text: &str) -> Result<Library, String> {
    if text.len() > 64 * 1024 * 1024 {
        return Err("settings_too_large".into());
    }
    let value: Value = serde_json::from_str(text).map_err(|_| "invalid_backup")?;
    if value["schema"] != "sbp.backup.v1" {
        return Err("invalid_backup".into());
    }
    let lib: Library =
        serde_json::from_value(value["library"].clone()).map_err(|_| "invalid_backup")?;
    lib.settings.validate()?;
    if lib.profiles.len() > 4096 || lib.subscriptions.len() > 512 {
        return Err("invalid_backup".into());
    }
    let mut ids = std::collections::HashSet::new();
    for p in &lib.profiles {
        if p.id.is_empty() || !ids.insert(&p.id) || p.name.len() > 256 || p.group.len() > 256 {
            return Err("invalid_backup".into());
        }
    }
    if lib.selected.as_ref().is_some_and(|id| !ids.contains(id)) {
        return Err("invalid_backup".into());
    }
    Ok(lib)
}
#[tauri::command]
pub fn inspect_backup(text: String) -> Result<Value, String> {
    let lib = backup(&text)?;
    Ok(json!({"profiles":lib.profiles.len(),"subscriptions":lib.subscriptions.len()}))
}
#[tauri::command]
pub async fn restore_backup(
    text: String,
    state: State<'_, AppState>,
    app: tauri::AppHandle,
) -> Result<LibraryView, String> {
    let mut lib = backup(&text)?;
    for s in &mut lib.subscriptions {
        s.retry_at = sbp_core::subscription::now();
    }
    let _operation = state.subscriptions.lock().await;
    let _connection = state.connection.lock().await;
    let previous = {
        let guard = state.store.lock().map_err(|_| "state_unavailable")?;
        guard
            .as_ref()
            .ok_or("settings_loading")?
            .library
            .settings
            .advanced
            .clone()
    };
    if let Err(e) = hotkeys(&app, &lib.settings.advanced) {
        let _ = hotkeys(&app, &previous);
        return Err(e);
    }
    let result = {
        let mut guard = state.store.lock().map_err(|_| "state_unavailable")?;
        let store = guard.as_mut().ok_or("settings_loading")?;
        // Keep an OS-encrypted recovery snapshot before replacing the active library.
        if state.path.is_file() {
            let mut snapshot = std::fs::read(&state.path).map_err(|_| "backup_failed")?;
            let directory = state.path.parent().ok_or("backup_failed")?.to_owned();
            #[cfg(windows)]
            let directory = if super::portable::launcher().is_some() {
                snapshot = super::protection::windows::transform(&snapshot, false)?;
                app.path()
                    .app_local_data_dir()
                    .map_err(|_| "backup_failed")?
            } else {
                directory
            };
            std::fs::create_dir_all(&directory).map_err(|_| "backup_failed")?;
            std::fs::write(directory.join("settings.before-restore.bin"), snapshot)
                .map_err(|_| "backup_failed")?;
        }
        store
            .transaction(|old| {
                *old = lib;
                Ok(())
            })
            .map(|_| store.library.view())
            .map_err(str::to_owned)
    };
    if result.is_err() {
        let _ = hotkeys(&app, &previous);
    } else {
        state.runtime.disconnect().await;
    }
    result
}
#[cfg(windows)]
async fn powershell(script: &str) -> Result<String, String> {
    let mut command = tokio::process::Command::new("powershell.exe");
    command
        .args(["-NoProfile", "-NonInteractive", "-Command", script])
        .creation_flags(0x08000000)
        .kill_on_drop(true);
    let result = tokio::time::timeout(std::time::Duration::from_secs(120), command.output())
        .await
        .map_err(|_| "windows_action_timeout")?
        .map_err(|_| "windows_action_failed")?;
    if !result.status.success() {
        return Err("windows_action_failed".into());
    }
    String::from_utf8(result.stdout).map_err(|_| "windows_action_failed".into())
}
#[tauri::command]
pub async fn uwp_apps() -> Result<Value, String> {
    #[cfg(windows)]
    {
        let raw=powershell("[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new(); ConvertTo-Json -Compress -InputObject @(Get-AppxPackage | Select-Object Name,PackageFamilyName)").await?;
        let apps: Value = serde_json::from_str(&raw).map_err(|_| "windows_action_failed")?;
        let exemptions=powershell("[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new(); & $env:WINDIR\\System32\\CheckNetIsolation.exe LoopbackExempt -s").await?;
        let mut output = Vec::new();
        for app in apps.as_array().ok_or("windows_action_failed")? {
            let family = app["PackageFamilyName"].as_str().unwrap_or_default();
            output.push(json!({"name":app["Name"],"family":family,"enabled":exemptions.to_lowercase().contains(&family.to_lowercase())}));
        }
        Ok(json!(output))
    }
    #[cfg(not(windows))]
    Err("desktop_only".into())
}
#[tauri::command]
pub async fn set_uwp_loopback(family: String, enabled: bool) -> Result<(), String> {
    if family.is_empty()
        || family.len() > 300
        || !family
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
    {
        return Err("invalid_package_family".into());
    }
    #[cfg(windows)]
    {
        let action = if enabled { "-a" } else { "-d" };
        powershell(&format!("$ErrorActionPreference='Stop';$p=Start-Process -FilePath \"$env:WINDIR\\System32\\CheckNetIsolation.exe\" -Verb RunAs -WindowStyle Hidden -ArgumentList @('LoopbackExempt','{action}','-n={family}') -Wait -PassThru;exit $p.ExitCode")).await?;
        Ok(())
    }
    #[cfg(not(windows))]
    Err("desktop_only".into())
}
#[tauri::command]
pub async fn restart_as_admin(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    #[cfg(windows)]
    {
        let exe = super::portable::executable().map_err(|_| "windows_action_failed")?;
        let path = exe.to_string_lossy().replace('\'', "''");
        let dir = exe
            .parent()
            .ok_or("windows_action_failed")?
            .to_string_lossy()
            .replace('\'', "''");
        let script = format!(
            "Wait-Process -Id {} -ErrorAction SilentlyContinue;Start-Process -FilePath '{path}' -WorkingDirectory '{dir}'",
            std::process::id()
        );
        use base64::Engine;
        let encoded = base64::engine::general_purpose::STANDARD.encode(
            script
                .encode_utf16()
                .flat_map(u16::to_le_bytes)
                .collect::<Vec<_>>(),
        );
        powershell(&format!("$ErrorActionPreference='Stop';Start-Process -FilePath \"$env:WINDIR\\System32\\WindowsPowerShell\\v1.0\\powershell.exe\" -Verb RunAs -WindowStyle Hidden -ArgumentList @('-NoProfile','-EncodedCommand','{encoded}')")).await?;
        state.runtime.disconnect().await;
        app.exit(0);
        Ok(())
    }
    #[cfg(not(windows))]
    Err("desktop_only".into())
}
