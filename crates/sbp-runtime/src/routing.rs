use crate::proxy::Endpoint;
use sbp_core::{
    profiles::{Engine, Profile},
    storage::Settings,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;
pub fn needed(settings: &Settings) -> bool {
    settings.connection_mode == "proxy"
        || (cfg!(target_os = "android") && settings.connection_mode == "vpn")
}
pub fn outputs(endpoint: &Endpoint, targets: &BTreeMap<String, Value>) -> BTreeMap<String, Value> {
    let mut out = targets.clone();
    out.insert("proxy".into(), json!({"type":"socks","tag":"proxy","server":"127.0.0.1","server_port":endpoint.port,"version":"5","username":endpoint.username,"password":endpoint.password}));
    out.insert(
        "direct".into(),
        json!({"type":"direct","tag":"direct","domain_resolver":"direct-dns"}),
    );
    out
}
pub fn profile(parent: &Profile, settings: &Settings, endpoint: &Endpoint) -> Profile {
    let mut targets: BTreeMap<String, Value> = settings
        .advanced
        .rules
        .iter()
        .filter(|r| r.action == "profile")
        .map(|r| {
            (
                r.target.clone(),
                json!({"type":"socks","server":"127.0.0.1","server_port":19349,"version":"5"}),
            )
        })
        .collect();
    for r in &settings.advanced.services.rules {
        if r.mode == "profile" {
            targets.insert(
                r.target.clone(),
                json!({"type":"socks","server":"127.0.0.1","server_port":19349,"version":"5"}),
            );
        }
    }
    build(parent, settings, endpoint, &targets)
        .expect("validated rules")
        .0
}
pub fn build(
    parent: &Profile,
    settings: &Settings,
    endpoint: &Endpoint,
    targets: &BTreeMap<String, Value>,
) -> Result<(Profile, sbp_core::route_policy::Compiled), &'static str> {
    let outputs = outputs(endpoint, targets);
    let compiled = sbp_core::route_policy::compile(
        if settings.advanced.routing_mode == "rules" {
            &settings.advanced.rules
        } else {
            &[]
        },
        &outputs,
        false,
    )?;
    #[cfg(windows)]
    let compiled = {
        let mut policy = compiled;
        super::zapret::append_routes(settings, &mut policy);
        policy
    };
    #[cfg(any(test, target_os = "android"))]
    let compiled = {
        let mut policy = compiled;
        if settings.advanced.routing_mode == "rules" {
            super::mobile_services::append_routes(
                &settings.advanced.services,
                &mut policy,
                &outputs,
            )?;
        }
        policy
    };
    let mut rules = Vec::new();
    if settings.advanced.network.sniff
        || (cfg!(target_os = "android")
            && !settings.advanced.services.rules.is_empty()
            && settings.advanced.routing_mode == "rules")
    {
        rules.push(json!({"action":"sniff"}));
    }
    if settings.advanced.dns_mode != "engine"
        || settings.advanced.network.custom_dns()
        || settings
            .advanced
            .rules
            .iter()
            .any(|r| sbp_core::route_policy::has(r, &["ip_cidr", "geoip"]))
    {
        rules.push(json!({"action":"resolve"}));
    }
    rules.extend(compiled.rules.clone());
    let mut outbounds = vec![outputs["proxy"].clone(), outputs["direct"].clone()];
    outbounds.extend(compiled.outbounds.clone());
    // sing-box may perform a DNS lookup under the original connection's ID.
    // Give DNS its own tags even when its transport and port (e.g. HTTPS)
    // happen to be identical to those of the application's request.
    for action in ["proxy", "direct"] {
        let mut dns_outbound = outputs[action].clone();
        dns_outbound["tag"] = json!(format!("sbp-dns-{action}"));
        outbounds.push(dns_outbound);
    }
    let final_tag = if settings.advanced.routing_mode == "direct"
        || (settings.advanced.routing_mode == "rules"
            && settings.advanced.default_route == "direct")
    {
        "direct"
    } else {
        "proxy"
    };
    // The local ISP may not be able to reach the remote GeoIP/GeoSite host.
    // Download through the transport itself, never through this router.
    let rule_sets = if settings.advanced.routing_mode == "rules" {
        sbp_core::advanced::rule_sets(&settings.advanced.rules, "proxy")
    } else {
        vec![]
    };
    let config = json!({"outbounds":outbounds,"dns":sbp_core::network::dns(settings,"sbp-dns-proxy","sbp-dns-direct")?, "route":{"rules":rules,"final":final_tag,"rule_set":rule_sets,"default_domain_resolver":"selected-dns"}});
    let mut p = parent.clone();
    p.protocol = "custom".into();
    p.engine = Engine::SingBox;
    p.config = config;
    Ok((p, compiled))
}
pub fn template(
    mut base: Value,
    settings: &Settings,
    engine: &Engine,
) -> Result<Value, &'static str> {
    let source = match engine {
        Engine::Xray => &settings.advanced.xray_template,
        Engine::SingBox => &settings.advanced.singbox_template,
        _ => return Ok(base),
    };
    if source.trim().is_empty() {
        return Ok(base);
    }
    let mut template: Value = serde_json::from_str(source).map_err(|_| "invalid_json")?;
    for key in ["outbounds", "endpoints"] {
        if let Some(extra) = template.as_object_mut().ok_or("invalid_json")?.remove(key) {
            let extra = extra.as_array().ok_or("invalid_json")?;
            if base.get(key).is_none() {
                base[key] = json!([]);
            }
            base[key]
                .as_array_mut()
                .ok_or("invalid_json")?
                .extend(extra.iter().cloned());
        }
    }
    template
        .as_object_mut()
        .ok_or("invalid_json")?
        .remove("inbounds");
    for (key, value) in template.as_object().ok_or("invalid_json")? {
        base[key] = value.clone();
    }
    Ok(base)
}
