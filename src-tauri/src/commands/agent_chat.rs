//! Agent conversation CRUD, chat, and stop commands.
//!
//! The chat path only uses the model provider and SQLite; it never references
//! the SSH command runner.

use std::sync::{Arc, Mutex};

use klyro_agent::chat::{ChatContext, ChatOutcome, DriverEvent, IntentKind};
use klyro_agent::error::AgentError;
use klyro_agent::provider::{ChatMessage, ChatProvider, OpenAiProvider, Usage};
use klyro_agent::runner::CancelToken;
use klyro_store::Store;
use klyro_store::agent::{AgentMessage, AgentRole, AgentSession};
use klyro_store::models::AgentMode;
use secrecy::ExposeSecret;
use tauri::State;
use tauri::ipc::Channel;
use uuid::Uuid;

use crate::commands::{with_store, with_store_arc};
use crate::dto::{
    AgentChatAccepted, AgentChatEvent, AgentChatStopResult, AgentCreateSessionRequest,
    AgentIntentKind, AgentUsage,
};
use crate::error::CommandError;
use crate::services::agent_chat::{AgentChatManager, RunGuard};
use crate::state::AppState;
use crate::vault::{CredentialStore, agent_api_key_account};

pub const DEFAULT_TITLE: &str = "新对话";
const MAX_INPUT_CHARS: usize = 8_000;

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

fn validate_input(content: &str) -> Result<String, CommandError> {
    let text = content.trim();
    if text.is_empty() {
        return Err(CommandError::new("invalid_input", "消息不能为空"));
    }
    if text.chars().count() > MAX_INPUT_CHARS {
        return Err(CommandError::new("invalid_input", "消息过长"));
    }
    Ok(text.to_string())
}

struct Prepared {
    history: Vec<ChatMessage>,
    context: Option<ChatContext>,
    provider: Arc<dyn ChatProvider>,
    user_message: AgentMessage,
}

/// Validates configuration, builds the provider, and writes the user message.
/// Every validation error happens before the write, so no orphan message is
/// left behind when a key or profile is missing.
fn prepare_in_store(
    store: &mut Store,
    vault: &dyn CredentialStore,
    session_id: &str,
    text: &str,
) -> Result<Prepared, CommandError> {
    let session = store.get_agent_session(session_id)?;
    let settings = store.get_settings()?;
    if !settings.agent.enabled {
        return Err(CommandError::new(
            "disabled",
            "Agent 未启用，请先在设置中启用",
        ));
    }
    let profile = settings
        .agent
        .profiles
        .iter()
        .find(|profile| profile.id == settings.agent.active_profile_id)
        .ok_or_else(|| CommandError::new("config", "Agent 配置不存在"))?;
    if profile.base_url.trim().is_empty() || profile.model.trim().is_empty() {
        return Err(CommandError::new("config", "请先填写 Base URL 与模型名"));
    }
    let key = vault
        .get(&agent_api_key_account(&profile.id))?
        .ok_or_else(|| CommandError::new("missing_key", "尚未保存 API Key"))?;
    let provider: Arc<dyn ChatProvider> = Arc::new(
        OpenAiProvider::new(&profile.base_url, key.expose_secret(), &profile.model)
            .map_err(|error| CommandError::new("config", error.to_string()))?,
    );

    let context = session.terminal_session_id.as_deref().and_then(|saved_id| {
        store.get_session(saved_id).ok().map(|saved| ChatContext {
            host: saved.host,
            user: saved.user,
            cwd: saved.default_path.unwrap_or_else(|| "~".into()),
        })
    });
    let history = store
        .list_agent_messages(session_id)?
        .into_iter()
        .filter(|message| !message.content.trim().is_empty())
        .map(|message| match message.role {
            AgentRole::User => ChatMessage::user(message.content),
            AgentRole::Assistant => ChatMessage::assistant(message.content),
            AgentRole::System => ChatMessage::system(message.content),
        })
        .collect();

    let user_message = store.append_agent_message(
        &Uuid::new_v4().to_string(),
        session_id,
        AgentRole::User,
        text,
        None,
    )?;
    if store.get_agent_session(session_id)?.title == DEFAULT_TITLE {
        let title = text
            .lines()
            .next()
            .unwrap_or("")
            .chars()
            .take(30)
            .collect::<String>();
        let _ = store.rename_agent_session(session_id, &title);
    }
    Ok(Prepared {
        history,
        context,
        provider,
        user_message,
    })
}

