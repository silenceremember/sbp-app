fn main() {
    // Icon changes must regenerate the executable resource, including in hot reload.
    println!("cargo:rerun-if-changed=icons");
    // The Windows executable uses the rlib. Its unused mobile cdylib must not
    // auto-export every Rust dependency symbol when linked by LLVM MinGW.
    if std::env::var("TARGET").is_ok_and(|target| target.ends_with("windows-gnu")) {
        println!("cargo:rustc-cdylib-link-arg=-Wl,--exclude-all-symbols");
    }
    tauri_build::build()
}
