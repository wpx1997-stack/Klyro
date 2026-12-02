//! Connection-test service.
//!
//! Resolves a session's secret material, performs a real SSH connection test
//! against the target, and maps the outcome to a [`CommandError`]. The test is
//! bounded by [`tokio::time::timeout`], and known_hosts writes are serialized
//! behind the shared known_hosts lock.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use klyro_core::{
    AuthMethod, ConnectConfig, ConnectionChain, KnownHosts, ProxyConfig, ProxyKind, SshClient,
};
use klyro_store::{AuthType, Forward, ProxyType, Session, Store};
use secrecy::SecretString;

use crate::dto::{TestConnectionRequest, TestConnectionResult};
use crate::error::CommandError;
use crate::state::AppPaths;
use crate::vault::{CredentialStore, passphrase_account, password_account, proxy_password_account};

/// Everything needed to establish one saved session's SSH connection. The
/// forwarding host and the terminal share this snapshot.
#[derive(Debug)]
pub struct ConnectionPlan {
    pub session_id: String,
    pub session_name: String,
    pub forwards: Vec<Forward>,
    pub chain: ConnectionChain,
    pub timeout_seconds: u64,
    pub known_hosts: KnownHosts,
}

/// Tests an SSH connection and reports its latency.
///
/// The global `lock` is held for the whole network phase to serialize
/// known_hosts writes. Secret resolution happens on the blocking pool before
/// the network phase.
pub async fn test(
    store: Arc<Mutex<Store>>,
    vault: Arc<dyn CredentialStore>,
    paths: AppPaths,
    lock: &tokio::sync::Mutex<()>,
    request: TestConnectionRequest,
) -> Result<TestConnectionResult, CommandError> {
    let known_hosts = KnownHosts {
        path: paths.known_hosts.clone(),
        trust_new: false,
        trusted: request.trusted_hosts.clone(),
    };
    let plan = resolve_test_plan(Arc::clone(&store), vault, request.clone(), known_hosts).await?;
    let host = plan.chain.target.host.clone();
    let port = plan.chain.target.port;

    let started = Instant::now();
    log::info!("connection test starting: target={host}:{port}");
    let mut client = match connect_plan(&plan, lock).await {
        Ok(client) => client,
        Err(error) => {
            log::warn!(
                "connection test failed: target={host}:{port} code={} elapsed_ms={}",
                error.code,
                started.elapsed().as_millis()
            );
            return Err(error);
        }
    };
    if let Err(error) = client.exec("true").await {
        let error = CommandError::from(error);
        log::warn!(
            "connection test failed: target={host}:{port} code={} elapsed_ms={}",
            error.code,
            started.elapsed().as_millis()
        );
        return Err(error);
    }
    let latency_ms = started.elapsed().as_millis();
    log::info!("connection test succeeded: target={host}:{port} latency_ms={latency_ms}");

    if let Some(session_id) = request.session_id {
        touch_last_connected(Arc::clone(&store), session_id).await;
    }
    Ok(TestConnectionResult {
        ok: true,
        latency_ms,
        host,
        port,
    })
}

/// Resolves a saved session and its jump chain into a connection plan.
pub async fn resolve_saved_plan(
    store: Arc<Mutex<Store>>,
    vault: Arc<dyn CredentialStore>,
    session_id: String,
    known_hosts: KnownHosts,
) -> Result<ConnectionPlan, CommandError> {
    tokio::task::spawn_blocking(move || {
        let (target, jumps) = {
            let store = store
                .lock()
                .map_err(|_| CommandError::internal("存储锁不可用"))?;
            let target = store.get_session(&session_id)?;
            let mut jumps = Vec::with_capacity(target.jump_sessions.len());
            for jump_id in &target.jump_sessions {
                let jump = store.get_session(jump_id).map_err(|error| {
                    if matches!(error, klyro_store::StoreError::NotFound) {
                        CommandError::new("invalid_input", "跳板机会话不存在")
                    } else {
                        CommandError::from(error)
                    }
                })?;
                jumps.push(jump);
            }
            (target, jumps)
        };

        saved_plan(target, jumps, vault.as_ref(), known_hosts)
    })
    .await
    .map_err(|_| CommandError::internal("读取连接配置失败"))?
}

