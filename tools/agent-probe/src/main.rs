use async_trait::async_trait;
use clap::Parser;
use klyro_agent::error::AgentError;
use klyro_agent::plan::{command_hash, Plan};
use klyro_agent::planner::Planner;
use klyro_agent::prompt::SessionContext;
use klyro_agent::provider::{ChatProvider, OpenAiProvider};
use klyro_agent::risk::RiskLevel;
use klyro_agent::runner::{CancelToken, CommandOutput, CommandRequest, CommandRunner};
use klyro_agent::runtime::{execute_plan, RunStatus};
use klyro_core::{AuthMethod, ConnectConfig, KnownHosts, SshClient};
use secrecy::SecretString;
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;

mod mock;
mod ssh_runner;

#[derive(Debug, Parser)]
#[command(name = "agent-probe", about = "Klyro V2-M0 Agent 核心验收工具")]
#[command(group(clap::ArgGroup::new("auth").required(false).multiple(false)))]
struct Args {
    #[arg(long)]
    host: Option<String>,
    #[arg(long, default_value_t = 22)]
    port: u16,
    #[arg(long)]
    user: Option<String>,
    #[arg(long, group = "auth")]
    password: Option<String>,
    #[arg(long, group = "auth")]
    key: Option<PathBuf>,
    #[arg(long)]
    passphrase: Option<String>,
    #[arg(long)]
    known_hosts: Option<PathBuf>,
    #[arg(long)]
    trust_new_host: bool,
    #[arg(long, default_value = "mock")]
    provider: String,
    #[arg(long)]
    base_url: Option<String>,
    #[arg(long)]
    model: Option<String>,
    #[arg(long)]
    api_key: Option<String>,
    #[arg(long)]
    intent: String,
    #[arg(long)]
    dry_run: bool,
    #[arg(long)]
    approve: Vec<String>,
    #[arg(long)]
    mock_runner: bool,
    #[arg(long)]
    os: Option<String>,
    #[arg(long)]
    cwd: Option<String>,
}

#[tokio::main]
async fn main() -> ExitCode {
    let args = Args::parse();
    match run(args).await {
        Ok(code) => code,
        Err(error) => {
            eprintln!("错误：{error}");
            ExitCode::from(1)
        }
    }
}

async fn run(args: Args) -> Result<ExitCode, AgentError> {
    let context = SessionContext {
        host: args.host.clone().unwrap_or_else(|| "mock-host".into()),
        user: args.user.clone().unwrap_or_else(|| "mock-user".into()),
        os: args.os.clone().unwrap_or_else(|| "unknown".into()),
        cwd: args.cwd.clone().unwrap_or_else(|| "~".into()),
    };

    let provider: Box<dyn ChatProvider> = if args.provider == "mock" {
        Box::new(mock::MockProvider)
    } else {
        let api_key = args
            .api_key
            .clone()
            .or_else(|| std::env::var("KLYRO_API_KEY").ok())
            .ok_or_else(|| AgentError::Config("缺少 --api-key 或 KLYRO_API_KEY".into()))?;
        let base_url = args
            .base_url
            .clone()
            .unwrap_or_else(|| "https://api.deepseek.com/v1".into());
        let model = args.model.clone().unwrap_or_else(|| "deepseek-chat".into());
        Box::new(OpenAiProvider::new(base_url, api_key, model)?)
    };

    let mut plan = match Planner::new(provider.as_ref())
        .generate(&args.intent, &context)
        .await
    {
        Ok(plan) => plan,
        Err(AgentError::Denied(reason)) => {
            eprintln!("已拒绝：{reason}");
            return Ok(ExitCode::from(4));
        }
        Err(error) => return Err(error),
    };

    print_plan(&plan);
    if args.dry_run {
        return Ok(ExitCode::SUCCESS);
    }

    let approvals: Vec<(String, String)> = plan
        .steps
        .iter()
        .filter(|step| {
            step.risk != RiskLevel::Read
                && args
                    .approve
                    .iter()
                    .any(|hash| hash == &command_hash(&step.command))
        })
        .map(|step| (step.id.clone(), step.command.clone()))
        .collect();
    for (step_id, command) in approvals {
        plan.approve(&step_id, &command)?;
    }

    let inner: Box<dyn CommandRunner> = if args.mock_runner {
        Box::new(mock::MockRunner)
    } else {
        let client = connect_ssh(&args).await?;
        Box::new(ssh_runner::SshCommandRunner::new(client))
    };
    let runner = PrintingRunner { inner };
    let cancel = CancelToken::new();
    let cancel_for_signal = cancel.clone();
    tokio::spawn(async move {
        if tokio::signal::ctrl_c().await.is_ok() {
            cancel_for_signal.cancel();
        }
    });

    let report = execute_plan(&mut plan, &runner, &cancel).await?;
    match report.status {
        RunStatus::Completed => {
            println!("{}", report.message);
            Ok(ExitCode::SUCCESS)
        }
        RunStatus::AwaitingApproval => {
            if let Some(pending) = report.pending_approval {
                println!("需要审批：{}", pending.title);
                println!("命令：{}", pending.command);
                println!("审批哈希：{}", pending.hash);
                println!("确认后重跑并追加：--approve {}", pending.hash);
            }
            Ok(ExitCode::from(3))
        }
        RunStatus::Failed => {
            eprintln!("执行失败：{}", report.message);
            Ok(ExitCode::from(1))
        }
        RunStatus::Stopped => {
            eprintln!("已停止：{}", report.message);
            Ok(ExitCode::from(130))
        }
    }
}

