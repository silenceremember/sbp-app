use base64::{Engine as _, engine::general_purpose};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use url::Url;
use uuid::Uuid;

mod premium;
pub use premium::{
    PremiumCountry, PremiumKey, premium_awg_config, premium_key, premium_key_expiry,
    premium_vless_profile,
};

const MAX_IMPORT: usize = 8 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Engine {
    Xray,
    SingBox,
    AmneziaWg,
    Bypass,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Profile {
    #[serde(default)]
    pub editor: Option<crate::editor::Draft>,
    pub id: String,
    pub name: String,
    pub protocol: String,
    pub engine: Engine,
    pub server: String,
    pub port: u16,
    pub group: String,
    pub source: Option<String>,
    pub original: String,
    pub config: Value,
    pub warnings: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ProfileSummary {
    // Metadata only. A complete Xray document must still run as a custom
    // profile so its routing, balancer and DNS remain intact.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protocol_hint: Option<String>,
    pub server_label: String,
    #[serde(default)]
    pub has_endpoint: bool,
    pub transport: String,
    pub tls: String,
    pub id: String,
    pub name: String,
    pub protocol: String,
    pub engine: Engine,
    pub server: String,
    pub port: u16,
    pub group: String,
    pub source: Option<String>,
    pub warnings: Vec<String>,
}

pub(crate) fn supports_provider(provider: &str) -> bool {
    matches!(provider, "vk" | "telemost" | "dion" | "bitrix" | "blink")
}

impl Profile {
    // Older builds stored the complete device file in several fields. The
    // native transport only needs the INI, never the provider's account key.
    pub(crate) fn clean_awg_comments(&mut self) {
        if self.engine != Engine::AmneziaWg {
            return;
        }
        let Some(raw) = self.config["config"].as_str() else {
            return;
        };
        let ini = clean_wireguard(raw);
        if contains_vpn_link(&self.original) {
            self.original = ini.to_string();
        }
        if let Some(editor) = &mut self.editor
            && contains_vpn_link(&editor.configuration)
        {
            editor.configuration = ini.to_string();
        }
        if let std::borrow::Cow::Owned(clean) = ini {
            self.config["config"] = Value::String(clean);
        }
    }

    pub(crate) fn provider_supported(&self) -> bool {
        if let Some(provider) = self.protocol.strip_prefix("bypass-") {
            self.engine == Engine::Bypass
                && supports_provider(provider)
                && self.config["provider"].as_str() == Some(provider)
        } else {
            self.engine != Engine::Bypass
        }
    }

    pub fn summary(&self) -> ProfileSummary {
        let node = if self.protocol == "custom"
            && self.engine == Engine::SingBox
            && !self.server.is_empty()
        {
            self.config["outbounds"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|o| o["tag"] == self.config["route"]["final"])
        } else {
            None
        };
        let c = node.unwrap_or(&self.config);
        let display_protocol = node
            .and_then(|n| n["type"].as_str())
            .unwrap_or(&self.protocol);
        let (transport, tls) = match self.engine {
            Engine::AmneziaWg => ("udp", "none"),
            Engine::Bypass => ("webrtc", "dtls"),
            Engine::Xray if !matches!(self.protocol.as_str(), "custom" | "policy" | "chain") => {
                let network = c["streamSettings"]["network"].as_str().unwrap_or("tcp");
                (
                    if network == "raw" { "tcp" } else { network },
                    c["streamSettings"]["security"].as_str().unwrap_or("none"),
                )
            }
            Engine::SingBox if self.protocol != "custom" || node.is_some() => (
                c["transport"]["type"].as_str().unwrap_or(
                    if matches!(self.protocol.as_str(), "hysteria2" | "tuic" | "wireguard") {
                        "udp"
                    } else {
                        "tcp"
                    },
                ),
                if c["tls"]["reality"]["enabled"] == true {
                    "reality"
                } else if c["tls"]["enabled"] == true {
                    "tls"
                } else {
                    "none"
                },
            ),
            _ => ("", ""),
        };
        let mut summary = ProfileSummary {
            protocol_hint: None,
            server_label: self.server.clone(),
            has_endpoint: !self.server.is_empty(),
            transport: if [
                "tcp",
                "udp",
                "ws",
                "xhttp",
                "grpc",
                "httpupgrade",
                "kcp",
                "quic",
                "http",
                "h2",
                "webrtc",
            ]
            .contains(&transport)
            {
                transport.into()
            } else {
                String::new()
            },
            tls: if ["none", "tls", "reality", "dtls"].contains(&tls) {
                tls.into()
            } else {
                String::new()
            },
            id: self.id.clone(),
            name: self.name.clone(),
            protocol: display_protocol.to_owned(),
            engine: self.engine,
            server: self.server.clone(),
            port: self.port,
            group: self.group.clone(),
            source: self.source.clone(),
            warnings: self.warnings.clone(),
        };
        if self.engine == Engine::Xray && self.protocol == "custom" && self.source.is_some() {
            describe_xray(&self.config, &mut summary);
        }
        summary
    }
}

fn describe_xray(config: &Value, summary: &mut ProfileSummary) {
    if config["routing"]["balancers"]
        .as_array()
        .is_some_and(|b| !b.is_empty())
    {
        summary.protocol_hint = Some("auto".into());
        return;
    }
    let mut peers = config["outbounds"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|o| {
            !matches!(
                o["protocol"].as_str(),
                Some("dns" | "freedom" | "blackhole")
            )
        });
    let Some(o) = peers.next() else { return };
    if peers.next().is_some() {
        return;
    }
    let (label, peer) = match o["protocol"].as_str() {
        Some(p @ ("vless" | "vmess")) => (p, &o["settings"]["vnext"][0]),
        Some(p @ ("shadowsocks" | "trojan")) => (p, &o["settings"]["servers"][0]),
        Some("hysteria") if o["settings"]["version"] == 2 => ("hysteria2", &o["settings"]),
        _ => return,
    };
    let stream = &o["streamSettings"];
    summary.protocol_hint = Some(label.to_owned());
    summary.port = peer["port"]
        .as_u64()
        .and_then(|n| u16::try_from(n).ok())
        .unwrap_or_default();
    summary.transport = match stream["network"].as_str() {
        Some("hysteria") => "udp",
        Some(s @ ("ws" | "grpc" | "xhttp" | "kcp" | "httpupgrade" | "http" | "quic")) => s,
        Some("tcp" | "raw") | None => "tcp",
        _ => "",
    }
    .into();
    summary.tls = match stream["security"].as_str() {
        Some(s @ ("tls" | "reality")) => s,
        _ => "none",
    }
    .into();
}

fn decode64_bytes(value: &str) -> Result<Vec<u8>, &'static str> {
    let clean = value.trim().trim_end_matches('=');
    general_purpose::STANDARD_NO_PAD
        .decode(clean)
        .or_else(|_| general_purpose::URL_SAFE_NO_PAD.decode(clean))
        .map_err(|_| "invalid_base64")
}

fn decode64(value: &str) -> Result<String, &'static str> {
    String::from_utf8(decode64_bytes(value)?).map_err(|_| "invalid_base64")
}

