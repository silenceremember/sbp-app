//! The isolated provider window has no SBP IPC. A user can ask to fill
//! the official login form once. Only the user submits it. Never read credentials,
//! session state, cookies or profile data from the page.
use crate::{AppState, desktop};
use sbp_core::{profiles::Profile, storage::LibraryView};
use sbp_runtime::subscriptions::bundle::premium_device_config;
use serde::Serialize;
use std::{
    fs::File,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{
    AppHandle, Manager, State, WebviewUrl, WebviewWindowBuilder,
    ipc::Channel,
    webview::{DownloadEvent, NewWindowResponse},
};
use tauri_plugin_dialog::DialogExt;
use url::Url;

const LABEL: &str = "amnezia-premium";
const DASHBOARD: &str = "https://cp.amnezia.org/ru";
const GROUP: &str = "Amnezia Premium";
const INVALID: &str = "invalid_premium_profile";
const UNAVAILABLE: &str = "premium_dashboard_unavailable";
const STALE: &str = "premium_profile_expired";
const SAVE_ERROR: &str = "premium_save_failed";
const LIMIT: u64 = 64 * 1024;

#[derive(Default)]
pub struct Pending(Mutex<Option<Profile>>);

#[derive(Serialize, Clone)]
pub struct Preview {
    id: String,
    server: String,
    port: u16,
}

impl Pending {
    pub(super) fn available(&self) -> Result<(), &'static str> {
        if self.0.lock().map_err(|_| STALE)?.is_some() {
            return Err("premium_profile_pending");
        }
        Ok(())
    }

    pub(super) fn stage(&self, profile: Profile) -> Result<Preview, &'static str> {
        let mut guard = self.0.lock().map_err(|_| STALE)?;
        if guard.is_some() {
            return Err("premium_profile_pending");
        }
        let preview = Preview {
            id: profile.id.clone(),
            server: profile.server.clone(),
            port: profile.port,
        };
        *guard = Some(profile);
        Ok(preview)
    }

    fn discard(&self, id: &str) {
        if let Ok(mut guard) = self.0.lock() {
            if guard.as_ref().is_some_and(|p| p.id == id) {
                guard.take();
            }
        }
    }
}

fn portal_url(url: &Url) -> bool {
    url.scheme() == "https"
        && url.host_str() == Some("cp.amnezia.org")
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
}

fn download_url(url: &Url) -> bool {
    portal_url(url)
        || (url.scheme() == "blob" && Url::parse(url.path()).is_ok_and(|inner| portal_url(&inner)))
}

fn is_conf(path: &Path) -> bool {
    path.extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("conf"))
}

fn read_profile(path: &Path) -> Result<Profile, &'static str> {
    let file = File::open(path).map_err(|_| INVALID)?;
    let meta = file.metadata().map_err(|_| INVALID)?;
    if !meta.is_file() || meta.len() > LIMIT || !is_conf(path) {
        return Err(INVALID);
    }
    let mut text = String::new();
    file.take(LIMIT + 1)
        .read_to_string(&mut text)
        .map_err(|_| INVALID)?;
    premium_device_config(&text)
}

// WebView2 supplies both the URL and suggested filename. Never use that
// filename for a write, and never read an arbitrary completion path.
struct Transfer {
    url: Url,
    dir: tempfile::TempDir,
    cancelled_repeats: usize,
}

impl Transfer {
    fn begin(url: Url, destination: &mut PathBuf, root: &Path) -> Result<Self, &'static str> {
        if !download_url(&url) || !is_conf(destination) {
            return Err(INVALID);
        }
        let dir = tempfile::Builder::new()
            .prefix("sbp-device-")
            .tempdir_in(root)
            .map_err(|_| INVALID)?;
        *destination = dir.path().join("device.conf");
        Ok(Self {
            dir,
            url,
            cancelled_repeats: 0,
        })
    }

    fn matches_completion(&mut self, url: &Url, success: bool) -> bool {
        if self.url != *url {
            return false;
        }
        // WebView2 also reports a failed completion for each cancelled request.
        if !success && self.cancelled_repeats > 0 {
            self.cancelled_repeats -= 1;
            return false;
        }
        true
    }

    fn finish(self, path: Option<&Path>, success: bool) -> Result<Profile, &'static str> {
        let expected = self.dir.path().join("device.conf");
        let path = path.filter(|_| success).ok_or("premium_download_failed")?;
        if expected.canonicalize().map_err(|_| INVALID)?
            != path.canonicalize().map_err(|_| INVALID)?
            || expected
                .symlink_metadata()
                .map_err(|_| INVALID)?
                .file_type()
                .is_symlink()
        {
            return Err(INVALID);
        }
        read_profile(&expected)
    }
}

