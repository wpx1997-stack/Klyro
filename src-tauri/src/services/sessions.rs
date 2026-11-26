//! Session CRUD services with credential compensation.
//!
//! These functions implement §7.1 of the design: secret operations happen
//! before the database commit, and a database failure rolls the credential
//! store back to a consistent state. SQLite is the single source of truth for
//! session existence; the credential store only ever holds secret material.
//!
//! [`SessionRepository`] abstracts the store so compensation paths can be
//! exercised with an injected failing implementation in tests.

use secrecy::SecretString;
use uuid::Uuid;

use quickshell_store::Store;
use quickshell_store::{AuthType, Forward, ForwardInput, Session, SessionInput, StoreError};

use crate::dto::{CredentialState, SessionDto, SessionFormDto, to_session_dto};
use crate::error::CommandError;
use crate::secrets::{
    SecretInputs, SecretMode, apply_secret_changes, plan_secret_changes, restore_secrets,
    snapshot_secrets,
};
use crate::vault::{
    CredentialStore, VaultError, passphrase_account, password_account, proxy_password_account,
};

/// The subset of `Store` the session services need.
///
/// Implemented by [`Store`] in production and by test doubles that can inject
/// database failures to verify compensation behaviour.
/// Result of an update: the saved DTO plus whether forwarding must be reset.
#[derive(Debug, Clone)]
pub struct SessionUpdateOutcome {
    pub session: SessionDto,
    pub network_changed: bool,
}

pub trait SessionRepository {
    fn list_sessions(&self) -> Result<Vec<Session>, StoreError>;
    fn get_session(&self, id: &str) -> Result<Session, StoreError>;
    fn create_session(&mut self, id: &str, input: &SessionInput) -> Result<Session, StoreError>;
    fn update_session(&mut self, id: &str, input: &SessionInput) -> Result<Session, StoreError>;
    fn delete_session(&mut self, id: &str) -> Result<(), StoreError>;
    fn touch_last_connected(&mut self, id: &str) -> Result<(), StoreError>;
}

impl SessionRepository for Store {
    fn list_sessions(&self) -> Result<Vec<Session>, StoreError> {
        Store::list_sessions(self)
    }

    fn get_session(&self, id: &str) -> Result<Session, StoreError> {
        Store::get_session(self, id)
    }

    fn create_session(&mut self, id: &str, input: &SessionInput) -> Result<Session, StoreError> {
        Store::create_session(self, id, input)
    }

    fn update_session(&mut self, id: &str, input: &SessionInput) -> Result<Session, StoreError> {
        Store::update_session(self, id, input)
    }

    fn delete_session(&mut self, id: &str) -> Result<(), StoreError> {
        Store::delete_session(self, id)
    }

    fn touch_last_connected(&mut self, id: &str) -> Result<(), StoreError> {
        Store::touch_last_connected(self, id)
    }
}

/// Maps a session's auth type and the availability of its credential to a
/// [`CredentialState`], per §7.2 of the design. A vault read failure never
/// fails the whole list; it degrades to [`CredentialState::Unavailable`].
pub fn credential_state(vault: &dyn CredentialStore, session: &Session) -> CredentialState {
    match session.auth_type {
        AuthType::Password => match vault.get(&password_account(&session.id)) {
            Ok(Some(_)) => CredentialState::Present,
            Ok(None) => CredentialState::Missing,
            Err(_) => CredentialState::Unavailable,
        },
        AuthType::Key => match vault.get(&passphrase_account(&session.id)) {
            Ok(Some(_)) => CredentialState::Present,
            Ok(None) => CredentialState::NotRequired,
            Err(_) => CredentialState::Unavailable,
        },
    }
}

/// Maps a session's proxy configuration and stored proxy password to a
/// [`CredentialState`]. Sessions without proxy auth do not require a secret.
pub fn proxy_credential_state(vault: &dyn CredentialStore, session: &Session) -> CredentialState {
    if !session_has_proxy_auth(session) {
        return CredentialState::NotRequired;
    }
    match vault.get(&proxy_password_account(&session.id)) {
        Ok(Some(_)) => CredentialState::Present,
        Ok(None) => CredentialState::Missing,
        Err(_) => CredentialState::Unavailable,
    }
}

/// Lists all sessions with their credential state.
pub fn list(
    store: &dyn SessionRepository,
    vault: &dyn CredentialStore,
) -> Result<Vec<SessionDto>, CommandError> {
    let sessions = store.list_sessions()?;
    Ok(sessions
        .into_iter()
        .map(|session| {
            let state = credential_state(vault, &session);
            let proxy_state = proxy_credential_state(vault, &session);
            to_session_dto(session, state, proxy_state)
        })
        .collect())
}

