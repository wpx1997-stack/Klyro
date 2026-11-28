//! Application log commands.

use tauri::State;

use crate::error::CommandError;
use crate::logging::sanitize_log_field;
use crate::state::AppState;

/// Writes a frontend error or diagnostic to the rotating application log.
///
/// This command intentionally has no network side effects and never echoes
/// anything back to the caller.
#[tauri::command]
pub fn log_frontend(
    level: String,
    message: String,
    context: Option<String>,
) -> Result<(), CommandError> {
    let message = sanitize_log_field(&message, 4096);
    if message.is_empty() {
        return Ok(());
    }
    let detail = context
        .map(|value| sanitize_log_field(&value, 2048))
        .filter(|value| !value.is_empty())
        .map(|value| format!(" | {value}"))
        .unwrap_or_default();

    match level.trim().to_ascii_lowercase().as_str() {
        "trace" => log::trace!("frontend: {message}{detail}"),
        "debug" => log::debug!("frontend: {message}{detail}"),
        "warn" => log::warn!("frontend: {message}{detail}"),
        "error" => log::error!("frontend: {message}{detail}"),
        _ => log::info!("frontend: {message}{detail}"),
    }
    Ok(())
}

/// Opens the directory that contains the rotating application log.
#[tauri::command]
pub async fn open_app_logs_folder(state: State<'_, AppState>) -> Result<(), CommandError> {
    let dir = state.paths.app_log_dir.clone();
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|error| CommandError::internal(format!("创建应用日志目录失败：{error}")))?;
    super::session_logs::open_folder(&dir).map_err(CommandError::internal)
}
