//! Android session policy. Keep platform identifiers out of the webview.
use crate::AppState;
use sbp_core::{
    services::{BUILTINS, ServiceRule, Services},
    storage::Library,
};
use sbp_runtime::{
    connections::Controller,
    mobile_services::{self, Choice},
};
use serde::Serialize;
use serde_json::Value;
use std::{
    collections::BTreeMap,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::Mutex;
type Platform = tauri_plugin_sbp_platform::Platform<tauri::Wry>;
pub const LOCAL_ID: &str = "sbp.android.local";
pub fn local_profile(
    s: &mut sbp_core::storage::Settings,
) -> Result<sbp_core::profiles::Profile, &'static str> {
    if s.advanced
        .services
        .rules
        .iter()
        .any(|r| matches!(r.mode.as_str(), "proxy" | "profile"))
    {
        return Err("local_requires_profile");
    }
    let services = s.advanced.services.clone();
    s.advanced = Default::default();
    s.advanced.services = services;
    s.advanced.default_route = "direct".into();
    s.advanced.routing_mode = "rules".into();
    s.connection_mode = "vpn".into();
    s.system_proxy = false;
    Ok(sbp_core::profiles::Profile {
        id: LOCAL_ID.into(),
        name: "Без сервера".into(),
        group: String::new(),
        protocol: "custom".into(),
        engine: sbp_core::profiles::Engine::SingBox,
        server: "localhost".into(),
        port: 0,
        editor: None,
        source: None,
        original: String::new(),
        warnings: vec![],
        config: serde_json::json!({"outbounds":[{"type":"direct","tag":"local"}],"route":{"final":"local"}}),
    })
}
#[tauri::command]
pub async fn android_local(
    app: AppHandle,
    state: State<'_, AppState>,
    enabled: bool,
) -> Result<(), String> {
    let _guard = state.connection.lock().await;
    let status = state.runtime.status().await;
    if status.session_active && status.profile_id.as_deref() != Some(LOCAL_ID) {
        return Err("already_connected".into());
    }
    if !enabled {
        drop(_guard);
        return crate::disconnect(state, app).await;
    }
    crate::connect_locked(LOCAL_ID.into(), None, &state, app, false).await
}

