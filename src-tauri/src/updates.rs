use super::AppState;
#[cfg(not(any(windows, target_os = "android")))]
use sbp_core::subscription::SubscriptionSource;
use sbp_core::{
    subscription,
    updates::{self, Artifact},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    io::{Read, Write},
    path::{Path, PathBuf},
};
use tauri::{Manager, State};
use tokio::sync::{Mutex, RwLock};

#[derive(Clone, Default, Serialize)]
pub struct View {
    pub state: String,
    pub version: Option<String>,
    pub notes: String,
    pub downloaded: u64,
    pub total: u64,
    pub last_checked: i64,
    pub error: Option<String>,
}
#[derive(Default, Serialize, Deserialize)]
struct Ledger {
    highest_sequence: u64,
}
#[cfg(not(any(windows, target_os = "android")))]
struct Source {
    base: url::Url,
    token: String,
    pin: String,
}
#[cfg(any(windows, target_os = "android"))]
struct Source;
struct Candidate {
    artifact: Artifact,
    envelope: Vec<u8>,
    source: Source,
}
pub struct Updater {
    directory: PathBuf,
    operation: Mutex<()>,
    view: RwLock<View>,
    candidate: Mutex<Option<Candidate>>,
}
impl Updater {
    pub fn new(directory: PathBuf) -> Self {
        let mut view = View {
            state: "idle".into(),
            ..Default::default()
        };
        #[cfg(windows)]
        if std::fs::read(directory.join("update-result.json"))
            .is_ok_and(|bytes| bytes == br#"{"success":false}"#)
        {
            view.state = "error".into();
            view.error = Some("update_install_failed".into());
            let _ = std::fs::remove_file(directory.join("update-result.json"));
        }
        Self {
            directory,
            operation: Mutex::new(()),
            view: RwLock::new(view),
            candidate: Mutex::new(None),
        }
    }
    fn highest(&self) -> u64 {
        std::fs::read(self.directory.join("ledger.json"))
            .ok()
            .and_then(|b| serde_json::from_slice::<Ledger>(&b).ok())
            .unwrap_or_default()
            .highest_sequence
    }
    fn save(&self, name: &str, bytes: &[u8]) -> Result<(), String> {
        std::fs::create_dir_all(&self.directory).map_err(|_| "update_storage_failed")?;
        let mut temp = tempfile::NamedTempFile::new_in(&self.directory)
            .map_err(|_| "update_storage_failed")?;
        temp.write_all(bytes)
            .and_then(|_| temp.as_file().sync_all())
            .map_err(|_| "update_storage_failed")?;
        temp.persist(self.directory.join(name))
            .map_err(|_| "update_storage_failed")?;
        Ok(())
    }
}
fn target() -> String {
    if cfg!(target_os = "android") {
        format!("android-{}", std::env::consts::ARCH)
    } else {
        let portable = std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(|p| p.join("portable.flag").exists()))
            .unwrap_or(false);
        #[cfg(windows)]
        let portable = portable || super::portable::launcher().is_some();
        format!(
            "windows-{}{}",
            std::env::consts::ARCH,
            if portable { "-portable" } else { "" }
        )
    }
}
#[cfg(any(windows, target_os = "android"))]
fn sources(_: &AppState) -> Result<Vec<Source>, String> {
    Ok(vec![Source])
}

#[cfg(any(windows, target_os = "android"))]
fn github_redirect_allowed(url: &url::Url) -> bool {
    url.scheme() == "https"
        && url.port_or_known_default() == Some(443)
        && url.username().is_empty()
        && url.password().is_none()
        && matches!(
            url.host_str(),
            Some(
                "github.com"
                    | "release-assets.githubusercontent.com"
                    | "objects.githubusercontent.com"
                    | "github-releases.githubusercontent.com"
            )
        )
}

