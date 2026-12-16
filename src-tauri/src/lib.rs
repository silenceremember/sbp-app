use sbp_core::storage::{LibraryView, Settings, Store};
use std::{path::PathBuf, sync::Mutex};
use tauri::{Manager, State};
mod desktop;
mod diagnostics;
#[cfg(target_os = "android")]
mod mobile;
#[cfg(windows)]
mod portable;
mod profile_actions;
mod profile_editor;
mod protection;
mod qr;
#[cfg(windows)]
mod subscription_links;
mod subscriptions;
mod updates;
#[cfg(windows)]
mod zapret;

struct AppState {
    #[cfg(target_os = "android")]
    background: std::sync::atomic::AtomicBool,
    connection: tokio::sync::Mutex<()>,
    session_preview: Mutex<Option<Settings>>,
    profile_testing: tokio::sync::Mutex<()>,
    cancel_test: tokio::sync::Notify,
    profile_results:
        tokio::sync::Mutex<std::collections::BTreeMap<String, profile_actions::RecordedTest>>,
    store: Mutex<Option<Store>>,
    path: PathBuf,
    runtime: sbp_runtime::Runtime,
    subscriptions: tokio::sync::Mutex<()>,
}

fn resolve_route_targets(
    lib: &sbp_core::storage::Library,
    settings: &Settings,
) -> Result<Vec<sbp_core::profiles::Profile>, &'static str> {
    let mut ids = std::collections::BTreeSet::new();
    let mut targets = Vec::new();
    for target in settings
        .advanced
        .rules
        .iter()
        .filter(|rule| {
            sbp_core::route_policy::active_profile(
                rule,
                &settings.connection_mode,
                &settings.advanced.routing_mode,
            )
        })
        .map(|r| &r.target)
        .chain(
            settings
                .advanced
                .services
                .rules
                .iter()
                .filter(|r| cfg!(target_os = "android") && r.mode == "profile")
                .map(|r| &r.target),
        )
    {
        if !ids.insert(target.clone()) {
            continue;
        }
        let p = lib
            .profiles
            .iter()
            .find(|p| &p.id == target)
            .ok_or("routing_target_not_found")?;
        if !lib.profile_available(p, sbp_core::subscription::now()) {
            return Err("subscription_expired");
        }
        targets.push(sbp_core::editor::resolve(lib, p)?);
    }
    if targets.len() > 16 {
        return Err("too_many_routing_targets");
    }
    Ok(targets)
}
#[tauri::command]
async fn active_connections(
    state: State<'_, AppState>,
) -> Result<Vec<sbp_runtime::connections::Connection>, String> {
    state.runtime.connections().await.map_err(str::to_owned)
}
#[tauri::command]
async fn close_active_connection(state: State<'_, AppState>, id: String) -> Result<(), String> {
    state
        .runtime
        .close_connection(&id)
        .await
        .map_err(str::to_owned)
}

#[tauri::command]
async fn check_udp(state: State<'_, AppState>) -> Result<bool, String> {
    let status = state.runtime.status().await;
    if status.state != "connected" {
        return Err("not_connected".into());
    }
    Ok(sbp_runtime::diagnostics::udp_dns(status.port.ok_or("not_connected")?).await)
}

#[tauri::command]
async fn runtime_status(state: State<'_, AppState>) -> Result<sbp_runtime::Status, String> {
    Ok(state.runtime.status().await)
}

#[tauri::command]
async fn disconnect(state: State<'_, AppState>, _app: tauri::AppHandle) -> Result<(), String> {
    let _connection = state.connection.lock().await;
    #[cfg(windows)]
    zapret::pause_automatic();
    state.runtime.disconnect().await;
    #[cfg(target_os = "android")]
    state
        .background
        .store(false, std::sync::atomic::Ordering::Relaxed);
    #[cfg(target_os = "android")]
    tauri::async_runtime::spawn_blocking(move || {
        _app.state::<tauri_plugin_sbp_platform::Platform<tauri::Wry>>()
            .stop_background()
    })
    .await
    .map_err(|_| "android_background_failed")??;
    Ok(())
}

