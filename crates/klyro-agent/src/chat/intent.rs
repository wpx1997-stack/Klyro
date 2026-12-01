use crate::chat::context::ChatContext;
use crate::error::AgentError;
use crate::provider::ChatMessage;
use serde_json::Value;

pub const CLASSIFY_SYSTEM_PROMPT: &str = r#"你是 Klyro 运维助手的意图分类器。只输出一个 JSON 对象，不要输出 Markdown。
判断用户最后一条消息的意图：
- "reply"：解释、查询知识、闲聊、询问用法、询问当前状态等可以直接用文字回答的内容。
- "task"：要求你在远端主机上执行操作或改变状态（重启服务、清理文件、安装软件等）。
- "clarify"：信息不足，无法判断用户要做什么；在 needs_more_info 中提出一个具体问题。
分类不执行任何命令，也不要假设命令已经执行。
输出：{"kind":"reply|task|clarify","needs_more_info":"仅 clarify 时填写"}"#;

const COMPACT_CHARS: usize = 2_000;
const HISTORY_LIMIT: usize = 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IntentKind {
    Reply,
    Task,
    Clarify,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IntentDecision {
    Reply,
    Task,
    Clarify(String),
}

fn compact(text: &str) -> String {
    if text.chars().count() <= COMPACT_CHARS {
        return text.to_string();
    }
    text.chars().take(COMPACT_CHARS).collect::<String>() + "…（已截断）"
}

fn compact_message(message: &ChatMessage) -> ChatMessage {
    ChatMessage {
        role: message.role.clone(),
        content: compact(&message.content),
    }
}

pub fn classify_messages(
    history: &[ChatMessage],
    user_input: &str,
    context: Option<&ChatContext>,
) -> Vec<ChatMessage> {
    let mut out = vec![ChatMessage::system(CLASSIFY_SYSTEM_PROMPT)];
    if let Some(context) = context {
        out.push(ChatMessage::system(format!(
            "当前 SSH 会话：{}@{}，目录 {}。这只是元数据，不代表命令已执行。",
            context.user, context.host, context.cwd
        )));
    }
    out.extend(
        history
            .iter()
            .rev()
            .take(HISTORY_LIMIT)
            .rev()
            .map(compact_message),
    );
    out.push(ChatMessage::user(compact(user_input)));
    out
}

/// Parses the classifier response.
///
/// Only format problems are represented here; transport/auth errors propagate
/// from the provider and are handled by the caller.
pub fn parse_intent(raw: &str) -> Result<IntentDecision, AgentError> {
    let trimmed = raw.trim();
    let body = trimmed
        .strip_prefix("```json")
        .or_else(|| trimmed.strip_prefix("```"))
        .unwrap_or(trimmed);
    let body = body.strip_suffix("```").unwrap_or(body).trim();
    let start = body
        .find('{')
        .ok_or_else(|| AgentError::Json("分类结果缺少 JSON".into()))?;
    let end = body
        .rfind('}')
        .ok_or_else(|| AgentError::Json("分类结果 JSON 不完整".into()))?;
    let value: Value = serde_json::from_str(&body[start..=end])
        .map_err(|error| AgentError::Json(format!("分类 JSON 解析失败：{error}")))?;
    match value.get("kind").and_then(Value::as_str) {
        Some("reply") => Ok(IntentDecision::Reply),
        Some("task") => Ok(IntentDecision::Task),
        Some("clarify") => {
            let question = value
                .get("needs_more_info")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|question| !question.is_empty())
                .ok_or_else(|| AgentError::Json("clarify 缺少 needs_more_info".into()))?;
            Ok(IntentDecision::Clarify(question.to_string()))
        }
        _ => Err(AgentError::Json("未知的意图 kind".into())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_each_supported_kind() {
        assert_eq!(
            parse_intent(r#"{"kind":"reply"}"#).unwrap(),
            IntentDecision::Reply
        );
        assert_eq!(
            parse_intent(r#"{"kind":"task"}"#).unwrap(),
            IntentDecision::Task
        );
        assert_eq!(
            parse_intent(r#"{"kind":"clarify","needs_more_info":"要检查哪台主机？"}"#).unwrap(),
            IntentDecision::Clarify("要检查哪台主机？".into())
        );
    }

    #[test]
    fn strips_code_fences_and_extra_text() {
        let raw = "```json\n{\"kind\":\"reply\"}\n```";
        assert_eq!(parse_intent(raw).unwrap(), IntentDecision::Reply);
        let raw = "分类结果：{\"kind\":\"task\"} 以上";
        assert_eq!(parse_intent(raw).unwrap(), IntentDecision::Task);
    }

    #[test]
    fn malformed_or_unknown_kind_is_a_classification_failure() {
        assert!(parse_intent("不是 JSON").is_err());
        assert!(parse_intent(r#"{"kind":"execute"}"#).is_err());
        assert!(parse_intent(r#"{"kind":"clarify"}"#).is_err());
    }

    #[test]
    fn classify_prompt_contains_state_and_recent_messages() {
        let messages = classify_messages(
            &[ChatMessage::user("上一轮问题")],
            "帮我看看磁盘",
            Some(&ChatContext {
                host: "web-01".into(),
                user: "deploy".into(),
                cwd: "/srv".into(),
            }),
        );
        let text = messages
            .iter()
            .map(|message| message.content.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        assert!(text.contains("web-01"));
        assert!(text.contains("上一轮问题"));
        assert!(text.contains("帮我看看磁盘"));
        assert!(text.contains("reply"));
        assert!(text.contains("clarify"));
        assert!(text.contains("task"));
    }
}
