//! Shared application state managed by Tauri.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use quickshell_store::Store;

use crate::sftp::SftpManager;
use crate::terminal::TerminalManager;
use crate::vault::CredentialStore;

/// Absolute paths for the on-disk application data.
pub struct AppPaths {
    pub db: PathBuf,
    pub known_hosts: PathBuf,
    pub app_data: PathBuf,
}

/// State shared by every command.
pub struct AppState {
    pub store: Arc<Mutex<Store>>,
    pub vault: Arc<dyn CredentialStore>,
    pub paths: AppPaths,
    /// Serializes known_hosts reads/writes for connection tests and terminal
    /// connects.
    pub known_hosts_lock: tokio::sync::Mutex<()>,
    pub terminals: TerminalManager,
    /// Reusable SFTP browsing session per live terminal.
    pub sftp: SftpManager,
}

impl AppState {
    pub fn new(store: Store, vault: Arc<dyn CredentialStore>, paths: AppPaths) -> Self {
        let terminals = TerminalManager::default();
        let sftp = SftpManager::new(terminals.clone());
        AppState {
            store: Arc::new(Mutex::new(store)),
            vault,
            paths,
            known_hosts_lock: tokio::sync::Mutex::new(()),
            terminals,
            sftp,
        }
    }
}
