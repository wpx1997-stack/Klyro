//! Remote log tail commands.

use tauri::State;
use tauri::ipc::Channel;

use crate::error::CommandError;
use crate::state::AppState;
use crate::tail::TailEvent;

#[tauri::command]
pub async fn start_log_tail(
    state: State<'_, AppState>,
    terminal_id: String,
    path: String,
    on_event: Channel<TailEvent>,
) -> Result<String, CommandError> {
    let client = state
        .terminals
        .client(&terminal_id)
        .await
        .ok_or_else(|| CommandError::new("not_found", "终端已断开"))?;
    state.tail.start(&terminal_id, client, path, on_event).await
}

#[tauri::command]
pub fn stop_log_tail(state: State<'_, AppState>, tail_id: String) {
    state.tail.stop(&tail_id);
}

#[tauri::command]
pub fn stop_all_log_tails(state: State<'_, AppState>) {
    state.tail.stop_all();
}
