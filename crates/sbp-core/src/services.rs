//! Opt-in Android service routing. No direct connection is implicit.
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

pub const BUILTINS: [&str; 8] = [
    "telegram",
    "telegram_calls",
    "discord",
    "discord_voice",
    "youtube",
    "chatgpt",
    "instagram",
    "spotify",
];

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct Services {
    pub rules: Vec<ServiceRule>,
    pub apps: Vec<String>,
    pub app_mode: String,
    pub remember_wifi: bool,
}
impl Default for Services {
    fn default() -> Self {
        Self {
            rules: vec![],
            apps: vec![],
            app_mode: "all".into(),
            remember_wifi: false,
        }
    }
}
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct ServiceRule {
    pub id: String,
    pub domain: String,
    pub mode: String,
    pub target: String,
}
impl ServiceRule {
    pub fn suffixes(&self) -> Vec<&str> {
        match self.id.as_str() {
            "telegram" | "telegram_calls" => vec![
                "telegram.org",
                "t.me",
                "telegram.me",
                "telegram.dog",
                "telesco.pe",
                "tdesktop.com",
                "telegram-cdn.org",
            ],
            "discord_voice" => vec!["discord.media", "discord.gg", "discord.com"],
            "discord" => vec![
                "discord.com",
                "discordapp.com",
                "discordapp.net",
                "discord.gg",
                "discord.media",
                "discordcdn.com",
                "discordstatus.com",
                "dis.gd",
                "discord.co",
            ],
            "youtube" => vec![
                "youtube.com",
                "youtu.be",
                "youtube-nocookie.com",
                "googlevideo.com",
                "ytimg.com",
                "youtubei.googleapis.com",
                "youtube.googleapis.com",
                "yt3.ggpht.com",
                "yt4.ggpht.com",
            ],
            "chatgpt" => vec![
                "chatgpt.com",
                "openai.com",
                "oaistatic.com",
                "oaiusercontent.com",
            ],
            "instagram" => vec!["instagram.com", "cdninstagram.com", "ig.me"],
            "spotify" => vec![
                "spotify.com",
                "scdn.co",
                "spotifycdn.com",
                "spotifycdn.net",
                "spotify.net",
                "spotify.link",
                "spotify.design",
            ],
            _ => vec![self.domain.as_str()],
        }
    }
    pub fn voice(&self) -> bool {
        matches!(self.id.as_str(), "discord_voice" | "telegram_calls")
    }
}
fn valid_domain(host: &str) -> bool {
    host.len() <= 253
        && host.contains('.')
        && host
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'-'))
        && host.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
        })
        && host
            .rsplit('.')
            .next()
            .is_some_and(|label| label.len() >= 2 && label.as_bytes()[0].is_ascii_alphabetic())
        && ![".internal", ".lan", ".local", ".localhost", ".home.arpa"]
            .iter()
            .any(|s| host.ends_with(s))
        && matches!(url::Host::parse(host), Ok(url::Host::Domain(_)))
}
impl Services {
    pub fn validate(&self) -> Result<(), &'static str> {
        if self.rules.len() > 40 {
            return Err("invalid_service_rule");
        }
        let mut ids = BTreeSet::new();
        let mut domains = BTreeSet::new();
        for r in &self.rules {
            let custom = r.id.strip_prefix("site_").is_some_and(|s| {
                !s.is_empty()
                    && s.len() <= 32
                    && s.bytes()
                        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
            });
            let valid = if custom {
                valid_domain(&r.domain) && domains.insert(&r.domain)
            } else {
                BUILTINS.contains(&r.id.as_str()) && r.domain.is_empty()
            };
            if !valid
                || !ids.insert(&r.id)
                || !matches!(
                    r.mode.as_str(),
                    "auto" | "direct" | "proxy" | "block" | "profile" | "byedpi"
                )
                || (r.voice() && r.mode == "byedpi")
            {
                return Err("invalid_service_rule");
            }
            if r.mode == "profile"
                && (r.target.is_empty()
                    || r.target.len() > 256
                    || r.target.chars().any(char::is_control)
                    || matches!(r.target.as_str(), "direct" | "proxy"))
            {
                return Err("invalid_service_target");
            }
        }
        let mut apps = BTreeSet::new();
        if !matches!(self.app_mode.as_str(), "all" | "include" | "exclude")
            || self.apps.len() > 512
            || (self.app_mode == "include" && self.apps.is_empty())
            || self.apps.iter().any(|a| {
                a.is_empty()
                    || a.len() > 255
                    || a == "app.sbp.client"
                    || !apps.insert(a)
                    || a.split('.').any(|p| {
                        p.is_empty() || !p.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
                    })
            })
        {
            return Err("invalid_service_app");
        }
        Ok(())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn opt_in_and_legacy() {
        let old: Services = serde_json::from_str("{}").unwrap();
        assert_eq!(old, Services::default());
        let mut config = old;
        for id in BUILTINS {
            config.rules.push(ServiceRule {
                id: id.into(),
                mode: "auto".into(),
                ..Default::default()
            })
        }
        assert!(config.validate().is_ok());
        config.rules.push(config.rules[0].clone());
        assert_eq!(config.validate(), Err("invalid_service_rule"));
    }
    #[test]
    fn disallow_local_targets_and_invalid_packages() {
        for d in [
            "host",
            "127.0.0.1",
            "169.254.169.254",
            "user:pw@example.com",
            "host.local",
            "foo..ru",
            "x/",
            "host.internal",
            "[::1]",
            "x.test#foo",
            "a.0xff",
        ] {
            assert!(!valid_domain(d), "{d}")
        }
        assert!(valid_domain("my-site.example.com"));
        let mut s = Services {
            app_mode: "include".into(),
            ..Default::default()
        };
        assert!(s.validate().is_err());
        s.apps.push("org.telegram.messenger".into());
        assert!(s.validate().is_ok());
        s.apps.push("app.sbp.client".into());
        assert_eq!(s.validate(), Err("invalid_service_app"));
    }
}