struct ChatSetup {
    session_id: String,
    run_id: String,
    cancel: CancelToken,
    history: Vec<ChatMessage>,
    context: Option<ChatContext>,
    provider: Arc<dyn ChatProvider>,
    user_message: AgentMessage,
}

async fn prepare_chat<F>(
    store: Arc<Mutex<Store>>,
    vault: Arc<dyn CredentialStore>,
    manager: &AgentChatManager,
    session_id: String,
    content: String,
    emit: &mut F,
) -> Result<ChatSetup, CommandError>
where
    F: FnMut(AgentChatEvent),
{
    let text = validate_input(&content)?;
    let run_id = Uuid::new_v4().to_string();
    let handle = manager.begin(&session_id, &run_id)?;

    let prepared = {
        let session = session_id.clone();
        with_store_arc(store, move |store| {
            prepare_in_store(store, vault.as_ref(), &session, &text)
        })
        .await
    };
    let prepared = match prepared {
        Ok(value) => value,
        Err(error) => {
            manager.finish(&session_id, &run_id);
            return Err(error);
        }
    };

    emit(AgentChatEvent::Started {
        run_id: run_id.clone(),
        session_id: session_id.clone(),
        user_message: prepared.user_message.clone(),
    });

    Ok(ChatSetup {
        session_id,
        run_id,
        cancel: handle.cancel,
        history: prepared.history,
        context: prepared.context,
        provider: prepared.provider,
        user_message: prepared.user_message,
    })
}

async fn run_chat_task<F>(
    store: Arc<Mutex<Store>>,
    manager: AgentChatManager,
    setup: ChatSetup,
    mut emit: F,
) where
    F: FnMut(AgentChatEvent) + Send + 'static,
{
    let _guard = RunGuard::new(manager, setup.session_id.clone(), setup.run_id.clone());
    let run_id = setup.run_id.clone();
    let session_id = setup.session_id.clone();

    let mut driver_emit = |event: DriverEvent| {
        let payload = match event {
            DriverEvent::Intent { kind } => AgentChatEvent::Intent {
                run_id: run_id.clone(),
                session_id: session_id.clone(),
                kind: map_intent(kind),
            },
            DriverEvent::Delta { text } => AgentChatEvent::Delta {
                run_id: run_id.clone(),
                session_id: session_id.clone(),
                text,
            },
        };
        emit(payload);
    };

    let outcome = klyro_agent::chat::run_turn(
        setup.provider.as_ref(),
        &setup.cancel,
        &setup.history,
        &setup.user_message.content,
        setup.context.as_ref(),
        &mut driver_emit,
    )
    .await;

    let plan = terminal_plan(outcome);
    let terminal = apply_terminal(Arc::clone(&store), &run_id, &session_id, plan).await;
    emit(terminal);
}

enum TerminalPlan {
    Done {
        content: String,
        payload: String,
        usage: Option<Usage>,
    },
    Stopped {
        content: String,
        payload: String,
    },
    Error {
        kind: String,
        message: String,
        partial: Option<(String, String)>,
    },
}

fn terminal_plan(outcome: ChatOutcome) -> TerminalPlan {
    match outcome {
        ChatOutcome::Replied { content, usage } => TerminalPlan::Done {
            payload: serde_json::json!({
                "status": "done",
                "intent": "reply",
                "usage": usage.as_ref().map(|usage| serde_json::json!({
                    "promptTokens": usage.prompt_tokens,
                    "completionTokens": usage.completion_tokens,
                })),
            })
            .to_string(),
            content,
            usage,
        },
        ChatOutcome::Clarified { content } => TerminalPlan::Done {
            payload: serde_json::json!({"status":"done","intent":"clarify"}).to_string(),
            content,
            usage: None,
        },
        ChatOutcome::TaskDeferred { content } => TerminalPlan::Done {
            payload: serde_json::json!({"status":"done","intent":"task"}).to_string(),
            content,
            usage: None,
        },
        ChatOutcome::Stopped { partial } => TerminalPlan::Stopped {
            payload: serde_json::json!({"status":"stopped"}).to_string(),
            content: partial,
        },
        ChatOutcome::Failed { error, partial } => {
            let kind = error_kind(&error).to_string();
            let message = error.to_string();
            let partial_record = if partial.trim().is_empty() {
                None
            } else {
                let payload = serde_json::json!({"status":"error","kind": &kind}).to_string();
                Some((partial, payload))
            };
            TerminalPlan::Error {
                kind,
                message,
                partial: partial_record,
            }
        }
    }
}

