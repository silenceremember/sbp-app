//! Offline release gate for the actual signed package, independent of GitHub.
use ring::digest::{SHA256, digest};
use std::{fs, path::PathBuf};

#[test]
#[ignore = "Set SBP_ANDROID_RELEASE_DIR after signing"]
fn android_release_matches_trusted_feed() {
    let root = PathBuf::from(std::env::var_os("SBP_ANDROID_RELEASE_DIR").unwrap());
    let feed = fs::read(root.join("android.json")).unwrap();
    let release = sbp_core::updates::verify(&feed, 0, sbp_core::subscription::now()).unwrap();
    let package = &release.artifacts["android-aarch64"];
    assert_eq!(package.kind, "apk");
    assert_eq!(
        package.filename,
        format!("SBP-App-{}-android-arm64.apk", release.version)
    );
    let bytes = fs::read(root.join(&package.filename)).unwrap();
    assert_eq!(package.size, bytes.len() as u64);
    let hash = digest(&SHA256, &bytes)
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    assert_eq!(package.sha256, hash);
    assert!(!sbp_core::updates::is_newer(&release.version, &release.version).unwrap());
    let mut bad: serde_json::Value = serde_json::from_slice(&feed).unwrap();
    bad["payload"] = serde_json::json!("e30=");
    assert!(
        sbp_core::updates::verify(
            &serde_json::to_vec(&bad).unwrap(),
            0,
            sbp_core::subscription::now()
        )
        .is_err()
    );
    assert!(
        sbp_core::updates::verify(&feed, release.sequence + 1, sbp_core::subscription::now())
            .is_err()
    );
}
