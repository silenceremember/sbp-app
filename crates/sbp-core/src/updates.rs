use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Deserialize)]
pub struct Envelope {
    pub key_id: String,
    pub payload: String,
    pub signature: String,
}
#[derive(Deserialize)]
struct TrustKey {
    key_id: String,
    public_key: String,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Artifact {
    pub filename: String,
    pub sha256: String,
    pub size: u64,
    pub kind: String,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Release {
    pub schema: String,
    pub version: String,
    pub sequence: u64,
    pub channel: String,
    pub published_at: i64,
    pub expires_at: i64,
    pub notes: String,
    pub artifacts: BTreeMap<String, Artifact>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct Preferences {
    pub automatic: bool,
    pub download_automatically: bool,
}
impl Default for Preferences {
    fn default() -> Self {
        Self {
            automatic: true,
            download_automatically: true,
        }
    }
}

pub fn verify(envelope: &[u8], highest_sequence: u64, now: i64) -> Result<Release, &'static str> {
    let key: TrustKey = serde_json::from_str(include_str!("../../../release/update-key.json"))
        .map_err(|_| "update_trust_key_invalid")?;
    verify_with_key(envelope, &key, highest_sequence, now)
}

fn verify_with_key(
    envelope: &[u8],
    key: &TrustKey,
    highest: u64,
    now: i64,
) -> Result<Release, &'static str> {
    if envelope.len() > 128 * 1024 {
        return Err("update_manifest_too_large");
    }
    let envelope: Envelope =
        serde_json::from_slice(envelope).map_err(|_| "update_manifest_invalid")?;
    if envelope.key_id != key.key_id {
        return Err("update_unknown_key");
    }
    let public = STANDARD
        .decode(&key.public_key)
        .map_err(|_| "update_trust_key_invalid")?;
    let signature = STANDARD
        .decode(&envelope.signature)
        .map_err(|_| "update_signature_invalid")?;
    let payload = STANDARD
        .decode(&envelope.payload)
        .map_err(|_| "update_manifest_invalid")?;
    ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, public)
        .verify(&payload, &signature)
        .map_err(|_| "update_signature_invalid")?;
    let release: Release =
        serde_json::from_slice(&payload).map_err(|_| "update_manifest_invalid")?;
    if release.schema != "sbp.app.release.v1"
        || release.channel != "stable"
        || release.sequence == 0
        || release.artifacts.is_empty()
        || release.artifacts.len() > 12
        || release.notes.len() > 16384
    {
        return Err("update_manifest_invalid");
    }
    if release.sequence < highest {
        return Err("update_rollback_rejected");
    }
    if release.published_at > now + 300
        || release.expires_at <= now
        || release.expires_at <= release.published_at
    {
        return Err("update_manifest_expired");
    }
    let version = semver::Version::parse(&release.version).map_err(|_| "update_version_invalid")?;
    if !version.pre.is_empty() {
        return Err("update_channel_mismatch");
    }
    for artifact in release.artifacts.values() {
        if artifact.filename.is_empty()
            || artifact.filename.len() > 128
            || artifact.filename.starts_with('.')
            || !artifact
                .filename
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))
            || artifact.sha256.len() != 64
            || !artifact.sha256.bytes().all(|c| c.is_ascii_hexdigit())
            || artifact.size == 0
            || artifact.size > 1024 * 1024 * 1024
            || !matches!(artifact.kind.as_str(), "portable-zip" | "nsis" | "apk")
        {
            return Err("update_artifact_invalid");
        }
    }
    Ok(release)
}

pub fn is_newer(candidate: &str, installed: &str) -> Result<bool, &'static str> {
    let candidate = semver::Version::parse(candidate).map_err(|_| "update_version_invalid")?;
    let installed = semver::Version::parse(installed).map_err(|_| "update_version_invalid")?;
    Ok(candidate > installed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::signature::{Ed25519KeyPair, KeyPair};
    #[test]
    fn signed_updates_reject_tampering_rollback_expiry_and_traversal() {
        let pair = Ed25519KeyPair::from_seed_unchecked(&[17; 32]).unwrap();
        let key = TrustKey {
            key_id: "test".into(),
            public_key: STANDARD.encode(pair.public_key().as_ref()),
        };
        let sign = |value: &serde_json::Value| {
            let data = serde_json::to_vec(value).unwrap();
            serde_json::to_vec(&serde_json::json!({"key_id":"test","payload":STANDARD.encode(&data),"signature":STANDARD.encode(pair.sign(&data).as_ref())})).unwrap()
        };
        let mut value = serde_json::json!({"schema":"sbp.app.release.v1","version":"0.3.0","channel":"stable","sequence":2,"published_at":100,"expires_at":1000,"notes":"test","artifacts":{"android-aarch64":{"filename":"sbp.apk","sha256":"ab".repeat(32),"size":123,"kind":"apk"}}});
        assert!(verify_with_key(&sign(&value), &key, 2, 200).is_ok());
        assert_eq!(
            verify_with_key(&sign(&value), &key, 3, 200).err(),
            Some("update_rollback_rejected")
        );
        assert_eq!(
            verify_with_key(&sign(&value), &key, 2, 1000).err(),
            Some("update_manifest_expired")
        );
        let mut tampered: serde_json::Value = serde_json::from_slice(&sign(&value)).unwrap();
        tampered["payload"] = serde_json::json!(STANDARD.encode(b"modified"));
        assert_eq!(
            verify_with_key(&serde_json::to_vec(&tampered).unwrap(), &key, 0, 200).err(),
            Some("update_signature_invalid")
        );
        value["artifacts"]["android-aarch64"]["filename"] = serde_json::json!("../sbp.apk");
        assert_eq!(
            verify_with_key(&sign(&value), &key, 0, 200).err(),
            Some("update_artifact_invalid")
        );
        assert!(is_newer("0.3.0", "0.2.0").unwrap());
        assert!(!is_newer("0.2.0", "0.3.0").unwrap());
    }
}