fn map_intent(kind: IntentKind) -> AgentIntentKind {
    match kind {
        IntentKind::Reply => AgentIntentKind::Reply,
        IntentKind::Task => AgentIntentKind::Task,
        IntentKind::Clarify => AgentIntentKind::Clarify,
    }
}

fn error_kind(error: &AgentError) -> &'static str {
    match error {
        AgentError::Auth => "auth",
        AgentError::NotFound => "not_found",
        AgentError::RateLimit { .. } => "rate_limit",
        AgentError::Server { .. } => "server",
        AgentError::Http { .. } => "http",
        AgentError::Network(_) => "network",
        AgentError::Timeout => "timeout",
        AgentError::Stream(_) => "stream",
        AgentError::Json(_) => "json",
        AgentError::Config(_) => "config",
        AgentError::Cancelled => "cancelled",
        AgentError::Denied(_) | AgentError::Command(_) | AgentError::Io(_) => "other",
    }
}

async fn append_assistant(
    store: Arc<Mutex<Store>>,
    session_id: &str,
    content: String,
    payload: String,
) -> Result<AgentMessage, CommandError> {
    let session = session_id.to_string();
    with_store_arc(store, move |store| {
        Ok(store.append_agent_message(
            &Uuid::new_v4().to_string(),
            &session,
            AgentRole::Assistant,
            &content,
            Some(&payload),
        )?)
    })
    .await
}

async fn apply_terminal(
    store: Arc<Mutex<Store>>,
    run_id: &str,
    session_id: &str,
    plan: TerminalPlan,
) -> AgentChatEvent {
    match plan {
        TerminalPlan::Done {
            content,
            payload,
            usage,
        } => match append_assistant(Arc::clone(&store), session_id, content, payload).await {
            Ok(message) => AgentChatEvent::Done {
                run_id: run_id.to_string(),
                session_id: session_id.to_string(),
                message,
                usage: usage.map(|usage| AgentUsage {
                    prompt_tokens: usage.prompt_tokens,
                    completion_tokens: usage.completion_tokens,
                }),
            },
            Err(error) if error.code == "not_found" => AgentChatEvent::Error {
                run_id: run_id.to_string(),
                session_id: session_id.to_string(),
                kind: "not_found".into(),
                message: "会话已删除".into(),
                message_record: None,
            },
            Err(error) => AgentChatEvent::Error {
                run_id: run_id.to_string(),
                session_id: session_id.to_string(),
                kind: "storage".into(),
                message: error.message,
                message_record: None,
            },
        },
        TerminalPlan::Stopped { content, payload } => {
            let message = if content.trim().is_empty() {
                None
            } else {
                append_assistant(store, session_id, content, payload)
                    .await
                    .ok()
            };
            AgentChatEvent::Stopped {
                run_id: run_id.to_string(),
                session_id: session_id.to_string(),
                message,
                reason: "已停止生成".into(),
            }
        }
        TerminalPlan::Error {
            kind,
            message,
            partial,
        } => {
            let message_record = match partial {
                Some((content, payload)) => append_assistant(store, session_id, content, payload)
                    .await
                    .ok(),
                None => None,
            };
            AgentChatEvent::Error {
                run_id: run_id.to_string(),
                session_id: session_id.to_string(),
                kind,
                message,
                message_record,
            }
        }
    }
}

#[tauri::command]
pub async fn agent_chat(
    state: State<'_, AppState>,
    session_id: String,
    content: String,
    on_event: Channel<AgentChatEvent>,
) -> Result<AgentChatAccepted, CommandError> {
    let started_channel = on_event.clone();
    let mut emit_started = move |event| {
        let _ = started_channel.send(event);
    };
    let setup = prepare_chat(
        Arc::clone(&state.store),
        Arc::clone(&state.vault),
        &state.agent_chat,
        session_id,
        content,
        &mut emit_started,
    )
    .await?;

    let run_id = setup.run_id.clone();
    let task = run_chat_task(
        Arc::clone(&state.store),
        state.agent_chat.clone(),
        setup,
        move |event| {
            let _ = on_event.send(event);
        },
    );
    tauri::async_runtime::spawn(task);

    Ok(AgentChatAccepted { run_id })
}

