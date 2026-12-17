//! Zapret is an optional component, updated independently from SBP App.
//! No scripts or binaries in the user-writable rules folder are ever executed.
#[path = "zapret_auto.rs"]
pub(super) mod automatic;
#[path = "zapret_rules.rs"]
mod local;
#[path = "zapret_release.rs"]
mod release;
pub(super) use automatic::{maintain, pause_automatic};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use release::Release;
use sbp_runtime::zapret::{DISCORD_DOMAINS, YOUTUBE_DOMAINS};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    io::{Read, Write},
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::net::windows::named_pipe::NamedPipeServer;
use tokio::sync::Mutex;

const INVALID: &str = "zapret_package_invalid";
const FAILED: &str = "zapret_start_failed";
const INCOMPATIBLE: &str = "zapret_incompatible";
const MISSING: &str = "zapret_strategy_missing";
static START: Mutex<()> = Mutex::const_new(());
static REFRESH: Mutex<()> = Mutex::const_new(());
static LATEST: Mutex<Option<Release>> = Mutex::const_new(None);
// Only the child attached to our local pipe is ever stopped.
struct Session {
    pipe: NamedPipeServer,
    fingerprint: [u8; 32],
    strategy: String,
    discord: bool,
    youtube: bool,
}
static SESSION: Mutex<Option<Session>> = Mutex::const_new(None);

#[derive(Serialize, Default)]
pub struct ZapretStatus {
    running: bool,
    available: bool,
    owned: bool,
    version: String,
    strategies: Vec<String>,
    latest: Option<String>,
    active_strategy: Option<String>,
    active_discord: bool,
    active_youtube: bool,
    auto_update: bool,
    auto_vpn: bool,
    rules_changed: Vec<String>,
    rules_restart: bool,
    rules_error: Option<&'static str>,
    update_error: Option<&'static str>,
}

#[derive(Deserialize, Serialize, Default)]
struct Installed {
    #[serde(default)]
    hashes: std::collections::BTreeMap<String, String>,
    version: String,
    strategies: Vec<String>,
}

fn base_dir() -> Result<PathBuf, &'static str> {
    static DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
    if let Some(dir) = DIR.get() {
        return Ok(dir.clone());
    }
    // Avoid racing the one-time transfer from the old read-only preview.
    static MIGRATE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = MIGRATE.lock().map_err(|_| local::UNAVAILABLE)?;
    if let Some(dir) = DIR.get() {
        return Ok(dir.clone());
    }
    let path = local::root()?;
    Ok(DIR.get_or_init(|| path).clone())
}

pub(super) fn active_rules_dir() -> Option<PathBuf> {
    let dir = base_dir().ok()?;
    installed(&dir).map(|p| rules(&dir, &p.version))
}

fn archive(dir: &Path, version: &str) -> PathBuf {
    dir.join("Zapret")
        .join(format!("zapret-discord-youtube-{version}.zip"))
}

fn rules(dir: &Path, version: &str) -> PathBuf {
    dir.join("Zapret").join(version).join("rules")
}

fn safe_version(text: &str) -> bool {
    text.len() <= 26
        && text.starts_with("2.")
        && text.split('.').count() == 3
        && text
            .split('.')
            .all(|s| s.parse::<u32>().is_ok_and(|n| n.to_string() == s))
}

fn safe_name(text: &str) -> bool {
    !text.is_empty()
        && text.len() <= 64
        && text.trim() == text
        && text
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b" -_".contains(&b))
}

fn filename(name: &str) -> Result<String, &'static str> {
    if !safe_name(name) {
        return Err(MISSING);
    }
    Ok(if name == "General" {
        "general.bat".to_string()
    } else {
        format!("general ({name}).bat")
    })
}

fn strategy(file: &str) -> Option<&str> {
    if file == "general.bat" {
        return Some("General");
    }
    let value = file.strip_prefix("general (")?.strip_suffix(").bat")?;
    (safe_name(value) && value != "General").then_some(value)
}

