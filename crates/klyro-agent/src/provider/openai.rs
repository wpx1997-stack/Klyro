use super::sse::SseDecoder;
use super::{ChatCompletion, ChatProvider, ChatRequest, Usage};
use crate::error::{map_http_status, AgentError};
use async_trait::async_trait;
use reqwest::Client;
use serde_json::{json, Value};
use std::time::Duration;

/// OpenAI 兼容 Chat Completions 客户端。
pub struct OpenAiProvider {
    client: Client,
    base_url: String,
    api_key: String,
    model: String,
}

impl OpenAiProvider {
    pub fn new(
        base_url: impl Into<String>,
        api_key: impl Into<String>,
        model: impl Into<String>,
    ) -> Result<Self, AgentError> {
        let base_url = base_url.into().trim_end_matches('/').to_string();
        let api_key = api_key.into();
        let model = model.into();
        if base_url.is_empty() {
            return Err(AgentError::Config("Base URL 不能为空".into()));
        }
        if api_key.is_empty() {
            return Err(AgentError::Config("API Key 不能为空".into()));
        }
        if model.is_empty() {
            return Err(AgentError::Config("模型名不能为空".into()));
        }
        let client = Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .read_timeout(Duration::from_secs(60))
            .build()
            .map_err(|error| AgentError::Network(error.to_string()))?;
        Ok(Self {
            client,
            base_url,
            api_key,
            model,
        })
    }

    fn endpoint(&self) -> String {
        format!("{}/chat/completions", self.base_url)
    }

    fn body(&self, request: &ChatRequest, stream: bool) -> Value {
        let mut body = json!({
            "model": self.model,
            "messages": request.messages.clone(),
            "temperature": request.temperature,
            "stream": stream,
        });
        if let Some(max_tokens) = request.max_tokens {
            body["max_tokens"] = json!(max_tokens);
        }
        if request.json_mode {
            body["response_format"] = json!({ "type": "json_object" });
        }
        if stream {
            body["stream_options"] = json!({ "include_usage": true });
        }
        body
    }

    async fn send(
        &self,
        request: &ChatRequest,
        stream: bool,
    ) -> Result<reqwest::Response, AgentError> {
        let response = self
            .client
            .post(self.endpoint())
            .bearer_auth(&self.api_key)
            .json(&self.body(request, stream))
            .send()
            .await
            .map_err(map_reqwest_error)?;

        if !response.status().is_success() {
            let status = response.status().as_u16();
            let retry_after = response
                .headers()
                .get("retry-after")
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.parse().ok());
            let body = response.text().await.unwrap_or_default();
            return Err(map_http_status(status, retry_after).with_body(body));
        }
        Ok(response)
    }
}

fn map_reqwest_error(error: reqwest::Error) -> AgentError {
    if error.is_timeout() {
        AgentError::Timeout
    } else {
        AgentError::Network(error.to_string())
    }
}

fn parse_usage(value: &Value) -> Option<Usage> {
    let usage = value.get("usage")?;
    if usage.is_null() {
        return None;
    }
    Some(Usage {
        prompt_tokens: usage
            .get("prompt_tokens")
            .and_then(Value::as_u64)
            .unwrap_or(0) as u32,
        completion_tokens: usage
            .get("completion_tokens")
            .and_then(Value::as_u64)
            .unwrap_or(0) as u32,
    })
}

#[async_trait]
impl ChatProvider for OpenAiProvider {
    async fn complete(&self, request: &ChatRequest) -> Result<ChatCompletion, AgentError> {
        let response = self.send(request, false).await?;
        let value: Value = response
            .json()
            .await
            .map_err(|error| AgentError::Json(error.to_string()))?;
        let content = value
            .pointer("/choices/0/message/content")
            .and_then(Value::as_str)
            .ok_or_else(|| AgentError::Json("响应缺少 choices[0].message.content".into()))?
            .to_string();
        Ok(ChatCompletion {
            content,
            usage: parse_usage(&value),
        })
    }

    async fn stream(
        &self,
        request: &ChatRequest,
        on_delta: &mut (dyn for<'a> FnMut(&'a str) + Send),
    ) -> Result<Option<Usage>, AgentError> {
        let mut response = self.send(request, true).await?;
        let mut decoder = SseDecoder::default();
        let mut usage = None;
        let mut finished = false;

        while !finished {
            let Some(chunk) = response.chunk().await.map_err(map_reqwest_error)? else {
                break;
            };
            for event in decoder.push(&chunk) {
                if event.data.trim() == "[DONE]" {
                    finished = true;
                    break;
                }
                let value: Value = serde_json::from_str(&event.data)
                    .map_err(|error| AgentError::Stream(error.to_string()))?;
                if let Some(parsed) = parse_usage(&value) {
                    usage = Some(parsed);
                }
                if let Some(text) = value
                    .pointer("/choices/0/delta/content")
                    .and_then(Value::as_str)
                {
                    on_delta(text);
                }
            }
        }
        if !finished {
            return Err(AgentError::Stream("流式响应在结束标记前中断".into()));
        }
        Ok(usage)
    }
}