async fn platform<T: Send + 'static>(
    app: &AppHandle,
    f: impl FnOnce(&Platform) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || f(&app.state::<Platform>()))
        .await
        .map_err(|_| "android_background_failed")?
}
pub async fn init(app: &AppHandle) -> Result<(), String> {
    let paths = platform(app, Platform::paths).await?;
    if let Some(directory) = paths.xray_assets {
        sbp_runtime::set_android_xray_assets(directory);
    }
    app.state::<AppState>()
        .runtime
        .set_engine_directory(paths.engine_directory)
        .await;
    Ok(())
}
pub async fn network(app: &AppHandle, remember: bool) -> Result<Value, String> {
    platform(app, move |p| p.network_info(remember)).await
}
#[tauri::command]
pub async fn android_apps(app: AppHandle) -> Result<Value, String> {
    platform(&app, Platform::applications).await
}
#[tauri::command]
pub async fn android_wifi(app: AppHandle) -> Result<bool, String> {
    if !platform(&app, Platform::request_wifi).await? {
        return Ok(false);
    }
    let n = network(&app, true).await?;
    if n["kind"] == "wifi" && key(&n).is_none() {
        return Err("android_wifi_unavailable".into());
    }
    Ok(true)
}
fn key(n: &Value) -> Option<&str> {
    match n["kind"].as_str()? {
        "wifi" => n["key"].as_str().filter(|s| s.len() == 44),
        "cellular" => Some("cellular"),
        "other" => Some("other"),
        _ => None,
    }
}
pub fn save_network(lib: &mut Library, s: &Services, n: &Value) -> Result<(), &'static str> {
    if !s.remember_wifi {
        lib.wifi_services.clear();
        return Ok(());
    }
    let id = key(n).ok_or("android_wifi_unavailable")?;
    if lib.wifi_services.len() >= 64 && !lib.wifi_services.contains_key(id) {
        return Err("android_wifi_limit");
    }
    lib.wifi_services.insert(id.into(), s.clone());
    Ok(())
}
fn select(lib: &mut Library, n: &Value) -> Option<Services> {
    let current = &lib.settings.advanced.services;
    if !current.remember_wifi || n["kind"] == "offline" {
        return None;
    }
    let next = key(n)
        .and_then(|id| lib.wifi_services.get(id))
        .filter(|s| s.validate().is_ok())
        .cloned()
        .unwrap_or(Services {
            remember_wifi: true,
            ..Default::default()
        });
    if *current == next {
        return None;
    }
    lib.settings.advanced.services = next.clone();
    Some(next)
}
pub fn restore(app: &AppHandle, lib: &mut Library) {
    if lib.settings.advanced.services.remember_wifi {
        if let Ok(n) = app.state::<Platform>().network_info(true) {
            select(lib, &n);
        }
    }
}
#[derive(Clone, Default, Serialize)]
pub struct Report {
    network: String,
    active: bool,
    local: bool,
    checking: bool,
    rows: Vec<Row>,
}
#[derive(Clone, Default, Serialize)]
struct Row {
    id: String,
    route: String,
    reachable: Option<bool>,
    latency_ms: Option<u64>,
    direct_bytes: u64,
}
#[derive(Default)]
struct Model {
    report: Report,
    session: Option<u16>,
    handle: String,
    choices: BTreeMap<String, Choice>,
    seen: BTreeMap<String, u64>,
    due: Option<Instant>,
}
#[derive(Default)]
pub struct Monitor {
    model: Mutex<Model>,
    tick: Mutex<()>,
}
#[tauri::command]
pub async fn service_status(state: State<'_, Monitor>) -> Result<Report, String> {
    Ok(state.model.lock().await.report.clone())
}
#[tauri::command]
pub async fn service_probe(app: AppHandle) -> Result<Report, String> {
    tick(&app, true).await?;
    let monitor = app.state::<Monitor>();
    let result = monitor.model.lock().await.report.clone();
    Ok(result)
}
impl Model {
    fn row(&mut self, id: &str) -> &mut Row {
        let rows = &mut self.report.rows;
        if let Some(i) = rows.iter().position(|v| v.id == id) {
            return &mut rows[i];
        }
        rows.push(Row {
            id: id.into(),
            route: "off".into(),
            ..Default::default()
        });
        rows.last_mut().unwrap()
    }
    fn count(&mut self, connections: Vec<sbp_runtime::connections::Connection>) {
        let mut current = BTreeMap::new();
        for c in connections {
            if !matches!(c.action.as_str(), "direct" | "byedpi") || c.rule_id.is_empty() {
                continue;
            }
            let Some(row) = self.report.rows.iter_mut().find(|r| r.id == c.rule_id) else {
                continue;
            };
            let total = c.download.saturating_add(c.upload);
            let last = self.seen.get(&c.id).copied().unwrap_or(0);
            row.direct_bytes = row.direct_bytes.saturating_add(total.saturating_sub(last));
            current.insert(c.id, total);
        }
        self.seen = current;
    }
    async fn decision(
        &mut self,
        controller: &Controller,
        id: &str,
        candidate: &'static str,
    ) -> bool {
        let c = self.choices.entry(id.into()).or_default();
        let desired = c.desired(candidate);
        if desired != c.current {
            if !mobile_services::switch(controller, id, desired).await {
                self.row(id).route = "pending".into();
                return true;
            }
            c.current = desired;
        }
        let current = c.current;
        self.row(id).route = if self.report.local && current == "proxy" {
            "direct"
        } else {
            current
        }
        .into();
        candidate != current
    }
}
async fn refresh_network(app: &AppHandle, n: &Value) -> Result<(), String> {
    let state = app.state::<AppState>();
    let _guard = state.connection.lock().await;
    let changed = {
        let mut guard = state.store.lock().map_err(|_| "state_unavailable")?;
        let store = guard.as_mut().ok_or("settings_loading")?;
        select(&mut store.library, n)
    };
    if let Some(s) = changed {
        let _ = app.emit("android-services-changed", &s);
        let status = state.runtime.status().await;
        if let Some(id) = status.profile_id.filter(|_| status.session_active) {
            let mut preview = state
                .session_preview
                .lock()
                .map_err(|_| "state_unavailable")?
                .clone();
            if let Some(p) = preview.as_mut() {
                p.advanced.services = s
            }
            if let Err(e) = crate::connect_locked(id, preview, &state, app.clone(), false).await {
                state.runtime.disconnect().await;
                return Err(e);
            }
        }
    }
    Ok(())
}
fn label(n: &Value, saved: bool) -> String {
    match n["kind"].as_str() {
        Some("wifi") if saved => "Wi-Fi (сохранена)",
        Some("wifi") => "Wi-Fi",
        Some("cellular") => "Мобильная сеть",
        Some("offline") => "Нет сети",
        _ => "Другая сеть",
    }
    .into()
}
async fn tick(app: &AppHandle, manual: bool) -> Result<(), String> {
    let state = app.state::<AppState>();
    let monitor = app.state::<Monitor>();
    let _tick = monitor.tick.lock().await;
    let remember = state
        .store
        .lock()
        .map_err(|_| "state_unavailable")?
        .as_ref()
        .ok_or("settings_loading")?
        .library
        .settings
        .advanced
        .services
        .remember_wifi;
    let n = network(app, remember).await?;
    let handle = n["network"].as_str().unwrap_or_default();
    let changed = monitor.model.lock().await.handle != handle;
    // Do not discard a known Wi-Fi policy when Android temporarily conceals
    // the SSID in the background on the very same physical network.
    if remember && (changed || key(&n).is_some()) {
        refresh_network(app, &n).await?;
    }
    let (prefs, saved) = {
        let lib = state.store.lock().map_err(|_| "state_unavailable")?;
        let lib = &lib.as_ref().ok_or("settings_loading")?.library;
        (
            lib.settings.advanced.services.clone(),
            key(&n).is_some_and(|k| lib.wifi_services.contains_key(k)),
        )
    };
    let controller = state.runtime.service_controller().await;
    let port = controller.as_ref().map(|c| c.port);
    let mut m = monitor.model.lock().await;
    if m.session != port {
        *m = Model {
            session: port,
            ..Default::default()
        };
    }
    let moved = m.handle != handle;
    if moved {
        m.due = None;
        for row in &mut m.report.rows {
            row.reachable = None;
            row.latency_ms = None
        }
        m.handle = handle.into();
    }
    m.report.active = controller.is_some();
    let status = state.runtime.status().await;
    m.report.local = status.session_active && status.profile_id.as_deref() == Some(LOCAL_ID);
    m.report.network = label(&n, saved);
    let mut probes = BTreeMap::new();
    if let Some(c) = controller.as_ref() {
        let due = manual || m.due.is_none_or(|d| d <= Instant::now());
        let mut count = false;
        for r in &c.services {
            if matches!(r.mode.as_str(), "auto" | "byedpi") {
                if moved {
                    m.decision(c, &r.id, "proxy").await;
                }
                if due {
                    probes.insert(r.id.clone(), r.clone());
                }
                count |= m.choices.get(&r.id).is_some_and(|v| v.current != "proxy");
            } else {
                m.row(&r.id).route = r.mode.clone();
                count |= r.mode == "direct";
            }
        }
        if count && let Ok(snapshot) = c.snapshot().await {
            m.count(snapshot);
        }
    }
    if manual {
        for r in &prefs.rules {
            probes.entry(r.id.clone()).or_insert_with(|| r.clone());
        }
        for id in BUILTINS {
            probes.entry(id.to_owned()).or_insert_with(|| ServiceRule {
                id: id.into(),
                ..Default::default()
            });
        }
    }
    // A diagnostic must not turn a block or forced tunnel into a direct
    // request. This also applies while a saved rule and a preview differ.
    let policies = prefs
        .rules
        .iter()
        .chain(controller.iter().flat_map(|c| c.services.iter()));
    for r in policies {
        if matches!(r.mode.as_str(), "block" | "proxy" | "profile")
            || (r.mode == "byedpi" && controller.as_ref().and_then(|c| c.local_port).is_none())
        {
            probes.remove(&r.id);
            let row = m.row(&r.id);
            row.reachable = None;
            row.latency_ms = None;
        }
    }
    if probes.is_empty() {
        return Ok(());
    }
    m.report.checking = true;
    drop(m);
    let mut queue = tokio::task::JoinSet::new();
    let mut results = vec![];
    for rule in probes.into_values() {
        queue.spawn(mobile_services::probe(
            rule,
            controller.as_ref().and_then(|c| c.local_port),
        ));
        if queue.len() >= 8
            && let Some(Ok(r)) = queue.join_next().await
        {
            results.push(r)
        }
    }
    while let Some(r) = queue.join_next().await {
        if let Ok(r) = r {
            results.push(r)
        }
    }
    let mut m = monitor.model.lock().await;
    m.report.checking = false;
    if network(app, false).await?["network"] != n["network"]
        || port != state.runtime.service_controller().await.map(|c| c.port)
    {
        m.due = None;
        return Ok(());
    }
    let mut soon = false;
    for (id, latency, candidate) in results {
        let row = m.row(&id);
        row.reachable = Some(latency.is_some());
        row.latency_ms = latency;
        if let Some(c) = controller.as_ref().filter(|c| {
            c.services
                .iter()
                .any(|r| r.id == id && matches!(r.mode.as_str(), "auto" | "byedpi"))
        }) {
            soon |= m.decision(c, &id, candidate).await;
        }
    }
    m.due = Some(Instant::now() + Duration::from_secs(if soon { 2 } else { 45 }));
    Ok(())
}
pub async fn maintain(app: AppHandle) {
    loop {
        let _ = tick(&app, false).await;
        let active = app
            .state::<AppState>()
            .runtime
            .service_controller()
            .await
            .is_some();
        tokio::time::sleep(Duration::from_secs(if active { 2 } else { 10 })).await;
    }
}
