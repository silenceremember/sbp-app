pub mod bundle;

use rustls::{
    DigitallySignedStruct, SignatureScheme,
    client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    pki_types::{CertificateDer, ServerName, UnixTime},
};
use sbp_core::{
    profiles::{self, Profile},
    subscription::{
        Device, MAX_MANIFEST_BYTES, Manifest, PanelMirror, SavedSubscription, SubscriptionSource,
    },
};
use sha2::{Digest, Sha256};
use std::{sync::Arc, time::Duration};

/// Both modes verify the server's handshake signature. Only Pinned may carry HTTP.
#[derive(Debug)]
enum PanelCertificate {
    Pinned([u8; 32]),
    Probe,
}
impl ServerCertVerifier for PanelCertificate {
    fn verify_server_cert(
        &self,
        end: &CertificateDer<'_>,
        _: &[CertificateDer<'_>],
        _: &ServerName<'_>,
        _: &[u8],
        _: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        if let Self::Pinned(pin) = self
            && Sha256::digest(end.as_ref()).as_slice() != pin
        {
            return Err(rustls::Error::General("certificate_pin_mismatch".into()));
        }
        Ok(ServerCertVerified::assertion())
    }
    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(
            message,
            cert,
            signature,
            &rustls::crypto::ring::default_provider().signature_verification_algorithms,
        )
        .map_err(|_| rustls::Error::General("certificate_pin_mismatch".into()))
    }
    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(
            message,
            cert,
            signature,
            &rustls::crypto::ring::default_provider().signature_verification_algorithms,
        )
        .map_err(|_| rustls::Error::General("certificate_pin_mismatch".into()))
    }
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        rustls::crypto::ring::default_provider()
            .signature_verification_algorithms
            .supported_schemes()
    }
}

fn panel_tls(mode: PanelCertificate) -> Result<rustls::ClientConfig, &'static str> {
    Ok(rustls::ClientConfig::builder_with_provider(Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .map_err(|_| "tls_configuration_failed")?
    .dangerous()
    .with_custom_certificate_verifier(Arc::new(mode))
    .with_no_client_auth())
}

/// Complete a fresh TLS handshake without any application data. No HTTP client,
/// redirects, resumption cache, client certificate, subscription path or token.
pub async fn probe_panel_certificate(source: &SubscriptionSource) -> Result<String, &'static str> {
    let url = source.manifest_url();
    let host = match url.host().ok_or("invalid_subscription_url")? {
        url::Host::Domain(domain) => domain.to_owned(),
        url::Host::Ipv4(ip) => ip.to_string(),
        url::Host::Ipv6(ip) => ip.to_string(),
    };
    let name = ServerName::try_from(host.clone()).map_err(|_| "invalid_subscription_url")?;
    let port = url
        .port_or_known_default()
        .ok_or("invalid_subscription_url")?;
    let connector = tokio_rustls::TlsConnector::from(Arc::new(panel_tls(PanelCertificate::Probe)?));
    tokio::time::timeout(Duration::from_secs(10), async {
        let tcp = tokio::net::TcpStream::connect((host.as_str(), port))
            .await
            .map_err(|_| "subscription_network_failed")?;
        let stream = connector
            .connect(name, tcp)
            .await
            .map_err(|_| "subscription_network_failed")?;
        let leaf = stream
            .get_ref()
            .1
            .peer_certificates()
            .and_then(|chain| chain.first())
            .ok_or("subscription_network_failed")?;
        Ok(format!("{:x}", Sha256::digest(leaf.as_ref())))
    })
    .await
    .map_err(|_| "subscription_network_failed")?
}

pub fn client(pin: &str) -> Result<reqwest::Client, &'static str> {
    client_with_proxy(pin, None)
}
pub fn client_with_proxy(
    pin: &str,
    proxy_port: Option<u16>,
) -> Result<reqwest::Client, &'static str> {
    build_client(pin, proxy_port, None)
}