#[tauri::command]
async fn connect_profile(
    id: String,
    preview: Option<Settings>,
    state: State<'_, AppState>,
    _app: tauri::AppHandle,
) -> Result<(), String> {
    let _connection = state.connection.lock().await;
    connect_locked(id, preview, &state, _app, true).await
}

// Subscription refreshes restart the running profile without changing a pending UI choice.
async fn connect_locked(
    id: String,
    preview: Option<Settings>,
    state: &AppState,
    _app: tauri::AppHandle,
    select: bool,
) -> Result<(), String> {
    // A user connection takes priority over an isolated probe of the same key.
    state.cancel_test.notify_waiters();
    let _test_slot = state.profile_testing.lock().await;
    let (profile, settings, targets) = {
        let mut guard = state.store.lock().map_err(|_| "state_unavailable")?;
        let store = guard.as_mut().ok_or("settings_loading")?;
        // Preview belongs to this connection only. Never write it into Store.
        let mut settings = preview
            .clone()
            .unwrap_or_else(|| store.library.settings.clone());
        settings.validate()?;
        #[cfg(target_os = "android")]
        let local = id == mobile::LOCAL_ID;
        #[cfg(not(target_os = "android"))]
        let local = false;
        #[cfg(target_os = "android")]
        let profile = if local {
            mobile::local_profile(&mut settings)?
        } else {
            store.library.connection_profile(&id)?
        };
        #[cfg(not(target_os = "android"))]
        let profile = store.library.connection_profile(&id)?;
        sbp_core::advanced::effective(
            &mut settings,
            store
                .library
                .subscriptions
                .iter()
                .find(|s| Some(&s.id) == profile.source.as_ref()),
        );
        let targets = if settings.advanced.routing_mode == "rules" {
            resolve_route_targets(&store.library, &settings)?
        } else {
            Vec::new()
        };
        if select && !local && store.library.selected.as_ref() != Some(&id) {
            store.transaction(|lib| {
                lib.selected = Some(id);
                Ok(())
            })?;
        }
        (profile, settings, targets)
    };
    #[cfg(target_os = "android")]
    let android = {
        let app = _app.clone();
        let vpn = settings.connection_mode == "vpn";
        let services = settings.advanced.services.clone();
        (app, vpn, services)
    };
    let result = state
        .runtime
        .connect_with_targets(vec![profile], settings, targets)
        .await
        .map_err(str::to_owned);
    // Bind our listener first. Only pass the port the runtime actually owns
    // to Android, including when another application has taken the default.
    #[cfg(target_os = "android")]
    let result = match result {
        Ok(()) => {
            let (app, vpn, services) = android;
            let port = state.runtime.status().await.port;
            let start = tauri::async_runtime::spawn_blocking(move || {
                let platform = app.state::<tauri_plugin_sbp_platform::Platform<tauri::Wry>>();
                let port = port.ok_or("proxy_port_unavailable")?;
                platform.stop_background()?;
                if vpn {
                    platform.start_vpn(port, &services.app_mode, &services.apps)
                } else {
                    platform.start_background()
                }
            })
            .await
            .unwrap_or_else(|_| Err("android_background_failed".into()));
            if start.is_err() {
                state.runtime.disconnect().await;
            }
            state
                .background
                .store(start.is_ok(), std::sync::atomic::Ordering::Relaxed);
            start
        }
        Err(e) => Err(e),
    };
    if result.is_ok() {
        *state
            .session_preview
            .lock()
            .map_err(|_| "state_unavailable")? = preview;
    }
    #[cfg(target_os = "android")]
    if result.is_err() {
        let _ = tauri::async_runtime::spawn_blocking(move || {
            _app.state::<tauri_plugin_sbp_platform::Platform<tauri::Wry>>()
                .stop_background()
        })
        .await;
    }
    result
}

#[tauri::command]
async fn initialize(app: tauri::AppHandle) -> Result<LibraryView, String> {
    #[cfg(target_os = "android")]
    mobile::init(&app).await?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let mut guard = state.store.lock().map_err(|_| "state_unavailable")?;
        if guard.is_none() {
            let mut store = Store::open(
                &state.path,
                std::sync::Arc::new(protection::PlatformProtector(app.clone())),
            )?;
            #[cfg(target_os = "android")]
            mobile::restore(&app, &mut store.library);
            // Render saved profiles immediately; refresh their server-owned data in the
            // background even when the previous process scheduled a later refresh.
            for subscription in &mut store.library.subscriptions {
                subscription.retry_at = sbp_core::subscription::now();
            }
            *guard = Some(store);
        }
        #[cfg(windows)]
        updates::acknowledge_startup(&app.state::<updates::Updater>());
        let store = guard.as_ref().ok_or("settings_loading")?;
        let _ = desktop::hotkeys(&app, &store.library.settings.advanced);
        Ok::<_, String>(store.library.view())
    })
    .await
    .map_err(|_| "settings_loading")?
}

