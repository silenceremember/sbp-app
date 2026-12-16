use crate::advanced::RouteRule;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Condition {
    pub kind: String,
    pub values: Vec<String>,
    pub negate: bool,
}

pub fn conditions(rule: &RouteRule) -> Vec<Condition> {
    if rule.conditions.is_empty() {
        vec![Condition {
            kind: rule.kind.clone(),
            values: vec![rule.value.clone()],
            negate: false,
        }]
    } else {
        rule.conditions.clone()
    }
}
pub fn has(rule: &RouteRule, kinds: &[&str]) -> bool {
    !rule.disabled
        && conditions(rule)
            .iter()
            .any(|c| kinds.contains(&c.kind.as_str()))
}
fn enabled(rule: &RouteRule, process: bool) -> bool {
    // Dropping just the process condition would widen a compound match.
    !rule.disabled && (process || !has(rule, &["process_name", "process_path"]))
}

/// HEV forwards Android VPN traffic via sing-box without process metadata.
pub fn active_profile(rule: &RouteRule, connection_mode: &str, routing_mode: &str) -> bool {
    if routing_mode != "rules" || rule.action != "profile" {
        return false;
    }
    match connection_mode {
        "proxy" => enabled(rule, false),
        "vpn" if cfg!(windows) => enabled(rule, true),
        "vpn" if cfg!(target_os = "android") => enabled(rule, false),
        _ => false,
    }
}

pub fn validate(rule: &RouteRule) -> Result<(), &'static str> {
    if rule.id.len() > 100
        || rule.name.len() > 160
        || rule.target.len() > 100
        || !["proxy", "direct", "block", "profile"].contains(&rule.action.as_str())
        || (rule.action == "profile" && rule.target.is_empty())
        || rule.conditions.len() > 12
    {
        return Err("invalid_routing_rule");
    }
    // Legacy rules retain the original validator too.
    for c in conditions(rule) {
        condition(&c)?;
    }
    Ok(())
}
fn wildcard(value: &str) -> String {
    let mut regex = String::new();
    for c in value.chars() {
        match c {
            '*' => regex.push_str(".*"),
            '?' => regex.push('.'),
            _ => regex.push_str(&regex::escape(&c.to_string())),
        }
    }
    regex
}
fn condition(c: &Condition) -> Result<Value, &'static str> {
    if c.values.is_empty()
        || c.values.len() > 64
        || c.values
            .iter()
            .any(|v| v.is_empty() || v.len() > 512 || v.chars().any(char::is_control))
    {
        return Err("invalid_routing_rule");
    }
    let mut alternatives = Vec::new();
    for value in &c.values {
        let value = value.trim();
        if value.is_empty() {
            return Err("invalid_routing_rule");
        }
        let (key, val) = match c.kind.as_str() {
            "process_name" => (
                "process_path_regex",
                json!([format!(r"(?i)(?:^|[\\/]){}$", wildcard(value))]),
            ),
            "process_path" => (
                "process_path_regex",
                json!([format!(
                    "(?i)^{}$",
                    wildcard(&value.replace('\\', "/")).replace('/', r"[\\/]")
                )]),
            ),
            "domain" if value.contains(['*', '?']) => (
                "domain_regex",
                json!([format!("(?i)^{}$", wildcard(value))]),
            ),
            "domain" | "domain_suffix" | "domain_keyword" => (c.kind.as_str(), json!([value])),
            "domain_regex" => {
                regex::Regex::new(value).map_err(|_| "invalid_routing_rule")?;
                ("domain_regex", json!([value]))
            }
            "ip_cidr" => {
                let (ip, prefix) = value
                    .split_once('/')
                    .map(|(a, b)| (a, Some(b)))
                    .unwrap_or((value, None));
                let ip: std::net::IpAddr = ip.parse().map_err(|_| "invalid_routing_rule")?;
                let maximum = if ip.is_ipv4() { 32 } else { 128 };
                let prefix = prefix
                    .map(|s| s.parse::<u8>())
                    .transpose()
                    .map_err(|_| "invalid_routing_rule")?
                    .unwrap_or(maximum);
                if prefix > maximum {
                    return Err("invalid_routing_rule");
                }
                ("ip_cidr", json!([format!("{ip}/{prefix}")]))
            }
            "port" => {
                if let Some((a, b)) = value.split_once('-').or_else(|| value.split_once(':')) {
                    let a: u16 = a.parse().map_err(|_| "invalid_routing_rule")?;
                    let b: u16 = b.parse().map_err(|_| "invalid_routing_rule")?;
                    if a == 0 || a > b {
                        return Err("invalid_routing_rule");
                    }
                    ("port_range", json!([format!("{a}:{b}")]))
                } else {
                    let p: u16 = value.parse().map_err(|_| "invalid_routing_rule")?;
                    if p == 0 {
                        return Err("invalid_routing_rule");
                    }
                    ("port", json!([p]))
                }
            }
            "network" if ["tcp", "udp"].contains(&value) => ("network", json!([value])),
            "geosite" | "geoip" => {
                if value.starts_with('.')
                    || !value.bytes().all(|c| {
                        c.is_ascii_lowercase() || c.is_ascii_digit() || b"-_.@".contains(&c)
                    })
                {
                    return Err("invalid_routing_rule");
                }
                ("rule_set", json!([format!("{}-{value}", c.kind)]))
            }
            _ => return Err("invalid_routing_rule"),
        };
        let mut v = json!({});
        v[key] = val;
        alternatives.push(v);
    }
    let mut result = if alternatives.len() == 1 {
        alternatives.remove(0)
    } else {
        json!({"type":"logical","mode":"or","rules":alternatives})
    };
    if c.negate {
        result["invert"] = json!(true);
    }
    Ok(result)
}

