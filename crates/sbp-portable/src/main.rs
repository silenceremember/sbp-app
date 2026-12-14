#![cfg_attr(windows, windows_subsystem = "windows")]

use flate2::read::DeflateDecoder;
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    io::{self, Read, Write},
    path::Path,
    process::Command,
};

struct Asset {
    name: &'static str,
    hash: [u8; 32],
    size: u64,
    packed: &'static [u8],
}
include!(concat!(env!("OUT_DIR"), "/files.rs"));

fn checked_metadata(path: &Path) -> io::Result<fs::Metadata> {
    let meta = fs::symlink_metadata(path)?;
    #[cfg(windows)]
    let linked = {
        use std::os::windows::fs::MetadataExt;
        meta.file_attributes() & 0x400 != 0 // FILE_ATTRIBUTE_REPARSE_POINT
    };
    #[cfg(not(windows))]
    let linked = meta.is_symlink();
    if linked {
        return Err(io::Error::other("linked portable cache entry"));
    }
    Ok(meta)
}

fn directory(path: &Path) -> io::Result<()> {
    if let Err(e) = fs::create_dir(path)
        && e.kind() != io::ErrorKind::AlreadyExists
    {
        return Err(e);
    }
    if !checked_metadata(path)?.is_dir() {
        return Err(io::Error::other("invalid portable cache directory"));
    }
    Ok(())
}

impl Asset {
    fn matches(&self, path: &Path) -> io::Result<bool> {
        let meta = match checked_metadata(path) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
            result => result?,
        };
        if !meta.is_file() || meta.len() != self.size {
            return Ok(false);
        }
        let mut digest = Sha256::new();
        io::copy(&mut fs::File::open(path)?, &mut digest)?;
        Ok(<[u8; 32]>::from(digest.finalize()) == self.hash)
    }

    fn install(&self, cache: &Path) -> io::Result<()> {
        let path = cache.join(self.name);
        if self.matches(&path)? {
            return Ok(());
        }
        let mut temp = tempfile::NamedTempFile::new_in(path.parent().unwrap())?;
        let mut reader = DeflateDecoder::new(self.packed).take(self.size + 1);
        io::copy(&mut reader, &mut temp)?;
        if !self.matches(temp.path())? {
            return Err(io::Error::other("portable payload integrity failure"));
        }
        if let Err(e) = temp.persist(&path) {
            // A concurrent first launch may have installed the verified file.
            if !self.matches(&path)? {
                return Err(e.error);
            }
        }
        Ok(())
    }
}

fn prepare(cache: &Path, files: &[Asset]) -> io::Result<()> {
    directory(cache)?;
    directory(&cache.join("engines"))?;
    for folder in [cache.to_path_buf(), cache.join("engines")] {
        for entry in fs::read_dir(folder)? {
            let path = entry?.path();
            if path.extension().and_then(|s| s.to_str()).is_some_and(|s| {
                ["dll", "exe", "local", "manifest"]
                    .iter()
                    .any(|e| s.eq_ignore_ascii_case(e))
            }) && !files.iter().any(|f| cache.join(f.name) == path)
            {
                return Err(io::Error::other("unexpected executable in portable cache"));
            }
        }
    }
    for file in files {
        file.install(cache)?;
    }
    Ok(())
}

fn launch(root: &Path) -> io::Result<()> {
    if FILES.is_empty() {
        return Err(io::Error::other("missing portable payload"));
    }
    let cache = root.join(HASH);
    prepare(&cache, FILES)?;
    Command::new(cache.join("sbp-app.exe"))
        .current_dir(&cache)
        .env("SBP_PORTABLE_LAUNCHER", env::current_exe()?)
        .args(env::args_os().skip(1))
        .spawn()?;
    Ok(())
}

// If the GUI cannot be started there is no in-app log yet. Keep only the
// last failure outside the portable folder, without argv or configuration.
fn record_error(root: &Path, error: &io::Error) -> io::Result<()> {
    let mut log = tempfile::NamedTempFile::new_in(root)?;
    writeln!(log, "{:?} ERROR {error}", std::time::SystemTime::now())?;
    log.persist(root.join("launcher.log"))?;
    Ok(())
}

fn main() -> io::Result<()> {
    let local = env::var_os("LOCALAPPDATA")
        .map(std::path::PathBuf::from)
        .filter(|root| root.is_absolute())
        .ok_or_else(|| io::Error::other("missing LOCALAPPDATA"))?;
    let root = local.join("SBP App Portable");
    directory(&root)?;
    launch(&root).inspect_err(|error| {
        let _ = record_error(&root, error);
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::{Compression, write::DeflateEncoder};

    fn fixture() -> Asset {
        let data = b"fixture";
        let mut writer = DeflateEncoder::new(Vec::new(), Compression::fast());
        writer.write_all(data).unwrap();
        Asset {
            name: "engines/test.exe",
            hash: Sha256::digest(data).into(),
            size: data.len() as u64,
            packed: writer.finish().unwrap().leak(),
        }
    }

    #[test]
    fn initial_install_and_same_size_corruption_recovery() -> io::Result<()> {
        let temp = tempfile::tempdir()?;
        let cache = temp.path().join("build");
        let files = [fixture()];
        prepare(&cache, &files)?;
        let path = cache.join(files[0].name);
        assert_eq!(fs::read(&path)?, b"fixture");
        fs::write(&path, b"tamper!")?;
        prepare(&cache, &files)?;
        assert_eq!(fs::read(path)?, b"fixture");
        Ok(())
    }

    #[test]
    fn corrupt_payload_is_never_published() -> io::Result<()> {
        let temp = tempfile::tempdir()?;
        let mut item = fixture();
        item.hash[0] ^= 0x80;
        assert!(prepare(temp.path(), &[item]).is_err());
        assert_eq!(fs::read_dir(temp.path().join("engines"))?.count(), 0);
        Ok(())
    }

    #[test]
    fn unrecognized_dll_in_cache_blocks_startup() -> io::Result<()> {
        let temp = tempfile::tempdir()?;
        prepare(temp.path(), &[fixture()])?;
        fs::write(temp.path().join("engines/bad.DLL"), b"foreign")?;
        assert!(prepare(temp.path(), &[fixture()]).is_err());
        Ok(())
    }

    #[test]
    fn startup_failure_log_is_bounded() -> io::Result<()> {
        let temp = tempfile::tempdir()?;
        record_error(temp.path(), &io::Error::other("first"))?;
        record_error(temp.path(), &io::Error::other("second"))?;
        let log = fs::read_to_string(temp.path().join("launcher.log"))?;
        assert!(log.contains("ERROR second"));
        assert!(!log.contains("first"));
        Ok(())
    }
}
