//! Decode only the Amnezia Gateway fields SBP needs. Do not retain provider
//! URLs, display arbitrary configuration data, or surface parser errors.
use super::{MAX_IMPORT, Profile, decode_amnezia_data, trim_import};
use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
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
    xray: Option<Xray>,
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
    #[serde(rename = "hostName")]
    host_name: Option<String>,
    #[serde(default, deserialize_with = "awg_port")]
    port: Option<u16>,
    cascade_endpoint: Option<String>,
    #[serde(default, deserialize_with = "awg_port")]
    cascade_port: Option<u16>,
}

// The gateway uses a JSON number for port and a string for cascade_port.
fn awg_port<'de, D: serde::Deserializer<'de>>(de: D) -> Result<Option<u16>, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Port {
        Number(u16),
        Text(String),
    }
    match Option::<Port>::deserialize(de)? {
        None | Some(Port::Number(0)) => Ok(None),
        Some(Port::Number(p)) => Ok(Some(p)),
        Some(Port::Text(t)) if t.is_empty() => Ok(None),
        Some(Port::Text(t)) => t
            .parse::<u16>()
            .ok()
            .filter(|n| *n != 0)
            .map(Some)
            .ok_or_else(|| serde::de::Error::custom("invalid port")),
    }
}

impl Client {
    // Match ConnectionController: a cascade can replace the host and port
    // independently. Older exports may only have the INI endpoint.
    fn peer(&self, endpoint: &str) -> Result<String, &'static str> {
        let (host, port) = endpoint.trim().rsplit_once(':').ok_or(BAD_CONFIG)?;
        let target = self
            .cascade_endpoint
            .as_deref()
            .filter(|s| !s.is_empty())
            .or_else(|| self.host_name.as_deref().filter(|s| !s.is_empty()))
            .unwrap_or(host);
        let target = remote_peer(target)?;
        let port = self
            .cascade_port
            .or(self.port)
            .or_else(|| port.parse::<u16>().ok())
            .filter(|n| *n != 0)
            .ok_or(BAD_CONFIG)?;
        if target.contains(':') {
            Ok(format!("[{target}]:{port}"))
        } else {
            Ok(format!("{target}:{port}"))
        }
    }
}

#[derive(Deserialize)]
struct Xray {
    last_config: Option<serde_json::Value>,
}

// Amnezia serializes either Xray's native document or a client object
// containing that document as JSON under "config". Never run the supplied
// document. Only one VLESS peer is eligible for SBP's own outbound builder.
#[derive(Deserialize)]
struct XrayClient {
    #[serde(rename = "clientId", default)]
    client_id: String,
    config: Option<serde_json::Value>,
    outbounds: Option<Vec<Outbound>>,
}

// Gateway documents can append local helper outbounds. Only the leading
// VLESS peer is imported. Do not retain helper settings or routing rules.
#[derive(Deserialize)]
#[serde(tag = "protocol", rename_all = "lowercase")]
enum Outbound {
    Vless(Box<VlessOutbound>),
    Blackhole,
    Freedom,
    Dns,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VlessOutbound {
    settings: VlessSettings,
    stream_settings: Stream,
    proxy_settings: Option<serde::de::IgnoredAny>,
}

#[derive(Deserialize)]
struct VlessSettings {
    vnext: [VlessPeer; 1],
}

#[derive(Deserialize)]
struct VlessPeer {
    address: String,
    port: u16,
    users: [VlessUser; 1],
}

#[derive(Deserialize)]
struct VlessUser {
    id: String,
    encryption: String,
    #[serde(default)]
    flow: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Stream {
    network: String,
    security: String,
    reality_settings: Reality,
    sockopt: Option<serde::de::IgnoredAny>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Reality {
    #[serde(default)]
    server_name: String,
    #[serde(alias = "password")]
    public_key: String,
    #[serde(default)]
    short_id: String,
    #[serde(default)]
    fingerprint: String,
    #[serde(default)]
    spider_x: String,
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

fn xray_client(value: serde_json::Value, id: &str) -> Result<XrayClient, &'static str> {
    let client: XrayClient = match value {
        serde_json::Value::String(raw) => {
            let raw = Zeroizing::new(raw);
            if raw.len() > MAX_INI {
                return Err(BAD_CONFIG);
            }
            serde_json::from_str(trim_import(&raw))
        }
        object => serde_json::from_value(object),
    }
    .map_err(|_| BAD_CONFIG)?;
    if !client.client_id.is_empty() && !client.client_id.eq_ignore_ascii_case(id) {
        return Err(BAD_CONFIG);
    }
    Ok(client)
}

fn domain(host: &str) -> bool {
    let host = host.strip_suffix('.').unwrap_or(host);
    host.len() <= 253
        && host.contains('.')
        && !host.to_ascii_lowercase().ends_with(".localhost")
        && host.split('.').all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'-')
        })
        && matches!(url::Host::parse(host), Ok(url::Host::Domain(_)))
}

