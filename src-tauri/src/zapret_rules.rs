//! User-editable text only. Never pass a pathname, a process argument or a
//! command from this directory into the elevated program.
use super::{INVALID, Installed, archive, filename, installed, read_bounded, rules, save};
use sbp_runtime::zapret::{DISCORD_DOMAINS, YOUTUBE_DOMAINS, parse_domains};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};

const LIMIT: usize = 256 * 1024;
pub(super) const BAD: &str = "zapret_rules_invalid";
pub(super) const UNAVAILABLE: &str = "zapret_rules_unavailable";
const BACKUP_FAILED: &str = "zapret_rules_backup_failed";
pub(super) type Files = BTreeMap<String, Vec<u8>>;

fn regular(path: &Path) -> bool {
    use std::os::windows::fs::MetadataExt;
    path.symlink_metadata()
        .is_ok_and(|m| m.is_file() && m.file_attributes() & 0x400 == 0)
}
fn plain_dir(path: &Path) -> bool {
    use std::os::windows::fs::MetadataExt;
    path.symlink_metadata()
        .is_ok_and(|m| m.is_dir() && m.file_attributes() & 0x400 == 0)
}
fn text_file(path: &Path) -> Result<Vec<u8>, &'static str> {
    if !regular(path) {
        return Err(UNAVAILABLE);
    }
    read_bounded(path, LIMIT).ok_or(BAD)
}

pub(super) fn defaults(profiles: Vec<(String, Vec<u8>)>) -> Files {
    let mut files = Files::from([
        (
            "Discord.txt".into(),
            DISCORD_DOMAINS.join("\r\n").into_bytes(),
        ),
        (
            "YouTube.txt".into(),
            YOUTUBE_DOMAINS.join("\r\n").into_bytes(),
        ),
    ]);
    for (name, data) in profiles {
        files.insert(format!("general-{name}.txt"), data);
    }
    files
}

pub(super) fn fingerprints(files: &Files) -> BTreeMap<String, String> {
    files
        .iter()
        .map(|(name, data)| (name.clone(), format!("{:x}", Sha256::digest(data))))
        .collect()
}

fn names(current: &Installed) -> impl Iterator<Item = String> + '_ {
    ["Discord.txt".to_owned(), "YouTube.txt".to_owned()]
        .into_iter()
        .chain(
            current
                .strategies
                .iter()
                .map(|s| format!("general-{s}.txt")),
        )
}

pub(super) fn differences(path: &Path, current: &Installed) -> Vec<String> {
    let exists = plain_dir(path);
    names(current)
        .filter(|name| {
            if !exists {
                return true;
            }
            let Some(expected) = current.hashes.get(name) else {
                return true;
            };
            !text_file(&path.join(name))
                .is_ok_and(|data| format!("{:x}", Sha256::digest(data)) == *expected)
        })
        .collect()
}

// The preflight and the elevated reader receive the very same immutable input.
// An edit while the Windows confirmation is open takes effect on the next run.
pub(super) fn snapshot(
    path: &Path,
    name: &str,
    discord: bool,
    youtube: bool,
) -> Result<Vec<u8>, &'static str> {
    filename(name)?;
    if !plain_dir(path) || !(discord || youtube) {
        return Err(UNAVAILABLE);
    }
    let bytes = text_file(&path.join(format!("general-{name}.txt")))?;
    let strategy = std::str::from_utf8(&bytes)
        .map_err(|_| BAD)?
        .trim_start_matches('\u{feff}');
    if strategy.is_empty() || strategy.contains('\0') {
        return Err(BAD);
    }
    let mut wire = Vec::new();
    let mut field = |s: &str| {
        wire.extend_from_slice(&(s.len() as u32).to_le_bytes());
        wire.extend_from_slice(s.as_bytes());
    };
    field(strategy);
    for (enabled, file) in [(discord, "Discord.txt"), (youtube, "YouTube.txt")] {
        if enabled {
            let domains = parse_domains(&text_file(&path.join(file))?)?;
            field(&domains.join(","));
        } else {
            field("");
        }
    }
    Ok(wire)
}

