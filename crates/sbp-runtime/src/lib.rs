mod awg_identity;
pub use awg_identity::has_awg_device;
pub mod connections;
pub mod diagnostics;
#[cfg(windows)]
mod probe_route;
mod profile_tests;
pub use profile_tests::TestResult;
#[cfg(test)]
mod composed_loopback;
#[cfg(any(test, target_os = "android"))]
pub mod mobile_services;
mod proxy;
mod routing;
pub mod subscriptions;
mod traffic;
#[cfg(test)]
mod traffic_live;
mod xhttp_startup;
pub use traffic::TrafficEvent;
#[cfg(windows)]
mod system_proxy;
#[cfg(windows)]
pub use system_proxy::{exclusions as windows_proxy_exclusions, local_http_proxy_port};
#[cfg(windows)]
mod windows_conflicts;
#[cfg(windows)]
mod windows_job;
#[cfg(windows)]
mod windows_peers;
#[cfg(windows)]
mod windows_probe;
#[cfg(windows)]
mod windows_tun;
#[cfg(windows)]
pub mod zapret;
pub fn system_proxy_guardian() -> bool {
    #[cfg(windows)]
    {
        system_proxy::guardian()
    }
    #[cfg(not(windows))]
    {
        false
    }
}

use diagnostics::Details;
use proxy::{Counters, Endpoint};
use rand::{Rng, distributions::Alphanumeric};
use sbp_core::{
    profiles::{Engine, Profile},
    storage::Settings,
};
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    path::PathBuf,
    process::Stdio,
    sync::{Arc, atomic::Ordering},
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
    process::{Child, Command},
    sync::{Mutex, RwLock, watch},
    task::JoinHandle,
};

// Shared by the primary runtime, route targets and isolated probes. Android
// provides one private asset directory for the lifetime of the app process.
#[cfg(target_os = "android")]
static XRAY_ASSETS: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

#[cfg(target_os = "android")]
pub fn set_android_xray_assets(directory: PathBuf) {
    if directory.is_absolute() {
        let _ = XRAY_ASSETS.set(directory);
    }
}

#[cfg(target_os = "android")]
fn configure_xray_assets(command: &mut Command) -> Result<(), &'static str> {
    let path = XRAY_ASSETS.get().ok_or("xray_assets_unavailable")?;
    // Set both the canonical Xray flag and its environment alias on the
    // specific child. Other engines never inherit a changed environment.
    command
        .env("xray.location.asset", path)
        .env("XRAY_LOCATION_ASSET", path);
    Ok(())
}

#[derive(Clone, Serialize)]
pub struct RouteStatus {
    pub profile_id: Option<String>,
    pub state: String,
    pub error: Option<String>,
}
#[derive(Clone, Serialize)]
pub struct Status {
    pub route_targets: Vec<RouteStatus>,
    pub session_active: bool,
    pub mode: String,
    pub state: String,
    pub profile_id: Option<String>,
    pub error: Option<String>,
    pub port: Option<u16>,
    pub lan_port: Option<u16>,
    pub latency_ms: Option<u64>,
    pub sent: u64,
    pub received: u64,
    pub switches: u64,
    pub transport_metrics: std::collections::BTreeMap<String, u64>,
}

impl Default for Status {
    fn default() -> Self {
        Self {
            route_targets: Vec::new(),
            session_active: false,
            mode: "proxy".into(),
            state: "disconnected".into(),
            profile_id: None,
            error: None,
            port: None,
            lan_port: None,
            latency_ms: None,
            sent: 0,
            received: 0,
            switches: 0,
            transport_metrics: Default::default(),
        }
    }
}

struct Session {
    profile_ids: HashSet<String>,
    awg_peers: awg_identity::Peers,
    targets: Vec<Runtime>,
    worker: Option<JoinHandle<()>>,
    listener: JoinHandle<()>,
    lan_listener: Option<JoinHandle<()>>,
    endpoint: watch::Sender<Option<proxy::Backend>>,
    #[cfg(windows)]
    vpn: Option<Arc<windows_tun::Control>>,
    #[cfg(not(windows))]
    vpn: Option<Arc<tokio::net::TcpStream>>,
    port: u16,
    lan_port: Option<u16>,
    vpn_settings: String,
    #[cfg(windows)]
    os_proxy: Option<system_proxy::Guard>,
}
impl Session {
    fn vpn_alive(&self) -> bool {
        #[cfg(windows)]
        {
            self.vpn.as_deref().is_some_and(windows_tun::alive)
        }
        #[cfg(not(windows))]
        {
            false
        }
    }

    async fn stop(mut self) {
        self.endpoint.send_replace(None);
        if let Some(worker) = self.worker.take() {
            worker.abort();
            let _ = worker.await;
        }
        self.listener.abort();
        if let Some(listener) = &mut self.lan_listener {
            listener.abort();
            let _ = listener.await;
        }
        let _ = (&mut self.listener).await;
        for target in self.targets.drain(..) {
            Box::pin(target.disconnect()).await;
        }
        #[cfg(windows)]
        if let Some(helper) = self.vpn.take().and_then(Arc::into_inner)
            && let Err(error) = helper.stop().await
        {
            Details::default().warn(error);
        }
        #[cfg(windows)]
        if let Some(proxy) = self.os_proxy.take()
            && let Err(error) = proxy.stop().await
        {
            Details::default().warn(error);
        }
    }
}
impl Drop for Session {
    fn drop(&mut self) {
        self.endpoint.send_replace(None);
        if let Some(worker) = &self.worker {
            worker.abort();
        }
        self.listener.abort();
        if let Some(listener) = &self.lan_listener {
            listener.abort();
        }
    }
}

pub struct Runtime {
    traffic: traffic::Journal,
    monitor: Arc<RwLock<Option<connections::Controller>>>,
    root: RwLock<PathBuf>,
    operation: Arc<Mutex<Option<Session>>>,
    status: Arc<RwLock<Status>>,
    counters: Arc<Counters>,
}

/// Ephemeral localhost-only SOCKS access to the verified engine. Never include
/// this in Status, the journal, preferences or webview responses.
#[derive(Clone, PartialEq, Serialize)]
pub struct LocalTransport {
    port: u16,
    username: String,
    password: String,
}

// Ephemeral capability, passed only to our own child process on stdin. Never
// part of a profile, persisted settings, an event or a command line.
#[derive(Clone, Serialize)]
struct Bootstrap {
    port: u16,
    key: String,
}

struct EngineContext {
    root: PathBuf,
    bootstrap: Option<Bootstrap>,
}

fn session_profiles<'a>(profiles: impl Iterator<Item = &'a Profile>) -> HashSet<String> {
    fn collect_members(config: &Value, ids: &mut HashSet<String>) {
        if let Some(members) = config["resolved_members"].as_array() {
            for member in members {
                if let Some(id) = member["id"].as_str() {
                    ids.insert(id.to_owned());
                }
                collect_members(&member["config"], ids);
            }
        }
    }
    let mut ids = HashSet::new();
    for profile in profiles {
        ids.insert(profile.id.clone());
        collect_members(&profile.config, &mut ids);
    }
    ids
}

async fn bind_lan(port: u16) -> Result<TcpListener, &'static str> {
    TcpListener::bind((std::net::Ipv4Addr::UNSPECIFIED, port))
        .await
        .map_err(|_| "lan_port_unavailable")
}

async fn bind_proxy(port: u16) -> std::io::Result<TcpListener> {
    TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port)).await
}

async fn reserve_proxy(
    settings: &mut Settings,
    previous_port: Option<u16>,
    previous_lan: Option<u16>,
    lan_port: Option<u16>,
) -> Result<Option<TcpListener>, &'static str> {
    let port = settings.proxy_port;
    if Some(port) == previous_port || Some(port) == previous_lan {
        return Ok(None);
    }
    match bind_proxy(port).await {
        Ok(listener) => return Ok(Some(listener)),
        Err(e)
            if cfg!(any(windows, target_os = "android"))
                && (settings.connection_mode == "vpn" || settings.system_proxy)
                && matches!(
                    e.kind(),
                    std::io::ErrorKind::AddrInUse | std::io::ErrorKind::PermissionDenied
                ) => {}
        Err(_) => return Err("proxy_port_unavailable"),
    }
    // Windows automatic modes receive the actual port below. A manual proxy
    // and Android's preconfigured VPN service must use the requested port.
    if let Some(previous) = previous_port.filter(|p| Some(*p) != lan_port) {
        settings.proxy_port = previous;
        return Ok(None);
    }
    let listener = bind_proxy(0).await.map_err(|_| "proxy_port_unavailable")?;
    settings.proxy_port = listener
        .local_addr()
        .map_err(|_| "proxy_port_unavailable")?
        .port();
    Ok(Some(listener))
}

fn session_targets(
    settings: &mut Settings,
    mut targets: Vec<Profile>,
) -> Result<Vec<Profile>, &'static str> {
    let mut required = HashSet::new();
    #[cfg(any(test, target_os = "android"))]
    if settings.advanced.routing_mode == "rules" {
        for r in &settings.advanced.services.rules {
            if r.mode == "profile" {
                required.insert(r.target.as_str());
            }
        }
    }
    for rule in &mut settings.advanced.rules {
        if sbp_core::route_policy::active_profile(
            rule,
            &settings.connection_mode,
            &settings.advanced.routing_mode,
        ) {
            required.insert(rule.target.as_str());
        } else if rule.action == "profile" {
            // Session-local only. Skip associated Geo/DNS work without
            // renumbering later rules or changing the saved preferences.
            rule.disabled = true;
        }
    }
    if required.len() > 16 {
        return Err("too_many_routing_targets");
    }
    targets.retain(|p| required.remove(p.id.as_str()));
    if !required.is_empty() {
        return Err("routing_target_not_found");
    }
    Ok(targets)
}

