use thiserror::Error;

/// Agent 核心错误。消息面向用户，不包含 API Key 或命令之外的秘密。
#[derive(Debug, Error)]
pub enum AgentError {
    #[error("配置无效：{0}")]
    Config(String),
    #[error("模型鉴权失败：请检查 API Key")]
    Auth,
    #[error("模型或接口不存在：请检查 Base URL 与模型名")]
    NotFound,
    #[error("模型限流，请稍后重试")]
    RateLimit { retry_after: Option<u64> },
    #[error("模型服务错误：HTTP {status}，{body}")]
    Server { status: u16, body: String },
    #[error("模型请求失败：HTTP {status}，{body}")]
    Http { status: u16, body: String },
    #[error("网络错误：{0}")]
    Network(String),
    #[error("请求超时")]
    Timeout,
    #[error("流式响应中断：{0}")]
    Stream(String),
    #[error("模型输出不符合格式：{0}")]
    Json(String),
    #[error("命令被安全策略拒绝：{0}")]
    Denied(String),
    #[error("命令执行失败：{0}")]
    Command(String),
    #[error("操作已取消")]
    Cancelled,
    #[error("IO 错误：{0}")]
    Io(#[from] std::io::Error),
}

/// 将模型 HTTP 状态映射为可区分的用户错误。
pub fn map_http_status(status: u16, retry_after: Option<u64>) -> AgentError {
    match status {
        401 | 403 => AgentError::Auth,
        404 => AgentError::NotFound,
        429 => AgentError::RateLimit { retry_after },
        500..=599 => AgentError::Server {
            status,
            body: String::new(),
        },
        other => AgentError::Http {
            status: other,
            body: String::new(),
        },
    }
}

impl AgentError {
    /// 为 `Server` / `Http` 补充响应体摘要，避免在映射时丢失诊断信息。
    pub fn with_body(self, body: impl Into<String>) -> Self {
        let body = truncate_body(body.into());
        match self {
            AgentError::Server { status, .. } => AgentError::Server { status, body },
            AgentError::Http { status, .. } => AgentError::Http { status, body },
            other => other,
        }
    }
}

fn truncate_body(body: String) -> String {
    const MAX: usize = 300;
    if body.chars().count() <= MAX {
        return body;
    }
    body.chars().take(MAX).collect::<String>() + "…"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_auth_and_not_found() {
        assert!(matches!(map_http_status(401, None), AgentError::Auth));
        assert!(matches!(map_http_status(403, None), AgentError::Auth));
        assert!(matches!(map_http_status(404, None), AgentError::NotFound));
    }

    #[test]
    fn maps_rate_limit_with_retry_after() {
        match map_http_status(429, Some(7)) {
            AgentError::RateLimit { retry_after } => assert_eq!(retry_after, Some(7)),
            other => panic!("expected RateLimit, got {other:?}"),
        }
    }

    #[test]
    fn maps_server_and_other_status() {
        assert!(matches!(
            map_http_status(500, None),
            AgentError::Server { status: 500, .. }
        ));
        assert!(matches!(
            map_http_status(418, None),
            AgentError::Http { status: 418, .. }
        ));
    }

    #[test]
    fn body_is_truncated() {
        let err = map_http_status(500, None).with_body("x".repeat(400));
        match err {
            AgentError::Server { body, .. } => {
                assert_eq!(body.chars().count(), 301);
                assert!(body.ends_with('…'));
            }
            other => panic!("expected Server, got {other:?}"),
        }
    }

    #[test]
    fn rate_limit_display_does_not_leak_debug_syntax() {
        let displayed = map_http_status(429, Some(7)).to_string();
        assert_eq!(displayed, "模型限流，请稍后重试");
        assert!(!displayed.contains("Some"));
        assert!(!displayed.contains("None"));
    }

    #[test]
    fn with_body_keeps_other_variants() {
        assert!(matches!(
            map_http_status(401, None).with_body("ignored"),
            AgentError::Auth
        ));
    }
}
