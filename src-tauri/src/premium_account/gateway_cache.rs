//! Opaque gateway SDK route state. Scoped to this Windows user, never
//! included in the settings store, an exported subscription or diagnostics.
use super::{Zeroizing, windows};
use std::{
    fs,
    io::{self, Write},
    path::Path,
    time::Duration,
};

const MAX_STATE: usize = 90 * 1024;
const MAX_AGE: Duration = Duration::from_secs(7 * 86400);

pub(super) fn read(path: &Path) -> Option<String> {
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.is_file()
        || meta.len() > (MAX_STATE + 4096) as u64
        || meta.modified().ok()?.elapsed().ok()? > MAX_AGE
    {
        return None;
    }
    let bytes = fs::read(path).ok()?;
    let plain = Zeroizing::new(windows::transform(&bytes, true).ok()?);
    if plain.len() > MAX_STATE {
        return None;
    }
    Some(std::str::from_utf8(&plain).ok()?.to_owned())
}

pub(super) fn write(path: &Path, state: &str) -> io::Result<()> {
    if state.is_empty() || state.len() > MAX_STATE {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let dir = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    fs::create_dir_all(dir)?;
    let bytes =
        windows::transform(state.as_bytes(), false).map_err(|_| io::ErrorKind::InvalidData)?;
    let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
    tmp.write_all(&bytes)?;
    tmp.as_file().sync_all()?;
    tmp.persist(path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn encrypted_routes_survive_restart_and_corruption_is_harmless() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("premium.routes");
        let text = "synthetic-only-route-example";
        assert!(read(&path).is_none());
        write(&path, text).unwrap();
        assert_eq!(read(&path).as_deref(), Some(text));
        let disk = fs::read(&path).unwrap();
        assert!(!disk.windows(text.len()).any(|x| x == text.as_bytes()));
        fs::write(&path, b"broken").unwrap();
        assert!(read(&path).is_none());
        assert!(write(&path, &"a".repeat(MAX_STATE + 1)).is_err());
    }
}
