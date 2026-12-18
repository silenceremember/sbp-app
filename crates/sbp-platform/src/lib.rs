#[cfg(target_os = "android")]
use tauri::Manager;
use tauri::{
    Runtime,
    plugin::{Builder, TauriPlugin},
};

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlatformPaths {
    pub engine_directory: std::path::PathBuf,
    pub xray_assets: Option<std::path::PathBuf>,
}

#[cfg(target_os = "android")]
pub struct Platform<R: Runtime>(tauri::plugin::PluginHandle<R>);

#[cfg(target_os = "android")]
impl<R: Runtime> Platform<R> {
    pub fn read_clipboard(&self) -> Result<String, String> {
        #[derive(serde::Deserialize)]
        struct Clipboard {
            text: String,
        }
        self.0
            .run_mobile_plugin::<Clipboard>("readClipboard", ())
            .map(|c| c.text)
            .map_err(|_| "clipboard_unavailable".to_owned())
    }

    pub fn protect(&self, data: &[u8], decrypt: bool) -> Result<Vec<u8>, String> {
        use base64::{Engine as _, engine::general_purpose::STANDARD};
        let result = self
            .0
            .run_mobile_plugin::<serde_json::Value>(
                "protectSettings",
                serde_json::json!({"value":STANDARD.encode(data),"decrypt":decrypt}),
            )
            .map_err(|_| "settings_protection_failed")?;
        STANDARD
            .decode(
                result["value"]
                    .as_str()
                    .ok_or("settings_protection_failed")?,
            )
            .map_err(|_| "settings_protection_failed".into())
    }
    pub fn install_update(&self, path: &std::path::Path) -> Result<(), String> {
        self.0
            .run_mobile_plugin::<serde_json::Value>(
                "installUpdate",
                serde_json::json!({"path":path.to_string_lossy()}),
            )
            .map(|_| ())
            .map_err(|_| "android_update_install_permission_required".into())
    }
    pub fn is_metered(&self) -> Result<bool, String> {
        self.0
            .run_mobile_plugin::<serde_json::Value>("networkState", ())
            .map(|v| v["metered"] != false)
            .map_err(|_| "network_state_unavailable".into())
    }
    pub fn applications(&self) -> Result<serde_json::Value, String> {
        self.0
            .run_mobile_plugin::<serde_json::Value>("applications", ())
            .map(|mut v| v["apps"].take())
            .map_err(|_| "android_apps_failed".into())
    }
    pub fn request_wifi(&self) -> Result<bool, String> {
        self.0
            .run_mobile_plugin::<serde_json::Value>("requestWifi", ())
            .map(|v| v["ok"] == true)
            .map_err(|_| "android_wifi_permission".into())
    }
    pub fn network_info(&self, remember: bool) -> Result<serde_json::Value, String> {
        self.0
            .run_mobile_plugin::<serde_json::Value>(
                "networkInfo",
                serde_json::json!({"enabled":remember}),
            )
            .map_err(|_| "android_wifi_unavailable".into())
    }
    pub fn start_vpn(&self, port: u16, mode: &str, apps: &[String]) -> Result<(), String> {
        self.0
            .run_mobile_plugin::<serde_json::Value>(
                "startVpn",
                serde_json::json!({"port":port,"mode":mode,"apps":apps}),
            )
            .map(|_| ())
            .map_err(|_| "android_vpn_start_failed".into())
    }
    pub fn vpn_status(&self) -> Result<bool, String> {
        self.0
            .run_mobile_plugin::<serde_json::Value>("vpnStatus", ())
            .map(|value| value["active"] == true)
            .map_err(|_| "android_vpn_status_failed".into())
    }
    pub fn paths(&self) -> Result<PlatformPaths, String> {
        self.0
            .run_mobile_plugin("paths", ())
            .map_err(|_| "android_paths_failed".into())
    }
    pub fn start_background(&self) -> Result<(), String> {
        self.0
            .run_mobile_plugin::<serde_json::Value>("startBackground", ())
            .map(|_| ())
            .map_err(|_| "android_background_failed".into())
    }
    pub fn stop_background(&self) -> Result<(), String> {
        self.0
            .run_mobile_plugin::<serde_json::Value>("stopBackground", ())
            .map(|_| ())
            .map_err(|_| "android_background_failed".into())
    }
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("sbp-platform")
        .setup(|app, api| {
            #[cfg(target_os = "android")]
            app.manage(Platform(api.register_android_plugin(
                "app.sbp.platform",
                "SbpPlatformPlugin",
            )?));
            #[cfg(not(target_os = "android"))]
            let _ = (app, api);
            Ok(())
        })
        .build()
}