impl Runtime {
    pub fn new(engine_directory: PathBuf) -> Self {
        Self {
            traffic: traffic::Journal::default(),
            monitor: Arc::new(RwLock::new(None)),
            root: RwLock::new(engine_directory),
            operation: Arc::new(Mutex::new(None)),
            status: Arc::new(RwLock::new(Status::default())),
            counters: Arc::new(Counters::default()),
        }
    }
    pub async fn status(&self) -> Status {
        let mut status = self.status.read().await.clone();
        status.sent = self.counters.sent.load(Ordering::Relaxed);
        status.received = self.counters.received.load(Ordering::Relaxed);
        if let Ok(session) = self.operation.try_lock()
            && let Some(session) = session.as_ref()
        {
            for target in &session.targets {
                let state = target.status.read().await;
                status.route_targets.push(RouteStatus {
                    profile_id: state.profile_id.clone(),
                    state: state.state.clone(),
                    error: state.error.clone(),
                });
            }
        }
        status
    }
    #[cfg(target_os = "android")]
    pub async fn engine_directory(&self) -> PathBuf {
        self.root.read().await.clone()
    }
    pub async fn set_engine_directory(&self, directory: PathBuf) {
        *self.root.write().await = directory;
    }
    pub async fn uses_profile(&self, id: &str) -> bool {
        self.operation
            .lock()
            .await
            .as_ref()
            .is_some_and(|s| s.profile_ids.contains(id))
    }
    // The public mixed port can be routed directly or to another profile.
    // Reuse the transport behind that router, just as a health check does.
    pub async fn verified_transport(&self, id: &str) -> Option<LocalTransport> {
        let session = self.operation.lock().await;
        let published = session.as_ref()?.endpoint.borrow();
        let (active, endpoint) = published.as_ref()?.probe.as_ref()?;
        if active != id
            || endpoint.port == 0
            || endpoint.username.is_empty()
            || endpoint.password.is_empty()
        {
            return None;
        }
        Some(LocalTransport {
            port: endpoint.port,
            username: endpoint.username.clone(),
            password: endpoint.password.clone(),
        })
    }
    pub fn clear_statistics(&self) {
        self.counters.sent.store(0, Ordering::Relaxed);
        self.counters.received.store(0, Ordering::Relaxed);
    }
    pub fn traffic_events(&self, after: u64) -> Vec<TrafficEvent> {
        self.traffic.events(after)
    }
    pub fn clear_traffic_events(&self) {
        self.traffic.clear();
    }
    pub async fn connections(&self) -> Result<Vec<connections::Connection>, &'static str> {
        let c = self.monitor.read().await.clone();
        match c {
            Some(c) => c.snapshot().await,
            None => Ok(Vec::new()),
        }
    }
    #[cfg(any(test, target_os = "android"))]
    pub async fn service_controller(&self) -> Option<connections::Controller> {
        self.monitor.read().await.clone()
    }
    pub async fn close_connection(&self, id: &str) -> Result<(), &'static str> {
        let c = self
            .monitor
            .read()
            .await
            .clone()
            .ok_or("connections_unavailable")?;
        c.close(id).await
    }
    pub async fn disconnect(&self) {
        let mut session = self.operation.lock().await;
        if let Some(previous) = session.take() {
            previous.stop().await;
        }
        *self.monitor.write().await = None;
        *self.status.write().await = Status::default();
    }

    /// An explicit proxy restart has no waiting UI command to report an error
    /// that occurred before the connection worker could publish its own status.
    #[cfg(windows)]
    pub async fn report_resume_failure(&self, profile_id: String, code: String) {
        let mut status = self.status.write().await;
        if status.state == "disconnected" {
            status.state = "failed".into();
            status.profile_id = Some(profile_id);
            status.error = Some(code);
        }
    }

    /// Syntax validation by the packaged engines, without opening a tunnel.
    pub async fn validate(
        &self,
        profile: &Profile,
        settings: &Settings,
    ) -> Result<(), &'static str> {
        let root = self.root.read().await.clone();
        settings.validate()?;
        let mut pending = vec![(profile.clone(), false)];
        let mut count = 0;
        if routing::needed(settings) {
            pending.push((
                routing::profile(
                    profile,
                    settings,
                    &Endpoint {
                        port: 19348,
                        username: "validation".into(),
                        password: "validation".into(),
                    },
                ),
                false,
            ));
        }
        while let Some((p, upstream)) = pending.pop() {
            count += 1;
            if count > 64 {
                return Err("composition_cycle_or_too_large");
            }
            if matches!(p.protocol.as_str(), "policy" | "chain") {
                let members: Vec<Profile> =
                    serde_json::from_value(p.config["resolved_members"].clone())
                        .map_err(|_| "invalid_composition_members")?;
                let is_chain = p.protocol == "chain";
                pending.extend(
                    members
                        .into_iter()
                        .enumerate()
                        .map(|(i, member)| (member, upstream || (is_chain && i > 0))),
                );
                continue;
            }
            if upstream && (p.engine == Engine::Bypass || p.protocol == "custom") {
                return Err("chain_hop_not_supported");
            }
            let endpoint = Endpoint {
                port: 19347,
                username: "validation".into(),
                password: "validation".into(),
            };
            let mut config = engine_config(&p, settings, &endpoint)?;
            if upstream && p.engine == Engine::AmneziaWg {
                awg_upstream(&mut config, &endpoint);
            }
            let filename = match p.engine {
                Engine::Xray => "xray",
                Engine::SingBox => "sing-box",
                _ => "sbp-transport",
            };
            #[cfg(target_os = "android")]
            let binary = root.join(format!("lib{}.so", filename.replace('-', "_")));
            #[cfg(not(target_os = "android"))]
            let binary = root.join(format!("{filename}{}", std::env::consts::EXE_SUFFIX));
            if !binary.is_file() {
                return Err("engine_not_installed");
            }
            let mut cmd = Command::new(binary);
            if p.engine == Engine::Xray {
                #[cfg(target_os = "android")]
                configure_xray_assets(&mut cmd)?;
                cmd.args(["run", "-test", "-config", "stdin:"]);
            } else if p.engine == Engine::SingBox {
                cmd.args(["check", "-c", "stdin"]);
            } else {
                cmd.arg("--check");
            }
            cmd.stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .kill_on_drop(true);
            #[cfg(windows)]
            cmd.creation_flags(0x08000000);
            let mut child = cmd.spawn().map_err(|_| "engine_start_failed")?;
            #[cfg(windows)]
            let _job = windows_job::Job::attach(child.id().ok_or("engine_start_failed")?)?;
            child
                .stdin
                .take()
                .ok_or("engine_stdin_failed")?
                .write_all(config.to_string().as_bytes())
                .await
                .map_err(|_| "engine_stdin_failed")?;
            let exit = tokio::time::timeout(Duration::from_secs(15), child.wait())
                .await
                .map_err(|_| "engine_validation_timeout")?
                .map_err(|_| "engine_validation_failed")?;
            if !exit.success() {
                return Err("engine_validation_failed");
            }
        }
        Ok(())
    }
    pub async fn connect(
        &self,
        profiles: Vec<Profile>,
        settings: Settings,
    ) -> Result<(), &'static str> {
        self.connect_with_targets(profiles, settings, Vec::new())
            .await
    }
    pub async fn connect_with_targets(
        &self,
        profiles: Vec<Profile>,
        settings: Settings,
        targets: Vec<Profile>,
    ) -> Result<(), &'static str> {
        self.connect_inner(profiles, settings, targets, None, true)
            .await
    }

    async fn connect_inner(
        &self,
        profiles: Vec<Profile>,
        mut settings: Settings,
        targets: Vec<Profile>,
        bootstrap: Option<Bootstrap>,
        _primary: bool,
    ) -> Result<(), &'static str> {
        settings.validate()?;
        #[cfg(any(test, target_os = "android"))]
        for r in &mut settings.advanced.services.rules {
            if r.mode == "profile" && profiles.iter().any(|p| p.id == r.target) {
                r.mode = "proxy".into();
                r.target.clear();
            }
        }
        let targets = session_targets(&mut settings, targets)?;
        if profiles.is_empty() {
            return Err("profile_not_found");
        }
        let awg_peers = awg_identity::session(&profiles, &targets)
            .inspect_err(|&error| diagnostics::record("runtime", error))?;
        let profile_ids = session_profiles(profiles.iter().chain(&targets));
        #[cfg(windows)]
        let peer_ips = windows_tun::peer_ips(profiles.iter().chain(&targets));
        #[cfg(windows)]
        let (profiles, targets) = if settings.connection_mode == "vpn" {
            let (mut profiles, mut targets) = (profiles, targets);
            windows_peers::prepare(&mut profiles, &mut targets).await?;
            (profiles, targets)
        } else {
            (profiles, targets)
        };
        let mut target_sessions = Vec::new();
        let mut pending_targets = Vec::new();
        let mut target_outputs = std::collections::BTreeMap::new();
        for target in targets {
            let reserved = TcpListener::bind("127.0.0.1:0")
                .await
                .map_err(|_| "engine_port_failed")?;
            let port = reserved
                .local_addr()
                .map_err(|_| "engine_port_failed")?
                .port();
            let mut isolated = settings.clone();
            isolated.connection_mode = "proxy".into();
            isolated.system_proxy = false;
            isolated.auto_switch = false;
            isolated.proxy_port = port;
            isolated.advanced.rules.clear();
            isolated.advanced.zapret = Default::default();
            isolated.advanced.services = Default::default();
            isolated.advanced.routing_mode = "rules".into();
            isolated.advanced.default_route = "proxy".into();
            isolated.advanced.bypass_lan = false;
            isolated.advanced.block_ads = false;
            isolated.advanced.network.lan_enabled = false;
            let runtime = Runtime::new(self.root.read().await.clone());
            let id = target.id.clone();
            target_outputs.insert(
                id,
                json!({"type":"socks","server":"127.0.0.1","server_port":port,"version":"5"}),
            );
            pending_targets.push((runtime, target, isolated, reserved));
        }
        let mut session = self.operation.lock().await;
        // Reserve new ports before tearing down the working session. Only a
        // socket owned by this session needs to wait for stop() to release it.
        let previous_port = session.as_ref().map(|s| s.port);
        let previous_lan = session.as_ref().and_then(|s| s.lan_port);
        let lan_port = settings
            .advanced
            .network
            .lan_enabled
            .then_some(settings.advanced.network.lan_port);
        let reserved_lan = match lan_port {
            Some(port) if Some(port) != previous_lan && Some(port) != previous_port => {
                Some(bind_lan(port).await?)
            }
            _ => None,
        };
        let requested_port = settings.proxy_port;
        let reserved_proxy =
            reserve_proxy(&mut settings, previous_port, previous_lan, lan_port).await?;
        if requested_port != settings.proxy_port {
            Details::port_changed(&settings, requested_port).warn("proxy_port_changed");
        }
        let mut inherited_vpn = None;
        let mut inherited_monitor = None;
        let vpn_settings = vpn_settings_key(&settings);
        // Build once before replacing the current connection. The handoff
        // decision, controller and TUN helper must all see the same rule files.
        #[cfg(windows)]
        let (vpn_settings, mut tun_policy) = if settings.connection_mode == "vpn" {
            let policy = windows_policy(&settings, &target_outputs)?;
            (zapret::handoff_key(vpn_settings, &policy), Some(policy))
        } else {
            (vpn_settings, None)
        };
        if let Some(mut previous) = session.take() {
            if target_outputs.is_empty()
                && previous.targets.is_empty()
                && settings.connection_mode == "vpn"
                && previous.vpn_alive()
                && previous.port == settings.proxy_port
                && previous.vpn_settings == vpn_settings
            {
                inherited_vpn = previous.vpn.take();
                inherited_monitor = self.monitor.read().await.clone();
            }
            previous.stop().await;
        }
        *self.monitor.write().await = None;
        *self.status.write().await = Status::default();
        self.counters.sent.store(0, Ordering::Relaxed);
        self.counters.received.store(0, Ordering::Relaxed);
        let lan_listener = match (reserved_lan, lan_port) {
            (None, Some(port)) => Some(bind_lan(port).await?),
            (listener, _) => listener,
        };
        let listener = match reserved_proxy {
            Some(listener) => listener,
            None => bind_proxy(settings.proxy_port)
                .await
                .map_err(|_| "proxy_port_unavailable")?,
        };
        Details::connection(&settings).info("listener_ready");
        // Inspect the original routes, before creating our own TUN. Nested
        // routing targets are covered by this same snapshot.
        #[cfg(windows)]
        let conflict = if _primary {
            windows_conflicts::inspect(&peer_ips, !awg_peers.is_empty(), &settings).await
        } else {
            windows_conflicts::Check::default()
        };
        let (endpoint, receiver) = watch::channel(None);
        let root = self.root.read().await.clone();
        #[cfg(windows)]
        let tun_monitor = if let Some(policy) = &mut tun_policy {
            match inherited_monitor {
                Some(c) => Some(c),
                None => Some(connections::Controller::for_policy(policy).await?),
            }
        } else {
            None
        };
        #[cfg(not(windows))]
        let tun_monitor = inherited_monitor;
        #[cfg(windows)]
        let mut vpn = if let Some(policy) = &tun_policy {
            match inherited_vpn {
                Some(mut control) => {
                    // The previous worker and its SOCKS UDP relay have stopped.
                    // The TUN must not reuse DNS sockets aimed at that relay.
                    let channel = Arc::get_mut(&mut control).ok_or("vpn_control_failed")?;
                    if channel.reset_dns().await? {
                        Details::connection(&settings).info("tun_dns_reset");
                    }
                    Some(control)
                }
                None => Some(Arc::new(
                    windows_tun::start(&root, &settings, policy, tun_monitor.as_ref().unwrap())
                        .await?,
                )),
            }
        } else {
            None
        };
        #[cfg(not(windows))]
        let vpn = inherited_vpn;
        #[cfg(windows)]
        if let Some(control) = vpn.as_mut() {
            Arc::get_mut(control)
                .ok_or("vpn_control_failed")?
                .set_peers(&peer_ips)
                .await?;
        }
        if vpn.is_some() {
            Details::connection(&settings).info("tun_ready");
            #[cfg(windows)]
            if system_proxy::external_proxy_active() {
                Details::default().warn("tun_external_proxy");
            }
        }
        // Stop the old session and establish TUN routes before opening transport
        // sockets. AWG's UDP bind must not straddle a default-route change, and
        // a reconnect must not run two sessions with the same peer key at once.
        #[cfg(windows)]
        let bootstrap = vpn.as_ref().and_then(|v| v.bootstrap.clone()).or(bootstrap);
        for (runtime, target, isolated, reserved) in pending_targets {
            drop(reserved);
            Box::pin(runtime.connect_inner(
                vec![target],
                isolated,
                Vec::new(),
                bootstrap.clone(),
                false,
            ))
            .await?;
            target_sessions.push(runtime);
        }
        let traffic = (routing::needed(&settings) && settings.advanced.network.log_level != "none")
            .then(|| self.traffic.clone());
        let lan_listener = lan_listener.map(|listener| {
            tokio::spawn(proxy::serve(
                listener,
                receiver.clone(),
                self.counters.clone(),
                Some(proxy::Credentials {
                    username: settings.advanced.network.lan_username.clone(),
                    password: settings.advanced.network.lan_password.clone(),
                }),
                false,
                traffic.clone(),
            ))
        });
        let listener = tokio::spawn(proxy::serve(
            listener,
            receiver,
            self.counters.clone(),
            None,
            vpn.is_some() || bootstrap.is_some(),
            traffic,
        ));
        *self.status.write().await = Status {
            session_active: true,
            mode: settings.connection_mode.clone(),
            state: "connecting".into(),
            port: Some(settings.proxy_port),
            lan_port,
            profile_id: Some(profiles[0].id.clone()),
            ..Status::default()
        };
        *self.monitor.write().await = tun_monitor;
        #[cfg(windows)]
        let (proxy_failure, mut proxy_errors) = tokio::sync::mpsc::channel(1);
        let connection = ConnectionWorker {
            #[cfg(windows)]
            proxy_failure,
            operation: Arc::downgrade(&self.operation),
            endpoint: endpoint.clone(),
            monitor: self.monitor.clone(),
            status: self.status.clone(),
        };
        let port = settings.proxy_port;
        #[cfg(windows)]
        let control = vpn.clone();
        let worker = tokio::spawn(async move {
            #[cfg(windows)]
            let details = Details::connection(&settings);
            let run = connection_loop(
                EngineContext { root, bootstrap },
                profiles,
                settings,
                target_outputs,
                &connection,
            );
            // Watch native routing independently of transport probes, including
            // while a room is joining or an engine is being restarted.
            #[cfg(windows)]
            let error = tokio::select! {
                biased;
                failure = async {
                    match control.as_deref() {
                        Some(stream) => windows_tun::wait_for_exit(stream).await,
                        None => proxy_errors.recv().await.unwrap_or("system_proxy_guardian_exited"),
                    }
                } => {
                    // The proxy guard logs its final result in Session::stop.
                    if control.is_some() {
                        details.warn(failure);
                    }
                    failure
                }
                error = run => error,
            };
            #[cfg(windows)]
            drop(control);
            #[cfg(not(windows))]
            let error = run.await;
            #[cfg(windows)]
            conflict.on_failure(error);
            connection.failed(error).await;
        });
        *session = Some(Session {
            profile_ids,
            awg_peers,
            targets: target_sessions,
            worker: Some(worker),
            listener,
            lan_listener,
            endpoint,
            vpn,
            port,
            lan_port,
            vpn_settings,
            #[cfg(windows)]
            os_proxy: None,
        });
        Ok(())
    }
}

