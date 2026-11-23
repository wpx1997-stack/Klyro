//! Command-layer error type serialized to the frontend.

use quickshell_store::StoreError;
use serde::Serialize;

use crate::secrets::SecretError;
use crate::vault::VaultError;

/// An error returned by a Tauri command, serialized as
/// `{ "code", "message", "details" }`.
#[derive(Debug, Serialize)]
pub struct CommandError {
    pub code: String,
    pub message: String,
    pub details: Option<serde_json::Value>,
}

impl CommandError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        CommandError {
            code: code.into(),
            message: message.into(),
            details: None,
        }
    }

    pub fn internal(message: impl Into<String>) -> Self {
        CommandError::new("internal", message)
    }

    pub fn with_details(mut self, details: serde_json::Value) -> Self {
        self.details = Some(details);
        self
    }
}

impl From<StoreError> for CommandError {
    fn from(error: StoreError) -> Self {
        let code = match &error {
            StoreError::InvalidInput(_) => "invalid_input",
            StoreError::NotFound => "not_found",
            StoreError::Db(_) | StoreError::Migration(_) | StoreError::Serde(_) => "database",
        };
        CommandError::new(code, error.to_string())
    }
}

impl From<VaultError> for CommandError {
    fn from(error: VaultError) -> Self {
        CommandError::new("credential", error.to_string())
    }
}

impl From<SecretError> for CommandError {
    fn from(error: SecretError) -> Self {
        CommandError::new("invalid_input", error.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::CommandError;
    use quickshell_store::StoreError;

    #[test]
    fn store_error_maps_to_command_codes() {
        assert_eq!(CommandError::from(StoreError::NotFound).code, "not_found");
        assert_eq!(
            CommandError::from(StoreError::InvalidInput("x".into())).code,
            "invalid_input"
        );
        assert_eq!(
            CommandError::from(StoreError::Migration("x".into())).code,
            "database"
        );
    }
}
