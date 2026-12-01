use std::path::Path;

use rusqlite::Connection;

use crate::error::StoreError;

/// SQL migration scripts, applied in order: index `i` migrates the schema from
/// `user_version` `i` to `i + 1`.
const MIGRATIONS: &[&str] = &[
    include_str!("../migrations/001_init.sql"),
    include_str!("../migrations/002_snippets.sql"),
    include_str!("../migrations/003_session_logs_opt_in.sql"),
    include_str!("../migrations/004_network.sql"),
    include_str!("../migrations/005_agent.sql"),
];

/// A handle to the Klyro SQLite database.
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
    use crate::models::ThemeSetting;
    use crate::{Store, StoreError};

    #[test]
    fn rejects_a_database_from_a_newer_application() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("klyro.db");
        // Simulate a future application that has applied more migrations.
        let conn = rusqlite::Connection::open(&path).unwrap();
        conn.pragma_update(None, "user_version", 6).unwrap();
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
        let path = dir.path().join("klyro.db");
        let store = Store::open(&path).unwrap();
        assert_eq!(store.schema_version().unwrap(), 5);
        drop(store);
        let store = Store::open(&path).unwrap();
        assert_eq!(store.schema_version().unwrap(), 5);
    }

    #[test]
    fn upgrading_a_v1_database_preserves_existing_data() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("klyro.db");
        {
            let conn = rusqlite::Connection::open(&path).unwrap();
            conn.execute_batch(include_str!("../migrations/001_init.sql"))
                .unwrap();
            conn.execute(
                "INSERT INTO folders (id, name, sort_order, created_at, updated_at) \
                 VALUES ('f-1', '生产', 0, 't', 't')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO sessions \
                 (id, name, folder_id, host, port, user, auth_type, created_at, updated_at) \
                 VALUES ('s-1', 'web', 'f-1', 'example.com', 22, 'root', 'password', 't', 't')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO forwards (id, session_id, type, local_port) \
                 VALUES ('fw-1', 's-1', 'local', 3306)",
                [],
            )
            .unwrap();
            let settings = serde_json::json!({
                "theme": "light",
                "accent": "blue",
                "density": "compact",
                "terminalFont": "monospace",
                "terminalFontSize": 14,
                "terminalLineHeight": 1.4,
                "terminalCursor": "block",
                "terminalCursorBlink": true,
                "scrollback": 10000,
                "confirmClose": true,
            });
            conn.execute(
                "INSERT INTO settings (key, value) VALUES ('app', ?1)",
                rusqlite::params![settings.to_string()],
            )
            .unwrap();
            conn.pragma_update(None, "user_version", 1).unwrap();
        }

        let store = Store::open(&path).unwrap();

        assert_eq!(store.schema_version().unwrap(), 5);
        let folders = store.list_folders().unwrap();
        assert_eq!(folders.len(), 1);
        assert_eq!(folders[0].name, "生产");
        let sessions = store.list_sessions().unwrap();
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].host, "example.com");
        assert_eq!(sessions[0].folder_id.as_deref(), Some("f-1"));
        assert_eq!(sessions[0].forwards.len(), 1);
        assert_eq!(sessions[0].forwards[0].local_port, 3306);
        assert!(!sessions[0].log_enabled);
        assert_eq!(store.get_settings().unwrap().theme, ThemeSetting::Light);
    }

    #[test]
    fn migration_disables_existing_session_logging() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("klyro.db");
        {
            let conn = rusqlite::Connection::open(&path).unwrap();
            conn.execute_batch(include_str!("../migrations/001_init.sql"))
                .unwrap();
            conn.execute_batch(include_str!("../migrations/002_snippets.sql"))
                .unwrap();
            conn.execute(
                "INSERT INTO sessions \
                 (id, name, host, port, user, auth_type, log_enabled, created_at, updated_at) \
                 VALUES ('s-1', 'web', 'example.com', 22, 'root', 'password', 1, 't', 't')",
                [],
            )
            .unwrap();
            conn.pragma_update(None, "user_version", 2).unwrap();
        }

        let store = Store::open(&path).unwrap();

        assert_eq!(store.schema_version().unwrap(), 5);
        let sessions = store.list_sessions().unwrap();
        assert_eq!(sessions.len(), 1);
        assert!(!sessions[0].log_enabled);
    }

    #[test]
    fn migration_3_to_4_preserves_sessions_and_defaults_proxy_username() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("klyro.db");
        {
            let conn = rusqlite::Connection::open(&path).unwrap();
            conn.execute_batch(include_str!("../migrations/001_init.sql"))
                .unwrap();
            conn.execute_batch(include_str!("../migrations/002_snippets.sql"))
                .unwrap();
            conn.execute_batch(include_str!("../migrations/003_session_logs_opt_in.sql"))
                .unwrap();
            conn.execute(
                "INSERT INTO sessions \
                 (id, name, host, port, user, auth_type, created_at, updated_at) \
                 VALUES ('s-1', 'web', 'example.com', 22, 'root', 'password', 't', 't')",
                [],
            )
            .unwrap();
            conn.pragma_update(None, "user_version", 3).unwrap();
        }

        let store = Store::open(&path).unwrap();
        assert_eq!(store.schema_version().unwrap(), 5);
        let session = store.get_session("s-1").unwrap();
        assert_eq!(session.proxy_username, None);
        assert!(session.jump_sessions.is_empty());
    }

    #[test]
    fn migration_4_to_5_adds_agent_tables_and_preserves_data() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("klyro.db");
        {
            let conn = rusqlite::Connection::open(&path).unwrap();
            conn.execute_batch(include_str!("../migrations/001_init.sql"))
                .unwrap();
            conn.execute_batch(include_str!("../migrations/002_snippets.sql"))
                .unwrap();
            conn.execute_batch(include_str!("../migrations/003_session_logs_opt_in.sql"))
                .unwrap();
            conn.execute_batch(include_str!("../migrations/004_network.sql"))
                .unwrap();
            conn.execute(
                "INSERT INTO sessions \
                 (id, name, host, port, user, auth_type, created_at, updated_at) \
                 VALUES ('s-1', 'web', 'example.com', 22, 'root', 'password', 't', 't')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO settings (key, value) VALUES ('app', ?1)",
                rusqlite::params![serde_json::json!({
                    "theme": "light",
                    "accent": "blue",
                    "density": "compact",
                    "terminalFont": "monospace",
                    "terminalFontSize": 14,
                    "terminalLineHeight": 1.4,
                    "terminalCursor": "block",
                    "terminalCursorBlink": true,
                    "scrollback": 10000,
                    "confirmClose": true,
                })
                .to_string()],
            )
            .unwrap();
            conn.pragma_update(None, "user_version", 4).unwrap();
        }

        let store = Store::open(&path).unwrap();

        assert_eq!(store.schema_version().unwrap(), 5);
        assert_eq!(store.get_session("s-1").unwrap().host, "example.com");
        assert_eq!(store.get_settings().unwrap().theme, ThemeSetting::Light);
        for table in [
            "agent_sessions",
            "agent_messages",
            "agent_runs",
            "agent_run_steps",
            "agent_run_events",
        ] {
            let count: i64 = store
                .conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
                    rusqlite::params![table],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(count, 1, "missing table {table}");
        }
    }
}
