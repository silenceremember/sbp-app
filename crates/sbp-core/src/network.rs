use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct Network {
    pub tun_mtu: u16,
    pub tun_stack: String,
    pub tun_auto_route: bool,
    pub tun_strict_route: bool,
    pub tun_ipv6: bool,
    pub sniff: bool,
    pub log_level: String,
    pub tls_fingerprint: String,
    pub proxy_bypass: String,
    pub proxy_bypass_local: bool,
    pub lan_enabled: bool,
    pub lan_port: u16,
    pub lan_username: String,
    pub lan_password: String,
    pub dns_remote: String,
    pub dns_direct: String,
    pub dns_bootstrap: String,
    pub dns_hosts: String,
    pub dns_disable_cache: bool,
    pub dns_block_https: bool,
    pub auto_check_minutes: u16,
    pub test_timeout_secs: u16,
    pub speed_test_mib: u16,
}
impl Default for Network {
    fn default() -> Self {
        Self {
            tun_mtu: 1280,
            tun_stack: "mixed".into(),
            tun_auto_route: true,
            tun_strict_route: true,
            tun_ipv6: true,
            sniff: true,
            log_level: "warn".into(),
            tls_fingerprint: String::new(),
            proxy_bypass: "localhost;127.*;[::1]".into(),
            proxy_bypass_local: true,
            lan_enabled: false,
            lan_port: 10809,
            lan_username: String::new(),
            lan_password: String::new(),
            dns_remote: String::new(),
            dns_direct: "1.1.1.1".into(),
            dns_bootstrap: "1.1.1.1".into(),
            dns_hosts: String::new(),
            dns_disable_cache: false,
            dns_block_https: false,
            auto_check_minutes: 0,
            test_timeout_secs: 20,
            speed_test_mib: 10,
        }
    }
}
impl Network {
    pub fn validate(&self) -> Result<(), &'static str> {
        if self.lan_enabled
            && (self.lan_port < 1024
                || self.lan_username.is_empty()
                || self.lan_username.len() > 255
                || self.lan_username.contains(':')
                || self.lan_password.is_empty()
                || self.lan_password.len() > 255
                || self.lan_username.chars().any(char::is_control)
                || self.lan_password.chars().any(char::is_control))
        {
            return Err("invalid_lan_proxy");
        }
        if !(1280..=9000).contains(&self.tun_mtu)
            || !["system", "gvisor", "mixed"].contains(&self.tun_stack.as_str())
        {
            return Err("invalid_tun_settings");
        }
        if !["debug", "info", "warn", "error", "none"].contains(&self.log_level.as_str())
            || ![
                "",
                "chrome",
                "firefox",
                "safari",
                "edge",
                "random",
                "randomized",
            ]
            .contains(&self.tls_fingerprint.as_str())
        {
            return Err("invalid_engine_settings");
        }
        if !matches!(self.auto_check_minutes, 0 | 5 | 15 | 30 | 60) {
            return Err("invalid_auto_check_interval");
        }
        if !(3..=120).contains(&self.test_timeout_secs) || !(1..=100).contains(&self.speed_test_mib)
        {
            return Err("invalid_test_limits");
        }
        if self.proxy_bypass.len() > 16384 || self.proxy_bypass.chars().any(char::is_control) {
            return Err("invalid_proxy_bypass");
        }
        if self.dns_bootstrap.parse::<std::net::IpAddr>().is_err() {
            return Err("invalid_dns");
        }
        dns_server(&self.dns_direct, "direct-dns", "direct")?;
        if !self.dns_remote.is_empty() {
            dns_server(&self.dns_remote, "selected-dns", "proxy")?;
        }
        self.hosts()?;
        Ok(())
    }
    pub fn proxy_exclusions(&self) -> String {
        let mut values: Vec<_> = self
            .proxy_bypass
            .split(';')
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "<local>")
            .collect();
        if self.proxy_bypass_local {
            values.push("<local>");
        }
        values.join(";")
    }
    pub fn custom_dns(&self) -> bool {
        !self.dns_remote.is_empty()
            || self.dns_direct != "1.1.1.1"
            || self.dns_bootstrap != "1.1.1.1"
            || !self.dns_hosts.trim().is_empty()
            || self.dns_disable_cache
            || self.dns_block_https
    }
    pub fn hosts(&self) -> Result<serde_json::Map<String, Value>, &'static str> {
        if self.dns_hosts.len() > 65536 {
            return Err("invalid_dns_hosts");
        }
        let mut hosts = serde_json::Map::new();
        for line in self
            .dns_hosts
            .lines()
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.starts_with('#'))
        {
            let fields: Vec<_> = line.split_whitespace().collect();
            if fields.len() < 2
                || fields.len() > 9
                || fields[0].len() > 253
                || !fields[0]
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b".-_".contains(&c))
                || fields[1..]
                    .iter()
                    .any(|s| s.parse::<std::net::IpAddr>().is_err())
            {
                return Err("invalid_dns_hosts");
            }
            hosts.insert(fields[0].to_lowercase(), json!(fields[1..]));
        }
        Ok(hosts)
    }
}

