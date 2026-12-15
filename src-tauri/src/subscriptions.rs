use super::AppState;
use sbp_core::{
    profiles::Profile,
    storage::{Library, LibraryView},
    subscription::{self, SavedSubscription, SubscriptionSource},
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

fn normalize_pin(value: &str) -> Result<String, &'static str> {
    if value.contains(':') && !value.split(':').all(|byte| byte.len() == 2) {
        return Err("invalid_certificate_pin");
    }
    let hex = value.replace(':', "");
    if hex.len() != 64 || !hex.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err("invalid_certificate_pin");
    }
    Ok(hex.to_ascii_lowercase())
}

pub(super) fn subscription_input<'a, 's>(
    input: &'a str,
    confirmed: &str,
    subscriptions: &'s [SavedSubscription],
) -> Result<(&'a str, String, Option<&'s SavedSubscription>), &'static str> {
    let input = input.trim();
    let (url, fragment) = match input.split_once('#') {
        Some((url, fragment)) => (url, Some(fragment)),
        None => (input, None),
    };
    let source = match SubscriptionSource::parse(url) {
        Ok(source) => source,
        Err(error) if fragment.is_some() => return Err(error),
        Err(_) => {
            // External subscriptions use ordinary HTTPS or a provider-supplied
            // pin for this exact URL. Never share panel pins or probe them.
            let existing = subscriptions.iter().find(|s| s.url == url);
            let previous = existing
                .map(|s| s.certificate_sha256.trim())
                .filter(|pin| !pin.is_empty())
                .map(normalize_pin)
                .transpose()?;
            let pin = if confirmed.trim().is_empty() {
                previous.unwrap_or_default()
            } else {
                let pin = normalize_pin(confirmed.trim())?;
                if previous.is_some_and(|known| known != pin) {
                    return Err("subscription_certificate_mismatch");
                }
                pin
            };
            return Ok((url, pin, existing));
        }
    };
    let linked = fragment
        .map(|part| {
            normalize_pin(
                part.strip_prefix("sha256=")
                    .ok_or("invalid_certificate_pin")?,
            )
        })
        .transpose()?;
    let confirmed = confirmed.trim();
    let explicit = (!confirmed.is_empty())
        .then(|| normalize_pin(confirmed))
        .transpose()?;
    let origin = source.manifest_url().origin();
    let mut existing = None;
    let mut shared = None;
    let mut ambiguous = false;
    for saved in subscriptions {
        let Ok(other) = SubscriptionSource::parse(&saved.url) else {
            continue;
        };
        if other.manifest_url().origin() != origin {
            continue;
        }
        if other.manifest_url() == source.manifest_url()
            && other.bearer_token() == source.bearer_token()
        {
            existing = Some(saved);
        }
        if saved.certificate_sha256.is_empty() {
            continue;
        }
        match normalize_pin(saved.certificate_sha256.trim()) {
            Ok(pin) if shared.is_none() => shared = Some(pin),
            Ok(pin) if shared.as_ref() == Some(&pin) => {}
            _ => ambiguous = true,
        }
    }
    let previous = existing
        .map(|s| s.certificate_sha256.trim())
        .filter(|pin| !pin.is_empty())
        .map(normalize_pin)
        .transpose()?;
    // Re-check the saved pin under the operation lock on confirmation, even
    // if trust changed in the interval while the dialog was open.
    let known = previous.or(shared.filter(|_| !ambiguous));
    if linked
        .as_ref()
        .zip(explicit.as_ref())
        .is_some_and(|(a, b)| a != b)
        || known
            .as_ref()
            .zip(linked.as_ref().or(explicit.as_ref()))
            .is_some_and(|(a, b)| a != b)
    {
        return Err("subscription_certificate_mismatch");
    }
    let pin = known.or(linked).or(explicit).unwrap_or_default();
    Ok((url, pin, existing))
}

fn probe_source(
    input: &str,
    subscriptions: &[SavedSubscription],
) -> Result<SubscriptionSource, &'static str> {
    let source = SubscriptionSource::parse(input.trim())?;
    let origin = source.manifest_url().origin();
    if subscriptions.iter().any(|saved| {
        !saved.certificate_sha256.is_empty()
            && SubscriptionSource::parse(&saved.url)
                .is_ok_and(|other| other.manifest_url().origin() == origin)
    }) {
        return Err("subscription_certificate_mismatch");
    }
    Ok(source)
}

#[derive(serde::Serialize)]
pub struct PanelCertificate {
    origin: String,
    pin: String,
}

#[tauri::command]
pub async fn probe_subscription_certificate(
    url: String,
    state: State<'_, AppState>,
) -> Result<PanelCertificate, String> {
    let source = {
        let guard = state.store.lock().map_err(|_| "state_unavailable")?;
        let saved = &guard
            .as_ref()
            .ok_or("settings_loading")?
            .library
            .subscriptions;
        probe_source(&url, saved)?
    };
    let origin = source.manifest_url().origin().ascii_serialization();
    let pin = sbp_runtime::subscriptions::probe_panel_certificate(&source).await?;
    Ok(PanelCertificate { origin, pin })
}

