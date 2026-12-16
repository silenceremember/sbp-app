//! Optional Windows split routing. The default of every selector is the
//! selected profile. Neither a running process nor an old result enables it.
use crate::{connections::Controller, diagnostics::Details};
use sbp_core::{route_policy::Compiled, storage::Settings};
use serde_json::json;
use std::{path::Path, time::Duration};
use tokio::time::{Instant, sleep};

#[path = "zapret_domains.rs"]
mod domains;
pub use domains::{parse_domains, set_rules_dir_provider};

pub const DISCORD_DOMAINS: &[&str] = &[
    "discord.com",
    "discord.gg",
    "discordapp.com",
    "discordapp.net",
    "discord.media",
    "discordcdn.com",
    "discordstatus.com",
];
pub const YOUTUBE_DOMAINS: &[&str] = &[
    "youtube.com",
    "youtu.be",
    "youtube-nocookie.com",
    "googlevideo.com",
    "ytimg.com",
    "youtubei.googleapis.com",
    "youtube.googleapis.com",
    "yt3.ggpht.com",
];

pub fn running() -> bool {
    crate::windows_conflicts::running(&["winws.exe", "winws2.exe"])
}

/// Before an optional automatic connection, respect another client's proxy.
pub fn external_proxy_active() -> bool {
    crate::system_proxy::external_proxy_active()
}

/// Probe the same service and content hosts before starting a system-wide
/// fallback. A network outage by itself must not trigger an elevation prompt.
pub async fn direct_failed(discord: bool, youtube: bool) -> bool {
    let Ok(client) = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(5))
        .build()
    else {
        return false;
    };
    async fn ok(c: &reqwest::Client, url: &str, status: u16, mime: &str) -> bool {
        c.get(url).send().await.is_ok_and(|r| {
            r.status().as_u16() == status
                && (mime.is_empty()
                    || r.headers()
                        .get("content-type")
                        .and_then(|v| v.to_str().ok())
                        .and_then(|v| v.split(';').next())
                        == Some(mime))
        })
    }
    let (a, b) = tokio::join!(
        async {
            if !discord {
                return true;
            }
            let (api, cdn) = tokio::join!(
                ok(
                    &client,
                    "https://discord.com/api/v10/gateway",
                    200,
                    "application/json"
                ),
                ok(
                    &client,
                    "https://cdn.discordapp.com/embed/avatars/0.png",
                    200,
                    "image/png"
                )
            );
            api && cdn
        },
        async {
            if !youtube {
                return true;
            }
            let (site, cdn) = tokio::join!(
                ok(&client, "https://www.youtube.com/generate_204", 204, ""),
                ok(
                    &client,
                    "https://redirector.googlevideo.com/generate_204",
                    204,
                    ""
                )
            );
            site && cdn
        }
    );
    !(a && b) && ok(&client, "https://cp.cloudflare.com/generate_204", 204, "").await
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Service {
    Discord,
    YouTube,
}

impl Service {
    fn tag(self) -> &'static str {
        match self {
            Self::Discord => "sbp-zapret-discord",
            Self::YouTube => "sbp-zapret-youtube",
        }
    }

    fn domains(self, dir: Option<&Path>) -> Result<Vec<String>, &'static str> {
        let (file, defaults) = match self {
            Self::Discord => ("Discord.txt", DISCORD_DOMAINS),
            Self::YouTube => ("YouTube.txt", YOUTUBE_DOMAINS),
        };
        match dir {
            Some(dir) => domains::read(dir, file),
            None => Ok(defaults.iter().map(|name| (*name).to_owned()).collect()),
        }
    }

    fn event(self, direct: bool) -> &'static str {
        match (self, direct) {
            (Self::Discord, true) => "zapret_discord_direct",
            (Self::Discord, false) => "zapret_discord_proxy",
            (Self::YouTube, true) => "zapret_youtube_direct",
            (Self::YouTube, false) => "zapret_youtube_proxy",
        }
    }
}

