//! Session log file commands and path validation.

use std::path::{Path, PathBuf};
use std::process::Command;

use tauri::State;
use tokio::io::{AsyncReadExt, AsyncSeekExt};

use crate::commands::with_store;
use crate::error::CommandError;
use crate::state::AppState;
use crate::terminal::logs::list_log_files;
use crate::terminal::{
    SessionLogContent, SessionLogContext, SessionLogFile, SessionLogStatus, sanitize_log_bytes,
};

const PREVIEW_MAX_BYTES: u64 = 512 * 1024;

#[tauri::command]
pub async fn list_session_logs(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<Vec<SessionLogFile>, CommandError> {
    let dir = session_dir(&state, &session_id)?;
    let active = state.session_logs.active_paths();
    Ok(list_log_files(&dir, &active).await)
}

#[tauri::command]
pub async fn read_session_log(
    state: State<'_, AppState>,
    session_id: String,
    name: String,
) -> Result<SessionLogContent, CommandError> {
    let path = resolve_log_path(&state.paths.logs, &session_id, &name)?;
    if !path.is_file() {
        return Err(CommandError::new("not_found", "日志文件不存在"));
    }
    let (content, truncated) = read_log_tail(&path, PREVIEW_MAX_BYTES)
        .await
        .map_err(|error| CommandError::internal(error.to_string()))?;
    Ok(SessionLogContent { content, truncated })
}

#[tauri::command]
pub async fn export_session_log(
    state: State<'_, AppState>,
    session_id: String,
    name: String,
    target: String,
) -> Result<(), CommandError> {
    if target.trim().is_empty() {
        return Err(CommandError::new("invalid_input", "导出路径不能为空"));
    }
    let path = resolve_log_path(&state.paths.logs, &session_id, &name)?;
    let bytes = tokio::fs::read(&path)
        .await
        .map_err(|error| CommandError::internal(format!("读取日志失败：{error}")))?;
    let text = sanitize_log_bytes(&bytes);
    tokio::fs::write(&target, text)
        .await
        .map_err(|error| CommandError::internal(format!("写入导出文件失败：{error}")))?;
    Ok(())
}

#[tauri::command]
pub async fn delete_session_log(
    state: State<'_, AppState>,
    session_id: String,
    name: String,
) -> Result<(), CommandError> {
    let path = resolve_log_path(&state.paths.logs, &session_id, &name)?;
    if state.session_logs.active_paths().contains(&path) {
        return Err(CommandError::new("invalid_input", "正在记录的日志不能删除"));
    }
    tokio::fs::remove_file(&path)
        .await
        .map_err(|error| CommandError::internal(format!("删除日志失败：{error}")))?;
    Ok(())
}

#[tauri::command]
pub async fn start_session_log(
    state: State<'_, AppState>,
    terminal_id: String,
    session_id: String,
) -> Result<SessionLogStatus, CommandError> {
    if state.terminals.client(&terminal_id).await.is_none() {
        return Err(CommandError::new("not_found", "终端已断开"));
    }
    let session = with_store(state.inner(), move |store| {
        Ok::<_, CommandError>(store.get_session(&session_id)?)
    })
    .await?;
    let context = SessionLogContext::from_session(&session);
    state
        .session_logs
        .start(&terminal_id, &context, &state.paths.logs)
        .await
        .map_err(CommandError::internal)
}

#[tauri::command]
pub async fn pause_session_log(
    state: State<'_, AppState>,
    terminal_id: String,
) -> Result<SessionLogStatus, CommandError> {
    Ok(state.session_logs.pause(&terminal_id).await)
}

#[tauri::command]
pub fn session_log_status(state: State<'_, AppState>, terminal_id: String) -> SessionLogStatus {
    state.session_logs.status(&terminal_id)
}

#[tauri::command]
pub async fn stop_all_session_logs(state: State<'_, AppState>) -> Result<(), CommandError> {
    state.session_logs.stop_all().await;
    Ok(())
}

#[tauri::command]
pub async fn open_session_logs_folder(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), CommandError> {
    let dir = session_dir(&state, &session_id)?;
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|error| CommandError::internal(format!("创建日志目录失败：{error}")))?;
    open_folder(&dir).map_err(CommandError::internal)
}

fn session_dir(state: &AppState, session_id: &str) -> Result<PathBuf, CommandError> {
    if !is_safe_component(session_id) {
        return Err(CommandError::new("invalid_input", "会话 id 无效"));
    }
    Ok(state.paths.logs.join(session_id))
}

fn resolve_log_path(root: &Path, session_id: &str, name: &str) -> Result<PathBuf, CommandError> {
    if !is_safe_component(session_id) || !is_safe_component(name) {
        return Err(CommandError::new("invalid_input", "日志文件名无效"));
    }
    if !name.ends_with(".log") {
        return Err(CommandError::new("invalid_input", "日志文件名无效"));
    }
    Ok(root.join(session_id).join(name))
}

fn is_safe_component(value: &str) -> bool {
    !value.is_empty()
        && value != "."
        && value != ".."
        && !value.contains('/')
        && !value.contains('\\')
        && !value.contains(':')
        && !value.chars().any(|ch| ch.is_control())
}

async fn read_log_tail(path: &Path, max_bytes: u64) -> std::io::Result<(String, bool)> {
    let mut file = tokio::fs::File::open(path).await?;
    let len = file.metadata().await?.len();
    let start = len.saturating_sub(max_bytes);
    file.seek(std::io::SeekFrom::Start(start)).await?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).await?;
    Ok((sanitize_log_bytes(&bytes), len > max_bytes))
}

pub(crate) fn open_folder(path: &Path) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    let mut command = {
        let mut command = Command::new("explorer");
        command.arg(path);
        command
    };
    #[cfg(target_os = "macos")]
    let mut command = {
        let mut command = Command::new("open");
        command.arg(path);
        command
    };
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    let mut command = {
        let mut command = Command::new("xdg-open");
        command.arg(path);
        command
    };
    command
        .spawn()
        .map(|_| ())
        .map_err(|error| format!("无法打开日志目录：{error}"))
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use super::{read_log_tail, resolve_log_path};

    #[test]
    fn resolve_log_path_rejects_traversal_and_wrong_suffix() {
        let root = Path::new("C:/logs");
        assert!(resolve_log_path(root, "s-1", "20260101-000000-abcdef12.log").is_ok());
        assert!(resolve_log_path(root, "s-1", "../x.log").is_err());
        assert!(resolve_log_path(root, "..", "x.log").is_err());
        assert!(resolve_log_path(root, "s-1", "a/b.log").is_err());
        assert!(resolve_log_path(root, "s-1", "a\\b.log").is_err());
        assert!(resolve_log_path(root, "s-1", "x.txt").is_err());
    }

    #[tokio::test]
    async fn read_log_tail_returns_only_the_end() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("x.log");
        tokio::fs::write(&path, vec![b'a'; 1024]).await.unwrap();

        let (content, truncated) = read_log_tail(&path, 100).await.unwrap();

        assert!(truncated);
        assert_eq!(content.len(), 100);
        assert!(content.chars().all(|ch| ch == 'a'));
    }
}
