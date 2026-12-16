//! Download only. Never elevate or restart a running driver during updates.
use super::{START, ZapretStatus, base_dir, installed, read_bounded, refresh, save, zapret_status};
use crate::AppState;
use sbp_core::storage::Settings;
use sbp_runtime::{diagnostics::record, zapret};
use serde::{Deserialize, Serialize};
use std::{
    sync::atomic::{AtomicU64, Ordering},
    time::Duration,
};
use tauri::Manager;
use tokio::{sync::Mutex, time::sleep};

pub(super) static UPDATE_ERROR: Mutex<Option<&'static str>> = Mutex::const_new(None);
static OPTIONS: Mutex<()> = Mutex::const_new(());
static GENERATION: AtomicU64 = AtomicU64::new(0);
// Keep the services selected at launch even if the child dies and its pipe
// is discarded. Store them with the generation to invalidate stale probes.
const DISCORD: u64 = 1;
const YOUTUBE: u64 = 2;
const SERVICES: u64 = DISCORD | YOUTUBE;

#[derive(Serialize, Deserialize)]
#[serde(default)]
pub(super) struct Preferences {
    pub auto_update: bool,
    pub auto_vpn: bool,
}
impl Default for Preferences {
    fn default() -> Self {
        Self {
            auto_update: true,
            auto_vpn: false,
        }
    }
}
pub(super) fn preferences() -> Preferences {
    base_dir()
        .ok()
        .and_then(|d| read_bounded(&d.join("Zapret/options.json"), 1024))
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}
async fn change(f: impl FnOnce(&mut Preferences)) -> Result<ZapretStatus, &'static str> {
    let _guard = OPTIONS.lock().await;
    let mut pref = preferences();
    f(&mut pref);
    let error = "zapret_start_failed";
    save(
        &base_dir()?.join("Zapret/options.json"),
        &serde_json::to_vec(&pref).map_err(|_| error)?,
    )
    .map_err(|_| error)?;
    Ok(zapret_status().await)
}
#[tauri::command]
pub async fn set_zapret_auto_update(enabled: bool) -> Result<ZapretStatus, &'static str> {
    if !enabled {
        *UPDATE_ERROR.lock().await = None
    }
    change(|p| p.auto_update = enabled).await
}
#[tauri::command]
pub async fn set_zapret_auto_vpn(enabled: bool) -> Result<ZapretStatus, &'static str> {
    let _start = START.lock().await;
    let result = change(|p| p.auto_vpn = enabled).await?;
    if enabled && result.owned && result.running {
        arm(result.active_discord, result.active_youtube);
    } else {
        pause_automatic();
    }
    Ok(result)
}
fn next_generation(previous: u64, discord: bool, youtube: bool) -> u64 {
    let serial = (previous & !SERVICES).wrapping_add(SERVICES + 1);
    serial | (u64::from(discord) * DISCORD) | (u64::from(youtube) * YOUTUBE)
}
pub(super) fn arm(discord: bool, youtube: bool) {
    let mut previous = GENERATION.load(Ordering::Acquire);
    loop {
        let next = next_generation(previous, discord, youtube);
        match GENERATION.compare_exchange_weak(previous, next, Ordering::AcqRel, Ordering::Acquire)
        {
            Ok(_) => return,
            Err(current) => previous = current,
        }
    }
}
pub(crate) fn pause_automatic() {
    GENERATION.fetch_and(!SERVICES, Ordering::AcqRel);
}

async fn update_loop() {
    sleep(Duration::from_secs(22)).await;
    loop {
        if preferences().auto_update && base_dir().ok().and_then(|d| installed(&d)).is_some() {
            // The archive is versioned. An active WinDivert session keeps the
            // verified copy it was launched with until a user-initiated restart.
            let result = refresh(true).await;
            *UPDATE_ERROR.lock().await = result.err();
        }
        sleep(Duration::from_secs(12 * 3600)).await;
    }
}

fn monitored_services(epoch: u64, status: &ZapretStatus) -> Option<(bool, bool)> {
    // A user stop disarms monitoring. A crash alone never starts a VPN:
    // both direct probes still need to fail while the Internet is reachable.
    if epoch & SERVICES == 0 || (status.running && !status.owned) {
        return None;
    }
    Some((epoch & DISCORD != 0, epoch & YOUTUBE != 0))
}

