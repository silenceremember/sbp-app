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
const REMOVE_FAILED: &str = "zapret_remove_failed";
const NO_IMPORT: &str = "Zapret/.skip-legacy-import";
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
fn backup_rules(path: &Path) -> Result<PathBuf, &'static str> {
    if !plain_dir(path) {
        return Err(BACKUP_FAILED);
    }
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|_| BACKUP_FAILED)?
        .as_nanos();
    let backup = path.with_file_name(format!("rules-backup-{stamp}"));
    std::fs::rename(path, &backup).map_err(|_| BACKUP_FAILED)?;
    Ok(backup)
}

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
        Some(backup_rules(path)?)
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

// Only the app's package cache and manifest belong to the uninstaller.
// Never recurse through the writable component folder or remove user files.
pub(super) fn uninstall(dir: &Path) -> Result<(), &'static str> {
    let root = dir.join("Zapret");
    let manifest = root.join("current.json");
    let exists = |p: &Path| p.try_exists().map_err(|_| REMOVE_FAILED);
    if !exists(&root)? {
        return Ok(());
    }
    if !plain_dir(&root) {
        return Err(REMOVE_FAILED);
    }
    if !exists(&manifest)? {
        return Ok(());
    }
    if !regular(&manifest) {
        return Err(REMOVE_FAILED);
    }
    let current = installed(dir).ok_or(REMOVE_FAILED)?;
    let version = root.join(&current.version);
    let active = version.join("rules");
    if (exists(&version)? && !plain_dir(&version)) || (exists(&active)? && !plain_dir(&active)) {
        return Err(REMOVE_FAILED);
    }
    let mut archives = Vec::new();
    for entry in std::fs::read_dir(&root).map_err(|_| REMOVE_FAILED)? {
        let entry = entry.map_err(|_| REMOVE_FAILED)?;
        let name = entry.file_name();
        let Some(v) = name
            .to_str()
            .and_then(|s| s.strip_prefix("zapret-discord-youtube-"))
            .and_then(|s| s.strip_suffix(".zip"))
            .filter(|s| super::safe_version(s))
        else {
            continue;
        };
        if v != current.version && !plain_dir(&root.join(v)) {
            continue;
        }
        if !regular(&entry.path()) {
            return Err(REMOVE_FAILED);
        }
        archives.push(entry.path());
    }
    // Keep an explicit opt-out even when upgrading from a pre-portable build.
    let marker = dir.join(NO_IMPORT);
    if !regular(&marker) {
        std::fs::File::create_new(marker).map_err(|_| REMOVE_FAILED)?;
    }
    let backup = if exists(&active)? {
        Some(backup_rules(&active)?)
    } else {
        None
    };
    // Commit last so a locked archive leaves a visible, retryable installation.
    if archives
        .iter()
        .try_for_each(std::fs::remove_file)
        .and_then(|_| std::fs::remove_file(&manifest))
        .is_err()
    {
        if let Some(path) = backup {
            std::fs::rename(path, active).map_err(|_| BACKUP_FAILED)?;
        }
        return Err(REMOVE_FAILED);
    }
    if let Some(path) = backup
        && differences(&path, &current).is_empty()
        && std::fs::read_dir(&path).is_ok_and(|mut entries| {
            entries.all(|e| e.is_ok_and(|f| names(&current).any(|n| f.file_name() == n.as_str())))
        })
    {
        // All files still match stock rules. Keep the backup on any uncertainty.
        for name in names(&current) {
            let _ = std::fs::remove_file(path.join(name));
        }
        let _ = std::fs::remove_dir(path);
    }
    let _ = std::fs::remove_dir(version);
    Ok(())
}

pub(super) fn migrate(old: &Path, dir: &Path) -> Result<(), &'static str> {
    if old == dir || dir.join("Zapret/current.json").exists() || dir.join(NO_IMPORT).exists() {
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

#[cfg(test)]
mod removal_tests {
    use super::*;
    const VERSION: &str = "2.0.0";

    fn fixture(dir: &Path) {
        let files = defaults(vec![("General".into(), b"test".to_vec())]);
        let data = Installed {
            version: VERSION.into(),
            strategies: vec!["General".into()],
            hashes: fingerprints(&files),
        };
        publish(&rules(dir, VERSION), &files, false).unwrap();
        save(&archive(dir, VERSION), b"local fixture").unwrap();
        save(
            &dir.join("Zapret/current.json"),
            &serde_json::to_vec(&data).unwrap(),
        )
        .unwrap();
    }

    #[test]
    fn uninstalls_only_managed_files_and_blocks_import_after_restart() {
        let sandbox = tempfile::tempdir().unwrap();
        let dir = sandbox.path();
        let old = dir.join("legacy");
        fixture(dir);
        fixture(&old);
        let keep = [
            "Zapret/options.json",
            "Zapret/notes.zip",
            "Zapret/2.0.0/rules-backup-old/a.txt",
            "Zapret/zapret-discord-youtube-2.9.9.zip",
            "sbp-app.json",
        ];
        for path in keep {
            save(&dir.join(path), b"keep").unwrap();
        }
        uninstall(dir).unwrap();
        migrate(&old, dir).unwrap();
        uninstall(dir).unwrap();
        assert!(installed(dir).is_none());
        assert!(!rules(dir, VERSION).exists());
        assert!(!archive(dir, VERSION).exists());
        assert!(installed(&old).is_some());
        for path in keep {
            assert_eq!(std::fs::read(dir.join(path)).unwrap(), b"keep");
        }
        fixture(dir);
        assert!(installed(dir).is_some());
    }

    #[test]
    fn edited_and_extra_rules_survive_reinstallation() {
        let sandbox = tempfile::tempdir().unwrap();
        let dir = sandbox.path();
        fixture(dir);
        let path = rules(dir, VERSION);
        save(&path.join("Discord.txt"), b"personal").unwrap();
        save(&path.join("mine.txt"), b"extra").unwrap();
        uninstall(dir).unwrap();
        let backup = std::fs::read_dir(path.parent().unwrap())
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        assert!(
            backup
                .file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("rules-backup-")
        );
        fixture(dir);
        assert_eq!(
            std::fs::read(backup.join("Discord.txt")).unwrap(),
            b"personal"
        );
        assert_eq!(std::fs::read(backup.join("mine.txt")).unwrap(), b"extra");
        assert!(differences(&path, &installed(dir).unwrap()).is_empty());
    }

    #[test]
    fn locked_archive_leaves_the_component_retryable() {
        use std::os::windows::fs::OpenOptionsExt;
        let sandbox = tempfile::tempdir().unwrap();
        let dir = sandbox.path();
        fixture(dir);
        let lock = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(archive(dir, VERSION))
            .unwrap();
        assert_eq!(uninstall(dir), Err(REMOVE_FAILED));
        assert!(differences(&rules(dir, VERSION), &installed(dir).unwrap()).is_empty());
        drop(lock);
        uninstall(dir).unwrap();
        assert!(installed(dir).is_none());
    }
}