#[tauri::command]
fn library(state: State<'_, AppState>) -> Result<LibraryView, String> {
    let guard = state.store.lock().map_err(|_| "state_unavailable")?;
    Ok(guard.as_ref().ok_or("settings_loading")?.library.view())
}

#[tauri::command]
async fn import_profiles(
    text: String,
    group: String,
    state: State<'_, AppState>,
) -> Result<LibraryView, String> {
    let mut guard = state.store.lock().map_err(|_| "state_unavailable")?;
    let store = guard.as_mut().ok_or("settings_loading")?;
    store.transaction(|lib| lib.import(&text, &group))?;
    Ok(store.library.view())
}

#[tauri::command]
async fn remove_profiles(
    ids: Vec<String>,
    state: State<'_, AppState>,
    app: tauri::AppHandle,
) -> Result<LibraryView, String> {
    let _operation = state.connection.lock().await;
    let view = {
        let mut guard = state.store.lock().map_err(|_| "state_unavailable")?;
        let store = guard.as_mut().ok_or("settings_loading")?;
        store.transaction(|lib| {
            sbp_core::profile_actions::ensure_removable(lib, &ids)?;
            lib.remove(&ids);
            Ok(())
        })?;
        store.library.view()
    };
    for id in &ids {
        if state.runtime.uses_profile(id).await {
            replan_session(&state, app, &ids).await?;
            break;
        }
    }
    Ok(view)
}

// Caller holds the connection lock. Do not retain old credentials in a
// fallback plan, or leave the active server disconnected for a reserve edit.
async fn replan_session(
    state: &AppState,
    app: tauri::AppHandle,
    removed: &[String],
) -> Result<(), String> {
    let status = state.runtime.status().await;
    let Some(active) = status
        .profile_id
        .filter(|id| status.session_active && !removed.contains(id))
    else {
        state.runtime.disconnect().await;
        return Ok(());
    };
    let preview = state
        .session_preview
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    if let Err(error) = connect_locked(active, preview, state, app, false).await {
        state.runtime.disconnect().await;
        return Err(error);
    }
    Ok(())
}

#[tauri::command]
async fn update_profile(
    id: String,
    name: String,
    group: String,
    state: State<'_, AppState>,
) -> Result<LibraryView, String> {
    if name.trim().is_empty() || name.len() > 256 || group.trim().is_empty() || group.len() > 256 {
        return Err("invalid_profile_name".into());
    }
    let mut guard = state.store.lock().map_err(|_| "state_unavailable")?;
    let store = guard.as_mut().ok_or("settings_loading")?;
    store.transaction(|lib| {
        let profile = lib
            .profiles
            .iter_mut()
            .find(|p| p.id == id)
            .ok_or("profile_not_found")?;
        profile.name = name.trim().into();
        profile.group = group.trim().into();
        Ok(())
    })?;
    Ok(store.library.view())
}

