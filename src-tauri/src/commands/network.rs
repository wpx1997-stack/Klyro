//! Network popover commands: runtime status and per-rule start/stop.

use std::collections::HashMap;
use std::sync::Arc;

use quickshell_core::KnownHosts;
use quickshell_store::StoreError;
use tauri::State;

use crate::commands::with_store;
use crate::dto::{ForwardRuntimeDto, NetworkSessionDto};
use crate::error::CommandError;
use crate::services::connection::resolve_saved_plan;
use crate::services::forwards::{ForwardRuntime, ForwardState};
use crate::state::AppState;

/// Lists every session with a live forwarding host and its rule states.
#[tauri::command]
pub async fn list_network_status(
    state: State<'_, AppState>,
) -> Result<Vec<NetworkSessionDto>, CommandError> {
    let runtime = state.forwards.runtime().await;
    if runtime.is_empty() {
        return Ok(Vec::new());
    }
    let ids: Vec<String> = runtime
        .iter()
        .map(|session| session.session_id.clone())
        .collect();
    let sessions = with_store(state.inner(), move |store| {
        let mut sessions = HashMap::new();
        for id in ids {
            match store.get_session(&id) {
                Ok(session) => {
                    sessions.insert(id, session);
                }
                Err(StoreError::NotFound) => {}
                Err(error) => return Err(CommandError::from(error)),
            }
        }
        Ok(sessions)
    })
    .await?;

    let mut statuses: HashMap<String, HashMap<String, ForwardRuntime>> = HashMap::new();
    for session in &runtime {
        statuses.insert(
            session.session_id.clone(),
            session
                .forwards
                .iter()
                .map(|rule| (rule.forward_id.clone(), rule.clone()))
                .collect(),
        );
    }

    let mut out = Vec::new();
    for session_runtime in runtime {
        let Some(session) = sessions.get(&session_runtime.session_id) else {
            continue;
        };
        let rules = statuses
            .remove(&session_runtime.session_id)
            .unwrap_or_default();
        let forwards = session
            .forwards
            .iter()
            .map(|forward| {
                let runtime = rules.get(&forward.id);
                ForwardRuntimeDto {
                    id: forward.id.clone(),
                    r#type: forward.r#type,
                    bind: forward.bind.clone(),
                    local_port: forward.local_port,
                    remote_host: forward.remote_host.clone(),
                    remote_port: forward.remote_port,
                    enabled: forward.enabled,
                    state: runtime
                        .map(|rule| rule.state)
                        .unwrap_or(ForwardState::Stopped),
                    message: runtime.and_then(|rule| rule.message.clone()),
                }
            })
            .collect();
        out.push(NetworkSessionDto {
            session_id: session_runtime.session_id,
            session_name: session_runtime.session_name,
            connected: session_runtime.connected,
            forwards,
        });
    }
    Ok(out)
}

/// Starts or retries one forwarding rule on a live session.
#[tauri::command]
pub async fn start_forward(
    state: State<'_, AppState>,
    session_id: String,
    forward_id: String,
) -> Result<(), CommandError> {
    let id = session_id.clone();
    let session = with_store(state.inner(), move |store| {
        Ok::<_, CommandError>(store.get_session(&id)?)
    })
    .await?;
    let forward = session
        .forwards
        .iter()
        .find(|forward| forward.id == forward_id)
        .cloned()
        .ok_or_else(|| CommandError::new("not_found", "转发规则不存在"))?;
    let known_hosts = KnownHosts {
        path: state.paths.known_hosts.clone(),
        trust_new: false,
        trusted: Vec::new(),
    };
    let plan = resolve_saved_plan(
        Arc::clone(&state.store),
        Arc::clone(&state.vault),
        session_id.clone(),
        known_hosts,
    )
    .await?;
    state
        .forwards
        .start(&session_id, forward, Arc::new(plan))
        .await
}

/// Stops one forwarding rule; unknown ids are a no-op.
#[tauri::command]
pub async fn stop_forward(
    state: State<'_, AppState>,
    session_id: String,
    forward_id: String,
) -> Result<(), CommandError> {
    state.forwards.stop(&session_id, &forward_id).await;
    Ok(())
}
