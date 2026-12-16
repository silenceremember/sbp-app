//! Private, memory-only connection history. This does not feed diagnostics,
//! persistent logging or reports. Destinations come only from the frontend.
use sbp_core::route_policy::RuleInfo;
use serde::Serialize;
use std::{
    collections::{BTreeMap, HashMap, VecDeque},
    io,
    sync::{Arc, Mutex, Weak},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

const CAPACITY: usize = 500;

#[derive(Clone, Serialize)]
pub struct TrafficEvent {
    pub seq: u64,
    pub at_ms: u64,
    pub protocol: &'static str,
    pub host: String,
    pub port: u16,
    pub route: &'static str,
    pub rule: String,
    pub target: String,
    pub state: &'static str,
    pub reason: &'static str,
}

#[derive(Default)]
struct Buffer {
    seq: u64,
    entries: VecDeque<TrafficEvent>,
}

#[derive(Clone, Default)]
pub(super) struct Journal(Arc<Mutex<Buffer>>);

impl Journal {
    pub fn events(&self, after: u64) -> Vec<TrafficEvent> {
        let b = self.0.lock().unwrap();
        b.entries
            .iter()
            .filter(|e| e.seq > after)
            .cloned()
            .collect()
    }

    pub fn clear(&self) {
        self.0.lock().unwrap().entries.clear();
    }

    fn push(&self, mut event: TrafficEvent) {
        let mut b = self.0.lock().unwrap();
        b.seq += 1;
        event.seq = b.seq;
        event.at_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        if b.entries.len() == CAPACITY {
            b.entries.pop_front();
        }
        b.entries.push_back(event);
    }
}

struct Flow {
    journal: Option<Journal>,
    event: TrafficEvent,
    answered: bool,
    reported: bool,
    failed: bool,
    watching: bool,
    report_route: bool,
}

impl Flow {
    fn publish(&mut self, state: &'static str, reason: &'static str) {
        if self.failed || (self.reported && !matches!(state, "failed" | "closed")) {
            return;
        }
        self.failed = state == "failed";
        self.reported = true;
        self.event.state = state;
        self.event.reason = reason;
        if let Some(log) = &self.journal {
            log.push(self.event.clone());
        }
    }

    fn report(&mut self) {
        if self.answered {
            self.publish("connected", "");
        } else if self.event.route != "unknown" {
            self.publish("routed", "");
        }
    }
}

#[derive(Clone)]
pub(super) struct Trace(Arc<Mutex<Flow>>);

impl Trace {
    pub fn new(journal: Option<Journal>) -> Self {
        Self(Arc::new(Mutex::new(Flow {
            journal,
            event: TrafficEvent {
                seq: 0,
                at_ms: 0,
                protocol: "TCP",
                host: String::new(),
                port: 0,
                route: "unknown",
                rule: String::new(),
                target: String::new(),
                state: "",
                reason: "",
            },
            answered: false,
            reported: false,
            failed: false,
            watching: false,
            report_route: false,
        })))
    }

    pub fn protocol(&self, protocol: &'static str) {
        self.0.lock().unwrap().event.protocol = protocol;
    }

    // SOCKS domain fields are arbitrary bytes. Never let a URI, userinfo,
    // embedded newline, path or query through as a hostname.
    pub fn destination(&self, address: &[u8]) {
        let (host, port) = match address {
            [3, n, data @ ..] if data.len() == *n as usize + 2 => {
                let (name, port) = data.split_at(*n as usize);
                let host = if name.len() <= 253
                    && name
                        .iter()
                        .all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(c))
                {
                    String::from_utf8_lossy(name).to_ascii_lowercase()
                } else {
                    String::new()
                };
                (host, u16::from_be_bytes([port[0], port[1]]))
            }
            _ => match crate::proxy::socket_address(address) {
                Ok(addr) => (addr.ip().to_string(), addr.port()),
                Err(_) => return,
            },
        };
        let mut flow = self.0.lock().unwrap();
        flow.event.host = host;
        flow.event.port = port;
    }

    pub fn answered(&self) {
        let mut flow = self.0.lock().unwrap();
        flow.answered = true;
        if !flow.watching || flow.event.route != "unknown" {
            flow.report();
        }
    }

    pub fn report(&self) {
        let mut flow = self.0.lock().unwrap();
        flow.report_route = true;
        flow.report();
    }

    pub fn fail(&self, reason: &'static str) {
        self.0.lock().unwrap().publish("failed", reason);
    }

    pub fn interrupted(&self) {
        let mut flow = self.0.lock().unwrap();
        if flow.event.port != 0 && !flow.answered {
            flow.publish("closed", "Прокси остановлен или переключён");
        }
    }

    pub async fn finish(&self, result: io::Result<()>) {
        // The router can report a refusal just after closing the SOCKS socket.
        // Give its pipe a chance to deliver that reason, after releasing both
        // sockets. Never delay a handshake or forwarding for telemetry.
        let settle = {
            let flow = self.0.lock().unwrap();
            flow.watching && !flow.failed && (!flow.reported || result.is_err())
        };
        if settle {
            tokio::time::sleep(Duration::from_millis(35)).await;
        }
        let mut flow = self.0.lock().unwrap();
        if let Err(e) = result {
            let reason = match e.kind() {
                io::ErrorKind::TimedOut => "Истекло время установки соединения",
                io::ErrorKind::PermissionDenied => "Ошибка авторизации прокси",
                io::ErrorKind::ConnectionRefused => "Движок отклонил соединение",
                io::ErrorKind::InvalidData => "Некорректный запрос или ответ прокси",
                io::ErrorKind::BrokenPipe
                | io::ErrorKind::ConnectionReset
                | io::ErrorKind::ConnectionAborted => "Соединение прервано",
                io::ErrorKind::UnexpectedEof if flow.event.port == 0 => return,
                io::ErrorKind::UnexpectedEof => "Движок закрыл соединение при установке",
                _ => "Ошибка соединения с прокси",
            };
            flow.publish("failed", reason);
        } else if !flow.answered && flow.event.protocol != "UDP" {
            flow.publish("closed", "Соединение закрылось до получения ответа");
        } else {
            flow.report();
        }
    }
}

