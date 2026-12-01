//! Shared application state managed by Tauri.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use klyro_store::Store;

use crate::services::agent_chat::AgentChatManager;
use crate::services::forwards::ForwardManager;
use crate::sftp::SftpManager;
use crate::tail::LogTailManager;
use crate::terminal::SessionLogManager;
use crate::terminal::TerminalManager;
use crate::vault::CredentialStore;

/// Absolute paths for the on-disk application data.
pub struct AppPaths {
    pub db: PathBuf,
    pub known_hosts: PathBuf,
    pub app_data: PathBuf,
    pub logs: PathBuf,
    /// OS log directory used by the rotating application log.
    pub app_log_dir: PathBuf,
}

/// State shared by every command.
pub struct AppState {
    pub store: Arc<Mutex<Store>>,
    pub vault: Arc<dyn CredentialStore>,
    pub paths: AppPaths,
    /// Serializes known_hosts reads/writes for connection tests and terminal
    /// connects.
    pub known_hosts_lock: Arc<tokio::sync::Mutex<()>>,
    pub terminals: TerminalManager,
    /// Per-terminal session log recording state.
    pub session_logs: SessionLogManager,
    /// Remote log tail channels keyed by tail id.
    pub tail: LogTailManager,
    /// Reusable SFTP browsing session per live terminal.
    pub sftp: SftpManager,
    /// Per-session forwarding hosts and their rules.
    pub forwards: ForwardManager,
    /// Single active Agent chat run per session.
    pub agent_chat: AgentChatManager,
}

impl AppState {
    pub fn new(store: Store, vault: Arc<dyn CredentialStore>, paths: AppPaths) -> Self {
        let terminals = TerminalManager::default();
        let sftp = SftpManager::new(terminals.clone());
        let known_hosts_lock = Arc::new(tokio::sync::Mutex::new(()));
        let forwards = ForwardManager::new(Arc::clone(&known_hosts_lock));
        AppState {
            store: Arc::new(Mutex::new(store)),
            vault,
            paths,
            known_hosts_lock,
            terminals,
            session_logs: SessionLogManager::default(),
            tail: LogTailManager::default(),
            sftp,
            forwards,
            agent_chat: AgentChatManager::default(),
        }
    }
}
