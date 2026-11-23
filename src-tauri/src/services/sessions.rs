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
    SecretMode, apply_secret_changes, plan_secret_changes, restore_secrets, snapshot_secrets,
};
use crate::vault::{CredentialStore, VaultError, passphrase_account, password_account};

/// The subset of `Store` the session services need.
///
/// Implemented by [`Store`] in production and by test doubles that can inject
/// database failures to verify compensation behaviour.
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
            to_session_dto(session, state)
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
    let clear_password = form.clear_password;
    let clear_passphrase = form.clear_passphrase;
    let input = form.into_input()?;

    let changes = plan_secret_changes(
        SecretMode::Create,
        &id,
        None,
        input.auth_type,
        password,
        passphrase,
        clear_password,
        clear_passphrase,
    )?;
    apply_secret_changes(vault, &changes)?;

    match store.create_session(&id, &input) {
        Ok(created) => {
            let state = credential_state(vault, &created);
            Ok(to_session_dto(created, state))
        }
        Err(error) => {
            // Roll back the secrets we just wrote.
            let _ = delete_secrets(vault, &id);
            Err(error.into())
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
) -> Result<SessionDto, CommandError> {
    let existing = store.get_session(id)?;
    let snapshot = snapshot_secrets(vault, id)?;

    let mut form = form;
    let password = form.password.take().map(SecretString::from);
    let passphrase = form.passphrase.take().map(SecretString::from);
    let clear_password = form.clear_password;
    let clear_passphrase = form.clear_passphrase;
    let input = form.into_input()?;

    let changes = plan_secret_changes(
        SecretMode::Update,
        id,
        Some(existing.auth_type),
        input.auth_type,
        password,
        passphrase,
        clear_password,
        clear_passphrase,
    )?;
    if let Err(error) = apply_secret_changes(vault, &changes) {
        // `apply_secret_changes` deletes-then-sets, so it may have removed an
        // old credential before failing on the new one. Roll the snapshot back
        // before reporting the failure; if the rollback itself fails, report
        // `internal` (without any secret value).
        return match restore_secrets(vault, id, &snapshot) {
            Ok(()) => Err(error.into()),
            Err(_) => Err(CommandError::internal(
                "凭据更新失败且回滚失败，凭据可能未完全同步",
            )),
        };
    }

    match store.update_session(id, &input) {
        Ok(updated) => {
            let state = credential_state(vault, &updated);
            Ok(to_session_dto(updated, state))
        }
        Err(error) => {
            // Restore the pre-update credential snapshot.
            let _ = restore_secrets(vault, id, &snapshot);
            Err(error.into())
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
    let _ = store.get_session(id)?;
    let snapshot = snapshot_secrets(vault, id)?;
    delete_secrets(vault, id)?;

    match store.delete_session(id) {
        Ok(()) => Ok(()),
        Err(error) => {
            // Restore the credentials we just deleted.
            let _ = restore_secrets(vault, id, &snapshot);
            Err(error.into())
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
    // Copy the source's secrets (if any) to the new id.
    restore_secrets(vault, &new_id, &snapshot)?;

    let name = unique_duplicate_name(store, &source.name);
    let input = duplicate_input(&source, name);

    match store.create_session(&new_id, &input) {
        Ok(created) => {
            let state = credential_state(vault, &created);
            Ok(to_session_dto(created, state))
        }
        Err(error) => {
            // Roll back the copied secrets.
            let _ = delete_secrets(vault, &new_id);
            Err(error.into())
        }
    }
}

/// Deletes both credential accounts for a session. Fails on the first error.
fn delete_secrets(vault: &dyn CredentialStore, id: &str) -> Result<(), VaultError> {
    vault.delete(&password_account(id))?;
    vault.delete(&passphrase_account(id))?;
    Ok(())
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
        jump_host: source.jump_host.clone(),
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
    use crate::vault::{MemoryCredentialStore, passphrase_account, password_account};
    use secrecy::ExposeSecret;
    use std::sync::Arc;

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
            jump_host: None,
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
            clear_password: false,
            clear_passphrase: false,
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

        fn fail_on_delete() -> Self {
            FailingVault {
                fail_delete: true,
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
            if self.fail_set || self.fail_set_account.as_deref() == Some(account) {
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
            if let Some(inner) = &self.inner {
                return inner.delete(account);
            }
            Ok(())
        }
    }

    /// A [`SessionRepository`] wrapping a real [`Store`] whose update/delete
    /// operations can be forced to fail (as a `database`-code error).
    struct FailingStore {
        inner: Store,
        fail_update: bool,
        fail_delete: bool,
    }

    impl FailingStore {
        fn fail_on_update(inner: Store) -> Self {
            FailingStore {
                inner,
                fail_update: true,
                fail_delete: false,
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
        let bytes = std::fs::read(dir.path().join("qs.db")).unwrap();
        assert!(!String::from_utf8_lossy(&bytes).contains("qs-test-password"));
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
        let updated = update(&mut store, &vault, &created.id, form).unwrap();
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
        let vault = FailingVault::fail_on_delete();
        let created = create(&mut store, &vault, sample_form()).unwrap();
        let err = delete(&mut store, &vault, &created.id).unwrap_err();
        assert_eq!(err.code, "credential");
        assert!(store.get_session(&created.id).is_ok());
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
    fn list_marks_unavailable_vault_without_failing() {
        let mut store = Store::open_in_memory().unwrap();
        let vault = MemoryCredentialStore::default();
        create(&mut store, &vault, sample_form()).unwrap();
        let failing = FailingVault::fail_on_get();
        let list = list(&store, &failing).unwrap();
        assert_eq!(list[0].credential_state, CredentialState::Unavailable);
    }
}