/// Creates a session: apply secrets, then insert into the database. A database
/// failure deletes the freshly written secrets.
pub fn create(
    store: &mut dyn SessionRepository,
    vault: &dyn CredentialStore,
    form: SessionFormDto,
) -> Result<SessionDto, CommandError> {
    let id = Uuid::new_v4().to_string();
    let mut form = form;
    let password = form.password.take().map(SecretString::from);
    let passphrase = form.passphrase.take().map(SecretString::from);
    let proxy_password = form.proxy_password.take().map(SecretString::from);
    let clear_password = form.clear_password;
    let clear_passphrase = form.clear_passphrase;
    let clear_proxy_password = form.clear_proxy_password;
    let input = form.into_input()?;

    let changes = plan_secret_changes(
        SecretMode::Create,
        &id,
        None,
        input.auth_type,
        SecretInputs {
            password,
            passphrase,
            proxy_password,
            proxy_auth_enabled: proxy_auth_enabled(&input),
            proxy_auth_previously_enabled: false,
            clear_password,
            clear_passphrase,
            clear_proxy_password,
        },
    )?;
    if let Err(error) = apply_secret_changes(vault, &changes) {
        let primary = CommandError::from(error);
        let accounts: Vec<String> = changes
            .set
            .iter()
            .map(|(account, _)| account.clone())
            .collect();
        return match delete_secret_accounts(vault, accounts.iter().map(String::as_str)) {
            Ok(()) => Err(primary),
            Err(_) => Err(compensation_failure("创建会话", &id, &primary.code)),
        };
    }

    match store.create_session(&id, &input) {
        Ok(created) => {
            let state = credential_state(vault, &created);
            let proxy_state = proxy_credential_state(vault, &created);
            Ok(to_session_dto(created, state, proxy_state))
        }
        Err(error) => {
            let primary = CommandError::from(error);
            // Compensate only the accounts this create actually wrote; deleting
            // an account that was never set could remove an unrelated secret.
            let accounts: Vec<String> = changes
                .set
                .iter()
                .map(|(account, _)| account.clone())
                .collect();
            match delete_secret_accounts(vault, accounts.iter().map(String::as_str)) {
                Ok(()) => Err(primary),
                Err(_) => Err(compensation_failure("创建会话", &id, &primary.code)),
            }
        }
    }
}

/// Updates a session: snapshot old secrets, apply the new ones, then update the
/// database. A database failure restores the old snapshot.
pub fn update(
    store: &mut dyn SessionRepository,
    vault: &dyn CredentialStore,
    id: &str,
    form: SessionFormDto,
) -> Result<SessionUpdateOutcome, CommandError> {
    let mut form = form;
    let password = form.password.take().map(SecretString::from);
    let passphrase = form.passphrase.take().map(SecretString::from);
    let proxy_password = form.proxy_password.take().map(SecretString::from);
    let clear_password = form.clear_password;
    let clear_passphrase = form.clear_passphrase;
    let clear_proxy_password = form.clear_proxy_password;
    let connection_secrets_changed = password.is_some()
        || passphrase.is_some()
        || proxy_password.is_some()
        || clear_password
        || clear_passphrase
        || clear_proxy_password;

    // Validate before touching the database or the credential store.
    let input = form.into_input()?;
    let existing = store.get_session(id)?;
    let network_changed = connection_secrets_changed || network_config_changed(&existing, &input);
    let changes = plan_secret_changes(
        SecretMode::Update,
        id,
        Some(existing.auth_type),
        input.auth_type,
        SecretInputs {
            password,
            passphrase,
            proxy_password,
            proxy_auth_enabled: proxy_auth_enabled(&input),
            proxy_auth_previously_enabled: session_has_proxy_auth(&existing),
            clear_password,
            clear_passphrase,
            clear_proxy_password,
        },
    )?;

    // A folder/favorite/note-only edit plans no credential operations. It must
    // not require the vault at all: snapshotting here would make such an edit
    // fail whenever the credential store is unavailable.
    let snapshot = if changes.set.is_empty() && changes.delete.is_empty() {
        None
    } else {
        Some(snapshot_secrets(vault, id)?)
    };

    if let Some(snapshot) = &snapshot
        && let Err(error) = apply_secret_changes(vault, &changes)
    {
        // `apply_secret_changes` deletes-then-sets, so it may have removed an
        // old credential before failing on the new one. Roll the snapshot back
        // before reporting the failure; if the rollback itself fails, report
        // `internal` (without any secret value).
        let primary = CommandError::from(error);
        return match restore_secrets(vault, id, snapshot) {
            Ok(()) => Err(primary),
            Err(_) => Err(compensation_failure("更新会话", id, &primary.code)),
        };
    }

    match store.update_session(id, &input) {
        Ok(updated) => {
            let state = credential_state(vault, &updated);
            let proxy_state = proxy_credential_state(vault, &updated);
            Ok(SessionUpdateOutcome {
                session: to_session_dto(updated, state, proxy_state),
                network_changed,
            })
        }
        Err(error) => {
            let primary = CommandError::from(error);
            match snapshot {
                None => Err(primary),
                Some(snapshot) => match restore_secrets(vault, id, &snapshot) {
                    Ok(()) => Err(primary),
                    Err(_) => Err(compensation_failure("更新会话", id, &primary.code)),
                },
            }
        }
    }
}

/// Deletes a session: snapshot, delete secrets, then delete the database row. A
/// secret-delete failure keeps the row; a database failure restores the
/// snapshot.
pub fn delete(
    store: &mut dyn SessionRepository,
    vault: &dyn CredentialStore,
    id: &str,
) -> Result<(), CommandError> {
    // Resolve `not_found` before touching any credentials.
    store.get_session(id)?;
    let snapshot = snapshot_secrets(vault, id)?;

    // `delete_secrets` removes the password first, then the passphrase. If the
    // second delete fails the first one has already happened, so restore the
    // snapshot before reporting the failure.
    if let Err(error) = delete_secrets(vault, id) {
        let primary = CommandError::from(error);
        return match restore_secrets(vault, id, &snapshot) {
            Ok(()) => Err(primary),
            Err(_) => Err(compensation_failure("删除会话", id, &primary.code)),
        };
    }

    match store.delete_session(id) {
        Ok(()) => Ok(()),
        Err(error) => {
            let primary = CommandError::from(error);
            // Restore the credentials we just deleted.
            match restore_secrets(vault, id, &snapshot) {
                Ok(()) => Err(primary),
                Err(_) => Err(compensation_failure("删除会话", id, &primary.code)),
            }
        }
    }
}