/// Resolves the current editor form into a plan for a connection test.
pub async fn resolve_test_plan(
    store: Arc<Mutex<Store>>,
    vault: Arc<dyn CredentialStore>,
    request: TestConnectionRequest,
    known_hosts: KnownHosts,
) -> Result<ConnectionPlan, CommandError> {
    if request.jump_sessions.len() > 10 {
        return Err(CommandError::new("invalid_input", "跳板机最多 10 跳"));
    }
    let mut seen = std::collections::HashSet::new();
    for jump_id in &request.jump_sessions {
        if !seen.insert(jump_id) {
            return Err(CommandError::new("invalid_input", "跳板机不能重复"));
        }
    }
    tokio::task::spawn_blocking(move || {
        let jumps = {
            let store = store
                .lock()
                .map_err(|_| CommandError::internal("存储锁不可用"))?;
            let mut jumps = Vec::with_capacity(request.jump_sessions.len());
            for jump_id in &request.jump_sessions {
                if request.session_id.as_deref() == Some(jump_id.as_str()) {
                    return Err(CommandError::new(
                        "invalid_input",
                        "不能把当前会话设为跳板机",
                    ));
                }
                let jump = store.get_session(jump_id).map_err(|error| {
                    if matches!(error, klyro_store::StoreError::NotFound) {
                        CommandError::new("invalid_input", "跳板机会话不存在")
                    } else {
                        CommandError::from(error)
                    }
                })?;
                jumps.push(jump);
            }
            jumps
        };
        let target = test_target_config(&request, vault.as_ref())?;
        let mut chain = ConnectionChain {
            jumps: Vec::with_capacity(jumps.len()),
            target,
        };
        for jump in &jumps {
            chain
                .jumps
                .push(saved_connect_config(jump, vault.as_ref())?);
        }
        Ok(ConnectionPlan {
            session_id: request.session_id.clone().unwrap_or_default(),
            session_name: "测试连接".into(),
            forwards: Vec::new(),
            chain,
            timeout_seconds: request.timeout_seconds.clamp(1, 120),
            known_hosts,
        })
    })
    .await
    .map_err(|_| CommandError::internal("读取连接配置失败"))?
}

/// Connects a resolved plan under the plan's timeout and the shared
/// known_hosts lock.
pub async fn connect_plan(
    plan: &ConnectionPlan,
    known_hosts_lock: &tokio::sync::Mutex<()>,
) -> Result<SshClient, CommandError> {
    let _guard = known_hosts_lock.lock().await;
    match tokio::time::timeout(
        Duration::from_secs(plan.timeout_seconds),
        SshClient::connect_chain(&plan.chain, plan.known_hosts.clone()),
    )
    .await
    {
        Ok(Ok(client)) => Ok(client),
        Ok(Err(error)) => Err(CommandError::from_core(error)),
        Err(_) => Err(CommandError::new("timeout", "连接超时")),
    }
}

fn saved_plan(
    target: Session,
    jumps: Vec<Session>,
    vault: &dyn CredentialStore,
    known_hosts: KnownHosts,
) -> Result<ConnectionPlan, CommandError> {
    if jumps.len() > 10 {
        return Err(CommandError::new("invalid_input", "跳板机最多 10 跳"));
    }
    let mut chain = ConnectionChain {
        jumps: Vec::with_capacity(jumps.len()),
        target: saved_connect_config(&target, vault)?,
    };
    for jump in &jumps {
        chain.jumps.push(saved_connect_config(jump, vault)?);
    }
    Ok(ConnectionPlan {
        session_id: target.id,
        session_name: target.name,
        forwards: target.forwards,
        chain,
        timeout_seconds: target.timeout.clamp(1, 120) as u64,
        known_hosts,
    })
}

