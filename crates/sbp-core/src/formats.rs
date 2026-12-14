//! Subscription configuration adapters. Invalid/unsupported nodes reject the whole
//! refresh, so existing credentials are never replaced by a partial conversion.
use crate::profiles::{self, Engine, Profile};
use serde_json::{Value, json};

pub fn import_value(value: Value) -> Result<Vec<Profile>, &'static str> {
    if let Some(array) = value.as_array() {
        let mut profiles = Vec::new();
        for config in array {
            profiles.extend(import_value(config.clone())?);
            if profiles.len() > 4096 {
                return Err("too_many_profiles");
            }
        }
        return if profiles.is_empty() {
            Err("empty_import")
        } else {
            Ok(profiles)
        };
    }
    let clash = value.get("proxies").is_some();
    let config = if clash { clash_config(&value)? } else { value };
    let encoded = serde_json::to_string(&config).map_err(|_| "invalid_json")?;
    let mut result = profiles::import_json(&encoded)?;
    result[0].name = config["remarks"]
        .as_str()
        .unwrap_or(if clash {
            "Clash (правила и группы)"
        } else if result[0].engine == Engine::Xray {
            "Xray (правила и группы)"
        } else {
            "sing-box (правила и группы)"
        })
        .into();
    let nodes = config["outbounds"].as_array().map_or(0, Vec::len)
        + config["endpoints"].as_array().map_or(0, Vec::len);
    if encoded.len().saturating_mul(nodes + 1) > 32 * 1024 * 1024 {
        result[0]
            .warnings
            .push("individual_nodes_not_expanded_size_limit".into());
        return Ok(result);
    }
    // Preserve the complete configuration as one selectable profile. Also expose
    // server choices, retaining their detours, DNS and referenced outbounds.
    for node in config["outbounds"]
        .as_array()
        .into_iter()
        .flatten()
        .chain(config["endpoints"].as_array().into_iter().flatten())
    {
        let Some(server) = node["server"].as_str() else {
            continue;
        };
        let Some(tag) = node["tag"].as_str() else {
            continue;
        };
        let port = node["server_port"]
            .as_u64()
            .filter(|v| *v > 0 && *v <= 65535)
            .ok_or("invalid_port")? as u16;
        let mut selected = config.clone();
        selected["route"] = json!({"final": tag});
        // Keep rule sets referenced by DNS and the default resolver.
        for key in ["rule_set", "default_domain_resolver"] {
            if let Some(v) = config["route"].get(key) {
                selected["route"][key] = v.clone();
            }
        }
        let original = serde_json::to_string(&selected).map_err(|_| "invalid_json")?;
        result.push(profiles::fresh(
            "custom",
            Engine::SingBox,
            server.into(),
            port,
            tag.into(),
            &original,
            selected,
        ));
        if result.len() > 4096 {
            return Err("too_many_profiles");
        }
    }
    Ok(result)
}