#[tauri::command]
pub async fn add_subscription(
    app: tauri::AppHandle,
    url: String,
    pin: String,
    state: State<'_, AppState>,
) -> Result<LibraryView, String> {
    let _operation = state.subscriptions.lock().await;
    let (url, pin, existing) = {
        let guard = state.store.lock().map_err(|_| "state_unavailable")?;
        let saved = &guard
            .as_ref()
            .ok_or("settings_loading")?
            .library
            .subscriptions;
        let (url, pin, existing) = subscription_input(&url, &pin, saved)?;
        (url, pin, existing.cloned())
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

    fn saved_sbp(host: &str, token: &str, pin: &str) -> SavedSubscription {
        serde_json::from_value(json!({
            "id": token, "url": format!("https://{host}/s/{}/manifest.json", token.repeat(43)),
            "certificate_sha256": pin, "refreshed_at": 1, "retry_at": 1,
            "manifest": {
                "schema":"linker.subscription.v1", "active": true, "name":"Test", "revision":1,
                "expires_at":"9999-12-31T23:59:59Z", "refresh_after_seconds":300, "devices":[]
            }
        }))
        .unwrap()
    }

    #[test]
    fn linked_pin_is_removed_before_lookup_and_cannot_replace_trust() {
        let pin = "ab".repeat(32);
        let other = "cd".repeat(32);
        let saved = [saved_sbp("example.test", "a", &pin)];
        let url = &saved[0].url;
        let link = format!("{url}#sha256={}", ["AB"; 32].join(":"));
        let (clean, selected, existing) = subscription_input(&link, &pin, &saved).unwrap();
        assert_eq!(clean, url);
        assert_eq!(selected, pin);
        assert_eq!(existing.unwrap().id, "a");
        assert_eq!(subscription_input(&link, "", &[]).unwrap().1, pin);
        assert_eq!(
            subscription_input(&link, &other, &[]).err(),
            Some("subscription_certificate_mismatch")
        );
        assert_eq!(
            subscription_input(&format!("{url}#sha256={other}"), "", &saved).err(),
            Some("subscription_certificate_mismatch")
        );
        for invalid in ["", "ab", &"zz".repeat(32), &format!(":{pin}")] {
            assert_eq!(
                subscription_input(&format!("{url}#sha256={invalid}"), "", &saved).err(),
                Some("invalid_certificate_pin")
            );
        }
        let external = format!("https://example.test/list#sha256={pin}");
        assert!(subscription_input(&external, "", &saved).is_err());
    }

    #[test]
    fn probe_is_only_for_an_unpinned_panel_and_approval_cannot_override_trust() {
        let pin = "12".repeat(32);
        let other = "34".repeat(32);
        let url = saved_sbp("example.test:7443", "a", "").url;
        let source = probe_source(&url, &[]).unwrap();
        assert_eq!(
            source.manifest_url().origin().ascii_serialization(),
            "https://example.test:7443"
        );
        assert_eq!(subscription_input(&url, &pin, &[]).unwrap().1, pin);
        for invalid in [
            format!("{url}#sha256={pin}"),
            format!("{url}#sha256=invalid"),
            format!("{url}?token=private"),
            url.replace("https://", "http://"),
            "https://example.test/other".into(),
        ] {
            assert!(probe_source(&invalid, &[]).is_err());
        }
        let external_url = "https://example.test/other";
        assert_eq!(subscription_input(external_url, &pin, &[]).unwrap().1, pin);
        let mut external = saved_sbp("example.test", "a", &other);
        external.url = external_url.into();
        let saved = [external];
        assert_eq!(
            subscription_input(external_url, "", &saved).unwrap().1,
            other
        );
        assert_eq!(
            subscription_input(external_url, &pin, &saved).err(),
            Some("subscription_certificate_mismatch")
        );
        assert!(
            subscription_input("https://example.test/other2", "", &saved)
                .unwrap()
                .1
                .is_empty()
        );
        for token in ["a", "b"] {
            let saved = [saved_sbp("example.test:7443", token, &other)];
            assert_eq!(
                probe_source(&url, &saved).err(),
                Some("subscription_certificate_mismatch")
            );
            assert_eq!(
                subscription_input(&url, &pin, &saved).err(),
                Some("subscription_certificate_mismatch")
            );
            assert_eq!(
                subscription_input(&format!("{url}#sha256={pin}"), "", &saved).err(),
                Some("subscription_certificate_mismatch")
            );
            assert_eq!(subscription_input(&url, "", &saved).unwrap().1, other);
        }
        assert!(probe_source(&url, &[saved_sbp("example.test", "a", &other)]).is_ok());
    }

    #[test]
    fn only_unambiguous_sbp_pins_are_shared_within_one_https_origin() {
        let pin = "ab".repeat(32);
        let other = "cd".repeat(32);
        let mut saved = vec![
            saved_sbp("EXAMPLE.test:443", "a", &pin),
            saved_sbp("example.test", "b", &["AB"; 32].join(":")),
        ];
        let url = saved_sbp("example.test", "c", "").url;
        assert_eq!(subscription_input(&url, "", &saved).unwrap().1, pin);
        for unrelated in [
            saved_sbp("example.test:8443", "c", "").url,
            saved_sbp("other.test", "c", "").url,
            "https://example.test/list".into(),
        ] {
            assert!(
                subscription_input(&unrelated, "", &saved)
                    .unwrap()
                    .1
                    .is_empty()
            );
        }
        saved.push(saved_sbp("example.test", "d", &other));
        assert!(subscription_input(&url, "", &saved).unwrap().1.is_empty());
        assert_eq!(
            subscription_input(&saved[0].url, "", &saved).unwrap().1,
            pin
        );
        assert_eq!(subscription_input(&url, &other, &saved).unwrap().1, other);
    }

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
