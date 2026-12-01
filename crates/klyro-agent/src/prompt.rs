use crate::error::AgentError;
use crate::plan::PlanDraft;
use crate::provider::ChatMessage;

#[derive(Debug, Clone)]
pub struct SessionContext {
    pub host: String,
    pub user: String,
    pub os: String,
    pub cwd: String,
}

pub const PLAN_SYSTEM_PROMPT: &str = r#"你是 Klyro 的运维 Agent，负责把用户目标转换成可在远端执行的命令计划。
只输出一个 JSON 对象，不要输出 Markdown 代码块、解释或前后缀。

硬性要求：
1. steps 数量 1 到 20；每个 step 的 command 必须是非交互式、可一次执行完的命令。
2. 不使用需要输入密码或交互的命令（sudo、vim、top、read 等）。
3. 优先使用只读命令；必须写入时，在 impact 中说明影响。
4. 使用绝对路径；需要工作目录时在命令中 cd 到明确路径。
5. 不要编造命令输出，不要声称已经执行。
6. risk_hint 只能是 "read"、"write" 或 "high"，最终风险由本地策略重新判定。

JSON 结构：
{
  "title": "任务标题",
  "scope": "范围",
  "estimate": "步骤数或工作量",
  "assumptions": ["假设"],
  "steps": [
    {
      "title": "步骤标题",
      "command": "shell 命令",
      "risk_hint": "read|write|high",
      "why": "为什么做这一步",
      "impact": "影响；只读可为空"
    }
  ]
}"#;

pub fn build_plan_messages(intent: &str, context: &SessionContext) -> Vec<ChatMessage> {
    let user = format!(
        "主机：{host}\n登录用户：{user}\n系统：{os}\n当前目录：{cwd}\n\n用户目标：{intent}\n\n请生成命令计划 JSON。",
        host = context.host,
        user = context.user,
        os = context.os,
        cwd = context.cwd,
        intent = intent,
    );
    vec![
        ChatMessage::system(PLAN_SYSTEM_PROMPT),
        ChatMessage::user(user),
    ]
}

/// 从模型输出中提取并解析计划 JSON；允许 ```json 代码块，但拒绝无 JSON 的文本。
pub fn parse_plan_json(raw: &str) -> Result<PlanDraft, AgentError> {
    let trimmed = raw.trim();
    let without_fence = trimmed
        .strip_prefix("```json")
        .or_else(|| trimmed.strip_prefix("```"))
        .unwrap_or(trimmed);
    let without_fence = without_fence
        .strip_suffix("```")
        .unwrap_or(without_fence)
        .trim();

    let start = without_fence
        .find('{')
        .ok_or_else(|| AgentError::Json("模型输出中没有 JSON 对象".into()))?;
    let end = without_fence
        .rfind('}')
        .ok_or_else(|| AgentError::Json("模型输出中没有完整 JSON 对象".into()))?;
    if end < start {
        return Err(AgentError::Json("模型输出中的 JSON 对象不完整".into()));
    }
    serde_json::from_str(&without_fence[start..=end])
        .map_err(|error| AgentError::Json(format!("计划 JSON 解析失败：{error}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_plain_and_fenced_json() {
        let plain = r#"{"title":"巡检","steps":[{"title":"磁盘","command":"df -h /"}]}"#;
        assert_eq!(parse_plan_json(plain).unwrap().title, "巡检");

        let fenced = "```json\n{\"title\":\"巡检\",\"steps\":[{\"title\":\"磁盘\",\"command\":\"df -h /\"}]}\n```";
        assert_eq!(parse_plan_json(fenced).unwrap().steps.len(), 1);
    }

    #[test]
    fn rejects_text_without_json() {
        assert!(matches!(
            parse_plan_json("我不知道"),
            Err(AgentError::Json(_))
        ));
    }

    #[test]
    fn prompt_contains_session_context() {
        let context = SessionContext {
            host: "prod-web-01".into(),
            user: "deploy".into(),
            os: "Ubuntu 22.04".into(),
            cwd: "/srv/app".into(),
        };
        let messages = build_plan_messages("检查磁盘", &context);
        let text = messages
            .iter()
            .map(|message| message.content.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        assert!(text.contains("prod-web-01"));
        assert!(text.contains("deploy"));
        assert!(text.contains("Ubuntu 22.04"));
        assert!(text.contains("/srv/app"));
        assert!(text.contains("检查磁盘"));
    }
}
