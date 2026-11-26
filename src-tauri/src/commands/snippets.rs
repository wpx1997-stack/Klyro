//! Quick command (snippet) commands.

use tauri::State;
use uuid::Uuid;

use crate::commands::with_store;
use crate::dto::{SnippetDto, SnippetFormDto};
use crate::error::CommandError;
use crate::state::AppState;

#[tauri::command]
pub async fn list_snippets(state: State<'_, AppState>) -> Result<Vec<SnippetDto>, CommandError> {
    with_store(state.inner(), |store| {
        Ok(store
            .list_snippets()?
            .into_iter()
            .map(SnippetDto::from)
            .collect())
    })
    .await
}

#[tauri::command]
pub async fn create_snippet(
    state: State<'_, AppState>,
    form: SnippetFormDto,
) -> Result<SnippetDto, CommandError> {
    with_store(state.inner(), move |store| {
        let id = Uuid::new_v4().to_string();
        Ok(SnippetDto::from(store.create_snippet(
            &id,
            &form.name,
            &form.command,
            &form.category,
            &form.description,
        )?))
    })
    .await
}

#[tauri::command]
pub async fn update_snippet(
    state: State<'_, AppState>,
    id: String,
    form: SnippetFormDto,
) -> Result<SnippetDto, CommandError> {
    with_store(state.inner(), move |store| {
        Ok(SnippetDto::from(store.update_snippet(
            &id,
            &form.name,
            &form.command,
            &form.category,
            &form.description,
        )?))
    })
    .await
}

#[tauri::command]
pub async fn delete_snippet(state: State<'_, AppState>, id: String) -> Result<(), CommandError> {
    with_store(state.inner(), move |store| Ok(store.delete_snippet(&id)?)).await
}

#[tauri::command]
pub async fn mark_snippet_used(
    state: State<'_, AppState>,
    id: String,
) -> Result<SnippetDto, CommandError> {
    with_store(state.inner(), move |store| {
        Ok(SnippetDto::from(store.mark_snippet_used(&id)?))
    })
    .await
}
