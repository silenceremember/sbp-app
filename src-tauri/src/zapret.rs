//! Zapret is an optional component, updated independently from SBP App.
//! No scripts or binaries in the user-writable rules folder are ever executed.
#[path = "zapret_release.rs"]
mod release;
#[path = "zapret_auto.rs"]
pub(super) mod automatic;
pub(super) use automatic::{maintain,pause_automatic};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use release::Release;
use sbp_runtime::zapret::{DISCORD_DOMAINS, YOUTUBE_DOMAINS};
use serde::{Deserialize, Serialize};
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
    update_error: Option<&'static str>,
}

#[derive(Deserialize, Serialize, Default)]
struct Installed {
    version: String,
    strategies: Vec<String>,
}

fn base_dir() -> Result<PathBuf, &'static str> {
    let path = PathBuf::from(std::env::var_os("LOCALAPPDATA").ok_or(FAILED)?);
    if !path.is_absolute() {
        return Err(FAILED);
    }
    Ok(path.join("app.sbp.client").join("components"))
}

fn archive(dir: &Path, version: &str) -> PathBuf {
    dir.join(format!("zapret-discord-youtube-{version}.zip"))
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
        || !archive(dir, &value.version).is_file()
        || !rules(dir, &value.version).is_dir()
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

// Preflight the exact same parser as the elevated launcher. Only fixed code
// from this application runs; .bat files are loaded as text from memory.
fn inspect(package: &Release, bytes: &[u8]) -> Result<Vec<(String, Vec<u8>)>, &'static str> {
    use std::{
        os::windows::process::CommandExt,
        process::{Command, Stdio},
    };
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
    let system = system_dir()?;
    let mut proc = Command::new(system.join(r"WindowsPowerShell\v1.0\powershell.exe"))
        .args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            &code,
        ])
        .current_dir(system)
        .creation_flags(0x08000000)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| FAILED)?;
    let write = proc.stdin.take().ok_or(FAILED)?.write_all(bytes);
    let output = proc.wait_with_output().map_err(|_| FAILED)?;
    if write.is_err() || !output.status.success() || output.stdout.len() > 4 * 1024 * 1024 {
        return Err(INCOMPATIBLE);
    }
    let mut options = vec![];
    for line in std::str::from_utf8(&output.stdout)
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

fn install(dir: &Path, package: &Release, bytes: &[u8]) -> Result<(), &'static str> {
    let profiles = inspect(package, bytes)?;
    let path = rules(dir, &package.version);
    let mut strategies = vec![];
    for (name, content) in profiles {
        save(&path.join(format!("general-{name}.txt")), &content).map_err(|_| FAILED)?;
        strategies.push(name);
    }
    for (name, domains) in [("Discord", DISCORD_DOMAINS), ("YouTube", YOUTUBE_DOMAINS)] {
        save(
            &path.join(format!("{name}.txt")),
            domains.join("\r\n").as_bytes(),
        )
        .map_err(|_| FAILED)?;
    }
    let current = Installed {
        version: package.version.clone(),
        strategies,
    };
    let json = serde_json::to_vec(&current).map_err(|_| FAILED)?;
    save(&archive(dir, &package.version), bytes).map_err(|_| FAILED)?;
    // The last atomic rename activates the new package. Failed downloads,
    // interrupted unpacking or unsupported layouts leave the previous version.
    save(&dir.join("Zapret/current.json"), &json).map_err(|_| FAILED)
}

