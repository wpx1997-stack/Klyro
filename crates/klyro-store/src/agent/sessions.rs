use rusqlite::{params, OptionalExtension, Row};

use crate::agent::models::AgentSession;
use crate::db::now_rfc3339;
use crate::error::StoreError;
use crate::models::AgentMode;
use crate::Store;

const COLUMNS: &str = "id, title, chat_mode, terminal_session_id, created_at, updated_at";

impl Store {
    /// 创建 Agent 会话；标题去空白后不能为空。
    pub fn create_agent_session(
        &mut self,
        id: &str,
        title: &str,
        chat_mode: AgentMode,
        terminal_session_id: Option<&str>,
    ) -> Result<AgentSession, StoreError> {
        let title = validated_title(title)?;
        let terminal_session_id = terminal_session_id
            .map(str::trim)
            .filter(|value| !value.is_empty());
        let now = now_rfc3339();
        self.conn.execute(
            "INSERT INTO agent_sessions \
             (id, title, chat_mode, terminal_session_id, created_at, updated_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
            params![id, title, chat_mode.as_str(), terminal_session_id, now],
        )?;
        self.get_agent_session(id)
    }

    /// 按最近更新时间倒序列出全部 Agent 会话。
    pub fn list_agent_sessions(&self) -> Result<Vec<AgentSession>, StoreError> {
        let mut stmt = self.conn.prepare(&format!(
            "SELECT {COLUMNS} FROM agent_sessions ORDER BY updated_at DESC, id DESC"
        ))?;
        let rows = stmt.query_map([], row_to_session)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn get_agent_session(&self, id: &str) -> Result<AgentSession, StoreError> {
        self.conn
            .query_row(
                &format!("SELECT {COLUMNS} FROM agent_sessions WHERE id = ?1"),
                params![id],
                row_to_session,
            )
            .optional()?
            .ok_or(StoreError::NotFound)
    }

    pub fn rename_agent_session(
        &mut self,
        id: &str,
        title: &str,
    ) -> Result<AgentSession, StoreError> {
        let title = validated_title(title)?;
        let now = now_rfc3339();
        let affected = self.conn.execute(
            "UPDATE agent_sessions SET title = ?1, updated_at = ?2 WHERE id = ?3",
            params![title, now, id],
        )?;
        if affected == 0 {
            return Err(StoreError::NotFound);
        }
        self.get_agent_session(id)
    }

    pub fn touch_agent_session(&mut self, id: &str) -> Result<(), StoreError> {
        let now = now_rfc3339();
        let affected = self.conn.execute(
            "UPDATE agent_sessions SET updated_at = ?1 WHERE id = ?2",
            params![now, id],
        )?;
        if affected == 0 {
            return Err(StoreError::NotFound);
        }
        Ok(())
    }

    pub fn set_agent_session_mode(
        &mut self,
        id: &str,
        mode: AgentMode,
    ) -> Result<(), StoreError> {
        let now = now_rfc3339();
        let affected = self.conn.execute(
            "UPDATE agent_sessions SET chat_mode = ?1, updated_at = ?2 WHERE id = ?3",
            params![mode.as_str(), now, id],
        )?;
        if affected == 0 {
            return Err(StoreError::NotFound);
        }
        Ok(())
    }

    /// 删除会话；消息、运行、步骤与事件由外键级联删除。
    pub fn delete_agent_session(&mut self, id: &str) -> Result<(), StoreError> {
        let affected = self
            .conn
            .execute("DELETE FROM agent_sessions WHERE id = ?1", params![id])?;
        if affected == 0 {
            return Err(StoreError::NotFound);
        }
        Ok(())
    }

    /// 只保留最近的 `keep` 个会话（按 `updated_at`），返回删除数量。
    pub fn prune_agent_sessions(&mut self, keep: usize) -> Result<usize, StoreError> {
        let affected = self.conn.execute(
            "DELETE FROM agent_sessions WHERE id NOT IN ( \
               SELECT id FROM agent_sessions ORDER BY updated_at DESC, id DESC LIMIT ?1 \
             )",
            params![keep as i64],
        )?;
        Ok(affected)
    }
}

fn validated_title(title: &str) -> Result<&str, StoreError> {
    let trimmed = title.trim();
    if trimmed.is_empty() {
        return Err(StoreError::InvalidInput("Agent 会话标题不能为空".into()));
    }
    if trimmed.chars().count() > 200 {
        return Err(StoreError::InvalidInput("Agent 会话标题过长".into()));
    }
    Ok(trimmed)
}

fn row_to_session(row: &Row<'_>) -> rusqlite::Result<AgentSession> {
    Ok(AgentSession {
        id: row.get(0)?,
        title: row.get(1)?,
        chat_mode: AgentMode::from_db(&row.get::<_, String>(2)?),
        terminal_session_id: row.get(3)?,
        created_at: row.get(4)?,
        updated_at: row.get(5)?,
    })
}

#[cfg(test)]
mod tests {
    use crate::models::AgentMode;
    use crate::{Store, StoreError};