struct EngineSession {
    #[cfg(target_os = "android")]
    _local_proxy: Option<Child>,
    controller: Option<connections::Controller>,
    registry: Option<traffic::Registry>,
    #[cfg(windows)]
    _job: windows_job::Job,
    child: Child,
    endpoint: Endpoint,
    #[cfg(windows)]
    startup_probe: Option<Endpoint>,
    readiness: diagnostics::Readiness,
    _reader: Option<JoinHandle<()>>,
    _stderr: Option<JoinHandle<()>>,
    metrics: Arc<RwLock<std::collections::BTreeMap<String, u64>>>,
    transport_error: watch::Receiver<Option<&'static str>>,
    // Balancers can keep working with a failed member, chains cannot.
    balanced: bool,
    children: Vec<EngineSession>,
}
impl EngineSession {
    async fn wait_for_listener(&mut self) -> Result<(), &'static str> {
        loop {
            self.check_alive()?;
            if let Ok(Ok(socket)) = tokio::time::timeout(
                Duration::from_secs(2),
                proxy::open_listener_probe(&self.endpoint),
            )
            .await
            {
                self.readiness.note(&socket);
                return Ok(());
            }
            let retry_ms = if cfg!(windows) { 25 } else { 100 };
            tokio::time::sleep(Duration::from_millis(retry_ms)).await;
        }
    }

    fn check_alive(&mut self) -> Result<(), &'static str> {
        if let Some(error) = *self.transport_error.borrow() {
            return Err(error);
        }
        if self
            .child
            .try_wait()
            .map_err(|_| "engine_status_failed")?
            .is_some()
        {
            return Err("engine_exited");
        }
        if !self.balanced {
            for child in &mut self.children {
                child.check_alive()?;
            }
        }
        Ok(())
    }
}

const BITRIX_ERRORS: &[&str] = &[
    "bitrix_call_inactive",
    "bitrix_call_ended",
    "bitrix_invalid_link",
    "bitrix_network_timeout",
    "bitrix_network_failed",
    "bitrix_signal_failed",
    "bitrix_media_failed",
    "bitrix_guest_failed",
    "bitrix_room_assignment_failed",
    "bitrix_conference_unavailable",
];

fn transport_error(state: &str, code: Option<&str>) -> Option<&'static str> {
    match state {
        "failed" => Some(
            BITRIX_ERRORS
                .iter()
                .copied()
                .find(|&allowed| code == Some(allowed))
                .unwrap_or("transport_join_failed"),
        ),
        "captcha" => Some("transport_captcha_required"),
        _ => None,
    }
}
impl Drop for EngineSession {
    fn drop(&mut self) {
        if let Some(reader) = self._reader.take() {
            reader.abort();
        }
        if let Some(reader) = self._stderr.take() {
            reader.abort();
        }
        let _ = self.child.start_kill();
    }
}

struct ConnectionWorker {
    #[cfg(windows)]
    proxy_failure: tokio::sync::mpsc::Sender<&'static str>,
    operation: std::sync::Weak<Mutex<Option<Session>>>,
    endpoint: watch::Sender<Option<proxy::Backend>>,
    status: Arc<RwLock<Status>>,
    monitor: Arc<RwLock<Option<connections::Controller>>>,
}

impl ConnectionWorker {
    #[cfg(windows)]
    async fn activate_system_proxy(&self, settings: &Settings) -> Result<(), &'static str> {
        if settings.connection_mode != "proxy" || !settings.system_proxy {
            return Ok(());
        }
        let operation = self.operation.upgrade().ok_or("not_connected")?;
        let mut guard = operation.lock().await;
        let session = guard
            .as_mut()
            .filter(|s| s.endpoint.same_channel(&self.endpoint))
            .ok_or("not_connected")?;
        if session.os_proxy.is_none() {
            session.os_proxy = Some(
                system_proxy::start(
                    session.port,
                    &settings.advanced.network.proxy_exclusions(),
                    self.proxy_failure.clone(),
                )
                .await?,
            );
        }
        Ok(())
    }

    async fn failed(&self, error: &'static str) {
        let Some(operation) = self.operation.upgrade() else {
            return;
        };
        let mut session = operation.lock().await;
        if !session
            .as_ref()
            .is_some_and(|s| s.endpoint.same_channel(&self.endpoint))
        {
            return;
        }
        // This worker is finishing itself. Release TUN, WinINet, route
        // targets and listeners before reporting a retryable failure.
        if let Some(mut failed) = session.take() {
            failed.worker.take();
            failed.stop().await;
        }
        *self.monitor.write().await = None;
        let mut current = self.status.write().await;
        current.state = "failed".into();
        current.error = Some(error.into());
        current.latency_ms = None;
        current.session_active = false;
        current.port = None;
        current.lan_port = None;
    }
}

// A stalled media session cannot be repaired by probing that same socket.
// Only retry startup, on the same room and with the original credentials.
fn room_start_retry(protocol: &str, error: &str) -> bool {
    match protocol {
        "bypass-telemost" => matches!(
            error,
            "connection_probe_failed"
                | "room_dns_failed"
                | "telemost_signal_failed"
                | "telemost_network_failed"
                | "telemost_media_failed"
        ),
        "bypass-bitrix" => matches!(
            error,
            "connection_probe_failed"
                | "room_dns_failed"
                | "bitrix_network_timeout"
                | "bitrix_network_failed"
                | "bitrix_signal_failed"
                | "bitrix_media_failed"
        ),
        _ => false,
    }
}

