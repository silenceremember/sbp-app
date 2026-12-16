//! Android per-service routes. Keep all selectors on the active tunnel until
//! direct connectivity has been confirmed on this particular network.
use crate::connections::Controller;
use sbp_core::{
    route_policy::{Compiled, RuleInfo},
    services::{ServiceRule, Services},
};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    time::{Duration, Instant},
};

const TELEGRAM: &[&str] = &[
    "91.108.56.0/22",
    "91.108.4.0/22",
    "91.108.8.0/22",
    "91.108.16.0/22",
    "91.108.12.0/22",
    "149.154.160.0/20",
    "91.105.192.0/23",
    "91.108.20.0/22",
    "185.76.151.0/24",
    "2001:b28:f23d::/48",
    "2001:b28:f23f::/48",
    "2001:67c:4e8::/48",
    "2001:b28:f23c::/48",
    "2a0a:f280::/32",
];
fn tag(id: &str, mode: &str) -> String {
    format!("sbpm-{id}-{mode}")
}
#[cfg(target_os = "android")]
pub async fn start_local(root: &std::path::Path) -> Option<(u16, tokio::process::Child)> {
    use std::process::Stdio;
    for _ in 0..3 {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.ok()?;
        let port = listener.local_addr().ok()?.port();
        drop(listener);
        let mut child = tokio::process::Command::new(root.join("libbyedpi.so"))
            .args([
                "--ip",
                "127.0.0.1",
                "--port",
                &port.to_string(),
                "--no-udp",
                "--disorder",
                "1",
                "--auto=torst",
                "--tlsrec",
                "1+s",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .ok()?;
        for _ in 0..24 {
            tokio::time::sleep(Duration::from_millis(25)).await;
            if child.try_wait().ok()?.is_some() {
                break;
            }
            if tokio::net::TcpStream::connect(("127.0.0.1", port))
                .await
                .is_ok()
                && child.try_wait().ok()?.is_none()
            {
                return Some((port, child));
            }
        }
    }
    None
}
pub fn append_routes(
    s: &Services,
    policy: &mut Compiled,
    outputs: &BTreeMap<String, Value>,
) -> Result<(), &'static str> {
    s.validate()?;
    let mut list = s.rules.iter().collect::<Vec<_>>();
    list.sort_by_key(|r| {
        (
            r.domain.is_empty(),
            std::cmp::Reverse(r.domain.len()),
            !r.voice(),
        )
    });
    for r in list {
        let mut route = json!({"action":"reject"});
        if r.mode != "block" {
            let mut add = |action: &str| -> Result<String, &'static str> {
                let id = tag(&r.id, action);
                let mut out = outputs
                    .get(match action {
                        "profile" => r.target.as_str(),
                        "byedpi" => "sbpm-byedpi",
                        _ => action,
                    })
                    .ok_or("routing_target_not_found")?
                    .clone();
                out["tag"] = json!(&id);
                policy.outbounds.push(out);
                policy.labels.insert(
                    id.clone(),
                    RuleInfo {
                        id: r.id.clone(),
                        name: if r.domain.is_empty() {
                            r.id.clone()
                        } else {
                            r.domain.clone()
                        },
                        action: action.into(),
                        target: r.target.clone(),
                    },
                );
                Ok(id)
            };
            let outbound = if matches!(r.mode.as_str(), "auto" | "byedpi") {
                let proxy = add("proxy")?;
                let mut choices = vec![proxy.clone()];
                if r.mode == "auto" {
                    choices.push(add("direct")?);
                }
                if !r.voice() && outputs.contains_key("sbpm-byedpi") {
                    choices.push(add("byedpi")?);
                }
                let selector = tag(&r.id, "auto");
                policy.outbounds.push(json!({"type":"selector","tag":selector,"outbounds":choices,"default":proxy,"interrupt_exist_connections":true}));
                selector
            } else {
                add(&r.mode)?
            };
            route = json!({"action":"route","outbound":outbound});
        }
        if r.voice() {
            route["network"] = json!("udp");
        } else if matches!(r.mode.as_str(), "auto" | "byedpi")
            && outputs.contains_key("sbpm-byedpi")
        {
            // The local proxy handles TCP only. UDP stays on the protected profile.
            let mut udp = json!({"network":"udp","domain_suffix":r.suffixes(),"action":"route","outbound":tag(&r.id,"proxy")});
            if r.id == "telegram" {
                udp["ip_cidr"] = json!(TELEGRAM);
                udp.as_object_mut().unwrap().remove("domain_suffix");
                policy.rules.push(udp);
                udp = json!({"network":"udp","domain_suffix":r.suffixes(),"action":"route","outbound":tag(&r.id,"proxy")});
            }
            policy.rules.push(udp);
        }
        if r.id == "telegram" || r.id == "telegram_calls" {
            let mut ip = route.clone();
            ip["ip_cidr"] = json!(TELEGRAM);
            policy.rules.push(ip);
        }
        route["domain_suffix"] = json!(r.suffixes());
        policy.rules.push(route);
    }
    Ok(())
}