fn trim_import(text: &str) -> &str {
    text.trim().trim_start_matches('\u{feff}').trim_start()
}

fn amnezia_subscription(config: &Value) -> bool {
    config["type"] == "subscription"
        || config["auth_data"].get("api_key").is_some()
        || matches!(
            config["api_config"]["service_type"].as_str(),
            Some("amnezia-premium" | "amnezia-free" | "external-premium")
        )
        || (config.get("api_endpoint").is_some() && config.get("api_key").is_some())
}

// Amnezia accepts both plain Base64URL and Qt-compressed data, with or
// without a vpn:// prefix. Bare Base64 may also be a list of profile links.
fn decode_amnezia_data(encoded: &str, vpn_link: bool) -> Result<(String, bool), &'static str> {
    use flate2::{Decompress, FlushDecompress, Status};

    if encoded.len() > MAX_IMPORT {
        return Err("import_too_large");
    }
    let bytes = if vpn_link {
        let engine = if encoded.ends_with('=') {
            general_purpose::URL_SAFE
        } else {
            general_purpose::URL_SAFE_NO_PAD
        };
        engine.decode(encoded).map_err(|_| "invalid_profile_link")?
    } else {
        decode64_bytes(encoded)?
    };

    // Every in-bounds Qt length starts with zero. Premium substitutes the
    // marker 0x000000ff for that length. Only allow a mismatch for a key,
    // never for an importable device file.
    let mut length_mismatch = false;
    let bytes = if bytes.first() == Some(&0) {
        let (header, compressed) = bytes.split_at_checked(4).ok_or("invalid_profile_link")?;
        let size = u32::from_be_bytes(header.try_into().unwrap()) as usize;
        if size == 0 || size > MAX_IMPORT {
            return Err("invalid_profile_link");
        }
        let limit = if size == 0xff { MAX_IMPORT } else { size };
        let mut output = Vec::with_capacity(limit + 1);
        let mut decoder = Decompress::new(true);
        let status = decoder
            .decompress_vec(compressed, &mut output, FlushDecompress::Finish)
            .map_err(|_| "invalid_profile_link")?;
        if status != Status::StreamEnd
            || decoder.total_in() != compressed.len() as u64
            || output.len() > limit
            || (size != 0xff && output.len() != size)
        {
            return Err("invalid_profile_link");
        }
        length_mismatch = output.len() != size;
        output
    } else {
        bytes
    };
    let text = String::from_utf8(bytes).map_err(|_| {
        if vpn_link {
            "invalid_profile_link"
        } else {
            "invalid_base64"
        }
    })?;
    Ok((text, length_mismatch))
}

fn decode_profile_data(encoded: &str, vpn_link: bool) -> Result<String, &'static str> {
    let (text, length_mismatch) = decode_amnezia_data(encoded, vpn_link)?;
    let payload = trim_import(&text);
    if payload.starts_with('{')
        && serde_json::from_str::<Value>(payload).is_ok_and(|v| amnezia_subscription(&v))
    {
        return Err("amnezia_subscription_key");
    }
    if length_mismatch {
        return Err("invalid_profile_link");
    }
    Ok(text)
}

fn decoded(value: &str) -> String {
    percent_encoding::percent_decode_str(value)
        .decode_utf8_lossy()
        .into_owned()
}

pub(crate) fn fresh(
    protocol: &str,
    engine: Engine,
    server: String,
    port: u16,
    name: String,
    original: &str,
    config: Value,
) -> Profile {
    Profile {
        editor: None,
        id: Uuid::new_v4().to_string(),
        name: if name.trim().is_empty() {
            format!("{}: {}", protocol.to_uppercase(), server)
        } else {
            name
        },
        protocol: protocol.into(),
        engine,
        server,
        port,
        group: "Личные".into(),
        source: None,
        original: original.into(),
        config,
        warnings: vec![],
    }
}

pub fn import(text: &str) -> Result<Vec<Profile>, &'static str> {
    if text.len() > MAX_IMPORT {
        return Err("import_too_large");
    }
    let text = trim_import(text);
    if text.is_empty() {
        return Err("empty_import");
    }
    if let Some(encoded) = text
        .strip_prefix("sbp-profile://")
        .filter(|_| !text.contains(['\n', '\r']))
    {
        let decoded = decode64(encoded)?;
        return import(&decoded);
    }
    if is_wireguard(text) {
        return Ok(vec![import_wireguard(text)?]);
    }
    if text.starts_with(['{', '[']) {
        let v: Value = serde_json::from_str(text).map_err(|_| "invalid_json")?;
        if amnezia_subscription(&v) {
            return Err("amnezia_subscription_key");
        }
        if v.is_array()
            || v.get("proxies").is_some()
            || v["outbounds"]
                .as_array()
                .is_some_and(|a| a.iter().any(|o| o.get("type").is_some()))
            || v.get("endpoints").is_some()
        {
            return crate::formats::import_value(v);
        }
        return import_json(text);
    }
    if text.lines().any(|s| s.trim_start().starts_with("proxies:")) {
        let v: Value = serde_yaml_ng::from_str(text).map_err(|_| "invalid_clash_config")?;
        return crate::formats::import_value(v);
    }
    let decoded_text;
    let source = if !text.contains("://") {
        decoded_text = decode_profile_data(text, false)?;
        let payload = trim_import(&decoded_text);
        if is_wireguard(payload) {
            return Ok(vec![import_wireguard(payload)?]);
        }
        payload
    } else {
        text
    };
    let mut profiles = Vec::new();
    for line in source
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.starts_with('#'))
    {
        if profiles.len() >= 4096 {
            return Err("too_many_profiles");
        }
        if line.starts_with("sbp-profile://") {
            profiles.extend(import(line)?);
        } else {
            profiles.push(import_link(line)?);
        }
        if profiles.len() > 4096 {
            return Err("too_many_profiles");
        }
    }
    if profiles.is_empty() {
        return Err("empty_import");
    }
    Ok(profiles)
}

