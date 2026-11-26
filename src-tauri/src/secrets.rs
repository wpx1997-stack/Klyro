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

use crate::vault::{
    CredentialStore, VaultError, passphrase_account, password_account, proxy_password_account,
};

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
    proxy_password: Option<SecretString>,
}

impl std::fmt::Debug for SecretSnapshot {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SecretSnapshot")
            .field("password", &self.password.as_ref().map(|_| "<redacted>"))
            .field(
                "passphrase",
                &self.passphrase.as_ref().map(|_| "<redacted>"),
            )
            .field(
                "proxy_password",
                &self.proxy_password.as_ref().map(|_| "<redacted>"),
            )
            .finish()
    }
}

impl SecretSnapshot {
    /// The non-empty secrets in this snapshot keyed by their account name for
    /// `id`, in password / passphrase / proxy-password order.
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
        if let Some(proxy_password) = &self.proxy_password {
            entries.push((proxy_password_account(id), proxy_password.clone()));
        }
        entries
    }
}

/// The secret inputs of one session save. Never rendered or logged.
#[derive(Default)]
pub struct SecretInputs {
    pub password: Option<SecretString>,
    pub passphrase: Option<SecretString>,
    pub proxy_password: Option<SecretString>,
    /// Whether the saved/new session has an active proxy username. A disabled
    /// proxy must not leave its old password behind.
    pub proxy_auth_enabled: bool,
    /// Whether the stored session previously had an active proxy username.
    /// Used to skip an unnecessary vault delete (and snapshot) for sessions
    /// that never had proxy credentials.
    pub proxy_auth_previously_enabled: bool,
    pub clear_password: bool,
    pub clear_passphrase: bool,
    pub clear_proxy_password: bool,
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
pub fn plan_secret_changes(
    mode: SecretMode,
    session_id: &str,
    old_auth: Option<AuthType>,
    new_auth: AuthType,
    inputs: SecretInputs,
) -> Result<SecretChanges, SecretError> {
    let SecretInputs {
        password,
        passphrase,
        proxy_password,
        proxy_auth_enabled,
        proxy_auth_previously_enabled,
        clear_password,
        clear_passphrase,
        clear_proxy_password,
    } = inputs;
    let password = non_empty(password);
    let passphrase = non_empty(passphrase);
    let proxy_password = non_empty(proxy_password);

    let pw_account = password_account(session_id);
    let pp_account = passphrase_account(session_id);
    let proxy_account = proxy_password_account(session_id);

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

    if !proxy_auth_enabled {
        // Only remove a credential that could exist. This keeps note/color
        // edits from touching the vault at all.
        if mode == SecretMode::Update && proxy_auth_previously_enabled {
            changes.delete.push(proxy_account);
        }
    } else if let Some(proxy_password) = proxy_password {
        changes.set.push((proxy_account, proxy_password));
    } else if clear_proxy_password {
        changes.delete.push(proxy_account);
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
    let proxy_password = vault.get(&proxy_password_account(id))?;
    Ok(SecretSnapshot {
        password,
        passphrase,
        proxy_password,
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
    restore_one(vault, &proxy_password_account(id), &snapshot.proxy_password)?;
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
        SecretChanges, SecretError, SecretInputs, SecretMode, apply_secret_changes,
        plan_secret_changes, restore_secrets, snapshot_secrets,
    };
    use crate::vault::{
        CredentialStore, MemoryCredentialStore, passphrase_account, password_account,
        proxy_password_account,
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
            SecretInputs::default(),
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
            SecretInputs {
                proxy_auth_enabled: true,
                ..Default::default()
            },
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
            SecretInputs {
                password: Some(SecretString::from("new".to_owned())),
                ..Default::default()
            },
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
            SecretInputs {
                proxy_auth_enabled: true,
                ..Default::default()
            },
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
            SecretInputs::default(),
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
            SecretInputs {
                clear_password: true,
                ..Default::default()
            },
        )
        .unwrap_err();
        assert!(matches!(err, SecretError::PasswordRequired));
    }

    #[test]
    fn proxy_password_is_set_replaced_cleared_and_removed_with_proxy() {
        let create = plan_secret_changes(
            SecretMode::Create,
            "s-1",
            None,
            AuthType::Password,
            SecretInputs {
                password: Some(SecretString::from("pw")),
                proxy_password: Some(SecretString::from("proxy-pw")),
                proxy_auth_enabled: true,
                ..Default::default()
            },
        )
        .unwrap();
        assert!(
            create
                .set
                .iter()
                .any(|(a, s)| a == "session:s-1:proxy-password" && s.expose_secret() == "proxy-pw")
        );

        let clear = plan_secret_changes(
            SecretMode::Update,
            "s-1",
            Some(AuthType::Password),
            AuthType::Password,
            SecretInputs {
                clear_proxy_password: true,
                proxy_auth_enabled: true,
                ..Default::default()
            },
        )
        .unwrap();
        assert!(
            clear
                .delete
                .iter()
                .any(|a| a == "session:s-1:proxy-password")
        );

        let disabled = plan_secret_changes(
            SecretMode::Update,
            "s-1",
            Some(AuthType::Password),
            AuthType::Password,
            SecretInputs {
                proxy_auth_enabled: false,
                proxy_auth_previously_enabled: true,
                ..Default::default()
            },
        )
        .unwrap();
        assert!(
            disabled
                .delete
                .iter()
                .any(|a| a == "session:s-1:proxy-password")
        );
    }

    #[test]
    fn snapshot_restore_and_entries_include_proxy_password() {
        let vault = MemoryCredentialStore::default();
        vault
            .set(
                &proxy_password_account("s-1"),
                &SecretString::from("proxy-pw"),
            )
            .unwrap();
        let snapshot = snapshot_secrets(&vault, "s-1").unwrap();
        assert_eq!(snapshot.entries("s-2").len(), 1);
        vault.delete(&proxy_password_account("s-1")).unwrap();
        restore_secrets(&vault, "s-1", &snapshot).unwrap();
        assert_eq!(
            vault
                .get(&proxy_password_account("s-1"))
                .unwrap()
                .unwrap()
                .expose_secret(),
            "proxy-pw"
        );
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
