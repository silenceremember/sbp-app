use sbp_core::storage::SecretProtector;
#[cfg(target_os = "android")]
use tauri::Manager;

pub struct PlatformProtector {
    #[cfg(target_os = "android")]
    app: tauri::AppHandle,
}
impl SecretProtector for PlatformProtector {
    fn protect(&self, plain: &[u8]) -> Result<Vec<u8>, &'static str> {
        self.transform(plain, false)
    }
    fn unprotect(&self, sealed: &[u8]) -> Result<Vec<u8>, &'static str> {
        self.transform(sealed, true)
    }
}
impl PlatformProtector {
    pub fn new(_app: &tauri::AppHandle) -> Self {
        Self {
            #[cfg(target_os = "android")]
            app: _app.clone(),
        }
    }

    fn transform(&self, data: &[u8], decrypt: bool) -> Result<Vec<u8>, &'static str> {
        #[cfg(windows)]
        {
            // The standalone JSON travels with the launcher between Windows
            // accounts. DPAPI remains mandatory for installed and legacy builds.
            if super::portable::launcher().is_some() {
                return Ok(data.to_vec());
            }
            return windows::transform(data, decrypt);
        }
        #[cfg(target_os = "android")]
        {
            return self
                .app
                .state::<tauri_plugin_sbp_platform::Platform<tauri::Wry>>()
                .protect(data, decrypt)
                .map_err(|_| "settings_protection_failed");
        }
        #[allow(unreachable_code)]
        Err("settings_platform_unsupported")
    }
}

#[cfg(windows)]
#[path = "protection_windows.rs"]
pub(super) mod windows;