pub fn import_link(input: &str) -> Result<Profile, &'static str> {
    if input
        .get(..6)
        .is_some_and(|s| s.eq_ignore_ascii_case("vpn://"))
    {
        let decoded = decode_profile_data(&input[6..], true)?;
        let ini = trim_import(&decoded);
        if !is_wireguard(ini) {
            return Err("invalid_profile_link");
        }
        return import_wireguard(ini);
    }
    if input.starts_with("vmess://") {
        return import_vmess(input);
    }
    if input.starts_with("ss://") {
        return import_shadowsocks(input);
    }
    let url = Url::parse(input).map_err(|_| "invalid_profile_link")?;
    let query: BTreeMap<String, String> = url.query_pairs().into_owned().collect();
    let get = |key: &str| query.get(key).map(String::as_str).unwrap_or("");
    if matches!(url.scheme(), "wss" | "ws" | "file" | "javascript") {
        return Err("unsupported_protocol");
    }
    if url.scheme() == "sbp-bypass" {
        return import_bypass(&url, input);
    }
    let server = url
        .host_str()
        .filter(|v| !v.is_empty())
        .ok_or("missing_server")?
        .to_owned();
    let port = url
        .port_or_known_default()
        .or_else(|| match url.scheme() {
            "vless" | "trojan" | "hysteria2" | "hy2" | "tuic" | "anytls" | "naive+https" => {
                Some(443)
            }
            "socks" | "socks5" => Some(1080),
            _ => None,
        })
        .filter(|p| *p > 0)
        .ok_or("invalid_port")?;
    let user = decoded(url.username());
    let password = url.password().map(decoded).unwrap_or_default();
    let name = decoded(url.fragment().unwrap_or(""));
    let (protocol, engine, config) = match url.scheme() {
        "vless" => {
            if user.is_empty() || user.len() > 256 {
                return Err("missing_identity");
            }
            let mut identity = json!({"id":user,"encryption":if get("encryption").is_empty(){"none"}else{get("encryption")}});
            if !get("flow").is_empty() {
                identity["flow"] = json!(get("flow"));
            }
            (
                "vless",
                Engine::Xray,
                json!({"protocol":"vless","settings":{"vnext":[{"address":server,"port":port,"users":[identity]}]},"streamSettings":xray_stream(&query)?}),
            )
        }
        "trojan" => {
            if user.is_empty() {
                return Err("missing_identity");
            }
            let mut q = query.clone();
            q.entry("security".into()).or_insert("tls".into());
            (
                "trojan",
                Engine::Xray,
                json!({"protocol":"trojan","settings":{"servers":[{"address":server,"port":port,"password":user}]},"streamSettings":xray_stream(&q)?}),
            )
        }
        "socks" | "socks5" | "http" | "https" => {
            let socks = url.scheme().starts_with("socks");
            let mut endpoint = json!({"address":server,"port":port});
            if !user.is_empty() {
                endpoint["users"] = json!([{"user":user,"pass":password}]);
            }
            let mut outbound =
                json!({"protocol":if socks{"socks"}else{"http"},"settings":{"servers":[endpoint]}});
            if url.scheme() == "https" {
                outbound["streamSettings"] =
                    json!({"security":"tls","tlsSettings":{"serverName":server}});
            }
            (if socks { "socks" } else { "http" }, Engine::Xray, outbound)
        }
        "hysteria2" | "hy2" => {
            let mut out = json!({"type":"hysteria2","server":server,"server_port":port,"password":if password.is_empty(){user.clone()}else{format!("{user}:{password}")},"tls":singbox_tls(&query,&server)});
            if !get("obfs").is_empty() {
                out["obfs"] = json!({"type":get("obfs"),"password":get("obfs-password")});
            }
            ("hysteria2", Engine::SingBox, out)
        }
        "tuic" => {
            Uuid::parse_str(&user).map_err(|_| "invalid_uuid")?;
            let mut out = json!({"type":"tuic","server":server,"server_port":port,"uuid":user,"password":password,"tls":singbox_tls(&query,&server)});
            for key in ["congestion_control", "udp_relay_mode"] {
                if !get(key).is_empty() {
                    out[key] = json!(get(key));
                }
            }
            ("tuic", Engine::SingBox, out)
        }
        "anytls" => (
            "anytls",
            Engine::SingBox,
            json!({"type":"anytls","server":server,"server_port":port,"password":user,"tls":singbox_tls(&query,&server)}),
        ),
        "naive+https" => (
            "naive",
            Engine::SingBox,
            json!({"type":"naive","server":server,"server_port":port,"username":user,"password":password,"tls":singbox_tls(&query,&server)}),
        ),
        "wireguard" => {
            if user.is_empty() || get("publickey").is_empty() {
                return Err("missing_wireguard_key");
            }
            let addresses: Vec<_> = get("address")
                .split(',')
                .filter(|s| !s.is_empty())
                .collect();
            if addresses.is_empty() {
                return Err("missing_wireguard_address");
            }
            let out = json!({"type":"wireguard","address":addresses,"private_key":user,"peers":[{"address":server,"port":port,"public_key":get("publickey"),"pre_shared_key":get("presharedkey"),"allowed_ips":["0.0.0.0/0","::/0"]}]});
            ("wireguard", Engine::SingBox, out)
        }
        _ => return Err("unsupported_protocol"),
    };
    Ok(fresh(protocol, engine, server, port, name, input, config))
}