// Drop interrupted downloads left by a process crash. Only our private
// transfer directory is used, never a user's Downloads or chosen save path.
fn prepare_downloads(root: &Path) -> Result<(), &'static str> {
    std::fs::create_dir_all(root).map_err(|_| UNAVAILABLE)?;
    for entry in std::fs::read_dir(root).map_err(|_| UNAVAILABLE)?.flatten() {
        if entry
            .file_name()
            .to_string_lossy()
            .starts_with("sbp-device-")
            && entry
                .file_type()
                .is_ok_and(|t| t.is_dir() && !t.is_symlink())
        {
            for name in ["device.conf", "device.conf.crdownload"] {
                let _ = std::fs::remove_file(entry.path().join(name));
            }
            let _ = std::fs::remove_dir(entry.path());
        }
    }
    Ok(())
}

// A reloaded main WebView no longer owns the previous JS channel.
pub fn reset(app: &AppHandle) -> Result<(), &'static str> {
    if let Some(window) = app.get_webview_window(LABEL) {
        window.destroy().map_err(|_| UNAVAILABLE)?;
    }
    if let Some(pending) = app.try_state::<Pending>() {
        pending.0.lock().map_err(|_| STALE)?.take();
    }
    Ok(())
}

#[tauri::command]
pub async fn open_premium(
    app: AppHandle,
    events: Channel<Result<Preview, &'static str>>,
    use_saved: Option<bool>,
) -> Result<(), &'static str> {
    if let Some(window) = app.get_webview_window(LABEL) {
        window.unminimize().map_err(|_| UNAVAILABLE)?;
        return window.set_focus().map_err(|_| UNAVAILABLE);
    }
    let login = if use_saved == Some(true) {
        Some(crate::premium_account::account_login(&app)?)
    } else {
        None
    };
    let login = Mutex::new(login);
    let transfer = Mutex::new(None::<Transfer>);
    let url = Url::parse(DASHBOARD).map_err(|_| UNAVAILABLE)?;
    let directory = app
        .path()
        .app_local_data_dir()
        .map_err(|_| UNAVAILABLE)?
        .join("premium-webview");
    let downloads = directory.join("pending");
    prepare_downloads(&downloads)?;
    let builder = WebviewWindowBuilder::new(&app, LABEL, WebviewUrl::External(url));
    #[cfg(test)]
    let builder = builder.visible(false).focused(false).skip_taskbar(true);
    builder
        .title("Amnezia Premium    cp.amnezia.org")
        .inner_size(960.0, 720.0)
        .min_inner_size(370.0, 480.0)
        .center()
        .data_directory(directory)
        .incognito(true)
        .devtools(false)
        .on_navigation(portal_url)
        .on_page_load(move |view, event| {
            if !matches!(event.event(), tauri::webview::PageLoadEvent::Finished)
                || !portal_url(event.url())
                || !matches!(
                    event.url().path().trim_end_matches('/'),
                    "/ru" | "/ru/login"
                )
            {
                return;
            }
            if let Some(key) = login.lock().ok().and_then(|mut slot| slot.take()) {
                // Both the native navigation callback and the page verify origin.
                // No key in a URL, clipboard, browser storage, console or IPC reply.
                if let Ok(value) = serde_json::to_string(key.as_str()) {
                    let script = zeroize::Zeroizing::new(format!(
                        "({})({})",
                        include_str!("premium_login.js"),
                        value
                    ));
                    let _ = view.eval(script.as_str());
                }
            }
        })
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_download(move |webview, event| {
            let Ok(mut current) = transfer.lock() else {
                return false;
            };
            let app = webview.app_handle();
            let pending = app.state::<Pending>();
            let result = match event {
                DownloadEvent::Requested { url, destination } => {
                    if let Some(download) = current.as_mut() {
                        if url == download.url {
                            download.cancelled_repeats += 1;
                        }
                        return false;
                    }
                    if pending.0.lock().map_or(true, |g| g.is_some()) {
                        desktop::show_main(app);
                        return false;
                    }
                    match Transfer::begin(url, destination, &downloads) {
                        Ok(download) => {
                            *current = Some(download);
                            return true;
                        }
                        Err(e) => Err(e),
                    }
                }
                DownloadEvent::Finished { url, path, success } => {
                    let Some(download) = current.take_if(|d| d.matches_completion(&url, success))
                    else {
                        return false;
                    };
                    download
                        .finish(path.as_deref(), success)
                        .and_then(|profile| pending.stage(profile))
                }
                _ => return false,
            };
            drop(current);
            if events.send(result.clone()).is_err() {
                if let Ok(preview) = result {
                    pending.discard(&preview.id);
                }
            }
            desktop::show_main(app);
            false
        })
        .build()
        .map_err(|_| UNAVAILABLE)?;
    Ok(())
}

