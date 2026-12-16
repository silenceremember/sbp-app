//! Text rules are inputs to one connection. Never interpret them as commands,
//! paths, URL patterns or a wildcard when a file is missing.
use std::{
    collections::HashSet,
    fs::{self, OpenOptions},
    io::Read,
    os::windows::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    sync::OnceLock,
};

const INVALID: &str = "zapret_rules_invalid";
const UNAVAILABLE: &str = "zapret_rules_unavailable";
const MAX_BYTES: usize = 256 * 1024;
const MAX_ENTRIES: usize = 4096;
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;

type RulesDir = fn() -> Option<PathBuf>;
static RULES_DIR: OnceLock<RulesDir> = OnceLock::new();

/// Register once at application startup. The callback resolves the currently
/// installed version whenever routes are built. None means an external install.
pub fn set_rules_dir_provider(provider: fn() -> Option<PathBuf>) {
    let _ = RULES_DIR.set(provider);
}

pub(super) fn rules_dir() -> Option<PathBuf> {
    RULES_DIR.get().and_then(|provider| provider())
}

pub(super) fn read(dir: &Path, name: &str) -> Result<Vec<String>, &'static str> {
    if !dir.is_absolute() {
        return Err(UNAVAILABLE);
    }
    let folder = fs::symlink_metadata(dir).map_err(|_| UNAVAILABLE)?;
    if !folder.is_dir() || folder.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(UNAVAILABLE);
    }
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(dir.join(name))
        .map_err(|_| UNAVAILABLE)?;
    let meta = file.metadata().map_err(|_| UNAVAILABLE)?;
    if !meta.is_file() || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(UNAVAILABLE);
    }
    if meta.len() > MAX_BYTES as u64 {
        return Err(INVALID);
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    file.take(MAX_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| UNAVAILABLE)?;
    parse_domains(&bytes)
}

fn valid_domain(domain: &str) -> bool {
    domain.len() <= 253
        && domain
            .rsplit_once('.')
            .is_some_and(|(_, tld)| tld.as_bytes().first().is_some_and(u8::is_ascii_alphabetic))
        && domain.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
        && matches!(url::Host::parse(domain), Ok(url::Host::Domain(_)))
}

/// One ASCII hostname per line. Comments can start a line or follow whitespace.
/// Reject the whole file on error so a typo cannot silently change its meaning.
pub fn parse_domains(bytes: &[u8]) -> Result<Vec<String>, &'static str> {
    if bytes.len() > MAX_BYTES || bytes.contains(&0) {
        return Err(INVALID);
    }
    let text = std::str::from_utf8(bytes).map_err(|_| INVALID)?;
    let mut entries = 0;
    let mut domains = Vec::new();
    let mut seen = HashSet::new();
    for line in text.strip_prefix('\u{feff}').unwrap_or(text).lines() {
        let line = line.trim_matches([' ', '\t']);
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let domain = match line.split_once('#') {
            Some((host, _)) if host.ends_with([' ', '\t']) => host.trim_end_matches([' ', '\t']),
            _ => line,
        };
        entries += 1;
        if entries > MAX_ENTRIES || !valid_domain(domain) {
            return Err(INVALID);
        }
        let domain = domain.to_ascii_lowercase();
        if seen.insert(domain.clone()) {
            domains.push(domain);
        }
    }
    if domains.is_empty() {
        return Err(INVALID);
    }
    Ok(domains)
}
