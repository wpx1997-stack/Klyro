//! Connection-test command.

use std::sync::Arc;

use tauri::State;

use crate::dto::{TestConnectionRequest, TestConnectionResult};
use crate::error::CommandError;
use crate::services::connection;
use crate::state::{AppPaths, AppState};

#[tauri::command]
pub async fn test_connection(
    state: State<'_, AppState>,
    request: TestConnectionRequest,
) -> Result<TestConnectionResult, CommandError> {
    let app = state.inner();
    let paths = AppPaths {
        db: app.paths.db.clone(),
        known_hosts: app.paths.known_hosts.clone(),
        app_data: app.paths.app_data.clone(),
        logs: app.paths.logs.clone(),
        app_log_dir: app.paths.app_log_dir.clone(),
    };
    connection::test(
        Arc::clone(&app.store),
        Arc::clone(&app.vault),
        paths,
        &app.known_hosts_lock,
        request,
    )
    .await
}