fn saved_connect_config(
    session: &Session,
    vault: &dyn CredentialStore,
) -> Result<ConnectConfig, CommandError> {
    let auth = resolve_session_auth(session, vault)?;
    let proxy = session_proxy_config(session, vault)?;
    Ok(ConnectConfig {
        host: session.host.clone(),
        port: session.port as u16,
        user: session.user.clone(),
        auth,
        proxy,
        keepalive: Some(Duration::from_secs(session.keepalive.clamp(1, 3600) as u64)),
    })
}

fn session_proxy_config(
    session: &Session,
    vault: &dyn CredentialStore,
) -> Result<Option<ProxyConfig>, CommandError> {
    let kind = match session.proxy_type {
        ProxyType::None => return Ok(None),
        ProxyType::Http => ProxyKind::Http,
        ProxyType::Socks5 => ProxyKind::Socks5,
    };
    let host = non_empty(session.proxy_host.clone())
        .ok_or_else(|| CommandError::new("invalid_input", "代理主机不能为空"))?;
    let port = session
        .proxy_port
        .filter(|port| (1..=65535).contains(port))
        .ok_or_else(|| CommandError::new("invalid_input", "代理端口必须在 1–65535 之间"))?
        as u16;
    let username = non_empty(session.proxy_username.clone());
    let password = if username.is_some() {
        vault.get(&proxy_password_account(&session.id))?
    } else {
        None
    };
    Ok(Some(ProxyConfig {
        kind,
        host,
        port,
        username,
        password,
    }))
}

fn test_target_config(
    request: &TestConnectionRequest,
    vault: &dyn CredentialStore,
) -> Result<ConnectConfig, CommandError> {
    let host = request.host.trim();
    if host.is_empty() {
        return Err(CommandError::new("invalid_input", "主机不能为空"));
    }
    if request.port == 0 {
        return Err(CommandError::new(
            "invalid_input",
            "端口必须在 1–65535 之间",
        ));
    }
    if request.user.trim().is_empty() {
        return Err(CommandError::new("invalid_input", "用户名不能为空"));
    }
    let auth = resolve_auth(request, vault)?;
    let proxy = test_proxy_config(request, vault)?;
    Ok(ConnectConfig {
        host: host.to_owned(),
        port: request.port,
        user: request.user.trim().to_owned(),
        auth,
        proxy,
        keepalive: None,
    })
}

fn test_proxy_config(
    request: &TestConnectionRequest,
    vault: &dyn CredentialStore,
) -> Result<Option<ProxyConfig>, CommandError> {
    let kind = match request.proxy_type {
        ProxyType::None => return Ok(None),
        ProxyType::Http => ProxyKind::Http,
        ProxyType::Socks5 => ProxyKind::Socks5,
    };
    let host = non_empty(request.proxy_host.clone())
        .ok_or_else(|| CommandError::new("invalid_input", "代理主机不能为空"))?;
    let port = request
        .proxy_port
        .filter(|port| (1..=65535).contains(port))
        .ok_or_else(|| CommandError::new("invalid_input", "代理端口必须在 1–65535 之间"))?
        as u16;
    let username = non_empty(request.proxy_username.clone());
    let password = if username.is_some() {
        match non_empty(request.proxy_password.clone()) {
            Some(password) => Some(SecretString::from(password)),
            None => match &request.session_id {
                Some(session_id) => vault.get(&proxy_password_account(session_id))?,
                None => None,
            },
        }
    } else {
        None
    };
    Ok(Some(ProxyConfig {
        kind,
        host,
        port,
        username,
        password,
    }))
}

fn non_empty(value: Option<String>) -> Option<String> {
    value.and_then(|value| {
        let trimmed = value.trim();
        (!trimmed.is_empty()).then(|| trimmed.to_owned())
    })
}