#[tauri::command]
async fn save_settings(
    app: tauri::AppHandle,
    settings: Settings,
    state: State<'_, AppState>,
) -> Result<LibraryView, String> {
    settings.validate()?;
    let _operation = state.connection.lock().await;
    #[cfg(target_os = "android")]
    let network = mobile::network(&app, settings.advanced.services.remember_wifi).await?;
    let (previous, profile) = {
        let guard = state.store.lock().map_err(|_| "state_unavailable")?;
        let store = guard.as_ref().ok_or("settings_loading")?;
        if settings.advanced.routing_mode == "rules" {
            resolve_route_targets(&store.library, &settings)?;
        }
        let profile = store
            .library
            .profiles
            .iter()
            .find(|p| Some(&p.id) == store.library.selected.as_ref())
            .and_then(|p| sbp_core::editor::resolve(&store.library, p).ok());
        (store.library.settings.advanced.clone(), profile)
    };
    if let Some(profile) = profile {
        state.runtime.validate(&profile, &settings).await?;
    }
    for (template, link) in [
        (
            &settings.advanced.xray_template,
            "vless://00000000-0000-4000-8000-000000000001@localhost:443?security=none",
        ),
        (
            &settings.advanced.singbox_template,
            "hysteria2://validation@localhost:443",
        ),
    ] {
        if !template.trim().is_empty() {
            let probe = sbp_core::profiles::import_link(link)?;
            state.runtime.validate(&probe, &settings).await?;
        }
    }

    if let Err(e) = desktop::hotkeys(&app, &settings.advanced) {
        let _ = desktop::hotkeys(&app, &previous);
        return Err(e);
    }
    let mut guard = state.store.lock().map_err(|_| "state_unavailable")?;
    let store = guard.as_mut().ok_or("settings_loading")?;
    if let Err(e) = store.transaction(|lib| {
        #[cfg(target_os = "android")]
        mobile::save_network(lib, &settings.advanced.services, &network)?;
        lib.settings = settings;
        Ok(())
    }) {
        let _ = desktop::hotkeys(&app, &previous);
        return Err(e.into());
    }
    Ok(store.library.view())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    if sbp_runtime::system_proxy_guardian() {
        return;
    }
    let context = tauri::generate_context!();
    #[cfg(windows)]
    let context = {
        let mut context = context;
        if portable::launcher().is_some() {
            // Tauri uses this identifier for single-instance and WebView storage.
            context.config_mut().identifier.push_str(".portable");
        }
        context
    };
    let builder = tauri::Builder::default();
    #[cfg(windows)]
    let builder = builder.manage(subscription_links::PendingLinks::at_launch());
    #[cfg(desktop)]
    let builder = builder
        .plugin(desktop::plugin())
        .plugin(tauri_plugin_dialog::init());
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _| {
        #[cfg(windows)]
        subscription_links::receive(app, &_args);
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.show();
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
    }));
    builder
        .plugin(tauri_plugin_sbp_platform::init())
        .setup(|app| {
            #[cfg(not(target_os = "android"))]
            let dir = {
                let executable = std::env::current_exe()?;
                let portable = executable
                    .parent()
                    .filter(|p| p.join("portable.flag").exists());
                let dir = match portable {
                    Some(dir) => dir.join("data"),
                    None => app.path().app_data_dir()?,
                };
                dir
            };
            #[cfg(target_os = "android")]
            let dir = app.path().app_data_dir()?;
            #[cfg(not(target_os = "android"))]
            let engines = app.path().resource_dir()?.join("engines");
            #[cfg(target_os = "android")]
            let engines = dir.join("engines");
            let path = dir.join("settings.bin");
            #[cfg(windows)]
            let path = portable::launcher()
                .map(|launcher| launcher.with_file_name("sbp-app.json"))
                .unwrap_or(path);
            #[cfg(target_os = "android")]
            app.manage(mobile::Monitor::default());
            app.manage(AppState {
                #[cfg(target_os = "android")]
                background: std::sync::atomic::AtomicBool::new(false),
                connection: tokio::sync::Mutex::new(()),
                session_preview: Mutex::new(None),
                profile_testing: Default::default(),
                cancel_test: Default::default(),
                profile_results: Default::default(),
                store: Mutex::new(None),
                path,
                runtime: sbp_runtime::Runtime::new(engines),
                subscriptions: tokio::sync::Mutex::new(()),
            });
            // Tauri's Android app_data_dir is dataDir, while FileProvider's
            // files-path intentionally exposes only filesDir/updates.
            #[cfg(target_os = "android")]
            let update_dir = dir.join("files/updates");
            #[cfg(not(target_os = "android"))]
            let update_dir = dir.join("updates");
            app.manage(updates::Updater::new(update_dir));
            #[cfg(target_os = "android")]
            {
                tauri::async_runtime::spawn(mobile::maintain(app.handle().clone()));
            }
            #[cfg(windows)]
            {
                tauri::async_runtime::spawn(zapret::maintain(app.handle().clone()));
            }
            tauri::async_runtime::spawn(updates::maintain(app.handle().clone()));
            tauri::async_runtime::spawn(subscriptions::maintain(app.handle().clone()));
            tauri::async_runtime::spawn(subscriptions::supervise(app.handle().clone()));
            Ok(())
        })
        .on_window_event(|window, event| {
            // Handle both the caption button and Alt+F4. Never intercept an
            // ordinary close unless installation on exit was explicitly saved.
            #[cfg(windows)]
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() != "main"
                    || !window
                        .state::<AppState>()
                        .store
                        .lock()
                        .ok()
                        .and_then(|store| {
                            store
                                .as_ref()
                                .map(|s| s.library.settings.updates.install_on_exit)
                        })
                        .unwrap_or(false)
                {
                    return;
                }
                static CLOSING: std::sync::atomic::AtomicBool =
                    std::sync::atomic::AtomicBool::new(false);
                api.prevent_close();
                if CLOSING.swap(true, std::sync::atomic::Ordering::AcqRel) {
                    return;
                }
                let window = window.clone();
                tauri::async_runtime::spawn(async move {
                    let app = window.app_handle().clone();
                    let scheduled = updates::install_update(
                        app.clone(),
                        app.state::<updates::Updater>(),
                        Some(true),
                    )
                    .await;
                    if !matches!(scheduled, Ok(true)) && window.destroy().is_err() {
                        CLOSING.store(false, std::sync::atomic::Ordering::Release);
                    }
                });
            }
        })
        .invoke_handler(tauri::generate_handler![
            profile_actions::profile_action,
            profile_actions::profile_cleanup_candidates,
            profile_actions::test_profile,
            profile_actions::cancel_profile_tests,
            profile_actions::share_profile,
            profile_actions::export_profiles,
            desktop::select_profile,
            desktop::windows_proxy_exclusions,
            desktop::clear_statistics,
            desktop::open_storage,
            desktop::export_backup,
            desktop::inspect_backup,
            desktop::restore_backup,
            desktop::uwp_apps,
            desktop::set_uwp_loopback,
            desktop::restart_as_admin,
            profile_editor::get_profile,
            profile_editor::profile_configuration,
            profile_editor::save_profile,
            profile_editor::validate_profile,
            qr::read_clipboard,
            qr::copy_text,
            qr::scan_qr_image,
            qr::scan_qr_screen,
            initialize,
            library,
            import_profiles,
            remove_profiles,
            update_profile,
            save_settings,
            runtime_status,
            desktop::pick_route_application,
            active_connections,
            close_active_connection,
            connect_profile,
            disconnect,
            check_udp,
            #[cfg(windows)]
            zapret::zapret_status,
            #[cfg(windows)]
            zapret::start_zapret,
            #[cfg(windows)]
            zapret::stop_zapret,
            #[cfg(windows)]
            zapret::download_zapret,
            #[cfg(windows)]
            zapret::check_zapret_update,
            #[cfg(windows)]
            zapret::open_zapret_folder,
            #[cfg(windows)]
            zapret::automatic::set_zapret_auto_update,
            #[cfg(windows)]
            zapret::automatic::set_zapret_auto_vpn,
            #[cfg(target_os = "android")]
            mobile::android_apps,
            #[cfg(target_os = "android")]
            mobile::android_local,
            #[cfg(target_os = "android")]
            mobile::android_wifi,
            #[cfg(target_os = "android")]
            mobile::service_status,
            #[cfg(target_os = "android")]
            mobile::service_probe,
            diagnostics::check_proxy_port,
            diagnostics::engine_events,
            diagnostics::traffic_events,
            diagnostics::clear_traffic_events,
            diagnostics::connection_diagnostics,
            diagnostics::export_diagnostics,
            updates::update_status,
            updates::check_update,
            updates::download_update,
            updates::install_update,
            #[cfg(windows)]
            subscription_links::take_subscription_link,
            subscriptions::add_subscription,
            subscriptions::import_subscription_file,
            subscriptions::export_subscription_file,
            subscriptions::probe_subscription_certificate,
            subscriptions::refresh_subscription,
            subscriptions::update_subscription_preferences,
            subscriptions::remove_subscription
        ])
        .run(context)
        .expect("SBP App runtime failed");
}