#[cfg(any(windows, target_os = "android"))]
impl Source {
    fn request(url: url::Url) -> Result<reqwest::RequestBuilder, String> {
        let client = reqwest::Client::builder()
            .https_only(true)
            .read_timeout(std::time::Duration::from_secs(30))
            .user_agent(concat!("SBP-App/", env!("CARGO_PKG_VERSION")))
            .connect_timeout(std::time::Duration::from_secs(10))
            .timeout(std::time::Duration::from_secs(
                if cfg!(target_os = "android") { 600 } else { 30 },
            ))
            .redirect(reqwest::redirect::Policy::custom(|attempt| {
                if attempt.previous().len() > 5 || !github_redirect_allowed(attempt.url()) {
                    attempt.error("update_source_invalid")
                } else {
                    attempt.follow()
                }
            }))
            .build()
            .map_err(|_| "update_server_unavailable")?;
        Ok(client.get(url))
    }

    fn manifest(&self) -> Result<reqwest::RequestBuilder, String> {
        let url = url::Url::parse(if cfg!(target_os = "android") {
            "https://raw.githubusercontent.com/silenceremember/sbp-app/master/release/android.json"
        } else {
            "https://raw.githubusercontent.com/silenceremember/sbp-app/master/release/latest.json"
        })
        .map_err(|_| "update_source_invalid")?;
        Ok(Self::request(url)?.timeout(std::time::Duration::from_secs(30)))
    }

    fn asset(&self, version: &str, filename: &str) -> Result<reqwest::RequestBuilder, String> {
        let tag = format!("v{version}");
        let mut url =
            url::Url::parse("https://github.com/silenceremember/sbp-app/releases/download")
                .map_err(|_| "update_source_invalid")?;
        url.path_segments_mut()
            .map_err(|_| "update_source_invalid")?
            .extend([tag.as_str(), filename]);
        Self::request(url)
    }
}

#[cfg(not(any(windows, target_os = "android")))]
impl Source {
    fn request(&self, path: &str) -> Result<reqwest::RequestBuilder, String> {
        let url = self.base.join(path).map_err(|_| "update_source_invalid")?;
        Ok(sbp_runtime::subscriptions::client(&self.pin)?
            .get(url)
            .bearer_auth(&self.token))
    }

    fn manifest(&self) -> Result<reqwest::RequestBuilder, String> {
        self.request("latest.json")
    }

    fn asset(&self, _version: &str, filename: &str) -> Result<reqwest::RequestBuilder, String> {
        self.request(&format!("assets/{filename}"))
    }
}

