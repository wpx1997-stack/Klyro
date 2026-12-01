use crate::error::AgentError;
use crate::plan::{command_hash, Plan, PlanStatus};
use crate::risk::{self, RiskDecision, RiskLevel};
use crate::runner::{CancelToken, CommandRequest, CommandRunner};
use std::time::Duration;

pub const READ_TIMEOUT: Duration = Duration::from_secs(30);
pub const WRITE_TIMEOUT: Duration = Duration::from_secs(120);
pub const MAX_OUTPUT_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RunStatus {
    Completed,
    AwaitingApproval,
    Failed,
    Stopped,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingApproval {
    pub step_id: String,
    pub title: String,
    pub command: String,
    pub hash: String,
}

#[derive(Debug, Clone)]
pub struct RunReport {
    pub status: RunStatus,
    pub executed: usize,
    pub message: String,
    pub pending_approval: Option<PendingApproval>,
}

/// 串行执行计划。只读步骤自动执行；写入/高风险步骤必须有匹配的审批哈希。
pub async fn execute_plan(
    plan: &mut Plan,
    runner: &dyn CommandRunner,
    cancel: &CancelToken,
) -> Result<RunReport, AgentError> {
    match plan.status {
        PlanStatus::Draft | PlanStatus::Paused => plan.start()?,
        PlanStatus::Done => {
            return Ok(RunReport {
                status: RunStatus::Completed,
                executed: 0,
                message: "计划已完成".into(),
                pending_approval: None,
            })
        }
        PlanStatus::Stopped => {
            return Ok(RunReport {
                status: RunStatus::Stopped,
                executed: 0,
                message: "已停止".into(),
                pending_approval: None,
            })
        }
        PlanStatus::Deviation => {
            return Ok(RunReport {
                status: RunStatus::Failed,
                executed: 0,
                message: "计划处于偏差状态".into(),
                pending_approval: None,
            })
        }
        PlanStatus::Running | PlanStatus::Awaiting => {}
    }

    let mut executed = 0;
    loop {
        if cancel.is_cancelled() {
            plan.stop();
            return Ok(RunReport {
                status: RunStatus::Stopped,
                executed,
                message: "已停止".into(),
                pending_approval: None,
            });
        }
        if plan.status == PlanStatus::Deviation {
            return Ok(RunReport {
                status: RunStatus::Failed,
                executed,
                message: "计划处于偏差状态".into(),
                pending_approval: None,
            });
        }

        let Some(step_id) = plan.next_action_id() else {
            plan.complete();
            return Ok(RunReport {
                status: RunStatus::Completed,
                executed,
                message: format!("完成 {executed} 个步骤"),
                pending_approval: None,
            });
        };
        let step = plan
            .step(&step_id)
            .cloned()
            .ok_or_else(|| AgentError::Config(format!("未知步骤：{step_id}")))?;

        // 执行前按当前命令文本重新判定，防止审批后命令被改写绕过策略。
        let level = match risk::assess(&step.command) {
            RiskDecision::Deny { reason } => {
                plan.mark_failed(&step_id, None, 0)?;
                return Ok(RunReport {
                    status: RunStatus::Failed,
                    executed,
                    message: format!("命令被安全策略拒绝：{reason}"),
                    pending_approval: None,
                });
            }
            RiskDecision::Allow { level, .. } => level,
        };

        if level != RiskLevel::Read && !plan.is_approved(&step) {
            plan.mark_awaiting(&step_id)?;
            return Ok(RunReport {
                status: RunStatus::AwaitingApproval,
                executed,
                message: format!("步骤「{}」需要审批", step.title),
                pending_approval: Some(PendingApproval {
                    step_id: step.id,
                    title: step.title,
                    hash: command_hash(&step.command),
                    command: step.command,
                }),
            });
        }

        plan.mark_running(&step_id)?;
        let timeout = if level == RiskLevel::Read {
            READ_TIMEOUT
        } else {
            WRITE_TIMEOUT
        };
        let request = CommandRequest {
            command: step.command.clone(),
            cwd: None,
            timeout,
            max_output_bytes: MAX_OUTPUT_BYTES,
        };

        match runner.run(&request, cancel).await {
            Ok(output) => {
                executed += 1;
                if output.exit_code == Some(0) {
                    plan.mark_done(&step_id, output.exit_code, output.duration_ms)?;
                } else {
                    plan.mark_failed(&step_id, output.exit_code, output.duration_ms)?;
                    let message = match output.exit_code {
                        Some(code) => format!("步骤「{}」退出码 {code}", step.title),
                        None => format!("步骤「{}」被信号终止", step.title),
                    };
                    return Ok(RunReport {
                        status: RunStatus::Failed,
                        executed,
                        message,
                        pending_approval: None,
                    });
                }
            }
            Err(AgentError::Cancelled) => {
                plan.stop();
                return Ok(RunReport {
                    status: RunStatus::Stopped,
                    executed,
                    message: "已停止".into(),
                    pending_approval: None,
                });
            }
            Err(error) => {
                plan.mark_failed(&step_id, None, 0)?;
                return Ok(RunReport {
                    status: RunStatus::Failed,
                    executed,
                    message: error.to_string(),
                    pending_approval: None,
                });
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plan::{Plan, PlanDraft, StepDraft, StepStatus};
    use crate::runner::CommandOutput;
    use async_trait::async_trait;
    use std::collections::VecDeque;
    use std::sync::Mutex;

    fn draft(commands: &[(&str, &str)]) -> PlanDraft {
        PlanDraft {
            title: "测试计划".into(),
            scope: String::new(),
            estimate: String::new(),
            assumptions: Vec::new(),
            steps: commands
                .iter()
                .map(|(title, command)| StepDraft {
                    title: (*title).into(),
                    command: (*command).into(),
                    risk_hint: None,
                    why: String::new(),
                    impact: String::new(),
                })
                .collect(),
        }
    }

    struct FakeRunner {
        outputs: Mutex<VecDeque<Result<CommandOutput, AgentError>>>,
        calls: Mutex<Vec<String>>,
    }

    impl FakeRunner {
        fn new(outputs: Vec<Result<CommandOutput, AgentError>>) -> Self {
            Self {
                outputs: Mutex::new(outputs.into()),
                calls: Mutex::new(Vec::new()),
            }
        }

        fn calls(&self) -> Vec<String> {
            self.calls.lock().unwrap().clone()
        }
    }

    #[async_trait]
    impl CommandRunner for FakeRunner {
        async fn run(
            &self,
            request: &CommandRequest,
            _cancel: &CancelToken,
        ) -> Result<CommandOutput, AgentError> {
            self.calls.lock().unwrap().push(request.command.clone());
            self.outputs.lock().unwrap().pop_front().unwrap()
        }
    }

    fn ok(exit_code: u32) -> Result<CommandOutput, AgentError> {
        Ok(CommandOutput {
            stdout: "ok".into(),
            stderr: String::new(),
            exit_code: Some(exit_code),
            truncated: false,
            duration_ms: 12,
        })
    }

    #[tokio::test]
    async fn executes_read_only_steps_to_completion() {
        let mut plan = Plan::from_draft(
            draft(&[
                ("磁盘", "df -h /"),
                ("服务", "systemctl --failed --no-legend"),
            ]),
            "巡检",
            "h",
        )
        .unwrap();
        let runner = FakeRunner::new(vec![ok(0), ok(0)]);
        let report = execute_plan(&mut plan, &runner, &CancelToken::new())
            .await
            .unwrap();
        assert_eq!(report.status, RunStatus::Completed);
        assert_eq!(report.executed, 2);
        assert_eq!(plan.status, PlanStatus::Done);
        assert_eq!(
            runner.calls(),
            vec!["df -h /", "systemctl --failed --no-legend"]
        );
    }

    #[tokio::test]
    async fn pauses_write_step_until_approved() {
        let mut plan =
            Plan::from_draft(draft(&[("重启", "systemctl restart nginx")]), "重启", "h").unwrap();
        let runner = FakeRunner::new(vec![ok(0)]);
        let report = execute_plan(&mut plan, &runner, &CancelToken::new())
            .await
            .unwrap();
        assert_eq!(report.status, RunStatus::AwaitingApproval);
        let pending = report.pending_approval.unwrap();
        assert_eq!(pending.command, "systemctl restart nginx");
        assert!(runner.calls().is_empty());
        assert_eq!(plan.status, PlanStatus::Awaiting);

        plan.approve("s1", "systemctl restart nginx").unwrap();
        let report = execute_plan(&mut plan, &runner, &CancelToken::new())
            .await
            .unwrap();
        assert_eq!(report.status, RunStatus::Completed);
        assert_eq!(runner.calls(), vec!["systemctl restart nginx"]);
    }

    #[tokio::test]
    async fn failed_step_stops_following_steps() {
        let mut plan = Plan::from_draft(
            draft(&[("失败", "cat /nope"), ("后续", "df -h /")]),
            "巡检",
            "h",
        )
        .unwrap();
        let runner = FakeRunner::new(vec![ok(1)]);
        let report = execute_plan(&mut plan, &runner, &CancelToken::new())
            .await
            .unwrap();
        assert_eq!(report.status, RunStatus::Failed);
        assert_eq!(plan.status, PlanStatus::Deviation);
        assert_eq!(runner.calls(), vec!["cat /nope"]);
        assert_eq!(plan.step("s2").unwrap().status, StepStatus::Pending);
        assert!(report.message.contains("退出码 1"));
        assert!(!report.message.contains("Some"));
    }

    #[tokio::test]
    async fn runner_error_marks_plan_failed() {
        let mut plan = Plan::from_draft(draft(&[("磁盘", "df -h /")]), "巡检", "h").unwrap();
        let runner = FakeRunner::new(vec![Err(AgentError::Command("boom".into()))]);
        let report = execute_plan(&mut plan, &runner, &CancelToken::new())
            .await
            .unwrap();
        assert_eq!(report.status, RunStatus::Failed);
        assert_eq!(plan.status, PlanStatus::Deviation);
        assert!(report.message.contains("boom"));
    }

    #[tokio::test]
    async fn cancellation_during_execution_stops() {
        let mut plan = Plan::from_draft(draft(&[("磁盘", "df -h /")]), "巡检", "h").unwrap();
        let runner = FakeRunner::new(vec![Err(AgentError::Cancelled)]);
        let report = execute_plan(&mut plan, &runner, &CancelToken::new())
            .await
            .unwrap();
        assert_eq!(report.status, RunStatus::Stopped);
        assert_eq!(plan.status, PlanStatus::Stopped);
        assert_eq!(runner.calls(), vec!["df -h /"]);
    }

    #[tokio::test]
    async fn stopped_plan_is_not_resurrected() {
        let mut plan = Plan::from_draft(
            draft(&[
                ("磁盘", "df -h /"),
                ("服务", "systemctl --failed --no-legend"),
            ]),
            "巡检",
            "h",
        )
        .unwrap();
        plan.start().unwrap();
        plan.stop();
        assert_eq!(plan.status, PlanStatus::Stopped);

        let runner = FakeRunner::new(vec![ok(0), ok(0)]);
        let report = execute_plan(&mut plan, &runner, &CancelToken::new())
            .await
            .unwrap();
        assert_eq!(report.status, RunStatus::Stopped);
        assert_eq!(report.executed, 0);
        assert!(runner.calls().is_empty());
        assert_eq!(plan.status, PlanStatus::Stopped);
    }

    #[tokio::test]
    async fn paused_plan_resets_interrupted_steps() {
        let mut plan = Plan::from_draft(
            draft(&[
                ("磁盘", "df -h /"),
                ("服务", "systemctl --failed --no-legend"),
            ]),
            "巡检",
            "h",
        )
        .unwrap();
        plan.start().unwrap();
        plan.mark_running("s1").unwrap();
        plan.normalize_for_restart();
        assert_eq!(plan.status, PlanStatus::Paused);
        assert_eq!(plan.step("s1").unwrap().status, StepStatus::Interrupted);

        let runner = FakeRunner::new(vec![ok(0), ok(0)]);
        let report = execute_plan(&mut plan, &runner, &CancelToken::new())
            .await
            .unwrap();
        assert_eq!(report.status, RunStatus::Completed);
        assert_eq!(report.executed, 2);
        assert_eq!(
            runner.calls(),
            vec!["df -h /", "systemctl --failed --no-legend"]
        );
        assert_eq!(plan.status, PlanStatus::Done);
        assert_eq!(plan.step("s1").unwrap().status, StepStatus::Done);
    }

    #[tokio::test]
    async fn read_steps_execute_before_write_pause() {
        let mut plan = Plan::from_draft(
            draft(&[("磁盘", "df -h /"), ("重启", "systemctl restart nginx")]),
            "巡检",
            "h",
        )
        .unwrap();
        let runner = FakeRunner::new(vec![ok(0)]);
        let report = execute_plan(&mut plan, &runner, &CancelToken::new())
            .await
            .unwrap();
        assert_eq!(report.status, RunStatus::AwaitingApproval);
        assert_eq!(report.executed, 1);
        assert_eq!(runner.calls(), vec!["df -h /"]);
        assert_eq!(plan.step("s1").unwrap().status, StepStatus::Done);
        assert_eq!(plan.step("s2").unwrap().status, StepStatus::Awaiting);
    }

    #[tokio::test]
    async fn mutated_command_is_reassessed_before_run() {
        let mut plan = Plan::from_draft(draft(&[("磁盘", "df -h /")]), "巡检", "h").unwrap();
        plan.steps[0].command = "rm -rf /".into();
        let runner = FakeRunner::new(vec![]);
        let report = execute_plan(&mut plan, &runner, &CancelToken::new())
            .await
            .unwrap();
        assert_eq!(report.status, RunStatus::Failed);
        assert!(report.message.contains("安全策略拒绝"));
        assert_eq!(plan.status, PlanStatus::Deviation);
        assert!(runner.calls().is_empty());
    }

    #[tokio::test]
    async fn mutated_to_write_command_requires_approval() {
        let mut plan = Plan::from_draft(draft(&[("磁盘", "df -h /")]), "巡检", "h").unwrap();
        plan.steps[0].command = "rm -rf /var/log/old.log".into();
        let runner = FakeRunner::new(vec![]);
        let report = execute_plan(&mut plan, &runner, &CancelToken::new())
            .await
            .unwrap();
        assert_eq!(report.status, RunStatus::AwaitingApproval);
        assert_eq!(plan.status, PlanStatus::Awaiting);
        assert!(runner.calls().is_empty());
    }

    #[tokio::test]
    async fn cancellation_stops_without_running_commands() {
        let mut plan = Plan::from_draft(draft(&[("磁盘", "df -h /")]), "巡检", "h").unwrap();
        let runner = FakeRunner::new(vec![ok(0)]);
        let cancel = CancelToken::new();
        cancel.cancel();
        let report = execute_plan(&mut plan, &runner, &cancel).await.unwrap();
        assert_eq!(report.status, RunStatus::Stopped);
        assert_eq!(plan.status, PlanStatus::Stopped);
        assert!(runner.calls().is_empty());
    }
}
