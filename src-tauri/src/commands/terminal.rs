//! Terminal connection and byte-stream commands.

use std::sync::Arc;

use tauri::State;
use tauri::ipc::{Channel, InvokeResponseBody};

use crate::dto::{ConnectSessionRequest, ConnectSessionResult};
use crate::error::CommandError;
use crate::services::terminal as terminal_service;
use crate::state::{AppPaths, AppState};
use crate::terminal::{TerminalCommand, TerminalEvent};

/// Opens an interactive terminal for a saved session.
#[tauri::command]
pub async fn connect_session(
    state: State<'_, AppState>,
    request: ConnectSessionRequest,
    on_data: Channel<InvokeResponseBody>,
    on_event: Channel<TerminalEvent>,
) -> Result<ConnectSessionResult, CommandError> {
    let app = state.inner();
    let paths = AppPaths {
        db: app.paths.db.clone(),
        known_hosts: app.paths.known_hosts.clone(),
        app_data: app.paths.app_data.clone(),
        logs: app.paths.logs.clone(),
        app_log_dir: app.paths.app_log_dir.clone(),
    };
    terminal_service::connect(
        Arc::clone(&app.store),
        Arc::clone(&app.vault),
        paths,
        &app.known_hosts_lock,
        app.terminals.clone(),
        app.session_logs.clone(),
        app.tail.clone(),
        app.forwards.clone(),
        request,
        on_data,
        on_event,
    )
    .await
}

/// Sends raw input bytes to a terminal.
#[tauri::command]
pub async fn terminal_write(
    state: State<'_, AppState>,
    terminal_id: String,
    data: Vec<u8>,
) -> Result<(), CommandError> {
    state
        .terminals
        .send(&terminal_id, TerminalCommand::Write(data))
        .await
}

/// Tells the remote PTY about a new size. The size is clamped to 2–500.
#[tauri::command]
pub async fn terminal_resize(
    state: State<'_, AppState>,
    terminal_id: String,
    cols: u32,
    rows: u32,
) -> Result<(), CommandError> {
    let (cols, rows) = terminal_service::clamp_size(cols, rows);
    state
        .terminals
        .send(&terminal_id, TerminalCommand::Resize { cols, rows })
        .await
}

/// Closes a terminal. Missing ids are ignored, so repeated calls succeed.
#[tauri::command]
pub async fn disconnect_terminal(
    state: State<'_, AppState>,
    terminal_id: String,
) -> Result<(), CommandError> {
    state.tail.stop_terminal(&terminal_id);
    state.forwards.release(&terminal_id).await;
    state.terminals.disconnect(&terminal_id).await;
    Ok(())
}