#[cfg(not(any(windows, target_os = "android")))]
fn sources(state: &AppState) -> Result<Vec<Source>, String> {
    let guard = state.store.lock().map_err(|_| "state_unavailable")?;
    let store = guard.as_ref().ok_or("settings_loading")?;
    let mut sources = Vec::new();
    for saved in &store.library.subscriptions {
        if saved.manifest.schema != "linker.subscription.v1"
            || !saved.manifest.available_at(subscription::now())
        {
            continue;
        }
        let parsed = SubscriptionSource::parse(&saved.url)?;
        let mut base = parsed.manifest_url().clone();
        base.set_port(Some(9444))
            .map_err(|_| "update_source_invalid")?;
        base.set_path("/v1/");
        sources.push(Source {
            base,
            token: parsed.bearer_token().into(),
            pin: saved.certificate_sha256.clone(),
        });
    }
    if sources.is_empty() {
        return Err("update_subscription_required".into());
    }
    Ok(sources)
}
async fn check(state: &AppState, updater: &Updater) -> Result<(), String> {
    let sources = sources(state)?;
    updater.view.write().await.state = "checking".into();
    let mut error = "update_server_unavailable".to_owned();
    for source in sources {
        let result = async {
            let mut response = source
                .manifest()?
                .send()
                .await
                .map_err(|_| "update_server_unavailable")?;
            if !response.status().is_success() {
                return Err("update_server_unavailable".into());
            }
            let mut bytes = Vec::new();
            while let Some(chunk) = response
                .chunk()
                .await
                .map_err(|_| "update_server_unavailable")?
            {
                if bytes.len() + chunk.len() > 128 * 1024 {
                    return Err("update_manifest_too_large".into());
                }
                bytes.extend(chunk);
            }
            let release = updates::verify(&bytes, updater.highest(), subscription::now())?;
            let artifact = release
                .artifacts
                .get(&target())
                .cloned()
                .ok_or("update_target_unavailable")?;
            if cfg!(target_os = "android")
                && (artifact.kind != "apk" || !artifact.filename.ends_with(".apk"))
            {
                return Err("update_artifact_invalid".into());
            }
            let newer = updates::is_newer(&release.version, env!("CARGO_PKG_VERSION"))?;
            updater.save(
                "ledger.json",
                &serde_json::to_vec(&Ledger {
                    highest_sequence: release.sequence,
                })
                .map_err(|_| "update_storage_failed")?,
            )?;
            // Rechecking the same signed release must not discard a ready
            // installation or trigger another full download on every launch.
            let ready = newer
                && std::fs::read(updater.directory.join("release.signed.json"))
                    .is_ok_and(|cached| cached == bytes)
                && verify_file(&package_path(updater, &artifact), &artifact).is_ok();
            let mut view = updater.view.write().await;
            *view = View {
                state: if ready {
                    "ready"
                } else if newer {
                    "available"
                } else {
                    "up_to_date"
                }
                .into(),
                downloaded: if ready { artifact.size } else { 0 },
                version: Some(release.version.clone()),
                notes: release.notes.clone(),
                total: artifact.size,
                last_checked: subscription::now(),
                ..Default::default()
            };
            drop(view);
            *updater.candidate.lock().await = if newer {
                Some(Candidate {
                    artifact,
                    envelope: bytes,
                    source,
                })
            } else {
                None
            };
            Ok::<(), String>(())
        }
        .await;
        match result {
            Ok(()) => return Ok(()),
            Err(e) => error = e,
        }
    }
    Err(error)
}
async fn download(updater: &Updater) -> Result<(), String> {
    let guard = updater.candidate.lock().await;
    let candidate = guard.as_ref().ok_or("update_check_required")?;
    let release = updates::verify(&candidate.envelope, updater.highest(), subscription::now())?;
    let mut response = candidate
        .source
        .asset(&release.version, &candidate.artifact.filename)?
        .timeout(std::time::Duration::from_secs(900))
        .send()
        .await
        .map_err(|_| "update_download_failed")?;
    if !response.status().is_success() {
        return Err("update_download_failed".into());
    }
    std::fs::create_dir_all(&updater.directory).map_err(|_| "update_storage_failed")?;
    let mut file =
        tempfile::NamedTempFile::new_in(&updater.directory).map_err(|_| "update_storage_failed")?;
    let mut hash = Sha256::new();
    let mut size = 0u64;
    updater.view.write().await.state = "downloading".into();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "update_download_failed")?
    {
        size += chunk.len() as u64;
        if size > candidate.artifact.size {
            return Err("update_hash_mismatch".into());
        }
        hash.update(&chunk);
        file.write_all(&chunk)
            .map_err(|_| "update_storage_failed")?;
        updater.view.write().await.downloaded = size;
    }
    if size != candidate.artifact.size
        || format!("{:x}", hash.finalize()) != candidate.artifact.sha256.to_lowercase()
    {
        return Err("update_hash_mismatch".into());
    }
    file.as_file()
        .sync_all()
        .map_err(|_| "update_storage_failed")?;
    file.persist(package_path(updater, &candidate.artifact))
        .map_err(|_| "update_storage_failed")?;
    updater.save("release.signed.json", &candidate.envelope)?;
    updater.view.write().await.state = "ready".into();
    Ok(())
}
fn package_path(updater: &Updater, artifact: &Artifact) -> PathBuf {
    updater.directory.join(if artifact.kind == "apk" {
        "verified.apk"
    } else {
        "verified.package"
    })
}
fn verify_file(path: &Path, artifact: &Artifact) -> Result<(), String> {
    let mut file = std::fs::File::open(path).map_err(|_| "update_download_required")?;
    if file.metadata().map_err(|_| "update_storage_failed")?.len() != artifact.size {
        return Err("update_hash_mismatch".into());
    }
    if file_hash(&mut file)? != artifact.sha256.to_lowercase() {
        return Err("update_hash_mismatch".into());
    }
    Ok(())
}
fn file_hash(file: &mut std::fs::File) -> Result<String, String> {
    let mut hash = Sha256::new();
    let mut buf = [0; 65536];
    loop {
        let n = file.read(&mut buf).map_err(|_| "update_storage_failed")?;
        if n == 0 {
            break;
        }
        hash.update(&buf[..n]);
    }
    Ok(format!("{:x}", hash.finalize()))
}
async fn record(updater: &Updater, result: Result<(), String>) -> Result<View, String> {
    if let Err(error) = result {
        let mut view = updater.view.write().await;
        view.state = "error".into();
        view.error = Some(error.clone());
        view.last_checked = subscription::now();
        return Err(error);
    }
    updater.view.write().await.error = None;
    Ok(updater.view.read().await.clone())
}
#[tauri::command]
pub async fn update_status(updater: State<'_, Updater>) -> Result<View, String> {
    Ok(updater.view.read().await.clone())
}
#[tauri::command]
pub async fn check_update(
    state: State<'_, AppState>,
    updater: State<'_, Updater>,
) -> Result<View, String> {
    let _operation = updater.operation.lock().await;
    record(&updater, check(&state, &updater).await).await
}
#[tauri::command]
pub async fn download_update(updater: State<'_, Updater>) -> Result<View, String> {
    let _operation = updater.operation.lock().await;
    record(&updater, download(&updater).await).await
}
#[tauri::command]
pub async fn install_update(
    app: tauri::AppHandle,
    updater: State<'_, Updater>,
    on_exit: Option<bool>,
) -> Result<bool, String> {
    let on_exit = on_exit.unwrap_or(false);
    // Closing must never wait for a network request. Only an explicit saved
    // preference authorizes background installation of an already ready file.
    let _operation = if on_exit {
        if !cfg!(windows) {
            return Ok(false);
        }
        let Ok(operation) = updater.operation.try_lock() else {
            return Ok(false);
        };
        let enabled = app
            .state::<AppState>()
            .store
            .lock()
            .ok()
            .and_then(|store| {
                store
                    .as_ref()
                    .map(|s| s.library.settings.updates.install_on_exit)
            })
            .unwrap_or(false);
        if !enabled || updater.view.read().await.state != "ready" {
            return Ok(false);
        }
        operation
    } else {
        updater.operation.lock().await
    };
    let bytes = std::fs::read(updater.directory.join("release.signed.json"))
        .map_err(|_| "update_download_required")?;
    let release = updates::verify(&bytes, updater.highest(), subscription::now())?;
    if !updates::is_newer(&release.version, env!("CARGO_PKG_VERSION"))? {
        return Err("update_rollback_rejected".into());
    }
    let artifact = release
        .artifacts
        .get(&target())
        .ok_or("update_target_unavailable")?;
    let path = package_path(&updater, artifact);
    verify_file(&path, artifact)?;
    #[cfg(target_os = "android")]
    {
        let handle = app.clone();
        return tauri::async_runtime::spawn_blocking(move || {
            handle
                .state::<tauri_plugin_sbp_platform::Platform<tauri::Wry>>()
                .install_update(&path)
        })
        .await
        .map_err(|_| "update_install_failed")?
        .map(|()| true);
    }
    #[cfg(windows)]
    {
        let helper = app
            .path()
            .resource_dir()
            .map_err(|_| "update_install_failed")?
            .join("engines/sbp-update.exe");
        let copy = updater.directory.join("sbp-update.exe");
        std::fs::copy(helper, &copy).map_err(|_| "update_install_failed")?;
        let executable = super::portable::executable().map_err(|_| "update_install_failed")?;
        let mut command = std::process::Command::new(copy);
        command
            .arg("--manifest")
            .arg(updater.directory.join("release.signed.json"))
            .arg("--package")
            .arg(path)
            .arg("--executable")
            .arg(&executable)
            .arg("--target")
            .arg(target())
            .arg("--sequence")
            .arg(release.sequence.to_string())
            .arg("--parent")
            .arg(std::process::id().to_string());
        if on_exit {
            command.arg("--no-restart");
        }
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
        command.spawn().map_err(|_| "update_install_failed")?;
        super::disconnect(app.state(), app.clone()).await?;
        app.exit(0);
        return Ok(true);
    }
    #[allow(unreachable_code)]
    Err("update_platform_unsupported".into())
}

