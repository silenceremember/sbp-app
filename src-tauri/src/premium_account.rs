//! Premium account on Windows and Android. Device profiles and the subscription key have separate
//! lifecycles. The key stays out of account views, portable JSON, backups and logs.
//! Sharing requires an explicit confirmation in a native Windows dialog.
pub(super) mod checks;
mod gateway_cache;
#[cfg(windows)]
pub(super) mod share;
use crate::AppState;
#[cfg(windows)]
use crate::premium;
#[cfg(test)]
use base64::{Engine as _, engine::general_purpose::STANDARD};
use sbp_core::{
    profiles::{
        PremiumCountry, PremiumKey, Profile, premium_awg_config, premium_key, premium_key_expiry,
        premium_vless_profile,
    },
    storage::{Library, LibraryView},
};
use sbp_runtime::subscriptions::bundle::premium_device_config;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashSet},
    fs,
    io::Write,
    path::{Path, PathBuf},
    process::Stdio,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager, State};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
    sync::Mutex,
};
use uuid::Uuid;
use zeroize::{ZeroizeOnDrop, Zeroizing};

const STORAGE: &str = "premium_storage";
const INVALID: &str = "premium_response";
const MISSING: &str = "premium_no_account";
const CHANGED: &str = "premium_changed";
const CACHE_TTL: Duration = Duration::from_secs(60);
const NETWORK_RETRY: Duration = Duration::from_secs(20);
const MAX_KEY: usize = 512 * 1024;
type Result<T> = std::result::Result<T, &'static str>;

// Public RSA encryption key in the signed AmneziaVPN 5.1.1.10 release.
// Confirmed by decrypting the official public v1/services catalog via libagw.
// The recipient cannot be overridden by subscriptions or process environment.
const GATEWAY_PUBLIC_KEY: &str = include_str!("amnezia-gateway-public.pem");

#[derive(Serialize, Deserialize, ZeroizeOnDrop)]
struct Record {
    key: String,
    installation: String,
    #[serde(default)]
    profile_id: String,
    #[serde(default)]
    profile_digest: String,
    // Stable target key. A bare country is the original AWG format.
    #[serde(default)]
    country: String,
    #[serde(default)]
    expires: Option<i64>,
}

// The account and the cached gateway routes always stay on the device.
// In particular, the Windows portable settings exception must not apply here.
struct ProtectedFile {
    path: PathBuf,
    #[cfg(target_os = "android")]
    app: AppHandle,
}

impl ProtectedFile {
    fn transform(&self, data: &[u8], decrypt: bool) -> Result<Vec<u8>> {
        #[cfg(windows)]
        let value = crate::protection::windows::transform(data, decrypt);
        #[cfg(target_os = "android")]
        let value = self
            .app
            .state::<tauri_plugin_sbp_platform::Platform<tauri::Wry>>()
            .protect(data, decrypt);
        value.map_err(|_| STORAGE)
    }

    fn routes(mut self) -> Self {
        self.path.set_extension("routes");
        self
    }
}

impl Record {
    fn new() -> Self {
        Self {
            key: String::new(),
            installation: Uuid::new_v4().to_string(),
            profile_id: String::new(),
            profile_digest: String::new(),
            country: String::new(),
            expires: None,
        }
    }

    fn location(app: &AppHandle) -> Result<ProtectedFile> {
        #[cfg(target_os = "android")]
        {
            let state = app.state::<AppState>();
            let root = state.path.parent().ok_or(STORAGE)?;
            Ok(ProtectedFile {
                path: root.join("no_backup").join("premium.bin"),
                app: app.clone(),
            })
        }
        #[cfg(windows)]
        {
            let root = app.path().app_local_data_dir().map_err(|_| STORAGE)?;
            // A portable USB stick must not transport the account or its device ID.
            let name = match crate::portable::launcher() {
                Some(path) => format!(
                    "premium-{:x}.bin",
                    Sha256::digest(path.to_string_lossy().as_bytes())
                ),
                None => "premium.bin".to_owned(),
            };
            Ok(ProtectedFile {
                path: root.join(name),
            })
        }
    }

    fn read(file: &ProtectedFile) -> Result<Self> {
        let path = &file.path;
        match fs::symlink_metadata(path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Self::new()),
            Ok(m) if m.is_file() && m.len() <= (MAX_KEY * 2) as u64 => {}
            _ => return Err(STORAGE),
        }
        let bytes = fs::read(path).map_err(|_| STORAGE)?;
        let plain = Zeroizing::new(file.transform(&bytes, true)?);
        let value: Self = serde_json::from_slice(&plain).map_err(|_| STORAGE)?;
        if Uuid::parse_str(&value.installation).is_err() || value.key.len() > MAX_KEY {
            return Err(STORAGE);
        }
        Ok(value)
    }

    fn write(&self, file: &ProtectedFile) -> Result<()> {
        let path = &file.path;
        let dir = path.parent().ok_or(STORAGE)?;
        fs::create_dir_all(dir).map_err(|_| STORAGE)?;
        let plain = Zeroizing::new(serde_json::to_vec(self).map_err(|_| STORAGE)?);
        let bytes = file.transform(&plain, false)?;
        let mut temp = tempfile::NamedTempFile::new_in(dir).map_err(|_| STORAGE)?;
        temp.write_all(&bytes)
            .and_then(|_| temp.as_file().sync_all())
            .map_err(|_| STORAGE)?;
        temp.persist(path).map_err(|_| STORAGE)?;
        Ok(())
    }

    fn invalidate_grant(&mut self, file: &ProtectedFile) -> Result<()> {
        if !self.profile_id.is_empty() && self.expires != Some(0) {
            self.expires = Some(0);
            self.write(file)?;
        }
        Ok(())
    }

    fn credentials(&self) -> Result<PremiumKey> {
        if self.key.is_empty() {
            return Err(MISSING);
        }
        premium_key(&self.key)
    }
}

#[cfg(windows)]
pub(super) fn account_login(app: &AppHandle) -> Result<Zeroizing<String>> {
    let mut record = Record::read(&Record::location(app)?)?;
    record.credentials()?;
    Ok(Zeroizing::new(std::mem::take(&mut record.key)))
}

#[derive(Clone, Serialize)]
struct Country {
    code: String,
    name: String,
    protocols: Vec<String>,
}

// Provider codes cannot contain a colon. Never pass the UI suffix to the API.
fn split_target(target: &str) -> (&str, &'static str) {
    match target.strip_suffix(":vless") {
        Some(code) => (code, "vless"),
        None => (target, "awg"),
    }
}

struct SelectedCountry {
    code: String,
    name: String,
}

fn countries(items: &[PremiumCountry], secret: &str) -> Vec<Country> {
    let mut seen = HashSet::new();
    items
        .iter()
        .filter(|item| {
            code_ok(&item.code)
                && item.code != secret
                && seen.insert(item.code.to_ascii_lowercase())
        })
        .map(|item| {
            let name = label(&item.name, secret, 128)
                .filter(|n| !n.is_empty())
                .unwrap_or_else(|| item.code.clone());
            Country {
                code: item.code.clone(),
                name,
                protocols: item
                    .protocols
                    .iter()
                    .filter(|p| code_ok(p) && p.as_str() != secret)
                    .take(32)
                    .cloned()
                    .collect(),
            }
        })
        .collect()
}

