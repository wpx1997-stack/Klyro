use crate::chat::context::{reply_messages, ChatContext, REPLY_BUDGET};
use crate::chat::intent::{classify_messages, parse_intent, IntentDecision, IntentKind};
use crate::error::AgentError;
use crate::provider::{ChatMessage, ChatProvider, ChatRequest, Usage};
use crate::runner::CancelToken;
use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::time::timeout;

pub const CLASSIFY_TIMEOUT: Duration = Duration::from_secs(60);
pub const REPLY_TIMEOUT: Duration = Duration::from_secs(120);
pub const CLASSIFY_MAX_TOKENS: u32 = 256;
pub const REPLY_MAX_TOKENS: u32 = 3_000;
pub const TASK_NOTICE: &str =
    "任务执行能力将在下一阶段开放。当前版本只支持问答与澄清，不会在远端执行命令。";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DriverEvent {
    Intent { kind: IntentKind },
    Delta { text: String },
}

#[derive(Debug)]
pub enum ChatOutcome {
    Replied {
        content: String,
        usage: Option<Usage>,
    },
    Clarified {
        content: String,
    },
    TaskDeferred {
        content: String,
    },
    Stopped {
        partial: String,
    },
    Failed {
        error: AgentError,
        partial: String,
    },
}

enum Step<T> {
    Done(T),
    Cancelled,
}

async fn guarded<T, F>(
    cancel: &CancelToken,
    limit: Duration,
    future: F,
) -> Result<Step<T>, AgentError>
where
    F: Future<Output = Result<T, AgentError>>,
{
    tokio::select! {
        biased;
        _ = cancel.cancelled() => Ok(Step::Cancelled),
        result = timeout(limit, future) => match result {
            Err(_) => Err(AgentError::Timeout),
            Ok(inner) => Ok(Step::Done(inner?)),
        },
    }
}