// Stage everything first. The backup is a rename of the entire former folder,
// so notes and extra files survive a repair as well. Never follow a junction.
pub(super) fn publish(path: &Path, files: &Files, repair: bool) -> Result<(), &'static str> {
    let parent = path.parent().ok_or(UNAVAILABLE)?;
    std::fs::create_dir_all(parent).map_err(|_| UNAVAILABLE)?;
    if !plain_dir(parent) {
        return Err(UNAVAILABLE);
    }
    let stage = tempfile::Builder::new()
        .prefix("staged-")
        .tempdir_in(parent)
        .map_err(|_| UNAVAILABLE)?;
    for (name, bytes) in files {
        save(&stage.path().join(name), bytes).map_err(|_| UNAVAILABLE)?;
    }
    let old = if path.try_exists().map_err(|_| UNAVAILABLE)? {
        if !repair {
            return Err("zapret_rules_modified");
        }
        if !plain_dir(path) {
            return Err(BACKUP_FAILED);
        }
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|_| BACKUP_FAILED)?
            .as_millis();
        let backup = parent.join(format!("rules-backup-{stamp}"));
        std::fs::rename(path, &backup).map_err(|_| BACKUP_FAILED)?;
        Some(backup)
    } else {
        None
    };
    if std::fs::rename(stage.path(), path).is_err() {
        if let Some(backup) = old {
            std::fs::rename(backup, path).map_err(|_| BACKUP_FAILED)?;
        }
        return Err(UNAVAILABLE);
    }
    Ok(())
}

// The old rules directory may already have local edits. Fingerprint packaged
// originals for comparison only. Execution still requires a verified release.
fn legacy_hashes(
    bytes: &[u8],
    current: &Installed,
) -> Result<BTreeMap<String, String>, &'static str> {
    let mut zip = zip::ZipArchive::new(Cursor::new(bytes)).map_err(|_| INVALID)?;
    let mut originals = Vec::new();
    for strategy in &current.strategies {
        let path = format!(
            "zapret-discord-youtube-{}/{}",
            current.version,
            filename(strategy)?
        );
        let mut data = Vec::new();
        zip.by_name(&path)
            .map_err(|_| INVALID)?
            .take(LIMIT as u64 + 1)
            .read_to_end(&mut data)
            .map_err(|_| INVALID)?;
        if data.len() > LIMIT {
            return Err(INVALID);
        }
        let text = String::from_utf8_lossy(&data);
        originals.push((
            strategy.clone(),
            text.trim_start_matches('\u{feff}').as_bytes().to_vec(),
        ));
    }
    Ok(fingerprints(&defaults(originals)))
}

pub(super) fn migrate(old: &Path, dir: &Path) -> Result<(), &'static str> {
    if old == dir || dir.join("Zapret/current.json").exists() {
        return Ok(());
    }
    let Some(mut current) = installed(old) else {
        return Ok(());
    };
    let old_archive = old.join(format!("zapret-discord-youtube-{}.zip", current.version));
    // A missing archive must not permanently block download or repair.
    let bytes = read_bounded(&old_archive, 16 * 1024 * 1024);
    current.hashes = bytes
        .as_deref()
        .and_then(|b| legacy_hashes(b, &current).ok())
        .unwrap_or_default();
    let target = rules(dir, &current.version);
    if !target.exists() {
        let previous = rules(old, &current.version);
        let files = names(&current)
            .filter_map(|name| {
                let path = previous.join(&name);
                if !path.exists() {
                    return None;
                }
                // Keep oversized or unreadable files in the original directory.
                text_file(&path).ok().map(|data| (name, data))
            })
            .collect::<Files>();
        publish(&target, &files, false)?;
    }
    let prefs = dir.join("Zapret/options.json");
    if !prefs.exists()
        && let Some(data) = read_bounded(&old.join("Zapret/options.json"), 1024)
    {
        save(&prefs, &data).map_err(|_| UNAVAILABLE)?;
    }
    if let Some(data) = bytes.filter(|_| !current.hashes.is_empty()) {
        save(&archive(dir, &current.version), &data).map_err(|_| UNAVAILABLE)?;
    }
    save(
        &dir.join("Zapret/current.json"),
        &serde_json::to_vec(&current).map_err(|_| INVALID)?,
    )
    .map_err(|_| UNAVAILABLE)
}

pub(super) fn root() -> Result<PathBuf, &'static str> {
    let exe = crate::portable::executable().map_err(|_| UNAVAILABLE)?;
    let dir = exe
        .parent()
        .filter(|d| d.is_absolute())
        .ok_or(UNAVAILABLE)?
        .to_owned();
    if let Some(local) = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
    {
        let old = local.join("app.sbp.client/components");
        migrate(&old, &dir)?;
    }
    Ok(dir)
}
