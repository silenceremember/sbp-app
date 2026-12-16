use sbp_core::route_policy::RuleInfo;
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use tokio::net::TcpListener;

#[derive(Clone)]
pub struct Controller {
    pub port: u16,
    pub secret: String,
    pub labels: BTreeMap<String, RuleInfo>,
    #[cfg(windows)]
    pub(super) zapret_services: Vec<crate::zapret::Service>,
    #[cfg(any(test, target_os = "android"))]
    pub services: Vec<sbp_core::services::ServiceRule>,
    #[cfg(any(test, target_os = "android"))]
    pub local_port: Option<u16>,
}
#[derive(Clone, Serialize)]
pub struct Connection {
    pub id: String,
    pub process: String,
    pub host: String,
    pub ip: String,
    pub port: u16,
    pub network: String,
    pub upload: u64,
    pub download: u64,
    pub rule: String,
    pub rule_id: String,
    pub action: String,
    pub target: String,
}
impl Controller {
    pub(super) async fn for_policy(
        policy: &mut sbp_core::route_policy::Compiled,
    ) -> Result<Self, &'static str> {
        let controller = Self::reserve(std::mem::take(&mut policy.labels)).await?;
        #[cfg(windows)]
        let controller = Self {
            zapret_services: crate::zapret::selectors(policy),
            ..controller
        };
        Ok(controller)
    }

    pub async fn reserve(labels: BTreeMap<String, RuleInfo>) -> Result<Self, &'static str> {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|_| "engine_port_failed")?;
        Ok(Self {
            port: listener
                .local_addr()
                .map_err(|_| "engine_port_failed")?
                .port(),
            secret: super::credential(48),
            labels,
            #[cfg(windows)]
            zapret_services: Vec::new(),
            #[cfg(any(test, target_os = "android"))]
            services: Vec::new(),
            #[cfg(any(test, target_os = "android"))]
            local_port: None,
        })
    }
    pub fn config(&self) -> Value {
        json!({"clash_api":{"external_controller":format!("127.0.0.1:{}", self.port),"secret":self.secret,"access_control_allow_origin":[]}})
    }
    pub async fn snapshot(&self) -> Result<Vec<Connection>, &'static str> {
        let response = reqwest::Client::builder()
            .no_proxy()
            .timeout(std::time::Duration::from_secs(2))
            .build()
            .map_err(|_| "connections_unavailable")?
            .get(format!("http://127.0.0.1:{}/connections", self.port))
            .bearer_auth(&self.secret)
            .send()
            .await
            .map_err(|_| "connections_unavailable")?;
        if !response.status().is_success() {
            return Err("connections_unavailable");
        }
        // Engine API is local and authenticated. Bound output before sending it to the UI.
        let bytes = response
            .bytes()
            .await
            .map_err(|_| "connections_unavailable")?;
        if bytes.len() > 8 * 1024 * 1024 {
            return Err("connections_too_many");
        }
        let v: Value = serde_json::from_slice(&bytes).map_err(|_| "connections_unavailable")?;
        Ok(v["connections"]
            .as_array()
            .into_iter()
            .flatten()
            .take(1000)
            .map(|v| {
                let m = &v["metadata"];
                let label = v["chains"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .find_map(|tag| self.labels.get(tag));
                let action = label.map(|l| l.action.as_str()).or_else(|| {
                    v["chains"]
                        .as_array()?
                        .iter()
                        .find_map(|tag| match tag.as_str()? {
                            "tunnel" | "proxy" => Some("proxy"),
                            "transport" | "direct" => Some("direct"),
                            _ => None,
                        })
                });
                let string = |key: &str| {
                    m[key]
                        .as_str()
                        .unwrap_or("")
                        .chars()
                        .take(1024)
                        .collect::<String>()
                };
                Connection {
                    id: v["id"].as_str().unwrap_or("").into(),
                    process: string("processPath"),
                    host: string("host"),
                    ip: string("destinationIP"),
                    port: m["destinationPort"]
                        .as_str()
                        .and_then(|s| s.parse().ok())
                        .unwrap_or(0),
                    network: string("network"),
                    upload: v["upload"].as_u64().unwrap_or(0),
                    download: v["download"].as_u64().unwrap_or(0),
                    rule: label
                        .map(|l| l.name.clone())
                        .unwrap_or_else(|| v["rule"].as_str().unwrap_or("По умолчанию").into()),
                    rule_id: label.map(|l| l.id.clone()).unwrap_or_default(),
                    action: action.unwrap_or_default().into(),
                    target: label.map(|l| l.target.clone()).unwrap_or_default(),
                }
            })
            .collect())
    }
    pub async fn close(&self, id: &str) -> Result<(), &'static str> {
        if id.len() != 36 || !id.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-') {
            return Err("invalid_connection_id");
        }
        let r = reqwest::Client::builder()
            .no_proxy()
            .timeout(std::time::Duration::from_secs(2))
            .build()
            .map_err(|_| "connections_unavailable")?
            .delete(format!("http://127.0.0.1:{}/connections/{id}", self.port))
            .bearer_auth(&self.secret)
            .send()
            .await
            .map_err(|_| "connections_unavailable")?;
        if r.status().is_success() {
            Ok(())
        } else {
            Err("connections_unavailable")
        }
    }
}