fn read_bounded(path: &Path, max: usize) -> Option<Vec<u8>> {
    let mut file = std::fs::File::open(path).ok()?;
    if file.metadata().ok()?.len() > max as u64 {
        return None;
    }
    let mut bytes = Vec::new();
    (&mut file)
        .take(max as u64 + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    (bytes.len() <= max).then_some(bytes)
}

fn installed(dir: &Path) -> Option<Installed> {
    let bytes = read_bounded(&dir.join("Zapret/current.json"), 32768)?;
    let value: Installed = serde_json::from_slice(&bytes).ok()?;
    if !safe_version(&value.version)
        || value.strategies.is_empty()
        || !value.strategies.iter().all(|v| safe_name(v))
        || value.strategies.len() > 128
    {
        return None;
    }
    Some(value)
}

fn save(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let dir = path.parent().ok_or(std::io::ErrorKind::InvalidInput)?;
    std::fs::create_dir_all(dir)?;
    let mut file = tempfile::NamedTempFile::new_in(dir)?;
    file.write_all(bytes)?;
    file.as_file().sync_all()?;
    file.persist(path)?;
    Ok(())
}

fn system_dir() -> Result<PathBuf, &'static str> {
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetSystemDirectoryW(path: *mut u16, len: u32) -> u32;
    }
    let mut buf = [0u16; 32768];
    let len = unsafe { GetSystemDirectoryW(buf.as_mut_ptr(), buf.len() as u32) } as usize;
    if len == 0 || len >= buf.len() {
        return Err(FAILED);
    }
    Ok(PathBuf::from(
        String::from_utf16(&buf[..len]).map_err(|_| FAILED)?,
    ))
}

fn script(
    source: &str,
    package: &Release,
    discord: bool,
    youtube: bool,
) -> Result<String, &'static str> {
    if !safe_version(&package.version)
        || package.sha256.len() != 64
        || !package.sha256.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err(INVALID);
    }
    let domains = |enabled, list: &[&str]| {
        if enabled {
            list.join(",")
        } else {
            String::new()
        }
    };
    Ok(source
        .replace("{VERSION}", &package.version)
        .replace("{SIZE}", &package.size.to_string())
        .replace("{SHA256}", &package.sha256)
        .replace("{DISCORD}", &domains(discord, DISCORD_DOMAINS))
        .replace("{YOUTUBE}", &domains(youtube, YOUTUBE_DOMAINS)))
}

fn run_parser(code: &str, bytes: &[u8], inputs: &[u8]) -> Result<Vec<u8>, &'static str> {
    use std::{
        os::windows::process::CommandExt,
        process::{Command, Stdio},
    };
    let system = system_dir()?;
    let mut proc = Command::new(system.join(r"WindowsPowerShell\v1.0\powershell.exe"))
        .args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", code])
        .current_dir(system)
        .creation_flags(0x08000000)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| FAILED)?;
    let mut stdin = proc.stdin.take().ok_or(FAILED)?;
    let write = stdin.write_all(bytes).and_then(|_| stdin.write_all(inputs));
    drop(stdin);
    let output = proc.wait_with_output().map_err(|_| FAILED)?;
    if write.is_err() || !output.status.success() || output.stdout.len() > 4 * 1024 * 1024 {
        return Err(INCOMPATIBLE);
    }
    Ok(output.stdout)
}

// Validate the same snapshot used for launch before prompting for UAC.
// The script and command line never contain any user-supplied values.
fn preflight(package: &Release, bytes: &[u8], inputs: &[u8]) -> Result<(), &'static str> {
    if !package.verified(bytes) {
        return Err(INVALID);
    }
    let (source, _) = include_str!("zapret.ps1")
        .split_once("# Elevated entry point.")
        .ok_or(INCOMPATIBLE)?;
    let check = r#"
$reader = [IO.BinaryReader]::new([Console]::OpenStandardInput())
try {
    $data = $reader.ReadBytes({SIZE})
    $rules = Read-SbpRules $reader
} finally { $reader.Dispose() }
$archive = Open-SbpArchive $data
try {
    $null = Get-SbpArguments $rules.Text (Get-SbpResources $archive) (Get-SbpYouTube $archive) $rules.Discord $rules.YouTube
    [Console]::WriteLine('OK')
} finally { $archive.Dispose() }
"#;
    let code = script(&format!("{source}\n{check}"), package, false, false)?;
    match run_parser(&code, bytes, inputs) {
        Ok(v) if v == b"OK\r\n" || v == b"OK\n" => Ok(()),
        Err(FAILED) => Err(FAILED),
        _ => Err(local::BAD),
    }
}

