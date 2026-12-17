//! Independent profile checks share one cancellable test slot. No detached
//! tasks may keep their listeners after a connect or an explicit stop.
use super::{AppState, Profile, Settings, fingerprint, update_cleanup};
use futures_util::{StreamExt, stream::FuturesUnordered};
use sbp_core::profiles::Engine;
use sbp_runtime::TestResult;
use serde::Serialize;
use std::{collections::HashSet, sync::Arc};
use tauri::{State, ipc::Channel};

// Each mobile profile can start a native engine process.
const LIMIT: usize = if cfg!(target_os = "android") { 2 } else { 4 };
const MAX_PROFILES: usize = 4096;

#[derive(Clone, Serialize)]
pub struct Reading {
    id: String,
    result: TestResult,
}

fn exclusive(p: &Profile) -> bool {
    matches!(p.protocol.as_str(), "custom" | "policy" | "chain")
}

fn compatible(running: &Profile, next: &Profile) -> bool {
    if exclusive(running) || exclusive(next) {
        return false;
    }
    if running.engine == Engine::Bypass && next.engine == Engine::Bypass {
        // A room may be listed several times under different names.
        return false;
    }
    !sbp_runtime::has_awg_device(std::slice::from_ref(running), next)
}

fn prepare(state: &AppState, id: &str) -> Result<Profile, &'static str> {
    let store = state.store.lock().map_err(|_| "state_unavailable")?;
    let lib = &store.as_ref().ok_or("settings_loading")?.library;
    let profile = lib
        .profiles
        .iter()
        .find(|p| p.id == id)
        .ok_or("profile_not_found")?;
    if !lib.profile_available(profile, sbp_core::subscription::now()) {
        return Err("subscription_expired");
    }
    sbp_core::editor::resolve(lib, profile)
}

fn skipped(error: &str) -> TestResult {
    TestResult {
        kind: "delay".to_owned(),
        ok: false,
        latency_ms: None,
        mbps: None,
        bytes: 0,
        error: Some(error.to_owned()),
        tested_at: sbp_core::subscription::now(),
    }
}

async fn check(
    app: &tauri::AppHandle,
    state: &AppState,
    settings: &Settings,
    profile: Arc<Profile>,
    background: bool,
) -> Result<Reading, String> {
    let hash = (!background)
        .then(|| fingerprint(&profile, settings))
        .transpose()?;
    let result = super::measure(app, state, &profile, settings, "delay").await;
    let id = profile.id.clone();
    update_cleanup(
        &mut *state.profile_results.lock().await,
        id.clone(),
        &result,
        hash,
    );
    Ok(Reading { id, result })
}

#[tauri::command]
pub async fn test_https_batch(
    app: tauri::AppHandle,
    profiles: Vec<String>,
    events: Channel<Reading>,
    background: Option<bool>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    if profiles.is_empty()
        || profiles.len() > MAX_PROFILES
        || profiles.iter().any(|id| id.len() > 512)
    {
        return Err("invalid_profile_selection".into());
    }
    let guard = state
        .connection
        .try_lock()
        .map_err(|_| "profile_test_busy")?;
    let _slot = state
        .profile_testing
        .try_lock()
        .map_err(|_| "profile_test_busy")?;
    let cancelled = state.cancel_test.notified();
    tokio::pin!(cancelled);
    cancelled.as_mut().enable();
    drop(guard);
    let settings = {
        let store = state.store.lock().map_err(|_| "state_unavailable")?;
        store
            .as_ref()
            .ok_or("settings_loading")?
            .library
            .settings
            .clone()
    };
    let report = |event| events.send(event).map_err(|_| "test_cancelled");
    let operation = async {
        let mut running = Vec::<Arc<Profile>>::new();
        let mut jobs = FuturesUnordered::new();
        let mut seen = HashSet::new();
        let mut ids = profiles.into_iter().filter(|id| seen.insert(id.clone()));
        let mut pending = Vec::<Arc<Profile>>::new();
        loop {
            // Bounded lookahead skips busy peers without resolving an entire
            // subscription (a chain can contain many nested configurations).
            while pending.len() < LIMIT {
                let Some(id) = ids.next() else { break };
                match prepare(&state, &id) {
                    Ok(p) => pending.push(Arc::new(p)),
                    Err(error) => report(Reading {
                        id,
                        result: skipped(error),
                    })?,
                }
            }
            while running.len() < LIMIT {
                let Some(pos) = pending
                    .iter()
                    .position(|p| running.iter().all(|other| compatible(other, p)))
                else {
                    break;
                };
                let profile = pending.remove(pos);
                jobs.push(check(
                    &app,
                    &state,
                    &settings,
                    profile.clone(),
                    background.unwrap_or(false),
                ));
                running.push(profile);
            }
            let Some(next) = jobs.next().await else { break };
            let event = next?;
            running.retain(|p| p.id != event.id);
            report(event)?;
        }
        Ok(())
    };
    tokio::select! {
        biased;
        _ = &mut cancelled => Err("test_cancelled".into()),
        outcome = operation => outcome,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn unrelated_servers_can_overlap_but_compositions_and_rooms_cannot() {
        let mut p = sbp_core::profiles::import("socks://example.org:8080")
            .unwrap()
            .remove(0);
        let mut q = p.clone();
        q.id = "other".into();
        assert!(compatible(&p, &q));
        for protocol in ["chain", "policy", "custom"] {
            q.protocol = protocol.into();
            assert!(!compatible(&p, &q));
            assert!(!compatible(&q, &p));
        }
        q.protocol = "bypass-telemost".into();
        q.engine = Engine::Bypass;
        assert!(compatible(&p, &q));
        p.engine = Engine::Bypass;
        assert!(!compatible(&p, &q));
    }
}