// Only diagnose the initial probe. A handshake at startup does not prove
// that an already-established tunnel is still responsive.
fn awg_startup_failure(
    error: &'static str,
    metrics: &std::collections::BTreeMap<String, u64>,
) -> &'static str {
    if error != "connection_probe_failed" {
        return error;
    }
    let seen = |name: &str| metrics.get(name).copied().unwrap_or_default() > 0;
    match metrics.get("awg_handshake") {
        Some(0) if !seen("dns_ready") => "awg_handshake_timeout",
        Some(1) if seen("dns_ready") => "awg_https_failed",
        Some(1) if seen("dns_failed") => "awg_dns_failed",
        _ => error,
    }
}

// Prefer a known stage over an opaque startup failure. A later successful
// lookup or an explicit provider rejection takes precedence over old counters.
fn room_failure(
    protocol: &str,
    error: &'static str,
    metrics: &std::collections::BTreeMap<String, u64>,
) -> &'static str {
    let seen = |name: &str| metrics.get(name).copied().unwrap_or(0) > 0;
    if !matches!(protocol, "bypass-telemost" | "bypass-bitrix")
        || !matches!(
            error,
            "transport_join_failed"
                | "connection_probe_failed"
                | "bitrix_network_failed"
                | "bitrix_network_timeout"
        )
    {
        return error;
    }
    if protocol == "bypass-telemost" && !seen("room_assigned") {
        if seen("room_rejected") {
            return "telemost_room_rejected";
        }
        if seen("room_waiting") {
            return "telemost_waiting";
        }
    }
    if seen("dns_failed") && !seen("dns_ready") {
        return "room_dns_failed";
    }
    if protocol == "bypass-telemost" {
        if (seen("room_network_failed") || seen("room_unavailable")) && !seen("room_assigned") {
            return "telemost_network_failed";
        }
        if seen("room_signal_failed") && !seen("room_signal_ready") {
            return "telemost_signal_failed";
        }
        if seen("room_media_failed") && !seen("room_track") {
            return "telemost_media_failed";
        }
    }
    error
}

async fn connection_loop(
    context: EngineContext,
    profiles: Vec<Profile>,
    settings: Settings,
    targets: std::collections::BTreeMap<String, Value>,
    worker: &ConnectionWorker,
) -> &'static str {
    let ConnectionWorker {
        status,
        monitor,
        endpoint,
        ..
    } = worker;
    let mut index = 0;
    let mut unsuccessful = 0;
    let mut retried_room = false;
    let mut restarted_xhttp = false;
    loop {
        let last_error;
        let profile = &profiles[index];
        let manual_room = profiles.len() == 1
            && !targets.contains_key(&profile.id)
            && matches!(
                profile.protocol.as_str(),
                "bypass-bitrix" | "bypass-telemost"
            );
        {
            let mut current = status.write().await;
            current.profile_id = Some(profile.id.clone());
            current.latency_ms = None;
            current.transport_metrics.clear();
        }
        Details::engine(profile).info("engine_starting");
        let xhttp =
            xhttp_startup::eligible(profile, profiles.len(), targets.contains_key(&profile.id));
        let local_deadline = tokio::time::Instant::now() + xhttp_startup::LOCAL_BUDGET;
        let start = start_routed(&context, profile, &settings, &targets);
        let started = if xhttp {
            tokio::time::timeout_at(local_deadline, start)
                .await
                .unwrap_or(Err("xhttp_listener_timeout"))
        } else {
            start.await
        };
        match started {
            Ok(mut engine) => {
                // Check the actual selected transport. Domain rules may send the
                // connectivity check direct, making a dead tunnel look healthy.
                let routed = routing::needed(&settings);
                let check = match (routed, engine.children.first()) {
                    (true, Some(transport)) => transport.endpoint.clone(),
                    _ => engine.endpoint.clone(),
                };
                let started_at = Instant::now();
                let ready = async {
                    if xhttp {
                        return xhttp_startup::check(
                            &mut engine,
                            &check,
                            &settings.test_url,
                            local_deadline,
                            restarted_xhttp,
                        )
                        .await;
                    }
                    Details::default().info("probe_started");
                    // Do not publish a half-started local router to TUN clients.
                    // It may still be downloading rules or loading a config.
                    engine.wait_for_listener().await?;
                    if routed && profile.engine == Engine::Bypass {
                        // The routing process starts before the conference. Avoid
                        // reporting failed HTTPS checks while its SOCKS port is closed.
                        loop {
                            engine.check_alive()?;
                            if tokio::net::TcpStream::connect((
                                std::net::Ipv4Addr::LOCALHOST,
                                check.port,
                            ))
                            .await
                            .is_ok()
                            {
                                break;
                            }
                            tokio::time::sleep(Duration::from_millis(100)).await;
                        }
                    }
                    #[cfg(target_os = "android")]
                    if profile.id == "sbp.android.local" {
                        // Local rules have no VPN exit. The local authenticated
                        // listener must work even when a remote probe URL is blocked.
                        loop {
                            engine.check_alive()?;
                            if proxy::open_authenticated(&check).await.is_ok() {
                                return Ok(started_at.elapsed().as_millis() as u64);
                            }
                            tokio::time::sleep(Duration::from_millis(100)).await;
                        }
                    }
                    // Only startup needs an independent path. Health checks,
                    // user tests and application traffic keep the normal login.
                    #[cfg(windows)]
                    let startup = if routed {
                        if let Some(transport) = engine.children.first_mut()
                            && transport.startup_probe.is_some()
                        {
                            // The router can be ready before the Xray listener.
                            transport.wait_for_listener().await?;
                            transport.startup_probe.take()
                        } else {
                            None
                        }
                    } else {
                        engine.startup_probe.take()
                    };
                    #[cfg(not(windows))]
                    let startup: Option<Endpoint> = None;
                    wait_for_probe(
                        &mut engine,
                        startup.as_ref().unwrap_or(&check),
                        &settings.test_url,
                        true,
                    )
                    .await
                };
                let multiple = settings.auto_switch && profiles.len() > 1;
                let budget = match profile.engine {
                    #[cfg(target_os = "android")]
                    Engine::SingBox if profile.id == "sbp.android.local" => Some(12),
                    Engine::Xray if multiple => Some(6),
                    Engine::AmneziaWg if multiple => Some(12),
                    Engine::Bypass if multiple => Some(35),
                    Engine::Bypass if manual_room => Some(23),
                    // Fail a manual connection promptly. WebRTC rooms and
                    // explicitly composed profiles need their longer startup.
                    Engine::Xray
                        if !matches!(profile.protocol.as_str(), "policy" | "chain" | "custom") =>
                    {
                        Some(12)
                    }
                    Engine::AmneziaWg => Some(18),
                    _ => None,
                };
                let result = if xhttp {
                    ready.await
                } else {
                    tokio::time::timeout(Duration::from_secs(budget.unwrap_or(40)), ready)
                        .await
                        .unwrap_or_else(|_| {
                            Details::probe(started_at.elapsed().as_millis() as u64, None)
                                .warn("probe_timeout");
                            Err("connection_probe_failed")
                        })
                };
                let metrics = engine.metrics.read().await.clone();
                let result = result.map_err(|error| {
                    if profile.engine == Engine::AmneziaWg {
                        awg_startup_failure(error, &metrics)
                    } else {
                        room_failure(&profile.protocol, error, &metrics)
                    }
                });
                status.write().await.transport_metrics = metrics;
                match result {
                    Ok(latency) => {
                        // Only the private authenticated endpoint is used to
                        // probe. Let applications in once HTTPS actually works,
                        // so queued DNS cannot saturate a room during startup.
                        endpoint.send_replace(Some(proxy::Backend {
                            endpoint: engine.endpoint.clone(),
                            probe: Some((profile.id.clone(), check.clone())),
                            registry: engine.registry.clone(),
                        }));
                        // Leave Windows on its existing proxy while the first
                        // usable transport is still being selected.
                        #[cfg(windows)]
                        if let Err(error) = worker.activate_system_proxy(&settings).await {
                            Details::connection(&settings).warn(error);
                            return error;
                        }
                        #[cfg(windows)]
                        if settings.connection_mode == "proxy" && settings.system_proxy {
                            Details::connection(&settings).info("system_proxy_activated");
                        }
                        unsuccessful = 0;
                        if let Some(c) = engine.controller.clone() {
                            *monitor.write().await = Some(c);
                        }
                        #[cfg(windows)]
                        let _zapret_guard = if routing::needed(&settings) {
                            zapret::watch(&settings, engine.controller.clone())
                        } else {
                            // windows_tun::Control owns the watcher while the adapter exists.
                            None
                        };
                        {
                            let mut current = status.write().await;
                            current.state = "connected".into();
                            current.error = None;
                            current.latency_ms =
                                (profile.id != "sbp.android.local").then_some(latency);
                        }
                        let failover = multiple
                            || (profile.protocol == "policy"
                                && profile.config["strategy"] == "fallback");
                        let mut health = Health::default();
                        loop {
                            tokio::time::sleep(Duration::from_secs(5)).await;
                            status.write().await.transport_metrics =
                                engine.metrics.read().await.clone();
                            if let Err(error) = engine.check_alive() {
                                last_error = error;
                                break;
                            }
                            #[cfg(target_os = "android")]
                            if profile.id == "sbp.android.local" {
                                continue;
                            }
                            let result = check_connection(&check, &settings.test_url, false).await;
                            let transition = health.update(result.is_ok(), failover);
                            status.write().await.latency_ms = result.as_ref().ok().map(|r| r.ms);
                            match transition {
                                HealthChange::Recovered => {
                                    Details::default().info("health_restored")
                                }
                                HealthChange::Degraded => {
                                    if let Err(failure) = result {
                                        failure.warn();
                                    }
                                    Details::default().warn("health_check_failed");
                                }
                                HealthChange::Failover => {
                                    last_error = "connection_probe_failed";
                                    break;
                                }
                                HealthChange::None => {}
                            }
                        }
                    }
                    Err(error) => {
                        if xhttp && !restarted_xhttp && error == "xhttp_restart_required" {
                            restarted_xhttp = true;
                            drop(engine);
                            Details::engine(profile).info("xhttp_restart");
                            tokio::time::sleep(xhttp_startup::RETRY_DELAY).await;
                            continue;
                        }
                        if manual_room
                            && !retried_room
                            && room_start_retry(&profile.protocol, error)
                        {
                            retried_room = true;
                            endpoint.send_replace(None);
                            drop(engine);
                            Details::engine(profile).warn(error);
                            Details::engine(profile).warn("room_start_retry");
                            tokio::time::sleep(Duration::from_secs(2)).await;
                            continue;
                        }
                        last_error = error;
                    }
                }
            }
            Err(error) => {
                last_error = error;
            }
        }
        if settings.connection_mode == "proxy" {
            *monitor.write().await = None;
        }
        diagnostics::record("runtime", last_error);
        endpoint.send_replace(None);
        unsuccessful += 1;
        if profile.protocol == "policy"
            && profile.config["strategy"] == "fallback"
            && unsuccessful == 1
        {
            let mut current = status.write().await;
            current.state = "switching".into();
            current.switches += 1;
            continue;
        }
        if !settings.auto_switch || unsuccessful >= profiles.len() {
            return last_error;
        }
        index = (index + 1) % profiles.len();
        let mut current = status.write().await;
        current.state = "switching".into();
        current.switches += 1;
    }
}

