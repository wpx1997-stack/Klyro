//! Agent 配置凭据与连接测试命令。
//!
//! API Key 只在 keyring 与本进程内存中出现；任何日志只记录 profile id 与结果。

use secrecy::ExposeSecret;
use tauri::State;

use klyro_agent::probe::{ProbeOutcome, ProbeReport, classify_error, probe};
use klyro_agent::provider::OpenAiProvider;

use crate::commands::with_store_and_vault;
use crate::dto::{AgentTestConnectionRequest, AgentTestConnectionResult, CredentialState};
use crate::error::CommandError;
use crate::state::AppState;
use crate::vault::{CredentialStore, agent_api_key_account};

fn key_state(vault: &dyn CredentialStore, profile_id: &str) -> CredentialState {
    match vault.get(&agent_api_key_account(profile_id)) {
        Ok(Some(_)) => CredentialState::Present,
        Ok(None) => CredentialState::Missing,
        Err(_) => CredentialState::Unavailable,
    }
}

fn ensure_profile(store: &klyro_store::Store, profile_id: &str) -> Result<(), CommandError> {
    let settings = store.get_settings()?;
    if settings
        .agent
        .profiles
        .iter()
        .any(|profile| profile.id == profile_id)
    {
        Ok(())
    } else {
        Err(CommandError::new("invalid_input", "Agent 配置不存在"))
    }
}

fn set_key(
    store: &klyro_store::Store,
    vault: &dyn CredentialStore,
    profile_id: &str,
    api_key: &str,
) -> Result<(), CommandError> {
    ensure_profile(store, profile_id)?;
    let key = api_key.trim();
    if key.is_empty() {
        return Err(CommandError::new("invalid_input", "API Key 不能为空"));
    }
    if key.chars().count() > 4096 {
        return Err(CommandError::new("invalid_input", "API Key 过长"));
    }
    vault.set(
        &agent_api_key_account(profile_id),
        &secrecy::SecretString::from(key.to_string()),
    )?;
    Ok(())
}

fn clear_key(
    store: &klyro_store::Store,
    vault: &dyn CredentialStore,
    profile_id: &str,
) -> Result<(), CommandError> {
    ensure_profile(store, profile_id)?;
    vault.delete(&agent_api_key_account(profile_id))?;
    Ok(())
}

fn reveal_key(
    store: &klyro_store::Store,
    vault: &dyn CredentialStore,
    profile_id: &str,
) -> Result<Option<String>, CommandError> {
    ensure_profile(store, profile_id)?;
    Ok(vault
        .get(&agent_api_key_account(profile_id))?
        .map(|key| key.expose_secret().to_string()))
}

#[tauri::command]
pub async fn agent_api_key_state(
    state: State<'_, AppState>,
    profile_id: String,
) -> Result<CredentialState, CommandError> {
    with_store_and_vault(state.inner(), move |store, vault| {
        ensure_profile(store, &profile_id)?;
        Ok(key_state(vault, &profile_id))
    })
    .await
}

#[tauri::command]
pub async fn agent_set_api_key(
    state: State<'_, AppState>,
    profile_id: String,
    api_key: String,
) -> Result<(), CommandError> {
    let id = profile_id.clone();
    with_store_and_vault(state.inner(), move |store, vault| {
        set_key(store, vault, &profile_id, &api_key)
    })
    .await?;
    log::info!("agent api key set: profile={id}");
    Ok(())
}

#[tauri::command]
pub async fn agent_clear_api_key(
    state: State<'_, AppState>,
    profile_id: String,
) -> Result<(), CommandError> {
    let id = profile_id.clone();
    with_store_and_vault(state.inner(), move |store, vault| {
        clear_key(store, vault, &profile_id)
    })
    .await?;
    log::info!("agent api key cleared: profile={id}");
    Ok(())
}

#[tauri::command]
pub async fn agent_reveal_api_key(
    state: State<'_, AppState>,
    profile_id: String,
) -> Result<Option<String>, CommandError> {
    with_store_and_vault(state.inner(), move |store, vault| {
        reveal_key(store, vault, &profile_id)
    })
    .await
}

