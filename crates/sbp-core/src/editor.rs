use crate::{
    profiles::{self, Engine, Profile},
    storage::Library,
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Draft {
    pub id: Option<String>,
    pub name: String,
    pub group: String,
    pub protocol: String,
    pub server: String,
    pub port: u16,
    pub fields: BTreeMap<String, String>,
    pub configuration: String,
    pub raw_outbound: String,
    pub raw_mode: bool,
    pub engine: String,
    pub members: Vec<String>,
    pub strategy: String,
}
impl Draft {
    fn field(&self, key: &str) -> &str {
        self.fields.get(key).map(String::as_str).unwrap_or("")
    }
    pub fn build(&self) -> Result<Profile, &'static str> {
        if self.name.trim().is_empty()
            || self.name.len() > 256
            || self.group.trim().is_empty()
            || self.group.len() > 256
        {
            return Err("invalid_profile_name");
        }
        if self.configuration.len() > 8 * 1024 * 1024
            || self.raw_outbound.len() > 8 * 1024 * 1024
            || self.fields.values().any(|v| v.len() > 1024 * 1024)
        {
            return Err("import_too_large");
        }
        let mut p = if matches!(self.protocol.as_str(), "policy" | "chain") {
            if self.members.is_empty()
                || self.members.len() > 32
                || self.members.iter().collect::<HashSet<_>>().len() != self.members.len()
            {
                return Err("invalid_composition_members");
            }
            if self.protocol == "policy"
                && !["leastPing", "leastLoad", "random", "roundRobin", "fallback"]
                    .contains(&self.strategy.as_str())
            {
                return Err("invalid_policy_strategy");
            }
            profiles::fresh(
                &self.protocol,
                Engine::Xray,
                String::new(),
                0,
                self.name.clone(),
                "",
                json!({"members":self.members,"strategy":self.strategy}),
            )
        } else if self.protocol == "custom" {
            let mut p = profiles::import_json(&self.configuration)?.remove(0);
            if !self.engine.is_empty()
                && self.engine
                    != match p.engine {
                        Engine::Xray => "xray",
                        _ => "sing_box",
                    }
            {
                return Err("config_engine_mismatch");
            }
            p.warnings.clear();
            p
        } else if self.protocol.starts_with("bypass-") {
            let config: Value =
                serde_json::from_str(&self.raw_outbound).map_err(|_| "invalid_json")?;
            let provider = config["provider"]
                .as_str()
                .ok_or("unsupported_bypass_provider")?;
            if self.protocol != format!("bypass-{provider}") {
                return Err("config_engine_mismatch");
            }
            let mut url = url::Url::parse(&format!("sbp-bypass://{provider}"))
                .map_err(|_| "invalid_bypass_link")?;
            url.query_pairs_mut()
                .append_pair(
                    "url",
                    config["params"]["joinLink"]
                        .as_str()
                        .ok_or("missing_bypass_link")?,
                )
                .append_pair(
                    "mode",
                    config["params"]["tunnelMode"].as_str().unwrap_or("video"),
                )
                .append_pair(
                    "reliable",
                    if config["params"]["reliable"] == false {
                        "0"
                    } else {
                        "1"
                    },
                );
            let mut p = profiles::import_link(url.as_str())?;
            let params = config["params"].as_object().ok_or("invalid_bypass_link")?;
            if params.keys().any(|k| {
                ![
                    "joinLink",
                    "roomId",
                    "displayName",
                    "tunnelMode",
                    "vp8Fps",
                    "vp8Batch",
                    "reliable",
                    "dualTrack",
                ]
                .contains(&k.as_str())
            }) {
                return Err("invalid_bypass_parameter");
            }
            p.config["params"] = config["params"].clone();
            p
        } else if !self.raw_outbound.trim().is_empty() {
            let mut config: Value =
                serde_json::from_str(&self.raw_outbound).map_err(|_| "invalid_json")?;
            let engine = if config.get("protocol").is_some() {
                Engine::Xray
            } else {
                Engine::SingBox
            };
            if config[if engine == Engine::Xray {
                "protocol"
            } else {
                "type"
            }]
            .as_str()
                != Some(self.protocol.as_str())
            {
                return Err("config_engine_mismatch");
            }
            if !self.raw_mode {
                let (server, port) = outbound_address(&config);
                let base = profiles::fresh(
                    &self.protocol,
                    engine,
                    server,
                    port,
                    self.name.clone(),
                    "",
                    config.clone(),
                );
                let mut original = draft(&base);
                original.raw_outbound.clear();
                original.group = self.group.clone();
                let mut edited = self.clone();
                edited.raw_outbound.clear();
                patch(
                    &mut config,
                    &original.build()?.config,
                    &edited.build()?.config,
                );
            }
            let (server, port) = outbound_address(&config);
            profiles::fresh(
                &self.protocol,
                engine,
                server,
                port,
                self.name.clone(),
                "",
                config,
            )
        } else if self.protocol == "amneziawg"
            || (self.protocol == "wireguard" && !self.configuration.trim().is_empty())
        {
            let mut p = profiles::import(&self.configuration)?.remove(0);
            if !["wireguard", "amneziawg"].contains(&p.protocol.as_str()) {
                return Err("invalid_wireguard_config");
            }
            p.protocol = self.protocol.clone();
            p
        } else {
            if self.server.trim().is_empty()
                || self.server.chars().any(char::is_whitespace)
                || self.port == 0
            {
                return Err("invalid_server");
            }
            let protocol = self.protocol.as_str();
            let mut fields = self.fields.clone();
            let identity = self.field("id");
            let user = self.field("username");
            let pass = self.field("password");
            if ["vless", "vmess", "tuic"].contains(&protocol) {
                uuid::Uuid::parse_str(identity).map_err(|_| "invalid_uuid")?;
            }
            let config = match protocol {
                "vless" => {
                    let mut identity = json!({"id":identity,"encryption":if self.field("encryption").is_empty(){"none"}else{self.field("encryption")}});
                    if !self.field("flow").is_empty() {
                        identity["flow"] = json!(self.field("flow"));
                    }
                    json!({"protocol":"vless","settings":{"vnext":[{"address":self.server,"port":self.port,"users":[identity]}]},"streamSettings":profiles::xray_stream(&fields)?})
                }
                "vmess" => {
                    json!({"protocol":"vmess","settings":{"vnext":[{"address":self.server,"port":self.port,"users":[{"id":identity,"alterId":self.field("alter_id").parse::<u32>().unwrap_or(0),"security":if self.field("cipher").is_empty(){"auto"}else{self.field("cipher")}}]}]},"streamSettings":profiles::xray_stream(&fields)?})
                }
                "trojan" => {
                    if pass.is_empty() {
                        return Err("missing_identity");
                    }
                    fields.entry("security".into()).or_insert("tls".into());
                    json!({"protocol":"trojan","settings":{"servers":[{"address":self.server,"port":self.port,"password":pass}]},"streamSettings":profiles::xray_stream(&fields)?})
                }
                "shadowsocks" => {
                    if pass.is_empty() || self.field("method").is_empty() {
                        return Err("missing_identity");
                    }
                    json!({"protocol":"shadowsocks","settings":{"servers":[{"address":self.server,"port":self.port,"method":self.field("method"),"password":pass}]}})
                }
                "socks" | "http" => {
                    let mut server = json!({"address":self.server,"port":self.port});
                    if !user.is_empty() {
                        server["users"] = json!([{"user":user,"pass":pass}]);
                    }
                    json!({"protocol":protocol,"settings":{"servers":[server]},"streamSettings":profiles::xray_stream(&fields)?})
                }
                "hysteria2" | "tuic" | "anytls" | "naive" => {
                    if pass.is_empty() {
                        return Err("missing_identity");
                    }
                    let mut tls = json!({"enabled":true,"server_name":if self.field("sni").is_empty(){self.server.as_str()}else{self.field("sni")}});
                    if !self.field("alpn").is_empty() {
                        tls["alpn"] = json!(
                            self.field("alpn")
                                .split(',')
                                .map(str::trim)
                                .collect::<Vec<_>>()
                        );
                    }
                    if !self.field("pinSHA256").is_empty() {
                        tls["certificate_public_key_sha256"] =
                            json!(self.field("pinSHA256").split(',').collect::<Vec<_>>());
                    }
                    let mut c = json!({"type":protocol,"server":self.server,"server_port":self.port,"password":pass,"tls":tls});
                    if protocol == "tuic" {
                        c["uuid"] = json!(identity);
                        for key in ["congestion_control", "udp_relay_mode"] {
                            if !self.field(key).is_empty() {
                                c[key] = json!(self.field(key));
                            }
                        }
                    }
                    if protocol == "naive" {
                        c["username"] = json!(user);
                        c["quic"] = json!(self.field("quic") == "true");
                    }
                    if protocol == "hysteria2" {
                        if !self.field("obfs_password").is_empty() {
                            c["obfs"] =
                                json!({"type":"salamander","password":self.field("obfs_password")});
                        }
                        for key in ["up_mbps", "down_mbps"] {
                            if let Ok(n) = self.field(key).parse::<u64>() {
                                c[key] = json!(n);
                            }
                        }
                    }
                    c
                }
                "wireguard" => {
                    for key in ["private_key", "public_key"] {
                        if !STANDARD
                            .decode(self.field(key))
                            .is_ok_and(|k| k.len() == 32)
                        {
                            return Err("invalid_wireguard_key");
                        }
                    }
                    let addresses: Vec<_> = self
                        .field("address")
                        .split(',')
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .collect();
                    if addresses.is_empty() {
                        return Err("missing_wireguard_address");
                    }
                    let allowed: Vec<_> = self
                        .field("allowed_ips")
                        .split(',')
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .collect();
                    let mut peer = json!({"address":self.server,"port":self.port,"public_key":self.field("public_key"),"allowed_ips":if allowed.is_empty(){vec!["0.0.0.0/0","::/0"]}else{allowed}});
                    if !self.field("preshared_key").is_empty() {
                        peer["pre_shared_key"] = json!(self.field("preshared_key"));
                    }
                    if let Ok(n) = self.field("keepalive").parse::<u16>() {
                        peer["persistent_keepalive_interval"] = json!(n);
                    }
                    let mut c = json!({"type":"wireguard","system":false,"address":addresses,"private_key":self.field("private_key"),"peers":[peer]});
                    if let Ok(n) = self.field("mtu").parse::<u16>() {
                        c["mtu"] = json!(n);
                    }
                    c
                }
                _ => return Err("unsupported_protocol"),
            };
            let engine = if config.get("protocol").is_some() {
                Engine::Xray
            } else {
                Engine::SingBox
            };
            profiles::fresh(
                protocol,
                engine,
                self.server.trim().into(),
                self.port,
                self.name.clone(),
                "",
                config,
            )
        };
        p.name = self.name.trim().into();
        p.group = self.group.trim().into();
        if let Some(id) = &self.id {
            p.id = id.clone();
        }
        p.original = serde_json::to_string(&p.config).map_err(|_| "invalid_json")?;
        // For device files the parsed INI is authoritative. A pasted draft can
        // still contain the account key, even inside a compressed link.
        p.editor = Some(if p.engine == Engine::AmneziaWg {
            draft(&p)
        } else {
            self.clone()
        });
        Ok(p)
    }
}

