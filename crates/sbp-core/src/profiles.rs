use base64::{Engine as _, engine::general_purpose};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use url::Url;
use uuid::Uuid;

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
    pub server_label: String,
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
        ProfileSummary {
            server_label: self.server.clone(),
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
        }
    }
}

fn decode64(value: &str) -> Result<String, &'static str> {
    let clean = value.trim().trim_end_matches('=');
    general_purpose::STANDARD_NO_PAD
        .decode(clean)
        .or_else(|_| general_purpose::URL_SAFE_NO_PAD.decode(clean))
        .ok()
        .and_then(|v| String::from_utf8(v).ok())
        .ok_or("invalid_base64")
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
    let text = text.trim().trim_start_matches('\u{feff}');
    if text.is_empty() {
        return Err("empty_import");
    }
    if let Some(encoded) = text.strip_prefix("vpn://") {
        use std::io::Read;
        let packed = general_purpose::URL_SAFE_NO_PAD
            .decode(encoded.trim_end_matches('='))
            .map_err(|_| "invalid_profile_link")?;
        let prefix = packed.get(..4).ok_or("invalid_profile_link")?;
        let size = u32::from_be_bytes(prefix.try_into().unwrap()) as usize;
        if size == 0 || size > MAX_IMPORT {
            return Err("invalid_profile_link");
        }
        let mut ini = String::new();
        flate2::read::ZlibDecoder::new(&packed[4..])
            .take((size + 1) as u64)
            .read_to_string(&mut ini)
            .map_err(|_| "invalid_profile_link")?;
        if ini.len() != size || !ini.trim_start().starts_with("[Interface]") {
            return Err("invalid_profile_link");
        }
        return Ok(vec![import_wireguard(ini.trim())?]);
    }
    if let Some(encoded) = text
        .strip_prefix("sbp-profile://")
        .filter(|_| !text.contains(['\n', '\r']))
    {
        let decoded = decode64(encoded)?;
        return import(&decoded);
    }
    if text.starts_with('{') || (text.starts_with('[') && !text.starts_with("[Interface]")) {
        let v: Value = serde_json::from_str(text).map_err(|_| "invalid_json")?;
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
    if text.starts_with("[Interface]") {
        return Ok(vec![import_wireguard(text)?]);
    }
    let decoded_text;
    let source = if !text.contains("://") {
        decoded_text = decode64(text)?;
        decoded_text.as_str()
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

fn import_wireguard(text: &str) -> Result<Profile, &'static str> {
    let mut section = "";
    let mut awg = false;
    let mut endpoint = String::new();
    let mut private = false;
    let mut public = false;
    for line in text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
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