pub(crate) fn xray_stream(q: &BTreeMap<String, String>) -> Result<Value, &'static str> {
    let get = |key: &str| q.get(key).map(String::as_str).unwrap_or("");
    let network = match get("type") {
        "" | "tcp" => "raw",
        v => v,
    };
    let security = match get("security") {
        "" => "none",
        v => v,
    };
    if !matches!(security, "none" | "tls" | "reality") {
        return Err("unsupported_tls_mode");
    }
    let mut out = json!({"network":network,"security":security});
    if security != "none" {
        let mut tls = json!({"serverName":get("sni")});
        if !get("fp").is_empty() {
            tls["fingerprint"] = json!(get("fp"));
        }
        if !get("alpn").is_empty() {
            tls["alpn"] = json!(get("alpn").split(',').collect::<Vec<_>>());
        }
        if !get("pcs").is_empty() {
            tls["pinnedPeerCertSha256"] = json!(get("pcs").split(',').collect::<Vec<_>>());
        }
        if security == "reality" {
            if get("pbk").is_empty() {
                return Err("missing_reality_public_key");
            }
            tls["publicKey"] = json!(get("pbk"));
            tls["shortId"] = json!(get("sid"));
            tls["spiderX"] = json!(get("spx"));
        }
        if get("allowInsecure") == "1" || get("insecure") == "1" {
            return Err("use_certificate_pin_instead_of_insecure_tls");
        }
        out[if security == "reality" {
            "realitySettings"
        } else {
            "tlsSettings"
        }] = tls;
    }
    let path = if get("path").is_empty() {
        "/"
    } else {
        get("path")
    };
    match network {
        "raw" => {
            if get("headerType") == "http" {
                out["rawSettings"] = json!({"header":{"type":"http","request":{"path":[path],"headers":{"Host":[get("host")]}}}});
            }
        }
        "ws" => {
            out["wsSettings"] = json!({"path":path,"headers":{"Host":get("host")}});
        }
        "grpc" => {
            out["grpcSettings"] = json!({"serviceName":get("serviceName"),"authority":get("authority"),"multiMode":get("mode")=="multi"});
        }
        "httpupgrade" => {
            out["httpupgradeSettings"] = json!({"path":path,"host":get("host")});
        }
        "xhttp" | "splithttp" => {
            out["network"] = json!("xhttp");
            let mut settings = json!({"path":path,"host":get("host"),"mode":if get("mode").is_empty(){"auto"}else{get("mode")}});
            if !get("extra").is_empty() {
                settings["extra"] =
                    serde_json::from_str(get("extra")).map_err(|_| "invalid_xhttp_extra")?;
            }
            out["xhttpSettings"] = settings;
        }
        "kcp" => {
            out["kcpSettings"] = json!({"seed":get("seed"),"header":{"type":if get("headerType").is_empty(){"none"}else{get("headerType")}}});
        }
        _ => return Err("unsupported_xray_transport"),
    }
    Ok(out)
}

fn singbox_tls(q: &BTreeMap<String, String>, server: &str) -> Value {
    let mut out = json!({"enabled":true,"server_name":q.get("sni").map(String::as_str).filter(|v|!v.is_empty()).unwrap_or(server)});
    if let Some(alpn) = q.get("alpn") {
        out["alpn"] = json!(alpn.split(',').collect::<Vec<_>>());
    }
    if let Some(pin) = q.get("pinSHA256") {
        out["certificate_public_key_sha256"] = json!(pin.split(',').collect::<Vec<_>>());
    }
    out
}

fn import_vmess(input: &str) -> Result<Profile, &'static str> {
    let payload = decode64(input.strip_prefix("vmess://").ok_or("invalid_vmess")?)?;
    let v: Value = serde_json::from_str(&payload).map_err(|_| "invalid_vmess_json")?;
    let get = |key: &str| {
        v[key].as_str().map(str::to_owned).unwrap_or_else(|| {
            if v[key].is_number() {
                v[key].to_string()
            } else {
                String::new()
            }
        })
    };
    let server = get("add");
    let port = get("port")
        .parse::<u16>()
        .ok()
        .filter(|p| *p > 0)
        .ok_or("invalid_port")?;
    Uuid::parse_str(&get("id")).map_err(|_| "invalid_uuid")?;
    if server.is_empty() {
        return Err("missing_server");
    }
    let mut q = BTreeMap::new();
    for (key, source) in [
        ("type", "net"),
        ("security", "tls"),
        ("sni", "sni"),
        ("host", "host"),
        ("path", "path"),
        ("headerType", "type"),
        ("alpn", "alpn"),
        ("fp", "fp"),
    ] {
        q.insert(key.into(), get(source));
    }
    if q.get("type").is_some_and(|v| v == "grpc") {
        q.insert("serviceName".into(), get("path"));
    }
    let config = json!({"protocol":"vmess","settings":{"vnext":[{"address":server,"port":port,"users":[{"id":get("id"),"alterId":get("aid").parse::<u32>().unwrap_or(0),"security":if get("scy").is_empty(){"auto".into()}else{get("scy")}}]}]},"streamSettings":xray_stream(&q)?});
    Ok(fresh(
        "vmess",
        Engine::Xray,
        server,
        port,
        get("ps"),
        input,
        config,
    ))
}