#[tauri::command]
pub async fn close_premium(app: AppHandle) -> Result<(), &'static str> {
    reset(&app)
}

#[tauri::command]
pub async fn pick_premium_file(
    app: AppHandle,
    pending: State<'_, Pending>,
) -> Result<Option<Preview>, &'static str> {
    tauri::async_runtime::spawn_blocking(move || {
        let Some(file) = app
            .dialog()
            .file()
            .add_filter("AmneziaWG", &["conf"])
            .blocking_pick_file()
        else {
            return Ok(None);
        };
        let path = file.into_path().map_err(|_| INVALID)?;
        read_profile(&path).map(Some)
    })
    .await
    .map_err(|_| INVALID)??
    .map(|profile| pending.stage(profile))
    .transpose()
}

#[tauri::command]
pub fn discard_premium_profile(id: String, pending: State<'_, Pending>) {
    pending.discard(&id);
}

fn add_device(lib: &mut sbp_core::storage::Library, profile: &Profile) -> Result<(), &'static str> {
    if sbp_runtime::has_awg_device(&lib.profiles, profile) {
        return Err("premium_profile_duplicate");
    }
    lib.import(&profile.original, GROUP)?;
    Ok(())
}

#[tauri::command]
pub fn import_premium_profile(
    id: String,
    state: State<'_, AppState>,
    pending: State<'_, Pending>,
) -> Result<LibraryView, &'static str> {
    let mut staged = pending.0.lock().map_err(|_| STALE)?;
    let profile = staged.as_ref().filter(|p| p.id == id).ok_or(STALE)?;
    let mut guard = state.store.lock().map_err(|_| "state_unavailable")?;
    let store = guard.as_mut().ok_or("settings_loading")?;
    store.transaction(|lib| add_device(lib, profile))?;
    staged.take();
    Ok(store.library.view())
}

fn save_file(path: &Path, config: &str) -> Result<(), &'static str> {
    if !is_conf(path) {
        return Err(SAVE_ERROR);
    }
    let mut file = tempfile::NamedTempFile::new_in(path.parent().ok_or(SAVE_ERROR)?)
        .map_err(|_| SAVE_ERROR)?;
    file.write_all(config.as_bytes()).map_err(|_| SAVE_ERROR)?;
    file.persist(path).map_err(|_| SAVE_ERROR)?;
    Ok(())
}

