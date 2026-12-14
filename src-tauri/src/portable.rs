use std::{
    env, io,
    path::{Path, PathBuf},
    sync::OnceLock,
};

// A launcher environment variable alone must never switch a normal installation
// away from DPAPI. Accept the hand-off only in the package's private cache.
fn resolve(inner: &Path, local: &Path, outer: PathBuf) -> Option<PathBuf> {
    let cache = inner.parent()?;
    let hash = cache.file_name()?.to_str()?;
    if local.is_absolute()
        && cache.parent()? == local.join("SBP App Portable")
        && hash.len() == 64
        && hash.bytes().all(|b| b.is_ascii_hexdigit())
        && outer.is_absolute()
        && outer.extension()?.eq_ignore_ascii_case("exe")
        && !outer.starts_with(cache)
        && outer.is_file()
    {
        Some(outer)
    } else {
        None
    }
}

pub fn launcher() -> Option<&'static Path> {
    static PATH: OnceLock<Option<PathBuf>> = OnceLock::new();
    PATH.get_or_init(|| {
        resolve(
            &env::current_exe().ok()?,
            &PathBuf::from(env::var_os("LOCALAPPDATA")?),
            PathBuf::from(env::var_os("SBP_PORTABLE_LAUNCHER")?),
        )
    })
    .as_deref()
}

pub fn executable() -> io::Result<PathBuf> {
    launcher().map_or_else(env::current_exe, |exe| Ok(exe.to_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn handoff_requires_the_cache_and_an_existing_launcher() {
        let local = env::temp_dir();
        let outer = env::current_exe().unwrap();
        let inner = local
            .join("SBP App Portable")
            .join("a".repeat(64))
            .join("sbp-app.exe");
        assert!(resolve(&outer, &local, outer.clone()).is_none());
        assert!(resolve(&inner, &local, PathBuf::from("fake.exe")).is_none());
        assert_eq!(resolve(&inner, &local, outer.clone()), Some(outer));
    }
}
