//! Command-layer error type serialized to the frontend.

use quickshell_core::CoreError;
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

    /// Maps a `quickshell-core` error to a frontend error code + details.
    ///
    /// Authentication errors are deliberately generic so they never reveal
    /// whether a user does not exist or a password was wrong.
    pub fn from_core(error: CoreError) -> Self {
        if error.is_permission_denied() {
            return CommandError::new("sftp_permission", "远端权限不足");
        }

        match error {
            CoreError::UnknownHostKey {
                host,
                port,
                fingerprint,
            } => CommandError::new("unknown_host_key", "未知主机密钥").with_details(
                serde_json::json!({
                    "host": host,
                    "port": port,
                    "fingerprint": fingerprint,
                }),
            ),
            CoreError::HostKeyMismatch { .. } => {
                CommandError::new("host_key_mismatch", "主机密钥不匹配")
            }
            CoreError::Auth(_) => CommandError::new("auth", "认证失败"),
            CoreError::Key(_) => CommandError::new("key", "私钥错误"),
            CoreError::Proxy(message) => {
                CommandError::new("proxy", format!("代理连接失败：{message}"))
            }
            CoreError::Jump {
                index,
                host,
                source,
            } => {
                let mut mapped = CommandError::from_core(*source);
                mapped.message = format!("跳板机 {index}（{host}）连接失败：{}", mapped.message);
                mapped
            }
            CoreError::Ssh(_) => CommandError::new("ssh", "SSH 连接错误"),
            CoreError::Sftp(_) => CommandError::new("sftp", "SFTP 操作失败"),
            CoreError::SftpPath(_) => CommandError::new("sftp_path", "路径无效"),
            CoreError::SftpCancelled => CommandError::new("sftp_cancelled", "传输已取消"),
            CoreError::SftpBinary => CommandError::new("sftp_binary", "文件不是可编辑的文本"),
            CoreError::SftpTooLarge => {
                CommandError::new("sftp_too_large", "文件超过可编辑大小上限")
            }
            CoreError::SftpEncoding(_) => CommandError::new("sftp_encoding", "文本编码无法转换"),
            CoreError::SftpConflict => CommandError::new("sftp_conflict", "远端文件已被修改"),
            CoreError::SftpLocalExists(path) => CommandError::new(
                "sftp_local_exists",
                format!("本地文件已存在：{}", path.display()),
            ),
            CoreError::SftpRestoreFailed { backup } => CommandError::new(
                "sftp_restore_failed",
                format!("保存失败，原文件未恢复，内容保存在 {backup}"),
            )
            .with_details(serde_json::json!({ "backup": backup })),
            CoreError::Terminal(_) => CommandError::new("ssh", "终端错误"),
            CoreError::Io(_) => CommandError::new("io", "网络错误"),
            CoreError::InvalidConfig(_) => CommandError::new("invalid_input", "输入无效"),
        }
    }
}

impl From<CoreError> for CommandError {
    fn from(error: CoreError) -> Self {
        CommandError::from_core(error)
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
    use quickshell_core::CoreError;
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

    #[test]
    fn jump_errors_keep_structured_host_key_details() {
        let error = CommandError::from(CoreError::Jump {
            index: 2,
            host: "jump-b".into(),
            source: Box::new(CoreError::UnknownHostKey {
                host: "jump-b".into(),
                port: 2222,
                fingerprint: "SHA256:abc".into(),
            }),
        });
        assert_eq!(error.code, "unknown_host_key");
        assert!(error.message.contains("跳板机 2"));
        assert_eq!(error.details.unwrap()["fingerprint"], "SHA256:abc");
    }

    #[test]
    fn core_sftp_permission_is_mapped_separately() {
        use russh_sftp::client::error::Error as SftpError;
        use russh_sftp::protocol::{Status, StatusCode};

        fn status_error(code: StatusCode) -> CoreError {
            CoreError::Sftp(SftpError::Status(Status {
                id: 1,
                status_code: code,
                error_message: String::new(),
                language_tag: String::new(),
            }))
        }

        assert_eq!(
            CommandError::from(status_error(StatusCode::PermissionDenied)).code,
            "sftp_permission"
        );
        assert_eq!(
            CommandError::from(status_error(StatusCode::NoSuchFile)).code,
            "sftp"
        );
    }

    #[test]
    fn core_text_errors_map_to_sftp_codes() {
        assert_eq!(
            CommandError::from(CoreError::SftpBinary).code,
            "sftp_binary"
        );
        assert_eq!(
            CommandError::from(CoreError::SftpTooLarge).code,
            "sftp_too_large"
        );
        assert_eq!(
            CommandError::from(CoreError::SftpEncoding("gbk".into())).code,
            "sftp_encoding"
        );
        assert_eq!(
            CommandError::from(CoreError::SftpConflict).code,
            "sftp_conflict"
        );

        let restore = CommandError::from(CoreError::SftpRestoreFailed {
            backup: "/home/qs/.quickShell-part-abc".into(),
        });
        assert_eq!(restore.code, "sftp_restore_failed");
        assert!(
            restore.message.contains("/home/qs/.quickShell-part-abc"),
            "the message must tell the user where the bytes went: {}",
            restore.message
        );
        assert_eq!(
            restore
                .details
                .expect("the backup path must be machine-readable")["backup"],
            "/home/qs/.quickShell-part-abc"
        );
    }
}
