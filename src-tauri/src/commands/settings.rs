//! Application settings and metadata commands.

use tauri::State;

use crate::commands::with_store;
use crate::dto::{AppInfoDto, AppSettingsDto};
use crate::error::CommandError;
use crate::state::AppState;

#[tauri::command]
pub async fn get_settings(state: State<'_, AppState>) -> Result<AppSettingsDto, CommandError> {
    with_store(state.inner(), |store| Ok(store.get_settings()?)).await
}

#[tauri::command]
pub async fn update_settings(
    state: State<'_, AppState>,
    settings: AppSettingsDto,
) -> Result<AppSettingsDto, CommandError> {
    with_store(state.inner(), move |store| {
        Ok(store.update_settings(&settings)?)
    })
    .await
}

#[tauri::command]
pub fn get_app_info(state: State<'_, AppState>) -> AppInfoDto {
    AppInfoDto {
        version: env!("CARGO_PKG_VERSION").to_string(),
        app_data_dir: state.paths.app_data.to_string_lossy().into_owned(),
        app_log_dir: state.paths.app_log_dir.to_string_lossy().into_owned(),
    }
}
