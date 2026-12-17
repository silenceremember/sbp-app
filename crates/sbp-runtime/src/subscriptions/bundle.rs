//! A device handoff contains live credentials. It is not a library backup.
//! Never log the input, a deserialization error, or a credential.

use super::{Device, Manifest, PanelMirror, Profile, SavedSubscription, SubscriptionSource};
use sbp_core::{
    profiles::{self, Engine},
    subscription::{now, split_mirrors},
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

const SCHEMA: &str = "sbp.device.v1";
const LIMIT: usize = 8 * 1024 * 1024;
const INVALID: &str = "invalid_subscription_bundle";
const BAD_PROFILE: &str = "invalid_subscription_profile";
const INVALID_PREMIUM: &str = "invalid_premium_profile";

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Bundle {
    schema: String,
    link: String,
    manifest: Manifest,
    profiles: Vec<Entry>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    binding_id: i64,
    device_id: i64,
    original: String,
}

fn decode(text: &str) -> Result<Bundle, &'static str> {
    if text.len() > LIMIT {
        return Err("import_too_large");
    }
    let data: Bundle =
        serde_json::from_str(text.trim_start_matches('\u{feff}')).map_err(|_| INVALID)?;
    if data.schema != SCHEMA
        || data.manifest.schema != "linker.subscription.v1"
        || data.profiles.len() > 4096
    {
        return Err(INVALID);
    }
    Ok(data)
}

fn address(value: &str) -> Result<(&str, &str, Vec<PanelMirror>), &'static str> {
    if value.len() > 8192
        || value.contains('\\')
        || value.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(INVALID);
    }
    let (main, mirrors) = split_mirrors(value)?;
    let (url, pin) = main
        .split_once("#sha256=")
        .ok_or("invalid_certificate_pin")?;
    if pin.len() != 64 || !pin.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err("invalid_certificate_pin");
    }
    let source = SubscriptionSource::parse(url)?;
    if source.manifest_url().port() == Some(0) || source.manifest_url().path().starts_with("//") {
        return Err(INVALID);
    }
    Ok((url, pin, mirrors))
}

/// Return the full link for the same trust checks as a manually pasted URL.
pub fn link(text: &str) -> Result<String, &'static str> {
    let data = decode(text)?;
    address(&data.link)?;
    Ok(data.link)
}

// Only the INI keys consumed by the bundled AWG engine are portable.
// In particular, never accept hooks, includes or file-based key references.
fn inline_awg(text: &str) -> bool {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    text.lines().map(str::trim).all(|line| {
        if line.is_empty() || line.starts_with('#') || matches!(line, "[Interface]" | "[Peer]") {
            return true;
        }
        let Some((key, value)) = line.split_once('=') else {
            return false;
        };
        let value = value.trim();
        if value.is_empty() || value.contains('\\') || value.contains("://") {
            return false;
        }
        match key.trim().to_ascii_lowercase().as_str() {
            "privatekey" | "publickey" | "presharedkey" | "headerprotectionkey" => {
                STANDARD.decode(value).is_ok_and(|bytes| bytes.len() == 32)
            }
            "endpoint" => !value.contains(['/', '@', '?', '#']),
            "address"
            | "dns"
            | "mtu"
            | "persistentkeepalive"
            | "allowedips"
            | "jc"
            | "jmin"
            | "jmax"
            | "s1"
            | "s2"
            | "s3"
            | "s4"
            | "h1"
            | "h2"
            | "h3"
            | "h4"
            | "i1"
            | "i2"
            | "i3"
            | "i4"
            | "i5"
            | "listenport"
            | "contentpaddingaddition"
            | "rekeyaftertime"
            | "rekeytimeout"
            | "rejectaftertime"
            | "keepalivetimeout"
            | "maxhandshakeattempts"
            | "randomtrailers"
            | "disablecookies" => !value.starts_with('/'),
            _ => false,
        }
    })
}

