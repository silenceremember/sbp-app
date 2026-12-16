use serde::{Deserialize, Serialize};
#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct RouteRule {
    pub id: String,
    pub name: String,
    pub disabled: bool,
    pub conditions: Vec<crate::route_policy::Condition>,
    pub target: String,
    pub kind: String,
    pub value: String,
    pub action: String,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct ZapretSettings {
    pub discord: bool,
    pub youtube: bool,
    pub strategy: String,
}

impl Default for ZapretSettings {
    fn default() -> Self {
        Self {
            discord: false,
            youtube: false,
            strategy: "ALT12".into(),
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct Advanced {
    pub network: crate::network::Network,
    pub zapret: ZapretSettings,
    pub services: crate::services::Services,
    pub rules: Vec<RouteRule>,
    pub bypass_lan: bool,
    pub block_ads: bool,
    pub default_route: String,
    pub routing_mode: String,
    pub dns_mode: String,
    pub dns_strategy: String,
    pub xray_template: String,
    pub singbox_template: String,
    pub hotkey_toggle: String,
    pub hotkey_show: String,
}
impl Default for Advanced {
    fn default() -> Self {
        Self {
            network: Default::default(),
            zapret: Default::default(),
            services: Default::default(),
            rules: Vec::new(),
            bypass_lan: false,
            block_ads: false,
            default_route: "proxy".into(),
            routing_mode: "rules".into(),
            dns_mode: "engine".into(),
            dns_strategy: "prefer_ipv4".into(),
            xray_template: String::new(),
            singbox_template: String::new(),
            hotkey_toggle: String::new(),
            hotkey_show: String::new(),
        }
    }
}
impl Advanced {
    pub fn validate(&self) -> Result<(), &'static str> {
        self.network.validate()?;
        self.services.validate()?;
        if !["proxy", "direct"].contains(&self.default_route.as_str()) {
            return Err("invalid_routing_mode");
        }
        if !["rules", "global", "direct"].contains(&self.routing_mode.as_str()) {
            return Err("invalid_routing_mode");
        }
        if !["engine", "proxy", "direct"].contains(&self.dns_mode.as_str())
            || !["prefer_ipv4", "prefer_ipv6", "ipv4_only", "ipv6_only"]
                .contains(&self.dns_strategy.as_str())
        {
            return Err("invalid_dns");
        }
        if self.rules.len() > 1024 {
            return Err("too_many_routing_rules");
        }
        if serde_json::to_vec(&self.rules)
            .map_err(|_| "invalid_routing_rule")?
            .len()
            > 512 * 1024
        {
            return Err("too_many_routing_rules");
        }
        for rule in &self.rules {
            crate::route_policy::validate(rule)?;
            if !rule.conditions.is_empty() {
                continue;
            }
            if ![
                "domain",
                "domain_suffix",
                "ip_cidr",
                "process_name",
                "port",
                "geosite",
                "geoip",
                "domain_keyword",
                "domain_regex",
            ]
            .contains(&rule.kind.as_str())
                || !["proxy", "direct", "block", "profile"].contains(&rule.action.as_str())
                || rule.value.is_empty()
                || rule.value.len() > 256
                || rule.value.contains(['\n', '\r'])
            {
                return Err("invalid_routing_rule");
            }
            match rule.kind.as_str() {
                "geosite" | "geoip" => {
                    if !rule.value.bytes().all(|c| {
                        c.is_ascii_lowercase() || c.is_ascii_digit() || b"-_.@".contains(&c)
                    }) || rule.value.starts_with('.')
                    {
                        return Err("invalid_routing_rule");
                    }
                }
                "ip_cidr" => {
                    let (ip, bits) = rule.value.split_once('/').ok_or("invalid_routing_rule")?;
                    let ip: std::net::IpAddr = ip.parse().map_err(|_| "invalid_routing_rule")?;
                    let bits: u8 = bits.parse().map_err(|_| "invalid_routing_rule")?;
                    if bits > if ip.is_ipv4() { 32 } else { 128 } {
                        return Err("invalid_routing_rule");
                    }
                }
                "port" => {
                    if rule
                        .value
                        .parse::<u16>()
                        .map_err(|_| "invalid_routing_rule")?
                        == 0
                    {
                        return Err("invalid_routing_rule");
                    }
                }
                _ => {}
            }
        }
        for template in [&self.xray_template, &self.singbox_template] {
            if template.len() > 1024 * 1024 {
                return Err("template_too_large");
            }
            if !template.trim().is_empty() {
                let v: serde_json::Value =
                    serde_json::from_str(template).map_err(|_| "invalid_json")?;
                if !v.is_object() {
                    return Err("invalid_json");
                }
                for key in ["outbounds", "endpoints"] {
                    if let Some(items) = v.get(key) {
                        if !items.is_array()
                            || items.as_array().unwrap().iter().any(|v| {
                                ["proxy", "local", "sbp-upstream"]
                                    .contains(&v["tag"].as_str().unwrap_or(""))
                            })
                        {
                            return Err("reserved_template_tag");
                        }
                    }
                }
            }
        }
        for key in [&self.hotkey_toggle, &self.hotkey_show] {
            if key.len() > 100 {
                return Err("invalid_hotkey");
            }
        }
        if !self.hotkey_toggle.is_empty() && self.hotkey_toggle == self.hotkey_show {
            return Err("duplicate_hotkey");
        }
        Ok(())
    }
}

/// Personal exceptions come first, followed by subscription rules and optional presets.
pub fn effective(
    settings: &mut crate::storage::Settings,
    subscription: Option<&crate::subscription::SavedSubscription>,
) {
    if let Some(s) = subscription.filter(|s| !s.preferences.ignore_routing) {
        settings.advanced.rules.extend(s.manifest.routing.clone());
    }
    if settings.advanced.bypass_lan {
        for value in [
            "127.0.0.0/8",
            "10.0.0.0/8",
            "172.16.0.0/12",
            "192.168.0.0/16",
            "169.254.0.0/16",
            "::1/128",
            "fc00::/7",
            "fe80::/10",
        ] {
            settings.advanced.rules.push(RouteRule {
                kind: "ip_cidr".into(),
                value: value.into(),
                action: "direct".into(),
                ..Default::default()
            });
        }
    }
    if settings.advanced.block_ads {
        settings.advanced.rules.push(RouteRule {
            kind: "geosite".into(),
            value: "category-ads-all".into(),
            action: "block".into(),
            ..Default::default()
        });
    }
}
/// Native rule arrays and V2Ray routing exports. Reject compound matches rather than
/// flatten AND conditions into OR and accidentally bypass a provider's policy.
pub fn parse_routing(input: &str) -> Result<Vec<RouteRule>, &'static str> {
    use base64::{
        Engine as _,
        engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    };
    let input = input.trim();
    let input = input
        .strip_prefix("happ://routing/onadd/")
        .or_else(|| input.strip_prefix("happ://routing/add/"))
        .unwrap_or(input);
    if input == "happ://routing/off" {
        return Ok(Vec::new());
    }
    if input.len() > 128 * 1024 {
        return Err("invalid_subscription_routing");
    }
    let decoded;
    let text = if input.starts_with('{') || input.starts_with('[') {
        input
    } else {
        decoded = STANDARD
            .decode(input)
            .or_else(|_| URL_SAFE_NO_PAD.decode(input.trim_end_matches('=')))
            .map_err(|_| "invalid_subscription_routing")?;
        std::str::from_utf8(&decoded).map_err(|_| "invalid_subscription_routing")?
    };
    let v: serde_json::Value =
        serde_json::from_str(text).map_err(|_| "invalid_subscription_routing")?;
    if [
        "DirectSites",
        "DirectIp",
        "ProxySites",
        "ProxyIp",
        "BlockSites",
        "BlockIp",
    ]
    .iter()
    .any(|k| v.get(*k).is_some())
    {
        let mut rules = Vec::new();
        for (prefix, action) in [("Block", "block"), ("Direct", "direct"), ("Proxy", "proxy")] {
            for (suffix, field) in [("Sites", "domain"), ("Ip", "ip")] {
                if let Some(values) = v.get(format!("{prefix}{suffix}")) {
                    if !values.is_array() {
                        return Err("invalid_subscription_routing");
                    }
                    for value in values.as_array().unwrap() {
                        let wrapped = serde_json::json!({"rules":[{"type":"field","outboundTag":action,field:[value]}]});
                        rules.extend(parse_routing(&wrapped.to_string())?);
                    }
                }
            }
        }
        return Advanced {
            rules,
            ..Default::default()
        }
        .validated_rules();
    }
    let rules = if v.is_array() {
        serde_json::from_value(v).map_err(|_| "invalid_subscription_routing")?
    } else {
        let mut result = Vec::new();
        for r in v["rules"]
            .as_array()
            .ok_or("invalid_subscription_routing")?
        {
            let action = match r["outboundTag"].as_str() {
                Some("proxy") => "proxy",
                Some("direct") => "direct",
                Some("block" | "blackhole") => "block",
                _ => return Err("unsupported_subscription_routing"),
            };
            if r.as_object()
                .ok_or("invalid_subscription_routing")?
                .keys()
                .any(|k| {
                    ![
                        "type",
                        "outboundTag",
                        "domain",
                        "ip",
                        "port",
                        "id",
                        "__name__",
                    ]
                    .contains(&k.as_str())
                })
            {
                return Err("unsupported_subscription_routing");
            }
            if ["domain", "ip", "port"]
                .iter()
                .filter(|k| r.get(**k).is_some())
                .count()
                != 1
            {
                return Err("unsupported_subscription_routing");
            }
            for field in ["domain", "ip", "port"] {
                let values = if field == "port" {
                    r[field]
                        .as_str()
                        .map(|v| vec![serde_json::Value::String(v.into())])
                } else {
                    r[field].as_array().cloned()
                };
                for value in values.unwrap_or_default() {
                    let value = value.as_str().ok_or("invalid_subscription_routing")?;
                    let (kind, value) = if let Some((prefix, value)) =
                        value.split_once(':').filter(|(p, _)| {
                            ["geosite", "geoip", "full", "domain", "regexp", "keyword"].contains(p)
                        }) {
                        (
                            match prefix {
                                "full" => "domain",
                                "domain" => "domain_suffix",
                                "regexp" => "domain_regex",
                                "keyword" => "domain_keyword",
                                other => other,
                            },
                            value.to_string(),
                        )
                    } else if field == "ip" {
                        (
                            "ip_cidr",
                            if value.contains('/') {
                                value.into()
                            } else {
                                format!("{value}/{}", if value.contains(':') { 128 } else { 32 })
                            },
                        )
                    } else {
                        (
                            if field == "port" {
                                "port"
                            } else {
                                "domain_keyword"
                            },
                            value.to_string(),
                        )
                    };
                    result.push(RouteRule {
                        kind: kind.into(),
                        value,
                        action: action.into(),
                        ..Default::default()
                    });
                }
            }
        }
        result
    };
    Advanced {
        rules,
        ..Default::default()
    }
    .validated_rules()
}
impl Advanced {
    fn validated_rules(self) -> Result<Vec<RouteRule>, &'static str> {
        self.validate()?;
        Ok(self.rules)
    }
}
/// Geo categories use remotely updated sing-box binary rule sets, not removed legacy geosite fields.
pub fn rule_sets(rules: &[RouteRule], direct_tag: &str) -> Vec<serde_json::Value> {
    let mut seen = std::collections::HashSet::new();
    rules.iter().filter(|r| !r.disabled).flat_map(crate::route_policy::conditions)
        .filter(|c| matches!(c.kind.as_str(), "geosite" | "geoip"))
        .flat_map(|c| c.values.into_iter().map(move |value| (c.kind.clone(), value)))
        .filter_map(|(kind, value)| {
            let tag = format!("{kind}-{value}");
            seen.insert(tag.clone()).then(|| serde_json::json!({"type":"remote","tag":tag,"format":"binary","url":format!("https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/sing/geo/{kind}/{value}.srs"),"download_detour":direct_tag,"update_interval":"1d"}))
        }).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn routing_exports_preserve_priority_and_reject_compound_matches() {
        let input = r#"{"rules":[{"outboundTag":"direct","domain":["domain:example.org","geosite:ru"]},{"outboundTag":"block","ip":["geoip:cn"]}]}"#;
        let rules = parse_routing(input).unwrap();
        assert_eq!(rules.len(), 3);
        assert_eq!(rules[0].kind, "domain_suffix");
        assert_eq!(rules[1].value, "ru");
        assert!(
            parse_routing(
                r#"{"rules":[{"outboundTag":"direct","domain":["full:example.org"],"port":"443"}]}"#
            )
            .is_err()
        );
        assert!(
            parse_routing(r#"[{"kind":"geosite","value":"../secret","action":"direct"}]"#).is_err()
        );
        use base64::Engine as _;
        let happ = base64::engine::general_purpose::STANDARD.encode(
            r#"{"DirectSites":["domain:example.org"],"BlockSites":["geosite:category-ads-all"]}"#,
        );
        let rules = parse_routing(&format!("happ://routing/onadd/{happ}")).unwrap();
        assert_eq!(rules[0].action, "block");
        assert_eq!(rules[1].action, "direct");
    }
    #[test]
    fn presets_keep_personal_exceptions_first_and_geo_urls_are_deduplicated() {
        let mut settings = crate::storage::Settings::default();
        settings.advanced.bypass_lan = true;
        settings.advanced.block_ads = true;
        settings.advanced.rules.push(RouteRule {
            kind: "domain".into(),
            value: "personal.test".into(),
            action: "proxy".into(),
            ..Default::default()
        });
        effective(&mut settings, None);
        assert_eq!(settings.advanced.rules[0].value, "personal.test");
        assert_eq!(settings.advanced.rules.last().unwrap().action, "block");
        settings
            .advanced
            .rules
            .push(settings.advanced.rules.last().unwrap().clone());
        assert_eq!(rule_sets(&settings.advanced.rules, "direct").len(), 1);
    }
}