fn clash_config(value: &Value) -> Result<Value, &'static str> {
    if value.get("proxy-providers").is_some()
        || value.get("rule-providers").is_some()
        || value.get("sub-rules").is_some()
    {
        return Err("clash_remote_providers_unsupported");
    }
    let nodes = value["proxies"].as_array().ok_or("invalid_clash_config")?;
    if nodes.is_empty() || nodes.len() > 4096 {
        return Err("too_many_profiles");
    }
    let mut outbounds = vec![json!({"type":"direct","tag":"DIRECT"})];
    let mut tags = std::collections::HashSet::from(["DIRECT".to_string(), "REJECT".to_string()]);
    for node in nodes {
        let outbound = clash_node(node)?;
        if !tags.insert(outbound["tag"].as_str().unwrap().into()) {
            return Err("duplicate_outbound_tag");
        }
        outbounds.push(outbound);
    }
    for group in value["proxy-groups"].as_array().into_iter().flatten() {
        let name = group["name"].as_str().ok_or("invalid_clash_config")?;
        if !tags.insert(name.into()) {
            return Err("duplicate_outbound_tag");
        }
        let members = group["proxies"]
            .as_array()
            .ok_or("clash_remote_providers_unsupported")?;
        let kind = match group["type"].as_str() {
            Some("select") => "selector",
            Some("url-test") => "urltest",
            _ => return Err("clash_group_unsupported"),
        };
        let mut g = json!({"type":kind,"tag":name,"outbounds":members});
        if kind == "urltest" {
            g["url"] = group
                .get("url")
                .cloned()
                .unwrap_or(json!("https://www.gstatic.com/generate_204"));
            g["interval"] = json!(format!(
                "{}s",
                group["interval"].as_u64().unwrap_or(300).clamp(30, 86400)
            ));
            if let Some(v) = group.get("tolerance") {
                g["tolerance"] = v.clone();
            }
        }
        outbounds.push(g);
    }
    for node in &outbounds {
        for tag in node["outbounds"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .chain(node["detour"].as_str())
        {
            if !tags.contains(tag) || tag == "REJECT" {
                return Err("clash_group_unsupported");
            }
        }
    }
    let mut rules = Vec::new();
    let mut geo = Vec::new();
    let mut final_tag = outbounds
        .get(1)
        .and_then(|n| n["tag"].as_str())
        .unwrap_or("DIRECT")
        .to_owned();
    for r in value["rules"].as_array().into_iter().flatten() {
        let parts: Vec<_> = r
            .as_str()
            .ok_or("invalid_clash_config")?
            .split(',')
            .map(str::trim)
            .collect();
        if parts.first() == Some(&"MATCH") && parts.len() == 2 {
            if parts[1] == "REJECT" {
                rules.push(json!({"action":"reject"}));
            } else {
                final_tag = parts[1].into();
            }
            break;
        }
        if parts.len() < 3 || parts.len() > 4 || (parts.len() == 4 && parts[3] != "no-resolve") {
            return Err("clash_rule_unsupported");
        }
        let kind = match parts[0] {
            "DOMAIN" => "domain",
            "DOMAIN-SUFFIX" => "domain_suffix",
            "DOMAIN-KEYWORD" => "domain_keyword",
            "IP-CIDR" | "IP-CIDR6" => "ip_cidr",
            "DST-PORT" => "port",
            "PROCESS-NAME" => "process_name",
            "GEOSITE" => "geosite",
            "GEOIP" => "geoip",
            _ => return Err("clash_rule_unsupported"),
        };
        let mut rule = json!({});
        if kind == "port" {
            rule[kind] = json!([parts[1].parse::<u16>().map_err(|_| "invalid_port")?]);
        } else if matches!(kind, "geosite" | "geoip") {
            let category = parts[1].to_lowercase();
            rule["rule_set"] = json!([format!("{kind}-{category}")]);
            geo.push(crate::advanced::RouteRule {
                kind: kind.into(),
                value: category,
                action: "proxy".into(),
                ..Default::default()
            });
        } else {
            rule[kind] = json!([parts[1]]);
        }
        if parts[2] == "REJECT" {
            rule["action"] = json!("reject");
        } else {
            if !tags.contains(parts[2]) {
                return Err("clash_rule_unsupported");
            }
            rule["action"] = json!("route");
            rule["outbound"] = json!(parts[2]);
        }
        rules.push(rule);
    }
    if !tags.contains(&final_tag) {
        return Err("clash_rule_unsupported");
    }
    crate::advanced::Advanced {
        rules: geo.clone(),
        ..Default::default()
    }
    .validate()?;
    // Clash DNS semantics differ from sing-box; reject explicit DNS overrides,
    // rather than silently applying a different resolver or leaking queries.
    if value["dns"].get("enable") == Some(&json!(true)) {
        return Err("clash_dns_unsupported");
    }
    Ok(
        json!({"outbounds":outbounds,"route":{"rules":rules,"final":final_tag,"rule_set":crate::advanced::rule_sets(&geo,"DIRECT")}}),
    )
}

