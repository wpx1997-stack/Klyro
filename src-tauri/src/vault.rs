//! OS credential storage for session secrets.
//!
//! Secrets — SSH passwords and private-key passphrases — live only in the OS
//! credential store (Windows Credential Manager, macOS Keychain, …), never in
//! SQLite, logs, or the frontend. This module defines a [`CredentialStore`]
//! abstraction so production code uses the platform keychain while tests use
//! an in-memory store.

use std::collections::HashMap;
use std::sync::Mutex;

use secrecy::{ExposeSecret, SecretString};

/// The fixed `keyring` service under which all Klyro credentials live.
const SERVICE: &str = "klyro";

/// Human-readable, non-secret message for credential-store failures.
const UNAVAILABLE: &str = "系统凭据库不可用";

/// Error returned when the OS credential store cannot be used.
///
/// The message is deliberately generic: it must never contain secret values or
/// otherwise leak which credential was being touched.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VaultError {
    /// The underlying store (e.g. Windows Credential Manager) is unavailable
    /// or the operation failed for a non-specific reason.
    Unavailable(String),
}

impl std::fmt::Display for VaultError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            VaultError::Unavailable(message) => write!(f, "{message}"),
        }
    }
}

impl std::error::Error for VaultError {}

/// A store for secret material (passwords / passphrases).
///
/// Implementations must never log or otherwise expose the secret values they
/// hold. Use [`KeyringStore`] in production and [`MemoryCredentialStore`] in
/// tests.
pub trait CredentialStore: Send + Sync {
    fn get(&self, account: &str) -> Result<Option<SecretString>, VaultError>;
    fn set(&self, account: &str, secret: &SecretString) -> Result<(), VaultError>;
    fn delete(&self, account: &str) -> Result<(), VaultError>;
}

/// The account name under which a session's password is stored.
pub fn password_account(id: &str) -> String {
    format!("session:{id}:password")
}

/// The account name under which a session's private-key passphrase is stored.
pub fn passphrase_account(id: &str) -> String {
    format!("session:{id}:passphrase")
}

/// The account name under which a session's proxy password is stored.
pub fn proxy_password_account(id: &str) -> String {
    format!("session:{id}:proxy-password")
}

/// The account name under which an Agent profile's API key is stored.
pub fn agent_api_key_account(profile_id: &str) -> String {
    format!("agent:{profile_id}:api-key")
}

/// Production [`CredentialStore`] backed by the OS credential manager via the
/// `keyring` crate.
#[derive(Debug, Default)]
pub struct KeyringStore;

impl KeyringStore {
    pub fn new() -> Self {
        KeyringStore
    }
}

impl CredentialStore for KeyringStore {
    fn get(&self, account: &str) -> Result<Option<SecretString>, VaultError> {
        let entry = keyring::Entry::new(SERVICE, account)
            .map_err(|_| VaultError::Unavailable(UNAVAILABLE.to_owned()))?;
        match entry.get_password() {
            Ok(password) => Ok(Some(SecretString::from(password))),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err(VaultError::Unavailable(UNAVAILABLE.to_owned())),
        }
    }

    fn set(&self, account: &str, secret: &SecretString) -> Result<(), VaultError> {
        let entry = keyring::Entry::new(SERVICE, account)
            .map_err(|_| VaultError::Unavailable(UNAVAILABLE.to_owned()))?;
        entry
            .set_password(secret.expose_secret())
            .map_err(|_| VaultError::Unavailable(UNAVAILABLE.to_owned()))
    }

    fn delete(&self, account: &str) -> Result<(), VaultError> {
        let entry = keyring::Entry::new(SERVICE, account)
            .map_err(|_| VaultError::Unavailable(UNAVAILABLE.to_owned()))?;
        match entry.delete_credential() {
            Ok(()) => Ok(()),
            Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err(VaultError::Unavailable(UNAVAILABLE.to_owned())),
        }
    }
}

/// In-memory [`CredentialStore`] for tests.
///
/// Never use this in production: secrets would live in plaintext process
/// memory with no OS-managed protection. It exists so planning and
/// compensation logic can be exercised without touching the real Credential
/// Manager.
#[derive(Default)]
pub struct MemoryCredentialStore {
    inner: Mutex<HashMap<String, String>>,
}

impl CredentialStore for MemoryCredentialStore {
    fn get(&self, account: &str) -> Result<Option<SecretString>, VaultError> {
        let guard = self.lock()?;
        Ok(guard.get(account).cloned().map(SecretString::from))
    }

    fn set(&self, account: &str, secret: &SecretString) -> Result<(), VaultError> {
        let mut guard = self.lock()?;
        guard.insert(account.to_owned(), secret.expose_secret().to_owned());
        Ok(())
    }

    fn delete(&self, account: &str) -> Result<(), VaultError> {
        let mut guard = self.lock()?;
        guard.remove(account);
        Ok(())
    }
}

impl MemoryCredentialStore {
    fn lock(&self) -> Result<std::sync::MutexGuard<'_, HashMap<String, String>>, VaultError> {
        self.inner
            .lock()
            .map_err(|_| VaultError::Unavailable(UNAVAILABLE.to_owned()))
    }

    /// Number of stored credentials. Test-only: lets compensation tests assert
    /// that no orphaned secret was left behind.
    #[cfg(test)]
    pub(crate) fn secret_count(&self) -> usize {
        self.inner.lock().map(|guard| guard.len()).unwrap_or(0)
    }
}
