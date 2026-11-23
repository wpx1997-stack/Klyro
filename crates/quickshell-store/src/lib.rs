//! `quickshell-store` — UI-independent SQLite persistence for QuickShell.
//!
//! This crate owns the database connection, migrations, and repositories for
//! the M1 data model (folders, sessions, forwards, settings). It does not
//! depend on Tauri or SSH and stores no secrets.

pub mod error;
pub mod models;

mod db;
mod folders;

pub use db::Store;
pub use error::StoreError;
pub use models::Folder;