fn build_client(
    pin: &str,
    proxy_port: Option<u16>,
    connect_timeout: Option<Duration>,
) -> Result<reqwest::Client, &'static str> {
    let mut builder = reqwest::Client::builder()
        .no_proxy()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(25));
    if let Some(timeout) = connect_timeout {
        builder = builder.connect_timeout(timeout);
    }
    if let Some(port) = proxy_port {
        builder = builder.proxy(
            reqwest::Proxy::all(format!("socks5h://127.0.0.1:{port}"))
                .map_err(|_| "proxy_invalid")?,
        );
    }
    if !pin.is_empty() {
        let pin = pin.trim().replace(':', "");
        if pin.len() != 64 || !pin.bytes().all(|c| c.is_ascii_hexdigit()) {
            return Err("invalid_certificate_pin");
        }
        let mut bytes = [0; 32];
        for (i, value) in bytes.iter_mut().enumerate() {
            *value = u8::from_str_radix(&pin[i * 2..i * 2 + 2], 16)
                .map_err(|_| "invalid_certificate_pin")?;
        }
        let tls = panel_tls(PanelCertificate::Pinned(bytes))?;
        builder = builder.use_preconfigured_tls(tls);
    }
    builder.build().map_err(|_| "subscription_client_failed")
}

// Classify the TLS failure locally. Never include a URL, key, or the raw error in the journal.
fn subscription_request_error(error: reqwest::Error) -> &'static str {
    let mut cause: Option<&(dyn std::error::Error + 'static)> = Some(&error);
    while let Some(inner) = cause {
        let detail = inner.to_string();
        if detail.contains("certificate_pin_mismatch") {
            return "subscription_certificate_mismatch";
        }
        if detail.contains("InvalidCertificate(UnknownIssuer)")
            || detail.contains("invalid peer certificate: UnknownIssuer")
            || detail.contains("CaUsedAsEndEntity")
        {
            return "subscription_certificate_required";
        }
        cause = inner.source();
    }
    "subscription_network_failed"
}

// Keep the public error codes stable without treating every HTTP error as an outage.
#[derive(Debug)]
enum FetchError {
    Retry(&'static str),
    Stop(&'static str),
}

impl FetchError {
    fn code(self) -> &'static str {
        match self {
            Self::Retry(code) | Self::Stop(code) => code,
        }
    }
}

async fn fetch(
    client: &reqwest::Client,
    url: url::Url,
    token: &str,
) -> Result<Vec<u8>, FetchError> {
    let mut response = client
        .get(url)
        .bearer_auth(token)
        .send()
        .await
        .map_err(|err| match subscription_request_error(err) {
            code @ "subscription_network_failed" => FetchError::Retry(code),
            code => FetchError::Stop(code),
        })?;
    match response.status().as_u16() {
        200 => {}
        401 | 403 | 404 => return Err(FetchError::Stop("subscription_access_denied")),
        500..=599 => return Err(FetchError::Retry("subscription_server_unavailable")),
        _ => return Err(FetchError::Stop("subscription_server_unavailable")),
    }
    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| FetchError::Retry("subscription_network_failed"))?
    {
        if body.len() + chunk.len() > MAX_MANIFEST_BYTES {
            return Err(FetchError::Stop("manifest_too_large"));
        }
        body.extend(chunk);
    }
    Ok(body)
}

pub async fn refresh(
    id: &str,
    url: &str,
    pin: &str,
    previous: Option<&Manifest>,
) -> Result<(SavedSubscription, Vec<Profile>), &'static str> {
    refresh_with_proxy(id, url, pin, previous, None).await
}
pub async fn refresh_with_proxy(
    id: &str,
    url: &str,
    pin: &str,
    previous: Option<&Manifest>,
    proxy_port: Option<u16>,
) -> Result<(SavedSubscription, Vec<Profile>), &'static str> {
    refresh_replicated(id, url, pin, previous, proxy_port, &[]).await
}