type Pending = Weak<Mutex<Flow>>;

/// One registry per generated sing-box router. The OS assigns a unique local
/// TCP port for each SOCKS session to that router. A destination alone is
/// ambiguous (parallel requests, sniffing, DNS, policy changes).
#[derive(Clone, Default)]
pub(super) struct Registry(Arc<Mutex<HashMap<u16, Pending>>>);

impl Registry {
    pub fn register(&self, port: u16, trace: &Trace) {
        trace.0.lock().unwrap().watching = true;
        let mut pending = self.0.lock().unwrap();
        if pending.len() >= 512 {
            pending.retain(|_, flow| flow.strong_count() != 0);
        }
        pending.insert(port, Arc::downgrade(&trace.0));
    }
}

/// Parse only the generated router's structured prefixes. No line, inbound
/// username, sniffed name, raw error or log-supplied address is ever exported.
pub(super) struct Router {
    pub registry: Registry,
    labels: BTreeMap<String, RuleInfo>,
    primary: String,
    ports: HashMap<u32, u16>,
    active: HashMap<u32, Pending>,
}

impl Router {
    pub fn new(labels: BTreeMap<String, RuleInfo>, primary: String) -> Self {
        Self {
            registry: Registry::default(),
            labels,
            primary,
            ports: HashMap::new(),
            active: HashMap::new(),
        }
    }

