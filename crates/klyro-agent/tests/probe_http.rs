use klyro_agent::probe::{probe, ProbeOutcome};
use klyro_agent::provider::OpenAiProvider;
use serde_json::json;
use wiremock::matchers::{method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

fn provider(server: &MockServer) -> OpenAiProvider {
    OpenAiProvider::new(server.uri(), "test-key", "test-model").unwrap()
}

#[tokio::test]
async fn probe_reports_success() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/chat/completions"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "choices": [{ "message": { "content": "pong" } }]
        })))
        .mount(&server)
        .await;

    let report = probe(&provider(&server)).await;

    assert_eq!(report.outcome, ProbeOutcome::Ok);
}

#[tokio::test]
async fn probe_reports_authentication_failure() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/chat/completions"))
        .respond_with(ResponseTemplate::new(401).set_body_string("unauthorized"))
        .mount(&server)
        .await;

    assert_eq!(probe(&provider(&server)).await.outcome, ProbeOutcome::Auth);
}

#[tokio::test]
async fn probe_reports_missing_model_or_endpoint() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/chat/completions"))
        .respond_with(ResponseTemplate::new(404).set_body_string("model not found"))
        .mount(&server)
        .await;

    assert_eq!(
        probe(&provider(&server)).await.outcome,
        ProbeOutcome::NotFound
    );
}

#[tokio::test]
async fn probe_reports_server_errors() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/chat/completions"))
        .respond_with(ResponseTemplate::new(500).set_body_string("boom"))
        .mount(&server)
        .await;

    assert_eq!(
        probe(&provider(&server)).await.outcome,
        ProbeOutcome::Server { status: 500 }
    );
}