/// Try only explicitly pinned replicas, one at a time. Never reuse a response,
/// TLS client or connection pool across authorities.
pub async fn refresh_replicated(
    id: &str,
    url: &str,
    pin: &str,
    previous: Option<&Manifest>,
    proxy_port: Option<u16>,
    mirrors: &[PanelMirror],
) -> Result<(SavedSubscription, Vec<Profile>), &'static str> {
    refresh_replicated_as(id, url, pin, previous, proxy_port, mirrors, false).await
}

/// Only new links can negotiate. A saved or explicitly selected mode is authoritative.
pub async fn import_auto(
    id: &str,
    url: &str,
    pin: &str,
    mirrors: &[PanelMirror],
) -> Result<(SavedSubscription, Vec<Profile>), &'static str> {
    let first = refresh_replicated_as(id, url, pin, None, None, mirrors, false).await;
    if matches!(first, Err("subscription_html_response"))
        && mirrors.is_empty()
        && SubscriptionSource::parse(url).is_err()
        && !url.contains("/manifest.json")
    {
        return refresh_external(id, url, pin, None, None, true).await;
    }
    first
}

pub async fn refresh_replicated_as(
    id: &str,
    url: &str,
    pin: &str,
    previous: Option<&Manifest>,
    proxy_port: Option<u16>,
    mirrors: &[PanelMirror],
    happ: bool,
) -> Result<(SavedSubscription, Vec<Profile>), &'static str> {
    if mirrors.is_empty() {
        if SubscriptionSource::parse(url).is_err() && !url.contains("/manifest.json") {
            return refresh_external(id, url, pin, previous, proxy_port, happ).await;
        }
        return refresh_panels(id, url, pin, previous, proxy_port, &[]).await;
    }
    if pin.trim().is_empty() {
        return Err("invalid_certificate_pin");
    }
    tokio::time::timeout(
        Duration::from_secs(90),
        refresh_panels(id, url, pin, previous, proxy_port, mirrors),
    )
    .await
    .map_err(|_| "subscription_mirrors_unavailable")?
}

async fn refresh_panels(
    id: &str,
    url: &str,
    pin: &str,
    previous: Option<&Manifest>,
    proxy_port: Option<u16>,
    mirrors: &[PanelMirror],
) -> Result<(SavedSubscription, Vec<Profile>), &'static str> {
    let connect_timeout = (!mirrors.is_empty()).then_some(Duration::from_secs(4));
    let mut newest = None;
    for panel in std::iter::once(None).chain(mirrors.iter().map(Some)) {
        let (source, panel_pin) = match panel {
            None => (SubscriptionSource::parse(url)?, pin),
            Some(mirror) => (
                SubscriptionSource::parse(&mirror.url(url)?)?,
                mirror.pin.as_str(),
            ),
        };
        let client = build_client(panel_pin, proxy_port, connect_timeout)?;
        let endpoint = source.manifest_url();
        let bytes = match fetch(&client, endpoint.clone(), source.bearer_token()).await {
            Ok(bytes) => bytes,
            Err(FetchError::Retry(_)) if !mirrors.is_empty() => continue,
            Err(err) => return Err(err.code()),
        };
        let manifest = Manifest::parse(&bytes, &source, newest.as_ref().or(previous))?;
        let now = sbp_core::subscription::now();
        let imported = if manifest.available_at(now) {
            match fetch_profiles(&client, &source, id, &manifest, !mirrors.is_empty()).await {
                Ok(profiles) => profiles,
                Err(FetchError::Retry(_))
                    if !mirrors.is_empty()
                        && manifest.available_at(sbp_core::subscription::now()) =>
                {
                    // A partial download cannot authorize a rollback on the next replica.
                    newest = Some(manifest);
                    continue;
                }
                Err(err) => return Err(err.code()),
            }
        } else {
            Vec::new()
        };
        let mut saved = SavedSubscription {
            preferences: Default::default(),
            id: id.into(),
            url: url.into(),
            certificate_sha256: pin.into(),
            mirrors: mirrors.to_vec(),
            last_authority: String::new(),
            retry_at: now + manifest.refresh_after_seconds as i64,
            manifest,
            refreshed_at: now,
            error: None,
        };
        if !mirrors.is_empty() {
            saved.last_authority = format!(
                "{}:{}",
                endpoint.host_str().ok_or("invalid_subscription_url")?,
                endpoint
                    .port_or_known_default()
                    .ok_or("invalid_subscription_url")?,
            );
        }
        return Ok((saved, imported));
    }
    Err("subscription_mirrors_unavailable")
}