fn premium_address(key: &str, item: &str) -> bool {
    let (address, prefix) = match item.trim().split_once('/') {
        Some((ip, bits)) if key != "dns" => (ip, Some(bits)),
        None if key == "dns" => (item.trim(), None),
        _ => return false,
    };
    let Ok(ip) = address.parse::<std::net::IpAddr>() else {
        return false;
    };
    let max = if ip.is_ipv4() { 32 } else { 128 };
    prefix.is_none_or(|bits| {
        bits.parse::<u8>()
            .is_ok_and(|n| n <= max && bits == n.to_string())
    }) && (key == "allowedips" || !(ip.is_unspecified() || ip.is_multicast()))
}

fn premium_endpoint(value: &str) -> bool {
    if value.contains('%') {
        return false;
    }
    if let Ok(addr) = value.parse::<std::net::SocketAddr>() {
        return addr.port() != 0 && !addr.ip().is_unspecified() && !addr.ip().is_multicast();
    }
    // Validate hostnames without resolving them during import.
    let Some((host, port)) = value.rsplit_once(':') else {
        return false;
    };
    let host = host.strip_suffix('.').unwrap_or(host);
    port.bytes().all(|b| b.is_ascii_digit())
        && port.parse::<u16>().is_ok_and(|port| port != 0)
        && host.len() <= 253
        && host.bytes().any(|b| b.is_ascii_alphabetic())
        && host.split('.').all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}

// Match the transport's INI grammar. inline_awg validates the final field
// allowlist, binary key material and absence of external references.
fn premium_field(key: &str, value: &str) -> bool {
    if value.chars().any(|c| c.is_control() && c != '\t') {
        return false;
    }
    match key {
        "address" | "dns" | "allowedips" => value.split(',').all(|v| premium_address(key, v)),
        "endpoint" => premium_endpoint(value),
        "privatekey" | "publickey" | "presharedkey" | "headerprotectionkey" => true,
        _ if value.starts_with('+') => false,
        "mtu" => value
            .parse::<u16>()
            .is_ok_and(|m| (576..=9000).contains(&m)),
        "listenport" | "s1" | "s2" | "s3" | "s4" => value.parse::<u16>().is_ok(),
        "jc" | "jmin" | "jmax" => value.parse::<u32>().is_ok(),
        "randomtrailers" | "disablecookies" => matches!(
            value.to_ascii_lowercase().as_str(),
            "true" | "false" | "t" | "f" | "1" | "0" | "on" | "off" | "yes" | "no"
        ),
        "i1" | "i2" | "i3" | "i4" | "i5" => value.starts_with('<') && value.ends_with('>'),
        // AWG 3.1 also represents PersistentKeepalive as a UintRange.
        _ => {
            let (lo, hi) = value.split_once('-').unwrap_or((value, value));
            !hi.starts_with('+')
                && matches!((lo.parse::<u32>(), hi.parse::<u32>()), (Ok(a), Ok(b)) if a <= b)
        }
    }
}

/// Import just one device INI from the provider. Never retain account comments
/// and never let this entry point decode a subscription, archive or custom JSON.
pub fn premium_device_config(text: &str) -> Result<Profile, &'static str> {
    if text.len() > 64 * 1024 {
        return Err(INVALID_PREMIUM);
    }
    let mut lines = text
        .trim_start()
        .trim_start_matches('\u{feff}')
        .split(['\r', '\n'])
        .map(|line| line.split(['#', ';']).next().unwrap_or_default().trim())
        .filter(|line| !line.is_empty());
    if lines.next() != Some("[Interface]") {
        return Err(INVALID_PREMIUM);
    }
    let mut clean = String::from("[Interface]");
    let mut peer = false;
    let mut seen = std::collections::HashSet::new();
    for line in lines {
        if line == "[Peer]" && !peer {
            peer = true;
            clean.push_str("\n[Peer]");
            continue;
        }
        let (key, value) = line.split_once('=').ok_or(INVALID_PREMIUM)?;
        let key = key.trim().to_ascii_lowercase();
        let peer_key = matches!(
            key.as_str(),
            "publickey" | "presharedkey" | "endpoint" | "allowedips" | "persistentkeepalive"
        );
        let repeatable = matches!(key.as_str(), "address" | "dns" | "allowedips");
        // Empty optional packet slots mean absent. The Go engine rejects
        // empty assignments, so omit them after checking section and uniqueness.
        let empty_slot =
            value.trim().is_empty() && matches!(key.as_str(), "i2" | "i3" | "i4" | "i5");
        if peer != peer_key
            || (peer && key != "publickey" && !seen.contains("publickey"))
            || (!empty_slot && !premium_field(&key, value.trim()))
            || (!seen.insert(key) && !repeatable)
        {
            return Err(INVALID_PREMIUM);
        }
        if !empty_slot {
            clean.push('\n');
            clean.push_str(line);
        }
    }
    let required = [
        "privatekey",
        "address",
        "publickey",
        "allowedips",
        "endpoint",
    ];
    if !required.iter().all(|key| seen.contains(*key)) || !inline_awg(&clean) {
        return Err(INVALID_PREMIUM);
    }
    let mut entries = profiles::import(&clean).map_err(|_| INVALID_PREMIUM)?;
    let profile = entries.pop().ok_or(INVALID_PREMIUM)?;
    if !entries.is_empty()
        || profile.engine != Engine::AmneziaWg
        || profile.protocol != "amneziawg"
        || profile.original != clean
    {
        return Err(INVALID_PREMIUM);
    }
    Ok(profile)
}

