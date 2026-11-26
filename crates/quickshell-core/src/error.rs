#[derive(Debug, thiserror::Error)]
pub enum CoreError {
    #[error("配置无效：{0}")]
    InvalidConfig(String),

    #[error("未知主机密钥：{host}:{port}，指纹 {fingerprint}")]
    UnknownHostKey {
        host: String,
        port: u16,
        fingerprint: String,
    },

    #[error("主机密钥不匹配：{host}:{port}")]
    HostKeyMismatch { host: String, port: u16 },

    #[error("认证失败：{0}")]
    Auth(String),

    #[error("私钥错误：{0}")]
    Key(String),

    #[error("代理错误：{0}")]
    Proxy(String),

    #[error("跳板机 {index}（{host}）连接失败：{source}")]
    Jump {
        index: usize,
        host: String,
        source: Box<CoreError>,
    },

    #[error("SSH 错误：{0}")]
    Ssh(#[from] russh::Error),

    #[error("SFTP 错误：{0}")]
    Sftp(#[from] russh_sftp::client::error::Error),

    #[error("SFTP 路径无效：{0}")]
    SftpPath(String),

    #[error("传输已取消")]
    SftpCancelled,

    #[error("文件内容不是可编辑的文本")]
    SftpBinary,

    #[error("文件超过可编辑大小上限")]
    SftpTooLarge,

    #[error("文本编码不受支持：{0}")]
    SftpEncoding(String),

    #[error("远端文件已被修改")]
    SftpConflict,

    #[error("本地文件已存在：{}", .0.display())]
    SftpLocalExists(std::path::PathBuf),

    #[error("保存失败且未能恢复原文件；原内容保存在 {backup}")]
    SftpRestoreFailed { backup: String },

    #[error("终端错误：{0}")]
    Terminal(String),

    #[error("IO 错误：{0}")]
    Io(#[from] std::io::Error),
}

impl CoreError {
    /// Returns `true` when the SFTP server explicitly denied permission.
    ///
    /// This is the only condition the save path may treat as "directory is not
    /// writable"; other SFTP failures must never trigger fallbacks.
    pub fn is_permission_denied(&self) -> bool {
        matches!(
            self,
            CoreError::Sftp(russh_sftp::client::error::Error::Status(status))
                if status.status_code == russh_sftp::protocol::StatusCode::PermissionDenied
        )
    }
}

#[cfg(test)]
mod tests {
    use super::CoreError;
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

    #[test]
    fn permission_denied_predicate_is_specific() {
        assert!(status_error(StatusCode::PermissionDenied).is_permission_denied());

        for code in [
            StatusCode::Failure,
            StatusCode::NoSuchFile,
            StatusCode::NoConnection,
            StatusCode::ConnectionLost,
        ] {
            assert!(
                !status_error(code).is_permission_denied(),
                "{code:?} must not be treated as a permission denial"
            );
        }

        assert!(!CoreError::SftpCancelled.is_permission_denied());
        assert!(!CoreError::SftpPath("x".into()).is_permission_denied());
    }
}
