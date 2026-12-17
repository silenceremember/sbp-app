use flate2::{Compression, write::DeflateEncoder};
use sha2::{Digest, Sha256};
use std::{env, fs, io::Write, path::PathBuf};

// Do not walk the staging directory: it can also contain log files, test
// configurations and binaries left by local development.
const ENGINES: &[&str] = &[
    "sbp-transport.exe",
    "sbp-tun.exe",
    "sbp-update.exe",
    "sing-box.exe",
    "xray.exe",
    "geoip.dat",
    "geosite.dat",
    "libcronet.dll",
    "wintun.dll",
    "transport.receipt.json",
    "tun.receipt.json",
    "update.receipt.json",
    "sing-box.receipt.json",
    "xray.receipt.json",
    "AMNEZIAWG-GO-LICENSE.txt",
    "GO-SOCKS5-LICENSE.txt",
    "HEV-SOCKS5-TUNNEL-LICENSE.txt",
    "WHITELIST-BYPASS-LICENSE.txt",
    "sing-box-LICENSE",
    "xray-LICENSE",
    "xray-LICENSE-Wintun",
];

fn main() {
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    println!("cargo:rerun-if-env-changed=SBP_PORTABLE_BIN_DIR");
    if env::var_os("CARGO_CFG_WINDOWS").is_some() {
        println!("cargo:rerun-if-changed=launcher.rc");
        println!("cargo:rerun-if-changed=../../src-tauri/icons/icon.ico");
        embed_resource::compile("launcher.rc", embed_resource::NONE)
            .manifest_required()
            .expect("failed to embed SBP icon");
    }
    let Some(bin) = env::var_os("SBP_PORTABLE_BIN_DIR").map(PathBuf::from) else {
        // Unit tests and workspace checks do not require a separate GUI build.
        assert_ne!(
            env::var("PROFILE").unwrap(),
            "release",
            "set SBP_PORTABLE_BIN_DIR to the completed Windows build directory"
        );
        fs::write(
            out.join("files.rs"),
            "const FILES: &[Asset] = &[]; const HASH: &str = \"\";",
        )
        .unwrap();
        return;
    };
    assert!(bin.is_absolute(), "SBP_PORTABLE_BIN_DIR must be absolute");
    let mut inputs = vec![
        ("sbp-app.exe".to_owned(), bin.join("sbp-app.exe")),
        ("LICENSE".to_owned(), PathBuf::from("../../LICENSE")),
    ];
    let loader = bin.join("WebView2Loader.dll");
    if env::var("CARGO_CFG_TARGET_ENV").unwrap() == "gnu" || loader.exists() {
        inputs.push(("WebView2Loader.dll".to_owned(), loader));
    }
    inputs.extend(ENGINES.iter().map(|name| {
        (
            format!("engines/{name}"),
            PathBuf::from("../../src-tauri/engines").join(name),
        )
    }));
    let mut package = Sha256::new();
    let mut manifest = String::from("const FILES: &[Asset] = &[\n");
    for (index, (name, path)) in inputs.into_iter().enumerate() {
        println!("cargo:rerun-if-changed={}", path.display());
        let data = fs::read(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
        assert!(!data.is_empty(), "{} is empty", path.display());
        let hash: [u8; 32] = Sha256::digest(&data).into();
        package.update(name.as_bytes());
        package.update(hash);
        let packed = format!("{index}.deflate");
        let mut writer = DeflateEncoder::new(
            fs::File::create(out.join(&packed)).unwrap(),
            Compression::fast(),
        );
        writer.write_all(&data).unwrap();
        writer.finish().unwrap();
        manifest.push_str(&format!("Asset {{ name: {name:?}, hash: {hash:?}, size: {}, packed: include_bytes!({packed:?}) }},\n", data.len()));
    }
    manifest.push_str(&format!(
        "];\nconst HASH: &str = \"{:x}\";\n",
        package.finalize()
    ));
    fs::write(out.join("files.rs"), manifest).unwrap();
}
