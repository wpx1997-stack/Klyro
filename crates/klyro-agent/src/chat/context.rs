use crate::provider::ChatMessage;

/// Metadata about the SSH session an Agent conversation is bound to.
///
/// This is context only: M2 never executes commands, so the model must not
/// treat it as evidence that anything has run on the host.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatContext {
    pub host: String,
    pub user: String,
    pub cwd: String,
}

pub const REPLY_BUDGET: usize = 24_000;
const MIN_HISTORY_BUDGET: usize = 512;
const MIN_CURRENT_BUDGET: usize = 256;

pub const REPLY_SYSTEM_PROMPT: &str = r#"你是 Klyro 的 SSH 运维助手。你只能提供解释、排查建议和操作建议，当前版本不能执行命令。
规则：
1. 不声称已经执行、查看或修改了远端状态；没有命令输出就不要编造输出。
2. 需要远端数据时，说明用户可以在终端手动运行什么命令，以及如何解读结果。
3. 回答简洁，先给结论，再给依据或步骤；使用用户提问的语言。
4. 不索取密码、私钥或与问题无关的敏感信息。"#;

pub fn estimate_tokens(text: &str) -> usize {
    let mut cjk = 0usize;
    let mut other = 0usize;
    for ch in text.chars() {
        if is_cjk(ch) {
            cjk += 1;
        } else {
            other += 1;
        }
    }
    (cjk as f64 / 1.5 + other as f64 / 4.0).ceil() as usize
}

fn is_cjk(ch: char) -> bool {
    matches!(
        ch as u32,
        0x4E00..=0x9FFF | 0x3400..=0x4DBF | 0x3000..=0x303F | 0xFF00..=0xFFEF
    )
}

fn context_message(context: Option<&ChatContext>) -> Option<ChatMessage> {
    context.map(|context| {
        ChatMessage::system(format!(
            "当前 SSH 会话：{}@{}，目录 {}。元数据仅供理解问题，不代表命令已执行。",
            context.user, context.host, context.cwd
        ))
    })
}

pub fn reply_messages(
    history: &[ChatMessage],
    user_input: &str,
    context: Option<&ChatContext>,
    budget: usize,
) -> Vec<ChatMessage> {
    let mut out = vec![ChatMessage::system(REPLY_SYSTEM_PROMPT)];
    let mut used = estimate_tokens(REPLY_SYSTEM_PROMPT);
    if let Some(message) = context_message(context) {
        used += estimate_tokens(&message.content);
        out.push(message);
    }

    let current = truncate_to_budget(user_input, budget.saturating_sub(used));
    used += estimate_tokens(&current);

    let mut picked = Vec::new();
    for message in history.iter().rev() {
        if message.content.trim().is_empty() {
            continue;
        }
        let cost = estimate_tokens(&message.content);
        if used + cost + MIN_HISTORY_BUDGET > budget {
            break;
        }
        used += cost;
        picked.push(message.clone());
    }
    picked.reverse();
    out.extend(picked);
    out.push(ChatMessage::user(current));
    out
}

fn truncate_to_budget(text: &str, max_tokens: usize) -> String {
    let max_tokens = max_tokens.max(MIN_CURRENT_BUDGET);
    if estimate_tokens(text) <= max_tokens {
        return text.to_string();
    }
    // CJK is roughly 1.5 chars/token; 1.2 is deliberately conservative so a
    // truncated message does not exceed the budget it was given.
    let max_chars = (max_tokens as f64 * 1.2) as usize;
    let mut truncated = text.chars().take(max_chars).collect::<String>();
    truncated.push_str("…（已截断）");
    truncated
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chat::intent::classify_messages;

    #[test]
    fn estimates_cjk_and_ascii_differently() {
        assert_eq!(estimate_tokens("abcd"), 1);
        assert_eq!(estimate_tokens("你好"), 2);
        assert_eq!(estimate_tokens("a你"), 1);
    }

    #[test]
    fn reply_messages_keep_system_current_and_newest_history() {
        let history = vec![
            ChatMessage::user("旧问题"),
            ChatMessage::assistant("旧回答"),
            ChatMessage::user("新问题"),
            ChatMessage::assistant("新回答"),
        ];
        let messages = reply_messages(
            &history,
            "当前问题",
            Some(&ChatContext {
                host: "h".into(),
                user: "u".into(),
                cwd: "/".into(),
            }),
            24_000,
        );
        let text = messages
            .iter()
            .map(|message| message.content.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        assert!(text.contains("当前问题"));
        assert!(text.contains("新回答"));
        assert!(text.contains("旧问题"));
        assert_eq!(messages.last().unwrap().role, "user");
        assert_eq!(messages[0].role, "system");
    }

    #[test]
    fn budget_drops_oldest_messages_first() {
        let long = "x".repeat(4_000);
        let history = vec![
            ChatMessage::user(&long),
            ChatMessage::assistant(&long),
            ChatMessage::user(&long),
            ChatMessage::assistant(&long),
        ];
        let messages = reply_messages(&history, "当前", None, 1_500);
        let text = messages
            .iter()
            .map(|message| message.content.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        assert!(text.contains("当前"));
        assert!(!messages.iter().any(|message| message.content == long));
    }

    #[test]
    fn oversized_current_message_is_truncated_not_dropped() {
        let huge = "你".repeat(30_000);
        let messages = reply_messages(&[], &huge, None, 1_000);
        let last = messages.last().unwrap();
        assert!(last.content.ends_with("…（已截断）"));
        assert!(last.content.chars().count() < 30_000);
    }

    #[test]
    fn classify_view_is_capped_to_recent_history() {
        let history = (0..20)
            .map(|index| ChatMessage::user(format!("m{index}")))
            .collect::<Vec<_>>();
        let messages = classify_messages(&history, "现在", None);
        assert!(!messages.iter().any(|message| message.content == "m0"));
        assert!(messages.iter().any(|message| message.content == "m19"));
    }
}