#[tauri::command]
pub async fn zapret_status() -> ZapretStatus {
    let current = base_dir().ok().and_then(|d| installed(&d));
    let available = current.is_some();
    let data = current.unwrap_or_default();
    let running = sbp_runtime::zapret::running();
    let mut session = SESSION.lock().await;
    if let Some(owned) = session.as_ref() {
        if !matches!(owned.pipe.try_read(&mut [0u8;1]),Err(e) if e.kind()==std::io::ErrorKind::WouldBlock)
        {
            session.take();
        }
    }
    let active_strategy = session.as_ref().map(|s| s.strategy.clone());
    let active_discord = session.as_ref().is_some_and(|s| s.discord);
    let active_youtube = session.as_ref().is_some_and(|s| s.youtube);
    drop(session);
    let preferences=automatic::preferences();
    ZapretStatus {
        running,
        available,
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
    let latest = release::latest().await?;
    *LATEST.lock().await = Some(latest);
    *automatic::UPDATE_ERROR.lock().await=None;
    Ok(zapret_status().await)
}

#[tauri::command]
pub async fn download_zapret() -> Result<ZapretStatus, &'static str> {
    let _guard = START.lock().await;
    if sbp_runtime::zapret::running() {
        return Err("zapret_stop_first");
    }
    refresh(false).await?;
    *automatic::UPDATE_ERROR.lock().await=None;
    Ok(zapret_status().await)
}

async fn refresh(background: bool) -> Result<(), &'static str> {
    let _refresh = REFRESH.lock().await;
    let dir = base_dir()?;
    let package = match release::latest().await {
        Ok(latest) => latest,
        Err(_) if installed(&dir).is_none() => release::by_version("2.0.0").await?,
        Err(e) => return Err(e),
    };
    if let Some(current) = installed(&dir) {
        if background && current.version == package.version {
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
        install(&dir, &package, &bytes)?;
        Ok::<_, &'static str>(package)
    })
    .await
    .map_err(|_| FAILED)??;
    *LATEST.lock().await = Some(package);
    Ok(())
}

#[tauri::command]
pub fn open_zapret_folder() -> Result<(), &'static str> {
    let dir = base_dir()?;
    let current = installed(&dir).ok_or(MISSING)?;
    let system = system_dir()?;
    let explorer = system.parent().ok_or(FAILED)?.join("explorer.exe");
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
    if let Some(Session { mut pipe, .. }) = SESSION.lock().await.take() {
        if pipe.write_all(&[0]).await.is_ok() {
            let _ = tokio::time::timeout(Duration::from_secs(5), pipe.read_u8()).await;
        }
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
    let known = LATEST.lock().await.clone();
    let package = match known.filter(|r| r.version == current.version) {
        Some(info) => info,
        None => release::by_version(&current.version).await?,
    };
    let bytes = read_bounded(&archive(&dir, &package.version), package.size)
        .filter(|b| package.verified(b))
        .ok_or(INVALID)?;
    if !sbp_runtime::zapret::running() {
        let pipe = launch(&package, &bytes, &strategy, discord, youtube).await?;
        *SESSION.lock().await = Some(Session {
            pipe,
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

fn command(
    pipe: &str,
    package: &Release,
    name: &str,
    discord: bool,
    youtube: bool,
) -> Result<String, &'static str> {
    let script = script(include_str!("zapret.ps1"), package, discord, youtube)?
        .replace("{PIPE}", pipe)
        .replace("{FILENAME}", &filename(name)?);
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
    strategy: &str,
    discord: bool,
    youtube: bool,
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
    let parameters = command(&name, package, strategy, discord, youtube)?;
    tokio::task::spawn_blocking(move || elevate(parameters))
        .await
        .map_err(|_| FAILED)??;
    time::timeout(Duration::from_secs(15), async {
        pipe.connect().await?;
        pipe.write_all(bytes).await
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
        for (discord, youtube) in [(true, true), (false, true), (true, false)] {
            let code = command("sbp-test", &baseline, "ALT12", discord, youtube).unwrap();
            assert!(code.starts_with("-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -Command "));
            assert!(code.contains("$start.UseShellExecute = $false"));
            assert!(code.contains("$start.CreateNoWindow = $true"));
            assert!(!code.contains("RawUI"));
            assert!(code.contains(&baseline.sha256));
            assert!(code.contains("general (ALT12).bat"));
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
        install(dir.path(), &package, &bytes).unwrap();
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
        assert_eq!(install(dir.path(), &package, &bytes).unwrap_err(), INVALID);
        assert!(package.verified(&std::fs::read(archive(dir.path(), "2.0.0")).unwrap()));
        assert_eq!(
            installed(dir.path()).unwrap().strategies,
            current.strategies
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