#[tauri::command]
pub async fn agent_test_connection(
    state: State<'_, AppState>,
    request: AgentTestConnectionRequest,
) -> Result<AgentTestConnectionResult, CommandError> {
    let typed_key = request
        .api_key
        .as_deref()
        .map(str::trim)
        .filter(|key| !key.is_empty());

    let key = match typed_key {
        Some(key) => secrecy::SecretString::from(key.to_string()),
        None => {
            let profile_id = request.profile_id.clone();
            let stored = with_store_and_vault(state.inner(), move |store, vault| {
                ensure_profile(store, &profile_id)?;
                Ok(vault.get(&agent_api_key_account(&profile_id))?)
            })
            .await?;
            match stored {
                Some(key) => key,
                None => {
                    return Ok(AgentTestConnectionResult {
                        ok: false,
                        kind: "missing_key".into(),
                        message: "尚未保存 API Key".into(),
                        latency_ms: 0,
                    });
                }
            }
        }
    };

    let provider = match OpenAiProvider::new(
        request.base_url.trim(),
        key.expose_secret(),
        request.model.trim(),
    ) {
        Ok(provider) => provider,
        Err(error) => {
            let result = test_result(ProbeReport {
                outcome: classify_error(&error),
                latency_ms: 0,
            });
            log::info!("agent connection test: kind={}", result.kind);
            return Ok(result);
        }
    };

    let result = test_result(probe(&provider).await);
    log::info!(
        "agent connection test: kind={} latency_ms={}",
        result.kind,
        result.latency_ms
    );
    Ok(result)
}