// Fetch credentials concurrently while keeping the panel's order for automatic failover.
// Drain in-flight requests before failover so a concurrent revocation cannot be missed.
async fn fetch_profiles(
    client: &reqwest::Client,
    source: &SubscriptionSource,
    id: &str,
    manifest: &Manifest,
    replicated: bool,
) -> Result<Vec<Profile>, FetchError> {
    const CONCURRENCY: usize = 4;
    let token: Arc<str> = source.bearer_token().into();
    let mut next = manifest.devices.iter().enumerate();
    let mut tasks = tokio::task::JoinSet::new();
    let mut profiles = vec![None; manifest.devices.len()];
    let mut retry = None;
    let mut revoked = false;
    loop {
        while retry.is_none() && tasks.len() < CONCURRENCY {
            let Some((index, device)) = next.next() else {
                break;
            };
            let url = source.profile_url(device).map_err(FetchError::Stop)?;
            if url.origin() != source.manifest_url().origin() {
                return Err(FetchError::Stop("invalid_profile_path"));
            }
            let client = client.clone();
            let token = token.clone();
            tasks.spawn(async move { (index, fetch(&client, url, &token).await) });
        }
        let Some(result) = tasks.join_next().await else {
            break;
        };
        let (index, response) =
            result.map_err(|_| FetchError::Stop("subscription_network_failed"))?;
        let data = match response {
            // Access may have been withdrawn after the manifest was generated.
            Err(FetchError::Stop("subscription_access_denied")) => {
                revoked = true;
                continue;
            }
            Err(FetchError::Retry(code)) if replicated => {
                retry = Some(code);
                continue;
            }
            other => other?,
        };
        profiles[index] = Some(
            parse_profile(id, &manifest.name, &manifest.devices[index], &data)
                .map_err(FetchError::Stop)?,
        );
    }
    if let Some(code) = retry {
        return Err(if revoked {
            FetchError::Stop(code)
        } else {
            FetchError::Retry(code)
        });
    }
    Ok(profiles.into_iter().flatten().collect())
}

fn parse_profile(
    id: &str,
    group: &str,
    device: &Device,
    data: &[u8],
) -> Result<Profile, &'static str> {
    #[derive(serde::Deserialize)]
    struct Credential {
        method: String,
        credential: String,
    }
    let credential: Credential =
        serde_json::from_slice(data).map_err(|_| "invalid_subscription_profile")?;
    if credential.method != device.method {
        return Err("subscription_method_mismatch");
    }
    let text = if let Some(provider) = device.method.strip_prefix("bypass-") {
        let mut link = url::Url::parse(&format!("sbp-bypass://{provider}"))
            .map_err(|_| "invalid_subscription_profile")?;
        link.query_pairs_mut()
            .append_pair("url", &credential.credential);
        link.to_string()
    } else {
        credential.credential
    };
    let mut entries = profiles::import(&text)?;
    if entries.len() != 1 {
        return Err("invalid_subscription_profile");
    }
    let mut profile = entries.remove(0);
    profile.id = format!("{id}:{}:{}", device.binding_id, device.device_id);
    profile.name = format!("{} ({})", device.name, device.server);
    profile.group = group.into();
    profile.source = Some(id.into());
    Ok(profile)
}

