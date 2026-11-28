//! Session CRUD commands.

use tauri::State;

use crate::commands::with_store_and_vault;
use crate::dto::{SessionDto, SessionFormDto};
use crate::error::CommandError;
use crate::services::sessions;
use crate::state::AppState;

#[tauri::command]
pub async fn list_sessions(state: State<'_, AppState>) -> Result<Vec<SessionDto>, CommandError> {
    with_store_and_vault(state.inner(), |store, vault| sessions::list(store, vault)).await
}

#[tauri::command]
pub async fn create_session(
    state: State<'_, AppState>,
    form: SessionFormDto,
) -> Result<SessionDto, CommandError> {
    let session = with_store_and_vault(state.inner(), move |store, vault| {
        sessions::create(store, vault, form)
    })
    .await?;
    log::info!("session created: id={}", session.id);
    Ok(session)
}

#[tauri::command]
pub async fn update_session(
    state: State<'_, AppState>,
    id: String,
    form: SessionFormDto,
) -> Result<SessionDto, CommandError> {
    // Only the fact that secrets changed is logged, never a value.
    let secrets_changed = form.password.is_some()
        || form.passphrase.is_some()
        || form.proxy_password.is_some()
        || form.clear_password
        || form.clear_passphrase
        || form.clear_proxy_password;
    let update_id = id.clone();
    let outcome = with_store_and_vault(state.inner(), move |store, vault| {
        sessions::update(store, vault, &update_id, form)
    })
    .await?;
    log::info!(
        "session updated: id={} secrets_changed={} network_changed={}",
        id,
        secrets_changed,
        outcome.network_changed
    );
    if outcome.network_changed {
        state.forwards.reset(&id).await;
    }
    Ok(outcome.session)
}

#[tauri::command]
pub async fn delete_session(state: State<'_, AppState>, id: String) -> Result<(), CommandError> {
    let delete_id = id.clone();
    with_store_and_vault(state.inner(), move |store, vault| {
        sessions::delete(store, vault, &delete_id)
    })
    .await?;
    state.forwards.remove_session(&id).await;
    log::info!("session deleted: id={id}");
    Ok(())
}

#[tauri::command]
pub async fn duplicate_session(
    state: State<'_, AppState>,
    id: String,
) -> Result<SessionDto, CommandError> {
    let source_id = id.clone();
    let copy = with_store_and_vault(state.inner(), move |store, vault| {
        sessions::duplicate(store, vault, &source_id)
    })
    .await?;
    log::info!("session duplicated: source={} copy={}", id, copy.id);
    Ok(copy)
}
