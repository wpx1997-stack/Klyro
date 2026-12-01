//! Klyro Tauri application entry point.

pub mod commands;
pub mod dto;
pub mod error;
pub mod logging;
pub mod migrate;
pub mod secrets;
pub mod services;
pub mod sftp;
pub mod state;
pub mod tail;
pub mod terminal;
pub mod vault;

use std::sync::Arc;

use tauri::Manager;
use tauri_plugin_dialog::DialogExt;

use crate::state::{AppPaths, AppState};
use crate::vault::CredentialStore;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            tauri_plugin_log::Builder::new()
                // Replace the default targets: otherwise the default
                // `Klyro.log` and our `klyro.log` are the same file on
                // case-insensitive Windows.
                .targets([tauri_plugin_log::Target::new(
                    tauri_plugin_log::TargetKind::LogDir {
                        file_name: Some("klyro".to_string()),
                    },
                )])
                .max_file_size(5 * 1024 * 1024)
                .rotation_strategy(tauri_plugin_log::RotationStrategy::KeepSome(5))
                .level(logging::log_level_from_env())
                .build(),
        )
        .setup(|app| {
            logging::install_panic_hook();
            let paths = match resolve_paths(app) {
                Ok(paths) => paths,
                Err(message) => {
                    show_fatal(app, message);
                    return Ok(());
                }
            };

            let store = match klyro_store::Store::open(&paths.db) {
                Ok(store) => store,
                Err(error) => {
                    show_fatal(app, format!("无法初始化数据库：{error}"));
                    return Ok(());
                }
            };

            log::info!(
                "Klyro {} starting on {}-{}; app_data={}; session_logs={}; app_logs={}",
                env!("CARGO_PKG_VERSION"),
                std::env::consts::OS,
                std::env::consts::ARCH,
                paths.app_data.display(),
                paths.logs.display(),
                paths.app_log_dir.display(),
            );
            match store.schema_version() {
                Ok(version) => log::info!("database schema version: {version}"),
                Err(error) => log::warn!("could not read database schema version: {error}"),
            }

            let vault: Arc<dyn CredentialStore> = Arc::new(crate::vault::KeyringStore::new());
            app.manage(AppState::new(store, vault, paths));

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::clipboard::read_clipboard_files,
            commands::folders::list_folders,
            commands::folders::create_folder,
            commands::folders::rename_folder,
            commands::folders::delete_folder,
            commands::sessions::list_sessions,
            commands::sessions::create_session,
            commands::sessions::update_session,
            commands::sessions::delete_session,
            commands::sessions::duplicate_session,
            commands::network::list_network_status,
            commands::network::start_forward,
            commands::network::stop_forward,
            commands::settings::get_settings,
            commands::settings::update_settings,
            commands::settings::get_app_info,
            commands::agent::agent_api_key_state,
            commands::agent::agent_reveal_api_key,
            commands::agent::agent_set_api_key,
            commands::agent::agent_clear_api_key,
            commands::agent::agent_test_connection,
            commands::agent_chat::agent_list_sessions,
            commands::agent_chat::agent_create_session,
            commands::agent_chat::agent_delete_session,
            commands::agent_chat::agent_session_messages,
            commands::agent_chat::agent_set_session_mode,
            commands::agent_chat::agent_chat,
            commands::agent_chat::agent_chat_stop,
            commands::snippets::list_snippets,
            commands::snippets::create_snippet,
            commands::snippets::update_snippet,
            commands::snippets::delete_snippet,
            commands::snippets::mark_snippet_used,
            commands::session_logs::list_session_logs,
            commands::session_logs::read_session_log,
            commands::session_logs::export_session_log,
            commands::session_logs::delete_session_log,
            commands::session_logs::start_session_log,
            commands::session_logs::pause_session_log,
            commands::session_logs::session_log_status,
            commands::session_logs::stop_all_session_logs,
            commands::session_logs::open_session_logs_folder,
            commands::app_logs::log_frontend,
            commands::app_logs::open_app_logs_folder,
            commands::tail::start_log_tail,
            commands::tail::stop_log_tail,
            commands::tail::stop_all_log_tails,
            commands::window::set_window_chrome_color,
            commands::connection::test_connection,
            commands::terminal::connect_session,
            commands::terminal::terminal_write,
            commands::terminal::terminal_resize,
            commands::terminal::disconnect_terminal,
            commands::sftp::sftp_list,
            commands::sftp::sftp_stat,
            commands::sftp::sftp_canonicalize,
            commands::sftp::sftp_mkdir,
            commands::sftp::sftp_create_file,
            commands::sftp::sftp_rename,
            commands::sftp::sftp_remove,
            commands::sftp::sftp_chmod,
            commands::sftp::sftp_read_text,
            commands::sftp::sftp_write_text,
            commands::sftp::sftp_preflight_upload,
            commands::sftp::sftp_upload,
            commands::sftp::sftp_preflight_download,
            commands::sftp::sftp_download,
            commands::sftp::sftp_cancel_transfer,
            commands::sftp::sftp_cancel_file,
            commands::sftp::sftp_discard_plan,
            commands::sftp::sftp_close,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

/// Resolves the app-data directory and the paths derived from it.
fn resolve_paths(app: &tauri::App) -> Result<AppPaths, String> {
    let app_data = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法确定应用数据目录：{e}"))?;
    std::fs::create_dir_all(&app_data)
        .map_err(|e| format!("无法创建应用数据目录 {}：{e}", app_data.display()))?;
    match migrate::migrate_legacy_data(&app_data) {
        Ok(true) => log::info!(
            "migrated QuickShell sessions and known_hosts into {}",
            app_data.display()
        ),
        Ok(false) => {}
        Err(error) => log::warn!("could not migrate legacy QuickShell data: {error}"),
    }
    let logs = app_data.join("logs");
    std::fs::create_dir_all(&logs)
        .map_err(|e| format!("无法创建日志目录 {}：{e}", logs.display()))?;
    let app_log_dir = app
        .path()
        .app_log_dir()
        .map_err(|e| format!("无法确定应用日志目录：{e}"))?;
    std::fs::create_dir_all(&app_log_dir)
        .map_err(|e| format!("无法创建应用日志目录 {}：{e}", app_log_dir.display()))?;
    Ok(AppPaths {
        db: app_data.join("klyro.db"),
        known_hosts: app_data.join("known_hosts"),
        logs,
        app_data,
        app_log_dir,
    })
}

/// Shows a non-blocking error dialog and exits after the user acknowledges it.
///
/// `blocking_show` must not run on the main thread; the async `show` here runs
/// through the event loop, so it is safe to call from `setup`.
fn show_fatal(app: &tauri::App, message: String) {
    eprintln!("Klyro 启动失败：{message}");
    let handle = app.handle().clone();
    handle
        .dialog()
        .message(message)
        .title("Klyro")
        .kind(tauri_plugin_dialog::MessageDialogKind::Error)
        .show(move |_| handle.exit(1));
}

#[cfg(test)]
mod tests {
    /// Initial windows must fit the monitor work area (taskbar excluded),
    /// otherwise the status bar starts off-screen on smaller/scaled displays.
    #[test]
    fn initial_window_fits_the_work_area() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let window = &config["app"]["windows"][0];
        assert_eq!(window["center"], true);
        assert!(
            window["preventOverflow"].is_object() || window["preventOverflow"] == true,
            "window must enable preventOverflow"
        );
    }
}