fn rebuild(original: &str, device: &Device) -> Result<Profile, &'static str> {
    let text = original.trim();
    // Whitelist primitive formats *before* the general importer can unwrap an
    // archive, a custom engine config, a compressed payload or a profile chain.
    if text.starts_with("[Interface]") {
        if !inline_awg(text) {
            return Err(BAD_PROFILE);
        }
    } else if !(text.starts_with("vless://") || text.starts_with("sbp-bypass://"))
        || text.chars().any(char::is_control)
        || text.contains('\\')
    {
        return Err(BAD_PROFILE);
    }
    let mut entries = profiles::import(text).map_err(|_| BAD_PROFILE)?;
    if entries.len() != 1 {
        return Err(BAD_PROFILE);
    }
    let p = entries.pop().ok_or(BAD_PROFILE)?;
    let stream = &p.config["streamSettings"];
    // The panel does not emit arbitrary nested Xray download settings.
    if p.original != text || stream["xhttpSettings"].get("extra").is_some() {
        return Err(BAD_PROFILE);
    }
    let valid = match (device.method.as_str(), p.engine, p.protocol.as_str()) {
        ("xray", Engine::Xray, "vless") => stream["network"] == "raw",
        ("xray-xhttp", Engine::Xray, "vless") => stream["network"] == "xhttp",
        ("amneziawg", Engine::AmneziaWg, "amneziawg") => true,
        (method, Engine::Bypass, protocol) => method == protocol,
        _ => false,
    };
    if !valid {
        return Err("subscription_method_mismatch");
    }
    Ok(p)
}

pub fn import(
    text: &str,
    id: &str,
    url: &str,
    pin: &str,
    mirrors: &[PanelMirror],
    previous: Option<&Manifest>,
) -> Result<(SavedSubscription, Vec<Profile>), &'static str> {
    let data = decode(text)?;
    let (source_url, source_pin, replicas) = address(&data.link)?;
    if source_url != url || !source_pin.eq_ignore_ascii_case(pin) || replicas != mirrors {
        return Err(INVALID);
    }
    let source = SubscriptionSource::parse(url)?;
    let bytes = serde_json::to_vec(&data.manifest).map_err(|_| INVALID)?;
    let manifest = Manifest::parse(&bytes, &source, previous)?;
    // A snapshot date may predate a renewal. Only the server can confirm
    // current access. An explicit revocation always requires a live refresh.
    if !manifest.active || previous.is_some_and(|old| !old.active) {
        return Err("subscription_access_denied");
    }
    if data.profiles.is_empty()
        || manifest.name.len() > 512
        || !manifest.routing.is_empty()
        || manifest.devices.len() != data.profiles.len()
        || manifest.devices.len() != data.manifest.devices.len()
    {
        return Err(INVALID);
    }
    let mut originals: HashMap<_, _> = data
        .profiles
        .into_iter()
        .map(|entry| ((entry.binding_id, entry.device_id), entry.original))
        .collect();
    let mut profiles = Vec::with_capacity(manifest.devices.len());
    for device in &manifest.devices {
        if source.profile_url(device)?.origin() != source.manifest_url().origin() {
            return Err("invalid_profile_path");
        }
        let original = originals
            .remove(&(device.binding_id, device.device_id))
            .ok_or(INVALID)?;
        let mut profile = rebuild(&original, device)?;
        profile.id = format!("{id}:{}:{}", device.binding_id, device.device_id);
        profile.name = format!("{} ({})", device.name, device.server);
        profile.group = manifest.name.clone();
        profile.source = Some(id.into());
        profiles.push(profile);
    }
    let saved = SavedSubscription {
        id: id.into(),
        url: url.into(),
        certificate_sha256: pin.into(),
        mirrors: replicas,
        last_authority: String::new(),
        preferences: Default::default(),
        refreshed_at: 0,
        retry_at: now() + 30,
        error: None,
        manifest,
    };
    Ok((saved, profiles))
}