#[tauri::command]
pub async fn agent_chat_stop(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<AgentChatStopResult, CommandError> {
    Ok(AgentChatStopResult {
        stopped: state.agent_chat.stop(&session_id),
    })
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

    use crate::vault::MemoryCredentialStore;
    use async_trait::async_trait;
    use klyro_agent::provider::{ChatCompletion, ChatRequest, Usage};
    use secrecy::SecretString;
    use std::collections::VecDeque;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct Fixture {
        store: Arc<Mutex<Store>>,
        vault: Arc<dyn CredentialStore>,
        session_id: String,
        manager: AgentChatManager,
    }

    fn fixture() -> Fixture {
        let mut store = Store::open_in_memory().unwrap();
        let mut settings = store.get_settings().unwrap();
        settings.agent.enabled = true;
        let profile_id = settings.agent.profiles[0].id.clone();
        settings.agent.active_profile_id = profile_id.clone();
        settings.agent.profiles[0].base_url = "https://example.test/v1".into();
        settings.agent.profiles[0].model = "test-model".into();
        store.update_settings(&settings).unwrap();
        store
            .create_agent_session("s-1", DEFAULT_TITLE, AgentMode::Auto, None)
            .unwrap();
        let vault: Arc<dyn CredentialStore> = Arc::new(MemoryCredentialStore::default());
        vault
            .set(
                &agent_api_key_account(&profile_id),
                &SecretString::from("test-key".to_string()),
            )
            .unwrap();
        Fixture {
            store: Arc::new(Mutex::new(store)),
            vault,
            session_id: "s-1".into(),
            manager: AgentChatManager::default(),
        }
    }

    enum CompleteMode {
        Value(Result<String, AgentError>),
        Hang,
    }

    enum StreamMode {
        Deltas(Vec<String>),
        ErrorAfter(Vec<String>, AgentError),
        Hang(Vec<String>),
    }

    #[derive(Default)]
    struct ScriptedProvider {
        complete: Mutex<VecDeque<CompleteMode>>,
        stream: Mutex<VecDeque<StreamMode>>,
        complete_calls: AtomicUsize,
        stream_calls: AtomicUsize,
    }

    fn scripted(complete: CompleteMode, stream: Option<StreamMode>) -> Arc<ScriptedProvider> {
        Arc::new(ScriptedProvider {
            complete: Mutex::new(vec![complete].into()),
            stream: Mutex::new(stream.into_iter().collect()),
            complete_calls: AtomicUsize::new(0),
            stream_calls: AtomicUsize::new(0),
        })
    }

    #[async_trait]
    impl ChatProvider for ScriptedProvider {
        async fn complete(&self, _request: &ChatRequest) -> Result<ChatCompletion, AgentError> {
            self.complete_calls.fetch_add(1, Ordering::SeqCst);
            let mode = self
                .complete
                .lock()
                .unwrap()
                .pop_front()
                .expect("missing complete script");
            match mode {
                CompleteMode::Value(result) => result.map(|content| ChatCompletion {
                    content,
                    usage: None,
                }),
                CompleteMode::Hang => {
                    tokio::time::sleep(std::time::Duration::from_secs(10)).await;
                    Ok(ChatCompletion {
                        content: "{\"kind\":\"reply\"}".into(),
                        usage: None,
                    })
                }
            }
        }

        async fn stream(
            &self,
            _request: &ChatRequest,
            on_delta: &mut (dyn for<'a> FnMut(&'a str) + Send),
        ) -> Result<Option<Usage>, AgentError> {
            self.stream_calls.fetch_add(1, Ordering::SeqCst);
            let mode = self
                .stream
                .lock()
                .unwrap()
                .pop_front()
                .expect("missing stream script");
            match mode {
                StreamMode::Deltas(parts) => {
                    for part in parts {
                        on_delta(&part);
                    }
                    Ok(Some(Usage {
                        prompt_tokens: 1,
                        completion_tokens: 2,
                    }))
                }
                StreamMode::ErrorAfter(parts, error) => {
                    for part in parts {
                        on_delta(&part);
                    }
                    Err(error)
                }
                StreamMode::Hang(parts) => {
                    for part in parts {
                        on_delta(&part);
                    }
                    tokio::time::sleep(std::time::Duration::from_secs(10)).await;
                    Ok(None)
                }
            }
        }
    }

    fn emit_into(
        events: &Arc<Mutex<Vec<AgentChatEvent>>>,
    ) -> impl FnMut(AgentChatEvent) + Send + 'static {
        let events = Arc::clone(events);
        move |event| events.lock().unwrap().push(event)
    }

    async fn prepare(fixture: &Fixture) -> (ChatSetup, Arc<Mutex<Vec<AgentChatEvent>>>) {
        let events = Arc::new(Mutex::new(Vec::new()));
        let mut emit = emit_into(&events);
        let setup = prepare_chat(
            Arc::clone(&fixture.store),
            Arc::clone(&fixture.vault),
            &fixture.manager,
            fixture.session_id.clone(),
            "怎么查看磁盘".into(),
            &mut emit,
        )
        .await
        .unwrap();
        (setup, events)
    }

    #[tokio::test]
    async fn reply_turn_persists_user_and_assistant_messages() {
        let fixture = fixture();
        let (mut setup, events) = prepare(&fixture).await;
        setup.provider = scripted(
            CompleteMode::Value(Ok(r#"{"kind":"reply"}"#.into())),
            Some(StreamMode::Deltas(vec!["你".into(), "好".into()])),
        );
        run_chat_task(
            Arc::clone(&fixture.store),
            fixture.manager.clone(),
            setup,
            emit_into(&events),
        )
        .await;

        let store = fixture.store.lock().unwrap();
        let messages = store.list_agent_messages(&fixture.session_id).unwrap();
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[0].role, AgentRole::User);
        assert_eq!(messages[1].role, AgentRole::Assistant);
        assert_eq!(messages[1].content, "你好");
        assert!(
            messages[1]
                .payload
                .as_deref()
                .unwrap()
                .contains("\"status\":\"done\"")
        );
        assert_eq!(
            store.get_agent_session(&fixture.session_id).unwrap().title,
            "怎么查看磁盘"
        );
        drop(store);

        let events = events.lock().unwrap();
        assert!(matches!(events[0], AgentChatEvent::Started { .. }));
        assert!(events.iter().any(|event| matches!(
            event,
            AgentChatEvent::Intent {
                kind: AgentIntentKind::Reply,
                ..
            }
        )));
        assert!(
            events
                .iter()
                .any(|event| matches!(event, AgentChatEvent::Delta { .. }))
        );
        assert!(matches!(
            events.last().unwrap(),
            AgentChatEvent::Done { .. }
        ));
    }

    #[tokio::test]
    async fn task_turn_never_calls_stream_and_persists_notice() {
        let fixture = fixture();
        let (mut setup, events) = prepare(&fixture).await;
        let provider = scripted(CompleteMode::Value(Ok(r#"{"kind":"task"}"#.into())), None);
        setup.provider = provider.clone();
        run_chat_task(
            Arc::clone(&fixture.store),
            fixture.manager.clone(),
            setup,
            emit_into(&events),
        )
        .await;

        assert_eq!(provider.stream_calls.load(Ordering::SeqCst), 0);
        let store = fixture.store.lock().unwrap();
        let messages = store.list_agent_messages(&fixture.session_id).unwrap();
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[1].content, klyro_agent::chat::driver::TASK_NOTICE);
        assert!(
            messages[1]
                .payload
                .as_deref()
                .unwrap()
                .contains("\"intent\":\"task\"")
        );
    }

    #[tokio::test]
    async fn stop_persists_partial_and_emits_stopped() {
        let fixture = fixture();
        let (mut setup, events) = prepare(&fixture).await;
        setup.provider = scripted(
            CompleteMode::Value(Ok(r#"{"kind":"reply"}"#.into())),
            Some(StreamMode::Hang(vec!["半句".into()])),
        );
        let cancel = setup.cancel.clone();
        let task = tokio::spawn(run_chat_task(
            Arc::clone(&fixture.store),
            fixture.manager.clone(),
            setup,
            emit_into(&events),
        ));
        tokio::time::sleep(std::time::Duration::from_millis(60)).await;
        cancel.cancel();
        tokio::time::timeout(std::time::Duration::from_secs(1), task)
            .await
            .expect("stop must finish within 1s")
            .unwrap();

        let store = fixture.store.lock().unwrap();
        let messages = store.list_agent_messages(&fixture.session_id).unwrap();
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[1].content, "半句");
        assert!(
            messages[1]
                .payload
                .as_deref()
                .unwrap()
                .contains("\"status\":\"stopped\"")
        );
        drop(store);
        let events = events.lock().unwrap();
        assert!(matches!(
            events.last().unwrap(),
            AgentChatEvent::Stopped { .. }
        ));
    }

    #[tokio::test]
    async fn provider_error_emits_error_and_keeps_partial() {
        let fixture = fixture();
        let (mut setup, events) = prepare(&fixture).await;
        setup.provider = scripted(
            CompleteMode::Value(Ok(r#"{"kind":"reply"}"#.into())),
            Some(StreamMode::ErrorAfter(
                vec!["半句".into()],
                AgentError::Network("断开".into()),
            )),
        );
        run_chat_task(
            Arc::clone(&fixture.store),
            fixture.manager.clone(),
            setup,
            emit_into(&events),
        )
        .await;

        let store = fixture.store.lock().unwrap();
        let messages = store.list_agent_messages(&fixture.session_id).unwrap();
        assert_eq!(messages[1].content, "半句");
        assert!(
            messages[1]
                .payload
                .as_deref()
                .unwrap()
                .contains("\"status\":\"error\"")
        );
        drop(store);
        let events = events.lock().unwrap();
        assert!(matches!(
            events.last().unwrap(),
            AgentChatEvent::Error { .. }
        ));
    }

    #[tokio::test]
    async fn empty_partial_is_not_persisted() {
        let fixture = fixture();
        let (mut setup, events) = prepare(&fixture).await;
        setup.provider = scripted(CompleteMode::Hang, None);
        let cancel = setup.cancel.clone();
        let task = tokio::spawn(run_chat_task(
            Arc::clone(&fixture.store),
            fixture.manager.clone(),
            setup,
            emit_into(&events),
        ));
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        cancel.cancel();
        tokio::time::timeout(std::time::Duration::from_secs(1), task)
            .await
            .expect("cancel must finish")
            .unwrap();

        let store = fixture.store.lock().unwrap();
        let messages = store.list_agent_messages(&fixture.session_id).unwrap();
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].role, AgentRole::User);
        drop(store);
        let events = events.lock().unwrap();
        assert!(matches!(
            events.last().unwrap(),
            AgentChatEvent::Stopped { message: None, .. }
        ));
    }

    #[tokio::test]
    async fn busy_session_rejects_a_second_chat_before_writing() {
        let fixture = fixture();
        let _running = fixture.manager.begin(&fixture.session_id, "r-0").unwrap();
        let mut emit = |_event| {};
        let error = prepare_chat(
            Arc::clone(&fixture.store),
            Arc::clone(&fixture.vault),
            &fixture.manager,
            fixture.session_id.clone(),
            "hi".into(),
            &mut emit,
        )
        .await
        .err()
        .expect("second chat must be rejected");
        assert_eq!(error.code, "busy");
        let store = fixture.store.lock().unwrap();
        assert!(
            store
                .list_agent_messages(&fixture.session_id)
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn deleted_session_during_run_reports_not_found_without_panicking() {
        let fixture = fixture();
        let (mut setup, events) = prepare(&fixture).await;
        setup.provider = scripted(
            CompleteMode::Value(Ok(r#"{"kind":"reply"}"#.into())),
            Some(StreamMode::Deltas(vec!["好".into()])),
        );
        fixture
            .store
            .lock()
            .unwrap()
            .delete_agent_session(&fixture.session_id)
            .unwrap();
        run_chat_task(
            Arc::clone(&fixture.store),
            fixture.manager.clone(),
            setup,
            emit_into(&events),
        )
        .await;

        let events = events.lock().unwrap();
        match events.last().unwrap() {
            AgentChatEvent::Error { kind, .. } => assert_eq!(kind, "not_found"),
            other => panic!("expected not_found error, got {other:?}"),
        }
    }
}