// Preflight the exact same parser as the elevated launcher. Only fixed code
// from this application runs; .bat files are loaded as text from memory.
fn inspect(package: &Release, bytes: &[u8]) -> Result<Vec<(String, Vec<u8>)>, &'static str> {
    if !package.verified(bytes) {
        return Err(INVALID);
    }
    let (source, _) = include_str!("zapret.ps1")
        .split_once("# Elevated entry point.")
        .ok_or(INCOMPATIBLE)?;
    let inspect = r#"
$reader = [IO.BinaryReader]::new([Console]::OpenStandardInput())
try { $data = $reader.ReadBytes({SIZE}) } finally { $reader.Dispose() }
$names = Get-SbpStrategies $data '{DISCORD}' '{YOUTUBE}'
$buffer = [IO.MemoryStream]::new($data, $false)
$zip = [IO.Compression.ZipArchive]::new($buffer,[IO.Compression.ZipArchiveMode]::Read)
try {
    foreach ($name in $names) {
        $text = Read-SbpText $zip $name
        [Console]::WriteLine($name + ':' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($text)))
    }
} finally { $zip.Dispose(); $buffer.Dispose() }
"#;
    let code = script(&format!("{source}\n{inspect}"), package, true, true)?;
    let stdout = run_parser(&code, bytes, &[])?;
    let mut options = vec![];
    for line in std::str::from_utf8(&stdout)
        .map_err(|_| INCOMPATIBLE)?
        .lines()
    {
        let (file, encoded) = line.split_once(':').ok_or(INCOMPATIBLE)?;
        let name = strategy(file).ok_or(INCOMPATIBLE)?;
        options.push((
            name.to_owned(),
            STANDARD.decode(encoded).map_err(|_| INCOMPATIBLE)?,
        ));
    }
    if options.is_empty() || options.len() > 128 {
        return Err(INCOMPATIBLE);
    }
    options.sort_by_key(|(name, _)| {
        if name == "General" {
            (0, 0, name.clone())
        } else if let Some(n) = name.strip_prefix("ALT").and_then(|v| v.parse::<u16>().ok()) {
            (1, n, name.clone())
        } else {
            (2, 0, name.clone())
        }
    });
    Ok(options)
}

fn install(dir: &Path, package: &Release, bytes: &[u8], repair: bool) -> Result<(), &'static str> {
    let profiles = inspect(package, bytes)?;
    let strategies = profiles.iter().map(|(name, _)| name.clone()).collect();
    let files = local::defaults(profiles);
    let current = Installed {
        version: package.version.clone(),
        strategies,
        hashes: local::fingerprints(&files),
    };
    let json = serde_json::to_vec(&current).map_err(|_| FAILED)?;
    let path = rules(dir, &current.version);
    save(&archive(dir, &current.version), bytes).map_err(|_| local::UNAVAILABLE)?;
    if repair || !path.exists() {
        local::publish(&path, &files, repair)?;
    } else if !local::differences(&path, &current).is_empty() {
        // A leftover version directory is never silently overwritten.
        return Err("zapret_rules_modified");
    }
    save(&dir.join("Zapret/current.json"), &json).map_err(|_| local::UNAVAILABLE)
}

fn changed(dir: &Path, current: &Installed) -> Vec<String> {
    let mut changes = local::differences(&rules(dir, &current.version), current);
    if !archive(dir, &current.version).is_file() {
        changes.push(format!("zapret-discord-youtube-{}.zip", current.version));
    }
    changes
}

