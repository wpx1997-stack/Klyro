use rusqlite::{params, OptionalExtension, Row};

use crate::agent::models::AgentRunEvent;
use crate::db::now_rfc3339;
use crate::error::StoreError;
use crate::Store;

const MAX_PAYLOAD_BYTES: usize = 64 * 1024;

impl Store {
    /// 追加一条运行事件；`seq` 在事务内递增，`payload` 必须是合法 JSON。
    pub fn append_agent_run_event(
        &mut self,
        run_id: &str,
        event_type: &str,
        payload: &str,
    ) -> Result<AgentRunEvent, StoreError> {
        let event_type = event_type.trim();
        if event_type.is_empty() {
            return Err(StoreError::InvalidInput("事件类型不能为空".into()));
        }
        if event_type.chars().count() > 64 {
            return Err(StoreError::InvalidInput("事件类型过长".into()));
        }
        if payload.len() > MAX_PAYLOAD_BYTES {
            return Err(StoreError::InvalidInput("事件 payload 超过 64 KiB".into()));
        }
        serde_json::from_str::<serde_json::Value>(payload)
            .map_err(|_| StoreError::InvalidInput("事件 payload 必须是合法 JSON".into()))?;

        let exists: Option<i64> = self
            .conn
            .query_row(
                "SELECT 1 FROM agent_runs WHERE id = ?1",
                params![run_id],
                |row| row.get(0),
            )
            .optional()?;
        if exists.is_none() {
            return Err(StoreError::NotFound);
        }

        let tx = self.conn.transaction()?;
        let seq: i64 = tx.query_row(
            "SELECT COALESCE(MAX(seq), 0) + 1 FROM agent_run_events WHERE run_id = ?1",
            params![run_id],
            |row| row.get(0),
        )?;
        let at = now_rfc3339();
        tx.execute(
            "INSERT INTO agent_run_events (run_id, seq, at, type, payload) \
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![run_id, seq, at, event_type, payload],
        )?;
        let id = tx.last_insert_rowid();
        tx.commit()?;

        Ok(AgentRunEvent {
            id,
            run_id: run_id.to_string(),
            seq,
            at,
            event_type: event_type.to_string(),
            payload: payload.to_string(),
        })
    }

    /// 按 `seq` 升序读取一次运行的全部事件。
    pub fn list_agent_run_events(&self, run_id: &str) -> Result<Vec<AgentRunEvent>, StoreError> {
        let mut stmt = self.conn.prepare(
            "SELECT id, run_id, seq, at, type, payload FROM agent_run_events \
             WHERE run_id = ?1 ORDER BY seq",
        )?;
        let rows = stmt.query_map(params![run_id], row_to_event)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }
}

fn row_to_event(row: &Row<'_>) -> rusqlite::Result<AgentRunEvent> {
    Ok(AgentRunEvent {
        id: row.get(0)?,
        run_id: row.get(1)?,
        seq: row.get(2)?,
        at: row.get(3)?,
        event_type: row.get(4)?,
        payload: row.get(5)?,
    })
}

#[cfg(test)]
mod tests {
    use crate::models::AgentMode;
    use crate::{Store, StoreError};

    fn run(store: &mut Store) {
        store
            .create_agent_session("s-1", "巡检", AgentMode::Auto, None)
            .unwrap();
        store
            .create_agent_run("r-1", "s-1", "巡检", "检查", "h")
            .unwrap();
    }

    #[test]
    fn events_get_increasing_sequence_numbers() {
        let mut store = Store::open_in_memory().unwrap();
        run(&mut store);

        let first = store
            .append_agent_run_event("r-1", "step_started", r#"{"stepId":"st-1"}"#)
            .unwrap();
        let second = store
            .append_agent_run_event("r-1", "step_finished", r#"{"stepId":"st-1"}"#)
            .unwrap();

        assert_eq!(first.seq, 1);
        assert_eq!(second.seq, 2);
        assert!(second.id > first.id);

        let all = store.list_agent_run_events("r-1").unwrap();
        assert_eq!(all.len(), 2);
        assert_eq!(all[1].event_type, "step_finished");
    }

    #[test]
    fn rejects_invalid_events_and_unknown_runs() {
        let mut store = Store::open_in_memory().unwrap();
        run(&mut store);

        assert!(matches!(
            store.append_agent_run_event("missing", "x", "{}"),
            Err(StoreError::NotFound)
        ));
        assert!(matches!(
            store.append_agent_run_event("r-1", " ", "{}"),
            Err(StoreError::InvalidInput(_))
        ));
        assert!(matches!(
            store.append_agent_run_event("r-1", "x", "{bad"),
            Err(StoreError::InvalidInput(_))
        ));
        let huge = format!(r#"{{"text":"{}"}}"#, "x".repeat(64 * 1024));
        assert!(matches!(
            store.append_agent_run_event("r-1", "x", &huge),
            Err(StoreError::InvalidInput(_))
        ));
    }

    #[test]
    fn deleting_a_run_cascades_steps_and_events() {
        let mut store = Store::open_in_memory().unwrap();
        run(&mut store);
        store
            .create_agent_step(
                "st-1",
                "r-1",
                "磁盘",
                "df -h",
                crate::agent::models::AgentRisk::Read,
            )
            .unwrap();
        store
            .append_agent_run_event("r-1", "step_started", "{}")
            .unwrap();

        store
            .conn
            .execute("DELETE FROM agent_runs WHERE id = 'r-1'", [])
            .unwrap();

        let steps: i64 = store
            .conn
            .query_row("SELECT COUNT(*) FROM agent_run_steps", [], |row| row.get(0))
            .unwrap();
        let events: i64 = store
            .conn
            .query_row("SELECT COUNT(*) FROM agent_run_events", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(steps, 0);
        assert_eq!(events, 0);
    }
}
