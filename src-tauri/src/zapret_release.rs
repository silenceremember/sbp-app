//! Resolve the upstream ZIP before elevation. No URL from the UI, the cache
//! or a release description is used as a request target.
use reqwest::{Client, Response, StatusCode, redirect::Policy};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::time::Duration;

const API: &str = "https://api.github.com/repos/Flowseal/zapret-discord-youtube/releases";
const DOWNLOADS: &str = "https://github.com/Flowseal/zapret-discord-youtube/releases/download";
const MAX_METADATA: usize = 1024 * 1024;
const MAX_PACKAGE: usize = 16 * 1024 * 1024;
const UPDATE: &str = "zapret_update_failed";
const DOWNLOAD: &str = "zapret_download_failed";
const INVALID: &str = "zapret_package_invalid";
const INCOMPATIBLE: &str = "zapret_incompatible";

const BASE: &str = "2.0.0";
const BASE_SIZE: usize = 1_795_254;
const BASE_SHA256: &str = "d684dd566ff286a4c4fc5615e06455058859f01e98142e2853468a9509ac3d70";

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Release {
    pub version: String,
    pub size: usize,
    pub sha256: String,
}

#[derive(Deserialize)]
struct Metadata {
    tag_name: String,
    draft: bool,
    prerelease: bool,
    assets: Vec<Asset>,
}

#[derive(Deserialize)]
struct Asset {
    name: String,
    state: String,
    size: usize,
    digest: Option<String>,
    browser_download_url: String,
}

fn stable_version(tag: &str) -> Result<&str, &'static str> {
    let version = tag.strip_prefix('v').unwrap_or(tag);
    let mut parts = version.split('.');
    let number = |part: &str| {
        part.bytes().all(|b| b.is_ascii_digit())
            && (part == "0" || !part.starts_with('0'))
            && part.parse::<u32>().is_ok()
    };
    if parts.next() != Some("2")
        || !parts.next().is_some_and(number)
        || !parts.next().is_some_and(number)
        || parts.next().is_some()
    {
        return Err(INCOMPATIBLE);
    }
    Ok(version)
}

fn filename(version: &str) -> String {
    format!("zapret-discord-youtube-{version}.zip")
}

fn parse_release(bytes: &[u8], expected_tag: Option<&str>) -> Result<Release, &'static str> {
    let data: Metadata = serde_json::from_slice(bytes).map_err(|_| UPDATE)?;
    if data.draft || data.prerelease {
        return Err(INCOMPATIBLE);
    }
    let version = stable_version(&data.tag_name)?;
    if expected_tag.is_some_and(|tag| tag != data.tag_name) {
        return Err(INVALID);
    }
    let name = filename(version);
    let mut matches = data.assets.iter().filter(|asset| asset.name == name);
    let asset = matches.next().ok_or(INCOMPATIBLE)?;
    if matches.next().is_some()
        || asset.state != "uploaded"
        || asset.browser_download_url != format!("{DOWNLOADS}/{}/{name}", data.tag_name)
    {
        return Err(INVALID);
    }
    let digest = asset
        .digest
        .as_deref()
        .and_then(|d| d.strip_prefix("sha256:"))
        .ok_or(INVALID)?;
    let release = Release {
        version: version.to_owned(),
        size: asset.size,
        sha256: digest.to_ascii_lowercase(),
    };
    release.validate()?;
    Ok(release)
}

fn asset_redirect(url: &url::Url) -> bool {
    url.scheme() == "https"
        && url.port_or_known_default() == Some(443)
        && url.username().is_empty()
        && url.password().is_none()
        && matches!(
            url.host_str(),
            Some(
                "release-assets.githubusercontent.com"
                    | "objects.githubusercontent.com"
                    | "github-releases.githubusercontent.com"
            )
        )
}

fn client(archive: bool) -> Result<Client, &'static str> {
    let policy = if archive {
        Policy::custom(|attempt| {
            if attempt.previous().len() <= 4 && asset_redirect(attempt.url()) {
                attempt.follow()
            } else {
                attempt.error("invalid release redirect")
            }
        })
    } else {
        Policy::none()
    };
    Client::builder()
        .https_only(true)
        .user_agent(concat!("SBP-App/", env!("CARGO_PKG_VERSION")))
        .referer(false)
        .redirect(policy)
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(if archive { 60 } else { 20 }))
        .build()
        .map_err(|_| if archive { DOWNLOAD } else { UPDATE })
}

async fn bounded(mut response: Response, size: Option<usize>) -> Result<Vec<u8>, &'static str> {
    let limit = size.unwrap_or(MAX_METADATA);
    let failed = if size.is_some() { DOWNLOAD } else { UPDATE };
    if response.status() != StatusCode::OK {
        return Err(failed);
    }
    if response
        .content_length()
        .is_some_and(|n| n > limit as u64 || (size.is_some() && n != limit as u64))
    {
        return Err(INVALID);
    }
    let mut data = Vec::with_capacity(size.unwrap_or(4096));
    while let Some(chunk) = response.chunk().await.map_err(|_| failed)? {
        if chunk.len() > limit - data.len() {
            return Err(INVALID);
        }
        data.extend_from_slice(&chunk);
    }
    Ok(data)
}

pub(super) async fn latest() -> Result<Release, &'static str> {
    let response = client(false)?
        .get(format!("{API}/latest"))
        .send()
        .await
        .map_err(|_| UPDATE)?;
    parse_release(&bounded(response, None).await?, None)
}