/// Resolves the [`AuthMethod`] for a saved session, reading its secret from the
/// credential store.
///
/// Secret reads may block (OS keychain), so callers on the async runtime should
/// use [`resolve_session_auth_off_thread`].
pub fn resolve_session_auth(
    session: &Session,
    vault: &dyn CredentialStore,
) -> Result<AuthMethod, CommandError> {
    match session.auth_type {
        AuthType::Password => {
            let password = vault.get(&password_account(&session.id))?.ok_or_else(|| {
                CommandError::new("invalid_input", "会话缺少密码，请在会话设置中重新保存")
            })?;
            Ok(AuthMethod::Password { password })
        }
        AuthType::Key => {
            let key_path = session
                .key_path
                .as_deref()
                .filter(|path| !path.trim().is_empty())
                .ok_or_else(|| CommandError::new("invalid_input", "公钥认证需要提供私钥路径"))?;
            let passphrase = vault.get(&passphrase_account(&session.id))?;
            Ok(AuthMethod::PublicKey {
                key_path: expand_key_path(key_path),
                passphrase,
            })
        }
    }
}

/// Runs [`resolve_session_auth`] on the blocking pool.
#[cfg(test)]
pub async fn resolve_session_auth_off_thread(
    session: Session,
    vault: Arc<dyn CredentialStore>,
) -> Result<AuthMethod, CommandError> {
    tokio::task::spawn_blocking(move || resolve_session_auth(&session, vault.as_ref()))
        .await
        .map_err(|_| CommandError::internal("读取凭据失败"))?
}

/// Resolves the [`AuthMethod`] without blocking the async runtime: all
/// credential-store reads happen inside [`tokio::task::spawn_blocking`]. A
/// join failure maps to `internal` and never includes secret material.
#[cfg(test)]
async fn resolve_auth_off_thread(
    request: TestConnectionRequest,
    vault: Arc<dyn CredentialStore>,
) -> Result<AuthMethod, CommandError> {
    tokio::task::spawn_blocking(move || resolve_auth(&request, vault.as_ref()))
        .await
        .map_err(|_| CommandError::internal("读取凭据失败"))?
}

/// Resolves the [`AuthMethod`] for a request, reading the vault when the
/// request itself does not carry the secret.
fn resolve_auth(
    request: &TestConnectionRequest,
    vault: &dyn CredentialStore,
) -> Result<AuthMethod, CommandError> {
    match request.auth_type {
        AuthType::Password => {
            let password = resolve_password(request, vault)?;
            Ok(AuthMethod::Password { password })
        }
        AuthType::Key => {
            let key_path = request
                .key_path
                .as_deref()
                .filter(|path| !path.trim().is_empty())
                .ok_or_else(|| CommandError::new("invalid_input", "公钥认证需要提供私钥路径"))?;
            // A typed passphrase wins; otherwise an edited session falls back
            // to the credential stored for its id. A blank passphrase is a
            // valid "no passphrase" value for a new quick-connect request.
            let passphrase = match request.normalized_passphrase() {
                Some(passphrase) => Some(SecretString::from(passphrase)),
                None => match &request.session_id {
                    Some(session_id) => vault.get(&passphrase_account(session_id))?,
                    None => None,
                },
            };
            Ok(AuthMethod::PublicKey {
                key_path: expand_key_path(key_path),
                passphrase,
            })
        }
    }
}

/// Resolves the password for password authentication: the request value first,
/// then the stored credential for `sessionId`. Fails with `invalid_input` when
/// neither is available, and `credential` when the vault cannot be read.
fn resolve_password(
    request: &TestConnectionRequest,
    vault: &dyn CredentialStore,
) -> Result<SecretString, CommandError> {
    if let Some(password) = &request.password
        && !password.is_empty()
    {
        return Ok(SecretString::from(password.clone()));
    }
    if let Some(session_id) = &request.session_id
        && let Some(password) = vault.get(&password_account(session_id))?
    {
        return Ok(password);
    }
    Err(CommandError::new("invalid_input", "密码认证需要提供密码"))
}

