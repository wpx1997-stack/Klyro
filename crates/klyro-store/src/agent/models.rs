//! Agent 持久化模型。字段与 `005_agent.sql` 一一对应。

use serde::{Deserialize, Serialize};

use crate::models::AgentMode;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentRole {
    User,
    Assistant,
    System,
}

impl AgentRole {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            AgentRole::User => "user",
            AgentRole::Assistant => "assistant",
            AgentRole::System => "system",
        }
    }

    pub(crate) fn from_db(value: &str) -> AgentRole {
        match value {
            "user" => AgentRole::User,
            "system" => AgentRole::System,
            _ => AgentRole::Assistant,
        }
    }
}

/// 步骤风险档位。数据库未知值按最高风险处理。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentRisk {
    Read,
    Write,
    High,
}

impl AgentRisk {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            AgentRisk::Read => "read",
            AgentRisk::Write => "write",
            AgentRisk::High => "high",
        }
    }

    pub(crate) fn from_db(value: &str) -> AgentRisk {
        match value {
            "read" => AgentRisk::Read,
            "write" => AgentRisk::Write,
            _ => AgentRisk::High,
        }
    }
}

/// 一次运行的状态，沿用设计 §7.1 的计划状态集合。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentRunStatus {
    Draft,
    Running,
    Awaiting,
    Deviation,
    Paused,
    Done,
    Stopped,
}

impl AgentRunStatus {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            AgentRunStatus::Draft => "draft",
            AgentRunStatus::Running => "running",
            AgentRunStatus::Awaiting => "awaiting",
            AgentRunStatus::Deviation => "deviation",
            AgentRunStatus::Paused => "paused",
            AgentRunStatus::Done => "done",
            AgentRunStatus::Stopped => "stopped",
        }
    }

    pub(crate) fn from_db(value: &str) -> AgentRunStatus {
        match value {
            "draft" => AgentRunStatus::Draft,
            "running" => AgentRunStatus::Running,
            "awaiting" => AgentRunStatus::Awaiting,
            "deviation" => AgentRunStatus::Deviation,
            "done" => AgentRunStatus::Done,
            "stopped" => AgentRunStatus::Stopped,
            // 未知状态不能伪装成可继续运行。
            _ => AgentRunStatus::Paused,
        }
    }

    pub(crate) fn is_finished(self) -> bool {
        matches!(self, AgentRunStatus::Done | AgentRunStatus::Stopped)
    }
}

/// 单个步骤的状态。数据库未知值按 `interrupted` 处理，避免重启后被自动执行。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentStepStatus {
    Pending,
    Running,
    Awaiting,
    Done,
    Failed,
    Skipped,
    Interrupted,
}

impl AgentStepStatus {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            AgentStepStatus::Pending => "pending",
            AgentStepStatus::Running => "running",
            AgentStepStatus::Awaiting => "awaiting",
            AgentStepStatus::Done => "done",
            AgentStepStatus::Failed => "failed",
            AgentStepStatus::Skipped => "skipped",
            AgentStepStatus::Interrupted => "interrupted",
        }
    }

    pub(crate) fn from_db(value: &str) -> AgentStepStatus {
        match value {
            "pending" => AgentStepStatus::Pending,
            "running" => AgentStepStatus::Running,
            "awaiting" => AgentStepStatus::Awaiting,
            "done" => AgentStepStatus::Done,
            "failed" => AgentStepStatus::Failed,
            "skipped" => AgentStepStatus::Skipped,
            _ => AgentStepStatus::Interrupted,
        }
    }

    pub(crate) fn is_terminal(self) -> bool {
        matches!(
            self,
            AgentStepStatus::Done
                | AgentStepStatus::Failed
                | AgentStepStatus::Skipped
                | AgentStepStatus::Interrupted
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSession {
    pub id: String,
    pub title: String,
    pub chat_mode: AgentMode,
    pub terminal_session_id: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentMessage {
    pub id: String,
    pub session_id: String,
    pub seq: i64,
    pub role: AgentRole,
    pub content: String,
    /// 计划 / 偏差 / 结论 JSON；普通文本消息为 `None`。
    pub payload: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRun {
    pub id: String,
    pub session_id: String,
    pub title: String,
    pub intent: String,
    pub host: String,
    pub status: AgentRunStatus,
    pub started_at: String,
    pub ended_at: Option<String>,
    pub summary: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRunStep {
    pub id: String,
    pub run_id: String,
    pub seq: i64,
    pub title: String,
    pub command: String,
    pub risk: AgentRisk,
    pub status: AgentStepStatus,
    pub started_at: Option<String>,
    pub ended_at: Option<String>,
    pub exit_code: Option<i64>,
    pub output_excerpt: Option<String>,
    pub approval_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRunEvent {
    pub id: i64,
    pub run_id: String,
    pub seq: i64,
    pub at: String,
    #[serde(rename = "type")]
    pub event_type: String,
    /// JSON 字符串；仓储层校验其合法性。
    pub payload: String,
}
