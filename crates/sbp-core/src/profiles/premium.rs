//! Decode only the Amnezia Gateway fields SBP needs. Do not retain provider
//! URLs, display arbitrary configuration data, or surface parser errors.
use super::{MAX_IMPORT, decode_amnezia_data, trim_import};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::Deserialize;
use std::net::IpAddr;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

const BAD_KEY: &str = "invalid_premium_key";
const BAD_CONFIG: &str = "invalid_premium_profile";
const PRIVATE: &str = "$WIREGUARD_CLIENT_PRIVATE_KEY";
const MAX_INI: usize = 64 * 1024;

/// Kept separate from profiles and their serializable summaries.
pub struct PremiumKey {
    pub api_key: String,
    pub user_country_code: String,
    pub server_country_code: String,
    pub countries: Vec<PremiumCountry>,
}

impl Drop for PremiumKey {
    fn drop(&mut self) {
        self.api_key.zeroize();
    }
}

#[derive(Deserialize)]
pub struct PremiumCountry {
    #[serde(rename = "server_country_code")]
    pub code: String,
    #[serde(default, rename = "server_country_name")]
    pub name: String,
    #[serde(default, rename = "available_protocols")]
    pub protocols: Vec<String>,
}

#[derive(Default, Deserialize, ZeroizeOnDrop)]
struct AuthData {
    #[serde(default)]
    api_key: String,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct ApiConfig {
    service_type: String,
    user_country_code: String,
    server_country_code: String,
    available_countries: Vec<PremiumCountry>,
    public_key: Option<PublicKeyInfo>,
}

// Bad or missing renewal metadata does not make the device INI unusable.
#[derive(Deserialize)]
#[serde(untagged)]
enum PublicKeyInfo {
    Timed { expires_at: String },
    Unknown(serde::de::IgnoredAny),
}

#[derive(Deserialize)]
struct Gateway {
    config_version: u32,
    #[serde(default)]
    format_version: u32,
    #[serde(default)]
    auth_data: AuthData,
    #[serde(default)]
    api_config: ApiConfig,
    #[serde(default)]
    containers: Vec<Container>,
    dns1: Option<String>,
    dns2: Option<String>,
}

#[derive(Deserialize)]
struct Container {
    container: String,
    awg: Option<Awg>,
}

#[derive(Deserialize)]
struct Awg {
    // A server entry does not have a client config until this device is issued one.
    last_config: Option<LastConfig>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum LastConfig {
    Serialized(String),
    Object(Client),
}

#[derive(Deserialize, ZeroizeOnDrop)]
struct Client {
    config: String,
}

fn gateway(text: &str, error: &'static str) -> Result<Gateway, &'static str> {
    if text.len() > MAX_IMPORT {
        return Err(error);
    }
    let text = trim_import(text);
    let (encoded, link) = match text.get(..6) {
        Some(prefix) if prefix.eq_ignore_ascii_case("vpn://") => (&text[6..], true),
        _ => (text, false),
    };
    // The 0xff Qt marker is valid here only for a parsed Gateway envelope.
    let (decoded, _) = decode_amnezia_data(encoded, link).map_err(|_| error)?;
    let decoded = Zeroizing::new(decoded);
    let data: Gateway = serde_json::from_str(trim_import(&decoded)).map_err(|_| error)?;
    if data.config_version != 2 || data.format_version > 1 {
        return Err(error);
    }
    Ok(data)
}

fn identifier(text: &str) -> bool {
    (1..=32).contains(&text.len())
        && text.starts_with(|c: char| c.is_ascii_alphabetic())
        && text
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}

/// Unix seconds for this device's public key, independent of subscription expiry.
/// A date without a time zone is ambiguous, so do not infer an expiry from it.
pub fn premium_key_expiry(encoded: &str) -> Option<i64> {
    let data = gateway(encoded, BAD_CONFIG).ok()?;
    let PublicKeyInfo::Timed { expires_at } = data.api_config.public_key? else {
        return None;
    };
    Some(
        OffsetDateTime::parse(&expires_at, &Rfc3339)
            .ok()?
            .unix_timestamp(),
    )
}

/// Read a Premium v2 key locally. A short exported key may omit the entire
/// country list, which the provider can supply during account lookup.
pub fn premium_key(text: &str) -> Result<PremiumKey, &'static str> {
    let Gateway {
        mut auth_data,
        api_config: api,
        ..
    } = gateway(text, BAD_KEY)?;
    let key = auth_data.api_key.as_str();
    if api.service_type != "amnezia-premium"
        || !(1..=4096).contains(&key.len())
        || !key.bytes().all(|c| c.is_ascii_graphic())
        || key.contains("://")
        || (!api.user_country_code.is_empty() && !identifier(&api.user_country_code))
        || (!api.server_country_code.is_empty() && !identifier(&api.server_country_code))
        || api.user_country_code.contains(key)
        || api.server_country_code.contains(key)
        || api.available_countries.len() > 1024
    {
        return Err(BAD_KEY);
    }
    for country in &api.available_countries {
        if !identifier(&country.code)
            || country.code.contains(key)
            || country.name.len() > 512
            || country.name.chars().any(char::is_control)
            || country.name.contains("://")
            || country.name.contains(key)
            || country.protocols.len() > 32
            || !country
                .protocols
                .iter()
                .all(|p| identifier(p) && !p.contains(key))
        {
            return Err(BAD_KEY);
        }
    }
    Ok(PremiumKey {
        api_key: std::mem::take(&mut auth_data.api_key),
        user_country_code: api.user_country_code,
        server_country_code: api.server_country_code,
        countries: api.available_countries,
    })
}

// DNS tokens in a template refer to the top-level DNS pair. Use the provider
// client's defaults when no address is set, and never inject arbitrary text.
fn dns<'a>(address: Option<&'a str>, fallback: &'a str) -> Result<&'a str, &'static str> {
    let address = address.filter(|s| !s.is_empty()).unwrap_or(fallback);
    address.parse::<IpAddr>().map_err(|_| BAD_CONFIG)?;
    Ok(address)
}

// Only device settings should cross from the account envelope into the INI.
// The runtime separately checks field placement, ranges and required values.
const DEVICE_FIELDS: &[&str] = &[
    "address",
    "dns",
    "mtu",
    "listenport",
    "publickey",
    "presharedkey",
    "endpoint",
    "allowedips",
    "persistentkeepalive",
    "jc",
    "jmin",
    "jmax",
    "s1",
    "s2",
    "s3",
    "s4",
    "h1",
    "h2",
    "h3",
    "h4",
    "i1",
    "i2",
    "i3",
    "i4",
    "i5",
    "headerprotectionkey",
    "contentpaddingaddition",
    "rekeyaftertime",
    "rekeytimeout",
    "rejectaftertime",
    "keepalivetimeout",
    "maxhandshakeattempts",
    "randomtrailers",
    "disablecookies",
];

/// Extract just the device INI from a v1/config response. Only the exact
/// PrivateKey placeholder can receive the local key. Call premium_device_config
/// in sbp-runtime to validate the tunnel parameters before storing a profile.
pub fn premium_awg_config(encoded: &str, private_key: &str) -> Result<String, &'static str> {
    let data = gateway(encoded, BAD_CONFIG)?;
    let mut awg = data
        .containers
        .into_iter()
        .filter(|c| matches!(c.container.as_str(), "amnezia-awg" | "amnezia-awg2"))
        .filter_map(|c| c.awg);
    let selected = awg.next().ok_or(BAD_CONFIG)?;
    if awg.next().is_some() {
        return Err(BAD_CONFIG);
    }
    let client = match selected.last_config.ok_or(BAD_CONFIG)? {
        LastConfig::Object(client) => client,
        LastConfig::Serialized(json) => {
            serde_json::from_str(&Zeroizing::new(json)).map_err(|_| BAD_CONFIG)?
        }
    };
    device_template(
        &client.config,
        private_key,
        &data.auth_data.api_key,
        data.dns1.as_deref(),
        data.dns2.as_deref(),
    )
}