fn services(settings: &Settings) -> impl Iterator<Item = Service> {
    let a = &settings.advanced;
    let enabled = a.routing_mode == "rules"
        && a.default_route == "proxy"
        && (settings.connection_mode != "vpn" || a.network.sniff);
    [
        (enabled && a.zapret.discord).then_some(Service::Discord),
        (enabled && a.zapret.youtube).then_some(Service::YouTube),
    ]
    .into_iter()
    .flatten()
}

fn tags(tun: bool) -> (&'static str, &'static str) {
    if tun {
        ("tunnel", "transport")
    } else {
        ("proxy", "direct")
    }
}

pub(super) fn append_routes(settings: &Settings, compiled: &mut Compiled) {
    if services(settings).next().is_some() {
        append_routes_from(settings, compiled, domains::rules_dir().as_deref());
    }
}

fn append_routes_from(settings: &Settings, compiled: &mut Compiled, dir: Option<&Path>) {
    let (profile, direct) = tags(settings.connection_mode == "vpn");
    // User, subscription, LAN and block rules have already been compiled.
    // Never exclude an entire process, a shared CDN prefix or a generic UDP port.
    for service in services(settings) {
        let domains = match service.domains(dir) {
            Ok(domains) => domains,
            Err(error) => {
                // A missing file must not create a port-only rule or silently
                // restore an exception the user removed.
                Details::default().warn(error);
                continue;
            }
        };
        let tag = service.tag();
        compiled.rules.push(json!({
            "domain_suffix": domains, "port": [80,443],
            "action": "route", "outbound": tag,
        }));
        compiled.outbounds.push(json!({
            "type": "selector", "tag": tag, "default": profile,
            // A stale YouTube HTTP/2 or QUIC session can outlive a change of
            // egress. Only invalidate flows attached to this service selector.
            "outbounds": [profile, direct],
            "interrupt_exist_connections": matches!(service, Service::YouTube),
        }));
    }
}

// Keep the exact selector set used to build this connection. The user can
// edit a file while a Windows consent prompt or connection probe is open.
pub(super) fn selectors(policy: &Compiled) -> Vec<Service> {
    [Service::Discord, Service::YouTube]
        .into_iter()
        .filter(|s| policy.outbounds.iter().any(|out| out["tag"] == s.tag()))
        .collect()
}

pub(super) fn handoff_key(mut key: String, policy: &Compiled) -> String {
    for rule in &policy.rules {
        if [Service::Discord, Service::YouTube]
            .iter()
            .any(|s| rule["outbound"] == s.tag())
        {
            key.push_str(&rule.to_string());
        }
    }
    key
}

struct Router {
    client: reqwest::Client,
    controller: Controller,
    tun: bool,
}