pub async fn switch(c: &Controller, id: &str, mode: &str) -> bool {
    if !c
        .services
        .iter()
        .any(|r| r.id == id && matches!(r.mode.as_str(), "auto" | "byedpi"))
    {
        return false;
    }
    let Ok(client) = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(2))
        .redirect(reqwest::redirect::Policy::none())
        .build()
    else {
        return false;
    };
    client
        .put(format!(
            "http://127.0.0.1:{}/proxies/{}",
            c.port,
            tag(id, "auto")
        ))
        .bearer_auth(&c.secret)
        .header("Content-Type", "application/json")
        .body(json!({"name":tag(id,mode)}).to_string())
        .send()
        .await
        .is_ok_and(|r| r.status().is_success())
}

#[derive(Clone)]
pub struct Choice {
    hits: u8,
    candidate: &'static str,
    pub current: &'static str,
}
impl Default for Choice {
    fn default() -> Self {
        Self {
            hits: 0,
            candidate: "proxy",
            current: "proxy",
        }
    }
}
impl Choice {
    pub fn desired(&mut self, next: &'static str) -> &'static str {
        self.hits = if self.candidate == next {
            self.hits.saturating_add(1)
        } else {
            1
        };
        self.candidate = next;
        if self.hits >= 2 {
            next
        } else if next == "direct" && self.current == "byedpi" {
            self.current
        } else {
            "proxy"
        }
    }
}
fn public(ip: std::net::IpAddr) -> bool {
    match ip.to_canonical() {
        std::net::IpAddr::V4(a) => {
            !a.is_private()
                && !a.is_link_local()
                && !a.is_loopback()
                && !a.is_multicast()
                && !a.is_documentation()
                && a.octets()[0] != 0
                && a.octets()[0] < 224
                && !(a.octets()[0] == 100 && (64..128).contains(&a.octets()[1]))
                && !(a.octets()[0] == 198 && (18..20).contains(&a.octets()[1]))
        }
        std::net::IpAddr::V6(a) => {
            a.segments()[0] & 0xe000 == 0x2000 && !a.segments().starts_with(&[0x2001, 0xdb8])
        }
    }
}
async fn https(host: &str, path: &str, expected: u16, local: Option<u16>) -> bool {
    let Ok(addrs) = tokio::net::lookup_host((host, 443)).await else {
        return false;
    };
    let targets = addrs.filter(|a| public(a.ip())).take(8).collect::<Vec<_>>();
    if targets.is_empty() {
        return false;
    }
    let mut builder = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .resolve_to_addrs(host, &targets)
        .timeout(Duration::from_secs(5));
    if let Some(port) = local {
        let Ok(route) = reqwest::Proxy::https(format!("socks5://127.0.0.1:{port}")) else {
            return false;
        };
        builder = builder.proxy(route);
    }
    let Ok(client) = builder.build() else {
        return false;
    };
    let Ok(r) = client.get(format!("https://{host}{path}")).send().await else {
        return false;
    };
    if expected != 0 {
        r.status().as_u16() == expected
    } else {
        r.status().is_success() || r.status().is_redirection()
    }
}
async fn attempt(rule: &ServiceRule, local: Option<u16>) -> Option<u64> {
    let start = Instant::now();
    let https =
        |host: &'static str, path: &'static str, expected| https(host, path, expected, local);
    let ok = tokio::time::timeout(Duration::from_secs(6), async {
        match rule.id.as_str() {
            "youtube" => {
                let (a, b) = tokio::join!(
                    https("www.youtube.com", "/generate_204", 204),
                    https("redirector.googlevideo.com", "/generate_204", 204)
                );
                a && b
            }
            "discord" | "discord_voice" => {
                let (a, b) = tokio::join!(
                    https("discord.com", "/api/v10/gateway", 200),
                    https("cdn.discordapp.com", "/embed/avatars/0.png", 200)
                );
                a && b
            }
            "telegram" | "telegram_calls" => https("telegram.org", "/", 0).await,
            "chatgpt" => https("chatgpt.com", "/", 0).await,
            "instagram" => https("www.instagram.com", "/", 0).await,
            "spotify" => https("open.spotify.com", "/", 0).await,
            _ => self::https(&rule.domain, "/", 0, local).await,
        }
    })
    .await
    .unwrap_or(false);
    ok.then(|| start.elapsed().as_millis() as u64)
}
pub async fn probe(rule: ServiceRule, port: Option<u16>) -> (String, Option<u64>, &'static str) {
    if rule.mode != "byedpi"
        && let Some(ms) = attempt(&rule, None).await
    {
        return (rule.id, Some(ms), "direct");
    }
    if !rule.voice()
        && matches!(rule.mode.as_str(), "auto" | "byedpi")
        && port.is_some()
        && let Some(ms) = attempt(&rule, port).await
    {
        return (rule.id, Some(ms), "byedpi");
    }
    (rule.id, None, "proxy")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    #[ignore = "Contacts public HTTPS endpoints without a proxy or cookies"]
    async fn live_probe_diagnostics() {
        let mut jobs = tokio::task::JoinSet::new();
        for id in [
            "telegram",
            "discord",
            "youtube",
            "chatgpt",
            "instagram",
            "spotify",
        ] {
            jobs.spawn(probe(
                ServiceRule {
                    id: id.into(),
                    mode: "auto".into(),
                    ..Default::default()
                },
                None,
            ));
        }
        let mut replies = 0;
        while let Some(result) = jobs.join_next().await {
            let (id, latency, decision) = result.unwrap();
            println!("{id} {latency:?} {decision}");
            assert_eq!(decision, if latency.is_some() { "direct" } else { "proxy" });
            if latency.is_some() {
                replies += 1
            }
        }
        assert!(replies > 0, "No endpoint responded, check connectivity");
    }
    #[test]
    fn no_flapping() {
        let mut c = Choice::default();
        for (next, want) in [
            ("direct", "proxy"),
            ("direct", "direct"),
            ("proxy", "proxy"),
            ("direct", "proxy"),
            ("byedpi", "proxy"),
            ("byedpi", "byedpi"),
            ("direct", "byedpi"),
            ("direct", "direct"),
        ] {
            c.current = c.desired(next);
            assert_eq!(c.current, want)
        }
    }
    #[test]
    fn no_internal_probes() {
        for ip in [
            "127.0.0.1",
            "::1",
            "fc00::1",
            "169.254.169.254",
            "::ffff:10.0.0.1",
            "100.64.1.1",
            "192.168.10.1",
            "0.0.0.0",
        ] {
            assert!(!public(ip.parse().unwrap()))
        }
    }
    #[test]
    fn priority_and_fail_closed() {
        let mut s = Services::default();
        for (id, mode, domain) in [
            ("telegram", "auto", ""),
            ("telegram_calls", "block", ""),
            ("site_abc", "direct", "a.telegram.org"),
            ("chatgpt", "profile", ""),
        ] {
            s.rules.push(ServiceRule {
                id: id.into(),
                mode: mode.into(),
                domain: domain.into(),
                target: "custom".into(),
            });
        }
        let outputs = BTreeMap::from([
            ("direct".into(), json!({"type":"direct"})),
            ("proxy".into(), json!({"type":"direct"})),
        ]);
        let mut p = Compiled::default();
        assert_eq!(
            append_routes(&s, &mut p, &outputs),
            Err("routing_target_not_found")
        );
        assert_eq!(p.rules[0]["domain_suffix"][0], "a.telegram.org");
        assert_eq!(p.rules[1]["network"], "udp");
        assert_eq!(p.rules[1]["action"], "reject");
        assert_eq!(p.rules[3]["outbound"], "sbpm-telegram-auto");
        assert_eq!(
            p.outbounds.last().unwrap()["default"],
            "sbpm-telegram-proxy"
        );
    }
}