/// v1/native_config returns a device INI directly, not a Gateway envelope.
/// Strip owner comments before inserting the locally generated device key.
/// Pass the result through premium_device_config before use or export.
pub fn premium_native_config(ini: &str, private_key: &str) -> Result<String, &'static str> {
    device_template(ini, private_key, "", None, None)
}

fn device_template(
    ini: &str,
    private_key: &str,
    api_key: &str,
    dns1: Option<&str>,
    dns2: Option<&str>,
) -> Result<String, &'static str> {
    if ini.len() > MAX_INI {
        return Err(BAD_CONFIG);
    }
    let mut bytes = Zeroizing::new([0u8; 32]);
    if STANDARD.decode_slice(private_key, &mut bytes[..]) != Ok(32) {
        return Err(BAD_CONFIG);
    }
    let mut lines = trim_import(ini)
        .split(['\r', '\n'])
        .map(|line| line.split(['#', ';']).next().unwrap_or_default().trim())
        .filter(|line| !line.is_empty());
    if lines.next() != Some("[Interface]") {
        return Err(BAD_CONFIG);
    }
    let mut clean = String::with_capacity(ini.len());
    clean.push_str("[Interface]");
    let mut peer = false;
    let mut key_offset = None;
    for line in lines {
        clean.push('\n');
        if line == "[Peer]" && !peer {
            peer = true;
            clean.push_str(line);
            continue;
        }
        let (key, value) = line.split_once('=').ok_or(BAD_CONFIG)?;
        let key = key.trim().to_ascii_lowercase();
        if key == "privatekey" {
            if peer || key_offset.is_some() || value.trim() != PRIVATE {
                return Err(BAD_CONFIG);
            }
            clean.push_str("PrivateKey = ");
            key_offset = Some(clean.len());
        } else if key == "dns" && value.contains('$') && !peer {
            clean.push_str("DNS = ");
            for (index, item) in value.split(',').map(str::trim).enumerate() {
                if index > 0 {
                    clean.push_str(", ");
                }
                clean.push_str(match item {
                    "$PRIMARY_DNS" => dns(dns1, "1.1.1.1")?,
                    "$SECONDARY_DNS" => dns(dns2, "1.0.0.1")?,
                    _ => item,
                });
            }
        } else if DEVICE_FIELDS.contains(&key.as_str()) {
            clean.push_str(line);
        } else {
            return Err(BAD_CONFIG);
        }
    }
    let offset = key_offset.ok_or(BAD_CONFIG)?;
    if !peer
        || clean.len() + private_key.len() > MAX_INI
        || clean.contains('$')
        || clean.contains("://")
        || clean
            .as_bytes()
            .windows(7)
            .any(|s| s.eq_ignore_ascii_case(b"api_key"))
        || (!api_key.is_empty() && (clean.contains(api_key) || private_key == api_key))
    {
        return Err(BAD_CONFIG);
    }
    clean.insert_str(offset, private_key);
    Ok(clean)
}