/// Duplicates a session under a new id: copy secrets, then insert the copy. A
/// database failure deletes the copied secrets; the copy's `last_connected_at`
/// is empty and its name gets a ` 副本` suffix (with an incrementing number on
/// collision).
pub fn duplicate(
    store: &mut dyn SessionRepository,
    vault: &dyn CredentialStore,
    id: &str,
) -> Result<SessionDto, CommandError> {
    let source = store.get_session(id)?;
    let snapshot = snapshot_secrets(vault, id)?;

    let new_id = Uuid::new_v4().to_string();
    // Copy the source's secrets (if any) to the new id, remembering exactly
    // which accounts were written so a partial copy can be rolled back.
    let mut copied_accounts: Vec<String> = Vec::new();
    for (account, secret) in snapshot.entries(&new_id) {
        if let Err(error) = vault.set(&account, &secret) {
            let primary = CommandError::from(error);
            return match delete_secret_accounts(vault, copied_accounts.iter().map(String::as_str)) {
                Ok(()) => Err(primary),
                Err(_) => Err(compensation_failure("复制会话", id, &primary.code)),
            };
        }
        copied_accounts.push(account);
    }

    let name = unique_duplicate_name(store, &source.name);
    let input = duplicate_input(&source, name);

    match store.create_session(&new_id, &input) {
        Ok(created) => {
            let state = credential_state(vault, &created);
            let proxy_state = proxy_credential_state(vault, &created);
            Ok(to_session_dto(created, state, proxy_state))
        }
        Err(error) => {
            let primary = CommandError::from(error);
            // Roll back only the copied secrets.
            match delete_secret_accounts(vault, copied_accounts.iter().map(String::as_str)) {
                Ok(()) => Err(primary),
                Err(_) => Err(compensation_failure("复制会话", id, &primary.code)),
            }
        }
    }
}

/// Deletes both credential accounts for a session. Attempts both deletes even
/// when the first fails, returning the first error.
fn delete_secrets(vault: &dyn CredentialStore, id: &str) -> Result<(), VaultError> {
    let password = password_account(id);
    let passphrase = passphrase_account(id);
    let proxy_password = proxy_password_account(id);
    delete_secret_accounts(
        vault,
        [
            password.as_str(),
            passphrase.as_str(),
            proxy_password.as_str(),
        ],
    )
}

/// Deletes the given credential accounts, attempting every delete. Returns the
/// first error if any delete failed.
fn delete_secret_accounts<'a>(
    vault: &dyn CredentialStore,
    accounts: impl IntoIterator<Item = &'a str>,
) -> Result<(), VaultError> {
    let mut first_error = None;
    for account in accounts {
        if let Err(error) = vault.delete(account)
            && first_error.is_none()
        {
            first_error = Some(error);
        }
    }
    match first_error {
        Some(error) => Err(error),
        None => Ok(()),
    }
}

/// Builds the surfaced error for a primary operation that failed *and* whose
/// credential compensation also failed. Details are non-secret: the session id
/// and the primary error code only.
fn compensation_failure(action: &str, id: &str, primary_code: &str) -> CommandError {
    CommandError::internal(format!("{action}失败且凭据回滚失败，凭据可能未完全同步")).with_details(
        serde_json::json!({
            "sessionId": id,
            "primaryCode": primary_code,
        }),
    )
}

/// Whether a saved session should own a proxy-password credential.
fn proxy_auth_enabled(input: &SessionInput) -> bool {
    input.proxy_type != quickshell_store::ProxyType::None
        && input
            .proxy_username
            .as_deref()
            .is_some_and(|username| !username.trim().is_empty())
}

/// Whether a stored session already has an active proxy username.
fn session_has_proxy_auth(session: &Session) -> bool {
    session.proxy_type != quickshell_store::ProxyType::None
        && session
            .proxy_username
            .as_deref()
            .is_some_and(|username| !username.trim().is_empty())
}

/// Whether a save changes anything the forwarding host or a future terminal
/// would use. Cosmetic edits must not disturb live forwards.
fn network_config_changed(old: &Session, new: &SessionInput) -> bool {
    old.host != new.host
        || old.port != new.port
        || old.user != new.user
        || old.auth_type != new.auth_type
        || old.key_path != new.key_path
        || old.proxy_type != new.proxy_type
        || old.proxy_host != new.proxy_host
        || old.proxy_port != new.proxy_port
        || old.proxy_username != new.proxy_username
        || old.jump_sessions != new.jump_sessions
        || old.keepalive != new.keepalive
        || old.forwards.len() != new.forwards.len()
        || old.forwards.iter().zip(&new.forwards).any(|(old, new)| {
            old.r#type != new.r#type
                || old.bind != new.bind
                || old.local_port != new.local_port
                || old.remote_host != new.remote_host
                || old.remote_port != new.remote_port
                || old.enabled != new.enabled
        })
}

/// Builds a [`SessionInput`] for a duplicate: non-secret config and forwarding
/// rules are copied; timestamps and `last_connected_at` are not.
fn duplicate_input(source: &Session, name: String) -> SessionInput {
    SessionInput {
        name,
        folder_id: source.folder_id.clone(),
        host: source.host.clone(),
        port: source.port,
        user: source.user.clone(),
        auth_type: source.auth_type,
        key_path: source.key_path.clone(),
        proxy_type: source.proxy_type,
        proxy_host: source.proxy_host.clone(),
        proxy_port: source.proxy_port,
        proxy_username: source.proxy_username.clone(),
        jump_host: source.jump_host.clone(),
        jump_sessions: source.jump_sessions.clone(),
        keepalive: source.keepalive,
        timeout: source.timeout,
        auto_reconnect: source.auto_reconnect,
        default_path: source.default_path.clone(),
        start_command: source.start_command.clone(),
        log_enabled: source.log_enabled,
        tags: source.tags.clone(),
        note: source.note.clone(),
        color: source.color.clone(),
        favorite: source.favorite,
        forwards: source.forwards.iter().map(forward_to_input).collect(),
    }
}

