use super::AppState;
use sbp_core::{
    profiles::Profile,
    storage::{Library, LibraryView},
    subscription::{self, PanelMirror, SavedSubscription, SubscriptionSource},
};
use sbp_runtime::{diagnostics::record, subscriptions::bundle};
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

type SubscriptionData = (SavedSubscription, Vec<Profile>);

async fn download(
    state: &AppState,
    id: &str,
    url: &str,
    pin: &str,
    mirrors: &[PanelMirror],
    old: Option<&SavedSubscription>,
    preferences: &subscription::SubscriptionPreferences,
) -> Result<SubscriptionData, &'static str> {
    let proxy_port = if preferences.use_proxy {
        let status = state.runtime.status().await;
        if status.state != "connected" {
            return Err("subscription_proxy_not_connected");
        }
        status.port
    } else {
        None
    };
    tokio::time::timeout(
        std::time::Duration::from_secs(90),
        sbp_runtime::subscriptions::refresh_replicated_as(
            id,
            url,
            pin,
            old.map(|s| &s.manifest),
            proxy_port,
            mirrors,
            preferences.happ,
        ),
    )
    .await
    .unwrap_or(Err("subscription_network_failed"))
}

fn retain_preferences(
    library: &Library,
    old: &SavedSubscription,
    saved: &mut SavedSubscription,
    profiles: &mut [Profile],
) {
    let negotiated_happ = saved.preferences.happ;
    saved.preferences = old.preferences.clone();
    saved.preferences.happ = negotiated_happ;
    // A legacy link should not remove previously configured mirrors. Never
    // transfer those mirrors to a different URL or a rotated credential.
    if saved.mirrors.is_empty()
        && old.url == saved.url
        && old.certificate_sha256 == saved.certificate_sha256
    {
        saved.mirrors.clone_from(&old.mirrors);
    }
    if saved.refreshed_at != 0 && saved.preferences.refresh_seconds > 0 {
        saved.retry_at = subscription::now() + saved.preferences.refresh_seconds as i64;
    }
    for profile in profiles {
        if !saved.preferences.name.is_empty() {
            profile.group = saved.preferences.name.clone();
        }
        // Only reuse a provider session for an unchanged transport.
        if let Some(cache) = library
            .profiles
            .iter()
            .find(|p| p.id == profile.id && p.original == profile.original)
            .and_then(|p| p.config.get("cache"))
        {
            profile.config["cache"] = cache.clone();
        }
    }
}

// Use only fixed codes in the diagnostic queue, never subscription links or profile IDs.
fn subscription_stop_reason(saved: &SavedSubscription, now: i64) -> &'static str {
    if !saved.manifest.active {
        "session_subscription_inactive"
    } else if !saved.manifest.available_at(now) {
        "session_subscription_expired"
    } else {
        "session_profile_withdrawn"
    }
}

fn unavailable_reason(library: &Library, id: &str, now: i64) -> Option<&'static str> {
    let Some(profile) = library.profiles.iter().find(|p| p.id == id) else {
        return Some("session_profile_withdrawn");
    };
    if library.profile_available(profile, now) {
        return None;
    }
    if let Some(source) = &profile.source
        && let Some(saved) = library.subscriptions.iter().find(|s| &s.id == source)
        && !saved.manifest.available_at(now)
    {
        return Some(subscription_stop_reason(saved, now));
    }
    Some("session_profile_unavailable")
}