pub(super) async fn by_version(version: &str) -> Result<Release, &'static str> {
    let version = stable_version(version)?;
    if version == BASE {
        return Ok(Release {
            version: BASE.into(),
            size: BASE_SIZE,
            sha256: BASE_SHA256.into(),
        });
    }
    let client = client(false)?;
    for tag in [version.to_owned(), format!("v{version}")] {
        let response = client
            .get(format!("{API}/tags/{tag}"))
            .send()
            .await
            .map_err(|_| UPDATE)?;
        if response.status() == StatusCode::NOT_FOUND {
            continue;
        }
        return parse_release(&bounded(response, None).await?, Some(&tag));
    }
    Err(UPDATE)
}

impl Release {
    fn validate(&self) -> Result<(), &'static str> {
        if stable_version(&self.version)? != self.version
            || !(1..=MAX_PACKAGE).contains(&self.size)
            || self.sha256.len() != 64
            || !self.sha256.bytes().all(|b| b.is_ascii_hexdigit())
            || (self.version == BASE && (self.size != BASE_SIZE || self.sha256 != BASE_SHA256))
        {
            return Err(INVALID);
        }
        Ok(())
    }

    pub(super) fn verified(&self, bytes: &[u8]) -> bool {
        self.validate().is_ok()
            && bytes.len() == self.size
            && format!("{:x}", Sha256::digest(bytes)) == self.sha256
    }

    pub(super) async fn download(&self) -> Result<Vec<u8>, &'static str> {
        self.validate()?;
        let client = client(true)?;
        let name = filename(&self.version);
        for tag in [self.version.clone(), format!("v{}", self.version)] {
            let response = client
                .get(format!("{DOWNLOADS}/{tag}/{name}"))
                .send()
                .await
                .map_err(|_| DOWNLOAD)?;
            if response.status() == StatusCode::NOT_FOUND {
                continue;
            }
            let bytes = bounded(response, Some(self.size)).await?;
            return self.verified(&bytes).then_some(bytes).ok_or(INVALID);
        }
        Err(DOWNLOAD)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn fixture(tag: &str) -> Value {
        let name = filename(tag.trim_start_matches('v'));
        json!({
            "tag_name": tag, "draft": false, "prerelease": false,
            "assets": [{
                "name": name, "state": "uploaded", "size": 3,
                "digest": format!("sha256:{:x}", Sha256::digest(b"abc")),
                "browser_download_url": format!("{DOWNLOADS}/{tag}/{name}")
            }]
        })
    }

    #[test]
    fn exact_asset_and_checksum_are_required() {
        for tag in ["2.0.1", "v2.0.1"] {
            let data = fixture(tag).to_string();
            let release = parse_release(data.as_bytes(), Some(tag)).unwrap();
            assert_eq!(release.version, "2.0.1");
            assert!(release.verified(b"abc"));
            assert!(!release.verified(b"abd"));
            assert!(!release.verified(b"ab"));
            assert_eq!(parse_release(data.as_bytes(), Some("2.0.2")), Err(INVALID));
        }
        for (key, wrong) in [
            ("digest", Value::Null),
            ("digest", json!("sha1:1234")),
            ("digest", json!(format!("sha256:{}", "z".repeat(64)))),
            ("size", json!(MAX_PACKAGE + 1)),
            ("size", json!(0)),
            ("state", json!("starter")),
            ("browser_download_url", json!("https://example.org/a.zip")),
        ] {
            let mut data = fixture("2.1.0");
            data["assets"][0][key] = wrong;
            assert_eq!(
                parse_release(data.to_string().as_bytes(), None),
                Err(INVALID)
            );
        }
        let mut data = fixture("2.1.0");
        let duplicate = data["assets"][0].clone();
        data["assets"].as_array_mut().unwrap().push(duplicate);
        assert_eq!(
            parse_release(data.to_string().as_bytes(), None),
            Err(INVALID)
        );
    }

    #[test]
    fn only_stable_2x_releases() {
        for tag in [
            "3.0.0",
            "2.1",
            "2.0.0-beta",
            "2.0.1+build",
            "2.0.01",
            "2.0.1/../../a",
        ] {
            assert_eq!(stable_version(tag), Err(INCOMPATIBLE));
        }
        for key in ["draft", "prerelease"] {
            let mut data = fixture("2.0.1");
            data[key] = json!(true);
            assert_eq!(
                parse_release(data.to_string().as_bytes(), None),
                Err(INCOMPATIBLE)
            );
        }
    }

    #[tokio::test]
    async fn failed_update_does_not_replace_offline_base() {
        let original = by_version(BASE).await.unwrap();
        assert_eq!(parse_release(b"bad response", None), Err(UPDATE));
        let replaced = fixture(BASE).to_string();
        assert_eq!(parse_release(replaced.as_bytes(), None), Err(INVALID));
        assert_eq!(by_version(BASE).await.unwrap(), original);
        assert!(!original.verified(&vec![0; BASE_SIZE]));
        assert_eq!(by_version("../latest").await, Err(INCOMPATIBLE));
    }

    #[test]
    fn redirects_are_limited_to_https_asset_hosts() {
        let allowed = |text| asset_redirect(&url::Url::parse(text).unwrap());
        assert!(allowed(
            "https://release-assets.githubusercontent.com/file?sig=abc"
        ));
        for url in [
            "http://objects.githubusercontent.com/file",
            "https://objects.githubusercontent.com.evil.example/file",
            "https://user@release-assets.githubusercontent.com/file",
            "https://objects.githubusercontent.com:8080/file",
            "https://api.github.com/elsewhere",
        ] {
            assert!(!allowed(url));
        }
    }
}