#[derive(Clone, Serialize, Deserialize)]
pub struct RuleInfo {
    pub id: String,
    pub name: String,
    pub action: String,
    pub target: String,
}
#[derive(Default)]
pub struct Compiled {
    pub rules: Vec<Value>,
    pub outbounds: Vec<Value>,
    pub labels: BTreeMap<String, RuleInfo>,
}
pub fn compile(
    rules: &[RouteRule],
    outputs: &BTreeMap<String, Value>,
    process: bool,
) -> Result<Compiled, &'static str> {
    let mut result = Compiled::default();
    for (index, rule) in rules.iter().enumerate() {
        validate(rule)?;
        if !enabled(rule, process) {
            continue;
        }
        let parts = conditions(rule)
            .iter()
            .map(condition)
            .collect::<Result<Vec<_>, _>>()?;
        let mut matcher = if parts.len() == 1 {
            parts[0].clone()
        } else {
            json!({"type":"logical","mode":"and","rules":parts})
        };
        if rule.action == "block" {
            matcher["action"] = json!("reject");
        } else {
            let key = if rule.action == "profile" {
                rule.target.as_str()
            } else {
                rule.action.as_str()
            };
            let mut outbound = outputs.get(key).ok_or("routing_target_not_found")?.clone();
            let tag = format!("sbp-rule-{index}");
            outbound["tag"] = json!(tag);
            matcher["action"] = json!("route");
            matcher["outbound"] = json!(tag);
            result.outbounds.push(outbound);
            result.labels.insert(
                tag,
                RuleInfo {
                    id: if rule.id.is_empty() {
                        format!("legacy-{index}")
                    } else {
                        rule.id.clone()
                    },
                    name: if rule.name.is_empty() {
                        format!("Правило {}", index + 1)
                    } else {
                        rule.name.clone()
                    },
                    action: rule.action.clone(),
                    target: rule.target.clone(),
                },
            );
        }
        result.rules.push(matcher);
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn profile_selection_matches_compound_policy_compilation() {
        let domain = Condition {
            kind: "domain".into(),
            values: vec!["example.test".into()],
            negate: false,
        };
        let mut rule = RouteRule {
            action: "profile".into(),
            target: "exit".into(),
            conditions: vec![domain.clone()],
            ..Default::default()
        };
        let outputs = BTreeMap::from([("exit".into(), json!({"type":"socks"}))]);
        assert!(active_profile(&rule, "proxy", "rules"));
        assert_eq!(
            active_profile(&rule, "vpn", "rules"),
            cfg!(any(windows, target_os = "android"))
        );
        for mode in ["global", "direct"] {
            for connection in ["proxy", "vpn"] {
                assert!(!active_profile(&rule, connection, mode));
            }
        }
        for kind in ["process_name", "process_path"] {
            rule.conditions = vec![
                domain.clone(),
                Condition {
                    kind: kind.into(),
                    values: vec!["browser.exe".into()],
                    negate: kind == "process_path",
                },
            ];
            assert!(!active_profile(&rule, "proxy", "rules"));
            assert_eq!(active_profile(&rule, "vpn", "rules"), cfg!(windows));
            let rules = std::slice::from_ref(&rule);
            let proxy = compile(rules, &BTreeMap::new(), false).unwrap();
            assert!(proxy.rules.is_empty() && proxy.outbounds.is_empty());
            let tun = compile(rules, &outputs, true).unwrap();
            assert_eq!(tun.rules[0]["mode"], "and");
            assert_eq!(tun.rules[0]["rules"].as_array().unwrap().len(), 2);
            assert_eq!(tun.labels["sbp-rule-0"].target, "exit");
        }
        rule.disabled = true;
        assert!(!active_profile(&rule, "vpn", "rules"));
    }

    #[test]
    fn compound_preserves_and_or_negation_and_disabled_rules() {
        let mut r = RouteRule {
            action: "direct".into(),
            conditions: vec![
                Condition {
                    kind: "process_name".into(),
                    values: vec!["browser*.exe".into()],
                    negate: false,
                },
                Condition {
                    kind: "domain".into(),
                    values: vec!["*.example.org".into(), "other.test".into()],
                    negate: true,
                },
                Condition {
                    kind: "port".into(),
                    values: vec!["443".into(), "8000-8100".into()],
                    negate: false,
                },
            ],
            ..Default::default()
        };
        let outputs = BTreeMap::from([("direct".into(), json!({"type":"direct"}))]);
        let c = compile(&[r.clone()], &outputs, true).unwrap();
        assert_eq!(c.rules[0]["mode"], "and");
        assert_eq!(c.rules[0]["rules"][1]["mode"], "or");
        assert_eq!(c.rules[0]["rules"][1]["invert"], true);
        assert!(
            compile(&[r.clone()], &outputs, false)
                .unwrap()
                .rules
                .is_empty()
        );
        r.disabled = true;
        assert!(compile(&[r], &outputs, true).unwrap().rules.is_empty());
    }
}