#[cfg(windows)]
fn acknowledge_deferred(updater: &Updater, executable: &Path, version: &str) {
    #[derive(Deserialize)]
    struct Pending {
        pending_version: String,
        launcher_sha256: String,
    }
    let Some(pending) = std::fs::read(updater.directory.join("update-result.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Pending>(&bytes).ok())
    else {
        return;
    };
    if pending.pending_version != version {
        return;
    }
    if !pending.launcher_sha256.is_empty() {
        // Different portable folders share one app cache. Never discard the
        // recovery copy on launch of a different version or binary.
        let hash = std::fs::File::open(executable)
            .ok()
            .and_then(|mut file| file_hash(&mut file).ok());
        if hash.as_deref() != Some(pending.launcher_sha256.as_str()) {
            return;
        }
        let _ = std::fs::remove_file(updater.directory.join("previous-portable.exe"));
    }
    let _ = updater.save("update-result.json", br#"{"success":true}"#);
}

#[cfg(windows)]
pub fn acknowledge_startup(updater: &Updater) {
    if let Ok(exe) = super::portable::executable() {
        acknowledge_deferred(updater, &exe, env!("CARGO_PKG_VERSION"));
    }
    // A helper acknowledgement may only be created in its staging directory
    // beside this executable, never at an arbitrary environment-provided path.
    let _ = (|| -> std::io::Result<()> {
        let Some(value) = std::env::var_os("SBP_UPDATE_ACK") else {
            return Ok(());
        };
        let ack = PathBuf::from(value);
        let executable = super::portable::executable()?;
        let Some(root) = executable.parent() else {
            return Ok(());
        };
        let Some(stage) = ack.parent() else {
            return Ok(());
        };
        if ack.file_name().and_then(|s| s.to_str()) != Some("started.ok")
            || !stage
                .file_name()
                .and_then(|s| s.to_str())
                .is_some_and(|s| s.starts_with(".update-stage-"))
            || stage.parent().map(std::fs::canonicalize).transpose()? != Some(root.canonicalize()?)
            || std::fs::symlink_metadata(stage)?.file_type().is_symlink()
        {
            return Ok(());
        }
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(ack)?;
        file.write_all(b"ready")?;
        file.sync_all()
    })();
}
pub async fn maintain(app: tauri::AppHandle) {
    loop {
        tokio::time::sleep(std::time::Duration::from_secs(30)).await;
        let state = app.state::<AppState>();
        let updater = app.state::<Updater>();
        let preferences = state
            .store
            .lock()
            .ok()
            .and_then(|v| v.as_ref().map(|v| v.library.settings.updates.clone()));
        let Some(preferences) = preferences else {
            continue;
        };
        #[cfg(not(any(windows, target_os = "android")))]
        if sources(&state).is_err() {
            continue;
        }
        if !preferences.automatic
            || updater.view.read().await.last_checked + 21600 > subscription::now()
        {
            continue;
        }
        let Ok(_operation) = updater.operation.try_lock() else {
            continue;
        };
        if record(&updater, check(&state, &updater).await)
            .await
            .is_ok()
            && preferences.download_automatically
            && updater.view.read().await.state == "available"
        {
            #[cfg(target_os = "android")]
            {
                let handle = app.clone();
                let metered = tauri::async_runtime::spawn_blocking(move || {
                    handle
                        .state::<tauri_plugin_sbp_platform::Platform<tauri::Wry>>()
                        .is_metered()
                        .unwrap_or(true)
                })
                .await
                .unwrap_or(true);
                if metered {
                    continue;
                }
            }
            let _ = record(&updater, download(&updater).await).await;
        }
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn deferred_install_is_confirmed_only_by_the_installed_version() {
        let temp = tempfile::tempdir().unwrap();
        let updater = Updater::new(temp.path().to_owned());
        let launcher = temp.path().join("sbp-app.exe");
        let result = temp.path().join("update-result.json");
        let backup = temp.path().join("previous-portable.exe");
        std::fs::write(&launcher, b"different").unwrap();
        std::fs::write(&backup, b"old").unwrap();
        let pending = serde_json::json!({
            "pending_version":"1.0.0",
            "launcher_sha256":format!("{:x}", Sha256::digest(b"new"))
        });
        std::fs::write(&result, pending.to_string()).unwrap();
        acknowledge_deferred(&updater, &launcher, "1.0.0");
        assert!(backup.exists());
        std::fs::write(&launcher, b"new").unwrap();
        acknowledge_deferred(&updater, &launcher, "0.9.9");
        assert!(backup.exists());
        acknowledge_deferred(&updater, &launcher, "1.0.0");
        assert!(!backup.exists());
        assert_eq!(std::fs::read(&result).unwrap(), br#"{"success":true}"#);

        std::fs::write(
            &result,
            br#"{"pending_version":"1.0.0","launcher_sha256":""}"#,
        )
        .unwrap();
        acknowledge_deferred(&updater, &launcher, "1.0.0");
        assert_eq!(std::fs::read(&result).unwrap(), br#"{"success":true}"#);
    }

    #[test]
    fn failed_install_is_reported_once_on_next_start() {
        let temp = tempfile::tempdir().unwrap();
        let result = temp.path().join("update-result.json");
        std::fs::write(&result, br#"{"success":false}"#).unwrap();
        let updater = Updater::new(temp.path().to_owned());
        assert_eq!(
            updater.view.try_read().unwrap().error.as_deref(),
            Some("update_install_failed")
        );
        assert!(!result.exists());
        assert!(
            Updater::new(temp.path().to_owned())
                .view
                .try_read()
                .unwrap()
                .error
                .is_none()
        );
    }

    #[test]
    #[ignore = "Downloads both Windows packages from the live public update channel"]
    fn github_windows_packages_match_signed_release() {
        tauri::async_runtime::block_on(async {
            let response = Source.manifest().unwrap().send().await.unwrap();
            assert!(response.status().is_success());
            let envelope = response.bytes().await.unwrap().to_vec();
            let release = updates::verify(&envelope, 0, subscription::now()).unwrap();
            assert_eq!(release.version, env!("CARGO_PKG_VERSION"));
            for (target, kind) in [
                ("windows-x86_64", "nsis"),
                ("windows-x86_64-portable", "portable-zip"),
            ] {
                let artifact = release.artifacts[target].clone();
                assert_eq!(artifact.kind, kind);
                let temp = tempfile::tempdir().unwrap();
                let updater = Updater::new(temp.path().to_owned());
                *updater.candidate.lock().await = Some(Candidate {
                    source: Source,
                    artifact: artifact.clone(),
                    envelope: envelope.clone(),
                });
                download(&updater).await.unwrap();
                verify_file(&temp.path().join("verified.package"), &artifact).unwrap();
                assert_eq!(updater.view.read().await.state, "ready");
                println!("{} {} bytes verified", target, artifact.size);
            }
        });
    }

    #[test]
    fn windows_uses_public_github_without_credentials() {
        let manifest = Source.manifest().unwrap().build().unwrap();
        let asset = Source
            .asset("0.3.0-beta.4", "SBP-App-Setup-x64.exe")
            .unwrap()
            .build()
            .unwrap();
        assert_eq!(
            manifest.url().as_str(),
            "https://raw.githubusercontent.com/silenceremember/sbp-app/master/release/latest.json"
        );
        assert_eq!(
            asset.url().as_str(),
            "https://github.com/silenceremember/sbp-app/releases/download/v0.3.0-beta.4/SBP-App-Setup-x64.exe"
        );
        for request in [manifest, asset] {
            assert!(
                !request
                    .headers()
                    .contains_key(reqwest::header::AUTHORIZATION)
            );
            assert!(!request.headers().contains_key(reqwest::header::COOKIE));
        }
    }

    #[test]
    fn redirects_are_limited_to_https_github_assets() {
        for address in [
            "https://github.com/silenceremember/sbp-app/releases/download/beta/latest.json",
            "https://release-assets.githubusercontent.com/github-production-release-asset/x?sig=y",
            "https://objects.githubusercontent.com/file",
            "https://github-releases.githubusercontent.com/file",
        ] {
            assert!(github_redirect_allowed(&url::Url::parse(address).unwrap()));
        }
        for address in [
            "http://github.com/file",
            "https://github.com.example.com/file",
            "https://example.com@github.com/file",
            "https://github.com:8443/file",
            "https://raw.githubusercontent.com/file",
            "https://release-assets.githubusercontent.com.example.org/file",
        ] {
            assert!(!github_redirect_allowed(&url::Url::parse(address).unwrap()));
        }
    }
}
