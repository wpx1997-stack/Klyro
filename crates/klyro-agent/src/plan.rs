use crate::error::AgentError;
use crate::risk::{assess, RiskDecision, RiskLevel};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

pub const MAX_STEPS: usize = 20;
pub const MAX_COMMAND_LEN: usize = 4096;

/// 模型输出的计划草稿。`risk_hint` 只作展示，最终档位由风险引擎决定。
#[derive(Debug, Clone, Deserialize)]
pub struct PlanDraft {
    pub title: String,
    #[serde(default)]
    pub scope: String,
    #[serde(default)]
    pub estimate: String,
    #[serde(default)]
    pub assumptions: Vec<String>,
    pub steps: Vec<StepDraft>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct StepDraft {
    pub title: String,
    pub command: String,
    #[serde(default)]
    pub risk_hint: Option<String>,
    #[serde(default)]
    pub why: String,
    #[serde(default)]
    pub impact: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlanStatus {
    Draft,
    Running,
    Awaiting,
    Deviation,
    Paused,
    Done,
    Stopped,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StepStatus {
    Pending,
    Running,
    Awaiting,
    Done,
    Failed,
    Skipped,
    Interrupted,
}

impl PlanStatus {
    /// 面向用户的中文状态名，避免错误文案里出现 Debug 语法。
    fn label(self) -> &'static str {
        match self {
            PlanStatus::Draft => "草稿",
            PlanStatus::Running => "运行中",
            PlanStatus::Awaiting => "等待审批",
            PlanStatus::Deviation => "偏差",
            PlanStatus::Paused => "已暂停",
            PlanStatus::Done => "已完成",
            PlanStatus::Stopped => "已停止",
        }
    }
}

#[derive(Debug, Clone)]
pub struct PlanStep {
    pub id: String,
    pub title: String,
    pub command: String,
    pub risk: RiskLevel,
    pub why: String,
    pub impact: String,
    pub status: StepStatus,
    pub approved_hash: Option<String>,
    pub exit_code: Option<u32>,
    pub duration_ms: u64,
}

#[derive(Debug, Clone)]
pub struct Plan {
    pub id: String,
    pub version: u32,
    pub status: PlanStatus,
    pub title: String,
    pub intent: String,
    pub host: String,
    pub scope: String,
    pub estimate: String,
    pub assumptions: Vec<String>,
    pub steps: Vec<PlanStep>,
}

impl Plan {
    /// 校验模型草稿并生成计划。任何一步被硬拒绝时整份计划不生成。
    pub fn from_draft(
        draft: PlanDraft,
        intent: impl Into<String>,
        host: impl Into<String>,
    ) -> Result<Self, AgentError> {
        let title = draft.title.trim().to_string();
        if title.is_empty() {
            return Err(AgentError::Json("计划缺少标题".into()));
        }
        if draft.steps.is_empty() {
            return Err(AgentError::Json("计划没有步骤".into()));
        }
        if draft.steps.len() > MAX_STEPS {
            return Err(AgentError::Json(format!("计划步骤超过上限 {MAX_STEPS}")));
        }

        let mut steps = Vec::with_capacity(draft.steps.len());
        for (index, step) in draft.steps.iter().enumerate() {
            let step_title = step.title.trim();
            if step_title.is_empty() {
                return Err(AgentError::Json(format!("第 {} 步缺少标题", index + 1)));
            }
            let command = step.command.trim();
            if command.is_empty() {
                return Err(AgentError::Json(format!("第 {} 步缺少命令", index + 1)));
            }
            if command.len() > MAX_COMMAND_LEN {
                return Err(AgentError::Json(format!(
                    "第 {} 步命令超过 {MAX_COMMAND_LEN} 字节",
                    index + 1
                )));
            }
            let risk = match assess(command) {
                RiskDecision::Allow { level, .. } => level,
                RiskDecision::Deny { reason } => {
                    return Err(AgentError::Denied(format!("第 {} 步：{reason}", index + 1)));
                }
            };
            steps.push(PlanStep {
                id: format!("s{}", index + 1),
                title: step_title.to_string(),
                command: command.to_string(),
                risk,
                why: step.why.clone(),
                impact: step.impact.clone(),
                status: StepStatus::Pending,
                approved_hash: None,
                exit_code: None,
                duration_ms: 0,
            });
        }

        Ok(Self {
            id: new_plan_id(),
            version: 1,
            status: PlanStatus::Draft,
            title,
            intent: intent.into(),
            host: host.into(),
            scope: draft.scope,
            estimate: draft.estimate,
            assumptions: draft.assumptions,
            steps,
        })
    }

    pub fn start(&mut self) -> Result<(), AgentError> {
        if !matches!(self.status, PlanStatus::Draft | PlanStatus::Paused) {
            return Err(AgentError::Config(format!(
                "计划状态「{}」不能开始",
                self.status.label()
            )));
        }
        if self.status == PlanStatus::Paused {
            for step in &mut self.steps {
                if step.status == StepStatus::Interrupted {
                    step.status = StepStatus::Pending;
                }
            }
        }
        self.status = PlanStatus::Running;
        Ok(())
    }

    /// 应用重启后调用：未完成的任务一律暂停，继续前不执行命令。
    pub fn normalize_for_restart(&mut self) {
        if matches!(self.status, PlanStatus::Running | PlanStatus::Awaiting) {
            self.status = PlanStatus::Paused;
        }
        for step in &mut self.steps {
            match step.status {
                StepStatus::Running => step.status = StepStatus::Interrupted,
                StepStatus::Awaiting => step.status = StepStatus::Pending,
                _ => {}
            }
        }
    }

    pub fn next_pending_id(&self) -> Option<String> {
        if matches!(
            self.status,
            PlanStatus::Done | PlanStatus::Stopped | PlanStatus::Deviation
        ) {
            return None;
        }
        self.steps
            .iter()
            .find(|step| step.status == StepStatus::Pending)
            .map(|step| step.id.clone())
    }

    /// 返回下一个需要处理的步骤：等待审批的步骤也属于未完成，避免重跑时被跳过。
    pub fn next_action_id(&self) -> Option<String> {
        self.steps
            .iter()
            .find(|step| matches!(step.status, StepStatus::Pending | StepStatus::Awaiting))
            .map(|step| step.id.clone())
    }

    pub fn step(&self, id: &str) -> Option<&PlanStep> {
        self.steps.iter().find(|step| step.id == id)
    }

    pub fn step_mut(&mut self, id: &str) -> Result<&mut PlanStep, AgentError> {
        self.steps
            .iter_mut()
            .find(|step| step.id == id)
            .ok_or_else(|| AgentError::Config(format!("未知步骤：{id}")))
    }

    pub fn mark_running(&mut self, id: &str) -> Result<(), AgentError> {
        let step = self.step_mut(id)?;
        step.status = StepStatus::Running;
        self.status = PlanStatus::Running;
        Ok(())
    }

    pub fn mark_done(
        &mut self,
        id: &str,
        exit_code: Option<u32>,
        duration_ms: u64,
    ) -> Result<(), AgentError> {
        let step = self.step_mut(id)?;
        step.status = StepStatus::Done;
        step.exit_code = exit_code;
        step.duration_ms = duration_ms;
        Ok(())
    }

    pub fn mark_failed(
        &mut self,
        id: &str,
        exit_code: Option<u32>,
        duration_ms: u64,
    ) -> Result<(), AgentError> {
        let step = self.step_mut(id)?;
        step.status = StepStatus::Failed;
        step.exit_code = exit_code;
        step.duration_ms = duration_ms;
        self.status = PlanStatus::Deviation;
        Ok(())
    }

    pub fn mark_awaiting(&mut self, id: &str) -> Result<(), AgentError> {
        let step = self.step_mut(id)?;
        step.status = StepStatus::Awaiting;
        self.status = PlanStatus::Awaiting;
        Ok(())
    }

    /// 用户确认某一步的命令；返回审批哈希，命令被编辑时哈希随之变化。
    /// 审批时重新校验命令：被硬拒绝或非法的命令不会获得审批哈希。
    pub fn approve(&mut self, id: &str, command: &str) -> Result<String, AgentError> {
        if !matches!(
            self.status,
            PlanStatus::Draft | PlanStatus::Running | PlanStatus::Awaiting | PlanStatus::Paused
        ) {
            return Err(AgentError::Config(format!(
                "计划状态「{}」不能审批",
                self.status.label()
            )));
        }
        let command = command.trim();
        if command.is_empty() {
            return Err(AgentError::Json("命令为空".into()));
        }
        if command.len() > MAX_COMMAND_LEN {
            return Err(AgentError::Json(format!("命令超过 {MAX_COMMAND_LEN} 字节")));
        }
        let risk = match assess(command) {
            RiskDecision::Allow { level, .. } => level,
            RiskDecision::Deny { reason } => return Err(AgentError::Denied(reason)),
        };
        let hash = command_hash(command);
        let step = self.step_mut(id)?;
        step.command = command.to_string();
        step.risk = risk;
        step.approved_hash = Some(hash.clone());
        step.status = StepStatus::Pending;
        step.exit_code = None;
        step.duration_ms = 0;
        self.status = PlanStatus::Running;
        Ok(hash)
    }

    pub fn is_approved(&self, step: &PlanStep) -> bool {
        step.approved_hash.as_deref() == Some(command_hash(&step.command).as_str())
    }

    pub fn stop(&mut self) {
        if !matches!(
            self.status,
            PlanStatus::Draft | PlanStatus::Running | PlanStatus::Awaiting | PlanStatus::Paused
        ) {
            return;
        }
        for step in &mut self.steps {
            match step.status {
                StepStatus::Running => step.status = StepStatus::Interrupted,
                StepStatus::Awaiting => step.status = StepStatus::Pending,
                _ => {}
            }
        }
        self.status = PlanStatus::Stopped;
    }

    pub fn complete(&mut self) {
        if self.status == PlanStatus::Running {
            self.status = PlanStatus::Done;
        }
    }
}

pub fn command_hash(command: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(command.as_bytes());
    hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn new_plan_id() -> String {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0);
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    format!("plan-{millis}-{seq}")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn draft() -> PlanDraft {
        PlanDraft {
            title: "只读巡检".into(),
            scope: "主机状态".into(),
            estimate: "2 步".into(),
            assumptions: vec!["只读".into()],
            steps: vec![
                StepDraft {
                    title: "检查磁盘".into(),
                    command: "df -h /".into(),
                    risk_hint: Some("read".into()),
                    why: "确认容量".into(),
                    impact: String::new(),
                },
                StepDraft {
                    title: "检查服务".into(),
                    command: "systemctl --failed --no-legend".into(),
                    risk_hint: Some("read".into()),
                    why: "排除失败服务".into(),
                    impact: String::new(),
                },
            ],
        }
    }

    #[test]
    fn builds_plan_with_authoritative_risk() {
        let plan = Plan::from_draft(draft(), "巡检", "prod-web-01").unwrap();
        assert_eq!(plan.status, PlanStatus::Draft);
        assert_eq!(plan.steps.len(), 2);
        assert_eq!(plan.steps[0].risk, RiskLevel::Read);
        assert_eq!(plan.steps[0].id, "s1");
    }

    #[test]
    fn rejects_denied_command() {
        let mut input = draft();
        input.steps[0].command = "rm -rf /".into();
        match Plan::from_draft(input, "删除", "prod-web-01") {
            Err(AgentError::Denied(reason)) => assert!(reason.contains("根目录")),
            other => panic!("expected Denied, got {other:?}"),
        }
    }

    #[test]
    fn rejects_empty_or_oversized_plan() {
        let mut input = draft();
        input.steps.clear();
        assert!(matches!(
            Plan::from_draft(input, "x", "h"),
            Err(AgentError::Json(_))
        ));

        let mut input = draft();
        input.steps = (0..21)
            .map(|i| StepDraft {
                title: format!("step {i}"),
                command: "df -h /".into(),
                risk_hint: None,
                why: String::new(),
                impact: String::new(),
            })
            .collect();
        assert!(matches!(
            Plan::from_draft(input, "x", "h"),
            Err(AgentError::Json(_))
        ));
    }

    #[test]
    fn approval_binds_exact_command_hash() {
        let mut plan = Plan::from_draft(draft(), "巡检", "prod-web-01").unwrap();
        plan.start().unwrap();
        assert_eq!(plan.status, PlanStatus::Running);

        let hash = plan.approve("s1", "df -h /").unwrap();
        let step = plan.step("s1").unwrap();
        assert!(plan.is_approved(step));
        assert_eq!(hash, command_hash("df -h /"));
        assert_eq!(step.status, StepStatus::Pending);

        let changed = plan.approve("s1", "df -h /var").unwrap();
        assert_ne!(hash, changed);
        assert!(plan.is_approved(plan.step("s1").unwrap()));
    }

    #[test]
    fn failure_moves_plan_to_deviation_and_stop_interrupts() {
        let mut plan = Plan::from_draft(draft(), "巡检", "prod-web-01").unwrap();
        plan.start().unwrap();
        plan.mark_running("s1").unwrap();
        plan.mark_failed("s1", Some(1), 120).unwrap();
        assert_eq!(plan.status, PlanStatus::Deviation);
        assert_eq!(plan.step("s1").unwrap().status, StepStatus::Failed);

        let mut plan = Plan::from_draft(draft(), "巡检", "prod-web-01").unwrap();
        plan.start().unwrap();
        plan.mark_running("s1").unwrap();
        plan.stop();
        assert_eq!(plan.status, PlanStatus::Stopped);
        assert_eq!(plan.step("s1").unwrap().status, StepStatus::Interrupted);
    }

    #[test]
    fn awaiting_and_restart_normalization() {
        let mut plan = Plan::from_draft(draft(), "巡检", "prod-web-01").unwrap();
        plan.start().unwrap();
        plan.mark_running("s1").unwrap();
        plan.mark_awaiting("s2").unwrap();
        assert_eq!(plan.status, PlanStatus::Awaiting);
        assert_eq!(plan.step("s2").unwrap().status, StepStatus::Awaiting);

        plan.normalize_for_restart();
        assert_eq!(plan.status, PlanStatus::Paused);
        assert_eq!(plan.step("s1").unwrap().status, StepStatus::Interrupted);
        assert_eq!(plan.step("s2").unwrap().status, StepStatus::Pending);
    }

    #[test]
    fn approve_rejects_denied_and_invalid_commands() {
        let mut plan = Plan::from_draft(draft(), "巡检", "prod-web-01").unwrap();
        assert!(matches!(
            plan.approve("s1", "rm -rf /"),
            Err(AgentError::Denied(_))
        ));
        assert!(plan.step("s1").unwrap().approved_hash.is_none());

        assert!(matches!(
            plan.approve("s1", "   "),
            Err(AgentError::Json(_))
        ));
        let oversized = "a".repeat(MAX_COMMAND_LEN + 1);
        assert!(matches!(
            plan.approve("s1", &oversized),
            Err(AgentError::Json(_))
        ));
        assert!(plan.step("s1").unwrap().approved_hash.is_none());
    }

    #[test]
    fn editing_command_invalidates_approval() {
        let mut plan = Plan::from_draft(draft(), "巡检", "prod-web-01").unwrap();
        plan.approve("s1", "df -h /").unwrap();
        assert!(plan.is_approved(plan.step("s1").unwrap()));

        plan.steps[0].command = "df -h /var".into();
        assert!(!plan.is_approved(plan.step("s1").unwrap()));

        plan.approve("s1", "df -h /var").unwrap();
        assert!(plan.is_approved(plan.step("s1").unwrap()));
    }

    #[test]
    fn approve_recomputes_risk() {
        let mut input = draft();
        input.steps[0].command = "systemctl restart nginx".into();
        let mut plan = Plan::from_draft(input, "重启", "prod-web-01").unwrap();
        assert_eq!(plan.step("s1").unwrap().risk, RiskLevel::Write);

        plan.approve("s1", "echo hi").unwrap();
        assert_eq!(plan.step("s1").unwrap().risk, RiskLevel::Read);

        plan.approve("s1", "systemctl restart nginx").unwrap();
        assert_eq!(plan.step("s1").unwrap().risk, RiskLevel::Write);
    }

    #[test]
    fn approve_clears_previous_run_data() {
        let mut plan = Plan::from_draft(draft(), "巡检", "prod-web-01").unwrap();
        plan.steps[0].exit_code = Some(1);
        plan.steps[0].duration_ms = 9;

        plan.approve("s1", "df -h /").unwrap();
        let step = plan.step("s1").unwrap();
        assert_eq!(step.exit_code, None);
        assert_eq!(step.duration_ms, 0);
    }

    #[test]
    fn approve_rejected_on_terminal_state() {
        let mut plan = Plan::from_draft(draft(), "巡检", "prod-web-01").unwrap();
        plan.start().unwrap();
        plan.stop();
        assert_eq!(plan.status, PlanStatus::Stopped);

        assert!(matches!(
            plan.approve("s1", "df -h /"),
            Err(AgentError::Config(_))
        ));
        assert_eq!(plan.status, PlanStatus::Stopped);
    }

    #[test]
    fn terminal_states_are_not_overwritten() {
        let mut plan = Plan::from_draft(draft(), "巡检", "prod-web-01").unwrap();
        plan.start().unwrap();
        plan.complete();
        assert_eq!(plan.status, PlanStatus::Done);
        plan.stop();
        assert_eq!(plan.status, PlanStatus::Done);

        let mut plan = Plan::from_draft(draft(), "巡检", "prod-web-01").unwrap();
        plan.start().unwrap();
        plan.stop();
        assert_eq!(plan.next_pending_id(), None);
    }

    #[test]
    fn mark_running_unknown_id_keeps_status() {
        let mut plan = Plan::from_draft(draft(), "巡检", "prod-web-01").unwrap();
        assert!(matches!(
            plan.mark_running("s9"),
            Err(AgentError::Config(_))
        ));
        assert_eq!(plan.status, PlanStatus::Draft);
    }

    #[test]
    fn start_error_uses_chinese_status() {
        let mut plan = Plan::from_draft(draft(), "巡检", "prod-web-01").unwrap();
        plan.start().unwrap();
        let message = plan.start().unwrap_err().to_string();
        assert!(message.contains("运行中"));
        assert!(!message.contains("Running"));
    }

    #[test]
    fn plan_ids_are_unique() {
        let first = Plan::from_draft(draft(), "巡检", "prod-web-01").unwrap();
        let second = Plan::from_draft(draft(), "巡检", "prod-web-01").unwrap();
        assert_ne!(first.id, second.id);
    }
}