fn import_shadowsocks(input: &str) -> Result<Profile, &'static str> {
    let tail = input.strip_prefix("ss://").ok_or("invalid_shadowsocks")?;
    let reconstructed;
    let source = if !tail.split('#').next().unwrap_or("").contains('@') {
        let (encoded, fragment) = tail.split_once('#').unwrap_or((tail, ""));
        reconstructed = format!("ss://{}#{}", decode64(encoded)?, fragment);
        reconstructed.as_str()
    } else {
        input
    };
    let url = Url::parse(source).map_err(|_| "invalid_shadowsocks")?;
    let server = url.host_str().ok_or("missing_server")?.to_owned();
    let port = url.port().filter(|p| *p > 0).ok_or("invalid_port")?;
    let auth = if let Some(pass) = url.password() {
        format!("{}:{}", decoded(url.username()), decoded(pass))
    } else {
        decode64(&decoded(url.username()))?
    };
    let (method, password) = auth.split_once(':').ok_or("invalid_shadowsocks_auth")?;
    if method.is_empty() || password.is_empty() {
        return Err("invalid_shadowsocks_auth");
    }
    if url.query_pairs().any(|(k, _)| k == "plugin") {
        return Err("shadowsocks_plugin_requires_explicit_configuration");
    }
    Ok(fresh(
        "shadowsocks",
        Engine::Xray,
        server.clone(),
        port,
        decoded(url.fragment().unwrap_or("")),
        input,
        json!({"protocol":"shadowsocks","settings":{"servers":[{"address":server,"port":port,"method":method,"password":password}]}}),
    ))
}

fn is_wireguard(text: &str) -> bool {
    text.split(['\r', '\n'])
        .map(|line| line.split('#').next().unwrap_or_default().trim())
        .find(|line| !line.is_empty() && !line.starts_with(';'))
        == Some("[Interface]")
}

fn contains_vpn_link(text: &str) -> bool {
    text.as_bytes()
        .windows(6)
        .any(|w| w.eq_ignore_ascii_case(b"vpn://"))
}

fn clean_wireguard(text: &str) -> std::borrow::Cow<'_, str> {
    // Signed SBP bundles compare the original text byte for byte, including
    // CRLF. Keep ordinary profiles and comments intact.
    if !contains_vpn_link(text)
        && !text
            .lines()
            .any(|l| l.trim_start().starts_with(';') || l.contains('\r'))
    {
        return text.into();
    }
    let mut clean = String::with_capacity(text.len());
    for line in text.split(['\r', '\n']) {
        if line.trim_start().starts_with(';') {
            continue;
        }
        let line = match line.split_once('#') {
            Some((setting, comment)) if contains_vpn_link(comment) => setting.trim_end(),
            _ => line,
        };
        if !line.trim().is_empty() {
            if !clean.is_empty() {
                clean.push('\n');
            }
            clean.push_str(line);
        }
    }
    clean.into()
}

pub(crate) fn import_wireguard(text: &str) -> Result<Profile, &'static str> {
    if !is_wireguard(text) {
        return Err("invalid_wireguard_config");
    }
    let ini = clean_wireguard(text);
    let text = ini.as_ref();
    if contains_vpn_link(text) {
        return Err("amnezia_subscription_key");
    }
    let mut section = "";
    let mut awg = false;
    let mut endpoint = String::new();
    let mut private = false;
    let mut public = false;
    for line in text
        .lines()
        .map(|line| line.split('#').next().unwrap_or_default().trim())
        .filter(|l| !l.is_empty())
    {
        if line.starts_with('[') {
            section = line;
            continue;
        }
        let (key, value) = line.split_once('=').ok_or("invalid_wireguard_config")?;
        let key = key.trim().to_ascii_lowercase();
        let value = value.trim();
        if ["preup", "postup", "predown", "postdown"].contains(&key.as_str()) {
            return Err("wireguard_hooks_not_allowed");
        }
        if section == "[Interface]" && key == "privatekey" {
            private = general_purpose::STANDARD
                .decode(value)
                .is_ok_and(|b| b.len() == 32);
        }
        if section == "[Peer]" && key == "publickey" {
            public = general_purpose::STANDARD
                .decode(value)
                .is_ok_and(|b| b.len() == 32);
        }
        if section == "[Peer]" && key == "endpoint" {
            endpoint = value.into();
        }
        if ["jc", "h1", "s1", "headerprotectionkey"].contains(&key.as_str()) {
            awg = true;
        }
    }
    if !private || !public {
        return Err("invalid_wireguard_key");
    }
    let url = Url::parse(&format!("udp://{endpoint}")).map_err(|_| "invalid_wireguard_endpoint")?;
    let server = url.host_str().ok_or("missing_server")?.to_owned();
    let port = url.port().filter(|p| *p > 0).ok_or("invalid_port")?;
    Ok(fresh(
        if awg { "amneziawg" } else { "wireguard" },
        Engine::AmneziaWg,
        server,
        port,
        String::new(),
        text,
        json!({"config":text}),
    ))
}

pub(crate) fn import_json(text: &str) -> Result<Vec<Profile>, &'static str> {
    let config: Value = serde_json::from_str(text).map_err(|_| "invalid_json")?;
    if amnezia_subscription(&config) {
        return Err("amnezia_subscription_key");
    }
    if config["schema"] == "sbp.profiles.v1" {
        return crate::profile_actions::import_archive(&config);
    }
    let first = config["outbounds"]
        .as_array()
        .and_then(|a| a.first())
        .or_else(|| config["endpoints"].as_array().and_then(|a| a.first()))
        .ok_or("missing_outbounds")?;
    let engine = if first.get("protocol").is_some() {
        Engine::Xray
    } else if first.get("type").is_some() {
        Engine::SingBox
    } else {
        return Err("unknown_config_engine");
    };
    let mut profile = fresh(
        "custom",
        engine,
        String::new(),
        0,
        "Пользовательская конфигурация".into(),
        text,
        config,
    );
    profile
        .warnings
        .push("custom_configuration_requires_validation".into());
    Ok(vec![profile])
}

