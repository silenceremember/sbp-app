//! During Windows TUN bootstrap, normal DNS may itself require the tunnel.
//! IPIfNonMatch would otherwise try DNS before choosing the default outbound.
//! Scope the two readiness requests to a private SOCKS login. The ordinary
//! login (including traffic to those exact same domains) keeps all user rules.
use super::{Endpoint, alternate_url, credential};
use serde_json::{Value, json};

pub(super) fn install(config: &mut Value, port: u16, url: &str) -> Option<Endpoint> {
    let secondary = alternate_url(url)?;
    let routing = &config["routing"];
    if routing["domainStrategy"] != "IPIfNonMatch"
        || routing.get("balancers").is_some()
        || !routing["rules"].is_array()
    {
        return None;
    }
    // A custom configuration can implement a chain, choose between several
    // proxies or default to direct. Do not guess a path in those cases.
    let (first, others) = config["outbounds"].as_array()?.split_first()?;
    let tag = first["tag"].as_str()?.trim();
    if tag.is_empty()
        || first["tag"] != tag
        || !matches!(
            first["protocol"].as_str()?,
            "vless" | "vmess" | "trojan" | "shadowsocks"
        )
        || first.get("proxySettings").is_some()
        || first["streamSettings"]["sockopt"]
            .get("dialerProxy")
            .is_some()
        || others.iter().any(|out| {
            out["tag"] == tag
                || !matches!(
                    out["protocol"].as_str(),
                    Some("freedom" | "blackhole" | "dns")
                )
        })
    {
        return None;
    }
    let domain = |url: &str| {
        Some(format!(
            "full:{}",
            reqwest::Url::parse(url).ok()?.host_str()?
        ))
    };
    let probe = Endpoint {
        port,
        username: credential(24),
        password: credential(48),
    };
    let rule = json!({
        "type": "field",
        "user": [&probe.username],
        "network": "tcp",
        "domain": [domain(url)?, domain(secondary)?],
        "port": 443,
        "outboundTag": tag,
    });
    config
        .pointer_mut("/inbounds/0/settings/accounts")?
        .as_array_mut()?
        .push(json!({"user": probe.username, "pass": probe.password}));
    config["routing"]["rules"].as_array_mut()?.insert(0, rule);
    Some(probe)
}

#[cfg(test)]
mod tests {
    use super::*;
    use sbp_core::storage::Settings;

    fn config() -> Value {
        json!({
            "inbounds":[{"port":12401,"protocol":"socks","settings":{"auth":"password",
                "accounts":[{"user":"normal","pass":"private"}]}}],
            "outbounds":[{"tag":"exit","protocol":"vless"},{"tag":"local","protocol":"freedom"},
                       {"tag":"deny","protocol":"blackhole"}],
            "routing":{"domainStrategy":"IPIfNonMatch","rules":[
                {"type":"field","ip":["geoip:private"],"outboundTag":"local"}]},
            "dns":{"servers":["localhost"]}
        })
    }

    #[test]
    fn separate_login_for_builtin_https_only() {
        let mut cfg = config();
        let probe = install(&mut cfg, 12401, &Settings::default().test_url).unwrap();
        assert_eq!(probe.port, 12401);
        let rule = cfg["routing"]["rules"].as_array_mut().unwrap().remove(0);
        assert_eq!(rule["user"], json!([probe.username]));
        assert_eq!(
            rule["domain"],
            json!(["full:www.gstatic.com", "full:cp.cloudflare.com"])
        );
        assert_eq!(rule["port"], 443);
        assert_eq!(rule["network"], "tcp");
        assert_eq!(rule["outboundTag"], "exit");
        let account = cfg["inbounds"][0]["settings"]["accounts"]
            .as_array_mut()
            .unwrap()
            .pop()
            .unwrap();
        assert_ne!(probe.username, "normal");
        assert_eq!(
            account,
            json!({"user":probe.username,"pass":probe.password})
        );
        assert_eq!(cfg, config());
    }

    #[test]
    fn custom_sites_and_ambiguous_routes_do_not_change() {
        let mut cfg = config();
        assert!(install(&mut cfg, 12401, "https://private.example/test").is_none());
        assert_eq!(cfg, config());
        for (path, value) in [
            ("/routing/domainStrategy", json!("AsIs")),
            ("/routing/rules", Value::Null),
            ("/outbounds/0/protocol", json!("freedom")),
            ("/outbounds/0/tag", json!("")),
            ("/outbounds/1/tag", json!("exit")),
            ("/outbounds/1/protocol", json!("vmess")),
            (
                "/outbounds/0",
                json!({"tag":"exit","protocol":"vless","proxySettings":{"tag":"next"}}),
            ),
            (
                "/outbounds/0",
                json!({"tag":"exit","protocol":"vless","streamSettings":{"sockopt":{"dialerProxy":"hop"}}}),
            ),
            ("/inbounds/0/settings/accounts", Value::Null),
        ] {
            let mut input = config();
            *input.pointer_mut(path).unwrap() = value;
            let before = input.clone();
            assert!(install(&mut input, 12401, &Settings::default().test_url).is_none());
            assert_eq!(input, before);
        }
    }
}
