//! Folder (session group) commands.

use tauri::State;
use uuid::Uuid;

use crate::commands::with_store;
use crate::dto::FolderDto;
use crate::error::CommandError;
use crate::state::AppState;

#[tauri::command]
pub async fn list_folders(state: State<'_, AppState>) -> Result<Vec<FolderDto>, CommandError> {
    with_store(state.inner(), |store| {
        Ok(store
            .list_folders()?
            .into_iter()
            .map(FolderDto::from)
            .collect())
    })
    .await
}

#[tauri::command]
pub async fn create_folder(
    state: State<'_, AppState>,
    name: String,
) -> Result<FolderDto, CommandError> {
    with_store(state.inner(), move |store| {
        let id = Uuid::new_v4().to_string();
        Ok(FolderDto::from(store.create_folder(&id, &name, None)?))
    })
    .await
}

#[tauri::command]
pub async fn rename_folder(
    state: State<'_, AppState>,
    id: String,
    name: String,
) -> Result<FolderDto, CommandError> {
    with_store(state.inner(), move |store| {
        Ok(FolderDto::from(store.rename_folder(&id, &name)?))
    })
    .await
}

#[tauri::command]
pub async fn delete_folder(state: State<'_, AppState>, id: String) -> Result<(), CommandError> {
    with_store(state.inner(), move |store| Ok(store.delete_folder(&id)?)).await
}
