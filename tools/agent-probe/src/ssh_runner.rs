use async_trait::async_trait;
use klyro_agent::error::AgentError;
use klyro_agent::runner::{CancelToken, CommandOutput, CommandRequest, CommandRunner};
use klyro_core::{CommandOutput as CoreOutput, SshClient};
use std::sync::Arc;
use std::time::{Duration, Instant};

const POLL_INTERVAL: Duration = Duration::from_millis(200);

pub struct SshCommandRunner {
    client: Arc<SshClient>,
}

impl SshCommandRunner {
    pub fn new(client: Arc<SshClient>) -> Self {
        Self { client }
    }
}

#[async_trait]
impl CommandRunner for SshCommandRunner {
    async fn run(
        &self,
        request: &CommandRequest,
        cancel: &CancelToken,
    ) -> Result<CommandOutput, AgentError> {
        let command = match &request.cwd {
            Some(cwd) => format!("cd {} && {}", shell_quote(cwd), request.command),
            None => request.command.clone(),
        };
        let mut reader = self
            .client
            .start_command(&command)
            .await
            .map_err(|error| AgentError::Command(error.to_string()))?;

        let started = Instant::now();
        let deadline = tokio::time::Instant::now() + request.timeout;
        let mut stdout = Vec::new();
        let mut stderr = Vec::new();
        let mut exit_code = None;
        let mut truncated = false;

        loop {
            if cancel.is_cancelled() {
                reader.close().await;
                return Err(AgentError::Cancelled);
            }
            let now = tokio::time::Instant::now();
            if now >= deadline {
                reader.close().await;
                return Err(AgentError::Timeout);
            }
            let wait = (deadline - now).min(POLL_INTERVAL);
            match tokio::time::timeout(wait, reader.next_output()).await {
                Err(_) => continue,
                Ok(Err(error)) => return Err(AgentError::Command(error.to_string())),
                Ok(Ok(None)) => break,
                Ok(Ok(Some(CoreOutput::Data(chunk)))) => push_capped(
                    &mut stdout,
                    &chunk,
                    request.max_output_bytes,
                    &mut truncated,
                ),
                Ok(Ok(Some(CoreOutput::Stderr(chunk)))) => push_capped(
                    &mut stderr,
                    &chunk,
                    request.max_output_bytes,
                    &mut truncated,
                ),
                Ok(Ok(Some(CoreOutput::ExitStatus(code)))) => exit_code = Some(code),
            }
        }

        Ok(CommandOutput {
            stdout: String::from_utf8_lossy(&stdout).into_owned(),
            stderr: String::from_utf8_lossy(&stderr).into_owned(),
            exit_code,
            truncated,
            duration_ms: started.elapsed().as_millis() as u64,
        })
    }
}

fn push_capped(buffer: &mut Vec<u8>, chunk: &[u8], max: usize, truncated: &mut bool) {
    if buffer.len() >= max {
        *truncated = true;
        return;
    }
    let remaining = max - buffer.len();
    if chunk.len() > remaining {
        buffer.extend_from_slice(&chunk[..remaining]);
        *truncated = true;
    } else {
        buffer.extend_from_slice(chunk);
    }
}

fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}
