//! Pure secret-change planning and compensation helpers.
//!
//! [`plan_secret_changes`] turns a session save into the set of credential
//! operations it requires, without touching any credential store. This keeps
//! the merge semantics (§7 of the design) testable in isolation. The
//! [`snapshot_secrets`] / [`apply_secret_changes`] / [`restore_secrets`]
//! helpers are the primitives the command layer (Task 5) uses to keep SQLite
//! and the credential store consistent (§7.1).

use quickshell_store::AuthType;
use secrecy::{ExposeSecret, SecretString};

use crate::vault::{CredentialStore, VaultError, passphrase_account, password_account};

/// Whether a session is being created or updated.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SecretMode {
    Create,
    Update,
}

/// The credential operations required for a session save.
///
/// `set` and `delete` are kept separate so a switch between auth types can
/// delete the old credential and write the new one under the command layer's
/// control. Neither field is ever logged.
#[derive(Debug, Clone)]
pub struct SecretChanges {
    pub set: Vec<(String, SecretString)>,
    pub delete: Vec<String>,
}

/// Validation error while planning secret changes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SecretError {
    /// A password-authenticated session was saved without a password.
    PasswordRequired,
}

impl std::fmt::Display for SecretError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SecretError::PasswordRequired => write!(f, "密码认证需要提供密码"),
        }
    }
}

impl std::error::Error for SecretError {}

/// A snapshot of a session's stored secrets, captured so it can be restored if
/// a later database operation fails.
///
/// `Debug` is implemented manually so the secret values are never printed.
pub struct SecretSnapshot {
    password: Option<SecretString>,
    passphrase: Option<SecretString>,
}

impl std::fmt::Debug for SecretSnapshot {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SecretSnapshot")
            .field("password", &self.password.as_ref().map(|_| "<redacted>"))
            .field(
                "passphrase",
                &self.passphrase.as_ref().map(|_| "<redacted>"),
            )
            .finish()
    }
}

impl SecretSnapshot {
    /// The non-empty secrets in this snapshot keyed by their account name for
    /// `id`, in password-then-passphrase order.
    ///
    /// Used to copy a session's credentials to a new id while tracking exactly
    /// which accounts were written, so a partial copy can be rolled back.
    pub fn entries(&self, id: &str) -> Vec<(String, SecretString)> {
        let mut entries = Vec::new();
        if let Some(password) = &self.password {
            entries.push((password_account(id), password.clone()));
        }
        if let Some(passphrase) = &self.passphrase {
            entries.push((passphrase_account(id), passphrase.clone()));
        }
        entries
    }
}

/// Treat an empty string as "no secret", per the "empty = None" convention.
fn non_empty(secret: Option<SecretString>) -> Option<SecretString> {
    secret.filter(|s| !s.expose_secret().is_empty())
}

/// Plan the credential operations for saving a session.
///
/// This is pure: it never touches a [`CredentialStore`]. The caller applies
/// the returned operations (deletes first, then sets) via
/// [`apply_secret_changes`].
#[allow(clippy::too_many_arguments)]
pub fn plan_secret_changes(
    mode: SecretMode,
    session_id: &str,
    old_auth: Option<AuthType>,
    new_auth: AuthType,
    password: Option<SecretString>,
    passphrase: Option<SecretString>,
    clear_password: bool,
    clear_passphrase: bool,
) -> Result<SecretChanges, SecretError> {
    let password = non_empty(password);
    let passphrase = non_empty(passphrase);

    let pw_account = password_account(session_id);
    let pp_account = passphrase_account(session_id);

    let mut changes = SecretChanges {
        set: Vec::new(),
        delete: Vec::new(),
    };

    match mode {
        SecretMode::Create => match new_auth {
            AuthType::Password => {
                let password = password.ok_or(SecretError::PasswordRequired)?;
                changes.set.push((pw_account, password));
            }
            AuthType::Key => {
                if let Some(passphrase) = passphrase {
                    changes.set.push((pp_account, passphrase));
                }
            }
        },
        SecretMode::Update => match (old_auth, new_auth) {
            (Some(AuthType::Password), AuthType::Password) => {
                if let Some(password) = password {
                    changes.set.push((pw_account, password));
                } else if clear_password {
                    return Err(SecretError::PasswordRequired);
                }
            }
            (Some(AuthType::Key), AuthType::Key) => {
                if let Some(passphrase) = passphrase {
                    changes.set.push((pp_account, passphrase));
                } else if clear_passphrase {
                    changes.delete.push(pp_account);
                }
            }
            (Some(AuthType::Password), AuthType::Key) => {
                // Switching away from password auth deletes the password
                // regardless of `clear_password`; the passphrase is optional.
                changes.delete.push(pw_account);
                if let Some(passphrase) = passphrase {
                    changes.set.push((pp_account, passphrase));
                }
            }
            (Some(AuthType::Key), AuthType::Password) => {
                let password = password.ok_or(SecretError::PasswordRequired)?;
                changes.set.push((pw_account, password));
                changes.delete.push(pp_account);
            }
            // Unknown previous auth: treat conservatively like create.
            (None, AuthType::Password) => {
                let password = password.ok_or(SecretError::PasswordRequired)?;
                changes.set.push((pw_account, password));
            }
            (None, AuthType::Key) => {
                if let Some(passphrase) = passphrase {
                    changes.set.push((pp_account, passphrase));
                }
            }
        },
    }

    Ok(changes)
}

