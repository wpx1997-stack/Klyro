use klyro_agent::error::AgentError;
use klyro_agent::provider::{ChatMessage, ChatProvider, ChatRequest, OpenAiProvider, Usage};
use serde_json::json;
use wiremock::matchers::{body_partial_json, header, method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

fn request() -> ChatRequest {
    ChatRequest {
        messages: vec![ChatMessage::user("hi")],
        temperature: 0.0,
        max_tokens: Some(32),
        json_mode: true,
    }
}

#[tokio::test]
async fn complete_parses_content_and_usage() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/chat/completions"))
        .and(header("authorization", "Bearer test-key"))
        .and(body_partial_json(json!({
            "model": "test-model",
            "stream": false,
            "max_tokens": 32,
            "response_format": { "type": "json_object" }
        })))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "choices": [{ "message": { "content": "{\"ok\":true}" } }],
            "usage": { "prompt_tokens": 12, "completion_tokens": 4 }
        })))
        .mount(&server)
        .await;

    let provider = OpenAiProvider::new(server.uri(), "test-key", "test-model").unwrap();
    let completion = provider.complete(&request()).await.unwrap();
    assert_eq!(completion.content, "{\"ok\":true}");
    assert_eq!(completion.usage.unwrap().completion_tokens, 4);
}

#[tokio::test]
async fn maps_auth_error() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/chat/completions"))
        .respond_with(ResponseTemplate::new(401).set_body_string("bad key"))
        .mount(&server)
        .await;

    let provider = OpenAiProvider::new(server.uri(), "bad-key", "m").unwrap();
    assert!(matches!(
        provider.complete(&request()).await,
        Err(AgentError::Auth)
    ));
}

#[tokio::test]
async fn maps_rate_limit_retry_after() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/chat/completions"))
        .respond_with(
            ResponseTemplate::new(429)
                .insert_header("retry-after", "9")
                .set_body_string("slow down"),
        )
        .mount(&server)
        .await;

    let provider = OpenAiProvider::new(server.uri(), "key", "m").unwrap();
    match provider.complete(&request()).await {
        Err(AgentError::RateLimit { retry_after }) => assert_eq!(retry_after, Some(9)),
        other => panic!("expected RateLimit, got {other:?}"),
    }
}

#[tokio::test]
async fn maps_not_found_and_server_error() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/chat/completions"))
        .respond_with(ResponseTemplate::new(404))
        .mount(&server)
        .await;

    let provider = OpenAiProvider::new(server.uri(), "key", "m").unwrap();
    assert!(matches!(
        provider.complete(&request()).await,
        Err(AgentError::NotFound)
    ));

    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/chat/completions"))
        .respond_with(ResponseTemplate::new(500).set_body_string("boom"))
        .mount(&server)
        .await;
    let provider = OpenAiProvider::new(server.uri(), "key", "m").unwrap();
    match provider.complete(&request()).await {
        Err(AgentError::Server { status, body }) => {
            assert_eq!(status, 500);
            assert!(body.contains("boom"));
        }
        other => panic!("expected Server, got {other:?}"),
    }
}

#[tokio::test]
async fn stream_collects_deltas_and_usage() {
    let server = MockServer::start().await;
    let body = concat!(
        "data: {\"choices\":[{\"delta\":{\"content\":\"你\"}}]}\n\n",
        "data: {\"choices\":[{\"delta\":{\"content\":\"好\"}}],",
        "\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":2}}\n\n",
        "data: [DONE]\n\n"
    );
    Mock::given(method("POST"))
        .and(path("/chat/completions"))
        .and(body_partial_json(json!({
            "stream": true,
            "stream_options": { "include_usage": true }
        })))
        .respond_with(
            ResponseTemplate::new(200)
                .insert_header("content-type", "text/event-stream")
                .set_body_string(body),
        )
        .mount(&server)
        .await;

    let provider = OpenAiProvider::new(server.uri(), "key", "m").unwrap();
    let mut text = String::new();
    let usage = {
        let mut on_delta = |delta: &str| text.push_str(delta);
        provider.stream(&request(), &mut on_delta).await.unwrap()
    };
    assert_eq!(text, "你好");
    assert_eq!(usage.unwrap().prompt_tokens, 3);
}

#[tokio::test]
async fn stream_without_done_is_error() {
    let server = MockServer::start().await;
    let body = "data: {\"choices\":[{\"delta\":{\"content\":\"a\"}}]}\n\n";
    Mock::given(method("POST"))
        .and(path("/chat/completions"))
        .respond_with(
            ResponseTemplate::new(200)
                .insert_header("content-type", "text/event-stream")
                .set_body_string(body),
        )
        .mount(&server)
        .await;

    let provider = OpenAiProvider::new(server.uri(), "key", "m").unwrap();
    let mut on_delta = |_delta: &str| {};
    assert!(matches!(
        provider.stream(&request(), &mut on_delta).await,
        Err(AgentError::Stream(_))
    ));
}

#[tokio::test]
async fn null_usage_does_not_override() {
    let server = MockServer::start().await;
    let body = concat!(
        "data: {\"choices\":[{\"delta\":{\"content\":\"a\"}}],\"usage\":null}\n\n",
        "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":7,\"completion_tokens\":5}}\n\n",
        "data: [DONE]\n\n"
    );
    Mock::given(method("POST"))
        .and(path("/chat/completions"))
        .respond_with(
            ResponseTemplate::new(200)
                .insert_header("content-type", "text/event-stream")
                .set_body_string(body),
        )
        .mount(&server)
        .await;

    let provider = OpenAiProvider::new(server.uri(), "key", "m").unwrap();
    let mut on_delta = |_delta: &str| {};
    let usage = provider.stream(&request(), &mut on_delta).await.unwrap();
    assert_eq!(
        usage,
        Some(Usage {
            prompt_tokens: 7,
            completion_tokens: 5,
        })
    );
}