#[derive(Default)]
struct Health {
    failures: u32,
}
#[derive(Debug, PartialEq)]
enum HealthChange {
    None,
    Degraded,
    Recovered,
    Failover,
}
impl Health {
    fn update(&mut self, success: bool, can_switch: bool) -> HealthChange {
        if success {
            return if std::mem::take(&mut self.failures) > 0 {
                HealthChange::Recovered
            } else {
                HealthChange::None
            };
        }
        self.failures = self.failures.saturating_add(1);
        match self.failures {
            1 => HealthChange::Degraded,
            3.. if can_switch => HealthChange::Failover,
            _ => HealthChange::None,
        }
    }
}

async fn wait_healthy(engine: &mut EngineSession, url: &str) -> Result<u64, &'static str> {
    let endpoint = engine.endpoint.clone();
    wait_for_probe(engine, &endpoint, url, false).await
}
async fn wait_for_probe(
    engine: &mut EngineSession,
    check: &Endpoint,
    url: &str,
    log: bool,
) -> Result<u64, &'static str> {
    let deadline = Instant::now() + Duration::from_secs(40);
    let mut previous = None;
    while Instant::now() < deadline {
        engine.check_alive()?;
        match check_connection(check, url, log && previous.is_none()).await {
            Ok(reply) => {
                engine.check_alive()?;
                if log {
                    Details::probe(reply.ms, reply.status).info("probe_ok");
                }
                return Ok(reply.ms);
            }
            Err(error) => {
                if log && previous != Some((error.code, error.status)) {
                    error.warn();
                    previous = Some((error.code, error.status));
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(750)).await;
    }
    Err("connection_probe_failed")
}
#[derive(Debug)]
struct Probe {
    code: &'static str,
    ms: u64,
    status: Option<u16>,
    earlier_error: Option<&'static str>,
}
impl Probe {
    fn after(mut self, previous: &Self) -> Self {
        self.earlier_error = Some(previous.code);
        self
    }

    fn warn(&self) {
        Details::probe(self.ms, self.status).warn(self.code);
    }
}
fn alternate_url(url: &str) -> Option<&'static str> {
    // Only the built-in test is redundant. Never substitute user-defined tests.
    (url == "https://www.gstatic.com/generate_204")
        .then_some("https://cp.cloudflare.com/generate_204")
}
async fn check_connection(endpoint: &Endpoint, url: &str, log: bool) -> Result<Probe, Probe> {
    let Some(other) = alternate_url(url) else {
        return probe(endpoint, url).await;
    };
    // A slow origin must not use the whole connection budget. Race the
    // second HTTPS origin on the same transport, cancelling the loser.
    let first = probe(endpoint, url);
    tokio::pin!(first);
    tokio::select! {
        result=&mut first=>{
            match result {
                Ok(reply)=>return Ok(reply),
                Err(error)=>{
                    if log {
                        error.warn();
                        Details::default().info("probe_fallback");
                    }
                    return probe(endpoint,other).await.map_err(|e| e.after(&error));
                }
            }
        },
        _=tokio::time::sleep(Duration::from_millis(1500))=>{}
    }
    if log {
        Details::default().info("probe_fallback");
    }
    let second = probe(endpoint, other);
    tokio::pin!(second);
    tokio::select! {
        result=&mut first=>match result {
            Ok(reply)=>Ok(reply),
            Err(error)=>{
                if log {error.warn();}
                second.await.map_err(|e| e.after(&error))
            }
        },
        result=&mut second=>match result {
            Ok(reply)=>Ok(reply),
            Err(error)=>{
                if log {error.warn();}
                first.await.map_err(|e| e.after(&error))
            }
        }
    }
}
fn probe_error(e: &reqwest::Error) -> &'static str {
    if e.is_timeout() {
        return "probe_timeout";
    }
    let mut cause = std::error::Error::source(e);
    while let Some(error) = cause {
        if error.is::<rustls::Error>() {
            return "probe_tls_failed";
        }
        cause = error.source();
    }
    if e.is_connect() {
        "probe_connect_failed"
    } else {
        "probe_transport_failed"
    }
}
async fn probe(endpoint: &Endpoint, url: &str) -> Result<Probe, Probe> {
    let now = Instant::now();
    let result = async {
        let mut proxy = reqwest::Proxy::all(format!("socks5h://127.0.0.1:{}", endpoint.port))?;
        if !endpoint.username.is_empty() {
            proxy = proxy.basic_auth(&endpoint.username, &endpoint.password);
        }
        reqwest::Client::builder()
            .no_proxy()
            .proxy(proxy)
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(5))
            .build()?
            .get(url)
            .send()
            .await
    }
    .await;
    let ms = now.elapsed().as_millis() as u64;
    let response = result.map_err(|e| Probe {
        code: probe_error(&e),
        ms,
        status: None,
        earlier_error: None,
    })?;
    let status = Some(response.status().as_u16());
    if !response.status().is_success() {
        return Err(Probe {
            code: "probe_http_status",
            ms,
            status,
            earlier_error: None,
        });
    }
    Ok(Probe {
        code: "probe_ok",
        ms,
        status,
        earlier_error: None,
    })
}

#[cfg(test)]
mod health_tests {
    use super::*;
    #[test]
    fn manual_session_survives_failed_checks_and_reports_recovery_once() {
        let mut health = Health::default();
        assert_eq!(health.update(false, false), HealthChange::Degraded);
        for _ in 0..100 {
            assert_eq!(health.update(false, false), HealthChange::None);
        }
        assert_eq!(health.update(true, false), HealthChange::Recovered);
        assert_eq!(health.update(true, false), HealthChange::None);
    }
    #[test]
    fn only_explicit_failover_switches_after_consecutive_failures() {
        let mut health = Health::default();
        for success in [false, false, true, false, false] {
            assert_ne!(health.update(success, true), HealthChange::Failover);
        }
        assert_eq!(health.update(false, true), HealthChange::Failover);
        assert!(alternate_url("https://private.example/test").is_none());
        assert!(alternate_url(&Settings::default().test_url).is_some());
    }
}

fn vpn_settings_key(settings: &Settings) -> String {
    let a = &settings.advanced;
    json!({
        "port": settings.proxy_port,
        "rules": a.rules,
        "routing_mode": a.routing_mode,
        "default_route": a.default_route,
        "rule_sets": sbp_core::advanced::rule_sets(&a.rules, "transport"),
        "dns": settings.dns,
        "dns_mode": a.dns_mode,
        "dns_strategy": a.dns_strategy,
        "network": a.network,
        // A strategy is a launch option for Zapret, not an adapter setting.
        "zapret": [a.zapret.discord, a.zapret.youtube],
    })
    .to_string()
}

fn credential(len: usize) -> String {
    rand::thread_rng()
        .sample_iter(&Alphanumeric)
        .take(len)
        .map(char::from)
        .collect()
}

async fn start_routed(
    root: &EngineContext,
    profile: &Profile,
    settings: &Settings,
    targets: &std::collections::BTreeMap<String, Value>,
) -> Result<EngineSession, &'static str> {
    let mut child = if let Some(target) = targets.get(&profile.id) {
        // A profile pinned by an application rule can also become the primary
        // profile. Reuse its transport instead of starting a second AWG peer
        // with the same key (or another WebRTC room session).
        let mut shared = profile.clone();
        shared.protocol = "custom".into();
        shared.engine = Engine::SingBox;
        let mut outbound = target.clone();
        outbound["tag"] = json!("shared-profile");
        shared.config = json!({"outbounds":[outbound],"route":{"final":"shared-profile"}});
        start_leaf(root, &shared, settings, None, None).await?
    } else {
        start_composed(root, profile, settings, None, 0).await?
    };
    if !routing::needed(settings) {
        return Ok(child);
    }
    #[cfg(target_os = "android")]
    let mut local_proxy = if settings.advanced.routing_mode == "rules"
        && settings
            .advanced
            .services
            .rules
            .iter()
            .any(|r| !r.voice() && matches!(r.mode.as_str(), "auto" | "byedpi"))
    {
        mobile_services::start_local(&root.root).await
    } else {
        None
    };
    #[cfg(target_os = "android")]
    let local_port = local_proxy.as_ref().map(|(p, _)| *p);
    #[cfg(target_os = "android")]
    let local_targets = {
        let mut map = targets.clone();
        if let Some(port) = local_port {
            map.insert(
                "sbpm-byedpi".into(),
                json!({"type":"socks","server":"127.0.0.1","server_port":port,"version":"5"}),
            );
        }
        map
    };
    #[cfg(target_os = "android")]
    let targets = &local_targets;
    let (router, mut compiled) = routing::build(profile, settings, &child.endpoint, targets)?;
    if router.config["route"]["rule_set"]
        .as_array()
        .is_some_and(|s| !s.is_empty())
    {
        // sing-box fetches rule sets at startup. Wait for the inner SOCKS
        // listener first, especially when the transport has to join a room.
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            child.check_alive()?;
            if let Ok(socket) =
                tokio::net::TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, child.endpoint.port))
                    .await
            {
                child.readiness.note(&socket);
                break;
            }
            if Instant::now() >= deadline {
                return Err("connection_probe_failed");
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }
    let controller = connections::Controller::for_policy(&mut compiled).await?;
    #[cfg(any(test, target_os = "android"))]
    let controller = {
        let mut c = controller;
        #[cfg(target_os = "android")]
        {
            c.local_port = local_port;
        }
        if settings.advanced.routing_mode == "rules" {
            c.services = settings.advanced.services.rules.clone();
        }
        c
    };
    let mut session = start_leaf(root, &router, settings, None, Some(controller)).await?;
    #[cfg(target_os = "android")]
    {
        session._local_proxy = local_proxy.take().map(|(_, child)| child);
    }
    session.metrics = child.metrics.clone();
    session.children.push(child);
    Ok(session)
}

fn start_composed<'a>(
    root: &'a EngineContext,
    profile: &'a Profile,
    settings: &'a Settings,
    upstream: Option<&'a Endpoint>,
    depth: usize,
) -> std::pin::Pin<
    Box<dyn std::future::Future<Output = Result<EngineSession, &'static str>> + Send + 'a>,
