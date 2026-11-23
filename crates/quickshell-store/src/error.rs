use thiserror::Error;

/// Errors surfaced by `quickshell-store` operations.
#[derive(Debug, Error)]
pub enum StoreError {
    /// Input failed validation (e.g. a name that is empty after trimming).
    #[error("无效输入：{0}")]
    InvalidInput(String),

    /// The requested record does not exist.
    #[error("未找到")]
    NotFound,

    /// An underlying SQLite error.
    #[error("数据库错误：{0}")]
    Db(#[from] rusqlite::Error),

    /// A schema migration failed.
    #[error("迁移错误：{0}")]
    Migration(String),

    /// A JSON (de)serialization error.
    #[error("序列化错误：{0}")]
    Serde(#[from] serde_json::Error),
}