// Apply only changes represented by the form; keep unknown engine fields intact.
fn patch(base: &mut Value, old: &Value, new: &Value) {
    if old == new {
        return;
    }
    if let (Some(o), Some(n)) = (old.as_object(), new.as_object()) {
        if !base.is_object() {
            *base = json!({});
        }
        for key in o
            .keys()
            .chain(n.keys())
            .collect::<std::collections::BTreeSet<_>>()
        {
            match (o.get(key), n.get(key)) {
                (Some(a), Some(b)) => {
                    if a != b {
                        patch(&mut base[key], a, b);
                    }
                }
                (_, Some(b)) => base[key] = b.clone(),
                (Some(_), None) => {
                    base.as_object_mut().unwrap().remove(key);
                }
                _ => {}
            }
        }
    } else if let (Some(o), Some(n), Some(b)) =
        (old.as_array(), new.as_array(), base.as_array_mut())
    {
        if o.len() == n.len() && b.len() >= n.len() {
            for i in 0..n.len() {
                patch(&mut b[i], &o[i], &n[i]);
            }
        } else {
            *base = new.clone();
        }
    } else {
        *base = new.clone();
    }
}
fn outbound_address(c: &Value) -> (String, u16) {
    let server = c["settings"]["vnext"][0]["address"]
        .as_str()
        .or(c["settings"]["servers"][0]["address"].as_str())
        .or(c["server"].as_str())
        .or(c["peers"][0]["address"].as_str())
        .unwrap_or_default();
    let port = c["settings"]["vnext"][0]["port"]
        .as_u64()
        .or(c["settings"]["servers"][0]["port"].as_u64())
        .or(c["server_port"].as_u64())
        .or(c["peers"][0]["port"].as_u64())
        .unwrap_or_default();
    (server.into(), port as u16)
}

