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

    #[error("保存失败且未能恢复原文件；原内容保存在 {backup}")]
    SftpRestoreFailed { backup: String },

    #[error("终端错误：{0}")]
    Terminal(String),

    #[error("IO 错误：{0}")]
    Io(#[from] std::io::Error),
}