/// Shared V2Ray subscription format: newline URI list, optionally base64 encoded.
/// Profiles are refreshed atomically by the caller. No subscription tokens enter summaries.
pub fn external_profiles(id: &str, text: &str, name: &str) -> Result<Vec<Profile>, &'static str> {
    let mut entries = profiles::import(text)?;
    let mut occurrences = std::collections::HashMap::<String, u32>::new();
    for profile in &mut entries {
        let digest = format!("{:x}", Sha256::digest(profile.original.as_bytes()));
        let n = occurrences.entry(digest.clone()).or_default();
        *n += 1;
        profile.id = format!("{id}:external:{digest}:{n}");
        profile.source = Some(id.into());
        profile.group = name.into();
    }
    Ok(entries)
}
fn decoded_feed(text: &str) -> Option<String> {
    use base64::{Engine as _, engine::general_purpose};
    if text.starts_with(['[', '{', '<']) || text.contains("://") {
        return None;
    }
    let compact: String = text.split_ascii_whitespace().collect();
    let bare = compact.trim_end_matches('=');
    let bytes = general_purpose::STANDARD_NO_PAD
        .decode(bare)
        .or_else(|_| general_purpose::URL_SAFE_NO_PAD.decode(bare))
        .ok()?;
    let payload = String::from_utf8(bytes).ok()?;
    (payload.contains("://") || payload.trim_start().starts_with(['{', '[', '<']))
        .then_some(payload)
}

async fn refresh_external(
    id: &str,
    value: &str,
    pin: &str,
    previous: Option<&Manifest>,
    proxy_port: Option<u16>,
    happ: bool,
) -> Result<(SavedSubscription, Vec<Profile>), &'static str> {
    let url = url::Url::parse(value).map_err(|_| "invalid_subscription_url")?;
    if url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err("subscription_requires_https");
    }
    let client = client_with_proxy(pin, proxy_port)?;
    // External providers select their response format from the first product token.
    // No browser cookies or device identifiers are needed for this negotiation.
    let agent = if happ {
        #[cfg(target_os = "android")]
        let agent = concat!("Happ/1.0.0 Android SBP-App/", env!("CARGO_PKG_VERSION"));
        #[cfg(not(target_os = "android"))]
        let agent = concat!("Happ/1.0.0 Windows SBP-App/", env!("CARGO_PKG_VERSION"));
        agent
    } else {
        "v2rayN/SBP-App"
    };
    let mut response = client
        .get(url.clone())
        .header(reqwest::header::USER_AGENT, agent)
        .send()
        .await
        .map_err(subscription_request_error)?;
    match response.status().as_u16() {
        200 => {}
        401 | 403 | 404 => return Err("subscription_access_denied"),
        _ => return Err("subscription_server_unavailable"),
    }
    let usage = sbp_core::subscription::Usage::from_header(
        response
            .headers()
            .get("subscription-userinfo")
            .and_then(|v| v.to_str().ok())
            .unwrap_or(""),
    );
    let mut routing = response
        .headers()
        .get("routing")
        .map(|v| v.to_str().map_err(|_| "invalid_subscription_routing"))
        .transpose()?
        .filter(|s| !s.trim().is_empty())
        .map(sbp_core::advanced::parse_routing)
        .transpose()?
        .unwrap_or_default();
    let expires_at = response
        .headers()
        .get("subscription-userinfo")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| {
            v.split(';').find_map(|pair| {
                let (key, value) = pair.trim().split_once('=')?;
                (key.trim() == "expire")
                    .then(|| value.trim().parse::<i64>().ok())
                    .flatten()
            })
        })
        .filter(|n| *n > 0)
        .and_then(|n| time::OffsetDateTime::from_unix_timestamp(n).ok())
        .and_then(|t| {
            t.format(&time::format_description::well_known::Rfc3339)
                .ok()
        })
        .unwrap_or_default();
    let interval = response
        .headers()
        .get("profile-update-interval")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(1)
        .saturating_mul(3600)
        .clamp(60, 86400);
    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "subscription_network_failed")?
    {
        if body.len() + chunk.len() > MAX_MANIFEST_BYTES {
            return Err("manifest_too_large");
        }
        body.extend(chunk);
    }
    let text = std::str::from_utf8(&body).map_err(|_| "invalid_subscription_profile")?;
    let text = text.trim_start_matches('\u{feff}').trim();
    // Some panels wrap the URI list and Happ routing directive together.
    // Decode at most once and keep Qt-compressed Amnezia data on its own path.
    let decoded = decoded_feed(text);
    let text = decoded
        .as_deref()
        .unwrap_or(text)
        .trim_start_matches('\u{feff}')
        .trim();
    if text.starts_with('<') {
        return Err("subscription_html_response");
    }
    if text
        .get(..12)
        .is_some_and(|s| s.eq_ignore_ascii_case("happ://crypt"))
    {
        return Err("unsupported_happ_subscription");
    }
    let mut clean = Vec::new();
    for line in text.lines() {
        if let Some(value) = line.trim().strip_prefix("#routing:") {
            routing = sbp_core::advanced::parse_routing(value.trim())?;
        } else if line.trim().starts_with("happ://routing/") {
            routing = sbp_core::advanced::parse_routing(line.trim())?;
        } else {
            clean.push(line);
        }
    }
    // Never derive a UI label from the issuer's host or profile-title header.
    let body = clean.join("\n");
    let name = if happ {
        "Happ"
    } else if body
        .lines()
        .any(|line| line.trim_start().starts_with("proxies:"))
    {
        "Clash"
    } else if body.trim_start().starts_with(['{', '[']) && body.contains("\"outbounds\"") {
        if body.contains("\"protocol\"") {
            "Xray"
        } else {
            "sing-box"
        }
    } else {
        "V2Ray"
    }
    .to_owned();
    let mut profiles = external_profiles(id, &body, &name)?;
    let now = sbp_core::subscription::now();
    let manifest = Manifest {
        usage,
        routing,
        schema: "sbp.external.v1".into(),
        name,
        expires_at,
        active: true,
        revision: previous.map_or(1, |m| m.revision.saturating_add(1)),
        refresh_after_seconds: interval,
        devices: vec![],
        warnings: vec![],
    };
    if !manifest.available_at(now) {
        profiles.clear();
    }
    Ok((
        SavedSubscription {
            preferences: sbp_core::subscription::SubscriptionPreferences {
                happ,
                ..Default::default()
            },
            id: id.into(),
            url: value.into(),
            certificate_sha256: pin.into(),
            mirrors: Vec::new(),
            last_authority: String::new(),
            manifest,
            refreshed_at: now,
            retry_at: now + interval as i64,
            error: None,
        },
        profiles,
    ))
}