/// One DNS schema for the proxy router and the Windows TUN helper.
pub fn dns(
    settings: &crate::storage::Settings,
    proxy: &str,
    direct: &str,
) -> Result<Value, &'static str> {
    let n = &settings.advanced.network;
    let address = if n.dns_remote.is_empty() {
        &settings.dns[0]
    } else {
        &n.dns_remote
    };
    let detour = if settings.advanced.dns_mode == "direct" {
        direct
    } else {
        proxy
    };
    let mut servers = vec![
        json!({"type":"udp","tag":"bootstrap-dns","server":n.dns_bootstrap,"detour":direct}),
        dns_server(&n.dns_direct, "direct-dns", direct)?,
        dns_server(address, "selected-dns", detour)?,
    ];
    let hosts = n.hosts()?;
    let mut rules = Vec::new();
    if !hosts.is_empty() {
        let domains: Vec<_> = hosts.keys().cloned().collect();
        servers.push(json!({"type":"hosts","tag":"hosts-dns","predefined":hosts}));
        rules.push(json!({"domain":domains,"action":"route","server":"hosts-dns"}));
    }
    if n.dns_block_https {
        rules.push(json!({"query_type":["HTTPS","SVCB"],"action":"reject"}));
    }
    if settings.advanced.routing_mode == "rules" {
        for rule in &settings.advanced.rules {
            if rule.disabled || !rule.conditions.is_empty() || rule.action == "profile" {
                continue;
            }
            if [
                "domain",
                "domain_suffix",
                "domain_keyword",
                "domain_regex",
                "geosite",
            ]
            .contains(&rule.kind.as_str())
            {
                let mut r = json!({});
                if rule.kind == "geosite" {
                    r["rule_set"] = json!([format!("geosite-{}", rule.value)]);
                } else {
                    r[&rule.kind] = json!([rule.value]);
                }
                if rule.action == "block" {
                    r["action"] = json!("reject");
                } else {
                    r["action"] = json!("route");
                    r["server"] = json!(if rule.action == "direct" {
                        "direct-dns"
                    } else {
                        "selected-dns"
                    });
                }
                rules.push(r);
            }
        }
    }
    let final_dns = if settings.advanced.routing_mode == "direct"
        || (settings.advanced.routing_mode == "rules"
            && settings.advanced.default_route == "direct")
    {
        "direct-dns"
    } else {
        "selected-dns"
    };
    Ok(
        json!({"servers":servers,"rules":rules,"final":final_dns,"strategy":settings.advanced.dns_strategy,"disable_cache":n.dns_disable_cache}),
    )
}
fn dns_server(address: &str, tag: &str, detour: &str) -> Result<Value, &'static str> {
    if let Ok(ip) = address.parse::<std::net::IpAddr>() {
        return Ok(json!({"type":"udp","tag":tag,"server":ip.to_string(),"detour":detour}));
    }
    let url = url::Url::parse(address).map_err(|_| "invalid_dns")?;
    if !["https", "tls", "tcp", "udp"].contains(&url.scheme())
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || url.query().is_some()
        || (url.scheme() != "https" && !["", "/"].contains(&url.path()))
    {
        return Err("invalid_dns");
    }
    let host = url.host_str().unwrap().trim_matches(['[', ']']);
    let mut server = json!({"type":url.scheme(),"tag":tag,"server":host,"detour":detour});
    if let Some(port) = url.port() {
        if port == 0 {
            return Err("invalid_dns");
        }
        server["server_port"] = json!(port);
    }
    if host.parse::<std::net::IpAddr>().is_err() {
        server["domain_resolver"] = json!("bootstrap-dns");
    }
    if url.scheme() == "https" {
        server["path"] = json!(if url.path().is_empty() || url.path() == "/" {
            "/dns-query"
        } else {
            url.path()
        });
    }
    if ["https", "tls"].contains(&url.scheme()) {
        server["tls"] = json!({"enabled":true,"server_name":host});
    }
    Ok(server)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn profile_checks_are_opt_in_and_keep_the_saved_interval() {
        let legacy: Network = serde_json::from_str(r#"{"test_timeout_secs":15}"#).unwrap();
        assert_eq!(legacy.auto_check_minutes, 0);
        for minutes in [0, 5, 15, 30, 60] {
            let mut s = crate::storage::Settings::default();
            s.advanced.network.auto_check_minutes = minutes;
            assert!(s.validate().is_ok());
            let stored = serde_json::to_value(&s).unwrap();
            let loaded: crate::storage::Settings = serde_json::from_value(stored).unwrap();
            assert_eq!(loaded.advanced.network.auto_check_minutes, minutes);
        }
        for minutes in [1, 10, 61, u16::MAX] {
            let n = Network {
                auto_check_minutes: minutes,
                ..Network::default()
            };
            assert_eq!(n.validate(), Err("invalid_auto_check_interval"));
        }
    }

    #[test]
    fn migrates_and_rejects_invalid_values() {
        let mut n: Network = serde_json::from_str("{}").unwrap();
        assert!(n.validate().is_ok());
        assert!(!n.custom_dns());
        n.dns_direct = "8.8.8.8".into();
        assert!(n.custom_dns());
        n.dns_remote = "https://dns.example/dns-query".into();
        assert!(n.validate().is_ok());
        n.dns_remote = "http://dns.example/".into();
        assert!(n.validate().is_err());
        n = Network::default();
        n.dns_bootstrap = "9.9.9.9".into();
        assert!(n.custom_dns());
        n.tun_mtu = 800;
        assert!(n.validate().is_err());
    }
    #[test]
    fn lan_requires_credentials_and_a_separate_port() {
        let mut s = crate::storage::Settings::default();
        s.advanced.network.lan_enabled = true;
        assert_eq!(s.validate(), Err("invalid_lan_proxy"));
        s.advanced.network.lan_username = "device".into();
        s.advanced.network.lan_password = "test-password".into();
        assert!(s.validate().is_ok());
        s.advanced.network.lan_port = s.proxy_port;
        assert_eq!(s.validate(), Err("invalid_lan_proxy"));
        s.advanced.network.lan_port = 10809;
        s.advanced.network.lan_username = "bad:name".into();
        assert_eq!(s.validate(), Err("invalid_lan_proxy"));
    }
    #[test]
    fn dns_and_proxy_controls_change_generated_configuration() {
        let mut s = crate::storage::Settings::default();
        let n = &mut s.advanced.network;
        n.dns_remote = "https://dns.example/dns-query".into();
        n.dns_hosts = "service.test 192.0.2.1 ::1".into();
        n.dns_block_https = true;
        n.proxy_bypass = "*.example;127.*;<local>".into();
        n.proxy_bypass_local = false;
        assert_eq!(n.proxy_exclusions(), "*.example;127.*");
        let c = dns(&s, "tunnel", "transport").unwrap();
        assert_eq!(c["servers"][2]["domain_resolver"], "bootstrap-dns");
        assert_eq!(c["servers"][2]["detour"], "tunnel");
        assert_eq!(
            c["servers"][3]["predefined"]["service.test"][0],
            "192.0.2.1"
        );
        assert_eq!(c["rules"][1]["action"], "reject");
    }
}