pub fn draft(profile: &Profile) -> Draft {
    if let Some(saved) = &profile.editor {
        let mut result = saved.clone();
        result.id = Some(profile.id.clone());
        result.name = profile.name.clone();
        result.group = profile.group.clone();
        return result;
    }
    let mut d = Draft {
        id: Some(profile.id.clone()),
        name: profile.name.clone(),
        group: profile.group.clone(),
        protocol: profile.protocol.clone(),
        server: profile.server.clone(),
        port: profile.port,
        engine: match profile.engine {
            Engine::Xray => "xray",
            _ => "sing_box",
        }
        .into(),
        ..Default::default()
    };
    let c = &profile.config;
    if profile.protocol == "custom" {
        d.configuration = serde_json::to_string_pretty(c).unwrap_or_default();
        return d;
    }
    if profile.engine == Engine::AmneziaWg {
        d.configuration = c["config"].as_str().unwrap_or_default().into();
        return d;
    }
    if matches!(profile.protocol.as_str(), "policy" | "chain") {
        d.members = serde_json::from_value(c["members"].clone()).unwrap_or_default();
        d.strategy = c["strategy"].as_str().unwrap_or("leastPing").into();
        return d;
    }
    let mut set = |key: &str, value: &Value| {
        if let Some(s) = value.as_str() {
            d.fields.insert(key.into(), s.into());
        } else if value.is_number() || value.is_boolean() {
            d.fields.insert(key.into(), value.to_string());
        }
    };
    if profile.engine == Engine::Xray {
        let user = &c["settings"]["vnext"][0]["users"][0];
        let server = &c["settings"]["servers"][0];
        set("id", &user["id"]);
        set("flow", &user["flow"]);
        set("encryption", &user["encryption"]);
        set("alter_id", &user["alterId"]);
        set("cipher", &user["security"]);
        set("method", &server["method"]);
        set("password", &server["password"]);
        set("username", &server["users"][0]["user"]);
        if server["users"].is_array() {
            set("password", &server["users"][0]["pass"]);
        }
        let stream = &c["streamSettings"];
        set("type", &stream["network"]);
        set("security", &stream["security"]);
        let tls = if stream["security"] == "reality" {
            &stream["realitySettings"]
        } else {
            &stream["tlsSettings"]
        };
        for (key, field) in [
            ("sni", "serverName"),
            ("fp", "fingerprint"),
            ("pbk", "publicKey"),
            ("sid", "shortId"),
            ("spx", "spiderX"),
        ] {
            set(key, &tls[field]);
        }
        if let Some(a) = tls["alpn"].as_array() {
            set(
                "alpn",
                &json!(
                    a.iter()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>()
                        .join(",")
                ),
            );
        }
        let transport = match stream["network"].as_str().unwrap_or("raw") {
            "ws" => "wsSettings",
            "grpc" => "grpcSettings",
            "xhttp" => "xhttpSettings",
            "httpupgrade" => "httpupgradeSettings",
            "kcp" => "kcpSettings",
            _ => "rawSettings",
        };
        let transport = &stream[transport];
        for key in ["path", "host", "serviceName", "authority", "mode", "seed"] {
            set(key, &transport[key]);
        }
        if transport["headers"]["Host"].is_string() {
            set("host", &transport["headers"]["Host"]);
        }
        if transport.get("extra").is_some() {
            set("extra", &json!(transport["extra"].to_string()));
        }
    } else {
        for key in [
            "username",
            "password",
            "congestion_control",
            "udp_relay_mode",
            "quic",
            "up_mbps",
            "down_mbps",
            "private_key",
            "mtu",
        ] {
            set(key, &c[key]);
        }
        set("id", &c["uuid"]);
        set("sni", &c["tls"]["server_name"]);
        set("obfs_password", &c["obfs"]["password"]);
        if let Some(a) = c["tls"]["alpn"].as_array() {
            set(
                "alpn",
                &json!(
                    a.iter()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>()
                        .join(",")
                ),
            );
        }
        if profile.protocol == "wireguard" {
            let peer = &c["peers"][0];
            set("public_key", &peer["public_key"]);
            set("preshared_key", &peer["pre_shared_key"]);
            set("keepalive", &peer["persistent_keepalive_interval"]);
            for (key, v) in [
                ("address", &c["address"]),
                ("allowed_ips", &peer["allowed_ips"]),
            ] {
                if let Some(a) = v.as_array() {
                    set(
                        key,
                        &json!(
                            a.iter()
                                .filter_map(Value::as_str)
                                .collect::<Vec<_>>()
                                .join(",")
                        ),
                    );
                }
            }
        }
    }
    d.raw_mode = profile.engine == Engine::Bypass;
    d.raw_outbound = serde_json::to_string_pretty(c).unwrap_or_default();
    d
}