#[tauri::command]
pub async fn zapret_status() -> ZapretStatus {
    let root = base_dir();
    let current = root.as_ref().ok().and_then(|d| installed(d));
    let available = current.is_some();
    let mut rules_error = root.as_ref().err().copied();
    let rules_changed = match (&root, &current) {
        (Ok(dir), Some(data)) => changed(dir, data),
        _ => Vec::new(),
    };
    let data = current.unwrap_or_default();
    let running = sbp_runtime::zapret::running();
    let mut session = SESSION.lock().await;
    if let Some(owned) = session.as_ref()
        && !matches!(owned.pipe.try_read(&mut [0u8;1]),Err(e) if e.kind()==std::io::ErrorKind::WouldBlock)
    {
        session.take();
    }
    let active_strategy = session.as_ref().map(|s| s.strategy.clone());
    let active_discord = session.as_ref().is_some_and(|s| s.discord);
    let active_youtube = session.as_ref().is_some_and(|s| s.youtube);
    let fingerprint = session.as_ref().map(|s| s.fingerprint);
    drop(session);
    let rules_restart = match (&root, &active_strategy, fingerprint) {
        (Ok(dir), Some(strategy), Some(expected)) => {
            match local::snapshot(
                &rules(dir, &data.version),
                strategy,
                active_discord,
                active_youtube,
            ) {
                Ok(snapshot) => <[u8; 32]>::from(Sha256::digest(&snapshot)) != expected,
                Err(code) => {
                    rules_error = Some(code);
                    true
                }
            }
        }
        _ => false,
    };
    let preferences = automatic::preferences();
    ZapretStatus {
        running,
        available,
        rules_error,
        rules_changed,
        rules_restart,
        owned: active_strategy.is_some(),
        version: data.version,
        strategies: data.strategies,
        latest: LATEST.lock().await.as_ref().map(|r| r.version.clone()),
        active_strategy,
        active_discord,
        active_youtube,
        auto_update: preferences.auto_update,
        auto_vpn: preferences.auto_vpn,
        update_error: *automatic::UPDATE_ERROR.lock().await,
    }
}

#[tauri::command]
pub async fn check_zapret_update() -> Result<ZapretStatus, &'static str> {
    // A GitHub outage must not hide a local difference or disable repair.
    match release::latest().await {
        Ok(latest) => {
            *LATEST.lock().await = Some(latest);
            *automatic::UPDATE_ERROR.lock().await = None;
        }
        Err(code) => *automatic::UPDATE_ERROR.lock().await = Some(code),
    }
    Ok(zapret_status().await)
}

#[tauri::command]
pub async fn download_zapret() -> Result<ZapretStatus, &'static str> {
    let _guard = START.lock().await;
    if sbp_runtime::zapret::running() {
        return Err("zapret_stop_first");
    }
    refresh(false).await?;
    *automatic::UPDATE_ERROR.lock().await = None;
    Ok(zapret_status().await)
}

async fn refresh(background: bool) -> Result<(), &'static str> {
    let _refresh = REFRESH.lock().await;
    let dir = base_dir()?;
    // The automatic check may have queued just before an uninstall.
    if background && installed(&dir).is_none() {
        return Ok(());
    }
    let package = match release::latest().await {
        Ok(latest) => latest,
        Err(_) if installed(&dir).is_none() => release::by_version("2.0.0").await?,
        Err(e) => return Err(e),
    };
    if let Some(current) = installed(&dir) {
        if current.version == package.version || (background && !changed(&dir, &current).is_empty())
        {
            *LATEST.lock().await = Some(package);
            return Ok(());
        }
        let parts = |version: &str| {
            version
                .split('.')
                .filter_map(|s| s.parse::<u32>().ok())
                .collect::<Vec<_>>()
        };
        if parts(&current.version) > parts(&package.version) {
            return Err(INCOMPATIBLE);
        }
    }
    let bytes = match read_bounded(&archive(&dir, &package.version), package.size)
        .filter(|b| package.verified(b))
    {
        Some(bytes) => bytes,
        None => package.download().await?,
    };
    let package = tokio::task::spawn_blocking(move || {
        if !background || installed(&dir).is_some_and(|current| changed(&dir, &current).is_empty())
        {
            install(&dir, &package, &bytes, false)?;
        }
        Ok::<_, &'static str>(package)
    })
    .await
    .map_err(|_| FAILED)??;
    *LATEST.lock().await = Some(package);
    Ok(())
}

async fn trusted(version: &str) -> Result<Release, &'static str> {
    let known = LATEST.lock().await.clone();
    match known.filter(|r| r.version == version) {
        Some(info) => Ok(info),
        None => release::by_version(version).await,
    }
}