#[cfg(test)]
mod tests {
    use super::{
        BAD_CONFIG, MAX_INI, PRIVATE, premium_awg_config, premium_key, premium_key_expiry,
        premium_native_config,
    };
    use base64::{
        Engine as _,
        engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    };
    use serde_json::json;

    fn native_template() -> String {
        let public = STANDARD.encode([1u8; 32]);
        let header = STANDARD.encode([2u8; 32]);
        format!(
            "\u{feff}# vpn://synthetic-owner\r\n\
             [Interface]\r\nPrivateKey = {PRIVATE} ; owner\r\n\
             Address = 10.1.1.2/32\r\nDNS = 1.1.1.1\r\n\
             HeaderProtectionKey = {header}\r\nRandomTrailers = off\r\n\
             [Peer]\r\nPublicKey = {public}\r\n\
             AllowedIPs = 0.0.0.0/0, ::/0\r\nEndpoint = node.example:443\r\n"
        )
    }

    #[test]
    fn premium_expiry_uses_only_the_device_public_key_timestamp() {
        let mut reply = json!({
            "config_version": 2,
            "format_version": 1,
            "api_config": {
                "subscription": {"end_date": "2029-01-01T00:00:00Z"},
                "expires_at": "2030-01-01T00:00:00Z"
            },
            "containers": [{
                "container": "amnezia-awg",
                "awg": {"last_config": json!({"config": native_template()}).to_string()}
            }]
        });
        let encode =
            |v: &serde_json::Value| format!("vpn://{}", URL_SAFE_NO_PAD.encode(v.to_string()));
        assert_eq!(premium_key_expiry(&encode(&reply)), None);
        for date in [
            "2027-01-01T00:00:00Z",
            "2027-01-01T03:00:00.250+03:00",
            "2026-12-31T19:00:00-05:00",
        ] {
            reply["api_config"]["public_key"] = json!({"expires_at": date});
            assert_eq!(premium_key_expiry(&encode(&reply)), Some(1_798_761_600));
        }
        let private = STANDARD.encode([3u8; 32]);
        for metadata in [
            json!(null),
            json!("unrecognized"),
            json!({"expires_at": 123}),
            json!({"expires_at": ""}),
            json!({"expires_at": "2027-01-01T00:00:00"}),
            json!({"expires_at": "2027-02-29T00:00:00Z"}),
        ] {
            reply["api_config"]["public_key"] = metadata;
            let encoded = encode(&reply);
            assert_eq!(premium_key_expiry(&encoded), None);
            assert!(premium_awg_config(&encoded, &private).is_ok());
        }
        assert_eq!(premium_key_expiry("vpn://invalid!"), None);
    }

