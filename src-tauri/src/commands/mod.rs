//! Tauri command modules.

pub mod agent;
pub mod agent_chat;
pub mod app_logs;
pub mod clipboard;
pub mod connection;
pub mod folders;
pub mod network;
pub mod session_logs;
pub mod sessions;
pub mod settings;
pub mod sftp;
pub mod snippets;
pub mod tail;
pub mod terminal;
pub mod window;

use std::sync::Arc;

use klyro_store::Store;

use crate::error::CommandError;
use crate::state::AppState;
use crate::vault::CredentialStore;

/// Runs `f` with a mutable [`Store`] guard on the blocking thread pool, so
/// SQLite work never blocks the async runtime or the UI thread.
pub(crate) async fn with_store<T, F>(state: &AppState, f: F) -> Result<T, CommandError>
where
    T: Send + 'static,
    F: FnOnce(&mut Store) -> Result<T, CommandError> + Send + 'static,
{
    let store = Arc::clone(&state.store);
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = store
            .lock()
            .map_err(|_| CommandError::internal("存储锁不可用"))?;
        f(&mut guard)
    })
    .await
    .map_err(|e| CommandError::internal(e.to_string()))?
}

/// Like [`with_store`], but takes the shared handle directly so spawned tasks
/// (which cannot borrow `AppState`) can persist results.
pub(crate) async fn with_store_arc<T, F>(
    store: Arc<std::sync::Mutex<Store>>,
    f: F,
) -> Result<T, CommandError>
where
    T: Send + 'static,
    F: FnOnce(&mut Store) -> Result<T, CommandError> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = store
            .lock()
            .map_err(|_| CommandError::internal("存储锁不可用"))?;
        f(&mut guard)
    })
    .await
    .map_err(|error| CommandError::internal(error.to_string()))?
}

/// Like [`with_store`], but also hands the shared [`CredentialStore`] to the
/// closure, for commands that touch both SQLite and the credential store.
pub(crate) async fn with_store_and_vault<T, F>(state: &AppState, f: F) -> Result<T, CommandError>
where
    T: Send + 'static,
    F: FnOnce(&mut Store, &dyn CredentialStore) -> Result<T, CommandError> + Send + 'static,
{
    let store = Arc::clone(&state.store);
    let vault = Arc::clone(&state.vault);
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = store
            .lock()
            .map_err(|_| CommandError::internal("存储锁不可用"))?;
        f(&mut guard, vault.as_ref())
    })
    .await
    .map_err(|e| CommandError::internal(e.to_string()))?
}
