use super::AppState;
use sbp_core::{
    profiles::Profile,
    storage::{Library, LibraryView},
    subscription::{self, SavedSubscription},
};
use tauri::{Manager, State};

// A node outage omits all its connections. A disabled device, a changed scope or
// a missing member without a node outage is authoritative and must stay removed.
fn preserve_unreachable_nodes(
    library: &Library,
    old: &SavedSubscription,
    saved: &mut SavedSubscription,
    profiles: &mut Vec<Profile>,
) {
    let now = subscription::now();
    if !saved.manifest.available_at(now) || saved.manifest.warnings.is_empty() {
        return;
    }
    let unavailable: std::collections::HashSet<i64> = saved
        .manifest
        .warnings
        .iter()
        .filter_map(|warning| {
            warning
                .strip_prefix("Server ")?
                .strip_suffix(" unavailable")?
                .parse()
                .ok()
        })
        .collect();
    if unavailable.is_empty() {
        return;
    }
    saved.error = Some("subscription_server_unavailable".into());
    saved.retry_at = now + 30;
    if old.manifest.revision != saved.manifest.revision || !old.manifest.available_at(now) {
        return;
    }
    for device in &old.manifest.devices {
        if !unavailable.contains(&device.binding_id)
            || saved
                .manifest
                .devices
                .iter()
                .any(|d| d.binding_id == device.binding_id && d.device_id == device.device_id)
        {
            continue;
        }
        let profile_id = format!("{}:{}:{}", saved.id, device.binding_id, device.device_id);
        if let Some(profile) = library
            .profiles
            .iter()
            .find(|p| p.id == profile_id && p.source.as_ref() == Some(&saved.id))
        {
            profiles.push(profile.clone());
            saved.manifest.devices.push(device.clone());
        }
    }
}

fn changed_profiles(library: &Library, source: &str, incoming: &[Profile]) -> Vec<String> {
    let by_id: std::collections::HashMap<_, _> =
        incoming.iter().map(|p| (p.id.as_str(), p)).collect();
    library
        .profiles
        .iter()
        .filter(|p| p.source.as_deref() == Some(source))
        .filter(|p| {
            by_id.get(p.id.as_str()).is_none_or(|next| {
                p.engine != next.engine || p.protocol != next.protocol || p.config != next.config
            })
        })
        .map(|p| p.id.clone())
        .collect()
}

async fn session_uses(state: &AppState, ids: &[String]) -> bool {
    for id in ids {
        if state.runtime.uses_profile(id).await {
            return true;
        }
    }
    false
}

async fn update(
    app: &tauri::AppHandle,
    state: &AppState,
    id: &str,
    url: &str,
    pin: &str,
    old: Option<&SavedSubscription>,
    proxy_override: Option<bool>,
) -> Result<(), String> {
    let use_proxy = proxy_override.unwrap_or_else(|| old.is_some_and(|s| s.preferences.use_proxy));
    let proxy_port = if use_proxy {
        let status = state.runtime.status().await;
        if status.state != "connected" {
            return Err("subscription_proxy_not_connected".into());
        }
        status.port
    } else {
        None
    };
    let result = tokio::time::timeout(
        std::time::Duration::from_secs(90),
        sbp_runtime::subscriptions::refresh_with_proxy(
            id,
            url,
            pin,
            old.map(|s| &s.manifest),
            proxy_port,
        ),
    )
    .await
    .unwrap_or(Err("subscription_network_failed"));
    let _connection = state.connection.lock().await;
    let mut changed = Vec::new();
    let outcome = (|| -> Result<(), String> {
        let mut guard = state.store.lock().map_err(|_| "state_unavailable")?;
        let store = guard.as_mut().ok_or("settings_loading")?;
        match result {
            Ok((mut saved, mut profiles)) => {
                if let Some(old) = old {
                    saved.preferences = old.preferences.clone();
                }
                if saved.preferences.refresh_seconds > 0 {
                    saved.retry_at = subscription::now() + saved.preferences.refresh_seconds as i64;
                }
                if let Some(old) = old {
                    preserve_unreachable_nodes(&store.library, old, &mut saved, &mut profiles);
                }
                if !saved.preferences.name.is_empty() {
                    for p in &mut profiles {
                        p.group = saved.preferences.name.clone();
                    }
                }
                // Preserve refreshed provider sessions only when the actual transport configuration matches.
                for profile in &mut profiles {
                    if let Some(previous) = store
                        .library
                        .profiles
                        .iter()
                        .find(|p| p.id == profile.id && p.original == profile.original)
                    {
                        if let Some(cache) = previous.config.get("cache") {
                            profile.config["cache"] = cache.clone();
                        }
                    }
                }
                let updates = changed_profiles(&store.library, id, &profiles);
                store.transaction(|lib| lib.replace_subscription(saved, profiles))?;
                changed = updates;
            }
            Err(error) => {
                if old.is_some() {
                    store.transaction(|lib| {
                        if let Some(saved) = lib.subscriptions.iter_mut().find(|s| s.id == id) {
                            saved.error = Some(error.into());
                            saved.retry_at = subscription::now() + 30;
                            if error == "subscription_access_denied" {
                                saved.manifest.active = false;
                                changed = changed_profiles(lib, id, &[]);
                                lib.remove(&changed);
                            }
                        }
                        Ok(())
                    })?;
                }
                return Err(error.into());
            }
        }
        Ok(())
    })();
    if session_uses(state, &changed).await {
        if outcome.is_ok() {
            super::replan_session(state, app.clone(), &[]).await?;
        } else {
            state.runtime.disconnect().await;
        }
    }
    outcome
}

