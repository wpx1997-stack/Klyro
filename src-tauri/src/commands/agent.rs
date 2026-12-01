//! Agent 配置凭据与连接测试命令。
//!
//! API Key 只在 keyring 与本进程内存中出现；任何日志只记录 profile id 与结果。

use tauri::State;

use crate::commands::with_store_and_vault;
use crate::dto::CredentialState;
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

#[cfg(test)]
mod tests {
    use std::path::Path;

    use klyro_store::Store;

    use super::{clear_key, ensure_profile, key_state, set_key};
    use crate::dto::CredentialState;
    use crate::vault::MemoryCredentialStore;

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
