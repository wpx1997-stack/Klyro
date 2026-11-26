//! Connection-test service.
//!
//! Resolves a session's secret material, performs a real SSH connection test
//! against the target, and maps the outcome to a [`CommandError`]. The test is
//! bounded by [`tokio::time::timeout`], and known_hosts writes are serialized
//! behind the shared known_hosts lock.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use quickshell_core::{AuthMethod, ConnectConfig, CoreError, KnownHosts, SshClient};
use quickshell_store::{AuthType, ProxyType, Session, Store};
use secrecy::SecretString;

use crate::dto::{TestConnectionRequest, TestConnectionResult};
use crate::error::CommandError;
use crate::state::AppPaths;
use crate::vault::{CredentialStore, passphrase_account, password_account};

/// Tests an SSH connection and reports its latency.
///
/// The global `lock` is held for the whole network phase to serialize
/// known_hosts writes. The SQLite `store` mutex is never held across an
/// `.await`: the store is only touched after a successful test, via
/// `spawn_blocking`.
pub async fn test(
    store: Arc<Mutex<Store>>,
    vault: Arc<dyn CredentialStore>,
    paths: AppPaths,
    lock: &tokio::sync::Mutex<()>,
    request: TestConnectionRequest,
) -> Result<TestConnectionResult, CommandError> {
    // Reject unsupported configurations before touching secrets or the network.
    if request.proxy_type != ProxyType::None {
        return Err(CommandError::new("unsupported", "测试连接暂不支持代理"));
    }
    if request
        .jump_host
        .as_deref()
        .is_some_and(|jump| !jump.trim().is_empty())
    {
        return Err(CommandError::new("unsupported", "测试连接暂不支持跳板机"));
    }

    let host = request.host.clone();
    let port = request.port;
    let user = request.user.clone();
    let timeout = request.timeout_seconds.clamp(1, 120);

    // Resolve secret material before any network activity. Credential-store
    // reads can block (OS keychain / Credential Manager), so they run on the
    // blocking pool instead of stalling an async worker.
    let auth = resolve_auth_off_thread(request.clone(), Arc::clone(&vault)).await?;

    // Serialize known_hosts writes for the whole test.
    let _guard = lock.lock().await;

    let config = ConnectConfig {
        host: host.clone(),
        port,
        user: user.clone(),
        auth,
        proxy: None,
        keepalive: None,
    };
    let known_hosts = KnownHosts {
        path: paths.known_hosts.clone(),
        trust_new: request.trust_new_host,
        trusted: Vec::new(),
    };

    // The timeout only covers the network phase, after secret resolution.
    let started = Instant::now();
    let outcome = tokio::time::timeout(Duration::from_secs(timeout), async move {
        let mut client = SshClient::connect(&config, known_hosts).await?;
        client.exec("true").await?;
        Ok::<(), CoreError>(())
    })
    .await;

    match outcome {
        Ok(Ok(())) => {
            let latency_ms = started.elapsed().as_millis();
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
        Ok(Err(core)) => Err(CommandError::from_core(core)),
        Err(_) => Err(CommandError::new("timeout", "连接超时")),
    }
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
async fn touch_last_connected(store: Arc<Mutex<Store>>, session_id: String) {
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
    use crate::vault::{CredentialStore, MemoryCredentialStore, passphrase_account};
    use quickshell_core::{AuthMethod, CoreError};
    use quickshell_store::{AuthType, ProxyType, Store};
    use secrecy::{ExposeSecret, SecretString};
    use std::path::PathBuf;
    use std::sync::{Arc, Mutex, OnceLock};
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
            trust_new_host: false,
            timeout_seconds: 10,
            proxy_type: ProxyType::None,
            jump_host: None,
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
            db: dir.path().join("quickshell.db"),
            known_hosts: dir.path().join("known_hosts"),
            app_data: dir.path().to_path_buf(),
            logs: dir.path().join("logs"),
        }
    }

    fn known_hosts_lock() -> tokio::sync::Mutex<()> {
        tokio::sync::Mutex::new(())
    }

    fn saved_session(auth_type: AuthType) -> quickshell_store::Session {
        quickshell_store::Session {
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

    #[tokio::test]
    async fn rejects_proxy_and_jump_host_as_unsupported() {
        let mut req = sample_request();
        req.proxy_type = ProxyType::Http;
        let err = test(
            store_handle(),
            vault_handle(),
            paths(),
            &known_hosts_lock(),
            req,
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "unsupported");

        let mut req = sample_request();
        req.jump_host = Some("ops@10.0.0.5".into());
        let err = test(
            store_handle(),
            vault_handle(),
            paths(),
            &known_hosts_lock(),
            req,
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "unsupported");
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