    #[test]
    fn native_config_is_a_raw_device_template_without_account_comments() {
        let private = STANDARD.encode([3u8; 32]);
        let clean = premium_native_config(&native_template(), &private).unwrap();
        assert_eq!(
            clean,
            format!(
                "[Interface]\nPrivateKey = {private}\nAddress = 10.1.1.2/32\nDNS = 1.1.1.1\n\
                 HeaderProtectionKey = {}\nRandomTrailers = off\n[Peer]\nPublicKey = {}\n\
                 AllowedIPs = 0.0.0.0/0, ::/0\nEndpoint = node.example:443",
                STANDARD.encode([2u8; 32]),
                STANDARD.encode([1u8; 32]),
            )
        );
        assert_eq!(
            super::super::import(&clean).unwrap()[0].protocol,
            "amneziawg"
        );
    }

    #[test]
    fn native_config_rejects_non_ini_and_misplaced_or_repeated_placeholders() {
        let private = STANDARD.encode([3u8; 32]);
        let ini = native_template();
        for invalid in [
            json!({"config": ini}).to_string(),
            "vpn://synthetic-owner".to_owned(),
            ini.replace(PRIVATE, &private),
            ini.replace("1.1.1.1", PRIVATE),
            ini.replace("node.example", "vpn://owner"),
            ini.replace("[Peer]", &format!("PrivateKey = {PRIVATE}\n[Peer]")),
            ini.replace("[Peer]", "[Peer]\n[Peer]"),
            ini.replace("[Peer]", "PostUp = run\n[Peer]"),
            ini.replace("[Peer]", "api_key = owner\n[Peer]"),
            format!("{ini}#{}", "x".repeat(MAX_INI)),
        ] {
            assert_eq!(
                premium_native_config(&invalid, &private).err(),
                Some(BAD_CONFIG)
            );
        }
        assert_eq!(
            premium_native_config(&ini, "invalid").err(),
            Some(BAD_CONFIG)
        );
    }

    #[test]
    fn premium_account_can_have_a_server_without_a_device_config() {
        let account = json!({
            "config_version": 2,
            "format_version": 1,
            "auth_data": {"api_key": "test-subscription-only"},
            "api_config": {"service_type": "amnezia-premium", "service_protocol": "awg"},
            "containers": [{"container": "amnezia-awg", "awg": {"port": "443"}}]
        });
        let key = format!("vpn://{}", URL_SAFE_NO_PAD.encode(account.to_string()));
        assert_eq!(premium_key(&key).unwrap().api_key, "test-subscription-only");
        let private = STANDARD.encode([3u8; 32]);
        assert_eq!(premium_awg_config(&key, &private).err(), Some(BAD_CONFIG));
    }
}