#[cfg(test)]
mod trust_tests {
    use super::*;
    use rustls::{
        pki_types::PrivateKeyDer,
        sign::{CertifiedKey, SingleCertAndKey},
    };
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    fn panel(wrong_key: bool) -> (tokio_rustls::TlsAcceptor, String) {
        let cert = rcgen::generate_simple_self_signed(vec!["127.0.0.1".into()]).unwrap();
        let pin = format!("{:x}", Sha256::digest(cert.cert.der()));
        let key = if wrong_key {
            rcgen::KeyPair::generate().unwrap()
        } else {
            cert.signing_key
        };
        let der = PrivateKeyDer::Pkcs8(key.serialize_der().into());
        let signer = rustls::crypto::ring::sign::any_supported_type(&der).unwrap();
        // A custom resolver lets us test a server that presents someone else's
        // certificate and therefore cannot produce a valid handshake signature.
        let pair = CertifiedKey::new(vec![cert.cert.der().clone()], signer);
        let config = rustls::ServerConfig::builder_with_provider(Arc::new(
            rustls::crypto::ring::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_cert_resolver(Arc::new(SingleCertAndKey::from(pair)));
        (tokio_rustls::TlsAcceptor::from(Arc::new(config)), pin)
    }

    #[tokio::test]
    async fn panel_probe_sends_no_http_and_only_the_confirmed_leaf_gets_the_token() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let token = "A".repeat(43);
        let url = format!(
            "https://{}/private/s/{token}/manifest.json",
            listener.local_addr().unwrap()
        );
        let source = SubscriptionSource::parse(&url).unwrap();
        let (acceptor, expected) = panel(false);
        let server = tokio::spawn(async move {
            // Normal CA validation fails before any application data.
            assert!(
                acceptor
                    .accept(listener.accept().await.unwrap().0)
                    .await
                    .is_err()
            );
            let mut probe = acceptor
                .accept(listener.accept().await.unwrap().0)
                .await
                .unwrap();
            let mut request = Vec::new();
            // The probe may drop TLS without a close_notify.
            let _ = probe.read_to_end(&mut request).await;
            assert!(request.is_empty());
            // A changed leaf also fails before sending credentials.
            assert!(
                acceptor
                    .accept(listener.accept().await.unwrap().0)
                    .await
                    .is_err()
            );
            let mut trusted = acceptor
                .accept(listener.accept().await.unwrap().0)
                .await
                .unwrap();
            while !request.ends_with(b"\r\n\r\n") {
                assert!(request.len() < 8192);
                request.push(trusted.read_u8().await.unwrap());
            }
            let request = String::from_utf8(request).unwrap().to_ascii_lowercase();
            assert!(request.starts_with("get /private/client/v1/manifest "));
            assert!(request.contains(&format!(
                "authorization: bearer {}",
                token.to_ascii_lowercase()
            )));
            trusted
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}")
                .await
                .unwrap();
        });
        let request = async |client: reqwest::Client| {
            fetch(
                &client,
                source.manifest_url().clone(),
                source.bearer_token(),
            )
            .await
            .map_err(FetchError::code)
        };
        assert_eq!(
            request(client("").unwrap()).await.err(),
            Some("subscription_certificate_required")
        );
        let pin = probe_panel_certificate(&source).await.unwrap();
        assert_eq!(pin, expected);
        assert_eq!(
            request(client(&"00".repeat(32)).unwrap()).await.err(),
            Some("subscription_certificate_mismatch")
        );
        assert_eq!(request(client(&pin).unwrap()).await.unwrap(), b"{}");
        server.await.unwrap();
    }

