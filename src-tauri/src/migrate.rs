//! One-time migration from the QuickShell data directory.
//!
//! Klyro uses a new bundle identifier (`com.klyro.desktop`), so Tauri resolves
//! a fresh app-data directory. On first launch we copy the session database and
//! known_hosts from the sibling `com.quickshell.desktop` directory. Credentials
//! live in the OS keychain under a different service name and are intentionally
//! not migrated; saved passwords must be entered again.

use std::fs;
use std::path::{Path, PathBuf};

const LEGACY_IDENTIFIER: &str = "com.quickshell.desktop";
const LEGACY_DB: &str = "quickshell.db";
const DB: &str = "klyro.db";

/// Returns the previous QuickShell app-data directory when the layout matches.
pub fn legacy_app_data_dir(new_app_data: &Path) -> Option<PathBuf> {
    new_app_data
        .parent()
        .map(|parent| parent.join(LEGACY_IDENTIFIER))
}

/// Copies the legacy session database (and WAL) plus known_hosts into
/// `new_app_data`. Existing Klyro data is never overwritten and the legacy
/// directory is left untouched. Returns true when anything was copied.
pub fn migrate_legacy_data(new_app_data: &Path) -> Result<bool, String> {
    let target_db = new_app_data.join(DB);
    if target_db.exists() {
        return Ok(false);
    }
    let Some(legacy) = legacy_app_data_dir(new_app_data) else {
        return Ok(false);
    };
    let legacy_db = legacy.join(LEGACY_DB);
    if !legacy_db.is_file() {
        return Ok(false);
    }

    copy(&legacy_db, &target_db)?;
    let legacy_wal = legacy.join(format!("{LEGACY_DB}-wal"));
    if legacy_wal.is_file() {
        copy(&legacy_wal, &new_app_data.join(format!("{DB}-wal")))?;
    }

    let legacy_hosts = legacy.join("known_hosts");
    let target_hosts = new_app_data.join("known_hosts");
    if legacy_hosts.is_file() && !target_hosts.exists() {
        copy(&legacy_hosts, &target_hosts)?;
    }

    Ok(true)
}

fn copy(from: &Path, to: &Path) -> Result<(), String> {
    fs::copy(from, to)
        .map(|_| ())
        .map_err(|error| format!("无法复制 {} 到 {}：{error}", from.display(), to.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup() -> tempfile::TempDir {
        tempfile::tempdir().unwrap()
    }

    #[test]
    fn legacy_dir_is_a_sibling_of_the_new_identifier() {
        let root = setup();
        let new_dir = root.path().join("com.klyro.desktop");
        assert_eq!(
            legacy_app_data_dir(&new_dir).unwrap(),
            root.path().join("com.quickshell.desktop")
        );
    }

    #[test]
    fn copies_database_wal_and_known_hosts_without_touching_legacy() {
        let root = setup();
        let new_dir = root.path().join("com.klyro.desktop");
        let legacy = root.path().join("com.quickshell.desktop");
        fs::create_dir_all(&new_dir).unwrap();
        fs::create_dir_all(&legacy).unwrap();
        fs::write(legacy.join("quickshell.db"), b"db").unwrap();
        fs::write(legacy.join("quickshell.db-wal"), b"wal").unwrap();
        fs::write(legacy.join("known_hosts"), b"hosts").unwrap();

        assert!(migrate_legacy_data(&new_dir).unwrap());
        assert_eq!(fs::read(new_dir.join("klyro.db")).unwrap(), b"db");
        assert_eq!(fs::read(new_dir.join("klyro.db-wal")).unwrap(), b"wal");
        assert_eq!(fs::read(new_dir.join("known_hosts")).unwrap(), b"hosts");
        assert_eq!(fs::read(legacy.join("quickshell.db")).unwrap(), b"db");
    }

    #[test]
    fn does_not_overwrite_existing_klyro_database() {
        let root = setup();
        let new_dir = root.path().join("com.klyro.desktop");
        let legacy = root.path().join("com.quickshell.desktop");
        fs::create_dir_all(&new_dir).unwrap();
        fs::create_dir_all(&legacy).unwrap();
        fs::write(new_dir.join("klyro.db"), b"new").unwrap();
        fs::write(legacy.join("quickshell.db"), b"old").unwrap();

        assert!(!migrate_legacy_data(&new_dir).unwrap());
        assert_eq!(fs::read(new_dir.join("klyro.db")).unwrap(), b"new");
    }

    #[test]
    fn skips_when_legacy_directory_is_absent() {
        let root = setup();
        let new_dir = root.path().join("com.klyro.desktop");
        fs::create_dir_all(&new_dir).unwrap();
        assert!(!migrate_legacy_data(&new_dir).unwrap());
    }

    #[test]
    fn second_run_is_a_no_op() {
        let root = setup();
        let new_dir = root.path().join("com.klyro.desktop");
        let legacy = root.path().join("com.quickshell.desktop");
        fs::create_dir_all(&new_dir).unwrap();
        fs::create_dir_all(&legacy).unwrap();
        fs::write(legacy.join("quickshell.db"), b"db").unwrap();

        assert!(migrate_legacy_data(&new_dir).unwrap());
        assert!(!migrate_legacy_data(&new_dir).unwrap());
    }
}
