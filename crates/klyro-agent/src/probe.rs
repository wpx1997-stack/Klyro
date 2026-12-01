//! 连接测试：发送一次最小 Chat Completions 请求，把结果归类为可展示的错误。
//!
//! 探针不写数据库、不保存 Key，只用于设置页的「测试连接」。

use std::time::{Duration, Instant};

use crate::error::AgentError;
use crate::provider::{ChatMessage, ChatProvider, ChatRequest};

/// 探针整体超时。`reqwest` 自身的读超时是 60 秒，这里更早放弃。
const PROBE_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProbeOutcome {
    Ok,
    Auth,
    NotFound,
    RateLimit { retry_after: Option<u64> },
    Network,
    Timeout,
    Config(String),
    Server { status: u16 },
    Http { status: u16 },
    InvalidResponse(String),
    Other(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProbeReport {
    pub outcome: ProbeOutcome,
    pub latency_ms: u128,
}

/// 把 Provider 错误映射为探针分类，供命令层转成用户提示。
pub fn classify_error(error: &AgentError) -> ProbeOutcome {
    match error {
        AgentError::Auth => ProbeOutcome::Auth,
        AgentError::NotFound => ProbeOutcome::NotFound,
        AgentError::RateLimit { retry_after } => ProbeOutcome::RateLimit {
            retry_after: *retry_after,
        },
        AgentError::Network(_) | AgentError::Io(_) => ProbeOutcome::Network,
        AgentError::Timeout => ProbeOutcome::Timeout,
        AgentError::Config(message) => ProbeOutcome::Config(message.clone()),
        AgentError::Server { status, .. } => ProbeOutcome::Server { status: *status },
        AgentError::Http { status, .. } => ProbeOutcome::Http { status: *status },
        AgentError::Json(message) | AgentError::Stream(message) => {
            ProbeOutcome::InvalidResponse(message.clone())
        }
        other => ProbeOutcome::Other(other.to_string()),
    }
}

/// 发一次 `max_tokens = 1` 的请求，验证鉴权、模型与网络可达性。
pub async fn probe(provider: &dyn ChatProvider) -> ProbeReport {
    let request = ChatRequest {
        messages: vec![ChatMessage::user("ping")],
        temperature: 0.0,
        max_tokens: Some(1),
        json_mode: false,
    };
    let started = Instant::now();
    let outcome = match tokio::time::timeout(PROBE_TIMEOUT, provider.complete(&request)).await {
        Ok(Ok(_)) => ProbeOutcome::Ok,
        Ok(Err(error)) => classify_error(&error),
        Err(_) => ProbeOutcome::Timeout,
    };
    ProbeReport {
        outcome,
        latency_ms: started.elapsed().as_millis(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider::{ChatCompletion, Usage};
    use async_trait::async_trait;
    use std::sync::Mutex;

    struct RecordingProvider {
        seen: Mutex<Option<ChatRequest>>,
    }

    #[async_trait]
    impl ChatProvider for RecordingProvider {
        async fn complete(&self, request: &ChatRequest) -> Result<ChatCompletion, AgentError> {
            *self.seen.lock().unwrap() = Some(request.clone());
            Ok(ChatCompletion {
                content: "pong".into(),
                usage: None,
            })
        }

        async fn stream(
            &self,
            _request: &ChatRequest,
            _on_delta: &mut (dyn for<'a> FnMut(&'a str) + Send),
        ) -> Result<Option<Usage>, AgentError> {
            Ok(None)
        }
    }

    #[tokio::test]
    async fn probe_sends_one_tiny_message() {
        let provider = RecordingProvider {
            seen: Mutex::new(None),
        };

        let report = probe(&provider).await;

        assert_eq!(report.outcome, ProbeOutcome::Ok);
        let request = provider.seen.lock().unwrap().clone().unwrap();
        assert_eq!(request.messages.len(), 1);
        assert_eq!(request.messages[0].content, "ping");
        assert_eq!(request.max_tokens, Some(1));
        assert!(!request.json_mode);
    }

    #[test]
    fn maps_every_error_variant_to_a_probe_outcome() {
        assert_eq!(classify_error(&AgentError::Auth), ProbeOutcome::Auth);
        assert_eq!(
            classify_error(&AgentError::NotFound),
            ProbeOutcome::NotFound
        );
        assert_eq!(
            classify_error(&AgentError::RateLimit {
                retry_after: Some(7)
            }),
            ProbeOutcome::RateLimit {
                retry_after: Some(7)
            }
        );
        assert_eq!(
            classify_error(&AgentError::Network("dns".into())),
            ProbeOutcome::Network
        );
        assert_eq!(
            classify_error(&AgentError::Io(std::io::Error::other("io"))),
            ProbeOutcome::Network
        );
        assert_eq!(classify_error(&AgentError::Timeout), ProbeOutcome::Timeout);
        assert_eq!(
            classify_error(&AgentError::Config("bad url".into())),
            ProbeOutcome::Config("bad url".into())
        );
        assert_eq!(
            classify_error(&AgentError::Server {
                status: 503,
                body: String::new()
            }),
            ProbeOutcome::Server { status: 503 }
        );
        assert_eq!(
            classify_error(&AgentError::Http {
                status: 418,
                body: String::new()
            }),
            ProbeOutcome::Http { status: 418 }
        );
        assert_eq!(
            classify_error(&AgentError::Json("bad json".into())),
            ProbeOutcome::InvalidResponse("bad json".into())
        );
        assert_eq!(
            classify_error(&AgentError::Stream("broken".into())),
            ProbeOutcome::InvalidResponse("broken".into())
        );
        assert_eq!(
            classify_error(&AgentError::Cancelled),
            ProbeOutcome::Other("操作已取消".into())
        );
    }
}