fn clash_node(v: &Value) -> Result<Value, &'static str> {
    let kind = v["type"].as_str().ok_or("invalid_clash_config")?;
    let kind = match kind {
        "ss" => "shadowsocks",
        "socks5" => "socks",
        other => other,
    };
    if ![
        "vless",
        "vmess",
        "trojan",
        "shadowsocks",
        "socks",
        "http",
        "hysteria2",
        "tuic",
        "anytls",
    ]
    .contains(&kind)
    {
        return Err("clash_protocol_unsupported");
    }
    let allowed = [
        "name",
        "type",
        "server",
        "port",
        "uuid",
        "password",
        "username",
        "cipher",
        "alterId",
        "flow",
        "udp",
        "tls",
        "servername",
        "sni",
        "skip-cert-verify",
        "client-fingerprint",
        "alpn",
        "reality-opts",
        "network",
        "ws-opts",
        "grpc-opts",
        "http-opts",
        "h2-opts",
        "obfs",
        "obfs-password",
        "up",
        "down",
        "congestion-controller",
        "udp-relay-mode",
        "disable-sni",
        "dialer-proxy",
    ];
    if v.as_object()
        .ok_or("invalid_clash_config")?
        .keys()
        .any(|k| !allowed.contains(&k.as_str()))
    {
        return Err("clash_option_unsupported");
    }
    let name = v["name"]
        .as_str()
        .filter(|v| !v.is_empty())
        .ok_or("invalid_clash_config")?;
    let server = v["server"]
        .as_str()
        .filter(|v| !v.is_empty())
        .ok_or("invalid_server")?;
    let port = v["port"]
        .as_u64()
        .filter(|p| *p > 0 && *p <= 65535)
        .ok_or("invalid_port")?;
    let mut o = json!({"type":kind,"tag":name,"server":server,"server_port":port});
    for (from, to) in [
        ("uuid", "uuid"),
        ("password", "password"),
        ("username", "username"),
        ("flow", "flow"),
        ("alterId", "alter_id"),
        ("congestion-controller", "congestion_control"),
        ("udp-relay-mode", "udp_relay_mode"),
        ("dialer-proxy", "detour"),
    ] {
        if let Some(v) = v.get(from) {
            o[to] = v.clone();
        }
    }
    if kind == "shadowsocks" {
        o["method"] = v["cipher"].clone();
    }
    if kind == "vmess" {
        o["security"] = v.get("cipher").cloned().unwrap_or(json!("auto"));
    }
    if kind == "socks" {
        o["version"] = json!("5");
    }
    if v["udp"] == false {
        o["network"] = json!("tcp");
    }
    if v["tls"] == true
        || ["trojan", "hysteria2", "tuic", "anytls"].contains(&kind)
        || v.get("reality-opts").is_some()
    {
        let mut tls = json!({"enabled":true});
        for (from, to) in [
            ("servername", "server_name"),
            ("sni", "server_name"),
            ("skip-cert-verify", "insecure"),
            ("alpn", "alpn"),
            ("disable-sni", "disable_sni"),
        ] {
            if let Some(v) = v.get(from) {
                tls[to] = v.clone();
            }
        }
        if let Some(fp) = v.get("client-fingerprint") {
            tls["utls"] = json!({"enabled":true,"fingerprint":fp});
        }
        if let Some(r) = v.get("reality-opts") {
            tls["reality"] =
                json!({"enabled":true,"public_key":r["public-key"],"short_id":r["short-id"]});
        }
        o["tls"] = tls;
    }
    if kind == "hysteria2" {
        if let Some(obfs) = v["obfs"].as_str() {
            o["obfs"] = json!({"type":obfs,"password":v["obfs-password"]});
        }
        for (from, to) in [("up", "up_mbps"), ("down", "down_mbps")] {
            if let Some(n) = v.get(from) {
                o[to] = json!(
                    n.as_u64()
                        .or_else(|| n.as_str().and_then(|s| s
                            .split_whitespace()
                            .next()?
                            .parse()
                            .ok()))
                        .ok_or("clash_option_unsupported")?
                );
            }
        }
    }
    match v["network"].as_str().unwrap_or("tcp") {
        "tcp" => {}
        "ws" => {
            let w = &v["ws-opts"];
            let mut t = json!({"type":"ws"});
            for key in ["path", "headers"] {
                if let Some(v) = w.get(key) {
                    t[key] = v.clone();
                }
            }
            o["transport"] = t;
        }
        "grpc" => {
            o["transport"] = json!({"type":"grpc","service_name":v["grpc-opts"]["grpc-service-name"].as_str().unwrap_or("")});
        }
        _ => return Err("clash_transport_unsupported"),
    }
    Ok(o)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn clash_retains_groups_rules_and_reality_and_rejects_unsupported() {
        let v = json!({"proxies":[{"name":"A","type":"vless","server":"192.0.2.1","port":443,"uuid":"00000000-0000-4000-8000-000000000001","tls":true,"reality-opts":{"public-key":"key","short-id":"ab"}}],"proxy-groups":[{"name":"Auto","type":"url-test","proxies":["A"]}],"rules":["DOMAIN-SUFFIX,example.org,DIRECT","MATCH,Auto"]});
        let p = import_value(v.clone()).unwrap();
        assert_eq!(p.len(), 2);
        assert_eq!(p[1].summary().protocol, "vless");
        assert_eq!(p[0].config["route"]["final"], "Auto");
        assert_eq!(p[1].config["route"]["final"], "A");
        assert_eq!(
            p[1].config["outbounds"][1]["tls"]["reality"]["short_id"],
            "ab"
        );
        let mut bad = v;
        bad["proxies"][0]["plugin"] = json!("unknown");
        assert_eq!(import_value(bad).err(), Some("clash_option_unsupported"));
    }
    #[test]
    fn singbox_preserves_complete_config_and_detours() {
        let v = json!({"dns":{"servers":[]},"outbounds":[{"type":"socks","tag":"A","server":"192.0.2.1","server_port":1080,"detour":"B"},{"type":"socks","tag":"B","server":"192.0.2.2","server_port":1080}],"route":{"final":"A"}});
        let p = import_value(v.clone()).unwrap();
        assert_eq!(p.len(), 3);
        assert_eq!(p[0].config, v);
        assert_eq!(p[1].config["outbounds"][0]["detour"], "B");
    }
}