pub fn export(saved: &SavedSubscription, profiles: &[Profile]) -> Result<String, &'static str> {
    if !saved.manifest.active || saved.error.as_deref() == Some("subscription_access_denied") {
        return Err("subscription_access_denied");
    }
    let mut link = format!("{}#sha256={}", saved.url, saved.certificate_sha256);
    for mirror in &saved.mirrors {
        link.push_str(&format!("&mirror={},{}", mirror.authority, mirror.pin));
    }
    let mut selected = HashMap::new();
    for profile in profiles
        .iter()
        .filter(|p| p.source.as_ref() == Some(&saved.id))
    {
        if selected
            .insert(profile.id.as_str(), profile.original.as_str())
            .is_some()
        {
            return Err(INVALID);
        }
    }
    let mut manifest = saved.manifest.clone();
    let mut entries = Vec::new();
    let mut size = 0usize;
    // A credential can be revoked between manifest delivery and profile fetch.
    // Only include devices for which we actually have this subscription's data.
    for device in &manifest.devices {
        let key = format!("{}:{}:{}", saved.id, device.binding_id, device.device_id);
        if let Some(original) = selected.remove(key.as_str()) {
            size = size.saturating_add(original.len());
            if size > LIMIT {
                return Err("import_too_large");
            }
            entries.push(Entry {
                binding_id: device.binding_id,
                device_id: device.device_id,
                original: original.into(),
            });
        }
    }
    if !selected.is_empty() {
        return Err(INVALID);
    }
    let included: std::collections::HashSet<_> = entries
        .iter()
        .map(|e| (e.binding_id, e.device_id))
        .collect();
    manifest
        .devices
        .retain(|d| included.contains(&(d.binding_id, d.device_id)));
    let data = Bundle {
        schema: SCHEMA.into(),
        link,
        manifest,
        profiles: entries,
    };
    let text = serde_json::to_string(&data).map_err(|_| INVALID)?;
    // Never hand out a file that cannot pass our own import and pin checks.
    import(
        &text,
        &saved.id,
        &saved.url,
        &saved.certificate_sha256,
        &saved.mirrors,
        None,
    )?;
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    use serde_json::{Value, json};

    fn premium_ini() -> String {
        let key = STANDARD.encode([251; 32]);
        format!(
            "[Interface]\nPrivateKey = {key}\nAddress = 10.1.1.2/32, fd00::2/128\n\
             DNS = 1.1.1.1\nMTU = 1280\nHeaderProtectionKey = {key}\nH1 = 50-100\n\
             RandomTrailers = off\n[Peer]\nPublicKey = {key}\nAllowedIPs = 0.0.0.0/0, ::/0\n\
             Endpoint = node.example:443"
        )
    }

    #[test]
    fn premium_config_keeps_only_the_device_ini() {
        let ini = premium_ini();
        let decorated = format!(
            "\u{feff}# vpn://owner\r\n; owner\r\n{} # owner",
            ini.replace('\n', " ; owner\r\n")
        );
        let profile = premium_device_config(&decorated).unwrap();
        assert_eq!(profile.original, ini);
        assert_eq!(profile.config["config"], ini);
        assert!(!serde_json::to_string(&profile).unwrap().contains("owner"));
        assert_eq!(profile.protocol, "amneziawg");
        assert!(premium_device_config(&ini.replace("node.example", "[2001:db8::1]")).is_ok());
        let full = format!("{ini}#{}", "x".repeat(64 * 1024 - ini.len() - 1));
        assert!(premium_device_config(&full).is_ok());
        assert_eq!(
            premium_device_config(&(full + "x")).err(),
            Some(INVALID_PREMIUM)
        );
    }

    #[test]
    fn premium_awg_keepalive_accepts_both_fixed_and_ranged_values() {
        let ini = premium_ini();
        for value in ["0", "25", "25-35", "20-20"] {
            let text = format!("{ini}\nPersistentKeepalive = {value}");
            let profile = premium_device_config(&text).unwrap();
            assert_eq!(profile.original, text);
            assert_eq!(profile.config["config"], text);
        }
        for value in ["", "-1", "25-", "35-25", "1-2-3", "1-+2", "0-4294967296"] {
            let text = format!("{ini}\nPersistentKeepalive = {value}");
            assert_eq!(premium_device_config(&text).err(), Some(INVALID_PREMIUM));
        }
    }

    #[test]
    fn premium_awg_omits_only_empty_optional_interface_slots() {
        let ini = premium_ini();
        let text = ini.replace(
            "[Peer]",
            "I1 = <r 2>\ni2 = \nI3=; unused\nI4 = <r 4>\nI5 = # unused\n[Peer]",
        );
        let profile = premium_device_config(&text).unwrap();
        let expected = ini.replace("[Peer]", "I1 = <r 2>\nI4 = <r 4>\n[Peer]");
        assert_eq!(profile.original, expected);
        assert_eq!(profile.config["config"], expected);
        for invalid in [
            format!("{ini}\nI2 ="),
            ini.replace("[Peer]", "I2 =\nI2 = <r 4>\n[Peer]"),
            ini.replace("[Peer]", "I1 =\n[Peer]"),
            ini.replace("[Peer]", "I2 = invalid\n[Peer]"),
            ini.replace("[Peer]", "I6 =\n[Peer]"),
            ini.replace("[Peer]", "PostUp =\n[Peer]"),
        ] {
            assert_eq!(premium_device_config(&invalid).err(), Some(INVALID_PREMIUM));
        }
    }

    #[test]
    fn premium_config_rejects_non_device_inputs_and_malformed_peers() {
        let ini = premium_ini();
        for invalid in [
            "vpn://owner".into(),
            "https://example.test/owner".into(),
            example().to_string(),
            ini.lines()
                .filter(|line| !line.starts_with('H') && !line.starts_with("RandomTrailers"))
                .collect::<Vec<_>>()
                .join("\n"),
            format!("{ini}\n[Peer]"),
            format!("{ini}\n{ini}"),
            format!("{ini}\nEndpoint = node.example:443"),
            ini.replace("[Peer]", "PostUp = run\n[Peer]"),
            ini.replace("[Peer]", "I1 = https://example.test\n[Peer]"),
            ini.replace("[Peer]", "[Peer]\nPersistentKeepalive = 25"),
            ini.replace("10.1.1.2/32", "10.1.1.2/33"),
            ini.replace("::/0", "::/129"),
            ini.replace("MTU = 1280", "MTU = 1"),
            ini.replace("DNS = 1.1.1.1", "DNS = resolver.example"),
            ini.replace("HeaderProtectionKey = ", "HeaderProtectionKey = bad"),
            ini.replace("node.example:443", "user@node.example:443"),
            ini.replace("node.example:443", "node.example:0"),
            ini.replace("node.example:443", "https://node.example:443"),
            ini.replace("node.example:443", "0.0.0.0:443"),
        ] {
            assert_eq!(premium_device_config(&invalid).err(), Some(INVALID_PREMIUM));
        }
        for key in [
            "PrivateKey",
            "Address",
            "PublicKey",
            "AllowedIPs",
            "Endpoint",
        ] {
            let missing = ini
                .lines()
                .filter(|line| !line.starts_with(key))
                .collect::<Vec<_>>()
                .join("\n");
            assert_eq!(premium_device_config(&missing).err(), Some(INVALID_PREMIUM));
        }
    }

    fn example() -> Value {
        // A valid base64-encoded key may start with a slash.
        let key = STANDARD.encode([255; 32]);
        let awg = format!(
            "[Interface]\nAddress = 10.1.0.2/32\nPrivateKey = {key}\nJc = 5\n[Peer]\nPublicKey = {key}\nAllowedIPs = 0.0.0.0/0\nEndpoint = example.test:443"
        );
        let methods = [
            ("xray", "vless://test@example.test:443?type=tcp"),
            (
                "xray-xhttp",
                "vless://test@example.test:28443?type=xhttp&path=%2Fa",
            ),
            ("amneziawg", awg.as_str()),
            (
                "bypass-telemost",
                "sbp-bypass://telemost?url=https%3A%2F%2Fexample.test%2Fcall",
            ),
        ];
        let mut devices = Vec::new();
        let mut profiles = Vec::new();
        for (index, (method, original)) in methods.into_iter().enumerate() {
            let node = index / 2 + 1;
            let device = index % 2 + 1;
            devices.push(json!({
                "binding_id": node, "device_id": device, "generation": 2, "method": method,
                "name": "Office", "server": format!("Node {node}"),
                "profile_path": format!("/linker/client/v1/profile/{node}/{device}")
            }));
            profiles.push(json!({"binding_id": node, "device_id": device, "original": original}));
        }
        profiles.reverse();
        json!({
            "schema": SCHEMA,
            "link": format!("https://primary.test/linker/s/{}/manifest.json#sha256={}&mirror=replica.test:443,{}",
                "x".repeat(43), "ab".repeat(32), "cd".repeat(32)),
            "manifest": {
                "schema": "linker.subscription.v1", "name": "Phone", "active": true,
                "expires_at": "2000-01-01T00:00:00Z", "revision": 7,
                "refresh_after_seconds": 300, "devices": devices
            },
            "profiles": profiles
        })
    }

    fn read(
        value: &Value,
        previous: Option<&Manifest>,
    ) -> Result<(SavedSubscription, Vec<Profile>), &'static str> {
        let text = value.to_string();
        let full = link(&text)?;
        let (url, pin, mirrors) = address(&full)?;
        import(&text, "local", url, pin, &mirrors, previous)
    }

    #[test]
    fn past_snapshot_date_allows_online_recheck_and_only_device_credentials_round_trip() {
        let example = example();
        let start = now();
        let (mut saved, mut profiles) = read(&example, None).unwrap();
        assert!(saved.manifest.expires_unix().unwrap() < start);
        assert_eq!(saved.refreshed_at, 0);
        assert!((start + 30..=now() + 30).contains(&saved.retry_at));
        assert!(saved.error.is_none() && saved.last_authority.is_empty());
        assert_eq!(saved.mirrors.len(), 1);
        assert_eq!(profiles.len(), 4);
        assert_eq!(profiles[0].id, "local:1:1");
        assert_eq!(profiles[1].summary().transport, "xhttp");
        assert_eq!(profiles[2].protocol, "amneziawg");
        assert_eq!(profiles[3].config["provider"], "telemost");
        assert!(
            profiles
                .iter()
                .all(|p| p.group == "Phone" && p.source.as_deref() == Some("local"))
        );
        profiles[3].config["cache"] = json!("sensitive_cache");
        saved.preferences.name = "private_setting".into();
        let mut foreign = profiles[1].clone();
        foreign.source = Some("other".into());
        foreign.original = "another_credential".into();
        profiles.push(foreign);
        let text = export(&saved, &profiles).unwrap();
        for private in [
            "sensitive_cache",
            "private_setting",
            "another_credential",
            "\"config\":",
        ] {
            assert!(!text.contains(private));
        }
        assert_eq!(link(&text).unwrap(), example["link"]);
        let (restored, restored_profiles) =
            read(&serde_json::from_str(&text).unwrap(), Some(&saved.manifest)).unwrap();
        assert_eq!(restored.mirrors, saved.mirrors);
        assert_eq!(restored_profiles.len(), 4);
        assert!(restored_profiles[3].config.get("cache").is_none());
    }

    #[test]
    fn previously_denied_or_older_files_cannot_restore_access() {
        let mut data = example();
        let (mut prior, profiles) = read(&data, None).unwrap();
        prior.manifest.active = false;
        assert_eq!(
            read(&data, Some(&prior.manifest)).err(),
            Some("subscription_access_denied")
        );
        assert_eq!(
            export(&prior, &profiles).err(),
            Some("subscription_access_denied")
        );
        prior.manifest.active = true;
        prior.manifest.revision += 1;
        assert_eq!(
            read(&data, Some(&prior.manifest)).err(),
            Some("subscription_revision_rollback")
        );
        prior.manifest.revision -= 1;
        prior.manifest.devices[0].generation += 1;
        assert_eq!(
            read(&data, Some(&prior.manifest)).err(),
            Some("profile_generation_rollback")
        );
        data["manifest"]["active"] = json!(false);
        assert_eq!(read(&data, None).err(), Some("subscription_access_denied"));
    }

    #[test]
    fn rejects_config_injection_local_files_and_unsupported_methods() {
        let mut data = example();
        for payload in [
            "file:///tmp/node",
            r#"{"outbounds":[{"protocol":"vless"}]}"#,
            r#"{"schema":"sbp.profiles.v1","profiles":[{"protocol":"chain"}]}"#,
            "sbp-profile://e30",
            "vless://test@example.test:443\nsocks://example.test:1080",
            "sbp-bypass://telemost?url=file%3A%2F%2F%2Ftmp%2Fsecret",
            "vless://test@example.test:28443?type=xhttp&extra=%7B%7D",
        ] {
            data["profiles"][0]["original"] = json!(payload);
            assert_eq!(read(&data, None).err(), Some(BAD_PROFILE));
        }
        data["profiles"][0]["original"] =
            json!("sbp-bypass://bitrix?url=https%3A%2F%2Fexample.test");
        assert_eq!(
            read(&data, None).err(),
            Some("subscription_method_mismatch")
        );
        let mut data = example();
        let ini = data["profiles"][1]["original"].as_str().unwrap();
        data["profiles"][1]["original"] = json!(format!("{ini}\nInclude = local.conf"));
        assert_eq!(read(&data, None).err(), Some(BAD_PROFILE));
        let mut data = example();
        data["profiles"][0]["config"] = json!({"cache":{}});
        assert_eq!(read(&data, None).err(), Some(INVALID));
    }

    #[test]
    fn pins_device_identity_and_size_are_bound_to_import() {
        let mut data = example();
        let text = data.to_string();
        let full = link(&text).unwrap();
        let (url, pin, mirrors) = address(&full).unwrap();
        assert_eq!(
            import(&text, "id", url, pin, &[], None).err(),
            Some(INVALID)
        );
        assert_eq!(
            import(&text, "id", url, &"00".repeat(32), &mirrors, None).err(),
            Some(INVALID)
        );
        assert_eq!(
            import(
                &text,
                "id",
                &url.replace("primary", "other"),
                pin,
                &mirrors,
                None
            )
            .err(),
            Some(INVALID)
        );
        assert!(address(url).is_err());
        assert!(address(&full.replace("https:", "http:")).is_err());
        assert_eq!(link(&" ".repeat(LIMIT + 1)).err(), Some("import_too_large"));
        data["profiles"][0] = data["profiles"][1].clone();
        assert_eq!(read(&data, None).err(), Some(INVALID));
        data["profiles"][0]["device_id"] = json!(117);
        assert_eq!(read(&data, None).err(), Some(INVALID));
        data["manifest"]["devices"][0]["profile_path"] = json!("https://other.test/profile");
        assert_eq!(read(&data, None).err(), Some("invalid_profile_path"));
    }
}
