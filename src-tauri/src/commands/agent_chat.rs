//! Agent conversation CRUD, chat, and stop commands.
//!
//! The chat path only uses the model provider and SQLite; it never references
//! the SSH command runner.

use klyro_store::agent::{AgentMessage, AgentSession};
use klyro_store::models::AgentMode;
use klyro_store::Store;
use tauri::State;
use uuid::Uuid;

use crate::commands::with_store;
use crate::dto::AgentCreateSessionRequest;
use crate::error::CommandError;
use crate::services::agent_chat::AgentChatManager;
use crate::state::AppState;

pub const DEFAULT_TITLE: &str = "新对话";

fn create_session(
    store: &mut Store,
    request: AgentCreateSessionRequest,
) -> Result<AgentSession, CommandError> {
    if let Some(id) = request.terminal_session_id.as_deref() {
        store
            .get_session(id)
            .map_err(|_| CommandError::new("invalid_input", "绑定的 SSH 会话不存在"))?;
    }
    let mode = store.get_settings()?.agent.default_mode;
    let title = request
        .title
        .as_deref()
        .map(str::trim)
        .filter(|title| !title.is_empty())
        .unwrap_or(DEFAULT_TITLE);
    Ok(store.create_agent_session(
        &Uuid::new_v4().to_string(),
        title,
        mode,
        request.terminal_session_id.as_deref(),
    )?)
}

fn list_sessions(store: &Store) -> Result<Vec<AgentSession>, CommandError> {
    Ok(store.list_agent_sessions()?)
}

fn messages(store: &Store, session_id: &str) -> Result<Vec<AgentMessage>, CommandError> {
    store.get_agent_session(session_id)?;
    Ok(store.list_agent_messages(session_id)?)
}

fn set_mode(
    store: &mut Store,
    session_id: &str,
    mode: AgentMode,
) -> Result<AgentSession, CommandError> {
    store.get_agent_session(session_id)?;
    store.set_agent_session_mode(session_id, mode)?;
    Ok(store.get_agent_session(session_id)?)
}

fn delete_session(
    store: &mut Store,
    manager: &AgentChatManager,
    session_id: &str,
) -> Result<(), CommandError> {
    store.get_agent_session(session_id)?;
    manager.stop(session_id);
    store.delete_agent_session(session_id)?;
    Ok(())
}

#[tauri::command]
pub async fn agent_list_sessions(
    state: State<'_, AppState>,
) -> Result<Vec<AgentSession>, CommandError> {
    with_store(state.inner(), |store| list_sessions(store)).await
}

#[tauri::command]
pub async fn agent_create_session(
    state: State<'_, AppState>,
    request: AgentCreateSessionRequest,
) -> Result<AgentSession, CommandError> {
    with_store(state.inner(), move |store| create_session(store, request)).await
}

#[tauri::command]
pub async fn agent_delete_session(
    state: State<'_, AppState>,
    id: String,
) -> Result<(), CommandError> {
    let manager = state.agent_chat.clone();
    with_store(state.inner(), move |store| {
        delete_session(store, &manager, &id)
    })
    .await
}

#[tauri::command]
pub async fn agent_session_messages(
    state: State<'_, AppState>,
    id: String,
) -> Result<Vec<AgentMessage>, CommandError> {
    with_store(state.inner(), move |store| messages(store, &id)).await
}

#[tauri::command]
pub async fn agent_set_session_mode(
    state: State<'_, AppState>,
    id: String,
    mode: AgentMode,
) -> Result<AgentSession, CommandError> {
    with_store(state.inner(), move |store| set_mode(store, &id, mode)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use klyro_store::agent::AgentRole;
    use klyro_store::models::{AuthType, ProxyType, SessionInput};

    fn saved_session(store: &mut Store, id: &str) {
        store
            .create_session(
                id,
                &SessionInput {
                    name: "saved".into(),
                    folder_id: None,
                    host: "web-01".into(),
                    port: 22,
                    user: "deploy".into(),
                    auth_type: AuthType::Password,
                    key_path: None,
                    proxy_type: ProxyType::None,
                    proxy_host: None,
                    proxy_port: None,
                    proxy_username: None,
                    jump_host: None,
                    jump_sessions: Vec::new(),
                    keepalive: 30,
                    timeout: 30,
                    auto_reconnect: true,
                    default_path: Some("/srv".into()),
                    start_command: None,
                    log_enabled: false,
                    tags: Vec::new(),
                    note: None,
                    color: "#000000".into(),
                    favorite: false,
                    forwards: Vec::new(),
                },
            )
            .unwrap();
    }

    #[test]
    fn create_uses_settings_mode_and_default_title() {
        let mut store = Store::open_in_memory().unwrap();
        saved_session(&mut store, "saved-1");
        let session = create_session(
            &mut store,
            AgentCreateSessionRequest {
                terminal_session_id: Some("saved-1".into()),
                title: None,
            },
        )
        .unwrap();
        assert_eq!(session.title, "新对话");
        assert_eq!(session.chat_mode, AgentMode::Auto);
        assert_eq!(session.terminal_session_id.as_deref(), Some("saved-1"));
    }

    #[test]
    fn create_links_only_existing_saved_sessions() {
        let mut store = Store::open_in_memory().unwrap();
        let error = create_session(
            &mut store,
            AgentCreateSessionRequest {
                terminal_session_id: Some("missing".into()),
                title: None,
            },
        )
        .unwrap_err();
        assert_eq!(error.code, "invalid_input");
    }

    #[test]
    fn list_returns_sessions_and_messages_roundtrip() {
        let mut store = Store::open_in_memory().unwrap();
        let a = create_session(
            &mut store,
            AgentCreateSessionRequest {
                terminal_session_id: None,
                title: Some("A".into()),
            },
        )
        .unwrap();
        let b = create_session(
            &mut store,
            AgentCreateSessionRequest {
                terminal_session_id: None,
                title: Some("B".into()),
            },
        )
        .unwrap();
        let all = list_sessions(&store).unwrap();
        assert_eq!(all.len(), 2);
        assert!(all.iter().any(|session| session.id == a.id));
        assert!(all.iter().any(|session| session.id == b.id));
        store
            .append_agent_message("m-1", &a.id, AgentRole::User, "hi", None)
            .unwrap();
        assert_eq!(messages(&store, &a.id).unwrap().len(), 1);
    }

    #[test]
    fn set_mode_is_persisted_and_validated() {
        let mut store = Store::open_in_memory().unwrap();
        let session = create_session(
            &mut store,
            AgentCreateSessionRequest {
                terminal_session_id: None,
                title: None,
            },
        )
        .unwrap();
        assert_eq!(
            set_mode(&mut store, &session.id, AgentMode::Flow)
                .unwrap()
                .chat_mode,
            AgentMode::Flow
        );
        assert_eq!(
            set_mode(&mut store, "missing", AgentMode::Plan)
                .unwrap_err()
                .code,
            "not_found"
        );
    }

    #[test]
    fn delete_cancels_a_running_chat_first() {
        let mut store = Store::open_in_memory().unwrap();
        let session = create_session(
            &mut store,
            AgentCreateSessionRequest {
                terminal_session_id: None,
                title: None,
            },
        )
        .unwrap();
        let manager = AgentChatManager::default();
        let handle = manager.begin(&session.id, "r-1").unwrap();
        delete_session(&mut store, &manager, &session.id).unwrap();
        assert!(handle.cancel.is_cancelled());
        assert!(store.get_agent_session(&session.id).is_err());
    }
}