#[tauri::command]
pub async fn repair_zapret_rules() -> Result<ZapretStatus, &'static str> {
    let _start = START.lock().await;
    let _refresh = REFRESH.lock().await;
    if sbp_runtime::zapret::running() {
        return Err("zapret_stop_first");
    }
    let dir = base_dir()?;
    let current = installed(&dir).ok_or(MISSING)?;
    if !changed(&dir, &current).is_empty() {
        let package = trusted(&current.version).await?;
        let bytes = match read_bounded(&archive(&dir, &current.version), package.size)
            .filter(|b| package.verified(b))
        {
            Some(data) => data,
            None => package.download().await?,
        };
        tokio::task::spawn_blocking(move || install(&dir, &package, &bytes, true))
            .await
            .map_err(|_| FAILED)??;
    }
    Ok(zapret_status().await)
}

#[tauri::command]
pub async fn uninstall_zapret() -> Result<ZapretStatus, &'static str> {
    let _start = START.try_lock().map_err(|_| "zapret_busy")?;
    let _refresh = REFRESH.try_lock().map_err(|_| "zapret_busy")?;
    let status = zapret_status().await;
    if status.running || status.owned {
        return Err("zapret_stop_required");
    }
    let dir = base_dir()?;
    pause_automatic();
    tokio::task::spawn_blocking(move || local::uninstall(&dir))
        .await
        .map_err(|_| "zapret_remove_failed")??;
    *LATEST.lock().await = None;
    *automatic::UPDATE_ERROR.lock().await = None;
    Ok(zapret_status().await)
}

#[tauri::command]
pub fn open_zapret_folder() -> Result<(), &'static str> {
    let _guard = START.try_lock().map_err(|_| "zapret_busy")?;
    let dir = base_dir()?;
    let current = installed(&dir).ok_or(MISSING)?;
    let system = system_dir()?;
    let explorer = system.parent().ok_or(FAILED)?.join("explorer.exe");
    std::fs::create_dir_all(rules(&dir, &current.version)).map_err(|_| local::UNAVAILABLE)?;
    std::process::Command::new(explorer)
        .arg(rules(&dir, &current.version))
        .spawn()
        .map_err(|_| FAILED)?;
    Ok(())
}

#[tauri::command]
pub async fn stop_zapret() -> Result<ZapretStatus, &'static str> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let _guard = START.lock().await;
    pause_automatic();
    if let Some(Session { mut pipe, .. }) = SESSION.lock().await.take()
        && pipe.write_all(&[0]).await.is_ok()
    {
        let _ = tokio::time::timeout(Duration::from_secs(5), pipe.read_u8()).await;
    }
    Ok(zapret_status().await)
}

#[tauri::command]
pub async fn start_zapret(
    discord: bool,
    youtube: bool,
    strategy: String,
) -> Result<ZapretStatus, &'static str> {
    let _guard = START.lock().await;
    if !discord && !youtube {
        return Err(FAILED);
    }
    if sbp_runtime::zapret::running() {
        return Ok(zapret_status().await);
    }
    let dir = base_dir()?;
    let current = installed(&dir).ok_or(MISSING)?;
    if !current.strategies.contains(&strategy) {
        return Err(MISSING);
    }
    // Never use an archive checksum read from user-writable metadata to authorize elevation.
    // A verified update should launch immediately even if GitHub becomes
    // unreachable between the download and the user's click on Start.
    let package = trusted(&current.version).await?;
    let bytes = read_bounded(&archive(&dir, &package.version), package.size)
        .filter(|b| package.verified(b))
        .ok_or(INVALID)?;
    if !sbp_runtime::zapret::running() {
        let inputs = local::snapshot(&rules(&dir, &current.version), &strategy, discord, youtube)?;
        let (package, bytes, inputs) = tokio::task::spawn_blocking(move || {
            preflight(&package, &bytes, &inputs)?;
            Ok::<_, &'static str>((package, bytes, inputs))
        })
        .await
        .map_err(|_| FAILED)??;
        let pipe = launch(&package, &bytes, &inputs).await?;
        *SESSION.lock().await = Some(Session {
            pipe,
            fingerprint: Sha256::digest(&inputs).into(),
            strategy,
            discord,
            youtube,
        });
        automatic::arm(discord, youtube);
    }
    let status = zapret_status().await;
    if !status.running || !status.owned {
        return Err(FAILED);
    }
    Ok(status)
}