/// Updates a session's `last_connected_at` after a successful test. This is
/// best-effort bookkeeping: a failure here must not turn a successful
/// connection test into an error.
/// Refreshes a saved session's `last_connected_at` after a successful connect.
pub(crate) async fn touch_last_connected(store: Arc<Mutex<Store>>, session_id: String) {
    let _ = tokio::task::spawn_blocking(move || {
        let Ok(mut guard) = store.lock() else {
            return;
        };
        let _ = guard.touch_last_connected(&session_id);
    })
    .await;
}

/// Expands a leading `~/` or `~\` in a private-key path to the user's home
/// directory. Other paths are returned unchanged.
pub fn expand_key_path(path: &str) -> PathBuf {
    let rest = path.strip_prefix("~/").or_else(|| path.strip_prefix("~\\"));
    match rest {
        Some(rest) => dirs::home_dir()
            .map(|home| home.join(rest))
            .unwrap_or_else(|| PathBuf::from(path)),
        None => PathBuf::from(path),
    }
}

#[cfg(test)]
mod tests {
    use super::{expand_key_path, resolve_auth, resolve_auth_off_thread, test};
    use crate::dto::TestConnectionRequest;
    use crate::error::CommandError;
    use crate::state::AppPaths;
    use crate::vault::{
        CredentialStore, MemoryCredentialStore, passphrase_account, password_account,
    };
    use klyro_core::{AuthMethod, CoreError, KnownHosts};
    use klyro_store::{AuthType, ProxyType, Store};
    use secrecy::{ExposeSecret, SecretString};
    use std::path::PathBuf;
    use std::sync::{Arc, Mutex, OnceLock};
    use std::time::Duration;
    use tempfile::TempDir;

    fn sample_request() -> TestConnectionRequest {
        TestConnectionRequest {
            session_id: None,
            host: "127.0.0.1".into(),
            port: 22,
            user: "qs".into(),
            auth_type: AuthType::Password,
            key_path: None,
            password: Some("qs-test".into()),
            passphrase: None,
            timeout_seconds: 10,
            proxy_type: ProxyType::None,
            proxy_host: None,
            proxy_port: None,
            proxy_username: None,
            proxy_password: None,
            jump_sessions: Vec::new(),
            trusted_hosts: Vec::new(),
        }
    }

    fn store_handle() -> Arc<Mutex<Store>> {
        Arc::new(Mutex::new(Store::open_in_memory().unwrap()))
    }

    fn vault_handle() -> Arc<dyn CredentialStore> {
        Arc::new(MemoryCredentialStore::default())
    }