#[tauri::command]
pub async fn add_subscription(
    app: tauri::AppHandle,
    url: String,
    pin: String,
    state: State<'_, AppState>,
) -> Result<LibraryView, String> {
    let _operation = state.subscriptions.lock().await;
    let url = url.trim();
    let existing = {
        let guard = state.store.lock().map_err(|_| "state_unavailable")?;
        guard
            .as_ref()
            .ok_or("settings_loading")?
            .library
            .subscriptions
            .iter()
            .find(|s| s.url == url)
            .cloned()
    };
    let id = existing
        .as_ref()
        .map(|s| s.id.clone())
        .unwrap_or_else(subscription::new_id);
    update(&app, &state, &id, url, &pin, existing.as_ref(), None).await?;
    drop(_operation);
    super::library(state)
}

#[tauri::command]
pub async fn refresh_subscription(
    app: tauri::AppHandle,
    id: String,
    use_proxy: Option<bool>,
    state: State<'_, AppState>,
) -> Result<LibraryView, String> {
    let _operation = state.subscriptions.lock().await;
    let saved = {
        let guard = state.store.lock().map_err(|_| "state_unavailable")?;
        guard
            .as_ref()
            .ok_or("settings_loading")?
            .library
            .subscriptions
            .iter()
            .find(|s| s.id == id)
            .cloned()
            .ok_or("subscription_not_found")?
    };
    update(
        &app,
        &state,
        &id,
        &saved.url,
        &saved.certificate_sha256,
        Some(&saved),
        use_proxy,
    )
    .await?;
    drop(_operation);
    super::library(state)
}

#[tauri::command]
pub async fn remove_subscription(
    id: String,
    state: State<'_, AppState>,
) -> Result<LibraryView, String> {
    let _operation = state.subscriptions.lock().await;
    let _connection = state.connection.lock().await;
    let (view, removed) = {
        let mut guard = state.store.lock().map_err(|_| "state_unavailable")?;
        let store = guard.as_mut().ok_or("settings_loading")?;
        let ids = changed_profiles(&store.library, &id, &[]);
        store.transaction(|lib| {
            lib.subscriptions.retain(|s| s.id != id);
            lib.remove(&ids);
            Ok(())
        })?;
        (store.library.view(), ids)
    };
    if session_uses(&state, &removed).await {
        state.runtime.disconnect().await;
    }
    Ok(view)
}

pub async fn maintain(app: tauri::AppHandle) {
    loop {
        tokio::time::sleep(std::time::Duration::from_secs(5)).await;
        let state = app.state::<AppState>();
        let due = {
            let Ok(guard) = state.store.lock() else {
                continue;
            };
            let Some(store) = guard.as_ref() else {
                continue;
            };
            let now = subscription::now();
            let due: Vec<_> = store
                .library
                .subscriptions
                .iter()
                .filter(|s| s.retry_at <= now)
                .cloned()
                .collect();
            due
        };
        for saved in due {
            let _operation = state.subscriptions.lock().await;
            // A manual refresh/removal may have happened while waiting for the operation lock.
            let current = {
                let Ok(guard) = state.store.lock() else {
                    continue;
                };
                guard
                    .as_ref()
                    .and_then(|v| {
                        v.library
                            .subscriptions
                            .iter()
                            .find(|s| s.id == saved.id && s.retry_at <= subscription::now())
                    })
                    .cloned()
            };
            if let Some(saved) = current {
                let _ = update(
                    &app,
                    &state,
                    &saved.id,
                    &saved.url,
                    &saved.certificate_sha256,
                    Some(&saved),
                    None,
                )
                .await;
            }
        }
    }
}

