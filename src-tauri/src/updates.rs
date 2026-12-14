use super::AppState;
use sbp_core::{
    subscription::{self, SubscriptionSource},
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
struct Source {
    base: url::Url,
    token: String,
    pin: String,
}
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
        Self {
            directory,
            operation: Mutex::new(()),
            view: RwLock::new(View {
                state: "idle".into(),
                ..Default::default()
            }),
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
            let client = sbp_runtime::subscriptions::client(&source.pin)?;
            let mut response = client
                .get(
                    source
                        .base
                        .join("latest.json")
                        .map_err(|_| "update_source_invalid")?,
                )
                .bearer_auth(&source.token)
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
            let newer = updates::is_newer(&release.version, env!("CARGO_PKG_VERSION"))?;
            updater.save(
                "ledger.json",
                &serde_json::to_vec(&Ledger {
                    highest_sequence: release.sequence,
                })
                .map_err(|_| "update_storage_failed")?,
            )?;
            let mut view = updater.view.write().await;
            *view = View {
                state: if newer { "available" } else { "up_to_date" }.into(),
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
    updates::verify(&candidate.envelope, updater.highest(), subscription::now())?;
    let client = sbp_runtime::subscriptions::client(&candidate.source.pin)?;
    let url = candidate
        .source
        .base
        .join(&format!("assets/{}", candidate.artifact.filename))
        .map_err(|_| "update_source_invalid")?;
    let mut response = client
        .get(url)
        .bearer_auth(&candidate.source.token)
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
    let name = if candidate.artifact.kind == "apk" {
        "verified.apk"
    } else {
        "verified.package"
    };
    file.persist(updater.directory.join(name))
        .map_err(|_| "update_storage_failed")?;
    updater.save("release.signed.json", &candidate.envelope)?;
    updater.view.write().await.state = "ready".into();
    Ok(())
}
fn verify_file(path: &Path, artifact: &Artifact) -> Result<(), String> {
    let mut file = std::fs::File::open(path).map_err(|_| "update_download_required")?;
    if file.metadata().map_err(|_| "update_storage_failed")?.len() != artifact.size {
        return Err("update_hash_mismatch".into());
    }
    let mut hash = Sha256::new();
    let mut buf = [0; 65536];
    loop {
        let n = file.read(&mut buf).map_err(|_| "update_storage_failed")?;
        if n == 0 {
            break;
        }
        hash.update(&buf[..n]);
    }
    if format!("{:x}", hash.finalize()) != artifact.sha256.to_lowercase() {
        return Err("update_hash_mismatch".into());
    }
    Ok(())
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
) -> Result<(), String> {
    let _operation = updater.operation.lock().await;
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
    let name = if artifact.kind == "apk" {
        "verified.apk"
    } else {
        "verified.package"
    };
    let path = updater.directory.join(name);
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
        .map_err(|_| "update_install_failed")?;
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
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
        command.spawn().map_err(|_| "update_install_failed")?;
        super::disconnect(app.state(), app.clone()).await?;
        app.exit(0);
        return Ok(());
    }
    #[allow(unreachable_code)]
    Err("update_platform_unsupported".into())
}

#[cfg(windows)]
pub fn acknowledge_startup() {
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