    fn temp_dir() -> &'static TempDir {
        static DIR: OnceLock<TempDir> = OnceLock::new();
        DIR.get_or_init(|| tempfile::tempdir().unwrap())
    }

    fn paths() -> AppPaths {
        let dir = temp_dir();
        AppPaths {
            db: dir.path().join("klyro.db"),
            known_hosts: dir.path().join("known_hosts"),
            app_data: dir.path().to_path_buf(),
            logs: dir.path().join("logs"),
            app_log_dir: dir.path().join("app-logs"),
        }
    }

    fn known_hosts_lock() -> tokio::sync::Mutex<()> {
        tokio::sync::Mutex::new(())
    }

    fn saved_session(auth_type: AuthType) -> klyro_store::Session {
        klyro_store::Session {
            id: "s-1".into(),
            name: "web".into(),
            folder_id: None,
            host: "127.0.0.1".into(),
            port: 2222,
            user: "qs".into(),
            auth_type,
            key_path: None,
            proxy_type: ProxyType::None,
            proxy_host: None,
            proxy_port: None,
            proxy_username: None,
            jump_host: None,
            jump_sessions: vec![],
            keepalive: 30,
            timeout: 10,
            auto_reconnect: true,
            default_path: None,
            start_command: None,
            log_enabled: false,
            tags: vec![],
            note: None,
            color: "blue".into(),
            favorite: false,
            last_connected_at: None,
            created_at: "t".into(),
            updated_at: "t".into(),
            forwards: vec![],
        }
    }

    #[test]
    fn saved_password_session_reads_the_stored_password() {
        let vault = MemoryCredentialStore::default();
        vault
            .set(
                &crate::vault::password_account("s-1"),
                &SecretString::from("stored-password".to_owned()),
            )
            .unwrap();

        match super::resolve_session_auth(&saved_session(AuthType::Password), &vault).unwrap() {
            AuthMethod::Password { password } => {
                assert_eq!(password.expose_secret(), "stored-password")
            }
            _ => panic!("expected password auth"),
        }
    }

    #[test]
    fn saved_session_without_a_password_is_invalid_input() {
        let vault = MemoryCredentialStore::default();
        let err =
            super::resolve_session_auth(&saved_session(AuthType::Password), &vault).unwrap_err();
        assert_eq!(err.code, "invalid_input");
    }

    fn saved_input(host: &str, jump_sessions: Vec<&str>) -> klyro_store::SessionInput {
        klyro_store::SessionInput {
            name: host.into(),
            folder_id: None,
            host: host.into(),
            port: 22,
            user: "qs".into(),
            auth_type: AuthType::Password,
            key_path: None,
            proxy_type: ProxyType::None,
            proxy_host: None,
            proxy_port: None,
            proxy_username: None,
            jump_host: None,
            jump_sessions: jump_sessions.into_iter().map(String::from).collect(),
            keepalive: 30,
            timeout: 10,
            auto_reconnect: true,
            default_path: None,
            start_command: None,
            log_enabled: false,
            tags: vec![],
            note: None,
            color: "blue".into(),
            favorite: false,
            forwards: vec![],
        }
    }

    fn known_hosts() -> KnownHosts {
        KnownHosts {
            path: temp_dir().path().join("known_hosts"),
            trust_new: false,
            trusted: Vec::new(),
        }
    }

    #[tokio::test]
    async fn saved_plan_includes_ordered_jumps_and_proxy_credentials() {
        let mut store = Store::open_in_memory().unwrap();
        store
            .create_session("jump-b", &saved_input("jump-b.invalid", vec![]))
            .unwrap();
        store
            .create_session("jump-a", &saved_input("jump-a.invalid", vec!["jump-b"]))
            .unwrap();
        let mut target = saved_input("target.invalid", vec!["jump-b", "jump-a"]);
        target.proxy_type = ProxyType::Http;
        target.proxy_host = Some("proxy.invalid".into());
        target.proxy_port = Some(3128);
        target.proxy_username = Some("proxy-user".into());
        store.create_session("target", &target).unwrap();

        let vault = MemoryCredentialStore::default();
        for id in ["jump-b", "jump-a", "target"] {
            vault
                .set(
                    &password_account(id),
                    &SecretString::from("password".to_owned()),
                )
                .unwrap();
        }
        vault
            .set(
                &crate::vault::proxy_password_account("target"),
                &SecretString::from("proxy-secret".to_owned()),
            )
            .unwrap();

        let plan = super::resolve_saved_plan(
            Arc::new(Mutex::new(store)),
            Arc::new(vault),
            "target".into(),
            known_hosts(),
        )
        .await
        .unwrap();

        assert_eq!(plan.chain.jumps.len(), 2);
        assert_eq!(plan.chain.jumps[0].host, "jump-b.invalid");
        assert_eq!(plan.chain.jumps[1].host, "jump-a.invalid");
        assert_eq!(plan.chain.jumps[1].keepalive, Some(Duration::from_secs(30)));
        let proxy = plan.chain.target.proxy.as_ref().unwrap();
        assert_eq!(proxy.host, "proxy.invalid");
        assert_eq!(proxy.username.as_deref(), Some("proxy-user"));
        assert_eq!(
            proxy.password.as_ref().unwrap().expose_secret(),
            "proxy-secret"
        );
    }

    #[tokio::test]
    async fn test_plan_uses_typed_proxy_password_or_stored_fallback() {
        let store = Store::open_in_memory().unwrap();
        let vault = MemoryCredentialStore::default();
        vault
            .set(
                &crate::vault::proxy_password_account("s-1"),
                &SecretString::from("stored-proxy".to_owned()),
            )
            .unwrap();

        let mut request = sample_request();
        request.session_id = Some("s-1".into());
        request.proxy_type = ProxyType::Socks5;
        request.proxy_host = Some("proxy.invalid".into());
        request.proxy_port = Some(1080);
        request.proxy_username = Some("proxy-user".into());

        let plan = super::resolve_test_plan(
            Arc::new(Mutex::new(store)),
            Arc::new(vault),
            request.clone(),
            known_hosts(),
        )
        .await
        .unwrap();
        assert_eq!(
            plan.chain
                .target
                .proxy
                .as_ref()
                .unwrap()
                .password
                .as_ref()
                .unwrap()
                .expose_secret(),
            "stored-proxy"
        );

        request.proxy_password = Some("typed-proxy".into());
        let plan = super::resolve_test_plan(
            Arc::new(Mutex::new(Store::open_in_memory().unwrap())),
            Arc::new(MemoryCredentialStore::default()),
            request,
            known_hosts(),
        )
        .await
        .unwrap();
        assert_eq!(
            plan.chain
                .target
                .proxy
                .as_ref()
                .unwrap()
                .password
                .as_ref()
                .unwrap()
                .expose_secret(),
            "typed-proxy"
        );
    }

    #[tokio::test]
    async fn test_plan_rejects_too_many_or_duplicate_jumps() {
        let mut store = Store::open_in_memory().unwrap();
        let vault = MemoryCredentialStore::default();
        for index in 0..11 {
            let id = format!("j-{index}");
            store
                .create_session(&id, &saved_input("jump.invalid", vec![]))
                .unwrap();
            vault
                .set(
                    &password_account(&id),
                    &SecretString::from("password".to_owned()),
                )
                .unwrap();
        }
        let store = Arc::new(Mutex::new(store));
        let vault: Arc<dyn CredentialStore> = Arc::new(vault);

        let mut request = sample_request();
        request.jump_sessions = vec!["j-1".into(), "j-1".into()];
        let error = super::resolve_test_plan(
            Arc::clone(&store),
            Arc::clone(&vault),
            request,
            known_hosts(),
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "invalid_input");

        let mut request = sample_request();
        request.jump_sessions = (0..11).map(|index| format!("j-{index}")).collect();
        let error = super::resolve_test_plan(store, vault, request, known_hosts())
            .await
            .unwrap_err();
        assert_eq!(error.code, "invalid_input");
    }

    #[tokio::test]
    async fn test_plan_rejects_an_incomplete_proxy() {
        let mut request = sample_request();
        request.proxy_type = ProxyType::Http;
        request.proxy_host = Some("  ".into());
        request.proxy_port = Some(3128);
        let error = super::resolve_test_plan(
            Arc::new(Mutex::new(Store::open_in_memory().unwrap())),
            Arc::new(MemoryCredentialStore::default()),
            request,
            known_hosts(),
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "invalid_input");
    }

    #[tokio::test]
    async fn unreachable_sshd_times_out() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let mut req = sample_request();
        req.host = "127.0.0.1".into();
        req.port = addr.port();
        req.timeout_seconds = 1;
        let err = test(
            store_handle(),
            vault_handle(),
            paths(),
            &known_hosts_lock(),
            req,
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "timeout");
    }

    #[test]
    fn unknown_host_maps_to_code_and_fingerprint() {
        let err = CommandError::from_core(CoreError::UnknownHostKey {
            host: "127.0.0.1".into(),
            port: 2222,
            fingerprint: "SHA256:abc".into(),
        });
        assert_eq!(err.code, "unknown_host_key");
        assert_eq!(err.details.unwrap()["fingerprint"], "SHA256:abc");
    }

    #[test]
    fn key_auth_falls_back_to_the_stored_passphrase() {
        let vault = MemoryCredentialStore::default();
        vault
            .set(
                &passphrase_account("s-1"),
                &SecretString::from("stored-passphrase".to_owned()),
            )
            .unwrap();

        let mut req = sample_request();
        req.auth_type = AuthType::Key;
        req.key_path = Some("C:/keys/id_ed25519".into());
        req.passphrase = None;
        req.session_id = Some("s-1".into());

        match resolve_auth(&req, &vault).unwrap() {
            AuthMethod::PublicKey {
                passphrase: Some(passphrase),
                ..
            } => assert_eq!(passphrase.expose_secret(), "stored-passphrase"),
            _ => panic!("expected stored passphrase"),
        }
    }

    /// Records which thread performed the credential read.
    struct ThreadRecordingVault {
        thread: Arc<Mutex<Option<std::thread::ThreadId>>>,
    }

    impl CredentialStore for ThreadRecordingVault {
        fn get(&self, _account: &str) -> Result<Option<SecretString>, crate::vault::VaultError> {
            *self.thread.lock().unwrap() = Some(std::thread::current().id());
            Ok(None)
        }

        fn set(
            &self,
            _account: &str,
            _secret: &SecretString,
        ) -> Result<(), crate::vault::VaultError> {
            Ok(())
        }

        fn delete(&self, _account: &str) -> Result<(), crate::vault::VaultError> {
            Ok(())
        }
    }

    #[tokio::test]
    async fn resolve_auth_reads_the_vault_off_the_async_thread() {
        let caller = std::thread::current().id();
        let recorded = Arc::new(Mutex::new(None));
        let vault: Arc<dyn CredentialStore> = Arc::new(ThreadRecordingVault {
            thread: Arc::clone(&recorded),
        });

        let mut req = sample_request();
        req.auth_type = AuthType::Key;
        req.key_path = Some("C:/keys/id_ed25519".into());
        req.passphrase = None;
        req.session_id = Some("s-1".into());

        resolve_auth_off_thread(req, vault).await.unwrap();

        let read_on = recorded.lock().unwrap().expect("vault should be read");
        assert_ne!(
            read_on, caller,
            "credential reads must not block the runtime"
        );
    }

    #[test]
    fn typed_passphrase_wins_over_the_stored_one() {
        let vault = MemoryCredentialStore::default();
        vault
            .set(
                &passphrase_account("s-1"),
                &SecretString::from("stored-passphrase".to_owned()),
            )
            .unwrap();

        let mut req = sample_request();
        req.auth_type = AuthType::Key;
        req.key_path = Some("C:/keys/id_ed25519".into());
        req.passphrase = Some("new-passphrase".into());
        req.session_id = Some("s-1".into());

        match resolve_auth(&req, &vault).unwrap() {
            AuthMethod::PublicKey {
                passphrase: Some(passphrase),
                ..
            } => assert_eq!(passphrase.expose_secret(), "new-passphrase"),
            _ => panic!("expected typed passphrase"),
        }
    }

    #[test]
    fn empty_passphrase_becomes_none() {
        let mut req = sample_request();
        req.auth_type = AuthType::Key;
        req.key_path = Some("C:/key".into());
        req.passphrase = Some(String::new());
        assert!(req.normalized_passphrase().is_none());
    }

    #[test]
    fn expand_key_path_expands_tilde() {
        let home = dirs::home_dir().expect("home directory should be resolvable");
        assert_eq!(
            expand_key_path("~/.ssh/id_ed25519"),
            home.join(".ssh/id_ed25519")
        );
        assert_eq!(
            expand_key_path(r"~\.ssh\id_ed25519"),
            home.join(r".ssh\id_ed25519")
        );
        assert_eq!(
            expand_key_path("C:/keys/id_ed25519"),
            PathBuf::from("C:/keys/id_ed25519")
        );
    }
}
