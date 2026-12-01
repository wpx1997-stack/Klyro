use async_trait::async_trait;
use klyro_agent::error::AgentError;
use klyro_agent::provider::{ChatCompletion, ChatProvider, ChatRequest, Usage};
use klyro_agent::runner::{CancelToken, CommandOutput, CommandRequest, CommandRunner};

pub struct MockProvider;

pub struct MockRunner;

#[async_trait]
impl ChatProvider for MockProvider {
    async fn complete(&self, request: &ChatRequest) -> Result<ChatCompletion, AgentError> {
        let wants_denied = request
            .messages
            .iter()
            .any(|message| message.role == "user" && message.content.contains("删除根目录"));
        let wants_write = request.messages.iter().any(|message| {
            message.role == "user"
                && (message.content.contains("重启") || message.content.contains("restart"))
        });
        let content = if wants_denied {
            r#"{"title":"危险操作","scope":"无","estimate":"1 步","assumptions":[],"steps":[{"title":"删除根目录","command":"rm -rf /","risk_hint":"high","why":"演示硬拒绝","impact":"灾难"}]}"#
        } else if wants_write {
            r#"{"title":"重启并验证 nginx","scope":"单个服务","estimate":"2 步","assumptions":["mock"],"steps":[{"title":"重启 nginx","command":"systemctl restart nginx","risk_hint":"write","why":"应用变更","impact":"短暂中断"},{"title":"确认状态","command":"systemctl is-active nginx","risk_hint":"read","why":"验证恢复","impact":""}]}"#
        } else {
            r#"{"title":"只读巡检","scope":"主机状态","estimate":"3 步","assumptions":["mock"],"steps":[{"title":"磁盘","command":"df -h /","risk_hint":"read","why":"容量","impact":""},{"title":"负载","command":"uptime","risk_hint":"read","why":"负载","impact":""},{"title":"失败服务","command":"systemctl --failed --no-legend","risk_hint":"read","why":"排除故障","impact":""}]}"#
        };
        Ok(ChatCompletion {
            content: content.into(),
            usage: Some(Usage {
                prompt_tokens: 0,
                completion_tokens: 0,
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

#[async_trait]
impl CommandRunner for MockRunner {
    async fn run(
        &self,
        request: &CommandRequest,
        cancel: &CancelToken,
    ) -> Result<CommandOutput, AgentError> {
        if cancel.is_cancelled() {
            return Err(AgentError::Cancelled);
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        let stdout = match request.command.as_str() {
            "df -h /" => "Filesystem Size Used Avail Use% Mounted on\n/dev/sda1 40G 36G 2.0G 95% /",
            "uptime" => " 10:00:00 up 12 days, load average: 0.12, 0.08, 0.05",
            "systemctl --failed --no-legend" => "0 loaded units listed.",
            "systemctl restart nginx" => "nginx restarted (mock)",
            "systemctl is-active nginx" => "active",
            other => return Err(AgentError::Command(format!("mock 未覆盖命令：{other}"))),
        };
        Ok(CommandOutput {
            stdout: stdout.into(),
            stderr: String::new(),
            exit_code: Some(0),
            truncated: false,
            duration_ms: 10,
        })
    }
}