fn label(value: &str, secret: &str, max: usize) -> Option<String> {
    let value = value.trim();
    (!value.contains("://")
        && !value.contains(secret)
        && value.len() <= max
        && !value
            .chars()
            .any(|c| c.is_control() || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')))
    .then(|| value.to_owned())
}
fn code_ok(code: &str) -> bool {
    (1..=64).contains(&code.len())
        && code
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}

#[derive(Clone, Serialize)]
struct Device {
    id: String,
    name: String,
    location: String,
    last_seen: String,
    current: bool,
    file: bool,
}

#[derive(Default, Clone, Serialize)]
pub struct Status {
    saved: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    cache_id: Option<String>,
    native: bool,
    countries: Vec<Country>,
    devices: Vec<Device>,
    #[serde(skip_serializing_if = "Option::is_none")]
    profile_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    country: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    protocol: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    active: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    limit: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    expires: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    issue: Option<&'static str>,
}

impl Status {
    // The local library can change independently of the cached account.
    // A user-edited profile must remain visible as an ordinary profile.
    fn link_profile(&mut self, lib: &Library, record: &Record) {
        if managed_index(lib, record).is_some() {
            self.profile_id = Some(record.profile_id.clone());
            let (country, protocol) = split_target(&record.country);
            self.country = (!country.is_empty()).then(|| country.to_owned());
            self.protocol = (!country.is_empty()).then_some(protocol);
        }
    }
}

#[derive(PartialEq, Eq)]
struct Target {
    uuid: Option<String>,
    code: String,
    // Never expose provider identifiers to the UI. File revocation is keyed
    // by country, so use the last issue metadata to catch a replaced grant.
    file_revision: Option<[u8; 32]>,
}
#[derive(Default)]
struct Account {
    view: Status,
    targets: BTreeMap<String, Target>,
    fingerprint: [u8; 32],
    checked_at: Option<Instant>,
    // A transient failure must never undo a confirmed rejection or revocation.
    blocked: Option<&'static str>,
}
#[derive(Default)]
// Serialize gateway operations separately so a status lookup can release the
// snapshot lock while an offline reconnect checks the existing device grant.
pub struct Session(Mutex<Account>, Mutex<()>);

#[derive(Deserialize, Default)]
#[serde(default)]
struct AccountReply {
    available_countries: Option<Vec<PremiumCountry>>,
    issued_configs: Vec<Issued>,
    active_device_count: Option<u32>,
    max_device_count: Option<u32>,
    subscription_end_date: String,
}
#[derive(Deserialize, Default)]
#[serde(default)]
struct Issued {
    source_type: String,
    installation_uuid: String,
    os_version: String,
    server_country_code: String,
    server_country_name: String,
    last_downloaded: String,
    worker_last_updated: String,
}

impl Account {
    fn offline(key: &PremiumKey, issue: &'static str) -> Self {
        Self {
            view: Status {
                saved: true,
                countries: countries(&key.countries, &key.api_key),
                issue: Some(issue),
                ..Status::default()
            },
            fingerprint: Sha256::digest(key.api_key.as_bytes()).into(),
            checked_at: Some(Instant::now()),
            blocked: match issue {
                "premium_auth"
                | "premium_expired"
                | "premium_verification"
                | "premium_rejected" => Some(issue),
                _ => None,
            },
            ..Self::default()
        }
    }

    fn checked(key: &PremiumKey, installation: &str, reply: AccountReply) -> Result<Self> {
        if reply.issued_configs.len() > 1024
            || reply
                .available_countries
                .as_ref()
                .is_some_and(|c| c.len() > 1024)
            || (reply.issued_configs.is_empty()
                && reply.available_countries.is_none()
                && reply.max_device_count.is_none()
                && reply.active_device_count.is_none())
        {
            return Err(INVALID);
        }
        let secret = &key.api_key;
        let mut targets = BTreeMap::new();
        let mut seen = HashSet::new();
        let mut devices = vec![];
        let locations = countries(
            reply
                .available_countries
                .as_deref()
                .unwrap_or(&key.countries),
            secret,
        );
        let mut files = HashSet::new();
        let issued = reply.issued_configs.len();
        for item in reply.issued_configs {
            let code = item.server_country_code;
            if !code_ok(&code) || code.contains(secret) {
                continue;
            }
            let location = locations
                .iter()
                .find(|c| c.code.eq_ignore_ascii_case(&code));
            let uuid = match item.source_type.as_str() {
                "gateway_account" => {
                    let Ok(id) = Uuid::parse_str(&item.installation_uuid) else {
                        continue;
                    };
                    if id.is_nil() || !seen.insert(id) {
                        continue;
                    }
                    Some(id.to_string())
                }
                "country_config" => {
                    if !files.insert(code.to_ascii_lowercase()) {
                        continue;
                    }
                    None
                }
                _ => continue,
            };
            let file = uuid.is_none();
            let country = if let Some(country) = location {
                country.name.clone()
            } else {
                code.clone()
            };
            // Only opaque identifiers leave the native process. A revocation
            // must belong to this exact account response and type of grant.
            let id = Uuid::new_v4().to_string();
            devices.push(Device {
                id: id.clone(),
                name: if file {
                    "Файл AmneziaWG".into()
                } else {
                    label(&item.os_version, secret, 128)
                        .filter(|s| !s.is_empty())
                        .unwrap_or_else(|| "Устройство".to_owned())
                },
                location: label(&item.server_country_name, secret, 128)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(country),
                last_seen: label(&item.last_downloaded, secret, 48)
                    .filter(|s| !s.is_empty())
                    .or_else(|| label(&item.worker_last_updated, secret, 48))
                    .unwrap_or_default(),
                current: uuid.as_deref() == Some(installation),
                file,
            });
            let file_revision = file.then(|| {
                let mut hash = Sha256::new();
                hash.update(item.installation_uuid.as_bytes());
                hash.update([0]);
                hash.update(item.last_downloaded.as_bytes());
                if item.last_downloaded.is_empty() {
                    hash.update(item.worker_last_updated.as_bytes());
                }
                hash.finalize().into()
            });
            targets.insert(
                id,
                Target {
                    uuid,
                    code,
                    file_revision,
                },
            );
        }
        // A missing or partially parsed device list cannot prove revocation.
        // account_data sets the count to zero for an explicitly empty list.
        let complete = reply.active_device_count == Some(0)
            || (issued > 0
                && issued == devices.len()
                && reply
                    .active_device_count
                    .is_none_or(|n| n as usize == issued));
        let inactive = complete && !devices.iter().any(|d| d.current);
        Ok(Self {
            view: Status {
                saved: true,
                native: true,
                countries: locations,
                devices,
                active: reply.active_device_count,
                limit: reply.max_device_count,
                expires: label(&reply.subscription_end_date, secret, 48).filter(|s| !s.is_empty()),
                ..Status::default()
            },
            targets,
            fingerprint: Sha256::digest(key.api_key.as_bytes()).into(),
            checked_at: Some(Instant::now()),
            blocked: inactive.then_some("premium_inactive"),
        })
    }

    fn same_account(&self, key: &PremiumKey) -> bool {
        self.fingerprint == <[u8; 32]>::from(Sha256::digest(key.api_key.as_bytes()))
    }

    fn verify(&self, key: &PremiumKey) -> Result<()> {
        if !self.view.native || !self.same_account(key) {
            return Err(CHANGED);
        }
        Ok(())
    }

    fn fresh(&self) -> bool {
        self.view.native && self.checked_at.is_some_and(|t| t.elapsed() < CACHE_TTL)
    }

    fn recent_network_error(&self) -> Option<&'static str> {
        self.view.issue.filter(|error| {
            matches!(*error, "premium_timeout" | "premium_network")
                && self.checked_at.is_some_and(|t| t.elapsed() < NETWORK_RETRY)
        })
    }

    fn remember(&mut self, mut update: Account) {
        if self.fingerprint == update.fingerprint {
            if !update.view.native {
                update.blocked = update.blocked.or(self.blocked);
                if !self.view.countries.is_empty() {
                    update.view.countries = std::mem::take(&mut self.view.countries);
                }
            } else if self.blocked == Some("premium_inactive")
                && !update.view.devices.iter().any(|d| d.current)
            {
                update.blocked = self.blocked;
            }
        }
        *self = update;
    }

    fn check_saved(&self, key: &PremiumKey, record: &Record) -> Result<bool> {
        if record.country.is_empty() {
            return Err("premium_inactive");
        }
        if self.view.saved {
            if !self.same_account(key) {
                return Err(CHANGED);
            }
            if let Some(error) = self.blocked {
                return Err(error);
            }
        }
        // Legacy device keys may not advertise an expiry.
        Ok(record.expires.is_none_or(|end| end > now()))
    }

    async fn ensure_current(
        &mut self,
        app: &AppHandle,
        record: &Record,
        key: &PremiumKey,
    ) -> Result<()> {
        if !self.same_account(key) || (!self.fresh() && self.recent_network_error().is_none()) {
            self.remember(lookup(app, record, key).await);
        }
        self.view.issue.map_or(Ok(()), Err)
    }

    fn grant_result<T>(&mut self, key: &PremiumKey, result: Result<T>) -> Result<T> {
        match result {
            Ok(_) => {
                self.checked_at = None;
                self.blocked = None;
            }
            Err(
                error @ ("premium_auth"
                | "premium_expired"
                | "premium_verification"
                | "premium_rejected"
                | "premium_timeout"
                | "premium_network"),
            ) => {
                self.remember(Self::offline(key, error));
            }
            Err(_) => self.checked_at = None,
        }
        result
    }

    fn status(&self, app: &AppHandle, record: &Record) -> Result<Status> {
        let mut status = self.view.clone();
        // Keep latency history separate across accounts without exposing a stable global account ID.
        let mut scope = Sha256::new();
        scope.update(b"sbp/measurements/v1");
        scope.update(record.installation.as_bytes());
        scope.update(self.fingerprint);
        status.cache_id = Some(format!("{:x}", scope.finalize()));
        if !record.profile_id.is_empty() {
            let state = app.state::<AppState>();
            let guard = state.store.lock().map_err(|_| "state_unavailable")?;
            if let Some(store) = guard.as_ref() {
                status.link_profile(&store.library, record);
            }
        }
        Ok(status)
    }

    fn country(&self, target: &str) -> Result<SelectedCountry> {
        let (code, protocol) = split_target(target);
        let country = self
            .view
            .countries
            .iter()
            .find(|c| {
                c.code == code
                    && ((c.protocols.is_empty() && protocol == "awg")
                        || c.protocols.iter().any(|p| p.eq_ignore_ascii_case(protocol)))
            })
            .ok_or("premium_location")?;
        Ok(SelectedCountry {
            code: target.to_owned(),
            name: country.name.clone(),
        })
    }
}

#[derive(Deserialize)]
struct Reply {
    #[serde(default)]
    gateway_state: String,
    data: Option<serde_json::Value>,
    #[serde(default)]
    private_key: String,
    #[serde(default)]
    error: String,
}

impl Reply {
    fn check(&self) -> Result<()> {
        if self.error.is_empty() && self.data.as_ref().is_some_and(|v| v.is_object()) {
            return Ok(());
        }
        // Never forward strings returned by a provider or a child process.
        for code in [
            "premium_input",
            "premium_gateway_key",
            "premium_timeout",
            "premium_network",
            "premium_response",
            "premium_auth",
            "premium_expired",
            "premium_limit",
            "premium_rate_limit",
            "premium_not_found",
            "premium_verification",
            "premium_update",
            "premium_rejected",
        ] {
            if self.error == code {
                return Err(code);
            }
        }
        Err(INVALID)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Grant {
    // Only a real connect should count as a connect event at the gateway.
    Connect,
    Reconnect,
    Refresh,
}

enum Action<'a> {
    Account,
    Config(&'a str, Grant),
    Revoke(&'a Target),
}

#[derive(Serialize)]
struct Request<'a> {
    action: &'static str,
    api_key: &'a str,
    installation_uuid: &'a str,
    user_country_code: &'a str,
    server_country_code: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    service_protocol: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    is_connect_event: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    target_uuid: Option<&'a str>,
    version: &'static str,
    gateway_key: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    gateway_state: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    local_proxy_port: Option<u16>,
}

async fn send(
    app: &AppHandle,
    key: &PremiumKey,
    installation: &str,
    action: Action<'_>,
) -> Result<Reply> {
    let is_connect_event = matches!(
        &action,
        Action::Config(_, Grant::Connect | Grant::Reconnect)
    )
    .then_some(true);
    let (action, code, target) = match action {
        Action::Account => ("account", key.server_country_code.as_str(), None),
        Action::Config(c, _) => ("config", c, None),
        Action::Revoke(dev) => match dev.uuid.as_deref() {
            Some(uuid) => ("revoke", dev.code.as_str(), Some(uuid)),
            None => ("revoke_native_config", dev.code.as_str(), None),
        },
    };
    let (code, service_protocol) = if action == "config" {
        let (country, protocol) = split_target(code);
        (country, Some(protocol))
    } else {
        (code, None)
    };
    #[cfg(windows)]
    let local_proxy_port = sbp_runtime::local_http_proxy_port("gw.amnezia.org");
    #[cfg(target_os = "android")]
    let local_proxy_port = None;
    // Never use another path when the user explicitly configured a proxy.
    let route_file = if local_proxy_port.is_none() {
        Record::location(app).ok().map(ProtectedFile::routes)
    } else {
        None
    };
    let route = route_file.as_ref().and_then(gateway_cache::read);
    let request = Request {
        action,
        api_key: &key.api_key,
        installation_uuid: installation,
        user_country_code: &key.user_country_code,
        server_country_code: code,
        service_protocol,
        is_connect_event,
        target_uuid: target,
        version: env!("CARGO_PKG_VERSION"),
        gateway_key: GATEWAY_PUBLIC_KEY,
        gateway_state: route.as_deref(),
        local_proxy_port,
    };
    let body = Zeroizing::new(serde_json::to_vec(&request).map_err(|_| INVALID)?);
    #[cfg(target_os = "android")]
    let path = app
        .state::<AppState>()
        .runtime
        .engine_directory()
        .await
        .join("libsbp_transport.so");
    #[cfg(windows)]
    let path = app
        .path()
        .resource_dir()
        .map_err(|_| "premium_unavailable")?
        .join("engines/sbp-transport.exe");
    // Allow time for SDK discovery (26 s), one authenticated request (6 s)
    // and process startup. A cache write must not veto an issued device.
    let mut reply = tokio::time::timeout(Duration::from_secs(36), exchange(&path, &body))
        .await
        .map_err(|_| "premium_timeout")??;
    let state = Zeroizing::new(std::mem::take(&mut reply.gateway_state));
    if let Some(file) = route_file {
        if !state.is_empty() && route.as_deref() != Some(state.as_str()) {
            let _ = gateway_cache::write(&file, &state);
        }
    }
    Ok(reply)
}

async fn exchange(path: &Path, body: &[u8]) -> Result<Reply> {
    let mut helper = Command::new(path);
    #[cfg(windows)]
    helper.creation_flags(0x0800_0000);
    let mut child = helper
        .arg("--premium")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| "premium_unavailable")?;
    let mut input = child.stdin.take().ok_or(INVALID)?;
    input.write_all(body).await.map_err(|_| INVALID)?;
    input.write_all(b"\n").await.map_err(|_| INVALID)?;
    drop(input);
    let mut bytes = Zeroizing::new(Vec::new());
    const MAX: u64 = 4 * 1024 * 1024;
    let size = child
        .stdout
        .take()
        .ok_or(INVALID)?
        .take(MAX + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| INVALID)?;
    if size as u64 > MAX || !child.wait().await.map_err(|_| INVALID)?.success() {
        return Err(INVALID);
    }
    let result: Reply = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
    result.check()?;
    Ok(result)
}

// Optional fields in the gateway can be either absent or explicitly null.
// Drop nulls only in the known record shapes, not inside arbitrary payloads.
fn account_data(mut value: serde_json::Value) -> Result<AccountReply> {
    let account = value.as_object_mut().ok_or(INVALID)?;
    account.retain(|_, v| !v.is_null());
    for name in ["issued_configs", "available_countries"] {
        if let Some(items) = account.get_mut(name).and_then(|v| v.as_array_mut()) {
            if items.len() > 1024 {
                return Err(INVALID);
            }
            for item in items {
                if let Some(fields) = item.as_object_mut() {
                    fields.retain(|_, v| !v.is_null());
                }
            }
        }
    }
    let list_count = account
        .get("issued_configs")
        .and_then(|v| v.as_array())
        .map(Vec::len);
    let mut reply: AccountReply = serde_json::from_value(value).map_err(|_| INVALID)?;
    // Only an explicitly empty list confirms zero when the counter is absent.
    // For nonempty lists count distinct validated grants in Account::checked.
    if reply.active_device_count.is_none() && list_count == Some(0) {
        reply.active_device_count = Some(0);
    }
    Ok(reply)
}

async fn fetch(app: &AppHandle, record: &Record, key: &PremiumKey) -> Result<Account> {
    let reply = send(app, key, &record.installation, Action::Account).await?;
    Account::checked(
        key,
        &record.installation,
        account_data(reply.data.ok_or(INVALID)?)?,
    )
}

async fn lookup(app: &AppHandle, record: &Record, key: &PremiumKey) -> Account {
    match fetch(app, record, key).await {
        Ok(account) => account,
        Err(issue) => Account::offline(key, issue),
    }
}

// Clipboard and QR imports may contain either a device configuration or a
// subscription. Classification never opens the vault or contacts the provider.
#[tauri::command]
pub fn premium_is_key(text: String) -> bool {
    let input = Zeroizing::new(text);
    let text = input.trim().trim_start_matches('\u{feff}').trim();
    text.len() <= MAX_KEY - 6 && premium_key(text).is_ok()
}

#[tauri::command]
pub async fn premium_status(app: AppHandle, session: State<'_, Session>) -> Result<Status> {
    load_status(&app, &session, false).await
}

async fn load_status(app: &AppHandle, session: &Session, force: bool) -> Result<Status> {
    let requested = Instant::now();
    let _gateway = session.1.lock().await;
    let mut cached = session.0.lock().await;
    let record = Record::read(&Record::location(app)?)?;
    if record.key.is_empty() {
        *cached = Account::default();
        return Ok(Status::default());
    }
    let key = record.credentials()?;
    let completed_while_waiting = cached.checked_at.is_some_and(|t| t >= requested);
    if !cached.same_account(&key)
        || (!completed_while_waiting
            && (force || (!cached.fresh() && cached.recent_network_error().is_none())))
    {
        drop(cached);
        let update = lookup(app, &record, &key).await;
        cached = session.0.lock().await;
        cached.remember(update);
    }
    cached.status(app, &record)
}

#[tauri::command]
pub async fn premium_add(
    app: AppHandle,
    session: State<'_, Session>,
    key: String,
) -> Result<Status> {
    let _gateway = session.1.try_lock().map_err(|_| "premium_busy")?;
    let mut cached = session.0.try_lock().map_err(|_| "premium_busy")?;
    let key = Zeroizing::new(key);
    let text = key.trim().trim_start_matches('\u{feff}').trim();
    if text.len() > MAX_KEY - 6 {
        return Err("invalid_premium_key");
    }
    let path = Record::location(&app)?;
    let mut record = Record::read(&path)?;
    let parsed = premium_key(text)?;
    let same = record
        .credentials()
        .is_ok_and(|prior| prior.api_key == parsed.api_key);
    if !same && !record.key.is_empty() {
        // A pasted key must never silently discard the current account.
        return Err("premium_replace_required");
    }
    record.key = if text
        .get(..6)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("vpn://"))
    {
        format!("vpn://{}", &text[6..])
    } else {
        format!(
            "vpn://{}",
            text.trim_end_matches('=')
                .replace('+', "-")
                .replace('/', "_")
        )
    };
    if record.credentials()?.api_key != parsed.api_key {
        return Err("invalid_premium_key");
    }
    let candidate = lookup(&app, &record, &parsed).await;
    if candidate.view.issue == Some("premium_auth") {
        if same {
            cached.remember(candidate);
        }
        return Err("premium_auth");
    }
    #[cfg(windows)]
    premium::reset(&app)?;
    record.write(&path)?;
    cached.remember(candidate);
    cached.status(&app, &record)
}

#[tauri::command]
pub async fn premium_refresh(app: AppHandle, session: State<'_, Session>) -> Result<Status> {
    load_status(&app, &session, true).await
}

#[tauri::command]
pub async fn premium_forget(
    app: AppHandle,
    session: State<'_, Session>,
    state: State<'_, AppState>,
) -> Result<Status> {
    let _gateway = session.1.try_lock().map_err(|_| "premium_busy")?;
    let mut cached = session.0.try_lock().map_err(|_| "premium_busy")?;
    let _operation = state.connection.try_lock().map_err(|_| "premium_busy")?;
    let path = Record::location(&app)?;
    // Preserve this installation's UUID across logout. Forgetting the account
    // must not consume another slot or revoke a remote device.
    let mut record = Record::read(&path)?;
    if is_active(&state, &record).await {
        return Err("premium_active");
    }
    #[cfg(windows)]
    premium::reset(&app)?;
    record.key.clear();
    record.profile_id.clear();
    record.profile_digest.clear();
    record.country.clear();
    record.expires = None;
    record.write(&path)?;
    *cached = Account::default();
    Ok(Status::default())
}

/// Explicitly replace only the current, disconnected device's configuration.
/// A catalogue refresh must never issue a configuration or change locations.
#[tauri::command]
pub async fn premium_renew(
    app: AppHandle,
    session: State<'_, Session>,
    state: State<'_, AppState>,
) -> Result<LibraryView> {
    let _operation = state.connection.try_lock().map_err(|_| "premium_busy")?;
    let _slot = state
        .profile_testing
        .try_lock()
        .map_err(|_| "profile_test_busy")?;
    let _gateway = session.1.try_lock().map_err(|_| "premium_busy")?;
    let mut cached = session.0.lock().await;
    let path = Record::location(&app)?;
    let mut record = Record::read(&path)?;
    let key = record.credentials()?;
    if !cached.same_account(&key) || record.country.is_empty() {
        return Err(CHANGED);
    }
    if is_active(&state, &record).await {
        return Err("premium_active");
    }
    let aliases = {
        let guard = state.store.lock().map_err(|_| "state_unavailable")?;
        let lib = &guard.as_ref().ok_or("settings_loading")?.library;
        let index = managed_index(lib, &record).ok_or(CHANGED)?;
        checks::device_aliases(lib, Some(&lib.profiles[index]))
    };
    for alias in aliases {
        if state.runtime.uses_profile(&alias).await {
            return Err("premium_active");
        }
    }
    cached.remember(lookup(&app, &record, &key).await);
    if let Some(error) = cached.view.issue {
        return Err(error);
    }
    if !cached.view.devices.iter().any(|d| d.current) {
        return Err("premium_inactive");
    }
    let country = cached.country(&record.country)?;
    cached.grant_result(
        &key,
        provision(&app, &state, &mut record, &key, &country, Grant::Refresh).await,
    )
}

#[tauri::command]
pub async fn premium_revoke(
    app: AppHandle,
    session: State<'_, Session>,
    state: State<'_, AppState>,
    id: String,
) -> Result<Status> {
    let _gateway = session.1.try_lock().map_err(|_| "premium_busy")?;
    let mut cached = session.0.try_lock().map_err(|_| "premium_busy")?;
    let record = Record::read(&Record::location(&app)?)?;
    let key = record.credentials()?;
    cached.verify(&key)?;
    let target = cached.targets.get(&id).ok_or(CHANGED)?;
    let _operation = state.connection.try_lock().map_err(|_| "premium_busy")?;
    let local = target.uuid.as_ref() == Some(&record.installation);
    if local && is_active(&state, &record).await {
        return Err("premium_active");
    }
    // A user could have replaced the file on another PC while this dialog
    // was open. Do not send a country-only revoke for that replacement.
    let live = lookup(&app, &record, &key).await;
    if let Some(error) = live.view.issue {
        cached.remember(live);
        return Err(error);
    }
    if !live.targets.values().any(|entry| entry == target) {
        cached.remember(live);
        return Err(CHANGED);
    }
    if let Err(error) = send(&app, &key, &record.installation, Action::Revoke(target)).await {
        cached.remember(live);
        cached.remember(Account::offline(&key, error));
        return Err(error);
    }
    cached.remember(live);
    cached.targets.clear();
    cached.checked_at = None;
    let mut record = record;
    if local {
        // Do not register this PC again on an ordinary reconnect.
        record.expires = None;
        record.country.clear();
        record.write(&Record::location(&app)?)?;
    }
    cached.remember(lookup(&app, &record, &key).await);
    cached.status(&app, &record)
}

async fn is_active(state: &AppState, record: &Record) -> bool {
    if record.profile_id.is_empty() {
        return false;
    }
    // A chain or a routing rule may still depend on this device profile.
    state.runtime.uses_profile(&record.profile_id).await
}

fn digest(profile: &Profile) -> String {
    // Match the exact previously installed profile, including edits to the
    // display name or endpoint. Reordering the library does not affect it.
    let bytes = Zeroizing::new(serde_json::to_vec(profile).expect("serializable profile"));
    format!("{:x}", Sha256::digest(&*bytes))
}

fn install(
    lib: &mut Library,
    record: &mut Record,
    mut profile: Profile,
    country: &SelectedCountry,
) -> Result<()> {
    // Replace only our own unchanged profile. Preserve its ID for shortcuts,
    // settings and routing rules. A manually edited copy is never overwritten.
    let index = managed_index(lib, record);
    if index.is_none() && lib.profiles.len() >= 4096 {
        return Err("too_many_profiles");
    }
    profile.name = format!("Amnezia Premium {}", country.name);
    profile.group = "Amnezia Premium".to_owned();
    if let Some(i) = index {
        profile.id = lib.profiles[i].id.clone();
        profile.group = lib.profiles[i].group.clone();
    }
    record.profile_id = profile.id.clone();
    record.profile_digest = digest(&profile);
    record.country = country.code.clone();
    lib.selected = Some(profile.id.clone());
    if let Some(i) = index {
        lib.profiles[i] = profile
    } else {
        lib.profiles.push(profile)
    }
    Ok(())
}

fn managed_index(lib: &Library, record: &Record) -> Option<usize> {
    lib.profiles.iter().position(|p| {
        p.id == record.profile_id
            && p.source.is_none()
            && matches!(p.protocol.as_str(), "amneziawg" | "vless")
            && digest(p) == record.profile_digest
    })
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

fn full(view: &Status) -> bool {
    view.limit
        .is_some_and(|limit| view.active.unwrap_or(view.devices.len() as u32) >= limit)
}

// Premium profiles must point to a remote peer. A local address can appear in
// the response even when the account request succeeded. Never install it,
// or retry it as a cached peer. Manually configured tunnels are unaffected.
fn remote_peer(server: &str) -> bool {
    let host = server.trim_matches(['[', ']']).trim_end_matches('.');
    if let Ok(ip) = host.parse::<std::net::IpAddr>() {
        let ip = ip.to_canonical();
        return !ip.is_loopback() && !ip.is_unspecified() && !ip.is_multicast();
    }
    let host = host.to_ascii_lowercase();
    !host.is_empty() && host != "localhost" && !host.ends_with(".localhost")
}

async fn request_profile(
    app: &AppHandle,
    record: &mut Record,
    path: &ProtectedFile,
    key: &PremiumKey,
    country: &SelectedCountry,
    grant: Grant,
) -> Result<(Profile, Option<i64>)> {
    let reply = send(
        app,
        key,
        &record.installation,
        Action::Config(&country.code, grant),
    )
    .await?;
    // The provider may already have replaced this device key, even if the
    // new response cannot be parsed or installed. Keep the old selection,
    // but make the next connection request a fresh configuration.
    record.invalidate_grant(path)?;
    parse_grant(reply, key, country)
}

fn parse_grant(
    reply: Reply,
    key: &PremiumKey,
    country: &SelectedCountry,
) -> Result<(Profile, Option<i64>)> {
    let private = Zeroizing::new(reply.private_key);
    let data = reply.data.ok_or(INVALID)?;
    let encoded = data["config"].as_str().ok_or(INVALID)?;
    let profile = if split_target(&country.code).1 == "vless" {
        let profile = premium_vless_profile(encoded, &private)?;
        let exported = Zeroizing::new(serde_json::to_string(&profile).map_err(|_| INVALID)?);
        if exported.contains(&key.api_key) {
            return Err(INVALID);
        }
        profile
    } else {
        let ini = Zeroizing::new(premium_awg_config(encoded, &private)?);
        if ini.contains(&key.api_key) {
            return Err(INVALID);
        }
        premium_device_config(&ini)?
    };
    if !remote_peer(&profile.server) {
        return Err("premium_local_endpoint");
    }
    Ok((profile, premium_key_expiry(encoded)))
}

async fn provision(
    app: &AppHandle,
    state: &AppState,
    record: &mut Record,
    key: &PremiumKey,
    country: &SelectedCountry,
    grant: Grant,
) -> Result<LibraryView> {
    let path = Record::location(app)?;
    let use_selected = grant == Grant::Connect;
    let (profile, expiry) = request_profile(app, record, &path, key, country, grant).await?;
    record.expires = expiry;
    let mut guard = state.store.lock().map_err(|_| "state_unavailable")?;
    let store = guard.as_mut().ok_or("settings_loading")?;
    store.transaction(|lib| {
        let selected = lib.selected.clone();
        if !use_selected && managed_index(lib, record).is_none() {
            return Err(CHANGED);
        }
        install(lib, record, profile, country)?;
        if !use_selected {
            lib.selected = selected;
        }
        Ok(())
    })?;
    record.write(&path)?;
    Ok(store.library.view())
}

#[tauri::command]
pub async fn premium_connect(
    app: AppHandle,
    state: State<'_, AppState>,
    session: State<'_, Session>,
    code: String,
    preview: Option<sbp_core::storage::Settings>,
) -> std::result::Result<LibraryView, String> {
    let _operation = state.connection.lock().await;
    state.cancel_test.notify_waiters();
    let view = {
        let _slot = state.profile_testing.lock().await;
        let path = Record::location(&app)?;
        let record = Record::read(&path)?;
        let key = record.credentials()?;
        if let Some(settings) = &preview {
            settings.validate()?;
        }
        // Never rotate a key that is in use as a separate application route or a chain.
        if is_active(&state, &record).await
            && state.runtime.status().await.profile_id.as_deref() != Some(&record.profile_id)
        {
            return Err("premium_active".into());
        }
        let saved = if code == record.country && !code.is_empty() {
            let cached = session.0.lock().await;
            select_saved(&state, &cached, &record, &key)?
        } else {
            None
        };
        if let Some(view) = saved {
            view
        } else {
            let _gateway = session.1.lock().await;
            let mut cached = session.0.lock().await;
            let mut record = Record::read(&path)?;
            let key = record.credentials()?;
            prepare_country(&app, &state, &mut cached, &mut record, &key, &code).await?
        }
    };
    // Hand the new profile to the same switch path as an ordinary server.
    // No disconnect is sent while waiting for the gateway.
    let id = view.selected.clone().ok_or("premium_profile_expired")?;
    crate::connect_locked(id, preview, &state, app, true).await?;
    Ok(view)
}

fn select_saved(
    state: &AppState,
    cached: &Account,
    record: &Record,
    key: &PremiumKey,
) -> Result<Option<LibraryView>> {
    let mut guard = state.store.lock().map_err(|_| "state_unavailable")?;
    let store = guard.as_mut().ok_or("settings_loading")?;
    if !managed_index(&store.library, record)
        .is_some_and(|i| remote_peer(&store.library.profiles[i].server))
        || !cached.check_saved(key, record)?
    {
        return Ok(None);
    }
    if store.library.selected.as_ref() != Some(&record.profile_id) {
        store.transaction(|lib| {
            lib.selected = Some(record.profile_id.clone());
            Ok(())
        })?;
    }
    Ok(Some(store.library.view()))
}

async fn prepare_country(
    app: &AppHandle,
    state: &AppState,
    cached: &mut Account,
    record: &mut Record,
    key: &PremiumKey,
    code: &str,
) -> Result<LibraryView> {
    // The main list can stay open long after the previous device snapshot.
    // Refresh only the read-only account data before deciding on a grant.
    if !cached.same_account(key) {
        return Err(CHANGED);
    }
    match cached.ensure_current(app, record, key).await {
        Ok(()) => {}
        Err("premium_network" | "premium_timeout") if !cached.view.countries.is_empty() => {
            // Only an explicit country change may request a new device configuration offline.
            if let Some(error) = cached.blocked.filter(|e| *e != "premium_inactive") {
                return Err(error);
            }
        }
        Err(other) => return Err(other),
    }
    let country = cached.country(code)?;
    let current = cached.view.devices.iter().any(|d| d.current);
    if cached.fresh() && !current && full(&cached.view) {
        return Err("premium_limit");
    }
    {
        let guard = state.store.lock().map_err(|_| "state_unavailable")?;
        let store = guard.as_ref().ok_or("settings_loading")?;
        let managed = managed_index(&store.library, record).is_some();
        if managed && record.country == code && !current {
            return Err(cached.view.issue.unwrap_or("premium_inactive"));
        }
        if store.library.profiles.len() >= 4096 && !managed {
            return Err("too_many_profiles");
        }
    }
    cached.grant_result(
        key,
        provision(app, state, record, key, &country, Grant::Connect).await,
    )
}

// The main Connect button also handles expiry. Never refresh unrelated,
// edited, revoked, file-based or manually imported profiles.
pub(super) async fn renew_if_due(app: &AppHandle, state: &AppState, id: &str) -> Result<()> {
    {
        let guard = state.store.lock().map_err(|_| "state_unavailable")?;
        if !guard.as_ref().is_some_and(|s| {
            s.library.profiles.iter().any(|p| {
                p.id == id
                    && matches!(p.protocol.as_str(), "amneziawg" | "vless")
                    && p.source.is_none()
            })
        }) {
            return Ok(());
        }
    }
    let path = Record::location(app)?;
    if !path.path.exists() {
        return Ok(());
    }
    let Ok(record) = Record::read(&path) else {
        return Ok(());
    };
    if record.profile_id != id || record.key.is_empty() {
        return Ok(());
    }
    let usable = {
        let guard = state.store.lock().map_err(|_| "state_unavailable")?;
        let Some(lib) = guard.as_ref().map(|s| &s.library) else {
            return Ok(());
        };
        let Some(i) = managed_index(lib, &record) else {
            return Ok(());
        };
        remote_peer(&lib.profiles[i].server)
    };
    let key = record.credentials()?;
    let session = app.state::<Session>();
    if session.0.lock().await.check_saved(&key, &record)? && usable {
        return Ok(());
    }
    let _gateway = session.1.lock().await;
    let mut cached = session.0.lock().await;
    // The account could have changed since we looked up the profile.
    let live = Record::read(&path)?;
    if live.profile_id != record.profile_id
        || live.key != record.key
        || live.country != record.country
        || live.installation != record.installation
        || live.profile_digest != record.profile_digest
    {
        return Err(CHANGED);
    }
    let mut record = live;
    if cached.check_saved(&key, &record)? && usable {
        return Ok(());
    }
    cached.ensure_current(app, &record, &key).await?;
    if !cached.view.devices.iter().any(|d| d.current) {
        return Err("premium_inactive");
    }
    let country = cached.country(&record.country)?;
    cached.grant_result(
        &key,
        provision(app, state, &mut record, &key, &country, Grant::Reconnect).await,
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use serde_json::json;

    #[test]
    fn absent_slot_data_is_not_a_zero_count() {
        let missing = account_data(json!({"available_countries":[]})).unwrap();
        assert_eq!(missing.active_device_count, None);
        let empty = account_data(json!({"issued_configs":[]})).unwrap();
        assert_eq!(empty.active_device_count, Some(0));
        let counted = account_data(json!({"issued_configs":[],"active_device_count":3})).unwrap();
        assert_eq!(counted.active_device_count, Some(3));
    }

    const SYNTHETIC: &str = "test-credential-only-0001";
    #[test]
    fn production_public_key_matches_the_verified_service() {
        let der = STANDARD
            .decode(
                GATEWAY_PUBLIC_KEY
                    .lines()
                    .filter(|s| !s.starts_with("-----"))
                    .collect::<String>(),
            )
            .unwrap();
        assert_eq!(
            format!("{:x}", Sha256::digest(der)),
            "366c5a9a012aaecd10c4abdc0d63c42ee081dbb24dea1226efa8c738ba9abff5"
        );
    }

    #[test]
    #[ignore = "Uses only the public catalog, the Windows proxy setting and the bundled transport"]
    fn public_catalog_without_subscription() {
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("engines/sbp-transport.exe");
        let body = serde_json::to_vec(&Request {
            action: "catalog",
            service_protocol: None,
            is_connect_event: None,
            api_key: "",
            installation_uuid: &Uuid::new_v4().to_string(),
            user_country_code: "",
            server_country_code: "",
            target_uuid: None,
            version: env!("CARGO_PKG_VERSION"),
            gateway_key: GATEWAY_PUBLIC_KEY,
            gateway_state: None,
            local_proxy_port: sbp_runtime::local_http_proxy_port("gw.amnezia.org"),
        })
        .unwrap();
        let reply = tauri::async_runtime::block_on(exchange(&path, &body)).unwrap();
        let data = reply.data.unwrap();
        assert_eq!(data.as_object().unwrap().len(), 1);
        assert!(data["services_count"].as_u64().unwrap() > 0);
        assert!(reply.private_key.is_empty());
    }

    #[test]
    fn files_and_devices_are_independent_grants() {
        let key = premium_key(&example()).unwrap();
        let uuid = Uuid::new_v4().to_string();
        let reply=account_data(json!({
            "subscription_end_date":null,"max_device_count":5,"active_device_count":2,
            "available_countries":[
                {"server_country_code":"NL","server_country_name":"Нидерланды","available_protocols":null},
                {"server_country_code":"DE","server_country_name":"Германия","available_protocols":["awg"]}],
            "issued_configs":[
                {"source_type":"country_config","installation_uuid":null,"server_country_code":"nl","os_version":null,"last_downloaded":null},
                {"source_type":"country_config","server_country_code":"NL"},
                {"source_type":"gateway_account","installation_uuid":uuid,"server_country_code":"NL","worker_last_updated":"2026-01-01"},
                {"source_type":"gateway_account","installation_uuid":null,"server_country_code":"DE"},
                {"source_type":"unknown","server_country_code":"DE"}]
        })).unwrap();
        let mut a = Account::checked(&key, &uuid, reply).unwrap();
        assert_eq!(a.view.devices.len(), 2);
        let file = &a.view.devices[0];
        let current = &a.view.devices[1];
        assert!(!file.current && file.file && current.current && !current.file);
        assert_eq!(file.location, "Нидерланды");
        assert_eq!(current.last_seen, "2026-01-01");
        assert!(a.targets[&file.id].uuid.is_none());
        assert_eq!(a.targets[&current.id].uuid.as_ref(), Some(&uuid));
        assert!(!full(&a.view));
        a.view.active = Some(5);
        assert!(full(&a.view));
        assert!(!serde_json::to_string(&a.view).unwrap().contains(&uuid));
        assert_eq!(
            account_data(json!({"issued_configs":55})).err(),
            Some(INVALID)
        );
    }

    #[test]
    fn reissued_file_requires_fresh_confirmation() {
        let key = premium_key(&example()).unwrap();
        let uuid = Uuid::new_v4().to_string();
        let snapshot = |date: &str| {
            let raw = json!({"issued_configs":[{
                "source_type":"country_config", "server_country_code":"NL",
                "last_downloaded":date
            }]});
            Account::checked(&key, &uuid, account_data(raw).unwrap()).unwrap()
        };
        let old = snapshot("2026-03-16T13:50:00Z");
        let target = old.targets.values().next().unwrap();
        assert!(
            snapshot("2026-03-16T13:50:00Z")
                .targets
                .values()
                .any(|entry| entry == target)
        );
        assert!(
            !snapshot("2026-03-16T13:52:00Z")
                .targets
                .values()
                .any(|entry| entry == target)
        );
    }

    fn example() -> String {
        let json = json!({
            "config_version":2,
            "auth_data":{"api_key":SYNTHETIC},
            "api_config":{
                "service_type":"amnezia-premium",
                "available_countries":[
                    {"server_country_code":"NL","server_country_name":"Нидерланды","available_protocols":["awg"]},
                    {"server_country_code":"FR","server_country_name":"Франция","available_protocols":["openvpn"]},
                    {"server_country_code":"nl","server_country_name":"Duplicate"}
                ]
            }
        });
        format!("vpn://{}", URL_SAFE_NO_PAD.encode(json.to_string()))
    }

    fn account(key: &PremiumKey, uuid: &str) -> Account {
        let payload = json!({
            "active_device_count":2,"max_device_count":7,"subscription_end_date":"2027-01-30",
            "issued_configs":[
                {"source_type":"gateway_account","installation_uuid":uuid,"server_country_code":"NL","os_version":"Windows"},
                {"source_type":"gateway_native","installation_uuid":"file","server_country_code":"DE"},
                {"source_type":"gateway_account","installation_uuid":uuid,"server_country_code":"NL","os_version":"Windows"}
            ]
        });
        Account::checked(key, uuid, serde_json::from_value(payload).unwrap()).unwrap()
    }

    #[test]
    fn local_key_detection_accepts_links_and_raw_subscription_codes_only() {
        let link = example();
        assert!(premium_is_key(format!("\u{feff}  {link}\r\n")));
        assert!(premium_is_key(link[6..].to_string()));
        assert!(!premium_is_key("vpn://invalid".into()));
        assert!(!premium_is_key("https://example.org/subscription".into()));
        let device = json!({"config_version":2, "containers":[{"container":"amnezia-awg"}]});
        assert!(!premium_is_key(format!(
            "vpn://{}",
            URL_SAFE_NO_PAD.encode(device.to_string())
        )));
    }

    #[test]
    fn stale_account_needs_a_new_snapshot_without_changing_device_identity() {
        let key = premium_key(&example()).unwrap();
        let mut snapshot = account(&key, &Uuid::new_v4().to_string());
        assert!(snapshot.fresh());
        snapshot.checked_at = Instant::now().checked_sub(CACHE_TTL);
        assert!(!snapshot.fresh());
        assert!(snapshot.same_account(&key));
        assert!(!Account::offline(&key, "premium_network").fresh());
    }

    #[test]
    fn saved_device_works_on_cold_start_and_during_network_backoff() {
        let key = premium_key(&example()).unwrap();
        let mut record = Record::new();
        record.country = "NL".into();
        let mut cold = Account::default();
        assert_eq!(cold.check_saved(&key, &record), Ok(true));
        record.expires = Some(now() + 120);
        for error in ["premium_network", "premium_timeout"] {
            cold.remember(Account::offline(&key, error));
            assert_eq!(cold.recent_network_error(), Some(error));
            assert!(!cold.fresh());
            assert_eq!(cold.check_saved(&key, &record), Ok(true));
            cold.checked_at = Instant::now().checked_sub(NETWORK_RETRY);
            assert_eq!(cold.recent_network_error(), None);
        }
        record.expires = Some(now());
        assert_eq!(cold.check_saved(&key, &record), Ok(false));
        record.expires = None;
        record.country.clear();
        assert_eq!(cold.check_saved(&key, &record), Err("premium_inactive"));
    }

    #[test]
    fn offline_reconnect_preserves_rejections_and_confirmed_revocations() {
        let mut key = premium_key(&example()).unwrap();
        let mut record = Record::new();
        record.country = "NL".into();
        let mut cached = account(&key, &record.installation);
        for error in ["premium_auth", "premium_expired", "premium_verification"] {
            cached.remember(Account::offline(&key, error));
            assert_eq!(cached.recent_network_error(), None);
            cached.remember(Account::offline(&key, "premium_timeout"));
            assert_eq!(cached.check_saved(&key, &record), Err(error));
        }
        cached.remember(account(&key, &record.installation));
        assert_eq!(cached.check_saved(&key, &record), Ok(true));
        let revoked = account_data(json!({"issued_configs":[]})).unwrap();
        cached.remember(Account::checked(&key, &record.installation, revoked).unwrap());
        cached.remember(Account::offline(&key, "premium_network"));
        assert_eq!(cached.check_saved(&key, &record), Err("premium_inactive"));
        cached.grant_result(&key, Ok(())).unwrap();
        assert_eq!(cached.check_saved(&key, &record), Ok(true));
        assert_eq!(cached.recent_network_error(), None);
        key.api_key.push('2');
        assert_eq!(cached.check_saved(&key, &record), Err(CHANGED));
    }

    #[test]
    fn missing_device_list_is_not_a_revocation() {
        let key = premium_key(&example()).unwrap();
        let mut record = Record::new();
        record.country = "NL".into();
        let reply = account_data(json!({"active_device_count":2})).unwrap();
        let mut cached = Account::checked(&key, &record.installation, reply).unwrap();
        assert_eq!(cached.check_saved(&key, &record), Ok(true));
        let result: Result<()> = Err("premium_auth");
        assert_eq!(cached.grant_result(&key, result), Err("premium_auth"));
        assert_eq!(cached.check_saved(&key, &record), Err("premium_auth"));
    }

    #[test]
    fn incomplete_snapshot_cannot_undo_a_known_revocation() {
        let key = premium_key(&example()).unwrap();
        let mut record = Record::new();
        record.country = "NL".into();
        let reply = account_data(json!({"issued_configs": [{
            "source_type":"gateway_account", "installation_uuid":Uuid::new_v4().to_string(),
            "server_country_code":"NL"
        }]}))
        .unwrap();
        let mut cached = Account::checked(&key, &record.installation, reply).unwrap();
        assert_eq!(cached.check_saved(&key, &record), Err("premium_inactive"));
        let partial = account_data(json!({"active_device_count":1})).unwrap();
        cached.remember(Account::checked(&key, &record.installation, partial).unwrap());
        assert_eq!(cached.check_saved(&key, &record), Err("premium_inactive"));
        cached.remember(account(&key, &record.installation));
        assert_eq!(cached.check_saved(&key, &record), Ok(true));
    }

    #[cfg(windows)]
    #[test]
    fn protected_record_stays_local_and_reuses_uuid() {
        let dir = tempfile::tempdir().unwrap();
        let path = ProtectedFile {
            path: dir.path().join("premium.bin"),
        };
        let mut record = Record::read(&path).unwrap();
        record.key = example();
        record.write(&path).unwrap();
        let sealed = fs::read(&path.path).unwrap();
        assert!(
            !sealed
                .windows(record.key.len())
                .any(|x| x == record.key.as_bytes())
        );
        let mut loaded = Record::read(&path).unwrap();
        assert_eq!(loaded.credentials().unwrap().api_key, SYNTHETIC);
        loaded.profile_id = "managed".into();
        loaded.expires = Some(now() + 3600);
        loaded.invalidate_grant(&path).unwrap();
        let stale = Record::read(&path).unwrap();
        assert_eq!(stale.expires, Some(0));
        assert_eq!(stale.profile_id, "managed");
        assert_eq!(stale.credentials().unwrap().api_key, SYNTHETIC);
        loaded.key.clear();
        loaded.write(&path).unwrap();
        let new = Record::read(&path).unwrap();
        assert_eq!(record.installation, new.installation);
        assert!(new.key.is_empty());
        fs::write(&path.path, b"not a record").unwrap();
        assert_eq!(Record::read(&path).err(), Some(STORAGE));
    }

    #[test]
    fn list_and_device_handles_do_not_disclose_the_key_or_accept_unrelated_ids() {
        let mut key = premium_key(&example()).unwrap();
        let uuid = Uuid::new_v4().to_string();
        let account = account(&key, &uuid);
        let view = serde_json::to_string(&account.view).unwrap();
        for forbidden in [SYNTHETIC, uuid.as_str(), "vpn://", "api_key"] {
            assert!(!view.contains(forbidden))
        }
        assert_eq!(account.view.countries.len(), 2);
        assert_eq!(account.view.devices.len(), 1);
        assert!(account.view.devices[0].current);
        assert_eq!(account.view.active, Some(2));
        assert_eq!(
            account.targets[&account.view.devices[0].id].uuid.as_ref(),
            Some(&uuid)
        );
        assert!(!account.targets.contains_key(&uuid));
        assert!(account.country("NL").is_ok());
        assert_eq!(account.country("FR").err(), Some("premium_location"));
        assert_eq!(account.country("DE").err(), Some("premium_location"));
        assert!(account.verify(&key).is_ok());
        key.api_key.push('2');
        assert_eq!(account.verify(&key), Err(CHANGED));
    }

    #[test]
    fn no_gateway_never_pretends_to_have_live_information() {
        let key = premium_key(&example()).unwrap();
        let account = Account::offline(&key, "premium_network");
        assert_eq!(account.view.issue, Some("premium_network"));
        assert_eq!(account.view.countries.len(), 2);
        assert!(account.view.saved && !account.view.native);
        assert!(account.targets.is_empty() && account.view.active.is_none());
        assert_eq!(account.verify(&key), Err(CHANGED));
        let reply: Reply = serde_json::from_value(json!({"error":SYNTHETIC})).unwrap();
        assert_eq!(reply.check(), Err(INVALID));
    }

    #[test]
    fn reject_local_premium_grants() {
        for host in [
            "",
            "127.0.0.1",
            "127.12.0.1",
            "localhost.",
            "a.localhost",
            "[::1]",
            "[::ffff:127.0.0.1]",
            "0.0.0.0",
            "::",
        ] {
            assert!(!remote_peer(host));
        }
        for host in ["example.org", "192.0.2.1", "2001:db8::1"] {
            assert!(remote_peer(host));
        }
    }

    #[test]
    fn protocol_changes_replace_the_managed_profile_but_keep_the_stable_id() {
        let mut lib = Library::default();
        let mut record = Record::new();
        let mut status = Status::default();
        let vless = sbp_core::profiles::import(
            "vless://ac59c13d-3e51-46ce-a93f-e6f0e700cacc@v.example.org:443?security=tls&type=tcp",
        )
        .unwrap()
        .remove(0);
        let location = SelectedCountry {
            code: "GL:vless".into(),
            name: "Greenland".into(),
        };
        install(&mut lib, &mut record, vless, &location).unwrap();
        let id = record.profile_id.clone();
        assert_eq!(managed_index(&lib, &record), Some(0));
        status.link_profile(&lib, &record);
        assert_eq!(status.country.as_deref(), Some("GL"));
        assert_eq!(status.protocol, Some("vless"));
        let public = STANDARD.encode([1u8; 32]);
        let private = STANDARD.encode([2u8; 32]);
        let profile = premium_device_config(&format!(
            "[Interface]
PrivateKey = {private}
Address = 10.1.1.2/32
Jc = 5
[Peer]
PublicKey = {public}
AllowedIPs = 0.0.0.0/0
Endpoint = example.org:443
"
        ))
        .unwrap();
        let awg = SelectedCountry {
            code: "GL".into(),
            name: "Greenland".into(),
        };
        install(&mut lib, &mut record, profile, &awg).unwrap();
        status.link_profile(&lib, &record);
        assert_eq!(status.protocol, Some("awg"));
        assert_eq!(lib.profiles.len(), 1);
        assert_eq!(record.profile_id, id);
        assert_eq!(record.country, "GL");
        assert_eq!(managed_index(&lib, &record), Some(0));
    }

    #[test]
    fn importing_a_location_updates_only_the_managed_device() {
        let key = premium_key(&example()).unwrap();
        let mut record = Record::new();
        let public = STANDARD.encode([1u8; 32]);
        let private = STANDARD.encode([2u8; 32]);
        let location = account(&key, &record.installation);
        let country = location.country("NL").unwrap();
        let mut lib = Library::default();
        for server in ["one", "two", "three"] {
            let body = format!(
                "# vpn://owner\n[Interface]\nPrivateKey = $WIREGUARD_CLIENT_PRIVATE_KEY\nAddress = 10.1.1.2/32\nJc = 5\n[Peer]\nPublicKey = {public}\nAllowedIPs = 0.0.0.0/0\nEndpoint = {server}.example.org:443\n"
            );
            let item = json!({"config_version":2,"auth_data":{"api_key":SYNTHETIC},
                "containers":[{"container":"amnezia-awg","awg":{"last_config":json!({"config":body}).to_string()}}]});
            let encoded = URL_SAFE_NO_PAD.encode(item.to_string());
            let ini = premium_awg_config(&encoded, &private).unwrap();
            let device = premium_device_config(&ini).unwrap();
            install(&mut lib, &mut record, device, &country).unwrap();
            let mut view = location.view.clone();
            view.link_profile(&lib, &record);
            assert_eq!(view.profile_id.as_ref(), lib.selected.as_ref());
            assert_eq!(view.country.as_deref(), Some("NL"));
            if server == "two" {
                assert_eq!(lib.profiles.len(), 1);
                assert_eq!(lib.profiles[0].server, "two.example.org");
                lib.profiles[0].name = "Edited by the user".into();
                let mut view = location.view.clone();
                view.link_profile(&lib, &record);
                assert!(view.profile_id.is_none() && view.country.is_none());
            }
        }
        assert_eq!(lib.profiles.len(), 2);
        assert_eq!(lib.profiles[0].name, "Edited by the user");
        assert_eq!(lib.selected.as_ref(), Some(&lib.profiles[1].id));
        let backup = serde_json::to_string(&lib).unwrap();
        assert!(!backup.contains(SYNTHETIC) && !backup.contains("vpn://owner"));
    }
}