/// Runs one chat turn: classify, then answer, clarify, or defer.
///
/// Invariants: at most two provider calls, `intent` precedes any `delta`, and
/// the concatenated deltas always equal the returned partial/content.
pub async fn run_turn<F>(
    provider: &dyn ChatProvider,
    cancel: &CancelToken,
    history: &[ChatMessage],
    user_input: &str,
    context: Option<&ChatContext>,
    mut emit: F,
) -> ChatOutcome
where
    F: FnMut(DriverEvent) + Send,
{
    let mut request = ChatRequest {
        messages: classify_messages(history, user_input, context),
        temperature: 0.0,
        max_tokens: Some(CLASSIFY_MAX_TOKENS),
        json_mode: true,
    };
    let mut decision = None;
    let mut classification_attempts = 0;
    while classification_attempts < 2 {
        classification_attempts += 1;
        match guarded(cancel, CLASSIFY_TIMEOUT, provider.complete(&request)).await {
            Ok(Step::Cancelled) => return ChatOutcome::Stopped { partial: String::new() },
            Ok(Step::Done(completion)) => {
                decision = Some(match parse_intent(&completion.content) {
                    Ok(value) => value,
                    Err(_) => IntentDecision::Reply,
                });
                break;
            }
            Err(AgentError::Server { .. } | AgentError::Timeout)
                if classification_attempts == 1 =>
            {
                continue
            }
            Err(AgentError::Http { status: 400, .. })
                if classification_attempts == 1 && request.json_mode =>
            {
                // Some compatible endpoints reject response_format. Retrying
                // once without it keeps classification usable.
                request.json_mode = false;
                continue;
            }
            Err(AgentError::Json(_)) => {
                decision = Some(IntentDecision::Reply);
                break;
            }
            Err(error) => return ChatOutcome::Failed { error, partial: String::new() },
        }
    }

    match decision.unwrap_or(IntentDecision::Reply) {
        IntentDecision::Task => {
            emit(DriverEvent::Intent {
                kind: IntentKind::Task,
            });
            emit(DriverEvent::Delta {
                text: TASK_NOTICE.into(),
            });
            ChatOutcome::TaskDeferred {
                content: TASK_NOTICE.into(),
            }
        }
        IntentDecision::Clarify(question) => {
            emit(DriverEvent::Intent {
                kind: IntentKind::Clarify,
            });
            emit(DriverEvent::Delta {
                text: question.clone(),
            });
            ChatOutcome::Clarified { content: question }
        }
        IntentDecision::Reply => {
            emit(DriverEvent::Intent {
                kind: IntentKind::Reply,
            });
            let request = ChatRequest {
                messages: reply_messages(history, user_input, context, REPLY_BUDGET),
                temperature: 0.7,
                max_tokens: Some(REPLY_MAX_TOKENS),
                json_mode: false,
            };
            let collected = Arc::new(Mutex::new(String::new()));
            let sink = Arc::clone(&collected);
            let mut on_delta = move |text: &str| {
                if text.is_empty() {
                    return;
                }
                if let Ok(mut buffer) = sink.lock() {
                    buffer.push_str(text);
                    emit(DriverEvent::Delta {
                        text: text.to_string(),
                    });
                }
            };
            let result = guarded(
                cancel,
                REPLY_TIMEOUT,
                provider.stream(&request, &mut on_delta),
            )
            .await;
            let partial = collected
                .lock()
                .map(|buffer| buffer.clone())
                .unwrap_or_default();
            match result {
                Ok(Step::Cancelled) => ChatOutcome::Stopped { partial },
                Ok(Step::Done(_)) if partial.trim().is_empty() => ChatOutcome::Failed {
                    error: AgentError::Stream("模型返回了空回答".into()),
                    partial,
                },
                Ok(Step::Done(usage)) => ChatOutcome::Replied {
                    content: partial,
                    usage,
                },
                Err(error) => ChatOutcome::Failed { error, partial },
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider::ChatCompletion;
    use async_trait::async_trait;
    use std::collections::VecDeque;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct CompleteScript {
        delay: Duration,
        result: Result<String, AgentError>,
    }

    enum StreamScript {
        Deltas(Vec<String>),
        ErrorAfter {
            deltas: Vec<String>,
            error: AgentError,
        },
        HangsAfter(Vec<String>),
    }

    #[derive(Default)]
    struct FakeProvider {
        complete: Mutex<VecDeque<CompleteScript>>,
        stream: Mutex<VecDeque<StreamScript>>,
        complete_calls: AtomicUsize,
        stream_calls: AtomicUsize,
        complete_requests: Mutex<Vec<ChatRequest>>,
        stream_requests: Mutex<Vec<ChatRequest>>,
    }

    fn ok(content: &str) -> CompleteScript {
        CompleteScript {
            delay: Duration::ZERO,
            result: Ok(content.to_string()),
        }
    }

    fn fail(error: AgentError) -> CompleteScript {
        CompleteScript {
            delay: Duration::ZERO,
            result: Err(error),
        }
    }

    fn hang() -> CompleteScript {
        CompleteScript {
            delay: Duration::from_secs(10),
            result: Ok("{\"kind\":\"reply\"}".into()),
        }
    }

    impl FakeProvider {
        fn new(complete: Vec<CompleteScript>, stream: Vec<StreamScript>) -> Self {
            Self {
                complete: Mutex::new(complete.into()),
                stream: Mutex::new(stream.into()),
                ..Self::default()
            }
        }
    }

    #[async_trait]
    impl ChatProvider for FakeProvider {
        async fn complete(&self, request: &ChatRequest) -> Result<ChatCompletion, AgentError> {
            self.complete_calls.fetch_add(1, Ordering::SeqCst);
            self.complete_requests
                .lock()
                .unwrap()
                .push(request.clone());
            let script = self
                .complete
                .lock()
                .unwrap()
                .pop_front()
                .expect("missing complete script");
            tokio::time::sleep(script.delay).await;
            script.result.map(|content| ChatCompletion {
                content,
                usage: Some(Usage {
                    prompt_tokens: 10,
                    completion_tokens: 5,
                }),
            })
        }

        async fn stream(
            &self,
            request: &ChatRequest,
            on_delta: &mut (dyn for<'a> FnMut(&'a str) + Send),
        ) -> Result<Option<Usage>, AgentError> {
            self.stream_calls.fetch_add(1, Ordering::SeqCst);
            self.stream_requests.lock().unwrap().push(request.clone());
            let script = self
                .stream
                .lock()
                .unwrap()
                .pop_front()
                .expect("missing stream script");
            match script {
                StreamScript::Deltas(parts) => {
                    for part in parts {
                        on_delta(&part);
                    }
                    Ok(Some(Usage {
                        prompt_tokens: 20,
                        completion_tokens: 7,
                    }))
                }
                StreamScript::ErrorAfter { deltas, error } => {
                    for part in deltas {
                        on_delta(&part);
                    }
                    Err(error)
                }
                StreamScript::HangsAfter(parts) => {
                    for part in parts {
                        on_delta(&part);
                    }
                    tokio::time::sleep(Duration::from_secs(10)).await;
                    Ok(None)
                }
            }
        }
    }

    async fn run(
        provider: &FakeProvider,
        token: &CancelToken,
    ) -> (ChatOutcome, Vec<DriverEvent>) {
        let mut events = Vec::new();
        let outcome = run_turn(provider, token, &[], "测试", None, |event| events.push(event)).await;
        (outcome, events)
    }

    fn token() -> CancelToken {
        CancelToken::new()
    }

    #[tokio::test]
    async fn reply_streams_then_finishes_with_usage() {
        let provider = FakeProvider::new(
            vec![ok(r#"{"kind":"reply"}"#)],
            vec![StreamScript::Deltas(vec!["你".into(), "好".into()])],
        );
        let (outcome, events) = run(&provider, &token()).await;
        match outcome {
            ChatOutcome::Replied { content, usage } => {
                assert_eq!(content, "你好");
                assert_eq!(usage.unwrap().completion_tokens, 7);
            }
            other => panic!("expected Replied, got {other:?}"),
        }
        assert_eq!(provider.complete_calls.load(Ordering::SeqCst), 1);
        assert_eq!(provider.stream_calls.load(Ordering::SeqCst), 1);
        assert_eq!(
            events,
            vec![
                DriverEvent::Intent {
                    kind: IntentKind::Reply
                },
                DriverEvent::Delta {
                    text: "你".into()
                },
                DriverEvent::Delta {
                    text: "好".into()
                },
            ]
        );
    }

    #[tokio::test]
    async fn clarify_uses_one_delta_and_no_reply_call() {
        let provider = FakeProvider::new(
            vec![ok(r#"{"kind":"clarify","needs_more_info":"要检查哪台主机？"}"#)],
            vec![],
        );
        let (outcome, events) = run(&provider, &token()).await;
        match outcome {
            ChatOutcome::Clarified { content } => assert_eq!(content, "要检查哪台主机？"),
            other => panic!("expected Clarified, got {other:?}"),
        }
        assert_eq!(provider.complete_calls.load(Ordering::SeqCst), 1);
        assert_eq!(provider.stream_calls.load(Ordering::SeqCst), 0);
        assert_eq!(
            events,
            vec![
                DriverEvent::Intent {
                    kind: IntentKind::Clarify
                },
                DriverEvent::Delta {
                    text: "要检查哪台主机？".into()
                },
            ]
        );
    }

    #[tokio::test]
    async fn task_returns_fixed_notice_without_second_request() {
        let provider = FakeProvider::new(vec![ok(r#"{"kind":"task"}"#)], vec![]);
        let (outcome, events) = run(&provider, &token()).await;
        match outcome {
            ChatOutcome::TaskDeferred { content } => assert_eq!(content, TASK_NOTICE),
            other => panic!("expected TaskDeferred, got {other:?}"),
        }
        assert_eq!(provider.complete_calls.load(Ordering::SeqCst), 1);
        assert_eq!(provider.stream_calls.load(Ordering::SeqCst), 0);
        assert_eq!(
            events,
            vec![
                DriverEvent::Intent {
                    kind: IntentKind::Task
                },
                DriverEvent::Delta {
                    text: TASK_NOTICE.into()
                },
            ]
        );
    }

    #[tokio::test]
    async fn classification_json_failure_falls_back_to_reply() {
        let provider = FakeProvider::new(
            vec![ok("这不是 JSON")],
            vec![StreamScript::Deltas(vec!["回答".into()])],
        );
        let (outcome, _) = run(&provider, &token()).await;
        match outcome {
            ChatOutcome::Replied { content, .. } => assert_eq!(content, "回答"),
            other => panic!("expected Replied fallback, got {other:?}"),
        }
        assert_eq!(provider.stream_calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn classification_auth_error_fails_without_fallback() {
        let provider = FakeProvider::new(vec![fail(AgentError::Auth)], vec![]);
        let (outcome, events) = run(&provider, &token()).await;
        assert!(matches!(
            outcome,
            ChatOutcome::Failed {
                error: AgentError::Auth,
                ..
            }
        ));
        assert!(events.is_empty());
        assert_eq!(provider.stream_calls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn server_error_is_retried_once() {
        let provider = FakeProvider::new(
            vec![
                fail(AgentError::Server {
                    status: 503,
                    body: String::new(),
                }),
                ok(r#"{"kind":"reply"}"#),
            ],
            vec![StreamScript::Deltas(vec!["好".into()])],
        );
        let (outcome, _) = run(&provider, &token()).await;
        assert!(matches!(outcome, ChatOutcome::Replied { .. }));
        assert_eq!(provider.complete_calls.load(Ordering::SeqCst), 2);
        assert_eq!(provider.stream_calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn rate_limit_is_not_retried() {
        let provider = FakeProvider::new(
            vec![fail(AgentError::RateLimit { retry_after: None })],
            vec![],
        );
        let (outcome, _) = run(&provider, &token()).await;
        assert!(matches!(
            outcome,
            ChatOutcome::Failed {
                error: AgentError::RateLimit { .. },
                ..
            }
        ));
        assert_eq!(provider.complete_calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn json_mode_400_falls_back_to_prompt_mode() {
        let provider = FakeProvider::new(
            vec![
                fail(AgentError::Http {
                    status: 400,
                    body: String::new(),
                }),
                ok(r#"{"kind":"reply"}"#),
            ],
            vec![StreamScript::Deltas(vec!["好".into()])],
        );
        let (outcome, _) = run(&provider, &token()).await;
        assert!(matches!(outcome, ChatOutcome::Replied { .. }));
        let requests = provider.complete_requests.lock().unwrap();
        assert_eq!(requests.len(), 2);
        assert!(requests[0].json_mode);
        assert!(!requests[1].json_mode);
    }

    #[tokio::test]
    async fn cancel_during_classification_stops_without_delta() {
        let provider = Arc::new(FakeProvider::new(vec![hang()], vec![]));
        let token = CancelToken::new();
        let cancel = token.clone();
        let task = tokio::spawn(async move {
            let mut events = Vec::new();
            let outcome = run_turn(
                provider.as_ref(),
                &cancel,
                &[],
                "测试",
                None,
                |event| events.push(event),
            )
            .await;
            (outcome, events)
        });
        tokio::time::sleep(Duration::from_millis(30)).await;
        token.cancel();
        let (outcome, events) = tokio::time::timeout(Duration::from_millis(500), task)
            .await
            .expect("cancel must win")
            .unwrap();
        assert!(matches!(outcome, ChatOutcome::Stopped { partial } if partial.is_empty()));
        assert!(events.is_empty());
    }

    #[tokio::test]
    async fn cancel_during_streaming_stops_with_exact_partial() {
        let provider = Arc::new(FakeProvider::new(
            vec![ok(r#"{"kind":"reply"}"#)],
            vec![StreamScript::HangsAfter(vec!["半句".into()])],
        ));
        let token = CancelToken::new();
        let cancel = token.clone();
        let task = tokio::spawn(async move {
            let mut events = Vec::new();
            let outcome = run_turn(
                provider.as_ref(),
                &cancel,
                &[],
                "测试",
                None,
                |event| events.push(event),
            )
            .await;
            (outcome, events)
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        token.cancel();
        let (outcome, events) = tokio::time::timeout(Duration::from_millis(500), task)
            .await
            .expect("cancel must win")
            .unwrap();
        match outcome {
            ChatOutcome::Stopped { partial } => assert_eq!(partial, "半句"),
            other => panic!("expected Stopped, got {other:?}"),
        }
        let streamed = events
            .iter()
            .filter_map(|event| match event {
                DriverEvent::Delta { text } => Some(text.as_str()),
                DriverEvent::Intent { .. } => None,
            })
            .collect::<String>();
        assert_eq!(streamed, "半句");
    }

    #[tokio::test]
    async fn stream_error_keeps_partial_text() {
        let provider = FakeProvider::new(
            vec![ok(r#"{"kind":"reply"}"#)],
            vec![StreamScript::ErrorAfter {
                deltas: vec!["半".into(), "句".into()],
                error: AgentError::Network("断开".into()),
            }],
        );
        let (outcome, _) = run(&provider, &token()).await;
        match outcome {
            ChatOutcome::Failed { error, partial } => {
                assert!(matches!(error, AgentError::Network(_)));
                assert_eq!(partial, "半句");
            }
            other => panic!("expected Failed, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn empty_reply_is_a_stream_error() {
        let provider = FakeProvider::new(
            vec![ok(r#"{"kind":"reply"}"#)],
            vec![StreamScript::Deltas(vec![])],
        );
        let (outcome, _) = run(&provider, &token()).await;
        assert!(matches!(
            outcome,
            ChatOutcome::Failed {
                error: AgentError::Stream(_),
                partial,
            } if partial.is_empty()
        ));
    }

    #[tokio::test]
    async fn stop_wins_the_race_with_a_finished_stream() {
        let provider = Arc::new(FakeProvider::new(
            vec![ok(r#"{"kind":"reply"}"#)],
            vec![StreamScript::HangsAfter(vec!["先到".into()])],
        ));
        let token = CancelToken::new();
        let cancel = token.clone();
        let task = tokio::spawn(async move {
            run_turn(
                provider.as_ref(),
                &cancel,
                &[],
                "测试",
                None,
                |_event| {},
            )
            .await
        });
        tokio::time::sleep(Duration::from_millis(30)).await;
        token.cancel();
        let outcome = tokio::time::timeout(Duration::from_millis(500), task)
            .await
            .expect("cancel must win")
            .unwrap();
        assert!(matches!(outcome, ChatOutcome::Stopped { .. }));
    }

    #[tokio::test]
    async fn reply_request_disables_json_mode() {
        let provider = FakeProvider::new(
            vec![ok(r#"{"kind":"reply"}"#)],
            vec![StreamScript::Deltas(vec!["好".into()])],
        );
        let _ = run(&provider, &token()).await;
        let requests = provider.stream_requests.lock().unwrap();
        assert_eq!(requests.len(), 1);
        assert!(!requests[0].json_mode);
        assert_eq!(requests[0].messages.last().unwrap().role, "user");
        assert_eq!(requests[0].messages.last().unwrap().content, "测试");
    }
}
