//! Resolve only physical Xray peers while the previous resolver is still usable.
//! Looking up a VPN server through its own not-yet-started SOCKS relay deadlocks.
//! The library and subscription stay unchanged. Never use an SNI or Host as a peer.
use crate::diagnostics::Details;
use sbp_core::profiles::{Engine, Profile};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    net::IpAddr,
    time::Duration,
};
use tokio::{net::lookup_host, task::JoinSet, time::timeout};

type Answers = BTreeMap<String, IpAddr>;

fn visit(profile: &mut Profile, op: &mut impl FnMut(&mut Value)) {
    fn walk(
        protocol: &str,
        xray: bool,
        cfg: &mut Value,
        depth: usize,
        op: &mut impl FnMut(&mut Value),
    ) {
        if depth > 8 {
            return;
        }
        if matches!(protocol, "chain" | "policy") {
            if let Some(children) = cfg
                .get_mut("resolved_members")
                .and_then(Value::as_array_mut)
            {
                for member in children {
                    let kind = member["protocol"].as_str().unwrap_or_default().to_owned();
                    let child_xray = member["engine"] == "xray";
                    if let Some(config) = member.get_mut("config") {
                        walk(&kind, child_xray, config, depth + 1, op);
                    }
                    if protocol == "chain" {
                        break;
                    }
                }
            }
        } else if xray {
            if protocol == "custom" {
                // Custom Xray hosts can include regex and geo matchers. The engine
                // owns these mappings, so do not preempt them with system DNS.
                if cfg["dns"]["hosts"]
                    .as_object()
                    .is_some_and(|hosts| !hosts.is_empty())
                {
                    return;
                }
                if let Some(outbounds) = cfg.get_mut("outbounds").and_then(Value::as_array_mut) {
                    for out in outbounds {
                        op(out);
                    }
                }
            } else {
                op(cfg);
            }
        }
    }
    walk(
        &profile.protocol,
        profile.engine == Engine::Xray,
        &mut profile.config,
        0,
        op,
    )
}

// Only unchained physical dials. Do not pre-resolve a remote hop, a destination
// from a routing rule, a DNS server, an observatory URL or a TLS cover name.
fn path(out: &Value) -> Option<&'static str> {
    if !out["proxySettings"]["tag"]
        .as_str()
        .unwrap_or_default()
        .is_empty()
        || !out["streamSettings"]["sockopt"]["dialerProxy"]
            .as_str()
            .unwrap_or_default()
            .is_empty()
    {
        return None;
    }
    // Xray owns explicit transport resolution strategies, e.g. ForceIPv6.
    if out["streamSettings"]["sockopt"]["domainStrategy"]
        .as_str()
        .is_some_and(|s| !s.is_empty() && !s.eq_ignore_ascii_case("AsIs"))
    {
        return None;
    }
    let key = match out["protocol"].as_str()? {
        "vless" | "vmess" => "vnext",
        "trojan" | "shadowsocks" | "socks" | "http" => "servers",
        _ => return None,
    };
    let settings = &out["settings"];
    if let Some(servers) = settings[key].as_array() {
        // Never replace one implicitly shared TLS name with another.
        if servers.len() != 1 {
            return None;
        }
        return Some(if key == "vnext" {
            "/settings/vnext/0/address"
        } else {
            "/settings/servers/0/address"
        });
    }
    Some("/settings/address")
}

fn hostname(out: &Value) -> Option<&str> {
    let name = out.pointer(path(out)?)?.as_str()?;
    let host = name.trim_end_matches('.');
    if host.is_empty()
        || host.len() > 253
        || host.eq_ignore_ascii_case("localhost")
        || host.trim_matches(['[', ']']).parse::<IpAddr>().is_ok()
        || !host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b".-_".contains(&b))
    {
        return None;
    }
    Some(name)
}