> {
    Box::pin(async move {
        if depth > 8 {
            return Err("composition_cycle_or_too_large");
        }
        if !matches!(profile.protocol.as_str(), "chain" | "policy") {
            return start_leaf(root, profile, settings, upstream, None).await;
        }
        let members: Vec<Profile> =
            serde_json::from_value(profile.config["resolved_members"].clone())
                .map_err(|_| "invalid_composition_members")?;
        if members.is_empty() || members.len() > 32 {
            return Err("invalid_composition_members");
        }
        if profile.protocol == "chain" {
            let mut children: Vec<EngineSession> = Vec::new();
            for member in &members {
                let previous = children.last().map(|s| &s.endpoint).or(upstream);
                children.push(start_composed(root, member, settings, previous, depth + 1).await?);
            }
            let mut last = children.pop().ok_or("invalid_composition_members")?;
            last.children.extend(children);
            return Ok(last);
        }
        let strategy = profile.config["strategy"].as_str().unwrap_or("leastPing");
        if strategy == "fallback" {
            for member in &members {
                if let Ok(mut child) =
                    start_composed(root, member, settings, upstream, depth + 1).await
                    && tokio::time::timeout(
                        Duration::from_secs(12),
                        wait_healthy(&mut child, &settings.test_url),
                    )
                    .await
                    .is_ok_and(|r| r.is_ok())
                {
                    return Ok(child);
                }
            }
            return Err("no_available_profile");
        }
        let mut children = Vec::new();
        for member in &members {
            children.push(start_composed(root, member, settings, upstream, depth + 1).await?);
        }
        let tags: Vec<_> = (0..children.len()).map(|i| format!("member-{i}")).collect();
        let outbounds: Vec<_> = children
            .iter()
            .zip(&tags)
            .map(|(c, tag)| socks_outbound(&c.endpoint, tag))
            .collect();
        let mut config = json!({"outbounds":outbounds,"routing":{"rules":[{"type":"field","network":"tcp,udp","balancerTag":"policy"}],"balancers":[{"tag":"policy","selector":tags,"strategy":{"type":strategy,"settings":{"expected":1}}}]}});
        if strategy == "leastPing" {
            config["observatory"] = json!({"subjectSelector":tags,"probeURL":settings.test_url,"probeInterval":"10s","enableConcurrency":true});
        }
        if strategy == "leastLoad" {
            config["burstObservatory"] = json!({"subjectSelector":tags,"pingConfig":{"destination":settings.test_url,"interval":"30s","timeout":"5s","sampling":2}});
        }
        let mut aggregate = profile.clone();
        aggregate.protocol = "custom".into();
        aggregate.engine = Engine::Xray;
        aggregate.config = config;
        let mut session = start_leaf(root, &aggregate, settings, None, None).await?;
        session.balanced = true;
        session.children = children;
        Ok(session)
    })
}
fn socks_outbound(endpoint: &Endpoint, tag: &str) -> Value {
    json!({"tag":tag,"protocol":"socks","settings":{"servers":[{"address":"127.0.0.1","port":endpoint.port,"users":[{"user":endpoint.username,"pass":endpoint.password}]}]}})
}
fn awg_upstream(config: &mut Value, previous: &Endpoint) {
    // Older transports reject unknown AWG params. They must never silently
    // open a direct socket in a chain requested by the user.
    config["params"]["require_upstream"] = json!(true);
    config["awg_upstream"] = json!({
        "port": previous.port,
        "username": previous.username,
        "password": previous.password,
    });
}
async fn start_leaf(
    context: &EngineContext,
    profile: &Profile,
    settings: &Settings,
    upstream: Option<&Endpoint>,
    controller: Option<connections::Controller>,
) -> Result<EngineSession, &'static str> {
    let root = &context.root;
    let reserved = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
        .await
        .map_err(|_| "engine_port_failed")?;
    let endpoint = Endpoint {
        port: reserved
            .local_addr()
            .map_err(|_| "engine_port_failed")?
            .port(),
        username: credential(24),
        password: credential(48),
    };
    let filename = match profile.engine {
        Engine::Xray => "xray",
        Engine::SingBox => "sing-box",
        _ => "sbp-transport",
    };
    #[cfg(target_os = "android")]
    let binary = root.join(format!("lib{}.so", filename.replace('-', "_")));
    #[cfg(not(target_os = "android"))]
    let binary = root.join(format!("{filename}{}", std::env::consts::EXE_SUFFIX));
    if !binary.is_file() {
        return Err("engine_not_installed");
    }
    let mut config = engine_config(profile, settings, &endpoint)?;
    #[cfg(windows)]
    let startup_probe =
        if profile.engine == Engine::Xray && profile.protocol == "custom" && upstream.is_none() {
            windows_probe::install(&mut config, endpoint.port, &settings.test_url)
        } else {
            None
        };
    let mut router = None;
    if let Some(c) = &controller {
        config["experimental"] = c.config();
        // Only our generated proxy router emits local route decisions to a
        // private pipe. Transport engines retain their configured verbosity.
        if settings.advanced.network.log_level != "none" {
            // Rejected routes have no outbound, just a debug-level match.
            let rejects = config["route"]["rules"]
                .as_array()
                .is_some_and(|rules| rules.iter().any(|rule| rule["action"] == "reject"));
            let debug = rejects || settings.advanced.network.log_level == "debug";
            config["log"] = json!({"level":if debug {"debug"} else {"info"},"timestamp":false,"output":"stderr"});
            router = Some(traffic::Router::new(c.labels.clone(), profile.id.clone()));
        }
    }
    if let Some(upstream) = upstream {
        if profile.protocol == "custom" {
            return Err("custom_chain_hop_not_supported");
        }
        match profile.engine {
            Engine::Xray => {
                config["outbounds"][0]["streamSettings"]["sockopt"]["dialerProxy"] =
                    json!("sbp-upstream");
                config["outbounds"]
                    .as_array_mut()
                    .ok_or("engine_config_failed")?
                    .push(socks_outbound(upstream, "sbp-upstream"));
            }
            Engine::SingBox => {
                let key = if profile.protocol == "wireguard" {
                    "endpoints"
                } else {
                    "outbounds"
                };
                config[key][0]["detour"] = json!("sbp-upstream");
                if !config["outbounds"].is_array() {
                    config["outbounds"] = json!([]);
                }
                config["outbounds"].as_array_mut().unwrap().push(json!({"type":"socks","tag":"sbp-upstream","server":"127.0.0.1","server_port":upstream.port,"version":"5","username":upstream.username,"password":upstream.password}));
            }
            Engine::AmneziaWg => {
                // AWG opens the UDP association during device startup. The
                // previous process may still be starting its SOCKS listener.
                tokio::time::timeout(Duration::from_secs(30), async {
                    while proxy::open_authenticated(upstream).await.is_err() {
                        tokio::time::sleep(Duration::from_millis(100)).await;
                    }
                })
                .await
                .map_err(|_| "chain_upstream_unavailable")?;
                awg_upstream(&mut config, upstream);
            }
            Engine::Bypass => return Err("chain_hop_not_supported"),
        }
    }
    if cfg!(windows)
        && (settings.connection_mode == "vpn" || context.bootstrap.is_some())
        && matches!(profile.engine, Engine::AmneziaWg | Engine::Bypass)
    {
        config["bootstrap_dns"] = json!(settings.advanced.network.dns_bootstrap);
        if let Some(bootstrap) = &context.bootstrap {
            config["bootstrap"] = json!(bootstrap);
        }
    }
    let mut command = Command::new(binary);
    match profile.engine {
        Engine::Xray => {
            #[cfg(target_os = "android")]
            configure_xray_assets(&mut command)?;
            command.args(["run", "-config", "stdin:"]);
        }
        Engine::SingBox => {
            command.args(["run", "-c", "stdin"]);
            if router.is_some() {
                command.arg("--disable-color");
            }
        }
        _ => {}
    }
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    drop(reserved);
    let mut child = command.spawn().map_err(|_| "engine_start_failed")?;
    #[cfg(windows)]
    let job = windows_job::Job::attach(child.id().ok_or("engine_start_failed")?)?;
    let mut data = serde_json::to_vec(&config).map_err(|_| "engine_config_failed")?;
    data.push(b'\n');
    child
        .stdin
        .as_mut()
        .ok_or("engine_stdin_failed")?
        .write_all(&data)
        .await
        .map_err(|_| "engine_stdin_failed")?;
    if matches!(profile.engine, Engine::Xray | Engine::SingBox) {
        child.stdin.take();
    }
    let stderr = child.stderr.take().ok_or("engine_stdout_failed")?;
    let registry = router.as_ref().map(|r| r.registry.clone());
    let readiness = diagnostics::Readiness::default();
    let stderr_reader = tokio::spawn(diagnostics::read_engine_errors(
        stderr,
        filename.to_owned(),
        router,
        readiness.clone(),
    ));
    let stdout = child.stdout.take().ok_or("engine_stdout_failed")?;
    let metrics = Arc::new(RwLock::new(std::collections::BTreeMap::new()));
    let output_metrics = metrics.clone();
    let (error_tx, transport_error_rx) = watch::channel(None);
    let bypass = profile.engine == Engine::Bypass;
    let chained_awg = profile.engine == Engine::AmneziaWg && upstream.is_some();
    let stdout_readiness = readiness.clone();
    let reader = tokio::spawn(async move {
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if line.len() > 256 * 1024 {
                continue;
            }
            if !stdout_readiness.is_expected_close(filename, &line) {
                diagnostics::record(filename, &line);
            }
            if let Ok(value) = serde_json::from_str::<Value>(&line) {
                if let Some(values) = value["metrics"].as_object() {
                    *output_metrics.write().await = values
                        .iter()
                        .filter_map(|(key, value)| {
                            if key.len() <= 40
                                && key.bytes().all(|c| c.is_ascii_lowercase() || c == b'_')
                            {
                                value.as_u64().map(|n| (key.clone(), n))
                            } else {
                                None
                            }
                        })
                        .take(32)
                        .collect();
                }
                if (bypass || chained_awg)
                    && let Some(state) = value["state"].as_str()
                {
                    error_tx.send_if_modified(|current| {
                        let error = if chained_awg {
                            (state == "failed").then_some("awg_upstream_failed")
                        } else {
                            transport_error(state, value["error_code"].as_str())
                        };
                        let changed = *current != error;
                        *current = error;
                        changed
                    });
                }
            }
        }
    });
    Ok(EngineSession {
        #[cfg(target_os = "android")]
        _local_proxy: None,
        controller,
        registry,
        #[cfg(windows)]
        _job: job,
        children: Vec::new(),
        child,
        endpoint,
        #[cfg(windows)]
        startup_probe,
        readiness,
        _reader: Some(reader),
        _stderr: Some(stderr_reader),
        metrics,
        transport_error: transport_error_rx,
        balanced: false,
    })
}