// Only a refresh of the current credential may revoke a saved subscription.
// Proposed replacements and offline snapshots take the separate import path.
async fn update(
    app: &tauri::AppHandle,
    state: &AppState,
    old: &SavedSubscription,
    route: RefreshRoute,
) -> Result<(), String> {
    let id = old.id.as_str();
    let fetch = |proxy| async move {
        let options = subscription::SubscriptionPreferences {
            use_proxy: proxy,
            ..old.preferences.clone()
        };
        download(
            state,
            id,
            &old.url,
            &old.certificate_sha256,
            &old.mirrors,
            Some(old),
            &options,
        )
        .await
    };
    let mut result = fetch(route != RefreshRoute::Direct).await;
    if route == RefreshRoute::ConnectedFirst && result.as_ref().is_err_and(|e| transient(e)) {
        // Only commit the final outcome. Never retry a denial, bad pin or invalid
        // payload and never bypass an explicitly requested proxy.
        result = fetch(false).await;
    }
    if matches!(result, Err("subscription_proxy_not_connected")) {
        return Err("subscription_proxy_not_connected".into());
    }
    let _connection = state.connection.lock().await;
    let mut changed = Vec::new();
    let mut withdrawn = Vec::new();
    let mut stop_reason = "session_refresh_denied";
    let outcome = (|| -> Result<(), String> {
        let mut guard = state.store.lock().map_err(|_| "state_unavailable")?;
        let store = guard.as_mut().ok_or("settings_loading")?;
        match result {
            Ok((mut saved, mut profiles)) => {
                retain_preferences(&store.library, old, &mut saved, &mut profiles);
                preserve_unreachable_nodes(&store.library, old, &mut saved, &mut profiles);
                stop_reason = subscription_stop_reason(&saved, subscription::now());
                let updates = changed_profiles(&store.library, id, &profiles);
                let retained: std::collections::HashSet<_> =
                    profiles.iter().map(|p| &p.id).collect();
                withdrawn = updates
                    .iter()
                    .filter(|id| !retained.contains(*id))
                    .cloned()
                    .collect();
                store.transaction(|lib| lib.replace_subscription(saved, profiles))?;
                changed = updates;
            }
            Err(error) => {
                store.transaction(|lib| {
                    if let Some(saved) = lib.subscriptions.iter_mut().find(|s| s.id == id) {
                        saved.error = Some(error.into());
                        saved.retry_at = subscription::now() + 30;
                        if error == "subscription_access_denied" {
                            saved.refreshed_at = subscription::now();
                            saved.manifest.active = false;
                            changed = changed_profiles(lib, id, &[]);
                            lib.remove(&changed);
                        }
                    }
                    Ok(())
                })?;
                return Err(error.into());
            }
        }
        Ok(())
    })();
    if session_uses(state, &changed).await {
        // A successful refresh can withdraw the running profile. Reconnecting
        // that profile would turn a valid panel response into profile_not_found.
        if outcome.is_ok() && !session_uses(state, &withdrawn).await {
            super::replan_session(state, app.clone(), &[])
                .await
                .inspect_err(|_| {
                    record("runtime", "session_refresh_replan_failed");
                })?;
        } else {
            record("runtime", stop_reason);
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

fn panel_authority(source: &SubscriptionSource) -> String {
    // SBP links are HTTPS with a validated host. Mirror authorities always
    // include the port, even when the primary URL omits the default one.
    let url = source.manifest_url();
    format!(
        "{}:{}",
        url.host_str().unwrap_or_default(),
        url.port().unwrap_or(443)
    )
}

type SubscriptionInput<'a, 's> = (
    &'a str,
    String,
    Option<&'s SavedSubscription>,
    Vec<PanelMirror>,
);

pub(super) fn subscription_input<'a, 's>(
    input: &'a str,
    confirmed: &str,
    subscriptions: &'s [SavedSubscription],
) -> Result<SubscriptionInput<'a, 's>, &'static str> {
    let (input, mirrors) = subscription::split_mirrors(input)?;
    let (url, fragment) = match input.split_once('#') {
        Some((url, fragment)) => (url, Some(fragment)),
        None => (input, None),
    };
    let source = match SubscriptionSource::parse(url) {
        Ok(source) => source,
        Err(error)
            if fragment.is_some_and(|f| f.starts_with("sha256=") || f.starts_with("mirror="))
                || !mirrors.is_empty()
                || (fragment.is_some() && url.contains("/manifest.json")) =>
        {
            return Err(error);
        }
        Err(_) => {
            // External subscriptions use ordinary HTTPS or a provider-supplied
            // pin for this exact URL. Never share panel pins or probe them.
            let existing = subscriptions
                .iter()
                .find(|s| subscription::external_source(&s.url) == url);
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
            // Keep an external label across refreshes. Only the URL before
            // the fragment is sent over HTTPS or used to look up a pin.
            return Ok((input, pin, existing, mirrors));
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
    let primary = panel_authority(&source);
    let mut existing = None;
    let mut through_mirror: Option<&SavedSubscription> = None;
    let mut shared = None;
    let mut ambiguous = false;
    let mut replicated = !mirrors.is_empty();
    for saved in subscriptions {
        let Ok(other) = SubscriptionSource::parse(&saved.url) else {
            continue;
        };
        let same_device = other.bearer_token() == source.bearer_token()
            && other.manifest_url().path() == source.manifest_url().path();
        let other_primary = panel_authority(&other);
        if same_device && other_primary == primary {
            existing = Some(saved);
        }
        // Pins belong to a panel, independently of the device or whether the
        // panel was a primary or a mirror in the previous link.
        let panels = std::iter::once((other_primary.as_str(), saved.certificate_sha256.as_str()))
            .chain(
                saved
                    .mirrors
                    .iter()
                    .map(|m| (m.authority.as_str(), m.pin.as_str())),
            );
        for (host, pin) in panels {
            if pin.is_empty() {
                continue;
            }
            if host.eq_ignore_ascii_case(&primary) {
                replicated |= !saved.mirrors.is_empty();
                match normalize_pin(pin.trim()) {
                    Ok(pin) if shared.is_none() => shared = Some(pin),
                    Ok(pin) if shared.as_ref() == Some(&pin) => {}
                    _ => ambiguous = true,
                }
            } else if let Some(m) = mirrors
                .iter()
                .find(|m| host.eq_ignore_ascii_case(&m.authority))
            {
                if normalize_pin(pin.trim())? != m.pin {
                    return Err("subscription_certificate_mismatch");
                }
            } else {
                continue;
            }
            if same_device {
                if through_mirror.is_some_and(|s| s.id != saved.id) {
                    return Err("subscription_already_exists");
                }
                through_mirror = Some(saved);
            }
        }
    }
    if replicated && ambiguous {
        return Err("subscription_certificate_mismatch");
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
    Ok((url, pin, existing.or(through_mirror), mirrors))
}

fn probe_source(
    input: &str,
    subscriptions: &[SavedSubscription],
) -> Result<SubscriptionSource, &'static str> {
    let source = SubscriptionSource::parse(input.trim())?;
    let primary = panel_authority(&source);
    if subscriptions.iter().any(|saved| {
        SubscriptionSource::parse(&saved.url).is_ok_and(|other| {
            (!saved.certificate_sha256.is_empty() && panel_authority(&other) == primary)
                || saved
                    .mirrors
                    .iter()
                    .any(|m| m.authority.eq_ignore_ascii_case(&primary))
        })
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

// A token may rotate, but an edit must still be scoped to the same provider.
// subscription_input has already checked the pins of all common authorities.
fn same_provider(old: &SavedSubscription, url: &str, mirrors: &[PanelMirror]) -> bool {
    match (
        SubscriptionSource::parse(&old.url),
        SubscriptionSource::parse(url),
    ) {
        (Ok(previous), Ok(next)) => {
            let previous_host = panel_authority(&previous);
            let next_host = panel_authority(&next);
            let known = |host: &str| {
                previous_host.eq_ignore_ascii_case(host)
                    || old
                        .mirrors
                        .iter()
                        .any(|m| m.authority.eq_ignore_ascii_case(host))
            };
            previous.manifest_url().path() == next.manifest_url().path()
                && (known(&next_host) || mirrors.iter().any(|m| known(&m.authority)))
        }
        (Err(_), Err(_)) => {
            let (Ok(previous), Ok(next)) = (url::Url::parse(&old.url), url::Url::parse(url)) else {
                return false;
            };
            previous.scheme() == "https" && previous.origin() == next.origin()
        }
        _ => false,
    }
}

fn import_target<'a, 's>(
    input: &'a str,
    pin: &str,
    replace_id: Option<&str>,
    subscriptions: &'s [SavedSubscription],
    offline: bool,
) -> Result<SubscriptionInput<'a, 's>, &'static str> {
    let (url, pin, existing, mirrors) = subscription_input(input, pin, subscriptions)?;
    let target = if let Some(id) = replace_id {
        let old = subscriptions
            .iter()
            .find(|s| s.id == id)
            .ok_or("subscription_not_found")?;
        if existing.is_some_and(|s| s.id != id) {
            return Err("subscription_already_exists");
        }
        if !same_provider(old, url, &mirrors) {
            return Err("subscription_device_mismatch");
        }
        Some(old)
    } else {
        existing
    };
    if offline
        && target.is_some_and(|s| {
            !s.manifest.active || s.error.as_deref() == Some("subscription_access_denied")
        })
    {
        return Err("subscription_file_revoked");
    }
    Ok((url, pin, target, mirrors))
}

fn validate_candidate(
    library: &Library,
    old: Option<&SavedSubscription>,
    saved: &SavedSubscription,
    profiles: &[Profile],
    offline: bool,
) -> Result<(), &'static str> {
    if !saved.manifest.active || (!offline && !saved.manifest.available_at(subscription::now())) {
        return Err("subscription_expired");
    }
    if profiles.is_empty() {
        return Err("invalid_subscription_profile");
    }
    // SBP identifies a connection by both node binding and device. An
    // independently issued token can refer to an already imported device.
    let devices: std::collections::HashSet<_> = saved
        .manifest
        .devices
        .iter()
        .map(|d| (d.binding_id, d.device_id))
        .collect();
    let overlaps = |s: &SavedSubscription| {
        s.manifest
            .devices
            .iter()
            .any(|d| devices.contains(&(d.binding_id, d.device_id)))
    };
    if library
        .subscriptions
        .iter()
        .any(|s| s.id != saved.id && overlaps(s) && same_provider(s, &saved.url, &saved.mirrors))
    {
        return Err("subscription_already_exists");
    }
    if let Some(old) = old {
        let same_device = match (
            SubscriptionSource::parse(&old.url),
            SubscriptionSource::parse(&saved.url),
        ) {
            (Ok(previous), Ok(next)) => {
                previous.bearer_token() == next.bearer_token() || overlaps(old)
            }
            // External subscriptions have no device ID. Their stable profile IDs
            // include a digest of the original profile within this subscription.
            (Err(_), Err(_)) => {
                subscription::external_source(&old.url) == subscription::external_source(&saved.url)
                    || profiles.iter().any(|p| {
                        library
                            .profiles
                            .iter()
                            .any(|q| q.source.as_ref() == Some(&old.id) && q.id == p.id)
                    })
            }
            _ => false,
        };
        if !same_device {
            return Err("subscription_device_mismatch");
        }
    }
    Ok(())
}

// Keep the subscription operation lock while validating a candidate, but
// never hold the store or connection locks over network I/O. Failed imports
// must not change the current URL, its next retry, profiles or active session.
async fn import_subscription(
    state: &AppState,
    input: &str,
    pin: &str,
    replace_id: Option<&str>,
    file: Option<&str>,
    happ: Option<bool>,
) -> Result<LibraryView, String> {
    let _operation = state.subscriptions.lock().await;
    let (url, pin, old, mirrors) = {
        let guard = state.store.lock().map_err(|_| "state_unavailable")?;
        let saved = &guard
            .as_ref()
            .ok_or("settings_loading")?
            .library
            .subscriptions;
        let (url, pin, existing, mirrors) =
            import_target(input, pin, replace_id, saved, file.is_some())?;
        (url, pin, existing.cloned(), mirrors)
    };
    let mut preferences = old
        .as_ref()
        .map(|s| s.preferences.clone())
        .unwrap_or_default();
    // An explicit app link requests its own format. On a new external
    // URL start from the standard client, even when replacing an old feed.
    if let Some(mode) = happ {
        preferences.happ = mode && SubscriptionSource::parse(url).is_err();
    } else if old.as_ref().is_some_and(|saved| {
        subscription::external_source(&saved.url) != subscription::external_source(url)
    }) {
        preferences.happ = false;
    }
    let old = old.as_ref();
    let id = old
        .map(|s| s.id.clone())
        .unwrap_or_else(subscription::new_id);
    let candidate = match file {
        Some(text) => bundle::import(text, &id, url, &pin, &mirrors, old.map(|s| &s.manifest)),
        None => download(state, &id, url, &pin, &mirrors, old, &preferences).await,
    };
    commit_import(state, old, candidate, file.is_some()).await
}

async fn commit_import(
    state: &AppState,
    old: Option<&SavedSubscription>,
    candidate: Result<SubscriptionData, &'static str>,
    offline: bool,
) -> Result<LibraryView, String> {
    let (mut saved, mut profiles) = match candidate {
        Err("subscription_access_denied") if old.is_some() => {
            return Err("subscription_replacement_denied".into());
        }
        other => other?,
    };
    let _connection = state.connection.lock().await;
    let changed = {
        let guard = state.store.lock().map_err(|_| "state_unavailable")?;
        let library = &guard.as_ref().ok_or("settings_loading")?.library;
        validate_candidate(library, old, &saved, &profiles, offline)?;
        if let Some(old) = old {
            retain_preferences(library, old, &mut saved, &mut profiles);
        }
        changed_profiles(library, &saved.id, &profiles)
    };
    if session_uses(state, &changed).await {
        return Err("subscription_in_use".into());
    }
    let mut guard = state.store.lock().map_err(|_| "state_unavailable")?;
    let store = guard.as_mut().ok_or("settings_loading")?;
    store.transaction(|lib| lib.replace_subscription(saved, profiles))?;
    Ok(store.library.view())
}

#[tauri::command]
pub async fn add_subscription(
    url: String,
    pin: String,
    replace_id: Option<String>,
    happ: Option<bool>,
    state: State<'_, AppState>,
) -> Result<LibraryView, String> {
    import_subscription(&state, &url, &pin, replace_id.as_deref(), None, happ).await
}

#[tauri::command]
pub async fn import_subscription_file(
    text: String,
    replace_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<LibraryView, String> {
    let link = bundle::link(&text)?;
    import_subscription(&state, &link, "", replace_id.as_deref(), Some(&text), None).await
}

#[tauri::command]
pub async fn export_subscription_file(
    id: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let guard = state.store.lock().map_err(|_| "state_unavailable")?;
    let library = &guard.as_ref().ok_or("settings_loading")?.library;
    let saved = library
        .subscriptions
        .iter()
        .find(|s| s.id == id)
        .ok_or("subscription_not_found")?;
    if !saved.manifest.active || saved.error.as_deref() == Some("subscription_access_denied") {
        return Err("subscription_file_revoked".into());
    }
    Ok(bundle::export(saved, &library.profiles)?)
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
    let route = if use_proxy.unwrap_or(saved.preferences.use_proxy) {
        RefreshRoute::Proxy
    } else {
        RefreshRoute::Direct
    };
    update(&app, &state, &saved, route).await?;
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

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum RefreshRoute {
    Direct,
    Proxy,
    ConnectedFirst,
}

fn transient(code: &str) -> bool {
    matches!(
        code,
        "subscription_network_failed"
            | "subscription_server_unavailable"
            | "subscription_mirrors_unavailable"
    )
}

fn automatic_route(
    saved: &SavedSubscription,
    now: i64,
    connected: bool,
    new_session: bool,
    own_session: bool,
) -> Option<RefreshRoute> {
    let pending = saved.pending_sync();
    // An offline file already contains everything needed to start its first
    // connection. Do not spend the first launch waiting on an unreachable URL.
    if !connected && (pending || saved.preferences.use_proxy) {
        return None;
    }
    let sbp = saved.manifest.schema == "linker.subscription.v1";
    let stale = sbp && saved.error.as_deref().is_some_and(transient);
    let expired = sbp && saved.manifest.expires_unix().is_ok_and(|t| t <= now);
    if saved.retry_at > now && !(new_session && (pending || stale || (own_session && expired))) {
        return None;
    }
    Some(if saved.preferences.use_proxy {
        RefreshRoute::Proxy
    } else if connected && (pending || stale || (own_session && expired)) {
        RefreshRoute::ConnectedFirst
    } else {
        RefreshRoute::Direct
    })
}

pub async fn maintain(app: tauri::AppHandle) {
    let mut previous = None;
    loop {
        tokio::time::sleep(std::time::Duration::from_secs(3)).await;
        let state = app.state::<AppState>();
        let status = state.runtime.status().await;
        let active = status
            .profile_id
            .filter(|_| status.state == "connected" && status.port.is_some());
        let new_session = active.is_some() && active != previous;
        previous = active.clone();
        let due = {
            let Ok(guard) = state.store.lock() else {
                continue;
            };
            let Some(store) = guard.as_ref() else {
                continue;
            };
            let now = subscription::now();
            let source = active
                .as_ref()
                .and_then(|id| store.library.profiles.iter().find(|p| &p.id == id))
                .and_then(|p| p.source.as_ref());
            let mut ids = Vec::new();
            for s in &store.library.subscriptions {
                let own = source == Some(&s.id);
                if automatic_route(s, now, active.is_some(), new_session, own).is_some() {
                    ids.push((!own, s.id.clone()));
                }
            }
            ids.sort_by_key(|(other, _)| *other);
            ids
        };
        for (other, id) in due {
            let _operation = state.subscriptions.lock().await;
            // Re-read after locking. A replacement or removal can have happened
            // while a previous subscription was refreshing.
            let status = state.runtime.status().await;
            let connected = status.state == "connected" && status.port.is_some();
            let same_session = connected && status.profile_id == active;
            let current = {
                let Ok(guard) = state.store.lock() else {
                    continue;
                };
                guard.as_ref().and_then(|store| {
                    store
                        .library
                        .subscriptions
                        .iter()
                        .find(|s| s.id == id)
                        .and_then(|s| {
                            automatic_route(
                                s,
                                subscription::now(),
                                connected,
                                same_session && new_session,
                                same_session && !other,
                            )
                            .map(|route| (s.clone(), route))
                        })
                })
            };
            let Some((saved, route)) = current else {
                continue;
            };
            let _ = update(&app, &state, &saved, route).await;
        }
    }
}

/// Stop a session when a profile is withdrawn, independent of the WebView.
pub async fn supervise(app: tauri::AppHandle) {
    loop {
        tokio::time::sleep(std::time::Duration::from_secs(1)).await;
        let state = app.state::<AppState>();
        let Ok(_connection) = state.connection.try_lock() else {
            continue;
        };
        let status = state.runtime.status().await;
        let reason = {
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
            if status.session_active {
                active_ids.find_map(|id| {
                    #[cfg(target_os = "android")]
                    if id == crate::mobile::LOCAL_ID {
                        return None;
                    }
                    match guard.as_ref() {
                        Some(store) => unavailable_reason(&store.library, id, now),
                        None => Some("session_profile_unavailable"),
                    }
                })
            } else {
                None
            }
        };
        if let Some(code) = reason {
            record("runtime", code);
            state.runtime.disconnect().await;
        }
        #[cfg(target_os = "android")]
        if state.background.load(std::sync::atomic::Ordering::Relaxed) {
            let app = app.clone();
            let stop = reason.is_some() || !status.session_active;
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
        // Negotiated format belongs to the last successful download.
        saved.preferences = subscription::SubscriptionPreferences {
            happ: saved.preferences.happ,
            ..preferences
        };
        let name = saved.display_name();
        for p in &mut lib.profiles {
            if p.source.as_deref() == Some(&id) {
                p.group.clone_from(&name);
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
    fn external_label_keeps_the_subscription_and_does_not_change_its_pin() {
        let pin = "a".repeat(64);
        let mut old = saved_sbp("panel.test", "a", &pin);
        old.url = "https://example.test/feed#Old".into();
        old.manifest.schema = "sbp.external.v1".into();
        old.preferences.name = "Alias".into();
        let previous = std::slice::from_ref(&old);
        let input = "https://example.test/feed#New";
        let (url, known, found, _) = subscription_input(input, "", previous).unwrap();
        assert_eq!(known, pin);
        assert_eq!(found.unwrap().id, old.id);
        assert_eq!(url, input);
        assert_eq!(
            subscription_input(input, &"b".repeat(64), previous).err(),
            Some("subscription_certificate_mismatch")
        );
        assert!(subscription_input("https://example.test/feed#sha256=bad", "", previous).is_err());
        let mut saved = old.clone();
        saved.url = url.to_owned();
        saved.preferences = Default::default();
        saved.preferences.happ = true;
        retain_preferences(&Library::fresh(), &old, &mut saved, &mut []);
        assert!(saved.preferences.happ);
        assert_eq!(saved.display_name(), "Alias");
        saved.preferences.name.clear();
        assert_eq!(saved.display_name(), "New");
    }

    #[test]
    fn supervision_distinguishes_expiry_withdrawal_and_missing_members() {
        let mut library = Library::fresh();
        let mut saved = saved_sbp("panel.test", "a", &"a".repeat(64));
        saved.manifest.expires_at = "2000-01-01T00:00:00Z".into();
        let now = 1_800_000_000;
        let mut profile = sbp_core::profiles::import_link("trojan://test@node.test:443").unwrap();
        profile.source = Some(saved.id.clone());
        let id = profile.id.clone();
        library.profiles.push(profile);
        library.subscriptions.push(saved);
        // A stale SBP date alone must never stop a live session.
        assert_eq!(unavailable_reason(&library, &id, now), None);
        assert_eq!(
            unavailable_reason(&library, "missing", now),
            Some("session_profile_withdrawn")
        );
        library.subscriptions[0].manifest.schema = "sbp.external.v1".into();
        assert_eq!(
            unavailable_reason(&library, &id, now),
            Some("session_subscription_expired")
        );
        library.subscriptions[0].manifest.active = false;
        assert_eq!(
            unavailable_reason(&library, &id, now),
            Some("session_subscription_inactive")
        );
        library.subscriptions.clear();
        assert_eq!(
            unavailable_reason(&library, &id, now),
            Some("session_profile_unavailable")
        );
    }

    #[test]
    fn file_waits_for_connection_then_refreshes_without_changing_user_preferences() {
        let mut s = saved_sbp("example.test", "a", &"f".repeat(64));
        s.refreshed_at = 0;
        s.retry_at = 30;
        assert_eq!(automatic_route(&s, 31, false, false, false), None);
        assert_eq!(
            automatic_route(&s, 2, true, true, true),
            Some(RefreshRoute::ConnectedFirst)
        );
        assert_eq!(automatic_route(&s, 2, true, false, true), None);
        assert_eq!(
            automatic_route(&s, 31, true, false, true),
            Some(RefreshRoute::ConnectedFirst)
        );
        s.refreshed_at = 5;
        assert_eq!(automatic_route(&s, 6, true, true, true), None);
        assert_eq!(
            automatic_route(&s, 31, true, false, true),
            Some(RefreshRoute::Direct)
        );
        s.error = Some("subscription_network_failed".into());
        assert_eq!(
            automatic_route(&s, 6, true, true, true),
            Some(RefreshRoute::ConnectedFirst)
        );
        s.preferences.use_proxy = true;
        assert_eq!(
            automatic_route(&s, 6, true, true, true),
            Some(RefreshRoute::Proxy)
        );
        assert_eq!(automatic_route(&s, 31, false, false, false), None);
        assert!(!transient("subscription_access_denied"));
        assert!(!transient("subscription_certificate_mismatch"));
    }

    fn device_link(host: &str, token: &str) -> String {
        format!(
            "https://{host}:9443/linker/s/{}/manifest.json",
            token.repeat(43)
        )
    }

    fn device_data(token: &str, device_id: i64) -> SubscriptionData {
        let mut saved = saved_sbp("primary.test:9443", token, &"aa".repeat(32));
        saved.manifest.devices.push(subscription::Device {
            binding_id: 7,
            device_id,
            name: "Phone".into(),
            server: "Test".into(),
            method: "xray".into(),
            generation: 1,
            profile_path: format!("/client/v1/profile/7/{device_id}"),
        });
        let mut profile = sbp_core::profiles::import_link(
            "vless://00000000-0000-4000-8000-000000000001@example.test:443?type=tcp&security=tls",
        )
        .unwrap();
        profile.source = Some(saved.id.clone());
        profile.id = format!("{}:7:{device_id}", saved.id);
        (saved, vec![profile])
    }

    #[test]
    fn offline_rotation_preserves_identity_preferences_and_first_check() {
        let (mut original, original_profiles) = device_data("a", 9);
        original.preferences.name = "Personal".into();
        original.preferences.refresh_seconds = 7200;
        original.preferences.ignore_routing = true;
        original.mirrors.push(PanelMirror {
            authority: "old.test:9443".into(),
            pin: "cc".repeat(32),
        });
        let mut library = Library::default();
        library
            .replace_subscription(original, original_profiles)
            .unwrap();
        let (mut rotated, profiles) = device_data("b", 9);
        rotated.manifest.expires_at = "2001-01-01T00:00:00Z".into();
        let text = bundle::export(&rotated, &profiles).unwrap();
        let link = bundle::link(&text).unwrap();
        let (url, pin, old, mirrors) =
            import_target(&link, "", Some("a"), &library.subscriptions, true).unwrap();
        let old = old.unwrap();
        let (mut saved, mut profiles) =
            bundle::import(&text, &old.id, url, &pin, &mirrors, Some(&old.manifest)).unwrap();
        validate_candidate(&library, Some(old), &saved, &profiles, true).unwrap();
        let retry = saved.retry_at;
        retain_preferences(&library, old, &mut saved, &mut profiles);
        library.replace_subscription(saved, profiles).unwrap();
        assert_eq!(library.subscriptions.len(), 1);
        let saved = &library.subscriptions[0];
        assert_eq!(saved.id, "a");
        assert!(saved.url == rotated.url);
        assert!(saved.mirrors.is_empty());
        assert!(saved.preferences.ignore_routing);
        assert_eq!(saved.preferences.refresh_seconds, 7200);
        assert_eq!(saved.refreshed_at, 0);
        assert_eq!(saved.retry_at, retry);
        assert_eq!(library.selected.as_deref(), Some("a:7:9"));
        assert_eq!(library.profiles[0].group, "Personal");
    }

    #[test]
    fn candidate_rejects_another_device_duplicate_and_missing_target() {
        let (old, profiles) = device_data("a", 9);
        let mut library = Library::default();
        library.replace_subscription(old, profiles).unwrap();
        let (other, profiles) = device_data("b", 10);
        let old = &library.subscriptions[0];
        assert_eq!(
            validate_candidate(&library, Some(old), &other, &profiles, true),
            Err("subscription_device_mismatch")
        );
        assert_eq!(
            import_target(
                &other.url,
                "",
                Some("deleted"),
                &library.subscriptions,
                false
            )
            .err(),
            Some("subscription_not_found")
        );
        let unrelated = other.url.replace("primary.test", "other.test");
        assert_eq!(
            import_target(&unrelated, "", Some("a"), &library.subscriptions, false).err(),
            Some("subscription_device_mismatch")
        );
        let (duplicate, incoming) = device_data("c", 9);
        assert_eq!(
            validate_candidate(&library, None, &duplicate, &incoming, false),
            Err("subscription_already_exists")
        );
        let second_url = other.url.clone();
        library.replace_subscription(other, profiles).unwrap();
        assert_eq!(
            import_target(&second_url, "", Some("a"), &library.subscriptions, true).err(),
            Some("subscription_already_exists")
        );
    }

    #[test]
    fn offline_import_cannot_restore_revoked_credentials_or_roll_back() {
        let (mut old, profiles) = device_data("a", 9);
        let text = bundle::export(&old, &profiles).unwrap();
        let link = bundle::link(&text).unwrap();
        old.manifest.revision = 2;
        assert_eq!(
            bundle::import(
                &text,
                &old.id,
                &old.url,
                &old.certificate_sha256,
                &[],
                Some(&old.manifest)
            )
            .err(),
            Some("subscription_revision_rollback")
        );
        old.manifest.active = false;
        let mut saved = [old];
        assert_eq!(
            import_target(&link, "", None, &saved, true).err(),
            Some("subscription_file_revoked")
        );
        let (rotated, _) = device_data("b", 9);
        assert_eq!(
            import_target(&rotated.url, "", Some("a"), &saved, true).err(),
            Some("subscription_file_revoked")
        );
        // A live request can still check whether the provider restored access.
        assert!(import_target(&rotated.url, "", Some("a"), &saved, false).is_ok());
        saved[0].manifest.active = true;
        saved[0].error = Some("subscription_access_denied".into());
        assert_eq!(
            import_target(&link, "", None, &saved, true).err(),
            Some("subscription_file_revoked")
        );
    }

    #[test]
    fn promoted_mirror_reuses_device_id_but_not_the_old_primary_pin() {
        let a = "aa".repeat(32);
        let b = "bb".repeat(32);
        let primary = device_link("primary.test", "x");
        let backup = device_link("backup.test", "x");
        let link = format!("{primary}#sha256={a}&mirror=backup.test:9443,{b}");
        let mut old = saved_sbp("backup.test", "x", &b);
        old.url = backup.clone();
        old.id = "stable-id".into();
        let saved = [old];
        let (url, pin, existing, mirrors) = subscription_input(&link, "", &saved).unwrap();
        assert_eq!(url, primary);
        assert_eq!(pin, a);
        assert_eq!(existing.unwrap().id, "stable-id");
        assert_eq!(mirrors.len(), 1);
        assert_eq!(mirrors[0].url(url).unwrap(), backup);
        assert_eq!(mirrors[0].pin, b);
        for unrelated in [
            link.replace("/linker/", "/other/"),
            link.replace(&"x".repeat(43), &"y".repeat(43)),
            link.replace("backup.test", "unrelated.test"),
        ] {
            assert!(
                subscription_input(&unrelated, "", &saved)
                    .unwrap()
                    .2
                    .is_none()
            );
        }
        assert_eq!(
            subscription_input(&link.replace(&b, &a), "", &saved).err(),
            Some("subscription_certificate_mismatch")
        );
    }

    #[test]
    fn known_mirror_pins_apply_to_all_devices_in_both_roles() {
        let a = "aa".repeat(32);
        let b = "bb".repeat(32);
        let c = "cc".repeat(32);
        let mut old = saved_sbp("primary.test", "x", &a);
        old.url = device_link("primary.test", "x");
        old.mirrors.push(PanelMirror {
            authority: "backup.test:9443".into(),
            pin: b.clone(),
        });
        let saved = [old];
        let backup = device_link("backup.test", "x");
        let (url, pin, previous, mirrors) = subscription_input(&backup, "", &saved).unwrap();
        assert_eq!(url, backup);
        assert_eq!(pin, b);
        assert_eq!(previous.unwrap().id, saved[0].id);
        assert!(mirrors.is_empty());
        let new_device = device_link("backup.test", "y");
        assert_eq!(
            probe_source(&new_device, &saved).err(),
            Some("subscription_certificate_mismatch")
        );
        let other = device_link("other.test", "y");
        for conflicting in [
            format!("{new_device}#sha256={a}"),
            format!("{new_device}#sha256={a}&mirror=other.test:9443,{c}"),
            format!("{other}#sha256={c}&mirror=backup.test:9443,{a}"),
            format!("{other}#sha256={c}&mirror=primary.test:9443,{b}"),
        ] {
            assert_eq!(
                subscription_input(&conflicting, "", &saved).err(),
                Some("subscription_certificate_mismatch")
            );
        }
        let moved = format!(
            "{}#sha256={c}&mirror=backup.test:9443,{b}",
            device_link("other.test", "x")
        );
        assert_eq!(
            subscription_input(&moved, "", &saved)
                .unwrap()
                .2
                .unwrap()
                .id,
            saved[0].id
        );
    }

    #[test]
    fn mirrors_require_pinned_sbp_https_links() {
        let pin = "aa".repeat(32);
        let url = device_link("primary.test", "x");
        let tail = format!("&mirror=backup.test:9443,{pin}");
        for invalid in [
            format!("{url}#{tail}"),
            format!("{url}#sha256={pin}&mirror=backup.test:9443,"),
            format!("{}#sha256={pin}{tail}", url.replace("https:", "http:")),
            format!("https://primary.test/list#sha256={pin}{tail}"),
        ] {
            assert!(subscription_input(&invalid, &pin, &[]).is_err());
        }
    }

    #[test]
    fn linked_pin_is_removed_before_lookup_and_cannot_replace_trust() {
        let pin = "ab".repeat(32);
        let other = "cd".repeat(32);
        let saved = [saved_sbp("example.test", "a", &pin)];
        let url = &saved[0].url;
        let link = format!("{url}#sha256={}", ["AB"; 32].join(":"));
        let (clean, selected, existing, mirrors) = subscription_input(&link, &pin, &saved).unwrap();
        assert!(mirrors.is_empty());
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