pub fn resolve(library: &Library, profile: &Profile) -> Result<Profile, &'static str> {
    fn visit(
        lib: &Library,
        p: &Profile,
        path: &mut HashSet<String>,
        budget: &mut usize,
    ) -> Result<Profile, &'static str> {
        *budget += 1;
        if *budget > 64 || path.len() >= 8 || !path.insert(p.id.clone()) {
            return Err("composition_cycle_or_too_large");
        }
        if !p.provider_supported() {
            return Err("unsupported_bypass_provider");
        }
        if !p.source.as_ref().is_none_or(|id| {
            lib.subscriptions
                .iter()
                .any(|s| &s.id == id && s.manifest.available_at(crate::subscription::now()))
        }) {
            return Err("subscription_expired");
        }
        let mut result = p.clone();
        if matches!(p.protocol.as_str(), "policy" | "chain") {
            let ids = p.config["members"]
                .as_array()
                .ok_or("invalid_composition_members")?;
            if ids.is_empty() {
                return Err("invalid_composition_members");
            }
            let mut members = Vec::new();
            for id in ids {
                let child = lib
                    .profiles
                    .iter()
                    .find(|c| Some(c.id.as_str()) == id.as_str())
                    .ok_or("composition_member_missing")?;
                members.push(visit(lib, child, path, budget)?);
            }
            result.config["resolved_members"] =
                serde_json::to_value(members).map_err(|_| "invalid_composition_members")?;
        }
        path.remove(&p.id);
        Ok(result)
    }
    visit(library, profile, &mut HashSet::new(), &mut 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn form_edits_preserve_advanced_imported_parameters() {
        let mut p=profiles::import_link("vless://00000000-0000-4000-8000-000000000001@example.com:443?security=none&type=ws#Test").unwrap();
        p.config["mux"] = json!({"enabled":true,"concurrency":3});
        p.config["streamSettings"]["sockopt"] = json!({"tcpFastOpen":true});
        let mut d = draft(&p);
        d.server = "new.example.com".into();
        d.fields.insert("path".into(), "/updated".into());
        let updated = d.build().unwrap();
        assert_eq!(updated.config["mux"], p.config["mux"]);
        assert_eq!(
            updated.config["streamSettings"]["sockopt"],
            p.config["streamSettings"]["sockopt"]
        );
        assert_eq!(
            updated.config["settings"]["vnext"][0]["address"],
            "new.example.com"
        );
        assert_eq!(
            updated.config["streamSettings"]["wsSettings"]["path"],
            "/updated"
        );
    }
    #[test]
    fn imported_profiles_remain_editable() {
        let p=profiles::import_link("vless://00000000-0000-4000-8000-000000000001@example.com:443?security=reality&pbk=test&sni=example.org&type=ws&path=%2Fx#Test").unwrap();
        let d = draft(&p);
        let rebuilt = d.build().unwrap();
        assert_eq!(rebuilt.config, p.config);
    }
    #[test]
    fn rejects_cycles_and_missing_members() {
        let mut lib = Library::default();
        let mut d = Draft {
            name: "Chain".into(),
            group: "Test".into(),
            protocol: "chain".into(),
            members: vec!["missing".into()],
            ..Default::default()
        };
        let mut p = d.build().unwrap();
        assert!(resolve(&lib, &p).is_err());
        d.members = vec![p.id.clone()];
        p.config["members"] = json!(d.members);
        lib.profiles.push(p.clone());
        assert_eq!(
            resolve(&lib, &p).err(),
            Some("composition_cycle_or_too_large")
        );
    }
}
