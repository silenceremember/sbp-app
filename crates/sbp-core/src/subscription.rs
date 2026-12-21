use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use url::Url;

pub const MAX_MANIFEST_BYTES: usize = 2 * 1024 * 1024;
pub fn now() -> i64 {
    OffsetDateTime::now_utc().unix_timestamp()
}
pub fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

#[derive(Clone, Default, Serialize, Deserialize, Debug, PartialEq, Eq)]
#[serde(default)]
pub struct Usage {
    pub upload: Option<u64>,
    pub download: Option<u64>,
    pub total: Option<u64>,
}
impl Usage {
    pub fn from_header(value: &str) -> Self {
        let mut usage = Self::default();
        for pair in value.split(';') {
            let Some((key, value)) = pair.trim().split_once('=') else {
                continue;
            };
            let value = value.trim().parse::<u64>().ok();
            match key.trim() {
                "upload" => usage.upload = value,
                "download" => usage.download = value,
                "total" => usage.total = value,
                _ => {}
            }
        }
        usage
    }
}

// A mirror can only replace the authority of the original SBP device link.
// The path, device credential and HTTPS scheme must remain identical.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct PanelMirror {
    pub authority: String,
    pub pin: String,
}

fn valid_pin(pin: &str) -> bool {
    pin.len() == 64 && pin.bytes().all(|b| b.is_ascii_hexdigit())
}

impl PanelMirror {
    pub fn url(&self, primary: &str) -> Result<String, &'static str> {
        const BAD: &str = "invalid_subscription_mirror";
        SubscriptionSource::parse(primary)?;
        let parsed = Url::parse(primary).map_err(|_| BAD)?;
        if self.authority.len() > 260
            || !valid_pin(&self.pin)
            || !self
                .authority
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"-.:[]".contains(&c))
        {
            return Err(BAD);
        }
        let candidate = Url::parse(&format!("https://{}", self.authority)).map_err(|_| BAD)?;
        let host = candidate.host_str().ok_or(BAD)?;
        let port = candidate.port_or_known_default().ok_or(BAD)?;
        if port == 0
            || !format!("{host}:{port}").eq_ignore_ascii_case(&self.authority)
            || candidate.origin() == parsed.origin()
        {
            return Err(BAD);
        }
        let url = format!("https://{}{}", self.authority, parsed.path());
        SubscriptionSource::parse(&url)?;
        Ok(url)
    }
}

/// This fragment is local to the client. Never send the list to a server.
pub fn split_mirrors(input: &str) -> Result<(&str, Vec<PanelMirror>), &'static str> {
    const BAD: &str = "invalid_subscription_mirror";
    let input = input.trim();
    let Some((primary, fragment)) = input.split_once('#') else {
        return Ok((input, vec![]));
    };
    if !fragment.contains("&mirror=") {
        return Ok((input, vec![]));
    }
    if input.len() > 8192 {
        return Err(BAD);
    }
    let mut parts = fragment.split("&mirror=");
    let head = parts.next().ok_or(BAD)?;
    if !valid_pin(head.strip_prefix("sha256=").ok_or(BAD)?) {
        return Err(BAD);
    }
    let mut mirrors = Vec::new();
    let mut seen = HashSet::new();
    for pair in parts {
        if mirrors.len() >= 7 {
            return Err(BAD);
        }
        let (authority, pin) = pair.split_once(',').ok_or(BAD)?;
        let mirror = PanelMirror {
            authority: authority.to_ascii_lowercase(),
            pin: pin.to_ascii_lowercase(),
        };
        mirror.url(primary)?;
        if !seen.insert(mirror.authority.clone()) {
            return Err(BAD);
        }
        mirrors.push(mirror);
    }
    Ok((&input[..primary.len() + 1 + head.len()], mirrors))
}

/// The fragment labels a feed locally. It is not part of the HTTP request or its identity.
pub fn external_source(value: &str) -> &str {
    value.split_once('#').map_or(value, |(source, _)| source)
}