    #[test]
    fn agent_session_crud_and_order() {
        let mut store = Store::open_in_memory().unwrap();
        let first = store
            .create_agent_session("s-1", " 巡检 ", AgentMode::Auto, None)
            .unwrap();
        assert_eq!(first.title, "巡检");
        assert_eq!(first.chat_mode, AgentMode::Auto);
        assert_eq!(first.terminal_session_id, None);

        let second = store
            .create_agent_session("s-2", "排查 502", AgentMode::Plan, Some(" t-1 "))
            .unwrap();
        assert_eq!(second.terminal_session_id.as_deref(), Some("t-1"));

        // Millisecond timestamps can tie inside one test; pin the older row so
        // the updated_at ordering assertion is deterministic.
        store
            .conn
            .execute(
                "UPDATE agent_sessions SET updated_at = '2000-01-01T00:00:00.000Z' \
                 WHERE id = 's-2'",
                [],
            )
            .unwrap();
        store.touch_agent_session("s-1").unwrap();
        let sessions = store.list_agent_sessions().unwrap();
        assert_eq!(sessions[0].id, "s-1");

        store.rename_agent_session("s-2", "排查 nginx").unwrap();
        assert_eq!(store.get_agent_session("s-2").unwrap().title, "排查 nginx");

        store
            .set_agent_session_mode("s-2", AgentMode::Flow)
            .unwrap();
        assert_eq!(
            store.get_agent_session("s-2").unwrap().chat_mode,
            AgentMode::Flow
        );
        assert!(matches!(
            store.set_agent_session_mode("missing", AgentMode::Plan),
            Err(StoreError::NotFound)
        ));

        store.delete_agent_session("s-2").unwrap();
        assert!(matches!(
            store.get_agent_session("s-2"),
            Err(StoreError::NotFound)
        ));
        assert!(matches!(
            store.delete_agent_session("s-2"),
            Err(StoreError::NotFound)
        ));
    }

    #[test]
    fn rejects_blank_or_oversized_titles() {
        let mut store = Store::open_in_memory().unwrap();
        assert!(matches!(
            store.create_agent_session("s-1", "   ", AgentMode::Auto, None),
            Err(StoreError::InvalidInput(_))
        ));
        assert!(matches!(
            store.create_agent_session("s-2", &"长".repeat(201), AgentMode::Auto, None),
            Err(StoreError::InvalidInput(_))
        ));
        assert!(matches!(
            store.rename_agent_session("missing", ""),
            Err(StoreError::InvalidInput(_))
        ));
    }

    #[test]
    fn deleting_a_session_cascades_children() {
        let mut store = Store::open_in_memory().unwrap();
        store
            .create_agent_session("s-1", "巡检", AgentMode::Auto, None)
            .unwrap();
        store
            .conn
            .execute(
                "INSERT INTO agent_messages \
                 (id, session_id, seq, role, content, created_at) \
                 VALUES ('m-1', 's-1', 1, 'user', 'hi', 't')",
                [],
            )
            .unwrap();
        store
            .conn
            .execute(
                "INSERT INTO agent_runs \
                 (id, session_id, title, intent, host, status, started_at) \
                 VALUES ('r-1', 's-1', 't', 'i', 'h', 'running', 't')",
                [],
            )
            .unwrap();

        store.delete_agent_session("s-1").unwrap();

        let messages: i64 = store
            .conn
            .query_row("SELECT COUNT(*) FROM agent_messages", [], |row| row.get(0))
            .unwrap();
        let runs: i64 = store
            .conn
            .query_row("SELECT COUNT(*) FROM agent_runs", [], |row| row.get(0))
            .unwrap();
        assert_eq!(messages, 0);
        assert_eq!(runs, 0);
    }

    #[test]
    fn prune_keeps_the_most_recent_sessions() {
        let mut store = Store::open_in_memory().unwrap();
        for id in ["s-1", "s-2", "s-3"] {
            store
                .create_agent_session(id, id, AgentMode::Auto, None)
                .unwrap();
        }

        let removed = store.prune_agent_sessions(2).unwrap();

        assert_eq!(removed, 1);
        assert_eq!(store.list_agent_sessions().unwrap().len(), 2);
    }
}