fn remote_peer(host: &str) -> Result<String, &'static str> {
    let bare = host
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(host);
    if let Ok(ip) = bare.parse::<IpAddr>() {
        let ip = ip.to_canonical();
        if ip.is_loopback() || ip.is_unspecified() || ip.is_multicast() {
            return Err("premium_local_endpoint");
        }
        Ok(ip.to_string())
    } else if bare.trim_end_matches('.').eq_ignore_ascii_case("localhost")
        || bare
            .trim_end_matches('.')
            .to_ascii_lowercase()
            .ends_with(".localhost")
    {
        Err("premium_local_endpoint")
    } else if domain(host) {
        Ok(host.to_owned())
    } else {
        Err(BAD_CONFIG)
    }
}

/// Parse a v1/config reply for the VLESS UUID sent as public_key. Unlike AWG,
/// VLESS echoes the requested UUID directly, with no private-key substitution.
pub fn premium_vless_profile(encoded: &str, client_id: &str) -> Result<Profile, &'static str> {
    let id = uuid::Uuid::parse_str(client_id).map_err(|_| BAD_CONFIG)?;
    if id.is_nil() || client_id.len() != 36 {
        return Err(BAD_CONFIG);
    }
    let data = gateway(encoded, BAD_CONFIG)?;
    let mut containers = data
        .containers
        .into_iter()
        .filter(|c| c.container == "amnezia-xray");
    let last = containers
        .next()
        .and_then(|c| c.xray)
        .and_then(|x| x.last_config)
        .ok_or(BAD_CONFIG)?;
    if containers.next().is_some() {
        return Err(BAD_CONFIG);
    }
    let mut client = xray_client(last, client_id)?;
    if let Some(raw) = client.config.take() {
        if client.outbounds.is_some() {
            return Err(BAD_CONFIG);
        }
        client = xray_client(raw, client_id)?;
    }
    if client.config.is_some() {
        return Err(BAD_CONFIG);
    }
    let mut outbounds = client.outbounds.ok_or(BAD_CONFIG)?.into_iter();
    let Some(Outbound::Vless(outbound)) = outbounds.next() else {
        return Err(BAD_CONFIG);
    };
    if !outbounds.all(|item| {
        matches!(
            item,
            Outbound::Blackhole | Outbound::Freedom | Outbound::Dns
        )
    }) {
        return Err(BAD_CONFIG);
    }
    let [peer] = outbound.settings.vnext;
    let server = remote_peer(&peer.address)?;
    let [user] = peer.users;
    let stream = outbound.stream_settings;
    let reality = stream.reality_settings;
    let mut public = [0; 32];
    if outbound.proxy_settings.is_some()
        || stream.sockopt.is_some()
        || stream.security != "reality"
        || !matches!(stream.network.as_str(), "tcp" | "raw")
        || !user.id.eq_ignore_ascii_case(client_id)
        || user.encryption != "none"
        || !matches!(
            user.flow.as_str(),
            "" | "xtls-rprx-vision" | "xtls-rprx-vision-udp443"
        )
        // Xray uses the destination when the provider omits the REALITY name.
        || (!reality.server_name.is_empty() && !domain(&reality.server_name))
        || URL_SAFE_NO_PAD.decode_slice(&reality.public_key, &mut public) != Ok(32)
        || public == [0; 32]
        || reality.short_id.len() > 16
        || reality.short_id.len() % 2 != 0
        || !reality.short_id.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err(BAD_CONFIG);
    }
    // Older Amnezia documents can contain a browser UA instead of a uTLS name.
    let fp = reality.fingerprint;
    let fp = if fp.is_empty() || fp.starts_with("Mozilla/5.0") {
        "firefox".to_owned()
    } else if identifier(&fp) {
        fp
    } else {
        return Err(BAD_CONFIG);
    };
    let path = reality.spider_x;
    if !path.is_empty()
        && (!path.starts_with('/')
            || path.starts_with("//")
            || path.len() > 2048
            || path.contains("://")
            || path.contains(['$', '\\'])
            || path.bytes().any(|b| !b.is_ascii_graphic()))
    {
        return Err(BAD_CONFIG);
    }
    let mut profile = crate::editor::Draft {
        name: "Amnezia Premium VLESS".into(),
        group: "Amnezia Premium".into(),
        protocol: "vless".into(),
        server,
        port: peer.port,
        fields: [
            ("id", id.to_string()),
            ("flow", user.flow),
            ("type", stream.network),
            ("security", stream.security),
            ("sni", reality.server_name),
            ("pbk", reality.public_key),
            ("sid", reality.short_id),
            ("fp", fp),
            ("spx", path),
        ]
        .into_iter()
        .map(|(key, value)| (key.to_owned(), value))
        .collect(),
        ..Default::default()
    }
    .build()
    .map_err(|_| BAD_CONFIG)?;
    // The account envelope and the provider's JSON must never be recoverable
    // from a profile, its editable copy, or an export.
    profile.editor = None;
    let owner = &data.auth_data.api_key;
    if !owner.is_empty() && profile.original.contains(owner) {
        return Err(BAD_CONFIG);
    }
    Ok(profile)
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
        &client,
        private_key,
        &data.auth_data.api_key,
        data.dns1.as_deref(),
        data.dns2.as_deref(),
    )
}

