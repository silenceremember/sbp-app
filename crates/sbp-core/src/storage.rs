use crate::profiles::{self, Profile, ProfileSummary};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};
use zeroize::Zeroizing;

const MAX_SETTINGS: u64 = 64 * 1024 * 1024;

#[derive(Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    pub advanced: crate::advanced::Advanced,
    pub updates: crate::updates::Preferences,
    pub connection_mode: String,
    pub proxy_port: u16,
    pub system_proxy: bool,
    pub speed_test_url: String,
    /// Only explicit multi-profile runtime callers may request failover.
    /// Old application settings and restored backups must not enable it.
    #[serde(skip)]
    pub auto_switch: bool,
    pub theme: String,
    pub language: String,
    pub test_url: String,
    pub dns: Vec<String>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            advanced: Default::default(),
            updates: Default::default(),
            connection_mode: "proxy".into(),
            proxy_port: 10808,
            system_proxy: false,
            speed_test_url: "https://speed.cloudflare.com/__down?bytes=10000000".into(),
            auto_switch: false,
            theme: "dark".into(),
            language: "ru".into(),
            test_url: "https://www.gstatic.com/generate_204".into(),
            dns: vec!["1.1.1.1".into(), "8.8.8.8".into()],
        }
    }
}

impl Settings {
    pub fn validate(&self) -> Result<(), &'static str> {
        self.advanced.validate()?;
        if !["proxy", "vpn"].contains(&self.connection_mode.as_str()) {
            return Err("invalid_connection_mode");
        }
        if self.proxy_port < 1024 {
            return Err("invalid_proxy_port");
        }
        if self.advanced.network.lan_enabled && self.proxy_port == self.advanced.network.lan_port {
            return Err("invalid_lan_proxy");
        }
        for test_url in [&self.test_url, &self.speed_test_url] {
            let url = url::Url::parse(test_url).map_err(|_| "invalid_test_url")?;
            if url.scheme() != "https"
                || url.host_str().is_none()
                || !url.username().is_empty()
                || url.password().is_some()
            {
                return Err("invalid_test_url");
            }
        }
        if !["dark", "light", "system"].contains(&self.theme.as_str()) {
            return Err("invalid_theme");
        }
        if self.dns.is_empty()
            || self.dns.len() > 8
            || self
                .dns
                .iter()
                .any(|s| s.parse::<std::net::IpAddr>().is_err())
        {
            return Err("invalid_dns");
        }
        Ok(())
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Library {
    pub profiles: Vec<Profile>,
    pub settings: Settings,
    pub selected: Option<String>,
    #[serde(default)]
    pub subscriptions: Vec<crate::subscription::SavedSubscription>,
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub wifi_services: std::collections::BTreeMap<String, crate::services::Services>,
}

#[derive(Serialize)]
pub struct LibraryView {
    pub profiles: Vec<ProfileSummary>,
    pub settings: Settings,
    pub selected: Option<String>,
    pub subscriptions: Vec<crate::subscription::SubscriptionSummary>,
}

impl Library {
    // Only a new Windows store gets this default. Older backups and previously
    // saved manual proxy preferences must not start changing Windows settings.
    pub fn fresh() -> Self {
        let mut library = Self::default();
        library.settings.system_proxy = cfg!(windows);
        if cfg!(target_os = "android") {
            library.settings.connection_mode = "vpn".into();
        }
        library
    }

    fn select_imported(&mut self, start: usize) {
        let now = crate::subscription::now();
        if self.selected.as_ref().is_some_and(|id| {
            self.profiles
                .iter()
                .any(|p| &p.id == id && self.profile_available(p, now))
        }) {
            return;
        }
        if let Some(first) = self.profiles[start..]
            .iter()
            .find(|p| self.profile_available(p, now))
        {
            self.selected = Some(first.id.clone());
        }
    }

    /// A selection names exactly one profile. Only an explicitly selected
    /// policy or chain can include other profiles in its own configuration.
    pub fn connection_profile(&self, id: &str) -> Result<Profile, &'static str> {
        let selected = self
            .profiles
            .iter()
            .find(|p| p.id == id)
            .ok_or("profile_not_found")?;
        crate::editor::resolve(self, selected)
    }

