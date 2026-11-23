//! Tauri command modules.

pub mod folders;
pub mod settings;

use std::sync::Arc;

use quickshell_store::Store;

use crate::error::CommandError;
use crate::state::AppState;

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