/// Expiry enforcement is independent of network refreshes and of the WebView's lifecycle.
pub async fn supervise(app: tauri::AppHandle) {
    loop {
        tokio::time::sleep(std::time::Duration::from_secs(1)).await;
        let state = app.state::<AppState>();
        let Ok(_connection) = state.connection.try_lock() else {
            continue;
        };
        let status = state.runtime.status().await;
        let blocked = {
            let Ok(guard) = state.store.lock() else {
                continue;
            };
            let now = subscription::now();
            let mut active_ids = status.profile_id.iter().chain(
                status
                    .route_targets
                    .iter()
                    .filter_map(|target| target.profile_id.as_ref()),
            );
            status.session_active
                && active_ids.any(|id| {
                    guard.as_ref().is_none_or(|store| {
                        !store
                            .library
                            .profiles
                            .iter()
                            .any(|p| &p.id == id && store.library.profile_available(p, now))
                    })
                })
        };
        if blocked {
            state.runtime.disconnect().await;
        }
        #[cfg(target_os = "android")]
        if state.background.load(std::sync::atomic::Ordering::Relaxed) {
            let app = app.clone();
            let stop = blocked || !status.session_active;
            let vpn = status.mode == "vpn";
            let alive = tauri::async_runtime::spawn_blocking(move || {
                let platform = app.state::<tauri_plugin_sbp_platform::Platform<tauri::Wry>>();
                if stop {
                    let _ = platform.stop_background();
                    return false;
                }
                !vpn || platform.vpn_status().unwrap_or(false)
            })
            .await
            .unwrap_or(false);
            if !alive {
                state
                    .background
                    .store(false, std::sync::atomic::Ordering::Relaxed);
                state.runtime.disconnect().await;
            }
        }
    }
}

#[tauri::command]
pub async fn update_subscription_preferences(
    id: String,
    preferences: sbp_core::subscription::SubscriptionPreferences,
    state: State<'_, AppState>,
) -> Result<LibraryView, String> {
    if preferences.name.len() > 256
        || (preferences.refresh_seconds != 0
            && !(30..=86400).contains(&preferences.refresh_seconds))
    {
        return Err("invalid_subscription_preferences".into());
    }
    let _operation = state.subscriptions.lock().await;
    let mut guard = state.store.lock().map_err(|_| "state_unavailable")?;
    let store = guard.as_mut().ok_or("settings_loading")?;
    store.transaction(|lib| {
        let saved = lib
            .subscriptions
            .iter_mut()
            .find(|s| s.id == id)
            .ok_or("subscription_not_found")?;
        saved.preferences = preferences;
        let name = if saved.preferences.name.is_empty() {
            &saved.manifest.name
        } else {
            &saved.preferences.name
        };
        for p in &mut lib.profiles {
            if p.source.as_deref() == Some(&id) {
                p.group = name.clone();
            }
        }
        saved.retry_at = subscription::now()
            + if saved.preferences.refresh_seconds == 0 {
                saved.manifest.refresh_after_seconds
            } else {
                saved.preferences.refresh_seconds
            } as i64;
        Ok(())
    })?;
    Ok(store.library.view())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn outage_only_preserves_authorized_connections_of_the_unreachable_node() {
        let old: SavedSubscription = serde_json::from_value(json!({
            "id": "sub", "url": "https://example.test", "certificate_sha256": "",
            "refreshed_at": 1, "retry_at": 1, "manifest": {
                "schema":"linker.subscription.v1", "active": true, "name":"Test", "revision":7,
                "expires_at":"9999-12-31T23:59:59Z", "refresh_after_seconds":300,
                "devices": [
                    {"binding_id":1,"device_id":1,"name":"A","method":"xray","generation":1,
                        "server":"Alpha","profile_path":"/client/v1/profile/1/1"},
                    {"binding_id":2,"device_id":1,"name":"B","method":"xray","generation":1,
                        "server":"Beta","profile_path":"/client/v1/profile/2/1"}
                ]
            }
        }))
        .unwrap();
        let mut library = Library::default();
        for node in 1..=2 {
            let mut profile = sbp_core::profiles::import_link("socks://example.test:1080").unwrap();
            profile.id = format!("sub:{node}:1");
            profile.source = Some(old.id.clone());
            library.profiles.push(profile);
        }

        let mut partial = old.clone();
        partial.manifest.devices.clear();
        partial.manifest.warnings = vec![
            "Server 1 unavailable".into(),
            "Server 2 connection unavailable".into(),
        ];
        let mut saved = partial.clone();
        let mut profiles = Vec::new();
        preserve_unreachable_nodes(&library, &old, &mut saved, &mut profiles);
        assert_eq!(
            saved.error.as_deref(),
            Some("subscription_server_unavailable")
        );
        assert!(saved.manifest.devices == old.manifest.devices[..1]);
        assert_eq!(profiles.len(), 1);
        assert_eq!(profiles[0].id, "sub:1:1");
        assert_eq!(changed_profiles(&library, "sub", &profiles), ["sub:2:1"]);
        profiles[0].name = "Updated label".into();
        assert_eq!(changed_profiles(&library, "sub", &profiles), ["sub:2:1"]);
        profiles[0].config["new_key"] = json!("changed");
        assert_eq!(
            changed_profiles(&library, "sub", &profiles),
            ["sub:1:1", "sub:2:1"]
        );

        let mut revoked = partial.clone();
        revoked.manifest.active = false;
        partial.manifest.revision += 1;
        for mut next in [revoked, partial] {
            let mut profiles = Vec::new();
            preserve_unreachable_nodes(&library, &old, &mut next, &mut profiles);
            assert!(profiles.is_empty());
            assert!(next.manifest.devices.is_empty());
        }
    }
}