fn command(pipe: &str, package: &Release) -> Result<String, &'static str> {
    let script = script(include_str!("zapret.ps1"), package, false, false)?.replace("{PIPE}", pipe);
    if script.contains(['"', '\0']) || script.len() > 30000 {
        return Err(FAILED);
    }
    Ok(format!(
        "-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -Command \"{script}\""
    ))
}

fn elevate(parameters: String) -> Result<(), &'static str> {
    use std::{ffi::c_void, os::windows::ffi::OsStrExt, ptr};
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetSystemDirectoryW(path: *mut u16, len: u32) -> u32;
    }
    #[link(name = "shell32")]
    unsafe extern "system" {
        fn ShellExecuteW(
            hwnd: *mut c_void,
            operation: *const u16,
            file: *const u16,
            parameters: *const u16,
            directory: *const u16,
            show: i32,
        ) -> *mut c_void;
    }
    let mut system = [0u16; 32768];
    let len = unsafe { GetSystemDirectoryW(system.as_mut_ptr(), system.len() as u32) } as usize;
    if len == 0 || len >= system.len() {
        return Err(FAILED);
    }
    let directory = PathBuf::from(String::from_utf16(&system[..len]).map_err(|_| FAILED)?);
    let ps = directory.join(r"WindowsPowerShell\v1.0\powershell.exe");
    let file = ps.as_os_str().encode_wide().chain([0]).collect::<Vec<_>>();
    let verb = "runas".encode_utf16().chain([0]).collect::<Vec<_>>();
    let args = parameters.encode_utf16().chain([0]).collect::<Vec<_>>();
    // Hide the host from creation. The normal Windows consent prompt still
    // belongs to runas. SBP controls the component through the session pipe.
    const SW_HIDE: i32 = 0;
    let result = unsafe {
        ShellExecuteW(
            ptr::null_mut(),
            verb.as_ptr(),
            file.as_ptr(),
            args.as_ptr(),
            system.as_ptr(),
            SW_HIDE,
        ) as usize
    };
    if result > 32 {
        Ok(())
    } else if std::io::Error::last_os_error().raw_os_error() == Some(1223) {
        Err("zapret_cancelled")
    } else {
        Err(FAILED)
    }
}

