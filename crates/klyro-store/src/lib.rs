//! `klyro-store` — UI-independent SQLite persistence for Klyro.
//!
//! This crate owns the database connection, migrations, and repositories for
//! the M1 data model (folders, sessions, forwards, settings). It does not
//! depend on Tauri or SSH and stores no secrets.

pub mod agent;
pub mod error;
pub mod models;

mod db;
mod folders;
mod sessions;
mod settings;
mod snippets;

pub use db::Store;
pub use error::StoreError;
pub use models::{
    Accent, AgentMode, AgentPreset, AgentProfile, AgentSettings, AppSettings, AuthType,
    CursorStyle, Density, Folder, Forward, ForwardInput, ForwardType, ProxyType, Session,
    SessionInput, Snippet, ThemeSetting, AGENT_DEFAULT_PROFILE_ID, AGENT_MAX_PROFILES,
};
