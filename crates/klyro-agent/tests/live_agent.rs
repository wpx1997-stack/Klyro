//! 需要真实模型的环境变量；默认忽略，避免 CI 产生费用。
//!
//! PowerShell:
//!   $env:KLYRO_API_KEY="..."
//!   $env:KLYRO_API_BASE="https://api.deepseek.com/v1"
//!   $env:KLYRO_API_MODEL="deepseek-chat"
//!   cargo test -p klyro-agent --test live_agent -- --ignored

use klyro_agent::planner::Planner;
use klyro_agent::prompt::SessionContext;
use klyro_agent::provider::OpenAiProvider;

#[tokio::test]
#[ignore = "需要 KLYRO_API_KEY / KLYRO_API_BASE / KLYRO_API_MODEL"]
async fn real_provider_generates_valid_plan() {
    let base_url = std::env::var("KLYRO_API_BASE").expect("KLYRO_API_BASE");
    let api_key = std::env::var("KLYRO_API_KEY").expect("KLYRO_API_KEY");
    let model = std::env::var("KLYRO_API_MODEL").expect("KLYRO_API_MODEL");

    let provider = OpenAiProvider::new(base_url, api_key, model).unwrap();
    let planner = Planner::new(&provider);
    let context = SessionContext {
        host: "qs-wsl".into(),
        user: "qs".into(),
        os: "Ubuntu 22.04".into(),
        cwd: "/home/qs".into(),
    };

    let plan = planner
        .generate("做一次只读巡检：磁盘、负载、失败服务", &context)
        .await
        .unwrap();

    assert!(!plan.steps.is_empty());
    for step in &plan.steps {
        println!("[{}] {} -> {}", step.id, step.title, step.command);
    }
}