fn apply(out: &mut Value, answers: &Answers) {
    let Some(field) = path(out) else { return };
    let Some(host) = hostname(out) else { return };
    let Some(ip) = answers.get(host) else { return };
    let host = host.to_owned();
    let stream = &out["streamSettings"];
    let tls = match stream["security"].as_str() {
        Some("tls") => Some("tlsSettings"),
        Some("reality") => Some("realitySettings"),
        _ => None,
    };
    if let Some(key) = tls {
        if stream[key]["serverName"]
            .as_str()
            .unwrap_or_default()
            .is_empty()
        {
            if !stream[key].is_object() && !stream[key].is_null() {
                return;
            }
            out["streamSettings"][key]["serverName"] = json!(host);
        }
    } else {
        let key = match stream["network"].as_str() {
            Some("ws") => Some("wsSettings"),
            Some("xhttp") => Some("xhttpSettings"),
            Some("splithttp") if stream["xhttpSettings"].is_object() => Some("xhttpSettings"),
            Some("splithttp") => Some("splithttpSettings"),
            Some("httpupgrade") => Some("httpupgradeSettings"),
            _ => None,
        };
        if let Some(key) = key
            && stream[key]["host"].as_str().unwrap_or_default().is_empty()
            && !stream[key]["headers"].as_object().is_some_and(|headers| {
                headers
                    .iter()
                    .any(|(k, v)| k.eq_ignore_ascii_case("host") && !v.is_null() && v != "")
            })
        {
            if !stream[key].is_object() && !stream[key].is_null() {
                return;
            }
            out["streamSettings"][key]["host"] = json!(host);
        }
    }
    if let Some(value) = out.pointer_mut(field) {
        *value = json!(ip.to_string());
    }
}