fn system_route(settings: &Settings) -> Result<(), &'static str> {
    let advanced = &settings.advanced;
    if advanced.routing_mode == "direct"
        || (advanced.routing_mode == "rules" && advanced.default_route == "direct")
    {
        return Err("zapret_auto_direct");
    }
    if settings.connection_mode != "vpn" && !settings.system_proxy {
        return Err("zapret_auto_local_optional");
    }
    Ok(())
}

async fn may_start(epoch: u64, state: &AppState) -> Option<(bool, bool)> {
    if epoch & SERVICES == 0
        || GENERATION.load(Ordering::Acquire) != epoch
        || !preferences().auto_vpn
        || state.runtime.status().await.session_active
        || zapret::external_proxy_active()
    {
        return None;
    }
    let status = zapret_status().await;
    monitored_services(epoch, &status)
}
async fn fallback_loop(app: tauri::AppHandle) {
    let state = app.state::<AppState>();
    let mut failed = None;
    loop {
        sleep(Duration::from_secs(if failed.is_some() { 6 } else { 18 })).await;
        let epoch = GENERATION.load(Ordering::Acquire);
        let Some((discord, youtube)) = may_start(epoch, &state).await else {
            failed = None;
            continue;
        };
        if !zapret::direct_failed(discord, youtube).await {
            failed = None;
            continue;
        }
        if failed.replace(epoch) != Some(epoch) {
            continue;
        }
        failed = None;
        let Ok(_lock) = state.connection.try_lock() else {
            continue;
        };
        let Ok(_start) = START.try_lock() else {
            continue;
        };
        if may_start(epoch, &state).await.is_none() {
            continue;
        }
        let selected = state.store.lock().ok().and_then(|s| {
            let lib = &s.as_ref()?.library;
            let id = lib.selected.as_ref()?;
            let profile = lib.profiles.iter().find(|p| p.id == *id)?;
            if !lib.profile_available(profile, sbp_core::subscription::now()) {
                return None;
            }
            Some((id.clone(), system_route(&lib.settings)))
        });
        // At most one background connection per explicit Start. Don't fight
        // a manual disconnect, repeated UAC rejection or an expired profile.
        if GENERATION
            .compare_exchange(
                epoch,
                epoch & !SERVICES,
                Ordering::AcqRel,
                Ordering::Acquire,
            )
            .is_err()
        {
            continue;
        }
        let Some((id, system)) = selected else {
            record("runtime", "zapret_auto_failed");
            continue;
        };
        if let Err(code) = system {
            record("runtime", code);
            continue;
        }
        record("runtime", "zapret_auto_vpn");
        if crate::connect_locked(id, None, &state, app.clone(), false)
            .await
            .is_err()
        {
            record("runtime", "zapret_auto_failed");
        }
    }
}
pub(crate) async fn maintain(app: tauri::AppHandle) {
    tokio::join!(update_loop(), fallback_loop(app));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crash_keeps_launch_services_but_stop_or_external_instance_blocks_probes() {
        let stopped = ZapretStatus::default();
        let external = ZapretStatus {
            running: true,
            ..Default::default()
        };
        assert_eq!(monitored_services(0, &stopped), None);
        for pair in [(true, false), (false, true), (true, true)] {
            let epoch = next_generation(0, pair.0, pair.1);
            assert_eq!(monitored_services(epoch, &stopped), Some(pair));
            assert_eq!(monitored_services(epoch, &external), None);
            let paused = epoch & !SERVICES;
            assert_eq!(monitored_services(paused, &stopped), None);
            assert_ne!(next_generation(paused, pair.0, pair.1), epoch);
            assert_eq!(
                monitored_services(next_generation(epoch, false, true), &stopped),
                Some((false, true))
            );
        }
    }

    #[test]
    fn fallback_respects_direct_routes_in_both_system_modes() {
        for mode in ["vpn", "proxy"] {
            let mut s = Settings {
                connection_mode: mode.into(),
                system_proxy: mode == "proxy",
                ..Default::default()
            };
            s.advanced.routing_mode = "direct".into();
            s.advanced.default_route = "proxy".into();
            assert_eq!(system_route(&s), Err("zapret_auto_direct"));
            s.advanced.routing_mode = "rules".into();
            assert_eq!(system_route(&s), Ok(()));
            s.advanced.default_route = "direct".into();
            assert_eq!(system_route(&s), Err("zapret_auto_direct"));
            s.advanced.routing_mode = "global".into();
            assert_eq!(system_route(&s), Ok(()));
        }
        let mut local = Settings::default();
        local.advanced.routing_mode = "global".into();
        assert_eq!(system_route(&local), Err("zapret_auto_local_optional"));
    }
}