#[tauri::command]
pub async fn save_premium_profile(
    id: String,
    app: AppHandle,
    pending: State<'_, Pending>,
) -> Result<bool, &'static str> {
    let path = tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_file_name("AmneziaWG.conf")
            .add_filter("AmneziaWG", &["conf"])
            .blocking_save_file()
    })
    .await
    .map_err(|_| SAVE_ERROR)?;
    let Some(file) = path else { return Ok(false) };
    let mut staged = pending.0.lock().map_err(|_| STALE)?;
    let profile = staged.as_ref().filter(|p| p.id == id).ok_or(STALE)?;
    save_file(
        &file.into_path().map_err(|_| SAVE_ERROR)?,
        &profile.original,
    )?;
    staged.take();
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    use sbp_core::storage::Library;

    fn sample() -> String {
        let key = STANDARD.encode([1u8; 32]);
        format!(
            "# vpn://account-access\n[Interface]\nPrivateKey = {key}\nAddress = 10.1.1.2/32\nJc = 5\n[Peer]\nPublicKey = {key}\nAllowedIPs = 0.0.0.0/0\nEndpoint = example.org:443\n"
        )
    }

    #[test]
    fn portal_is_confined_to_official_origin() {
        assert!(portal_url(&Url::parse(DASHBOARD).unwrap()));
        for u in [
            "https://cp.amnezia.org.invalid/ru",
            "https://evil@cp.amnezia.org/",
            "http://cp.amnezia.org/",
            "https://cp.amnezia.org:8080/",
            "file:///C:/test.conf",
            "blob:https://example.org/id",
            "data:text/plain,test",
            "https://tauri.localhost",
        ] {
            let url = Url::parse(u).unwrap();
            assert!(!portal_url(&url) && !download_url(&url));
        }
        let blob = Url::parse("blob:https://cp.amnezia.org/id").unwrap();
        assert!(download_url(&blob) && !portal_url(&blob));
        assert!(
            Transfer::begin(
                blob,
                &mut PathBuf::from("a.conf.exe"),
                &std::env::temp_dir()
            )
            .is_err()
        );
    }

    #[test]
    fn download_import_and_separate_device_file_are_sanitized() {
        let url = Url::parse("blob:https://cp.amnezia.org/id").unwrap();
        let mut path = PathBuf::from("provider.CONF");
        let mut transfer = Transfer::begin(url.clone(), &mut path, &std::env::temp_dir()).unwrap();
        transfer.cancelled_repeats += 1;
        assert!(!transfer.matches_completion(&url, false));
        assert!(transfer.matches_completion(&url, true));
        assert!(path.is_absolute());
        std::fs::write(&path, sample()).unwrap();
        let profile = transfer.finish(Some(&path), true).unwrap();
        assert!(!path.exists());
        assert!(!profile.original.contains("account-access"));
        let pending = Pending::default();
        let preview = pending.stage(profile.clone()).unwrap();
        let metadata = serde_json::to_value(&preview).unwrap();
        assert_eq!(
            metadata,
            serde_json::json!({"id": profile.id, "server":"example.org", "port":443})
        );
        pending.discard("stale");
        assert!(pending.stage(profile.clone()).is_err());
        pending.discard(&preview.id);
        assert!(pending.0.lock().unwrap().is_none());
        let temp = tempfile::tempdir().unwrap();
        let output = temp.path().join("device.conf");
        save_file(&output, &profile.original).unwrap();
        assert_eq!(read_profile(&output).unwrap().original, profile.original);
        assert!(save_file(&temp.path().join("file.bat"), &profile.original).is_err());
        let mut library = Library::fresh();
        add_device(&mut library, &profile).unwrap();
        assert_eq!(library.profiles[0].group, GROUP);
        assert!(
            !serde_json::to_string(&library)
                .unwrap()
                .contains("account-access")
        );
        library.profiles[0].original.push_str("\r\n# Other comment");
        assert_eq!(
            add_device(&mut library, &profile),
            Err("premium_profile_duplicate")
        );
        assert_eq!(library.profiles.len(), 1);
    }

    #[test]
    fn unrelated_completed_download_never_supplies_a_profile() {
        let other = tempfile::tempdir().unwrap();
        let other_file = other.path().join("other.conf");
        std::fs::write(&other_file, sample()).unwrap();
        for success in [true, false] {
            let mut path = PathBuf::from("provider.conf");
            let transfer =
                Transfer::begin(Url::parse(DASHBOARD).unwrap(), &mut path, other.path()).unwrap();
            std::fs::write(&path, sample()).unwrap();
            assert!(transfer.finish(Some(&other_file), success).is_err());
            assert!(!path.exists());
            assert!(other_file.exists());
        }
    }

    #[test]
    #[ignore = "Requires WebView2 and internet. Opens only the public sign-in page."]
    fn dashboard_reaches_login_and_closes() {
        use std::{
            thread,
            time::{Duration, Instant},
        };
        let mut context = tauri::generate_context!();
        let config = context.config_mut();
        config.identifier.push_str(".premiumtest");
        config.app.windows.clear();
        let app = tauri::Builder::default()
            .any_thread()
            .manage(Pending::default())
            .build(context)
            .unwrap();
        let result = app.run_return(move |app, event| {
            if matches!(event, tauri::RunEvent::Ready) {
                let app = app.clone();
                thread::spawn(move || {
                    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        tauri::async_runtime::block_on(open_premium(
                            app.clone(),
                            Channel::new(|_| Ok(())),
                            None,
                        ))
                        .unwrap();
                        let deadline = Instant::now() + Duration::from_secs(30);
                        let view = app.get_webview_window(LABEL).unwrap();
                        loop {
                            let url = view.url().unwrap();
                            if portal_url(&url)
                                && url.path().trim_end_matches('/').ends_with("/login")
                            {
                                break;
                            }
                            assert!(Instant::now() < deadline, "did not reach Amnezia sign-in");
                            thread::sleep(Duration::from_millis(150));
                        }
                        tauri::async_runtime::block_on(close_premium(app.clone())).unwrap();
                    }));
                    app.exit(i32::from(result.is_err()));
                });
            }
        });
        assert_eq!(result, 0);
    }
}