fn engine_config(
    profile: &Profile,
    settings: &Settings,
    endpoint: &Endpoint,
) -> Result<Value, &'static str> {
    let mut base = base_config(profile, settings, endpoint)?;
    let n = &settings.advanced.network;
    match profile.engine {
        Engine::Xray => {
            base["log"] =
                json!({"loglevel":if n.log_level=="warn" {"warning"} else {&n.log_level}});
            if profile.protocol != "custom" {
                base["inbounds"][0]["sniffing"] = json!({"enabled":n.sniff,"destOverride":["http","tls","quic"],"routeOnly":true});
                for security in ["tlsSettings", "realitySettings"] {
                    if let Some(tls) = base["outbounds"][0]["streamSettings"].get_mut(security)
                        && tls.get("fingerprint").is_none()
                    {
                        tls["fingerprint"] = json!(if n.tls_fingerprint.is_empty() {
                            "chrome"
                        } else {
                            &n.tls_fingerprint
                        });
                    }
                }
            }
        }
        Engine::SingBox => {
            base["log"] = if n.log_level == "none" {
                json!({"disabled":true})
            } else {
                json!({"level":n.log_level,"timestamp":false})
            };
            if matches!(
                profile.protocol.as_str(),
                "vless" | "vmess" | "trojan" | "http" | "socks" | "anytls"
            ) && !n.tls_fingerprint.is_empty()
                && let Some(tls) = base["outbounds"][0].get_mut("tls")
                && tls.get("utls").is_none()
            {
                tls["utls"] = json!({"enabled":true,"fingerprint":n.tls_fingerprint});
            }
        }
        _ => {}
    }
    if profile.protocol == "custom" {
        Ok(base)
    } else {
        routing::template(base, settings, &profile.engine)
    }
}

#[cfg(test)]
mod settings_tests {
    use super::*;

    fn test_profile() -> Profile {
        sbp_core::profiles::import_link(
            "vless://11111111-1111-4111-8111-111111111111@example.test:443?security=tls",
        )
        .unwrap()
    }

    #[test]
    fn session_targets_skip_unused_profiles_before_limits_and_geo_downloads() {
        use sbp_core::{advanced::RouteRule, route_policy::Condition};

        let target = test_profile();
        let domain = RouteRule {
            action: "profile".into(),
            target: target.id.clone(),
            kind: "domain".into(),
            value: "example.test".into(),
            ..Default::default()
        };
        let app = RouteRule {
            action: "profile".into(),
            target: "unused".into(),
            conditions: vec![
                Condition {
                    kind: "process_name".into(),
                    values: vec!["browser.exe".into()],
                    ..Default::default()
                },
                Condition {
                    kind: "geoip".into(),
                    values: vec!["us".into()],
                    ..Default::default()
                },
            ],
            ..Default::default()
        };
        let mut base = Settings::default();
        base.advanced.rules = vec![app, domain.clone(), domain];
        for system in [false, true] {
            let mut settings = base.clone();
            settings.system_proxy = system;
            let mut unused = target.clone();
            unused.id = "unused".into();
            let mut supplied = vec![unused; 17];
            supplied.extend([target.clone(), target.clone()]);
            let selected = session_targets(&mut settings, supplied).unwrap();
            assert_eq!(selected.len(), 1);
            assert_eq!(selected[0].id, target.id);
            assert!(sbp_core::advanced::rule_sets(&settings.advanced.rules, "proxy").is_empty());
            assert_eq!(
                session_targets(&mut settings, Vec::new()).err(),
                Some("routing_target_not_found")
            );
        }
        for mode in ["global", "direct"] {
            let mut settings = base.clone();
            settings.advanced.routing_mode = mode.into();
            assert!(
                session_targets(&mut settings, vec![target.clone()])
                    .unwrap()
                    .is_empty()
            );
            assert!(settings.advanced.rules.iter().all(|r| r.disabled));
        }
        base.connection_mode = "vpn".into();
        let tun = session_targets(&mut base, vec![target]);
        if cfg!(windows) {
            assert_eq!(tun.err(), Some("routing_target_not_found"));
            assert!(base.advanced.rules.iter().all(|r| !r.disabled));
        } else {
            assert!(tun.unwrap().is_empty());
        }
    }

    #[test]
    fn awg_chain_uses_the_previous_socks_listener_only_for_explicit_chains() {
        let mut profile = test_profile();
        profile.engine = Engine::AmneziaWg;
        profile.protocol = "awg".into();
        profile.config = json!({"config":"test"});
        let local = Endpoint {
            port: 12000,
            username: "current".into(),
            password: "current".into(),
        };
        let previous = Endpoint {
            port: 12001,
            username: "previous".into(),
            password: "previous".into(),
        };
        let mut data = engine_config(&profile, &Settings::default(), &local).unwrap();
        assert!(data.get("awg_upstream").is_none());
        assert_eq!(data["params"], json!({"configuration":"test"}));
        awg_upstream(&mut data, &previous);
        assert_eq!(data["port"], local.port);
        assert_eq!(data["params"]["require_upstream"], true);
        assert_eq!(
            data["awg_upstream"],
            json!({"port":12001,"username":"previous","password":"previous"})
        );
    }

    #[test]
    fn geo_rules_download_over_the_selected_proxy_and_do_not_apply_in_global_mode() {
        let endpoint = Endpoint {
            port: 19347,
            username: "test".into(),
            password: "test".into(),
        };
        let mut settings = Settings::default();
        settings.advanced.block_ads = true;
        sbp_core::advanced::effective(&mut settings, None);
        let router = routing::profile(&test_profile(), &settings, &endpoint);
        assert_eq!(
            router.config["route"]["rule_set"][0]["download_detour"],
            "proxy"
        );
        settings.advanced.routing_mode = "global".into();
        let global = routing::profile(&test_profile(), &settings, &endpoint);
        assert_eq!(global.config["route"]["rule_set"], json!([]));
    }

    #[test]
    fn telemost_defaults_apply_to_existing_profiles_without_overwriting_explicit_values() {
        let endpoint = Endpoint {
            port: 19347,
            username: "test".into(),
            password: "test".into(),
        };
        let mut p = sbp_core::profiles::import_link(
            "sbp-bypass://telemost?url=https%3A%2F%2Fexample.invalid%2Froom",
        )
        .unwrap();
        let cfg = engine_config(&p, &Settings::default(), &endpoint).unwrap();
        assert_eq!(cfg["params"]["vp8Fps"], 24);
        assert_eq!(cfg["params"]["vp8Batch"], 30);
        assert!(p.config["params"].get("vp8Fps").is_none());
        p.config["params"]["vp8Fps"] = json!(15);
        p.config["params"]["displayName"] = json!("Guest");
        let custom = engine_config(&p, &Settings::default(), &endpoint).unwrap();
        assert_eq!(custom["params"]["vp8Fps"], 15);
        assert_eq!(custom["params"]["displayName"], "Guest");
    }

    #[test]
    fn awg_distinguishes_handshake_dns_and_https_only_with_evidence() {
        let mut metrics = std::collections::BTreeMap::new();
        let failed = "connection_probe_failed";
        assert_eq!(awg_startup_failure(failed, &metrics), failed);
        metrics.insert("dns_failed".into(), 1);
        assert_eq!(awg_startup_failure(failed, &metrics), failed);
        metrics.insert("awg_handshake".into(), 0);
        assert_eq!(
            awg_startup_failure(failed, &metrics),
            "awg_handshake_timeout"
        );
        metrics.insert("awg_handshake".into(), 1);
        assert_eq!(awg_startup_failure(failed, &metrics), "awg_dns_failed");
        metrics.insert("dns_ready".into(), 1);
        assert_eq!(awg_startup_failure(failed, &metrics), "awg_https_failed");
        assert_eq!(
            awg_startup_failure("engine_exited", &metrics),
            "engine_exited"
        );
    }

    #[test]
    fn room_failure_preserves_terminal_errors_and_distinguishes_dns() {
        let mut metrics = std::collections::BTreeMap::from([("dns_failed".into(), 1)]);
        let telemost = "bypass-telemost";
        assert_eq!(
            room_failure(telemost, "transport_join_failed", &metrics),
            "room_dns_failed"
        );
        assert!(room_start_retry(telemost, "room_dns_failed"));
        assert_eq!(
            room_failure("bypass-bitrix", "bitrix_call_ended", &metrics),
            "bitrix_call_ended"
        );
        metrics.insert("dns_ready".into(), 1);
        assert_eq!(
            room_failure(telemost, "connection_probe_failed", &metrics),
            "connection_probe_failed"
        );
        for (stage, code) in [
            ("room_waiting", "telemost_waiting"),
            ("room_rejected", "telemost_room_rejected"),
        ] {
            metrics.insert(stage.into(), 1);
            assert_eq!(
                room_failure(telemost, "transport_join_failed", &metrics),
                code
            );
            assert!(!room_start_retry(telemost, code));
        }
    }

    #[test]
    fn retries_only_transient_room_startup_failures() {
        assert!(room_start_retry(
            "bypass-telemost",
            "connection_probe_failed"
        ));
        assert!(room_start_retry("bypass-bitrix", "bitrix_signal_failed"));
        assert!(!room_start_retry("vless", "connection_probe_failed"));
        for error in [
            "bitrix_invalid_link",
            "bitrix_call_ended",
            "bitrix_call_inactive",
            "bitrix_guest_failed",
            "bitrix_room_assignment_failed",
            "bitrix_conference_unavailable",
            "transport_captcha_required",
            "transport_join_failed",
        ] {
            assert!(!room_start_retry("bypass-bitrix", error));
        }
    }