    pub fn observe(&mut self, line: &str) {
        // sing-box 1.14, --disable-color: LEVEL[seconds] [id duration] tag: ...
        let Some((prefix, rest)) = line.split_once("] [") else {
            return;
        };
        let Some((id, rest)) = rest.split_once(' ') else {
            return;
        };
        let Ok(id) = id.parse::<u32>() else { return };
        let Some((_, msg)) = rest.split_once("] ") else {
            return;
        };
        if let Some(inbound) = msg.strip_prefix("inbound/socks[local]: ") {
            if let Some(port) = inbound
                .strip_prefix("inbound connection from 127.0.0.1:")
                .and_then(|v| v.parse::<u16>().ok())
            {
                self.active.remove(&id);
                if self.ports.len() >= 1024 {
                    self.ports.clear();
                }
                self.ports.insert(id, port);
            } else if inbound.starts_with('[')
                && (inbound.contains("] inbound connection to ")
                    || inbound.contains("] inbound packet connection"))
                && let Some(port) = self.ports.remove(&id)
                && let Some(flow) = self.registry.0.lock().unwrap().remove(&port)
            {
                if self.active.len() >= 512 {
                    self.active.retain(|_, flow| flow.strong_count() != 0);
                }
                self.active.insert(id, flow);
            }
            return;
        }
        let Some(record) = self.active.get(&id).and_then(Weak::upgrade) else {
            return;
        };
        let mut flow = record.lock().unwrap();
        if msg.starts_with("router: match[") && msg.ends_with(" => reject") {
            flow.event.route = "block";
            flow.publish("failed", "Заблокировано правилом маршрутизации");
        } else if msg.starts_with("router: connection closed: lookup ")
            && msg.contains(": rejected")
        {
            // A DNS policy rejection during resolve can end the connection
            // before a transport rule is evaluated. A single rejected query
            // (e.g. HTTPS RR) is not sufficient evidence of a blocked flow.
            flow.event.route = "block";
            flow.publish("failed", "Заблокировано правилом DNS");
        } else if prefix.starts_with("ERROR[")
            && (msg.starts_with("connection: ") || msg.starts_with("router: "))
        {
            flow.publish("failed", error_reason(msg));
        } else if let Some(rest) = msg.strip_prefix("outbound/")
            && let Some((kind, rest)) = rest.split_once('[')
            && let Some((tag, destination)) = rest.split_once("]: outbound ")
        {
            // DNS detours may share a log ID. Accept only the application's
            // network and destination port, never a DNS subrequest.
            if flow.event.protocol == "UDP" {
                if !destination.starts_with("packet connection") {
                    return;
                }
            } else if !destination.starts_with("connection to ")
                || !destination
                    .rsplit_once(':')
                    .is_some_and(|(_, p)| p.parse() == Ok(flow.event.port))
            {
                return;
            }
            let label = self.labels.get(tag);
            let action = label.map_or(tag, |rule| rule.action.as_str());
            flow.event.route = match (kind, action) {
                ("socks", "byedpi") if label.is_some() => "byedpi",
                ("socks", "proxy") if self.primary == "sbp.android.local" => "direct",
                ("socks", "proxy") => "proxy",
                ("direct", "direct") => "direct",
                ("socks", "profile") if label.is_some() => "profile",
                _ => return,
            };
            flow.event.rule = match label {
                Some(rule)
                    if rule
                        .name
                        .chars()
                        .all(|c| c.is_alphanumeric() || " ,.-_()[]#".contains(c)) =>
                {
                    rule.name.clone()
                }
                Some(_) => "Правило маршрутизации".into(),
                None => "По умолчанию".into(),
            };
            let target = match (action, label) {
                ("profile", Some(rule)) => rule.target.as_str(),
                ("proxy", _) if flow.event.route == "proxy" => self.primary.as_str(),
                _ => "",
            };
            if target.len() <= 100
                && target
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"-_".contains(&c))
            {
                flow.event.target = target.into();
            }
            if flow.answered || flow.report_route {
                flow.report();
            }
        }
    }
}