    pub fn profile_available(&self, profile: &Profile, now: i64) -> bool {
        fn available(lib: &Library, p: &Profile, now: i64, path: &mut Vec<String>) -> bool {
            if path.len() >= 8 || path.contains(&p.id) || !p.provider_supported() {
                return false;
            }
            if !p.source.as_ref().is_none_or(|id| {
                lib.subscriptions
                    .iter()
                    .any(|s| &s.id == id && s.manifest.available_at(now))
            }) {
                return false;
            }
            if !matches!(p.protocol.as_str(), "policy" | "chain") {
                return true;
            }
            path.push(p.id.clone());
            let result = p.config["members"].as_array().is_some_and(|ids| {
                !ids.is_empty()
                    && ids.len() <= 32
                    && ids.iter().all(|id| {
                        lib.profiles
                            .iter()
                            .find(|c| Some(c.id.as_str()) == id.as_str())
                            .is_some_and(|c| available(lib, c, now, path))
                    })
            });
            path.pop();
            result
        }
        available(self, profile, now, &mut Vec::new())
    }

    pub fn replace_subscription(
        &mut self,
        saved: crate::subscription::SavedSubscription,
        profiles: Vec<Profile>,
    ) -> Result<(), &'static str> {
        let other_count = self
            .profiles
            .iter()
            .filter(|p| p.source.as_deref() != Some(&saved.id))
            .count();
        if other_count + profiles.len() > 4096 {
            return Err("too_many_profiles");
        }
        let new_subscription = !self.subscriptions.iter().any(|s| s.id == saved.id);
        self.profiles
            .retain(|p| p.source.as_deref() != Some(&saved.id));
        self.profiles.extend(profiles);
        self.subscriptions.retain(|s| s.id != saved.id);
        self.subscriptions.push(saved);
        if new_subscription {
            self.select_imported(other_count);
        } else if self
            .selected
            .as_ref()
            .is_some_and(|id| !self.profiles.iter().any(|p| &p.id == id))
        {
            self.selected = None;
        }
        Ok(())
    }

    pub fn view(&self) -> LibraryView {
        // Never copy external titles, URL hosts or node remarks to the profile list.
        // Keep the original profiles intact for the engines and explicit exports.
        let mut subscriptions: Vec<_> = self.subscriptions.iter().map(|s| s.summary()).collect();
        let mut source_labels = std::collections::HashMap::new();
        let mut counts = std::collections::HashMap::new();
        for s in &mut subscriptions {
            if s.kind != "external" {
                continue;
            }
            if s.preferences.name.trim().is_empty() {
                let count = counts.entry(s.name.clone()).or_insert(0);
                *count += 1;
                if *count > 1 {
                    s.name = format!("{} {count}", s.name);
                }
            }
            source_labels.insert(s.id.as_str(), s.name.as_str());
        }
        let mut nodes = std::collections::HashMap::new();
        LibraryView {
            profiles: self
                .profiles
                .iter()
                .filter(|profile| profile.provider_supported())
                .map(|profile| {
                    let mut summary = profile.summary();
                    if let Some(source) = profile.source.as_deref()
                        && let Some(label) = source_labels.get(source)
                    {
                        let servers = nodes
                            .entry(source)
                            .or_insert_with(std::collections::HashMap::new);
                        let key = if profile.server.is_empty() {
                            &profile.id
                        } else {
                            &profile.server
                        };
                        let next = servers.len() + 1;
                        let number = servers.entry(key).or_insert(next);
                        let name = if summary.protocol_hint.as_deref() == Some("auto") {
                            format!("Автовыбор {number}")
                        } else {
                            let country: String = profile
                                .name
                                .chars()
                                .filter(|c| ('\u{1f1e6}'..='\u{1f1ff}').contains(c))
                                .take(2)
                                .map(|c| (b'A' + (c as u32 - 0x1f1e6) as u8) as char)
                                .collect();
                            if country.len() == 2 {
                                format!("Сервер {number} ({country})")
                            } else {
                                format!("Сервер {number}")
                            }
                        };
                        summary.name.clone_from(&name);
                        summary.server_label = name;
                        summary.server.clear();
                        summary.group = (*label).to_owned();
                        return summary;
                    }
                    if let Some(source) = &profile.source
                        && let Some(device) = self
                            .subscriptions
                            .iter()
                            .find(|s| &s.id == source)
                            .and_then(|s| {
                                s.manifest.devices.iter().find(|d| {
                                    profile.id
                                        == format!("{source}:{}:{}", d.binding_id, d.device_id)
                                })
                            })
                    {
                        summary.server_label = device.server.clone();
                    }
                    summary
                })
                .collect(),
            settings: self.settings.clone(),
            selected: self.selected.clone().filter(|id| {
                self.profiles
                    .iter()
                    .any(|p| &p.id == id && p.provider_supported())
            }),
            subscriptions,
        }
    }

    pub fn import(&mut self, text: &str, group: &str) -> Result<usize, &'static str> {
        let mut incoming = profiles::import(text)?;
        if self.profiles.len() + incoming.len() > 4096 {
            return Err("too_many_profiles");
        }
        let group = group.trim();
        if group.len() > 256 {
            return Err("group_name_too_long");
        }
        if !group.is_empty() {
            for p in &mut incoming {
                p.group = group.into();
            }
        }
        let archive = text.contains("sbp.profiles.v1")
            || text.contains("sbp-profile://")
            || incoming
                .iter()
                .any(|p| matches!(p.protocol.as_str(), "policy" | "chain"));
        incoming.retain(|p| {
            if archive {
                return true;
            }
            !self
                .profiles
                .iter()
                .any(|existing| existing.original == p.original && existing.group == p.group)
        });
        let count = incoming.len();
        let start = self.profiles.len();
        self.profiles.extend(incoming);
        self.select_imported(start);
        Ok(count)
    }

    pub fn remove(&mut self, ids: &[String]) {
        self.profiles.retain(|p| !ids.contains(&p.id));
        if self.selected.as_ref().is_some_and(|id| ids.contains(id)) {
            // Deleting a profile must not authorize a different automatic route.
            self.selected = None;
        }
    }
}

