use crate::error::AgentError;
use crate::plan::Plan;
use crate::prompt::{build_plan_messages, parse_plan_json, SessionContext};
use crate::provider::{ChatMessage, ChatProvider, ChatRequest};

pub struct Planner<'a> {
    provider: &'a dyn ChatProvider,
}

impl<'a> Planner<'a> {
    pub fn new(provider: &'a dyn ChatProvider) -> Self {
        Self { provider }
    }

    /// 生成计划；JSON 不合法时把错误回给模型，最多修复一次。
    pub async fn generate(
        &self,
        intent: &str,
        context: &SessionContext,
    ) -> Result<Plan, AgentError> {
        let mut messages = build_plan_messages(intent, context);
        let mut last_error = None;

        for attempt in 0..2 {
            let completion = self
                .provider
                .complete(&ChatRequest {
                    messages: messages.clone(),
                    temperature: 0.1,
                    max_tokens: Some(2048),
                    json_mode: true,
                })
                .await?;

            match parse_plan_json(&completion.content) {
                Ok(draft) => return Plan::from_draft(draft, intent, context.host.clone()),
                Err(error) => {
                    last_error = Some(error);
                    if attempt == 0 {
                        messages.push(ChatMessage::assistant(completion.content));
                        messages.push(ChatMessage::user(
                            "上面的输出不是合法计划 JSON。请只输出符合要求的 JSON 对象，不要 Markdown 代码块或解释。",
                        ));
                    }
                }
            }
        }

        Err(last_error.unwrap_or_else(|| AgentError::Json("计划生成失败".into())))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider::{ChatCompletion, Usage};
    use async_trait::async_trait;
    use std::collections::VecDeque;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Mutex;

    const VALID: &str = r#"{"title":"巡检","steps":[{"title":"磁盘","command":"df -h /"},{"title":"服务","command":"systemctl --failed --no-legend"}]}"#;

    struct FakeProvider {
        responses: Mutex<VecDeque<Result<String, AgentError>>>,
        calls: AtomicUsize,
    }

    impl FakeProvider {
        fn new(responses: Vec<Result<String, AgentError>>) -> Self {
            Self {
                responses: Mutex::new(responses.into()),
                calls: AtomicUsize::new(0),
            }
        }
    }

    #[async_trait]
    impl ChatProvider for FakeProvider {
        async fn complete(&self, _request: &ChatRequest) -> Result<ChatCompletion, AgentError> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            let content = self.responses.lock().unwrap().pop_front().unwrap()?;
            Ok(ChatCompletion {
                content,
                usage: Some(Usage {
                    prompt_tokens: 10,
                    completion_tokens: 5,
                }),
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

    fn context() -> SessionContext {
        SessionContext {
            host: "prod-web-01".into(),
            user: "deploy".into(),
            os: "Ubuntu 22.04".into(),
            cwd: "/srv/app".into(),
        }
    }

    #[tokio::test]
    async fn generates_plan_on_first_valid_response() {
        let provider = FakeProvider::new(vec![Ok(VALID.into())]);
        let planner = Planner::new(&provider);
        let plan = planner.generate("巡检", &context()).await.unwrap();
        assert_eq!(plan.steps.len(), 2);
        assert_eq!(provider.calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn repairs_once_when_first_response_is_invalid() {
        let provider = FakeProvider::new(vec![Ok("不是 JSON".into()), Ok(VALID.into())]);
        let planner = Planner::new(&provider);
        let plan = planner.generate("巡检", &context()).await.unwrap();
        assert_eq!(plan.steps.len(), 2);
        assert_eq!(provider.calls.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn fails_after_two_invalid_responses() {
        let provider = FakeProvider::new(vec![Ok("bad".into()), Ok("still bad".into())]);
        let planner = Planner::new(&provider);
        assert!(matches!(
            planner.generate("巡检", &context()).await,
            Err(AgentError::Json(_))
        ));
        assert_eq!(provider.calls.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn does_not_retry_denied_command() {
        let denied = r#"{"title":"危险","steps":[{"title":"删除","command":"rm -rf /"}]}"#;
        let provider = FakeProvider::new(vec![Ok(denied.into())]);
        let planner = Planner::new(&provider);
        assert!(matches!(
            planner.generate("删除", &context()).await,
            Err(AgentError::Denied(_))
        ));
        assert_eq!(provider.calls.load(Ordering::SeqCst), 1);
    }
}