pub(super) async fn prepare(
    profiles: &mut [Profile],
    targets: &mut [Profile],
) -> Result<(), &'static str> {
    let mut names = BTreeSet::new();
    for p in profiles.iter_mut().chain(targets.iter_mut()) {
        visit(p, &mut |out| {
            if let Some(name) = hostname(out) {
                names.insert(name.to_owned());
            }
        });
    }
    if names.is_empty() {
        return Ok(());
    }
    // Bound preflight work even for large imported balancer lists.
    // Unresolved members keep the engine's original resolution behavior.
    let names = names.into_iter().take(128).collect::<Vec<_>>();
    let expected = names.len();
    let mut answers = Answers::new();
    let mut running = JoinSet::new();
    let mut pending = names.into_iter();
    let _ = timeout(Duration::from_secs(5), async {
        loop {
            while running.len() < 8 {
                let Some(name) = pending.next() else { break };
                running.spawn(async move {
                    let result = lookup_host((name.as_str(), 0)).await.ok().and_then(|ips| {
                        ips.map(|s| s.ip().to_canonical())
                            .find(|ip| !ip.is_multicast() && !ip.is_unspecified())
                    });
                    (name, result)
                });
            }
            let Some(result) = running.join_next().await else {
                break;
            };
            if let Ok((name, Some(ip))) = result {
                answers.insert(name, ip);
            }
        }
    })
    .await;
    if answers.len() != expected {
        Details::default().warn("tun_peer_dns_failed");
        // Do not prevent a custom profile or policy from using its own resolver.
        if expected == 1
            && profiles.len() == 1
            && targets.is_empty()
            && !matches!(profiles[0].protocol.as_str(), "custom" | "policy" | "chain")
        {
            return Err("tun_peer_dns_failed");
        }
    }
    if !answers.is_empty() {
        for p in profiles.iter_mut().chain(targets.iter_mut()) {
            visit(p, &mut |out| apply(out, &answers));
        }
        if answers.len() == expected {
            Details::default().info("tun_peer_dns_ready");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn endpoint(name: &str) -> Value {
        json!({"protocol":"vless","settings":{"vnext":[{"address":name,"port":443}]},
        "streamSettings":{"network":"xhttp","security":"reality","realitySettings":{"serverName":"front.example","fingerprint":"chrome"},"xhttpSettings":{"path":"/sub","host":"http.example"}}})
    }
    fn fixture() -> Profile {
        sbp_core::profiles::import_link(
            "vless://11111111-1111-4111-8111-111111111111@peer.example:443?security=tls",
        )
        .unwrap()
    }
    fn addresses() -> Answers {
        BTreeMap::from([("peer.example".into(), "192.0.2.10".parse().unwrap())])
    }
    #[test]
    fn custom_reality_changes_only_the_dial_address() {
        let mut p = fixture();
        p.protocol = "custom".into();
        p.config = json!({"dns":{"servers":["peer.example"]},"routing":{"domainStrategy":"IPIfNonMatch"},
          "outbounds":[endpoint("peer.example"),{"protocol":"freedom"},{"protocol":"blackhole"}]});
        let mut expected = p.config.clone();
        expected["outbounds"][0]["settings"]["vnext"][0]["address"] = json!("192.0.2.10");
        visit(&mut p, &mut |o| apply(o, &addresses()));
        assert_eq!(p.config, expected);
    }
    #[test]
    fn tunnel_does_not_resolve_chained_or_non_transport_hosts() {
        let mut proxied = endpoint("via.example");
        proxied["streamSettings"]["sockopt"] = json!({"dialerProxy":"other"});
        let mut p = fixture();
        p.protocol = "policy".into();
        p.config = json!({"resolved_members":[
            {"protocol":"chain","engine":"xray","config":{"resolved_members":[
                {"protocol":"vless","engine":"xray","config":endpoint("first.example")},
                {"protocol":"vless","engine":"xray","config":endpoint("second.example")}] }},
            {"protocol":"custom","engine":"xray","config":{"outbounds":[proxied,endpoint("alt.example"),endpoint("192.0.2.1"),endpoint("[2001:db8::1]"),{"protocol":"dns","settings":{"address":"dns.example"}}]}}
        ]});
        let mut seen = vec![];
        visit(&mut p, &mut |o| {
            if let Some(h) = hostname(o) {
                seen.push(h.to_owned())
            }
        });
        assert_eq!(seen, ["first.example", "alt.example"]);
    }
    #[test]
    fn explicit_ip_unresolved_name_and_local_relay_are_untouched() {
        for h in [
            "127.0.0.1",
            "localhost",
            "2001:db8::1",
            "unknown.example",
            "bad/path",
        ] {
            let mut v = endpoint(h);
            apply(&mut v, &addresses());
            assert_eq!(v, endpoint(h));
        }
    }
    #[test]
    fn preserves_implicit_tls_name_on_direct_peer() {
        let mut v = endpoint("peer.example");
        v["streamSettings"] = json!({"security":"tls","tlsSettings":{"alpn":["h2"]}});
        apply(&mut v, &addresses());
        assert_eq!(
            v["streamSettings"]["tlsSettings"],
            json!({"alpn":["h2"],"serverName":"peer.example"})
        );
    }

    #[test]
    fn custom_dns_and_socket_options_remain_authoritative() {
        let mut p = fixture();
        p.protocol = "custom".into();
        p.config = json!({"dns":{"hosts":{"peer.example":"198.51.100.10"}},"outbounds":[endpoint("peer.example")]});
        let saved = p.config.clone();
        visit(&mut p, &mut |o| apply(o, &addresses()));
        assert_eq!(p.config, saved);
        let mut v = endpoint("peer.example");
        v["streamSettings"]["sockopt"] = json!({"domainStrategy":"ForceIPv6"});
        assert_eq!(hostname(&v), None);
    }
    #[test]
    fn empty_and_explicit_websocket_host() {
        let mut v = endpoint("peer.example");
        v["streamSettings"] = json!({"network":"ws","wsSettings":{"headers":{"Host":""}}});
        apply(&mut v, &addresses());
        assert_eq!(v["streamSettings"]["wsSettings"]["host"], "peer.example");
        let mut v = endpoint("peer.example");
        v["streamSettings"] =
            json!({"network":"ws","wsSettings":{"headers":{"hOSt":"explicit.example"}}});
        apply(&mut v, &addresses());
        assert!(v["streamSettings"]["wsSettings"]["host"].is_null());
    }
}