pub trait SecretProtector: Send + Sync {
    fn protect(&self, plain: &[u8]) -> Result<Vec<u8>, &'static str>;
    fn unprotect(&self, sealed: &[u8]) -> Result<Vec<u8>, &'static str>;
}

pub struct Store {
    path: PathBuf,
    protector: Arc<dyn SecretProtector>,
    pub library: Library,
}
impl Store {
    pub fn open(path: &Path, protector: Arc<dyn SecretProtector>) -> Result<Self, &'static str> {
        let mut library = match fs::metadata(path) {
            Ok(meta) => {
                if meta.len() > MAX_SETTINGS {
                    return Err("settings_too_large");
                }
                let bytes = fs::read(path).map_err(|_| "settings_read_failed")?;
                let plain = Zeroizing::new(protector.unprotect(&bytes)?);
                serde_json::from_slice(&plain).map_err(|_| "settings_invalid_content")?
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Library::fresh(),
            Err(_) => return Err("settings_read_failed"),
        };
        // Sanitize in memory. Opening an existing store never rewrites it.
        for profile in &mut library.profiles {
            profile.clean_awg_comments();
        }
        let store = Self {
            path: path.into(),
            protector,
            library,
        };
        if !path.exists() {
            store.save()?;
        }
        Ok(store)
    }
    pub fn transaction<T>(
        &mut self,
        edit: impl FnOnce(&mut Library) -> Result<T, &'static str>,
    ) -> Result<T, &'static str> {
        let previous = self.library.clone();
        match edit(&mut self.library).and_then(|value| self.save().map(|_| value)) {
            Ok(value) => Ok(value),
            Err(error) => {
                self.library = previous;
                Err(error)
            }
        }
    }
    fn save(&self) -> Result<(), &'static str> {
        let parent = self.path.parent().ok_or("settings_invalid_path")?;
        fs::create_dir_all(parent).map_err(|_| "settings_directory_failed")?;
        let data = Zeroizing::new(
            serde_json::to_vec(&self.library).map_err(|_| "settings_encode_failed")?,
        );
        if data.len() as u64 > MAX_SETTINGS - 1024 {
            return Err("settings_too_large");
        }
        let bytes = self.protector.protect(&data)?;
        let mut file =
            tempfile::NamedTempFile::new_in(parent).map_err(|_| "settings_write_failed")?;
        file.write_all(&bytes)
            .and_then(|_| file.as_file().sync_all())
            .map_err(|_| "settings_write_failed")?;
        file.persist(&self.path)
            .map_err(|_| "settings_commit_failed")?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fresh_windows_store_uses_system_proxy_but_existing_choices_survive() {
        let library = Library::fresh();
        assert_eq!(library.settings.system_proxy, cfg!(windows));
        assert_eq!(library.settings.proxy_port, 10808);
        assert_eq!(library.settings.connection_mode, "proxy");
        for saved in [r#"{}"#, r#"{"system_proxy":false}"#] {
            assert!(
                !serde_json::from_str::<Settings>(saved)
                    .unwrap()
                    .system_proxy
            );
        }
    }

    #[test]
    fn legacy_external_feeds_hide_issuer_without_changing_engine_data() {
        let mut lib = Library::fresh();
        for source in ["one", "two"] {
            let saved = serde_json::from_value(serde_json::json!({
                "id":source, "url":"https://issuer.test/secret","certificate_sha256":"","refreshed_at":1,"retry_at":61,
                "last_authority":"issuer.test", "preferences":{"happ":true},
                "manifest":{"schema":"sbp.external.v1","name":"Issuer","active":true,
                    "revision":1,"refresh_after_seconds":60,"devices":[],"expires_at":"2099-01-01T00:00:00Z"}
            })).unwrap();
            let mut p = profiles::import_link("trojan://test@issuer.test:443#Issuer").unwrap();
            p.source = Some(source.into());
            p.group = "Issuer".into();
            lib.replace_subscription(saved, vec![p]).unwrap();
        }
        let view = lib.view();
        assert_eq!(view.subscriptions[0].name, "Happ");
        assert_eq!(view.subscriptions[1].name, "Happ 2");
        assert_eq!(view.profiles[1].group, "Happ 2");
        assert!(view.profiles[0].has_endpoint);
        assert!(
            !serde_json::to_string(&view)
                .unwrap()
                .to_lowercase()
                .contains("issuer")
        );
        assert_eq!(lib.profiles[0].server, "issuer.test");
        lib.subscriptions[0].preferences.name = "Моя сеть".into();
        assert_eq!(lib.view().profiles[0].group, "Моя сеть");
        assert_eq!(lib.view().subscriptions[0].name, "Моя сеть");
    }

    #[test]
    fn first_import_selects_a_supported_profile_and_respects_later_choices() {
        let mut lib = Library::fresh();
        let saved: crate::subscription::SavedSubscription = serde_json::from_value(serde_json::json!({
            "id":"a","url":"https://example.test/","certificate_sha256":"","refreshed_at":1,"retry_at":61,
            "manifest":{"schema":"linker.subscription.v1","name":"Example","active":true,
                "revision":1,"refresh_after_seconds":60,"devices":[],"expires_at":"2099-01-01T00:00:00Z"}
        })).unwrap();
        let mut first = profiles::import_link("trojan://one@example.test:443").unwrap();
        first.source = Some("a".into());
        first.protocol = "bypass-retired".into();
        let mut second = profiles::import_link("trojan://two@example.test:443").unwrap();
        second.source = Some("a".into());
        lib.replace_subscription(saved, vec![first, second.clone()])
            .unwrap();
        assert_eq!(lib.selected.as_ref(), Some(&second.id));
        lib.import("trojan://three@example.test:443", "").unwrap();
        assert_eq!(lib.selected.as_ref(), Some(&second.id));
        lib.subscriptions[0].manifest.active = false;
        lib.import("trojan://four@example.test:443", "").unwrap();
        assert_eq!(
            lib.selected.as_ref(),
            Some(&lib.profiles.last().unwrap().id)
        );
    }

    #[test]
    fn manual_connection_pins_one_profile_even_after_restoring_old_settings() {
        let mut lib = Library {
            settings: serde_json::from_str(r#"{"auto_switch":true}"#).unwrap(),
            ..Library::default()
        };
        assert!(!lib.settings.auto_switch);
        assert!(
            serde_json::to_value(&lib.settings)
                .unwrap()
                .get("auto_switch")
                .is_none()
        );
        let mut sub: crate::subscription::SavedSubscription = serde_json::from_value(serde_json::json!({
            "id":"a","url":"https://example.test/","certificate_sha256":"","refreshed_at":1,"retry_at":61,
            "manifest":{"schema":"linker.subscription.v1","name":"Admin","active":true,
                "revision":1,"refresh_after_seconds":60,"devices":[],"expires_at":"2030-01-01T00:00:00Z"}
        })).unwrap();
        lib.subscriptions.push(sub.clone());
        sub.id = "b".into();
        lib.subscriptions.push(sub);
        for (link, source) in [
            ("trojan://one@example.test:443", "a"),
            (
                "sbp-bypass://telemost?url=https%3A%2F%2Fexample.invalid%2Froom",
                "a",
            ),
            ("trojan://other@example.test:443", "b"),
            ("trojan://two@example.net:443", "a"),
        ] {
            let mut profile = profiles::import_link(link).unwrap();
            profile.source = Some(source.into());
            lib.profiles.push(profile);
        }
        let id = lib.profiles[3].id.clone();
        lib.selected = Some(id.clone());
        let profile = lib.connection_profile(&id).unwrap();
        assert_eq!(profile.id, id);
        assert_eq!(profile.server, "example.net");
        assert!(profile.config.get("resolved_members").is_none());
        let remaining = lib.profiles[..2].to_vec();
        let saved = lib.subscriptions[0].clone();
        for _ in 0..2 {
            lib.replace_subscription(saved.clone(), remaining.clone())
                .unwrap();
            assert!(lib.selected.is_none());
            assert_eq!(lib.connection_profile(&id).err(), Some("profile_not_found"));
        }
    }

    #[test]
    fn retired_provider_is_unavailable_without_erasing_the_stored_profile() {
        let link = "sbp-bypass://retired?url=https%3A%2F%2Fexample.invalid%2Froom";
        assert_eq!(
            profiles::import_link(link).err(),
            Some("unsupported_bypass_provider")
        );
        let mut old = profiles::import_link(&link.replace("retired", "telemost")).unwrap();
        old.protocol = "bypass-retired".into();
        old.config["provider"] = "retired".into();
        let lib = Library {
            selected: Some(old.id.clone()),
            profiles: vec![old],
            ..Default::default()
        };
        let view = lib.view();
        assert!(view.profiles.is_empty());
        assert!(view.selected.is_none());
        assert!(!lib.profile_available(&lib.profiles[0], 0));
        assert_eq!(
            crate::editor::resolve(&lib, &lib.profiles[0]).err(),
            Some("unsupported_bypass_provider")
        );
    }

    #[test]
    fn subscription_refresh_preserves_personal_profiles_and_respects_server_revocation() {
        use crate::subscription::{Manifest, SavedSubscription};
        let mut lib = Library::default();
        lib.import("trojan://personal@example.com:443", "Personal")
            .unwrap();
        let personal = lib.profiles[0].clone();
        let saved = SavedSubscription {
            mirrors: Vec::new(),
            last_authority: String::new(),
            preferences: Default::default(),
            id: "subscription-a".into(),
            url: "https://example.com/".into(),
            certificate_sha256: String::new(),
            manifest: Manifest {
                usage: Default::default(),
                routing: Vec::new(),
                schema: "linker.subscription.v1".into(),
                name: "QA".into(),
                expires_at: "2030-01-01T00:00:00Z".into(),
                active: true,
                revision: 1,
                refresh_after_seconds: 60,
                devices: vec![],
                warnings: vec![],
            },
            refreshed_at: 1,
            retry_at: 61,
            error: None,
        };
        let mut managed = profiles::import_link("trojan://managed@example.com:443").unwrap();
        managed.source = Some(saved.id.clone());
        let mut other = profiles::import_link("trojan://other@example.net:443").unwrap();
        other.source = Some("subscription-b".into());
        lib.profiles.push(other.clone());
        lib.replace_subscription(saved.clone(), vec![managed.clone()])
            .unwrap();
        assert!(lib.profile_available(&managed, 1));
        assert!(lib.profile_available(&managed, saved.manifest.expires_unix().unwrap()));
        let mut offline = saved.clone();
        offline.refreshed_at = 0;
        assert!(offline.pending_sync());
        assert!(offline.summary().expires_at.is_empty());
        assert_eq!(saved.summary().expires_at, saved.manifest.expires_at);
        assert!(lib.profile_available(&personal, i64::MAX));
        let mut revoked = saved;
        revoked.manifest.active = false;
        lib.replace_subscription(revoked, vec![]).unwrap();
        assert!(!lib.profile_available(&managed, 1));
        assert_eq!(lib.profiles.len(), 2);
        assert!(lib.profiles.iter().any(|p| p.id == personal.id));
        assert!(lib.profiles.iter().any(|p| p.id == other.id));
    }

    // Tests persistence mechanics, not OS cryptography. Production protectors are platform native.
    struct TestProtector;
    impl SecretProtector for TestProtector {
        fn protect(&self, plain: &[u8]) -> Result<Vec<u8>, &'static str> {
            Ok(plain.to_vec())
        }
        fn unprotect(&self, bytes: &[u8]) -> Result<Vec<u8>, &'static str> {
            Ok(bytes.to_vec())
        }
    }
    #[test]
    fn legacy_awg_cleaned_in_memory_without_rewriting_the_store() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.bin");
        let ini = "[Interface]\n# vPn://owner\n[Peer]";
        let mut profile = profiles::fresh(
            "amneziawg",
            profiles::Engine::AmneziaWg,
            "example.org".into(),
            443,
            "Device".into(),
            ini,
            serde_json::json!({"config":ini}),
        );
        profile.editor = Some(crate::editor::draft(&profile));
        let before = serde_json::to_vec(&Library {
            profiles: vec![profile],
            ..Default::default()
        })
        .unwrap();
        fs::write(&path, &before).unwrap();
        let store = Store::open(&path, Arc::new(TestProtector)).unwrap();
        assert_eq!(fs::read(path).unwrap(), before);
        assert_eq!(store.library.profiles[0].original, "[Interface]\n[Peer]");
        assert!(
            !serde_json::to_string(&store.library)
                .unwrap()
                .contains("owner")
        );
    }

    #[test]
    fn automatic_settings_preserve_profiles_and_rollback_failed_edits() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.bin");
        let mut store = Store::open(&path, Arc::new(TestProtector)).unwrap();
        store
            .transaction(|lib| lib.import("trojan://test@example.com:443", "Personal"))
            .unwrap();
        let before = fs::read(&path).unwrap();
        let result: Result<(), _> = store.transaction(|lib| {
            lib.settings.proxy_port = 1;
            Err("test_failure")
        });
        assert!(result.is_err());
        assert_eq!(store.library.settings.proxy_port, 10808);
        assert_eq!(fs::read(&path).unwrap(), before);
        drop(store);
        let loaded = Store::open(&path, Arc::new(TestProtector)).unwrap();
        assert_eq!(loaded.library.profiles.len(), 1);
        fs::write(&path, b"corrupted").unwrap();
        assert!(Store::open(&path, Arc::new(TestProtector)).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"corrupted");
    }
}