struct PrintingRunner {
    inner: Box<dyn CommandRunner>,
}

#[async_trait]
impl CommandRunner for PrintingRunner {
    async fn run(
        &self,
        request: &CommandRequest,
        cancel: &CancelToken,
    ) -> Result<CommandOutput, AgentError> {
        println!("$ {}", request.command);
        let output = self.inner.run(request, cancel).await?;
        if !output.stdout.is_empty() {
            println!("{}", output.stdout.trim_end());
        }
        if !output.stderr.is_empty() {
            eprintln!("{}", output.stderr.trim_end());
        }
        Ok(output)
    }
}

async fn connect_ssh(args: &Args) -> Result<Arc<SshClient>, AgentError> {
    let host = args
        .host
        .clone()
        .ok_or_else(|| AgentError::Config("真实执行需要 --host".into()))?;
    let user = args
        .user
        .clone()
        .ok_or_else(|| AgentError::Config("真实执行需要 --user".into()))?;
    let auth = match (&args.password, &args.key) {
        (Some(password), None) => AuthMethod::Password {
            password: SecretString::from(password.clone()),
        },
        (None, Some(key_path)) => AuthMethod::PublicKey {
            key_path: key_path.clone(),
            passphrase: args.passphrase.clone().map(SecretString::from),
        },
        _ => {
            return Err(AgentError::Config(
                "必须且只能提供 --password 或 --key 之一".into(),
            ))
        }
    };
    let config = ConnectConfig {
        host,
        port: args.port,
        user,
        auth,
        proxy: None,
        keepalive: None,
    };
    let known_hosts = KnownHosts {
        path: args
            .known_hosts
            .clone()
            .unwrap_or_else(default_known_hosts_path),
        trust_new: args.trust_new_host,
        trusted: Vec::new(),
    };
    let client = SshClient::connect(&config, known_hosts)
        .await
        .map_err(|error| AgentError::Command(format!("SSH 连接失败：{error}")))?;
    Ok(Arc::new(client))
}

fn default_known_hosts_path() -> PathBuf {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .map(|home| home.join(".ssh").join("known_hosts"))
        .unwrap_or_else(|| PathBuf::from("known_hosts"))
}

fn print_plan(plan: &Plan) {
    println!("# {}", plan.title);
    println!("主机：{}", plan.host);
    if !plan.scope.is_empty() {
        println!("范围：{}", plan.scope);
    }
    for (index, step) in plan.steps.iter().enumerate() {
        println!("{}. [{}] {}", index + 1, risk_label(step.risk), step.title);
        println!("   $ {}", step.command);
        if !step.why.is_empty() {
            println!("   原因：{}", step.why);
        }
    }
}

fn risk_label(risk: RiskLevel) -> &'static str {
    match risk {
        RiskLevel::Read => "read",
        RiskLevel::Write => "write",
        RiskLevel::High => "high",
    }
}