async fn launch(
    package: &Release,
    bytes: &[u8],
    inputs: &[u8],
) -> Result<NamedPipeServer, &'static str> {
    use tokio::io::AsyncReadExt;
    use tokio::{io::AsyncWriteExt, net::windows::named_pipe::ServerOptions, time};
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|_| FAILED)?
        .as_nanos();
    let name = format!("sbp-zapret-{}-{nonce}", std::process::id());
    let mut pipe = ServerOptions::new()
        .first_pipe_instance(true)
        .reject_remote_clients(true)
        .create(format!(r"\\.\pipe\{name}"))
        .map_err(|_| FAILED)?;
    let parameters = command(&name, package)?;
    tokio::task::spawn_blocking(move || elevate(parameters))
        .await
        .map_err(|_| FAILED)??;
    time::timeout(Duration::from_secs(15), async {
        pipe.connect().await?;
        pipe.write_all(bytes).await?;
        pipe.write_all(inputs).await
    })
    .await
    .map_err(|_| FAILED)?
    .map_err(|_| FAILED)?;
    if matches!(
        time::timeout(Duration::from_secs(15), pipe.read_u8()).await,
        Ok(Ok(1))
    ) {
        return Ok(pipe);
    }
    Err(FAILED)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_known_safe_file_names() {
        for value in [
            "../path",
            "ALT12'",
            "ALT\n2",
            "ALT;4",
            "script.bat",
            "",
            "a\\b",
        ] {
            assert!(filename(value).is_err());
        }
        for name in ["General", "ALT12", "FAKE TLS AUTO ALT4"] {
            assert_eq!(strategy(&filename(name).unwrap()), Some(name));
        }
        for version in ["2.0.0'", "2/0/1", "2.1", "v2.0.0", "2.0.2.1", "3.0.0"] {
            assert!(!safe_version(version));
        }
    }
    #[tokio::test]
    async fn elevated_command_uses_fixed_templates() {
        let baseline = release::by_version("2.0.0").await.unwrap();
        {
            let code = command("sbp-test", &baseline).unwrap();
            assert!(
                code.starts_with(
                    "-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -Command "
                )
            );
            assert!(code.contains("$start.UseShellExecute = $false"));
            assert!(code.contains("$start.CreateNoWindow = $true"));
            assert!(!code.contains("RawUI"));
            assert!(code.contains(&baseline.sha256));
            assert!(code.contains("Read-SbpRules $reader"));
            assert!(
                !code.contains("{VERSION}")
                    && !code.contains("{FILENAME}")
                    && !code.contains("{SIZE}")
            );
            assert_eq!(code.matches('"').count(), 2);
            assert!(!code.contains("ExecutionPolicy"));
        }
    }
    #[tokio::test]
    #[ignore = "Uses a local, verified Flowseal 2.0.0 archive, no UAC"]
    async fn offline_install_and_failed_update() {
        let dir = tempfile::tempdir().unwrap();
        let package = release::by_version("2.0.0").await.unwrap();
        let mut bytes = std::fs::read(std::env::var_os("SBP_ZAPRET_TEST_ZIP").unwrap()).unwrap();
        install(dir.path(), &package, &bytes, false).unwrap();
        let current = installed(dir.path()).unwrap();
        assert_eq!(current.strategies.len(), 24);
        assert!(current.strategies.iter().any(|s| s == "ALT12"));
        assert!(
            rules(dir.path(), "2.0.0").read_dir().unwrap().all(|e| e
                .unwrap()
                .path()
                .extension()
                .unwrap()
                == "txt")
        );
        bytes[75] ^= 2;
        assert_eq!(
            install(dir.path(), &package, &bytes, false).unwrap_err(),
            INVALID
        );
        assert!(package.verified(&std::fs::read(archive(dir.path(), "2.0.0")).unwrap()));
        assert_eq!(
            installed(dir.path()).unwrap().strategies,
            current.strategies
        );
    }
    #[tokio::test]
    #[ignore = "Read-only local ZIP, runs the parser without UAC"]
    async fn offline_rules_edit_check_repair_and_migrate() {
        let sandbox = tempfile::tempdir().unwrap();
        let dir = sandbox.path().join("портативное приложение");
        let p = release::by_version("2.0.0").await.unwrap();
        let bytes = std::fs::read(std::env::var_os("SBP_ZAPRET_TEST_ZIP").unwrap()).unwrap();
        install(&dir, &p, &bytes, false).unwrap();
        let original = installed(&dir).unwrap();
        let path = rules(&dir, &p.version);
        assert!(changed(&dir, &original).is_empty());
        let initial = local::snapshot(&path, "ALT12", true, true).unwrap();
        preflight(&p, &bytes, &initial).unwrap();
        let alt = path.join("general-ALT12.txt");
        let other = std::fs::read(path.join("general-General.txt")).unwrap();
        assert_ne!(other, std::fs::read(&alt).unwrap());
        std::fs::write(&alt, &other).unwrap();
        std::fs::write(
            path.join("Discord.txt"),
            b"\xef\xbb\xbf# test\r\nVoice.EXAMPLE.org\r\nvoice.example.org\r\n",
        )
        .unwrap();
        let user = local::snapshot(&path, "ALT12", true, true).unwrap();
        assert_ne!(initial, user);
        assert!(user[4..].starts_with(&other));
        assert!(user.windows(17).any(|p| p == b"voice.example.org"));
        preflight(&p, &bytes, &user).unwrap();
        assert_eq!(
            changed(&dir, &original),
            ["Discord.txt", "general-ALT12.txt"]
        );
        // A refresh is not a request to discard local changes.
        assert_eq!(
            install(&dir, &p, &bytes, false),
            Err("zapret_rules_modified")
        );
        assert_eq!(local::snapshot(&path, "ALT12", true, true).unwrap(), user);
        // Old preview directories are migrated once, without blessing edits as defaults.
        let old = sandbox.path().join("old");
        std::fs::create_dir_all(old.join("Zapret")).unwrap();
        std::fs::write(
            old.join("Zapret/current.json"),
            serde_json::to_vec(
                &serde_json::json!({"version":p.version,"strategies":original.strategies}),
            )
            .unwrap(),
        )
        .unwrap();
        std::fs::write(
            old.join(format!("zapret-discord-youtube-{}.zip", p.version)),
            &bytes,
        )
        .unwrap();
        let prev = rules(&old, &p.version);
        std::fs::create_dir_all(&prev).unwrap();
        for f in path.read_dir().unwrap().flatten() {
            std::fs::copy(f.path(), prev.join(f.file_name())).unwrap();
        }
        let upgraded = sandbox.path().join("new");
        local::migrate(&old, &upgraded).unwrap();
        assert_eq!(
            changed(&upgraded, &installed(&upgraded).unwrap()),
            ["Discord.txt", "general-ALT12.txt"]
        );
        let migrated = rules(&upgraded, &p.version);
        assert_eq!(
            local::snapshot(&migrated, "ALT12", true, true).unwrap(),
            user
        );
        std::fs::write(migrated.join("Discord.txt"), "second.example.org").unwrap();
        local::migrate(&old, &upgraded).unwrap();
        assert_eq!(
            std::fs::read_to_string(migrated.join("Discord.txt")).unwrap(),
            "second.example.org"
        );
        std::fs::remove_file(path.join("YouTube.txt")).unwrap();
        assert_eq!(
            changed(&dir, &original),
            ["Discord.txt", "YouTube.txt", "general-ALT12.txt"]
        );
        assert_eq!(
            local::snapshot(&path, "ALT12", true, true).unwrap_err(),
            local::UNAVAILABLE
        );
        assert!(local::snapshot(&path, "ALT12", true, false).is_ok());
        std::fs::write(&alt, "invalid input").unwrap();
        let bad = local::snapshot(&path, "ALT12", true, false).unwrap();
        assert_eq!(preflight(&p, &bytes, &bad), Err(local::BAD));
        std::fs::write(path.join("note.txt"), b"preserve").unwrap();
        install(&dir, &p, &bytes, true).unwrap();
        let backup = path
            .parent()
            .unwrap()
            .read_dir()
            .unwrap()
            .flatten()
            .find(|e| e.file_name().to_string_lossy().starts_with("rules-backup-"))
            .unwrap()
            .path();
        assert_eq!(std::fs::read(backup.join("note.txt")).unwrap(), b"preserve");
        assert_eq!(
            std::fs::read(backup.join("general-ALT12.txt")).unwrap(),
            b"invalid input"
        );
        assert!(changed(&dir, &installed(&dir).unwrap()).is_empty());
        assert_eq!(
            local::snapshot(&path, "ALT12", true, true).unwrap(),
            initial
        );
    }
    #[tokio::test]
    #[ignore = "Checks official release and installs rules for this user, no UAC"]
    async fn interactive_download() {
        if std::env::var("SBP_ZAPRET_DOWNLOAD").as_deref() != Ok("1") {
            return;
        }
        let latest = check_zapret_update().await.unwrap().latest.unwrap();
        let current = download_zapret().await.unwrap();
        assert!(current.available && current.version == latest);
        println!(
            "{} supported strategies, version {}",
            current.strategies.len(),
            current.version
        );
    }
    #[tokio::test]
    #[ignore = "Interactive Windows UAC confirmation required"]
    async fn interactive_launch() {
        if std::env::var("SBP_ZAPRET_INTERACTIVE").as_deref() != Ok("1") {
            return;
        }
        assert!(!sbp_runtime::zapret::running());
        let state = start_zapret(true, true, "ALT12".into()).await.unwrap();
        assert!(state.running && state.available && state.owned);
        assert!(state.active_discord && state.active_youtube);
        assert_eq!(state.active_strategy.as_deref(), Some("ALT12"));
        println!("SBP Zapret ready for direct checks");
        tokio::time::sleep(Duration::from_secs(90)).await;
        let state = stop_zapret().await.unwrap();
        assert!(!state.owned && !state.running);
    }
}
