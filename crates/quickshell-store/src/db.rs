use std::path::Path;

use rusqlite::Connection;

use crate::error::StoreError;

/// SQL migration scripts, applied in order: index `i` migrates the schema from
/// `user_version` `i` to `i + 1`.
const MIGRATIONS: &[&str] = &[
    include_str!("../migrations/001_init.sql"),
    include_str!("../migrations/002_snippets.sql"),
];

/// A handle to the QuickShell SQLite database.
pub struct Store {
    pub(crate) conn: Connection,
}

impl Store {
    /// Opens a file-backed database, creating the parent directory and the file
    /// as needed, then applies any pending migrations.
    pub fn open(path: impl AsRef<Path>) -> Result<Store, StoreError> {
        let path = path.as_ref();
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent).map_err(|e| {
                    StoreError::Db(rusqlite::Error::SqliteFailure(
                        rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_CANTOPEN),
                        Some(format!("无法创建数据库目录 {}：{e}", parent.display())),
                    ))
                })?;
            }
        }

        let conn = Connection::open(path)?;
        Self::init(conn, true)
    }

    /// Opens a private in-memory database (no WAL) and applies migrations.
    pub fn open_in_memory() -> Result<Store, StoreError> {
        let conn = Connection::open_in_memory()?;
        Self::init(conn, false)
    }

    fn init(conn: Connection, is_file: bool) -> Result<Store, StoreError> {
        conn.execute_batch("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;")?;
        if is_file {
            conn.execute_batch("PRAGMA journal_mode = WAL;")?;
        }

        let mut store = Store { conn };
        store.migrate()?;
        Ok(store)
    }

    /// Applies pending migrations, tracking progress via `PRAGMA user_version`.
    fn migrate(&mut self) -> Result<(), StoreError> {
        let version: i64 = self
            .conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))?;

        // A database written by a newer application may contain columns or
        // invariants this build does not know about. Never silently run against
        // it: downgrading could corrupt data.
        if version > MIGRATIONS.len() as i64 {
            return Err(StoreError::Migration(
                "database is newer than this application".into(),
            ));
        }

        for (i, sql) in MIGRATIONS.iter().enumerate().skip(version as usize) {
            let target = (i + 1) as i64;
            let tx = self
                .conn
                .transaction()
                .map_err(|e| StoreError::Migration(e.to_string()))?;
            tx.execute_batch(sql)
                .map_err(|e| StoreError::Migration(e.to_string()))?;
            tx.pragma_update(None, "user_version", target)
                .map_err(|e| StoreError::Migration(e.to_string()))?;
            tx.commit()
                .map_err(|e| StoreError::Migration(e.to_string()))?;
        }

        Ok(())
    }

    /// Returns the current schema version (`PRAGMA user_version`).
    pub fn schema_version(&self) -> Result<i64, StoreError> {
        Ok(self
            .conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))?)
    }
}

/// The current UTC time as an RFC3339 string, used for all timestamps.
///
/// Fixed-width millisecond precision (`...Z`) keeps TEXT timestamp ordering
/// stable.
pub(crate) fn now_rfc3339() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

#[cfg(test)]
mod tests {
    use crate::{Store, StoreError};

    #[test]
    fn rejects_a_database_from_a_newer_application() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("quickshell.db");
        // Simulate a future application that has applied more migrations.
        let conn = rusqlite::Connection::open(&path).unwrap();
        conn.pragma_update(None, "user_version", 3).unwrap();
        drop(conn);

        match Store::open(&path) {
            Err(StoreError::Migration(message)) => {
                assert!(message.contains("newer than this application"));
            }
            Err(other) => panic!("unexpected error: {other:?}"),
            Ok(_) => panic!("a newer database must not be opened"),
        }
    }

    #[test]
    fn migration_sets_user_version_and_is_idempotent() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("quickshell.db");
        let store = Store::open(&path).unwrap();
        assert_eq!(store.schema_version().unwrap(), 2);
        drop(store);
        let store = Store::open(&path).unwrap();
        assert_eq!(store.schema_version().unwrap(), 2);
    }
}