fn import_bypass(url: &Url, original: &str) -> Result<Profile, &'static str> {
    let provider = url.host_str().ok_or("missing_bypass_provider")?;
    if !supports_provider(provider) {
        return Err("unsupported_bypass_provider");
    }
    let q: BTreeMap<_, _> = url.query_pairs().into_owned().collect();
    let link = q
        .get("url")
        .filter(|s| !s.is_empty())
        .ok_or("missing_bypass_link")?;
    let parsed = Url::parse(link).map_err(|_| "invalid_bypass_link")?;
    if parsed.scheme() != "https" || !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("invalid_bypass_link");
    }
    let config = json!({"provider":provider,"params":{"joinLink":link,"tunnelMode":q.get("mode").map(String::as_str).unwrap_or("video"),"reliable":q.get("reliable").is_none_or(|v|v!="0")}});
    Ok(fresh(
        &format!("bypass-{provider}"),
        Engine::Bypass,
        parsed.host_str().unwrap_or("").into(),
        443,
        decoded(url.fragment().unwrap_or("")),
        original,
        config,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn awg_device() -> String {
        let key = general_purpose::STANDARD.encode([1u8; 32]);
        format!(
            "[Interface]\r\n# Device\r\nPrivateKey = {key}\r\nAddress = 10.1.0.2/32\r\nJc = 3\r\n\r\n[Peer]\r\nPublicKey = {key}\r\nEndpoint = example.org:443\r\nAllowedIPs = 0.0.0.0/0"
        )
    }

    fn packed_bytes(text: &str, header: u32) -> Vec<u8> {
        use std::io::Write;
        let mut bytes = header.to_be_bytes().to_vec();
        let mut writer = flate2::write::ZlibEncoder::new(&mut bytes, Default::default());
        writer.write_all(text.as_bytes()).unwrap();
        writer.finish().unwrap();
        bytes
    }

    fn packed_link(text: &str) -> String {
        let bytes = packed_bytes(text, text.len() as u32);
        format!("vpn://{}", general_purpose::URL_SAFE_NO_PAD.encode(bytes))
    }

    fn premium_account() -> Value {
        json!({
            "config_version": 2,
            "api_endpoint": "https://ignored.example",
            "api_config": {
                "service_type": "amnezia-premium",
                "service_protocol": "awg",
                "user_country_code": "ru",
                "server_country_code": "NL-2",
                "available_countries": [
                    {"server_country_code":"NL-2","server_country_name":"Нидерланды","available_protocols":["awg","vless"]},
                    {"server_country_code":"de"}
                ]
            },
            "auth_data": {"api_key":"synthetic-owner-key"}
        })
    }

    #[test]
    fn premium_inspection_is_explicit_and_handles_gateway_encodings() {
        let account = premium_account().to_string();
        for bytes in [
            account.as_bytes().to_vec(),
            packed_bytes(&account, account.len() as u32),
            packed_bytes(&account, 0xff),
        ] {
            for input in [
                general_purpose::STANDARD.encode(&bytes),
                general_purpose::URL_SAFE_NO_PAD.encode(&bytes),
                format!("vpn://{}", general_purpose::URL_SAFE.encode(&bytes)),
                format!(
                    "\u{feff} VPN://{}\n",
                    general_purpose::URL_SAFE_NO_PAD.encode(&bytes)
                ),
            ] {
                let key = premium_key(&input).unwrap();
                assert_eq!(key.api_key, "synthetic-owner-key");
                assert_eq!(key.user_country_code, "ru");
                assert_eq!(key.server_country_code, "NL-2");
                assert_eq!(key.countries.len(), 2);
                assert_eq!(key.countries[0].name, "Нидерланды");
                assert_eq!(key.countries[0].code, "NL-2");
                assert_eq!(key.countries[0].protocols, ["awg", "vless"]);
                assert!(key.countries[1].protocols.is_empty());
                assert_eq!(import(&input).err(), Some("amnezia_subscription_key"));
            }
        }
        let mut short = premium_account();
        short["api_config"] = json!({"service_type":"amnezia-premium"});
        let key = premium_key(&packed_link(&short.to_string())).unwrap();
        assert!(key.countries.is_empty());
        assert!(key.user_country_code.is_empty());
        assert!(key.server_country_code.is_empty());
    }

    #[test]
    fn premium_inspection_rejects_other_accounts_and_bad_envelopes() {
        for (path, value) in [
            ("/config_version", json!(1)),
            ("/api_config/service_type", json!("amnezia-free")),
            ("/api_config/service_type", json!("external-premium")),
            (
                "/api_config/server_country_code",
                json!("https://example.test"),
            ),
            (
                "/api_config/available_countries/0/server_country_name",
                json!("vpn://owner"),
            ),
            (
                "/api_config/available_countries/0/server_country_name",
                json!("synthetic-owner-key"),
            ),
            ("/auth_data/api_key", json!("")),
            ("/auth_data/api_key", json!("synthetic\nowner")),
            ("/auth_data/api_key", json!(42)),
            ("/auth_data", json!({})),
        ] {
            let mut account = premium_account();
            *account.pointer_mut(path).unwrap() = value;
            let input = packed_link(&account.to_string());
            assert_eq!(premium_key(&input).err(), Some("invalid_premium_key"));
        }
        let account = premium_account().to_string();
        let mut corrupt = packed_bytes(&account, 0xff);
        corrupt.push(1);
        for input in [
            general_purpose::URL_SAFE.encode(corrupt),
            general_purpose::URL_SAFE.encode(packed_bytes(&account, 3)),
            packed_link(&awg_device()),
            format!("{}\n{}", packed_link(&account), packed_link(&account)),
            "vpn://broken!".into(),
        ] {
            assert_eq!(premium_key(&input).err(), Some("invalid_premium_key"));
        }
    }

    fn premium_template() -> String {
        awg_device()
            .replace("# Device", "; vpn://owner\n# synthetic-owner-key")
            .replace(
                &format!(
                    "PrivateKey = {}",
                    general_purpose::STANDARD.encode([1u8; 32])
                ),
                "PrivateKey = $WIREGUARD_CLIENT_PRIVATE_KEY # api_key = synthetic-owner-key",
            )
            .replace(
                "Jc = 3",
                "DNS = $PRIMARY_DNS, $SECONDARY_DNS\nJc = 3 ; owner",
            )
    }

    fn premium_reply(template: &str) -> Value {
        let mut reply = premium_account();
        reply["dns1"] = json!("10.1.0.1");
        let client = json!({
            "client_priv_key":"$WIREGUARD_CLIENT_PRIVATE_KEY",
            "config": template,
            "api_key": "synthetic-owner-key"
        });
        reply["containers"] = json!([
            {"container":"amnezia-xray","xray":{}},
            {"container":"amnezia-awg2","awg":{"last_config":client.to_string()}}
        ]);
        reply
    }

    #[test]
    fn premium_template_keeps_only_the_device_ini() {
        let mut reply = premium_reply(&premium_template());
        let private = general_purpose::STANDARD.encode([255u8; 32]);
        let expected = format!(
            "[Interface]\nPrivateKey = {private}\nAddress = 10.1.0.2/32\nDNS = 10.1.0.1, 1.0.0.1\nJc = 3\n[Peer]\nPublicKey = {}\nEndpoint = example.org:443\nAllowedIPs = 0.0.0.0/0",
            general_purpose::STANDARD.encode([1u8; 32])
        );
        let encoded =
            general_purpose::URL_SAFE_NO_PAD.encode(packed_bytes(&reply.to_string(), 0xff));
        assert_eq!(premium_awg_config(&encoded, &private).unwrap(), expected);
        assert_eq!(import(&encoded).err(), Some("amnezia_subscription_key"));
        assert_eq!(import(&expected).unwrap()[0].protocol, "amneziawg");

        reply.as_object_mut().unwrap().remove("auth_data");
        reply.as_object_mut().unwrap().remove("api_config");
        reply["containers"][1] = json!({
            "container":"amnezia-awg","awg":{"last_config":{"config":premium_template()}}
        });
        assert_eq!(
            premium_awg_config(&packed_link(&reply.to_string()), &private).unwrap(),
            expected
        );
    }

    #[test]
    fn premium_template_rejects_key_substitution_and_metadata_outside_comments() {
        let template = premium_template();
        let private = general_purpose::STANDARD.encode([2u8; 32]);
        let field = "$WIREGUARD_CLIENT_PRIVATE_KEY";
        for invalid in [
            template.replace(field, &private),
            template.replace(field, &format!("{field}suffix")),
            template.replace("Jc = 3", &format!("PrivateKey = {field}")),
            template.replace("Jc = 3", "PostUp = run"),
            template.replace("Jc = 3", "api_key = hidden"),
            template.replace("Jc = 3", "I1 = <synthetic-owner-key>"),
            template.replace("example.org", "vpn://owner"),
            template.replace("example.org", field),
            template.replace("$PRIMARY_DNS", "$OTHER"),
            template.replace("$PRIMARY_DNS", "$PRIMARY_DNS2"),
            template.replace("[Peer]", "[Peer]\n[Peer]"),
        ] {
            let input = packed_link(&premium_reply(&invalid).to_string());
            assert_eq!(
                premium_awg_config(&input, &private).err(),
                Some("invalid_premium_profile")
            );
        }
        let mut reply = premium_reply(&template);
        let input = packed_link(&reply.to_string());
        for invalid in [
            "x".into(),
            format!("{private}\nPostUp = command"),
            general_purpose::STANDARD.encode([2; 31]),
        ] {
            assert!(premium_awg_config(&input, &invalid).is_err());
        }
        reply["dns1"] = json!("1.1.1.1\nPostUp = command");
        assert!(premium_awg_config(&packed_link(&reply.to_string()), &private).is_err());
        reply["dns1"] = json!("1.1.1.1");
        reply["containers"][0] = reply["containers"][1].clone();
        assert!(premium_awg_config(&packed_link(&reply.to_string()), &private).is_err());
    }

    #[test]
    fn device_import_keeps_clean_bundles_and_discards_account_comments() {
        let plain = awg_device();
        let clean = import(&plain).unwrap().remove(0);
        assert_eq!(clean.original, plain);
        assert_eq!(clean.config["config"], plain);
        let dirty = format!("\u{feff} # VPN://owner\r\n; header\r\n{plain}\r\n# vpn://owner")
            .replace("Jc = 3", "; key VpN://owner\r\nJc = 3")
            .replace(":443", ":443 # vpn://owner");
        let raw = general_purpose::URL_SAFE.encode(&dirty);
        let packed = packed_link(&dirty);
        for text in [
            dirty.clone(),
            format!("vpn://{raw}"),
            raw,
            packed[6..].to_string(),
            packed,
        ] {
            let p = import(&text).unwrap().remove(0);
            assert_eq!(p.protocol, "amneziawg");
            assert_eq!(p.server, "example.org");
            assert!(p.original.contains("# Device"));
            assert_eq!(p.original, p.config["config"]);
            assert!(!serde_json::to_string(&p).unwrap().contains("owner"));
            let draft = crate::editor::Draft {
                protocol: p.protocol,
                name: "Device".into(),
                group: "Personal".into(),
                configuration: text,
                ..Default::default()
            };
            let saved = draft.build().unwrap();
            assert_eq!(crate::editor::draft(&saved).configuration, p.original);
            assert!(!contains_vpn_link(&serde_json::to_string(&saved).unwrap()));
        }
        let unsafe_file = format!("{dirty}\nPostUp = command # vpn://owner");
        assert_eq!(
            import(&unsafe_file).err(),
            Some("wireguard_hooks_not_allowed")
        );
        assert_eq!(
            import(&format!("other\n{plain}")).err(),
            Some("invalid_base64")
        );
    }

    #[test]
    fn valid_non_ini_key_is_distinct_from_a_broken_link() {
        assert_eq!(
            import(&packed_link(r#"{"type":"subscription"}"#)).err(),
            Some("amnezia_subscription_key")
        );
        assert_eq!(import("vpn://invalid!").err(), Some("invalid_profile_link"));
    }

    #[test]
    fn amnezia_account_data_is_never_imported_as_a_profile() {
        let key = json!({
            "config_version": 2,
            "api_config": {"service_type":"amnezia-premium"},
            "auth_data": {"api_key":"synthetic"}
        })
        .to_string();
        assert_ne!(key.len(), 0xff);
        for bytes in [
            key.as_bytes().to_vec(),
            packed_bytes(&key, key.len() as u32),
            packed_bytes(&key, 0xff),
        ] {
            for b64 in [general_purpose::URL_SAFE, general_purpose::URL_SAFE_NO_PAD] {
                let raw = b64.encode(&bytes);
                let link = format!("vpn://{raw}");
                let mixed = format!("trojan://test@example.org:443\n{link}");
                for input in [&raw, &link, &mixed] {
                    assert_eq!(import(input).err(), Some("amnezia_subscription_key"));
                }
                assert_eq!(import_link(&link).err(), Some("amnezia_subscription_key"));
            }
        }
        let mut custom: Value = serde_json::from_str(&key).unwrap();
        custom["outbounds"] = json!([{"type":"direct"}]);
        let custom = custom.to_string();
        assert_eq!(import(&custom).err(), Some("amnezia_subscription_key"));
        assert_eq!(import_json(&custom).err(), Some("amnezia_subscription_key"));
    }

    #[test]
    fn amnezia_rejects_bad_lengths_and_damaged_compression() {
        let ini = awg_device();
        let size = ini.len() as u32;
        assert_ne!(size, 0xff);
        let mut truncated = packed_bytes(&ini, size);
        truncated.pop();
        let mut trailing = packed_bytes(&ini, size);
        trailing.push(1);
        for bad in [
            packed_bytes(&ini, size - 1),
            packed_bytes(&ini, size + 1),
            packed_bytes(&ini, 0xff),
            packed_bytes(&ini, MAX_IMPORT as u32 + 1),
            truncated,
            trailing,
            b"not a configuration".to_vec(),
        ] {
            let link = format!("vpn://{}", general_purpose::URL_SAFE_NO_PAD.encode(bad));
            assert_eq!(import(&link).err(), Some("invalid_profile_link"));
        }
        let oversized = format!("vpn://{}", "A".repeat(MAX_IMPORT + 1));
        assert_eq!(import_link(&oversized).err(), Some("import_too_large"));
    }

    #[test]
    fn legacy_awg_comments_never_leave_the_archive_or_share_path() {
        use crate::{profile_actions, storage::Library};
        let mut lib = Library::default();
        let mut p = import(&awg_device()).unwrap().remove(0);
        p.original.push_str("\n# vpn://owner");
        p.config["config"] = json!(p.original);
        let id = p.id.clone();
        lib.profiles.push(p);
        let old_archive = json!({"schema":"sbp.profiles.v1", "profiles":lib.profiles});
        let restored = import(&old_archive.to_string()).unwrap();
        assert!(!serde_json::to_string(&restored).unwrap().contains("owner"));
        let export = profile_actions::export(&lib, std::slice::from_ref(&id)).unwrap();
        assert!(!export.contains("owner"));
        let link = profile_actions::share(&lib, &id).unwrap();
        let decoded = decode64(link.strip_prefix("sbp-profile://").unwrap()).unwrap();
        assert!(!decoded.contains("owner"));
        assert_eq!(import(&link).unwrap()[0].server, "example.org");
        assert!(lib.profiles[0].original.contains("owner"));
    }

    #[test]
    fn preserves_reality_xhttp_parameters() {
        let p=import_link("vless://abc@example.com:443?security=reality&pbk=public-test-key&sni=example.net&type=xhttp&path=%2Fstream&mode=packet-up&extra=%7B%22noSSEHeader%22%3Atrue%7D#Office").unwrap();
        assert_eq!(
            p.config["streamSettings"]["xhttpSettings"]["extra"]["noSSEHeader"],
            true
        );
        assert_eq!(
            p.config["streamSettings"]["realitySettings"]["serverName"],
            "example.net"
        );
        assert_eq!(p.name, "Office");
    }
    #[test]
    fn subscription_import_is_atomic() {
        assert!(import("vless://abc@example.com:443\nnot-a-profile").is_err());
    }
    #[test]
    fn decodes_subscription_and_ipv6() {
        let encoded = general_purpose::STANDARD.encode("trojan://secret@[2001:db8::1]:443#Node");
        let profiles = import(&encoded).unwrap();
        assert_eq!(profiles[0].port, 443);
        assert_eq!(profiles[0].name, "Node");
    }
    #[test]
    fn summary_exposes_connection_metadata_without_arbitrary_config_text() {
        let mut p=import_link("vless://00000000-0000-4000-8000-000000000001@example.com:28443?type=xhttp&security=reality&pbk=test-public-key&sni=example.net").unwrap();
        let summary = p.summary();
        assert_eq!(summary.port, 28443);
        assert_eq!(summary.transport, "xhttp");
        assert_eq!(summary.tls, "reality");
        p.config["streamSettings"]["network"] = json!("private-config-value");
        p.config["streamSettings"]["security"] = json!("private-config-value");
        assert!(
            !serde_json::to_string(&p.summary())
                .unwrap()
                .contains("private-config-value")
        );
    }
    #[test]
    fn summaries_never_contain_credentials() {
        let p = import_link("trojan://do-not-display@example.com:443").unwrap();
        assert!(
            !serde_json::to_string(&p.summary())
                .unwrap()
                .contains("do-not-display")
        );
    }
    #[test]
    fn shadowsocks_sip002_preserves_password_colons() {
        let auth = general_purpose::URL_SAFE_NO_PAD.encode("aes-128-gcm:part:two");
        let p = import_link(&format!("ss://{auth}@example.com:8388#SS")).unwrap();
        assert_eq!(p.config["settings"]["servers"][0]["password"], "part:two");
    }
    #[test]
    fn imports_extended_protocols() {
        for link in [
            "hy2://secret@example.com:443?sni=example.net&obfs=salamander&obfs-password=test",
            "tuic://00000000-0000-4000-8000-000000000001:pass@example.com:443",
            "anytls://secret@example.com:443",
            "naive+https://user:pass@example.com:443",
        ] {
            assert_eq!(import_link(link).unwrap().engine, Engine::SingBox);
        }
    }
    #[test]
    fn rejects_wireguard_hooks() {
        assert!(import("[Interface]\nPostUp = arbitrary-command").is_err());
    }
    #[test]
    fn bypass_cannot_reference_local_files() {
        assert!(import_link("sbp-bypass://blink?url=file%3A%2F%2F%2Ftmp%2Fsecret").is_err());
    }
}