/// Capture the current secrets for a session so they can be restored later.
pub fn snapshot_secrets(
    vault: &dyn CredentialStore,
    id: &str,
) -> Result<SecretSnapshot, VaultError> {
    let password = vault.get(&password_account(id))?;
    let passphrase = vault.get(&passphrase_account(id))?;
    Ok(SecretSnapshot {
        password,
        passphrase,
    })
}

/// Apply a set of planned credential operations to the vault.
///
/// Deletes run before sets so a switch between auth types never leaves a stale
/// credential behind.
pub fn apply_secret_changes(
    vault: &dyn CredentialStore,
    changes: &SecretChanges,
) -> Result<(), VaultError> {
    for account in &changes.delete {
        vault.delete(account)?;
    }
    for (account, secret) in &changes.set {
        vault.set(account, secret)?;
    }
    Ok(())
}

/// Restore a session's secrets to a previously captured snapshot.
pub fn restore_secrets(
    vault: &dyn CredentialStore,
    id: &str,
    snapshot: &SecretSnapshot,
) -> Result<(), VaultError> {
    restore_one(vault, &password_account(id), &snapshot.password)?;
    restore_one(vault, &passphrase_account(id), &snapshot.passphrase)?;
    Ok(())
}

fn restore_one(
    vault: &dyn CredentialStore,
    account: &str,
    secret: &Option<SecretString>,
) -> Result<(), VaultError> {
    match secret {
        Some(secret) => vault.set(account, secret),
        None => vault.delete(account),
    }
}

#[cfg(test)]
mod tests {
    use super::{
        SecretChanges, SecretError, SecretMode, apply_secret_changes, plan_secret_changes,
        restore_secrets, snapshot_secrets,
    };
    use crate::vault::{
        CredentialStore, MemoryCredentialStore, passphrase_account, password_account,
    };
    use quickshell_store::AuthType;
    use secrecy::{ExposeSecret, SecretString};

    #[test]
    fn create_password_requires_password() {
        let err = plan_secret_changes(
            SecretMode::Create,
            "s-1",
            None,
            AuthType::Password,
            None,
            None,
            false,
            false,
        )
        .unwrap_err();
        assert!(matches!(err, SecretError::PasswordRequired));
    }

    #[test]
    fn update_blank_password_keeps_existing() {
        let changes = plan_secret_changes(
            SecretMode::Update,
            "s-1",
            Some(AuthType::Password),
            AuthType::Password,
            None,
            None,
            false,
            false,
        )
        .unwrap();
        assert!(changes.set.is_empty());
        assert!(changes.delete.is_empty());
    }

    #[test]
    fn update_new_password_sets_it() {
        let changes = plan_secret_changes(
            SecretMode::Update,
            "s-1",
            Some(AuthType::Password),
            AuthType::Password,
            Some(SecretString::from("new".to_owned())),
            None,
            false,
            false,
        )
        .unwrap();
        assert_eq!(changes.set.len(), 1);
        assert_eq!(changes.set[0].0, "session:s-1:password");
    }

    #[test]
    fn switching_password_to_key_deletes_password() {
        let changes = plan_secret_changes(
            SecretMode::Update,
            "s-1",
            Some(AuthType::Password),
            AuthType::Key,
            None,
            None,
            false,
            false,
        )
        .unwrap();
        assert_eq!(changes.delete, vec!["session:s-1:password".to_owned()]);
    }

    #[test]
    fn switching_key_to_password_requires_password() {
        let err = plan_secret_changes(
            SecretMode::Update,
            "s-1",
            Some(AuthType::Key),
            AuthType::Password,
            None,
            None,
            false,
            false,
        )
        .unwrap_err();
        assert!(matches!(err, SecretError::PasswordRequired));
    }

    #[test]
    fn clearing_password_while_staying_password_is_rejected() {
        let err = plan_secret_changes(
            SecretMode::Update,
            "s-1",
            Some(AuthType::Password),
            AuthType::Password,
            None,
            None,
            true,
            false,
        )
        .unwrap_err();
        assert!(matches!(err, SecretError::PasswordRequired));
    }

    #[test]
    fn memory_vault_crud() {
        let vault = MemoryCredentialStore::default();
        let account = password_account("s-1");
        assert!(vault.get(&account).unwrap().is_none());
        vault
            .set(&account, &SecretString::from("pw".to_owned()))
            .unwrap();
        assert_eq!(vault.get(&account).unwrap().unwrap().expose_secret(), "pw");
        vault.delete(&account).unwrap();
        assert!(vault.get(&account).unwrap().is_none());
    }

    #[test]
    fn snapshot_apply_and_restore_roundtrip() {
        let vault = MemoryCredentialStore::default();

        let before = snapshot_secrets(&vault, "s-1").unwrap();
        assert!(before.password.is_none());
        assert!(before.passphrase.is_none());

        let changes = SecretChanges {
            set: vec![(password_account("s-1"), SecretString::from("pw".to_owned()))],
            delete: vec![passphrase_account("s-1")],
        };
        apply_secret_changes(&vault, &changes).unwrap();
        assert_eq!(
            vault
                .get(&password_account("s-1"))
                .unwrap()
                .unwrap()
                .expose_secret(),
            "pw"
        );

        let after = snapshot_secrets(&vault, "s-1").unwrap();
        assert_eq!(after.password.as_ref().unwrap().expose_secret(), "pw");
        assert!(after.passphrase.is_none());

        restore_secrets(&vault, "s-1", &before).unwrap();
        assert!(vault.get(&password_account("s-1")).unwrap().is_none());
        assert!(vault.get(&passphrase_account("s-1")).unwrap().is_none());
    }
}