    #[test]
    fn room_state_does_not_replace_the_traffic_probe() {
        assert_eq!(
            transport_error("failed", Some("private")),
            Some("transport_join_failed")
        );
        for &code in BITRIX_ERRORS {
            assert_eq!(transport_error("failed", Some(code)), Some(code));
            assert_eq!(transport_error("reconnecting", Some(code)), None);
        }
        assert_eq!(
            transport_error("captcha", None),
            Some("transport_captcha_required")
        );
        for state in ["starting", "connected", "reconnecting"] {
            assert_eq!(transport_error(state, None), None);
        }
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn early_resume_failure_reaches_the_journal_without_replacing_a_session() {
        let runtime = Runtime::new(PathBuf::new());
        runtime
            .report_resume_failure("saved".into(), "routing_target_not_found".into())
            .await;
        let status = runtime.status().await;
        assert_eq!(status.state, "failed");
        assert_eq!(status.profile_id.as_deref(), Some("saved"));
        assert_eq!(status.error.as_deref(), Some("routing_target_not_found"));
        assert!(!status.session_active);
        assert!(status.port.is_none());

        *runtime.status.write().await = Status {
            state: "connecting".into(),
            profile_id: Some("manual".into()),
            session_active: true,
            ..Status::default()
        };
        runtime
            .report_resume_failure("saved".into(), "proxy_port_unavailable".into())
            .await;
        let status = runtime.status().await;
        assert_eq!(status.state, "connecting");
        assert_eq!(status.profile_id.as_deref(), Some("manual"));
        assert!(status.error.is_none());
    }

    #[tokio::test]
    async fn manual_checks_reuse_active_endpoint_and_never_rejoin_a_member() {
        let empty = tempfile::tempdir().unwrap();
        let runtime = Runtime::new(empty.path().into());
        let mut active = test_profile();
        active.engine = Engine::AmneziaWg;
        active.protocol = "amneziawg".into();
        active.config = json!({"config": "PrivateKey=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=\nPublicKey=AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE="});
        let mut copy = active.clone();
        copy.id = "clone".into();
        let mut policy = test_profile();
        policy.protocol = "policy".into();
        // editor::resolve supplies complete members, including the first
        // hop and protocol that the Windows route check must validate.
        policy.config = json!({"resolved_members":[active]});
        let listener = bind_proxy(0).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let endpoint = Endpoint {
            port,
            username: "test".into(),
            password: "test".into(),
        };
        let backend = proxy::Backend {
            endpoint: Endpoint {
                port: 0,
                ..endpoint.clone()
            },
            registry: None,
            probe: Some((active.id.clone(), endpoint)),
        };
        *runtime.operation.lock().await = Some(Session {
            profile_ids: HashSet::from([active.id.clone()]),
            awg_peers: awg_identity::session(std::slice::from_ref(&active), &[]).unwrap(),
            targets: vec![],
            worker: None,
            listener: tokio::spawn(async {}),
            lan_listener: None,
            endpoint: watch::channel(Some(backend)).0,
            vpn: None,
            port,
            lan_port: None,
            vpn_settings: String::new(),
            #[cfg(windows)]
            os_proxy: None,
        });
        let settings = Settings {
            test_url: "https://example.invalid/".into(),
            ..Settings::default()
        };
        for kind in ["delay", "speed"] {
            let duplicate = runtime.test_profile(&copy, &settings, kind).await;
            assert_eq!(duplicate.error.as_deref(), Some("profile_test_in_use"));
            let blocked = runtime.test_profile(&policy, &settings, kind).await;
            assert_eq!(blocked.error.as_deref(), Some("profile_test_in_use"));
            // Close the socket without a SOCKS reply. Reaching it proves the
            // test used the transport, not a new binary or the public router.
            let probe = runtime.test_profile(&active, &settings, kind);
            let (result, ()) = tokio::time::timeout(Duration::from_secs(3), async {
                tokio::join!(probe, async { drop(listener.accept().await.unwrap()) })
            })
            .await
            .unwrap();
            assert_eq!(result.error.as_deref(), Some("profile_test_no_response"));
            assert!(runtime.uses_profile(&active.id).await);
        }
        runtime.disconnect().await;
    }

    #[test]
    fn session_tracks_nested_members_and_fallbacks() {
        let mut policy = test_profile();
        policy.protocol = "policy".into();
        policy.config = json!({"resolved_members":[
            {"id":"chain","config":{"resolved_members":[{"id":"leaf","config":{}}]}}
        ]});
        let fallback = test_profile();
        let target = test_profile();
        let ids = session_profiles([&policy, &fallback, &target].into_iter());
        assert_eq!(
            ids,
            HashSet::from([
                policy.id,
                fallback.id,
                target.id,
                "chain".to_owned(),
                "leaf".to_owned()
            ])
        );
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn automatic_modes_reserve_a_free_port_and_reuse_it_when_switching() {
        let external = bind_proxy(0).await.unwrap();
        let occupied = external.local_addr().unwrap().port();
        for mode in ["vpn", "proxy"] {
            let mut settings = Settings {
                proxy_port: occupied,
                connection_mode: mode.into(),
                system_proxy: mode == "proxy",
                ..Settings::default()
            };
            let reserved = reserve_proxy(&mut settings, None, None, None)
                .await
                .unwrap()
                .unwrap();
            let actual = reserved.local_addr().unwrap().port();
            assert_ne!(actual, occupied);
            assert_eq!(settings.proxy_port, actual);
            settings.proxy_port = occupied;
            assert!(
                reserve_proxy(&mut settings, Some(actual), None, None)
                    .await
                    .unwrap()
                    .is_none()
            );
            assert_eq!(settings.proxy_port, actual);
        }
    }

    #[tokio::test]
    async fn failed_worker_releases_proxy_before_retry() {
        let empty = tempfile::tempdir().unwrap();
        let runtime = Runtime::new(empty.path().into());
        let port = bind_proxy(0).await.unwrap().local_addr().unwrap().port();
        let settings = Settings {
            proxy_port: port,
            ..Settings::default()
        };
        let profile = test_profile();
        for _ in 0..2 {
            runtime
                .connect(vec![profile.clone()], settings.clone())
                .await
                .unwrap();
            tokio::time::timeout(Duration::from_secs(3), async {
                loop {
                    let status = runtime.status().await;
                    if status.state == "failed" {
                        assert_eq!(status.error.as_deref(), Some("engine_not_installed"));
                        assert!(!status.session_active);
                        assert_eq!(status.port, None);
                        assert!(!runtime.uses_profile(&profile.id).await);
                        break;
                    }
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
            assert!(bind_proxy(port).await.is_ok());
        }
    }

    #[tokio::test]
    async fn manual_proxy_rejects_an_occupied_port_before_switching() {
        let external = bind_proxy(0).await.unwrap();
        let mut settings = Settings {
            proxy_port: external.local_addr().unwrap().port(),
            ..Settings::default()
        };
        let previous = bind_proxy(0).await.unwrap();
        let port = previous.local_addr().unwrap().port();
        assert_eq!(
            reserve_proxy(&mut settings, Some(port), None, None)
                .await
                .unwrap_err(),
            "proxy_port_unavailable"
        );
        assert_eq!(settings.proxy_port, external.local_addr().unwrap().port());
    }

    #[test]
    fn default_fingerprint_does_not_override_explicit_profile_values() {
        let endpoint = Endpoint {
            port: 19347,
            username: "test".into(),
            password: "test".into(),
        };
        let mut settings = Settings::default();
        settings.advanced.network.tls_fingerprint = "firefox".into();
        settings.advanced.network.sniff = false;
        settings.advanced.network.log_level = "none".into();
        for (suffix, expected) in [("", "firefox"), ("&fp=edge", "edge")] {
            let profile = sbp_core::profiles::import(&format!(
                "vless://11111111-1111-4111-8111-111111111111@example.test:443?security=tls{suffix}"
            ))
            .unwrap()
            .remove(0);
            let config = engine_config(&profile, &settings, &endpoint).unwrap();
            assert_eq!(
                config["outbounds"][0]["streamSettings"]["tlsSettings"]["fingerprint"],
                expected
            );
            assert_eq!(config["inbounds"][0]["sniffing"]["enabled"], false);
            assert_eq!(config["log"]["loglevel"], "none");
        }
        settings.advanced.network.tls_fingerprint.clear();
        let profile = sbp_core::profiles::import(
            "vless://11111111-1111-4111-8111-111111111111@example.test:443?security=tls",
        )
        .unwrap()
        .remove(0);
        let config = engine_config(&profile, &settings, &endpoint).unwrap();
        assert_eq!(
            config["outbounds"][0]["streamSettings"]["tlsSettings"]["fingerprint"],
            "chrome"
        );
    }
}
fn base_config(
    profile: &Profile,
    settings: &Settings,
    endpoint: &Endpoint,
) -> Result<Value, &'static str> {
    if profile.protocol == "custom" {
        let mut config = profile.config.clone();
        if !["outbounds", "endpoints"]
            .iter()
            .any(|key| config[key].as_array().is_some_and(|a| !a.is_empty()))
        {
            return Err("missing_outbounds");
        }
        let inlet = config["inbounds"][0]["tag"]
            .as_str()
            .unwrap_or("local")
            .to_owned();
        // SBP owns the local listener and VPN interface. Preserve user routing,
        // DNS and outbounds, replace external listeners with an authenticated inlet.
        match profile.engine {
            Engine::Xray => {
                config["inbounds"] = json!([{"tag":inlet,"listen":"127.0.0.1","port":endpoint.port,"protocol":"socks","settings":{"auth":"password","accounts":[{"user":endpoint.username,"pass":endpoint.password}],"udp":true}}]);
                config["log"] = json!({"loglevel":"warning"});
                for key in ["api", "metrics", "reverse"] {
                    config.as_object_mut().ok_or("invalid_json")?.remove(key);
                }
            }
            Engine::SingBox => {
                config["inbounds"] = json!([{"tag":inlet,"type":"socks","listen":"127.0.0.1","listen_port":endpoint.port,"users":[{"username":endpoint.username,"password":endpoint.password}]}]);
                config["log"] = json!({"level":"warn","timestamp":false});
                for key in ["experimental", "services"] {
                    config.as_object_mut().ok_or("invalid_json")?.remove(key);
                }
            }
            _ => return Err("unknown_config_engine"),
        }
        return Ok(config);
    }
    match profile.engine {
        Engine::Xray => {
            let mut outbound = profile.config.clone();
            outbound["tag"] = json!("proxy");
            Ok(
                json!({"log":{"loglevel":"warning"},"dns":{"servers":settings.dns},"inbounds":[{"tag":"local","listen":"127.0.0.1","port":endpoint.port,"protocol":"socks","settings":{"auth":"password","accounts":[{"user":endpoint.username,"pass":endpoint.password}],"udp":true}}],"outbounds":[outbound]}),
            )
        }
        Engine::SingBox => {
            let mut outbound = profile.config.clone();
            outbound["tag"] = json!("proxy");
            let mut config = json!({"log":{"level":"warn","timestamp":false},"inbounds":[{"type":"socks","listen":"127.0.0.1","listen_port":endpoint.port,"users":[{"username":endpoint.username,"password":endpoint.password}]}],"route":{"final":"proxy"}});
            if profile.protocol == "wireguard" {
                config["endpoints"] = json!([outbound]);
            } else {
                config["outbounds"] = json!([outbound]);
            }
            Ok(config)
        }
        Engine::AmneziaWg => Ok(
            json!({"provider":"amneziawg","params":{"configuration":profile.config["config"]},"port":endpoint.port,"username":endpoint.username,"password":endpoint.password}),
        ),
        Engine::Bypass => {
            let mut params = profile.config["params"].clone();
            if profile.config["provider"] == "telemost" {
                let values = params.as_object_mut().ok_or("engine_config_failed")?;
                values.entry("vp8Fps").or_insert(json!(24));
                values.entry("vp8Batch").or_insert(json!(30));
                values.entry("displayName").or_insert(json!("SBP App"));
            }
            Ok(
                json!({"provider":profile.config["provider"],"params":params,"port":endpoint.port,"username":endpoint.username,"password":endpoint.password}),
            )
        }
    }
}

#[cfg(windows)]
fn windows_policy(
    settings: &Settings,
    targets: &std::collections::BTreeMap<String, Value>,
) -> Result<sbp_core::route_policy::Compiled, &'static str> {
    let mut outputs = targets.clone();
    outputs.insert("proxy".into(),json!({"type":"socks","server":"127.0.0.1","server_port":settings.proxy_port,"version":"5"}));
    outputs.insert(
        "direct".into(),
        json!({"type":"direct","domain_resolver":"direct-dns"}),
    );
    let mut policy = sbp_core::route_policy::compile(
        if settings.advanced.routing_mode == "rules" {
            &settings.advanced.rules
        } else {
            &[]
        },
        &outputs,
        true,
    )?;
    zapret::append_routes(settings, &mut policy);
    Ok(policy)
}