impl Router {
    fn new(controller: Controller, tun: bool) -> Result<Self, reqwest::Error> {
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(3))
            .timeout(Duration::from_secs(5))
            .pool_max_idle_per_host(0)
            .build()?;
        Ok(Self {
            client,
            controller,
            tun,
        })
    }

    fn api(&self, method: reqwest::Method, path: &str) -> reqwest::RequestBuilder {
        self.client
            .request(
                method,
                format!("http://127.0.0.1:{}/proxies/{path}", self.controller.port),
            )
            .bearer_auth(&self.controller.secret)
    }

    async fn switch(&self, service: Service, direct: bool) -> bool {
        let (profile, local) = tags(self.tun);
        let body = json!({"name": if direct { local } else { profile }});
        self.api(reqwest::Method::PUT, service.tag())
            .header("Content-Type", "application/json")
            .body(body.to_string())
            .timeout(Duration::from_secs(2))
            .send()
            .await
            .is_ok_and(|r| r.status().is_success())
    }

    // Test the actual sing-box direct outbound too: the system and router
    // resolvers can return different CDN edges. A no_proxy request alone
    // cannot establish this and does not bypass a TUN.
    async fn direct_tls(&self, url: &str) -> bool {
        let path = format!("{}/delay", tags(self.tun).1);
        let Ok(response) = self
            .api(reqwest::Method::GET, &path)
            .query(&[("url", url), ("timeout", "4000")])
            .send()
            .await
        else {
            return false;
        };
        if !response.status().is_success() {
            return false;
        }
        let Ok(data) = response.bytes().await else {
            return false;
        };
        serde_json::from_slice::<serde_json::Value>(&data).is_ok_and(|v| v["delay"].is_number())
    }

    async fn test_url(&self, url: &str, status: u16, content_type: &str) -> bool {
        let (tls, response) = tokio::join!(self.direct_tls(url), self.client.get(url).send());
        let Ok(response) = response else { return false };
        tls && response.status().as_u16() == status
            && (content_type.is_empty()
                || response
                    .headers()
                    .get("content-type")
                    .and_then(|v| v.to_str().ok())
                    .is_some_and(|value| value.split(';').next() == Some(content_type)))
    }

    async fn reachable(&self, service: Service) -> bool {
        let (api, cdn) = match service {
            Service::Discord => tokio::join!(
                self.test_url(
                    "https://discord.com/api/v10/gateway",
                    200,
                    "application/json"
                ),
                self.test_url(
                    "https://cdn.discordapp.com/embed/avatars/0.png",
                    200,
                    "image/png"
                ),
            ),
            Service::YouTube => tokio::join!(
                self.test_url("https://www.youtube.com/generate_204", 204, ""),
                self.test_url("https://redirector.googlevideo.com/generate_204", 204, ""),
            ),
        };
        api && cdn
    }

    async fn video_in_progress(&self) -> bool {
        // When the profile is already playing a video, keep that exit until
        // the media connections close. Never postpone a fallback to the VPN.
        let Ok(rows) = self.controller.snapshot().await else {
            return true;
        };
        rows.iter().any(|row| {
            let host = row.host.trim_end_matches('.').to_ascii_lowercase();
            row.rule_id.is_empty()
                && row.download > 0
                && host.ends_with(".googlevideo.com")
                && host != "redirector.googlevideo.com"
        })
    }

    async fn track(&self, service: Service) {
        let mut active = None;
        let mut next = Instant::now();
        let mut failed = false;
        let mut was_running = false;
        loop {
            let present = running();
            if !present || Instant::now() >= next {
                let mut direct = present && self.reachable(service).await && running();
                if direct && active != Some(true) {
                    // A single lucky connection with unstable filtering is
                    // insufficient. Leave the service on its profile meanwhile.
                    sleep(Duration::from_millis(450)).await;
                    direct = running() && self.reachable(service).await && running();
                    if direct
                        && matches!(service, Service::YouTube)
                        && self.video_in_progress().await
                    {
                        next = Instant::now() + Duration::from_secs(15);
                        sleep(Duration::from_secs(3)).await;
                        continue;
                    }
                }
                if active != Some(direct) || (present && !was_running) {
                    if !self.switch(service, direct).await {
                        if !failed {
                            Details::default().warn("zapret_control_failed");
                        }
                        failed = true;
                        active = None;
                        sleep(Duration::from_secs(2)).await;
                        continue;
                    }
                    if active.is_some() || present {
                        Details::default().info(service.event(direct));
                    }
                    active = Some(direct);
                    failed = false;
                }
                was_running = present;
                next = Instant::now()
                    + Duration::from_secs(if !present {
                        0
                    } else if direct {
                        30
                    } else {
                        15
                    });
            }
            sleep(Duration::from_secs(3)).await;
        }
    }
}

pub(super) struct Watch(Vec<tokio::task::JoinHandle<()>>);
impl Drop for Watch {
    fn drop(&mut self) {
        for task in &self.0 {
            task.abort();
        }
    }
}

pub(super) fn watch(settings: &Settings, controller: Option<Controller>) -> Option<Watch> {
    let controller = controller?;
    let selected = controller.zapret_services.clone();
    if selected.is_empty() {
        return None;
    }
    let router = match Router::new(controller, settings.connection_mode == "vpn") {
        Ok(r) => std::sync::Arc::new(r),
        Err(_) => {
            Details::default().warn("zapret_control_failed");
            return None;
        }
    };
    if !running() {
        Details::default().info("zapret_waiting");
    }
    Some(Watch(
        selected
            .into_iter()
            .map(|service| {
                let router = router.clone();
                tokio::spawn(async move { router.track(service).await })
            })
            .collect(),
    ))
}

#[cfg(test)]
#[path = "zapret_tests.rs"]
mod tests;