fn device_template(
    client: &Client,
    private_key: &str,
    api_key: &str,
    dns1: Option<&str>,
    dns2: Option<&str>,
) -> Result<String, &'static str> {
    let ini = client.config.as_str();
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
        } else if key == "endpoint" && peer {
            clean.push_str("Endpoint = ");
            clean.push_str(&client.peer(value)?);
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
        BAD_CONFIG, MAX_INI, PRIVATE, device_template, premium_awg_config, premium_key,
        premium_key_expiry, premium_vless_profile,
    };
    use base64::{
        Engine as _,
        engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    };
    use serde_json::json;

    const VLESS_ID: &str = "c57d4797-91f7-4624-85b4-374586bb6d99";

    fn xray_document() -> serde_json::Value {
        json!({
            "inbounds": [{"listen": "0.0.0.0", "protocol": "http"}],
            "routing": {"rules": [{"outboundTag":"external"}]},
            "outbounds": [{
                "protocol": "vless",
                "settings": {"vnext": [{
                    "address":"node.example", "port":443,
                    "users":[{"id":VLESS_ID, "flow":"xtls-rprx-vision", "encryption":"none"}]
                }]},
                "streamSettings": {
                    "network":"tcp", "security":"reality",
                    "realitySettings":{
                        "serverName":"example.org", "fingerprint":"chrome",
                        "publicKey":URL_SAFE_NO_PAD.encode([13u8;32]),
                        "spiderX":"/index", "shortId":"f0cc",
                        "extra":"owner-only"
                    }
                }
            }]
        })
    }

    fn xray_response(last_config: serde_json::Value) -> String {
        let data = json!({
            "config_version":2, "format_version":1,
            "auth_data":{"api_key":"owner-only"},
            "api_config":{"service_type":"amnezia-premium","service_protocol":"vless"},
            "containers":[{"container":"amnezia-xray","xray":{"last_config":last_config}}]
        });
        format!("vpn://{}", URL_SAFE_NO_PAD.encode(data.to_string()))
    }

    #[test]
    fn premium_vless_imports_only_the_validated_outbound() {
        let doc = xray_document();
        let wrapped =
            json!({"config":doc.to_string(), "clientId":VLESS_ID, "api_key":"owner-only"});
        for value in [
            doc.clone(),
            json!(doc.to_string()),
            wrapped.clone(),
            json!(wrapped.to_string()),
        ] {
            let profile = premium_vless_profile(&xray_response(value), VLESS_ID).unwrap();
            assert_eq!(profile.protocol, "vless");
            assert_eq!(profile.engine, super::super::Engine::Xray);
            assert_eq!(profile.server, "node.example");
            assert_eq!(profile.port, 443);
            let mut expected = doc["outbounds"][0].clone();
            expected["streamSettings"]["network"] = json!("raw");
            expected["streamSettings"]["realitySettings"]
                .as_object_mut()
                .unwrap()
                .remove("extra");
            assert_eq!(profile.config, expected);
            let stored = serde_json::to_string(&profile).unwrap();
            for forbidden in [
                "owner-only",
                "api_key",
                "vpn://",
                "inbounds",
                "routing",
                "outbounds",
            ] {
                assert!(!stored.contains(forbidden));
            }
            assert!(
                !serde_json::to_string(&profile.summary())
                    .unwrap()
                    .contains(VLESS_ID)
            );
        }
    }

    #[test]
    fn premium_vless_accepts_gateway_helpers_but_only_imports_the_peer() {
        let mut doc = xray_document();
        doc["outbounds"][0]["streamSettings"]["realitySettings"]["shortId"] = json!("");
        let expected = premium_vless_profile(&xray_response(doc.clone()), VLESS_ID).unwrap();
        for protocol in ["blackhole", "freedom", "dns"] {
            doc["outbounds"].as_array_mut().unwrap().push(json!({
                "tag": "discard-me", "protocol": protocol, "settings": {"extra": "owner-only"}
            }));
            let config = xray_response(json!(doc.to_string()));
            let profile = premium_vless_profile(&config, VLESS_ID).unwrap();
            assert_eq!(profile.config, expected.config);
            assert_eq!(profile.original, expected.original);
            let serialized = serde_json::to_string(&profile).unwrap();
            assert!(!serialized.contains("discard-me"));
            assert!(!serialized.contains("owner-only"));
        }
    }

    #[test]
    fn premium_vless_rejects_non_primary_or_additional_tunnels() {
        let peer = xray_document()["outbounds"][0].clone();
        let block = json!({"protocol": "blackhole"});
        for routes in [
            json!([]),
            json!([block]),
            json!([block, peer]),
            json!([peer, block, peer]),
            json!([peer, {"protocol":"socks","settings":{}}]),
            json!([peer, {"protocol":"vmess","settings":{}}]),
            json!([peer, {"protocol":"unknown"}]),
            json!([peer, {}]),
        ] {
            let config = xray_response(json!({"outbounds": routes}));
            assert_eq!(
                premium_vless_profile(&config, VLESS_ID).err(),
                Some(BAD_CONFIG)
            );
        }
    }

    #[test]
    fn premium_vless_rejects_mismatched_credentials_and_ambiguous_routes() {
        let doc = xray_document();
        let other = "bbd4c181-ec0a-4a65-a269-48c60dccd4d8";
        for id in [
            "",
            other,
            "00000000-0000-0000-0000-000000000000",
            "$XRAY_CLIENT_ID",
        ] {
            assert_eq!(
                premium_vless_profile(&xray_response(doc.clone()), id).err(),
                Some(BAD_CONFIG)
            );
        }
        let wrong_id = json!({"clientId":other, "config":doc.to_string()});
        assert_eq!(
            premium_vless_profile(&xray_response(wrong_id), VLESS_ID).err(),
            Some(BAD_CONFIG)
        );
        for (field, invalid) in [
            ("/protocol", json!("vmess")),
            ("/settings/vnext/0/users/0/id", json!(other)),
            ("/settings/vnext/0/users/0/encryption", json!("unknown")),
            (
                "/settings/vnext/0/address",
                json!("node.example@evil.example"),
            ),
            ("/settings/vnext/0/port", json!(0)),
            ("/streamSettings/security", json!("tls")),
            ("/streamSettings/realitySettings/publicKey", json!("bad")),
            ("/streamSettings/realitySettings/shortId", json!("bad")),
            (
                "/streamSettings/realitySettings/serverName",
                json!("example.org\nx"),
            ),
            (
                "/streamSettings/realitySettings/spiderX",
                json!("/owner-only"),
            ),
            (
                "/streamSettings/realitySettings/spiderX",
                json!("//evil.example"),
            ),
        ] {
            let mut changed = doc.clone();
            *changed["outbounds"][0].pointer_mut(field).unwrap() = invalid;
            assert_eq!(
                premium_vless_profile(&xray_response(changed), VLESS_ID).err(),
                Some(BAD_CONFIG),
                "{field}"
            );
        }
        let mut duplicate = doc.clone();
        duplicate["outbounds"]
            .as_array_mut()
            .unwrap()
            .push(doc["outbounds"][0].clone());
        let mut chained = doc.clone();
        chained["outbounds"][0]["streamSettings"]["sockopt"] = json!({"dialerProxy":"external"});
        for value in [
            duplicate,
            chained,
            json!({"config":doc.to_string(),"outbounds":doc["outbounds"]}),
        ] {
            assert_eq!(
                premium_vless_profile(&xray_response(value), VLESS_ID).err(),
                Some(BAD_CONFIG)
            );
        }
    }

    #[test]
    fn premium_vless_preserves_xray_default_for_empty_or_missing_sni() {
        for address in ["192.0.2.2", "2001:db8::3", "node.example"] {
            for missing in [false, true] {
                let mut doc = xray_document();
                let outbound = &mut doc["outbounds"][0];
                outbound["settings"]["vnext"][0]["address"] = json!(address);
                let reality = &mut outbound["streamSettings"]["realitySettings"];
                if missing {
                    reality.as_object_mut().unwrap().remove("serverName");
                } else {
                    reality["serverName"] = json!("");
                }
                let profile = premium_vless_profile(&xray_response(doc), VLESS_ID).unwrap();
                assert_eq!(profile.server, address);
                let tls = &profile.config["streamSettings"]["realitySettings"];
                assert_eq!(tls["serverName"], "");
                assert_eq!(tls["publicKey"], URL_SAFE_NO_PAD.encode([13u8; 32]));
            }
        }
    }

    #[test]
    fn premium_vless_local_endpoints_are_never_installed() {
        for address in [
            "127.0.0.1",
            "127.0.0.2",
            "0.0.0.0",
            "[::1]",
            "::ffff:127.0.0.1",
        ] {
            let mut doc = xray_document();
            doc["outbounds"][0]["settings"]["vnext"][0]["address"] = json!(address);
            for sni in ["example.org", "", "invalid name"] {
                let tls = &mut doc["outbounds"][0]["streamSettings"]["realitySettings"];
                tls["serverName"] = json!(sni);
                assert_eq!(
                    premium_vless_profile(&xray_response(doc.clone()), VLESS_ID).err(),
                    Some("premium_local_endpoint")
                );
            }
        }
    }

    #[test]
    fn premium_awg_uses_the_effective_gateway_peer() {
        let private = STANDARD.encode([3u8; 32]);
        let extract = |host: &str, cascade: &str, port: &str| {
            let client = json!({
                "config": native_template().replace("node.example", "127.0.0.2"),
                "hostName": host, "port": 51234,
                "cascade_endpoint": cascade, "cascade_port": port
            });
            let payload = json!({"config_version":2,
                "containers":[{"container":"amnezia-awg","awg":{"last_config":client.to_string()}}]});
            premium_awg_config(
                &format!("vpn://{}", URL_SAFE_NO_PAD.encode(payload.to_string())),
                &private,
            )
        };
        for (host, cascade, port, expected) in [
            ("relay.example", "", "", "relay.example:51234"),
            ("relay.example", "", "53", "relay.example:53"),
            ("127.0.0.2", "192.0.2.2", "", "192.0.2.2:51234"),
            ("127.0.0.2", "2001:db8::2", "443", "[2001:db8::2]:443"),
        ] {
            let ini = extract(host, cascade, port).unwrap();
            assert!(ini.ends_with(&format!("Endpoint = {expected}")));
        }
        for (host, cascade) in [("", ""), ("127.0.0.2", ""), ("relay.example", "::1")] {
            assert_eq!(
                extract(host, cascade, "").err(),
                Some("premium_local_endpoint")
            );
        }
        assert_eq!(
            extract("relay.example", "node.example\nKey = value", "").err(),
            Some(BAD_CONFIG)
        );
        assert_eq!(
            extract("relay.example", "", "65536").err(),
            Some(BAD_CONFIG)
        );
    }

    fn template_client(ini: &str) -> super::Client {
        serde_json::from_value(json!({"config": ini})).unwrap()
    }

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
    fn device_template_strips_account_comments() {
        let private = STANDARD.encode([3u8; 32]);
        let clean = device_template(
            &template_client(&native_template()),
            &private,
            "synthetic-owner",
            None,
            None,
        )
        .unwrap();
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
    fn device_template_rejects_non_ini_and_misplaced_or_repeated_placeholders() {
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
                device_template(
                    &template_client(&invalid),
                    &private,
                    "synthetic-owner",
                    None,
                    None
                )
                .err(),
                Some(BAD_CONFIG)
            );
        }
        assert_eq!(
            device_template(
                &template_client(&ini),
                "invalid",
                "synthetic-owner",
                None,
                None
            )
            .err(),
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
