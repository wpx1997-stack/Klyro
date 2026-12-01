use rusqlite::{params, OptionalExtension, Row};

use crate::agent::models::{AgentMessage, AgentRole};
use crate::db::now_rfc3339;
use crate::error::StoreError;
use crate::Store;

const COLUMNS: &str = "id, session_id, seq, role, content, payload, created_at";

impl Store {
    /// 追加一条消息，`seq` 在事务内取当前最大值 + 1，并同步刷新会话的 `updated_at`。
    pub fn append_agent_message(
        &mut self,
        id: &str,
        session_id: &str,
        role: AgentRole,
        content: &str,
        payload: Option<&str>,
    ) -> Result<AgentMessage, StoreError> {
        if content.trim().is_empty() && payload.is_none() {
            return Err(StoreError::InvalidInput("消息内容不能为空".into()));
        }
        if let Some(payload) = payload {
            serde_json::from_str::<serde_json::Value>(payload)
                .map_err(|_| StoreError::InvalidInput("消息 payload 必须是合法 JSON".into()))?;
        }

        let exists: Option<i64> = self
            .conn
            .query_row(
                "SELECT 1 FROM agent_sessions WHERE id = ?1",
                params![session_id],
                |row| row.get(0),
            )
            .optional()?;
        if exists.is_none() {
            return Err(StoreError::NotFound);
        }

        let tx = self.conn.transaction()?;
        let seq: i64 = tx.query_row(
            "SELECT COALESCE(MAX(seq), 0) + 1 FROM agent_messages WHERE session_id = ?1",
            params![session_id],
            |row| row.get(0),
        )?;
        let now = now_rfc3339();
        tx.execute(
            "INSERT INTO agent_messages \
             (id, session_id, seq, role, content, payload, created_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![id, session_id, seq, role.as_str(), content, payload, now],
        )?;
        tx.execute(
            "UPDATE agent_sessions SET updated_at = ?1 WHERE id = ?2",
            params![now, session_id],
        )?;
        tx.commit()?;

        Ok(AgentMessage {
            id: id.to_string(),
            session_id: session_id.to_string(),
            seq,
            role,
            content: content.to_string(),
            payload: payload.map(str::to_string),
            created_at: now,
        })
    }

    /// 按 `seq` 升序读取一个会话的全部消息。
    pub fn list_agent_messages(&self, session_id: &str) -> Result<Vec<AgentMessage>, StoreError> {
        let mut stmt = self.conn.prepare(&format!(
            "SELECT {COLUMNS} FROM agent_messages WHERE session_id = ?1 ORDER BY seq"
        ))?;
        let rows = stmt.query_map(params![session_id], row_to_message)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }
}

fn row_to_message(row: &Row<'_>) -> rusqlite::Result<AgentMessage> {
    Ok(AgentMessage {
        id: row.get(0)?,
        session_id: row.get(1)?,
        seq: row.get(2)?,
        role: AgentRole::from_db(&row.get::<_, String>(3)?),
        content: row.get(4)?,
        payload: row.get(5)?,
        created_at: row.get(6)?,
    })
}

#[cfg(test)]
mod tests {
    use crate::agent::models::AgentRole;
    use crate::models::AgentMode;
    use crate::{Store, StoreError};

    fn session(store: &mut Store) {
        store
            .create_agent_session("s-1", "巡检", AgentMode::Auto, None)
            .unwrap();
    }

    #[test]
    fn messages_get_increasing_sequence_numbers() {
        let mut store = Store::open_in_memory().unwrap();
        session(&mut store);

        let first = store
            .append_agent_message("m-1", "s-1", AgentRole::User, "检查磁盘", None)
            .unwrap();
        let second = store
            .append_agent_message(
                "m-2",
                "s-1",
                AgentRole::Assistant,
                "",
                Some(r#"{"kind":"plan","steps":[]}"#),
            )
            .unwrap();

        assert_eq!(first.seq, 1);
        assert_eq!(second.seq, 2);
        assert_eq!(second.payload.as_deref(), Some(r#"{"kind":"plan","steps":[]}"#));

        let all = store.list_agent_messages("s-1").unwrap();
        assert_eq!(all.len(), 2);
        assert_eq!(all[0].role, AgentRole::User);
        assert_eq!(all[1].role, AgentRole::Assistant);
    }

    #[test]
    fn sequence_is_per_session() {
        let mut store = Store::open_in_memory().unwrap();
        session(&mut store);
        store
            .create_agent_session("s-2", "另一个", AgentMode::Auto, None)
            .unwrap();

        store
            .append_agent_message("m-1", "s-1", AgentRole::User, "a", None)
            .unwrap();
        let other = store
            .append_agent_message("m-2", "s-2", AgentRole::User, "b", None)
            .unwrap();

        assert_eq!(other.seq, 1);
    }

    #[test]
    fn appending_a_message_touches_the_session() {
        let mut store = Store::open_in_memory().unwrap();
        session(&mut store);
        store
            .create_agent_session("s-2", "较新", AgentMode::Auto, None)
            .unwrap();
        let before = store.list_agent_sessions().unwrap();
        assert_eq!(before[0].id, "s-2");

        // Pin s-2 in the past so the touch assertion does not depend on clock
        // granularity.
        store
            .conn
            .execute(
                "UPDATE agent_sessions SET updated_at = '2000-01-01T00:00:00.000Z' \
                 WHERE id = 's-2'",
                [],
            )
            .unwrap();

        store
            .append_agent_message("m-1", "s-1", AgentRole::User, "hi", None)
            .unwrap();

        let after = store.list_agent_sessions().unwrap();
        assert_eq!(after[0].id, "s-1");
    }

    #[test]
    fn rejects_invalid_messages_and_unknown_sessions() {
        let mut store = Store::open_in_memory().unwrap();
        session(&mut store);

        assert!(matches!(
            store.append_agent_message("m-1", "s-1", AgentRole::User, "  ", None),
            Err(StoreError::InvalidInput(_))
        ));
        assert!(matches!(
            store.append_agent_message(
                "m-2",
                "s-1",
                AgentRole::Assistant,
                "x",
                Some("{bad json"),
            ),
            Err(StoreError::InvalidInput(_))
        ));
        assert!(matches!(
            store.append_agent_message("m-3", "missing", AgentRole::User, "x", None),
            Err(StoreError::NotFound)
        ));
    }
}