fn error_reason(msg: &str) -> &'static str {
    let msg = msg.to_ascii_lowercase();
    if msg.contains("lookup ") || msg.contains("dns:") || msg.contains("no such host") {
        "DNS не смог определить адрес"
    } else if msg.contains("timeout")
        || msg.contains("timed out")
        || msg.contains("deadline exceeded")
    {
        "Движок не дождался ответа"
    } else if msg.contains("refused") || msg.contains("rejected, code=5") {
        "В подключении отказано"
    } else if msg.contains("unreachable") || msg.contains("no route") {
        "Сеть или узел недоступны"
    } else if msg.contains("reset") || msg.contains("forcibly closed") {
        "Соединение сброшено во время передачи"
    } else if msg.starts_with("connection: connection upload") {
        "Ошибка передачи данных к адресату"
    } else if msg.starts_with("connection: connection download") {
        "Ошибка получения данных от адресата"
    } else {
        "Движок не смог установить соединение"
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::proxy::domain_address;

    fn attach(router: &mut Router, journal: &Journal, port: u16, id: u32) -> Trace {
        let trace = Trace::new(Some(journal.clone()));
        trace.protocol("CONNECT");
        trace.destination(&domain_address("private.example", 443).unwrap());
        router.observe(&format!(
            "INFO[0001] [{id} 0ms] inbound/socks[local]: inbound connection from 127.0.0.1:{port}"
        ));
        router.registry.register(port, &trace);
        router.observe(&format!("INFO[0001] [{id} 1ms] inbound/socks[local]: [secret-username] inbound connection to private.example:443"));
        trace
    }

    #[test]
    fn local_service_routes_show_byedpi_and_direct_instead_of_a_vpn_server() {
        let journal = Journal::default();
        let label = RuleInfo {
            id: "youtube".into(),
            name: "youtube".into(),
            action: "byedpi".into(),
            target: String::new(),
        };
        let mut router = Router::new(
            BTreeMap::from([("sbpm-youtube-byedpi".into(), label)]),
            "sbp.android.local".into(),
        );
        let local = attach(&mut router, &journal, 50100, 13);
        let direct = attach(&mut router, &journal, 50101, 42);
        router.observe("INFO[0001] [13 3ms] outbound/socks[sbpm-youtube-byedpi]: outbound connection to private.example:443");
        router.observe(
            "INFO[0001] [42 3ms] outbound/socks[proxy]: outbound connection to private.example:443",
        );
        local.answered();
        direct.answered();
        let entries = journal.events(0);
        assert_eq!(entries[0].route, "byedpi");
        assert_eq!(entries[1].route, "direct");
        assert!(entries.iter().all(|e| e.target.is_empty()));
    }

    #[test]
    fn concurrent_connections_to_one_host_use_observed_tags_not_rules_or_dns() {
        let journal = Journal::default();
        let label = RuleInfo {
            id: "rule-b".into(),
            name: "Работа".into(),
            action: "profile".into(),
            target: "backup".into(),
        };
        let mut router = Router::new(
            BTreeMap::from([("sbp-rule-2".into(), label)]),
            "primary".into(),
        );
        let direct = attach(&mut router, &journal, 50100, 13);
        let primary = attach(&mut router, &journal, 50101, 42);
        let pinned = attach(&mut router, &journal, 50102, 72);
        router.observe("INFO[0001] [42 2ms] outbound/direct[sbp-dns-direct]: outbound connection to resolver.test:443");
        router.observe("DEBUG[0001] [13 2ms] router: match[4] port=443 => route(sbp-rule-2)");
        primary.answered();
        direct.answered();
        assert!(journal.events(0).is_empty());
        router.observe(
            "INFO[0001] [13 3ms] outbound/direct[direct]: outbound connection to 192.0.2.3:443",
        );
        router.observe(
            "INFO[0001] [42 3ms] outbound/socks[proxy]: outbound connection to private.example:443",
        );
        router.observe("INFO[0001] [72 3ms] outbound/socks[sbp-rule-2]: outbound connection to private.example:443");
        pinned.answered();
        pinned.report();
        let entries = journal.events(0);
        assert_eq!(entries.len(), 3);
        assert!(
            entries
                .iter()
                .all(|e| e.state == "connected" && e.host == "private.example" && e.port == 443)
        );
        assert_eq!(entries[0].route, "direct");
        assert!(entries[0].target.is_empty());
        assert_eq!(entries[1].route, "proxy");
        assert_eq!(entries[1].target, "primary");
        assert_eq!(entries[2].route, "profile");
        assert_eq!(entries[2].target, "backup");
        assert_eq!(entries[2].rule, "Работа");
        assert_eq!(journal.events(entries[1].seq).len(), 1);
        assert!(
            !serde_json::to_string(&entries)
                .unwrap()
                .contains("secret-username")
        );
    }

    #[tokio::test]
    async fn refusal_and_late_error_do_not_leak_into_reports() {
        let journal = Journal::default();
        let mut router = Router::new(BTreeMap::new(), "primary".into());
        let blocked = attach(&mut router, &journal, 50101, 45);
        router.observe("DEBUG[0001] [45 4ms] router: match[2] port=443 => reject");
        blocked.finish(Ok(())).await;
        let stream = attach(&mut router, &journal, 50102, 52);
        router.observe(
            "INFO[0001] [52 4ms] outbound/socks[proxy]: outbound connection to private.example:443",
        );
        stream.answered();
        router.observe("ERROR[0001] [52 1.0s] connection: connection download closed: connection reset https://other.example/secret?token=secret");
        stream
            .finish(Err(io::ErrorKind::ConnectionReset.into()))
            .await;
        let entries = journal.events(0);
        assert_eq!(entries.len(), 3);
        assert_eq!((entries[0].route, entries[0].state), ("block", "failed"));
        assert_eq!((entries[1].route, entries[1].state), ("proxy", "connected"));
        assert_eq!((entries[2].route, entries[2].state), ("proxy", "failed"));
        assert!(!entries[2].reason.is_empty());
        let text = serde_json::to_string(&entries).unwrap();
        assert!(!text.contains("secret") && !text.contains("other.example"));
        let report = crate::diagnostics::report(&crate::Status::default(), false).await;
        assert!(
            !serde_json::to_string(&report)
                .unwrap()
                .contains("private.example")
        );
    }

    #[test]
    fn untrusted_domains_are_rejected_and_ip_literals_normalized() {
        let journal = Journal::default();
        for value in [
            "secret@host.test",
            "abc.test/secret",
            "host?secret",
            "host\r\nsecret",
            "2001:db8::1",
            "192.0.2.8",
        ] {
            let trace = Trace::new(Some(journal.clone()));
            trace.protocol("SOCKS5");
            trace.destination(&domain_address(value, 8443).unwrap());
            trace.answered();
        }
        let events = journal.events(0);
        assert!(events[..4].iter().all(|e| e.host.is_empty()));
        assert_eq!(events[4].host, "2001:db8::1");
        assert_eq!(events[5].host, "192.0.2.8");
        assert!(
            events
                .iter()
                .all(|e| e.route == "unknown" && e.port == 8443)
        );
    }

    #[test]
    fn ring_and_clear_preserve_monotonic_sequence() {
        let journal = Journal::default();
        for _ in 0..CAPACITY + 4 {
            Trace::new(Some(journal.clone())).answered();
        }
        let events = journal.events(0);
        assert_eq!(events.len(), CAPACITY);
        assert_eq!(events[0].seq, 5);
        let cursor = events.last().unwrap().seq;
        journal.clear();
        assert!(journal.events(0).is_empty());
        Trace::new(Some(journal.clone())).answered();
        assert_eq!(journal.events(cursor)[0].seq, cursor + 1);
    }
}