    #[tokio::test]
    async fn probe_rejects_a_server_without_the_private_key() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!(
            "https://{}/s/{}/manifest.json",
            listener.local_addr().unwrap(),
            "B".repeat(43)
        );
        let source = SubscriptionSource::parse(&url).unwrap();
        let (acceptor, _) = panel(true);
        let server = tokio::spawn(async move {
            assert!(
                acceptor
                    .accept(listener.accept().await.unwrap().0)
                    .await
                    .is_err()
            );
        });
        assert!(probe_panel_certificate(&source).await.is_err());
        server.await.unwrap();
    }
}

#[cfg(test)]
mod external_tests {
    use super::*;
    #[test]
    fn external_refresh_retains_identity_across_reorder_and_preserves_duplicates() {
        let a = "vless://00000000-0000-4000-8000-000000000001@192.0.2.1:443?security=none#A";
        let b = "socks://192.0.2.2:1080#B";
        let original = external_profiles("source", &format!("{a}\n{b}"), "Shared").unwrap();
        let reordered = external_profiles("source", &format!("{b}\n{a}\n{a}"), "Shared").unwrap();
        assert_eq!(original[0].id, reordered[1].id);
        assert_ne!(reordered[1].id, reordered[2].id);
        assert_eq!(original[1].id, reordered[0].id);
        use base64::Engine as _;
        let encoded = base64::engine::general_purpose::STANDARD.encode(format!("{a}\n{b}"));
        assert_eq!(
            external_profiles("source", &encoded, "Shared").unwrap()[0].id,
            original[0].id
        );
        assert!(external_profiles("source", "<html>error</html>", "Shared").is_err());
    }
}