fn test_result(report: ProbeReport) -> AgentTestConnectionResult {
    let latency_ms = report.latency_ms;
    let (ok, kind, message) = match report.outcome {
        ProbeOutcome::Ok => (true, "ok", "连接成功".to_string()),
        ProbeOutcome::Auth => (false, "auth", "API Key 无效或无权限".to_string()),
        ProbeOutcome::NotFound => (false, "not_found", "Base URL 或模型名不存在".to_string()),
        ProbeOutcome::RateLimit { retry_after } => {
            let message = match retry_after {
                Some(seconds) => format!("触发限流，请 {seconds} 秒后重试"),
                None => "触发限流，请稍后重试".to_string(),
            };
            (false, "rate_limit", message)
        }
        ProbeOutcome::Network => (
            false,
            "network",
            "网络不可达，请检查 Base URL 与网络".to_string(),
        ),
        ProbeOutcome::Timeout => (false, "timeout", "请求超时".to_string()),
        ProbeOutcome::Config(message) => (false, "config", message),
        ProbeOutcome::Server { status } => (
            false,
            "server",
            format!("模型服务暂时不可用（HTTP {status}）"),
        ),
        ProbeOutcome::Http { status } => (false, "other", format!("请求失败（HTTP {status}）")),
        ProbeOutcome::InvalidResponse(message) => {
            (false, "other", format!("响应格式异常：{message}"))
        }
        ProbeOutcome::Other(message) => (false, "other", message),
    };
    AgentTestConnectionResult {
        ok,
        kind: kind.to_string(),
        message,
        latency_ms,
    }
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use klyro_store::Store;

    use klyro_agent::probe::{ProbeOutcome, ProbeReport};

    use super::{clear_key, ensure_profile, key_state, reveal_key, set_key};
    use crate::dto::CredentialState;
    use crate::vault::MemoryCredentialStore;

    fn report(outcome: ProbeOutcome) -> ProbeReport {
        ProbeReport {
            outcome,
            latency_ms: 7,
        }
    }

    #[test]
    fn test_result_maps_every_outcome_to_a_user_message() {
        let ok = super::test_result(report(ProbeOutcome::Ok));
        assert!(ok.ok);
        assert_eq!(ok.kind, "ok");
        assert_eq!(ok.latency_ms, 7);

        assert_eq!(super::test_result(report(ProbeOutcome::Auth)).kind, "auth");
        assert_eq!(
            super::test_result(report(ProbeOutcome::NotFound)).kind,
            "not_found"
        );
        assert_eq!(
            super::test_result(report(ProbeOutcome::Network)).kind,
            "network"
        );
        assert_eq!(
            super::test_result(report(ProbeOutcome::Timeout)).kind,
            "timeout"
        );
        assert_eq!(
            super::test_result(report(ProbeOutcome::Config("bad url".into()))).kind,
            "config"
        );
        assert_eq!(
            super::test_result(report(ProbeOutcome::Server { status: 503 })).kind,
            "server"
        );
        assert_eq!(
            super::test_result(report(ProbeOutcome::Http { status: 418 })).kind,
            "other"
        );
        assert_eq!(
            super::test_result(report(ProbeOutcome::InvalidResponse("bad".into()))).kind,
            "other"
        );
        assert_eq!(
            super::test_result(report(ProbeOutcome::Other("x".into()))).kind,
            "other"
        );

        let limited = super::test_result(report(ProbeOutcome::RateLimit {
            retry_after: Some(5),
        }));
        assert_eq!(limited.kind, "rate_limit");
        assert!(limited.message.contains("5"));
    }

    fn directory_contains(dir: &Path, needle: &[u8]) -> bool {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if !path.is_file() {
                continue;
            }
            let bytes = std::fs::read(&path).unwrap();
            if bytes.windows(needle.len()).any(|window| window == needle) {
                return true;
            }
        }
        false
    }

    #[test]
    fn key_helpers_validate_profiles_and_roundtrip() {
        let store = Store::open_in_memory().unwrap();
        let vault = MemoryCredentialStore::default();

        assert_eq!(key_state(&vault, "default"), CredentialState::Missing);
        assert!(ensure_profile(&store, "default").is_ok());
        assert!(ensure_profile(&store, "missing").is_err());

        set_key(&store, &vault, "default", "  sk-test-1234  ").unwrap();
        assert_eq!(key_state(&vault, "default"), CredentialState::Present);

        clear_key(&store, &vault, "default").unwrap();
        assert_eq!(key_state(&vault, "default"), CredentialState::Missing);
    }

    #[test]
    fn reveal_returns_the_saved_key_only_for_known_profiles() {
        let store = Store::open_in_memory().unwrap();
        let vault = MemoryCredentialStore::default();

        assert_eq!(reveal_key(&store, &vault, "default").unwrap(), None);
        set_key(&store, &vault, "default", "  sk-test-reveal  ").unwrap();
        assert_eq!(
            reveal_key(&store, &vault, "default").unwrap().as_deref(),
            Some("sk-test-reveal")
        );
        assert!(reveal_key(&store, &vault, "missing").is_err());
    }

    #[test]
    fn rejects_empty_and_unknown_profile_keys() {
        let store = Store::open_in_memory().unwrap();
        let vault = MemoryCredentialStore::default();

        assert!(set_key(&store, &vault, "default", "   ").is_err());
        assert!(set_key(&store, &vault, "missing", "sk-x").is_err());
        assert!(clear_key(&store, &vault, "missing").is_err());
        assert_eq!(vault.secret_count(), 0);
    }

    #[test]
    fn api_key_never_reaches_database_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("klyro.db");
        let mut store = Store::open(&path).unwrap();
        let vault = MemoryCredentialStore::default();
        let key = "sk-test-do-not-store-1234567890";

        let mut settings = store.get_settings().unwrap();
        settings.agent.profiles[0].base_url = "https://api.deepseek.com".into();
        store.update_settings(&settings).unwrap();
        set_key(&store, &vault, "default", key).unwrap();

        drop(store);

        assert!(
            !directory_contains(dir.path(), key.as_bytes()),
            "API Key must not appear in any database file"
        );
        assert_eq!(vault.secret_count(), 1);
    }
}