/// Only deliberate link labels are group names. Opaque parameters may contain credentials.
pub fn external_name(value: &str) -> String {
    fn clean(text: &str) -> Option<String> {
        let text = text.trim();
        if text.is_empty()
            || text.len() > 256
            || text.contains("://")
            || text.chars().any(|c| {
                c.is_control()
                    || matches!(c, '\u{fffd}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
            })
        {
            return None;
        }
        Some(text.to_owned())
    }
    let label = value.split_once('#').and_then(|(_, fragment)| {
        let raw = fragment
            .strip_prefix("name=")
            .or_else(|| fragment.strip_prefix("title="))
            .unwrap_or(fragment);
        if raw.contains(['&', '=', '#', '?']) || raw.starts_with('/') {
            return None;
        }
        clean(
            &percent_encoding::percent_decode_str(raw)
                .decode_utf8()
                .ok()?,
        )
    });
    label
        .or_else(|| {
            Url::parse(value)
                .ok()?
                .query_pairs()
                .find_map(|(field, value)| {
                    if matches!(field.as_ref(), "name" | "title") {
                        clean(&value)
                    } else {
                        None
                    }
                })
        })
        .unwrap_or_else(|| "SUB".into())
}

#[derive(Clone, Serialize, Deserialize)]
pub struct SavedSubscription {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mirrors: Vec<PanelMirror>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub last_authority: String,
    #[serde(default)]
    pub preferences: SubscriptionPreferences,
    pub id: String,
    pub url: String,
    pub certificate_sha256: String,
    pub manifest: Manifest,
    pub refreshed_at: i64,
    pub retry_at: i64,
    pub error: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(default)]
#[derive(Default)]
pub struct SubscriptionPreferences {
    pub name: String,
    pub refresh_seconds: u64,
    pub use_proxy: bool,
    pub ignore_routing: bool,
    /// Negotiate a Happ-compatible response for this external feed only.
    pub happ: bool,
}
#[derive(Serialize)]
pub struct SubscriptionSummary {
    pub mirror_count: usize,
    pub last_authority: String,
    pub using_mirror: bool,
    pub usage: Usage,
    pub routing: Vec<crate::advanced::RouteRule>,
    pub kind: String,
    pub preferences: SubscriptionPreferences,
    pub id: String,
    pub name: String,
    pub server: String,
    pub expires_at: String,
    pub active: bool,
    pub revision: u64,
    pub refreshed_at: i64,
    pub error: Option<String>,
}

impl SavedSubscription {
    pub fn is_external(&self) -> bool {
        self.manifest.schema == "sbp.external.v1"
    }

    pub fn display_name(&self) -> String {
        if !self.preferences.name.trim().is_empty() {
            return self.preferences.name.clone();
        }
        if self.is_external() {
            // Never reuse generated labels saved by older clients.
            return external_name(&self.url);
        }
        self.manifest.name.clone()
    }

    pub fn summary(&self) -> SubscriptionSummary {
        let external = self.is_external();
        SubscriptionSummary {
            mirror_count: self.mirrors.len(),
            last_authority: if external {
                String::new()
            } else {
                self.last_authority.clone()
            },
            using_mirror: self
                .mirrors
                .iter()
                .any(|m| m.authority.eq_ignore_ascii_case(&self.last_authority)),
            usage: self.manifest.usage.clone(),
            routing: self.manifest.routing.clone(),
            kind: if external { "external" } else { "sbp" }.into(),
            preferences: self.preferences.clone(),
            id: self.id.clone(),
            name: self.display_name(),
            server: Url::parse(&self.url)
                .ok()
                .and_then(|url| url.host_str().map(str::to_owned))
                .unwrap_or_default(),
            // An offline bundle can predate a renewal. Only display the date
            // after this installation has contacted the issuing panel.
            expires_at: if self.pending_sync() {
                String::new()
            } else {
                self.manifest.expires_at.clone()
            },
            active: self
                .manifest
                .available_at(OffsetDateTime::now_utc().unix_timestamp()),
            revision: self.manifest.revision,
            refreshed_at: self.refreshed_at,
            error: self.error.clone(),
        }
    }
}

impl SavedSubscription {
    pub fn pending_sync(&self) -> bool {
        self.manifest.schema == "linker.subscription.v1" && self.refreshed_at == 0
    }
}

pub struct SubscriptionSource {
    manifest_url: Url,
    profile_prefix: String,
    token: String,
}

impl SubscriptionSource {
    pub fn parse(value: &str) -> Result<Self, &'static str> {
        let mut url = Url::parse(value).map_err(|_| "invalid_subscription_url")?;
        if url.scheme() != "https"
            || url.host_str().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err("subscription_requires_https");
        }
        let path = url
            .path()
            .strip_suffix("/manifest.json")
            .ok_or("invalid_subscription_path")?;
        let (base, token) = path.rsplit_once("/s/").ok_or("invalid_subscription_path")?;
        if token.len() != 43
            || !token
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
        {
            return Err("invalid_subscription_token");
        }
        let token = token.to_owned();
        let profile_prefix = format!("{base}/client/v1/profile/");
        let manifest_path = format!("{base}/client/v1/manifest");
        url.set_path(&manifest_path);
        Ok(Self {
            manifest_url: url,
            profile_prefix,
            token,
        })
    }

    pub fn manifest_url(&self) -> &Url {
        &self.manifest_url
    }

    pub fn bearer_token(&self) -> &str {
        &self.token
    }

    pub fn profile_url(&self, device: &Device) -> Result<Url, &'static str> {
        let expected = format!(
            "{}{}/{}",
            self.profile_prefix, device.binding_id, device.device_id
        );
        if device.profile_path != expected {
            return Err("invalid_profile_path");
        }
        self.manifest_url
            .join(&expected)
            .map_err(|_| "invalid_profile_path")
    }
}