fn forward_to_input(forward: &Forward) -> ForwardInput {
    ForwardInput {
        r#type: forward.r#type,
        bind: forward.bind.clone(),
        local_port: forward.local_port,
        remote_host: forward.remote_host.clone(),
        remote_port: forward.remote_port,
        enabled: forward.enabled,
    }
}

/// Chooses an unused duplicate name: `"<base> 副本"`, then
/// `"<base> 副本 2"`, `"<base> 副本 3"`, …
fn unique_duplicate_name(store: &dyn SessionRepository, base: &str) -> String {
    let existing: Vec<String> = store
        .list_sessions()
        .map(|sessions| sessions.into_iter().map(|s| s.name).collect())
        .unwrap_or_default();

    let mut candidate = format!("{base} 副本");
    let mut suffix = 2;
    while existing.iter().any(|name| name == &candidate) {
        candidate = format!("{base} 副本 {suffix}");
        suffix += 1;
    }
    candidate
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vault::{
        MemoryCredentialStore, passphrase_account, password_account, proxy_password_account,
    };
    use secrecy::ExposeSecret;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};

    /// Returns a [`SessionFormDto`] mirroring the store tests' sample input,
    /// with a fixed password of `qs-test-password`.
    fn sample_form() -> SessionFormDto {
        SessionFormDto {
            name: "prod-web-01".into(),
            folder_id: None,
            host: "example.com".into(),
            port: 22,
            user: "deploy".into(),
            auth_type: AuthType::Password,
            key_path: None,
            proxy_type: quickshell_store::ProxyType::None,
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
            log_enabled: true,
            tags: vec![],
            note: None,
            color: "blue".into(),
            favorite: false,
            forwards: vec![],
            password: Some("qs-test-password".into()),
            passphrase: None,
            proxy_password: None,
            clear_password: false,
            clear_passphrase: false,
            clear_proxy_password: false,
        }
    }

    /// A [`CredentialStore`] whose `set` / `get` / `delete` operations can be
    /// forced to fail independently, optionally delegating to an in-memory
    /// backing store.
    #[derive(Default)]
    struct FailingVault {
        fail_set: bool,
        fail_get: bool,
        fail_delete: bool,
        /// When set, `set` fails only for this exact account (used to simulate
        /// a partial apply: deletes succeed, but writing the new secret fails).
        fail_set_account: Option<String>,
        /// When set, `set` fails for any account ending with this suffix.
        fail_set_account_suffix: Option<String>,
        /// When set, the first `delete` for this exact account fails.
        fail_delete_account_once: Option<String>,
        delete_once_used: AtomicBool,
        /// When set, `get` / `set` / `delete` delegate here instead of doing
        /// nothing.
        inner: Option<Arc<MemoryCredentialStore>>,
    }

    impl FailingVault {
        fn fail_on_set() -> Self {
            FailingVault {
                fail_set: true,
                ..Default::default()
            }
        }

        fn fail_on_get() -> Self {
            FailingVault {
                fail_get: true,
                ..Default::default()
            }
        }

        /// Delegates reads and deletes to `inner` but fails `set` for `account`.
        fn fail_set_for(account: String, inner: Arc<MemoryCredentialStore>) -> Self {
            FailingVault {
                fail_set_account: Some(account),
                inner: Some(inner),
                ..Default::default()
            }
        }

        /// Fails only the first `delete` for `account`, so a compensation
        /// restore can succeed afterwards.
        fn fail_delete_once_for(account: String, inner: Arc<MemoryCredentialStore>) -> Self {
            FailingVault {
                fail_delete_account_once: Some(account),
                inner: Some(inner),
                ..Default::default()
            }
        }

        /// Delegates reads and writes to `inner`, but fails every delete (used
        /// to make a rollback fail after a primary database failure).
        fn fail_delete_with(inner: Arc<MemoryCredentialStore>) -> Self {
            FailingVault {
                fail_delete: true,
                inner: Some(inner),
                ..Default::default()
            }
        }
    }

    impl CredentialStore for FailingVault {
        fn get(&self, account: &str) -> Result<Option<SecretString>, VaultError> {
            if self.fail_get {
                return Err(VaultError::Unavailable("forced".into()));
            }
            if let Some(inner) = &self.inner {
                return inner.get(account);
            }
            Ok(None)
        }

        fn set(&self, account: &str, secret: &SecretString) -> Result<(), VaultError> {
            if self.fail_set
                || self.fail_set_account.as_deref() == Some(account)
                || self
                    .fail_set_account_suffix
                    .as_deref()
                    .is_some_and(|suffix| account.ends_with(suffix))
            {
                return Err(VaultError::Unavailable("forced".into()));
            }
            if let Some(inner) = &self.inner {
                return inner.set(account, secret);
            }
            Ok(())
        }

        fn delete(&self, account: &str) -> Result<(), VaultError> {
            if self.fail_delete {
                return Err(VaultError::Unavailable("forced".into()));
            }
            if self.fail_delete_account_once.as_deref() == Some(account)
                && !self.delete_once_used.swap(true, Ordering::SeqCst)
            {
                return Err(VaultError::Unavailable("forced".into()));
            }
            if let Some(inner) = &self.inner {
                return inner.delete(account);
            }
            Ok(())
        }
    }

    /// A [`SessionRepository`] wrapping a real [`Store`] whose create/update/
    /// delete operations can be forced to fail (as a `database`-code error).
    struct FailingStore {
        inner: Store,
        fail_create: bool,
        fail_update: bool,
        fail_delete: bool,
    }

    impl FailingStore {
        fn fail_on_create(inner: Store) -> Self {
            FailingStore {
                inner,
                fail_create: true,
                fail_update: false,
                fail_delete: false,
            }
        }

        fn fail_on_update(inner: Store) -> Self {
            FailingStore {
                inner,
                fail_create: false,
                fail_update: true,
                fail_delete: false,
            }
        }

        fn fail_on_delete(inner: Store) -> Self {
            FailingStore {
                inner,
                fail_create: false,
                fail_update: false,
                fail_delete: true,
            }
        }
    }

    impl SessionRepository for FailingStore {
        fn list_sessions(&self) -> Result<Vec<Session>, StoreError> {
            self.inner.list_sessions()
        }

        fn get_session(&self, id: &str) -> Result<Session, StoreError> {
            self.inner.get_session(id)
        }

        fn create_session(
            &mut self,
            id: &str,
            input: &SessionInput,
        ) -> Result<Session, StoreError> {
            if self.fail_create {
                return Err(StoreError::Migration("forced failure".into()));
            }
            self.inner.create_session(id, input)
        }

        fn update_session(
            &mut self,
            id: &str,
            input: &SessionInput,
        ) -> Result<Session, StoreError> {
            if self.fail_update {
                // Migration maps to the "database" error code, matching the
                // real DB failure this double simulates.
                return Err(StoreError::Migration("forced failure".into()));
            }
            self.inner.update_session(id, input)
        }

        fn delete_session(&mut self, id: &str) -> Result<(), StoreError> {
            if self.fail_delete {
                return Err(StoreError::Migration("forced failure".into()));
            }
            self.inner.delete_session(id)
        }

        fn touch_last_connected(&mut self, id: &str) -> Result<(), StoreError> {
            self.inner.touch_last_connected(id)
        }
    }

    /// Asserts the secret appears in none of the SQLite files that exist at
    /// `dir`. Under WAL the row may live in `qs.db-wal` until a checkpoint, so
    /// every journal file must be scanned.
    fn assert_secret_absent_from_db_files(dir: &std::path::Path, secret: &str) {
        for name in ["qs.db", "qs.db-wal", "qs.db-shm"] {
            let path = dir.join(name);
            if let Ok(bytes) = std::fs::read(&path) {
                assert!(
                    !String::from_utf8_lossy(&bytes).contains(secret),
                    "{} contains the secret",
                    path.display()
                );
            }
        }
    }

    #[test]
    fn create_password_session_writes_vault_and_not_db_file() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = Store::open(dir.path().join("qs.db")).unwrap();
        let vault = MemoryCredentialStore::default();
        let form = sample_form();
        let dto = create(&mut store, &vault, form).unwrap();
        assert_eq!(dto.credential_state, CredentialState::Present);
        assert_eq!(
            vault
                .get(&password_account(&dto.id))
                .unwrap()
                .unwrap()
                .expose_secret(),
            "qs-test-password"
        );
        // The row really exists before we inspect the files.
        assert!(store.get_session(&dto.id).is_ok());
        // Closing the connection checkpoints/removes the WAL; scan whatever
        // remains so the assertion is meaningful under WAL.
        drop(store);
        assert_secret_absent_from_db_files(dir.path(), "qs-test-password");
    }

    #[test]
    fn proxy_password_is_written_to_the_vault_and_not_the_database_files() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = Store::open(dir.path().join("qs.db")).unwrap();
        let vault = MemoryCredentialStore::default();
        let mut form = sample_form();
        form.proxy_type = quickshell_store::ProxyType::Http;
        form.proxy_host = Some("proxy.local".into());
        form.proxy_port = Some(3128);
        form.proxy_username = Some("proxy-user".into());
        form.proxy_password = Some("proxy-secret".into());
        let dto = create(&mut store, &vault, form).unwrap();
        assert_eq!(
            vault
                .get(&proxy_password_account(&dto.id))
                .unwrap()
                .unwrap()
                .expose_secret(),
            "proxy-secret"
        );
        drop(store);
        assert_secret_absent_from_db_files(dir.path(), "proxy-secret");
    }

    #[test]
    fn create_rolls_back_secrets_when_db_insert_fails() {
        let mut store = FailingStore::fail_on_create(Store::open_in_memory().unwrap());
        let vault = MemoryCredentialStore::default();
        let err = create(&mut store, &vault, sample_form()).unwrap_err();
        assert_eq!(err.code, "database");
        assert_eq!(vault.secret_count(), 0);
        assert!(store.list_sessions().unwrap().is_empty());
    }

    #[test]
    fn create_rolls_back_an_already_written_password_when_proxy_password_fails() {
        let mut store = Store::open_in_memory().unwrap();
        let inner = Arc::new(MemoryCredentialStore::default());
        let vault = FailingVault {
            fail_set_account_suffix: Some(":proxy-password".into()),
            inner: Some(Arc::clone(&inner)),
            ..Default::default()
        };
        let mut form = sample_form();
        form.proxy_type = quickshell_store::ProxyType::Http;
        form.proxy_host = Some("proxy.local".into());
        form.proxy_port = Some(3128);
        form.proxy_username = Some("proxy-user".into());
        form.proxy_password = Some("proxy-secret".into());

        let error = create(&mut store, &vault, form).unwrap_err();
        assert_eq!(error.code, "credential");
        assert_eq!(inner.secret_count(), 0);
        assert!(store.list_sessions().unwrap().is_empty());
    }

    #[test]
    fn failed_cleanup_surfaces_an_internal_error() {
        let mut store = FailingStore::fail_on_create(Store::open_in_memory().unwrap());
        let inner = Arc::new(MemoryCredentialStore::default());
        // Writes succeed, so the secret is applied; deletes fail, so the
        // database-failure cleanup cannot complete.
        let vault = FailingVault::fail_delete_with(Arc::clone(&inner));
        let err = create(&mut store, &vault, sample_form()).unwrap_err();
        assert_eq!(err.code, "internal");
        assert!(err.message.contains("凭据可能未完全同步"));
        let details = err.details.expect("compensation errors carry details");
        assert_eq!(details["primaryCode"], "database");
    }

    #[test]
    fn non_secret_update_does_not_require_the_vault() {
        let mut store = Store::open_in_memory().unwrap();
        store.create_folder("f-prod", "生产", None).unwrap();
        let vault = MemoryCredentialStore::default();
        let created = create(&mut store, &vault, sample_form()).unwrap();

        // A folder/favorite/note-only edit plans no secret operations, so an
        // unavailable credential store must not fail it.
        let mut form = sample_form();
        form.password = None;
        form.folder_id = Some("f-prod".into());
        form.favorite = true;
        form.note = Some("只改备注".into());
        let failing = FailingVault::fail_on_get();
        let updated = update(&mut store, &failing, &created.id, form)
            .unwrap()
            .session;
        assert_eq!(updated.folder_id.as_deref(), Some("f-prod"));
        assert!(updated.favorite);
        assert_eq!(updated.note.as_deref(), Some("只改备注"));
        assert_eq!(updated.credential_state, CredentialState::Unavailable);
    }

    #[test]
    fn update_reports_only_connection_relevant_changes() {
        let mut store = Store::open_in_memory().unwrap();
        let vault = MemoryCredentialStore::default();
        let created = create(&mut store, &vault, sample_form()).unwrap();

        let mut form = sample_form();
        form.password = None;
        form.note = Some("只改备注".into());
        let outcome = update(&mut store, &vault, &created.id, form).unwrap();
        assert!(!outcome.network_changed);

        let mut form = sample_form();
        form.password = None;
        form.forwards = vec![crate::dto::ForwardFormDto {
            r#type: quickshell_store::ForwardType::Local,
            bind: "127.0.0.1".into(),
            local_port: 3306,
            remote_host: Some("db.internal".into()),
            remote_port: Some(3306),
            enabled: true,
        }];
        let outcome = update(&mut store, &vault, &created.id, form).unwrap();
        assert!(outcome.network_changed);

        let mut form = sample_form();
        form.proxy_type = quickshell_store::ProxyType::Http;
        form.proxy_host = Some("proxy.local".into());
        form.proxy_port = Some(3128);
        let outcome = update(&mut store, &vault, &created.id, form).unwrap();
        assert!(outcome.network_changed);
    }

    #[test]
    fn create_rolls_back_when_vault_write_fails() {
        let mut store = Store::open_in_memory().unwrap();
        let vault = FailingVault::fail_on_set();
        let err = create(&mut store, &vault, sample_form()).unwrap_err();
        assert_eq!(err.code, "credential");
        assert!(store.list_sessions().unwrap().is_empty());
    }

    #[test]
    fn update_blank_password_keeps_secret() {
        let mut store = Store::open_in_memory().unwrap();
        let vault = MemoryCredentialStore::default();
        let created = create(&mut store, &vault, sample_form()).unwrap();
        let mut form = sample_form();
        form.password = None;
        let updated = update(&mut store, &vault, &created.id, form)
            .unwrap()
            .session;
        assert_eq!(updated.credential_state, CredentialState::Present);
        assert_eq!(
            vault
                .get(&password_account(&created.id))
                .unwrap()
                .unwrap()
                .expose_secret(),
            "qs-test-password"
        );
    }

    #[test]
    fn switching_to_key_deletes_password() {
        let mut store = Store::open_in_memory().unwrap();
        let vault = MemoryCredentialStore::default();
        let created = create(&mut store, &vault, sample_form()).unwrap();
        let mut form = sample_form();
        form.auth_type = AuthType::Key;
        form.key_path = Some("C:/keys/id_ed25519".into());
        form.password = None;
        update(&mut store, &vault, &created.id, form).unwrap();
        assert!(vault.get(&password_account(&created.id)).unwrap().is_none());
    }

    #[test]
    fn update_restores_old_secret_when_db_fails() {
        let mut real = Store::open_in_memory().unwrap();
        let vault = MemoryCredentialStore::default();
        let created = create(&mut real, &vault, sample_form()).unwrap();
        let mut store = FailingStore::fail_on_update(real);
        let mut form = sample_form();
        form.password = Some("new-secret".into());
        let err = update(&mut store, &vault, &created.id, form).unwrap_err();
        assert_eq!(err.code, "database");
        assert_eq!(
            vault
                .get(&password_account(&created.id))
                .unwrap()
                .unwrap()
                .expose_secret(),
            "qs-test-password"
        );
    }

    #[test]
    fn update_restores_passphrase_when_apply_fails_partway() {
        let mut store = Store::open_in_memory().unwrap();
        let vault = Arc::new(MemoryCredentialStore::default());

        // Create a key-auth session with a saved passphrase.
        let mut form = sample_form();
        form.auth_type = AuthType::Key;
        form.key_path = Some("C:/keys/id_ed25519".into());
        form.password = None;
        form.passphrase = Some("qs-test-passphrase".into());
        let created = create(&mut store, vault.as_ref(), form).unwrap();
        assert_eq!(
            vault
                .get(&passphrase_account(&created.id))
                .unwrap()
                .unwrap()
                .expose_secret(),
            "qs-test-passphrase"
        );

        // A key→password switch deletes the passphrase first, then sets the
        // password. Fail only the password write to exercise the partial-apply
        // rollback path.
        let failing = FailingVault::fail_set_for(password_account(&created.id), Arc::clone(&vault));

        let mut form = sample_form();
        form.auth_type = AuthType::Password;
        form.password = Some("new-password".into());
        form.passphrase = None;
        let err = update(&mut store, &failing, &created.id, form).unwrap_err();
        assert_eq!(err.code, "credential");

        // The database row still has the old auth type.
        assert_eq!(
            store.get_session(&created.id).unwrap().auth_type,
            AuthType::Key
        );

        // The old passphrase was restored.
        assert_eq!(
            vault
                .get(&passphrase_account(&created.id))
                .unwrap()
                .unwrap()
                .expose_secret(),
            "qs-test-passphrase"
        );
    }

    #[test]
    fn delete_aborts_when_vault_delete_fails() {
        let mut store = Store::open_in_memory().unwrap();
        let inner = Arc::new(MemoryCredentialStore::default());
        let created = create(&mut store, inner.as_ref(), sample_form()).unwrap();

        // The password delete fails once; restoring the snapshot then succeeds.
        let failing =
            FailingVault::fail_delete_once_for(password_account(&created.id), Arc::clone(&inner));
        let err = delete(&mut store, &failing, &created.id).unwrap_err();
        assert_eq!(err.code, "credential");
        assert!(store.get_session(&created.id).is_ok());
        assert_eq!(
            inner
                .get(&password_account(&created.id))
                .unwrap()
                .unwrap()
                .expose_secret(),
            "qs-test-password"
        );
    }

    #[test]
    fn delete_restores_password_when_the_second_secret_delete_fails() {
        let mut store = Store::open_in_memory().unwrap();
        let inner = Arc::new(MemoryCredentialStore::default());
        let created = create(&mut store, inner.as_ref(), sample_form()).unwrap();

        // A password-only session still attempts to delete its (empty)
        // passphrase account. Fail that second delete once so the already
        // deleted password must be restored.
        let failing =
            FailingVault::fail_delete_once_for(passphrase_account(&created.id), Arc::clone(&inner));
        let err = delete(&mut store, &failing, &created.id).unwrap_err();
        assert_eq!(err.code, "credential");
        assert!(store.get_session(&created.id).is_ok());
        assert_eq!(
            inner
                .get(&password_account(&created.id))
                .unwrap()
                .unwrap()
                .expose_secret(),
            "qs-test-password"
        );
    }

    #[test]
    fn delete_restores_secrets_when_db_delete_fails() {
        let mut real = Store::open_in_memory().unwrap();
        let vault = MemoryCredentialStore::default();
        let created = create(&mut real, &vault, sample_form()).unwrap();
        let mut store = FailingStore::fail_on_delete(real);

        let err = delete(&mut store, &vault, &created.id).unwrap_err();
        assert_eq!(err.code, "database");
        assert!(store.get_session(&created.id).is_ok());
        assert_eq!(
            vault
                .get(&password_account(&created.id))
                .unwrap()
                .unwrap()
                .expose_secret(),
            "qs-test-password"
        );
    }

    #[test]
    fn delete_reports_compensation_failure_when_db_and_restore_fail() {
        let mut real = Store::open_in_memory().unwrap();
        let inner = Arc::new(MemoryCredentialStore::default());
        let created = create(&mut real, inner.as_ref(), sample_form()).unwrap();
        let mut store = FailingStore::fail_on_delete(real);
        // Reads succeed (so the snapshot is taken and deletes succeed), but a
        // later restore write fails.
        let vault = FailingVault {
            fail_set: true,
            inner: Some(Arc::clone(&inner)),
            ..Default::default()
        };

        let err = delete(&mut store, &vault, &created.id).unwrap_err();
        assert_eq!(err.code, "internal");
        assert!(err.message.contains("凭据可能未完全同步"));
    }

    #[test]
    fn duplicate_copies_config_and_secret_with_new_name() {
        let mut store = Store::open_in_memory().unwrap();
        let vault = MemoryCredentialStore::default();
        let created = create(&mut store, &vault, sample_form()).unwrap();
        let copy = duplicate(&mut store, &vault, &created.id).unwrap();
        assert_eq!(copy.name, "prod-web-01 副本");
        assert_eq!(copy.last_connected_at, None);
        assert_eq!(
            vault
                .get(&password_account(&copy.id))
                .unwrap()
                .unwrap()
                .expose_secret(),
            "qs-test-password"
        );
    }

    #[test]
    fn duplicate_copies_proxy_password_and_delete_removes_it() {
        let mut store = Store::open_in_memory().unwrap();
        let vault = MemoryCredentialStore::default();
        let mut form = sample_form();
        form.proxy_type = quickshell_store::ProxyType::Http;
        form.proxy_host = Some("proxy.local".into());
        form.proxy_port = Some(3128);
        form.proxy_username = Some("proxy-user".into());
        form.proxy_password = Some("proxy-secret".into());
        let created = create(&mut store, &vault, form).unwrap();
        let copy = duplicate(&mut store, &vault, &created.id).unwrap();
        assert_eq!(
            vault
                .get(&proxy_password_account(&copy.id))
                .unwrap()
                .unwrap()
                .expose_secret(),
            "proxy-secret"
        );
        delete(&mut store, &vault, &created.id).unwrap();
        assert!(
            vault
                .get(&proxy_password_account(&created.id))
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn update_blank_proxy_password_keeps_it_and_clearing_removes_it() {
        let mut store = Store::open_in_memory().unwrap();
        let vault = MemoryCredentialStore::default();
        let mut form = sample_form();
        form.proxy_type = quickshell_store::ProxyType::Http;
        form.proxy_host = Some("proxy.local".into());
        form.proxy_port = Some(3128);
        form.proxy_username = Some("proxy-user".into());
        form.proxy_password = Some("proxy-secret".into());
        let created = create(&mut store, &vault, form).unwrap();

        let mut form = sample_form();
        form.proxy_type = quickshell_store::ProxyType::Http;
        form.proxy_host = Some("proxy.local".into());
        form.proxy_port = Some(3128);
        form.proxy_username = Some("proxy-user".into());
        form.password = None;
        update(&mut store, &vault, &created.id, form).unwrap();
        assert_eq!(
            vault
                .get(&proxy_password_account(&created.id))
                .unwrap()
                .unwrap()
                .expose_secret(),
            "proxy-secret"
        );

        let mut form = sample_form();
        form.proxy_type = quickshell_store::ProxyType::Http;
        form.proxy_host = Some("proxy.local".into());
        form.proxy_port = Some(3128);
        form.proxy_username = Some("proxy-user".into());
        form.password = None;
        form.clear_proxy_password = true;
        update(&mut store, &vault, &created.id, form).unwrap();
        assert!(
            vault
                .get(&proxy_password_account(&created.id))
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn duplicate_uses_an_incrementing_suffix_on_name_collision() {
        let mut store = Store::open_in_memory().unwrap();
        let vault = MemoryCredentialStore::default();
        let created = create(&mut store, &vault, sample_form()).unwrap();
        let first = duplicate(&mut store, &vault, &created.id).unwrap();
        let second = duplicate(&mut store, &vault, &created.id).unwrap();
        assert_eq!(first.name, "prod-web-01 副本");
        assert_eq!(second.name, "prod-web-01 副本 2");
    }

    #[test]
    fn duplicate_cleans_up_copied_secrets_when_db_insert_fails() {
        let mut real = Store::open_in_memory().unwrap();
        let vault = MemoryCredentialStore::default();
        let created = create(&mut real, &vault, sample_form()).unwrap();
        let mut store = FailingStore::fail_on_create(real);

        let err = duplicate(&mut store, &vault, &created.id).unwrap_err();
        assert_eq!(err.code, "database");
        // Only the source's secret remains; the copy's account was removed.
        assert_eq!(vault.secret_count(), 1);
        assert_eq!(
            vault
                .get(&password_account(&created.id))
                .unwrap()
                .unwrap()
                .expose_secret(),
            "qs-test-password"
        );
    }

    #[test]
    fn credential_state_maps_missing_and_not_required() {
        let mut store = Store::open_in_memory().unwrap();
        let vault = MemoryCredentialStore::default();
        let password_session = create(&mut store, &vault, sample_form()).unwrap();
        vault
            .delete(&password_account(&password_session.id))
            .unwrap();
        assert_eq!(
            credential_state(&vault, &store.get_session(&password_session.id).unwrap()),
            CredentialState::Missing
        );

        let mut key_form = sample_form();
        key_form.auth_type = AuthType::Key;
        key_form.key_path = Some("C:/keys/id_ed25519".into());
        key_form.password = None;
        key_form.passphrase = None;
        let key_session = create(&mut store, &vault, key_form).unwrap();
        assert_eq!(
            credential_state(&vault, &store.get_session(&key_session.id).unwrap()),
            CredentialState::NotRequired
        );
    }

    #[test]
    fn proxy_credential_state_maps_not_required_missing_and_present() {
        let mut store = Store::open_in_memory().unwrap();
        let vault = MemoryCredentialStore::default();
        let created = create(&mut store, &vault, sample_form()).unwrap();
        let session = store.get_session(&created.id).unwrap();
        assert_eq!(
            proxy_credential_state(&vault, &session),
            CredentialState::NotRequired
        );

        let mut form = sample_form();
        form.proxy_type = quickshell_store::ProxyType::Http;
        form.proxy_host = Some("proxy.local".into());
        form.proxy_port = Some(3128);
        form.proxy_username = Some("proxy-user".into());
        let created = create(&mut store, &vault, form.clone()).unwrap();
        let session = store.get_session(&created.id).unwrap();
        assert_eq!(
            proxy_credential_state(&vault, &session),
            CredentialState::Missing
        );

        form.proxy_password = Some("proxy-secret".into());
        let created = create(&mut store, &vault, form).unwrap();
        let session = store.get_session(&created.id).unwrap();
        assert_eq!(
            proxy_credential_state(&vault, &session),
            CredentialState::Present
        );
        assert_eq!(
            proxy_credential_state(&FailingVault::fail_on_get(), &session),
            CredentialState::Unavailable
        );
    }

    #[test]
    fn list_marks_unavailable_vault_without_failing() {
        let mut store = Store::open_in_memory().unwrap();
        let vault = MemoryCredentialStore::default();
        create(&mut store, &vault, sample_form()).unwrap();
        let failing = FailingVault::fail_on_get();
        let list = list(&store, &failing).unwrap();
        assert_eq!(list[0].credential_state, CredentialState::Unavailable);
    }
}