impl std::fmt::Debug for SubscriptionSource {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("SubscriptionSource(<redacted>)")
    }
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Device {
    pub binding_id: i64,
    pub device_id: i64,
    pub name: String,
    pub server: String,
    pub method: String,
    pub generation: u64,
    pub profile_path: String,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Manifest {
    #[serde(default)]
    pub usage: Usage,
    #[serde(default)]
    pub routing: Vec<crate::advanced::RouteRule>,
    pub schema: String,
    pub name: String,
    pub expires_at: String,
    pub active: bool,
    pub revision: u64,
    pub refresh_after_seconds: u64,
    pub devices: Vec<Device>,
    #[serde(default)]
    pub warnings: Vec<String>,
}

impl Manifest {
    pub fn parse(
        bytes: &[u8],
        source: &SubscriptionSource,
        previous: Option<&Self>,
    ) -> Result<Self, &'static str> {
        if bytes.len() > MAX_MANIFEST_BYTES {
            return Err("manifest_too_large");
        }
        let mut manifest: Self = serde_json::from_slice(bytes).map_err(|_| "invalid_manifest")?;
        if manifest.schema != "linker.subscription.v1"
            || manifest.revision == 0
            || manifest.devices.len() > 4096
        {
            return Err("unsupported_manifest");
        }
        manifest.expires_unix()?;
        let routing = crate::advanced::Advanced {
            rules: manifest.routing.clone(),
            ..Default::default()
        };
        routing.validate()?;
        if let Some(previous) = previous
            && manifest.revision < previous.revision
        {
            return Err("subscription_revision_rollback");
        }
        let generations: HashMap<_, _> = previous
            .into_iter()
            .flat_map(|m| &m.devices)
            .map(|d| ((d.binding_id, d.device_id), d.generation))
            .collect();
        let mut identities = HashSet::new();
        for device in &manifest.devices {
            if device.binding_id <= 0
                || device.device_id <= 0
                || device.generation == 0
                || !identities.insert((device.binding_id, device.device_id))
            {
                return Err("invalid_device_identity");
            }
            source.profile_url(device)?;
            if generations
                .get(&(device.binding_id, device.device_id))
                .is_some_and(|old| device.generation < *old)
            {
                return Err("profile_generation_rollback");
            }
        }
        // Old panels may include a retired provider alongside usable devices.
        manifest.devices.retain(|d| {
            d.method
                .strip_prefix("bypass-")
                .is_none_or(crate::profiles::supports_provider)
        });
        manifest.refresh_after_seconds = manifest.refresh_after_seconds.clamp(30, 3600);
        Ok(manifest)
    }

    pub fn expires_unix(&self) -> Result<i64, &'static str> {
        if self.schema == "sbp.external.v1" && self.expires_at.is_empty() {
            return Ok(i64::MAX);
        }
        OffsetDateTime::parse(&self.expires_at, &Rfc3339)
            .map(|t| t.unix_timestamp())
            .map_err(|_| "invalid_subscription_expiry")
    }

    pub fn available_at(&self, now_unix: i64) -> bool {
        // SBP enforces access at the node. A stale local date must not prevent
        // connecting to fetch an already renewed subscription. An explicit
        // withdrawal still removes the profiles and stops an active session.
        self.active
            && (self.schema == "linker.subscription.v1"
                || self.expires_unix().is_ok_and(|expires| expires > now_unix))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn external_groups_use_only_local_link_labels_or_explicit_title_parameters() {
        for (suffix, expected) in [
            ("", "SUB"),
            ("?token=private", "SUB"),
            ("?name=Work+group", "Work group"),
            ("?title=Home#Travel", "Travel"),
            ("#Home%20WiFi", "Home WiFi"),
            ("#title=%D0%94%D0%BE%D0%BC", "Дом"),
            ("#name=A+B", "A+B"),
            ("#access_token=private", "SUB"),
            ("#sha256=bad", "SUB"),
            ("#%20", "SUB"),
            ("#a%E2%80%AEb", "SUB"),
            ("#%FF", "SUB"),
            ("#https%3A%2F%2Fissuer.test%2Fprivate", "SUB"),
        ] {
            let link = format!("https://issuer.test/secret{suffix}");
            assert_eq!(external_name(&link), expected, "{suffix}");
            assert!(!external_source(&link).contains('#'));
        }
    }

    #[test]
    fn mirror_links_preserve_the_device_and_never_relax_tls() {
        let url = format!(
            "https://one.test:9443/linker/s/{}/manifest.json",
            "x".repeat(43)
        );
        let pin = "A".repeat(64);
        let base = format!("{url}#sha256={pin}");
        let link = format!("{base}&mirror=two.test:9443,{pin}&mirror=[::1]:443,{pin}");
        let (original, mirrors) = split_mirrors(&link).unwrap();
        assert_eq!(original, base);
        assert_eq!(mirrors.len(), 2);
        assert_eq!(mirrors[0].pin, pin.to_lowercase());
        assert_eq!(
            mirrors[0].url(&url).unwrap(),
            url.replace("one.test", "two.test")
        );
        assert_eq!(
            mirrors[1].url(&url).unwrap(),
            url.replace("one.test:9443", "[::1]:443")
        );
        assert!(split_mirrors(&base).unwrap().1.is_empty());
        assert!(
            split_mirrors(&format!("{url}&mirror=x:443,{pin}"))
                .unwrap()
                .1
                .is_empty()
        );
        assert!(split_mirrors(&format!("{url}#sha256=&mirror=two.test:443,{pin}")).is_err());
        assert!(split_mirrors(&format!("{base}&mirror=two.test:443,")).is_err());
        assert!(split_mirrors(&format!("{link}&mirror=TWO.TEST:9443,{pin}")).is_err());
        for bad in [
            "one.test:9443",
            "http://bad.test:443",
            "bad.test",
            "bad.test:0",
            "user@host:443",
            "host:443/path",
            "host:443#x",
            "host:443?x",
            "host:443&more=1",
        ] {
            assert!(split_mirrors(&format!("{base}&mirror={bad},{pin}")).is_err());
        }
    }

    #[test]
    fn retired_provider_does_not_block_other_profiles_in_a_subscription() {
        let source = SubscriptionSource::parse(&format!(
            "https://example.com/api/s/{}/manifest.json",
            "A".repeat(43)
        ))
        .unwrap();
        let devices: Vec<_> = ["bypass-retired", "xray", "bypass-telemost"]
            .iter()
            .enumerate()
            .map(|(i, method)| {
                let id = i + 1;
                json!({
                    "binding_id": 1, "device_id": id, "generation": 1,
                    "name": "device", "server": "test", "method": method,
                    "profile_path": format!("/api/client/v1/profile/1/{id}")
                })
            })
            .collect();
        let value = json!({
            "schema": "linker.subscription.v1", "name": "test", "revision": 1,
            "expires_at": "2030-01-01T00:00:00Z", "active": true,
            "refresh_after_seconds": 60, "devices": devices
        });
        let parsed = Manifest::parse(&serde_json::to_vec(&value).unwrap(), &source, None).unwrap();
        assert_eq!(parsed.devices.len(), 2);
        assert_eq!(parsed.devices[0].method, "xray");
        assert_eq!(parsed.devices[1].method, "bypass-telemost");
    }

    #[test]
    fn subscription_scope_and_rollback_are_enforced() {
        let source = SubscriptionSource::parse(&format!(
            "https://example.com/api/s/{}/manifest.json",
            "A".repeat(43)
        ))
        .unwrap();
        let mut value = json!({"schema":"linker.subscription.v1","name":"QA","expires_at":"2030-01-01T00:00:00Z","active":true,"revision":10,"refresh_after_seconds":60,"devices":[{"binding_id":1,"device_id":2,"name":"phone","server":"node","method":"xray","generation":4,"profile_path":"/api/client/v1/profile/1/2"}]});
        let parse = |v: &serde_json::Value, old: Option<&Manifest>| {
            Manifest::parse(&serde_json::to_vec(v).unwrap(), &source, old)
        };
        let old = parse(&value, None).unwrap();
        value["revision"] = json!(9);
        assert_eq!(
            parse(&value, Some(&old)).err(),
            Some("subscription_revision_rollback")
        );
        value["revision"] = json!(11);
        value["devices"][0]["generation"] = json!(3);
        assert_eq!(
            parse(&value, Some(&old)).err(),
            Some("profile_generation_rollback")
        );
        value["devices"][0]["generation"] = json!(4);
        value["devices"][0]["profile_path"] = json!("https://attacker.example/profile");
        assert_eq!(
            parse(&value, Some(&old)).err(),
            Some("invalid_profile_path")
        );
        assert!(!format!("{source:?}").contains(&"A".repeat(43)));
        assert!(!source.manifest_url().as_str().contains(&"A".repeat(43)));
        assert!(old.available_at(old.expires_unix().unwrap()));
        let mut denied = old.clone();
        denied.active = false;
        assert!(!denied.available_at(0));
        let mut external = old;
        external.schema = "sbp.external.v1".into();
        assert!(!external.available_at(external.expires_unix().unwrap()));
    }
}

#[cfg(test)]
mod usage_tests {
    use super::*;
    #[test]
    fn quota_header_rejects_invalid_and_overflow_without_inventing_zero() {
        let u = Usage::from_header("upload=10;download=90;total=100;expire=123");
        assert_eq!(u.upload, Some(10));
        assert_eq!(u.total, Some(100));
        let u = Usage::from_header("upload=-1;download=18446744073709551616;total=0");
        assert_eq!(u.upload, None);
        assert_eq!(u.download, None);
        assert_eq!(u.total, Some(0));
    }
}
