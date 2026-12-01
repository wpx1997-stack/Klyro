use rusqlite::{params, OptionalExtension, Row};

use crate::agent::models::{AgentRun, AgentRunStatus};
use crate::db::now_rfc3339;
use crate::error::StoreError;
use crate::Store;

const COLUMNS: &str = "id, session_id, title, intent, host, status, started_at, ended_at, summary";

impl Store {
    /// 创建一次运行，初始状态为 `running`。
    pub fn create_agent_run(
        &mut self,
        id: &str,
        session_id: &str,
        title: &str,
        intent: &str,
        host: &str,
    ) -> Result<AgentRun, StoreError> {
        let title = required("运行标题", title)?;
        let intent = required("运行意图", intent)?;
        let host = required("目标主机", host)?;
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

        let now = now_rfc3339();
        self.conn.execute(
            "INSERT INTO agent_runs \
             (id, session_id, title, intent, host, status, started_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                id,
                session_id,
                title,
                intent,
                host,
                AgentRunStatus::Running.as_str(),
                now
            ],
        )?;
        self.get_agent_run(id)
    }

    pub fn get_agent_run(&self, id: &str) -> Result<AgentRun, StoreError> {
        self.conn
            .query_row(
                &format!("SELECT {COLUMNS} FROM agent_runs WHERE id = ?1"),
                params![id],
                row_to_run,
            )
            .optional()?
            .ok_or(StoreError::NotFound)
    }

    /// 按开始时间倒序列出一个会话的运行。
    pub fn list_agent_runs(&self, session_id: &str) -> Result<Vec<AgentRun>, StoreError> {
        let mut stmt = self.conn.prepare(&format!(
            "SELECT {COLUMNS} FROM agent_runs WHERE session_id = ?1 \
             ORDER BY started_at DESC, id DESC"
        ))?;
        let rows = stmt.query_map(params![session_id], row_to_run)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// 结束一次运行。只接受 `done` / `stopped`，并写入结束时间与摘要。
    pub fn finish_agent_run(
        &mut self,
        id: &str,
        status: AgentRunStatus,
        summary: Option<&str>,
    ) -> Result<AgentRun, StoreError> {
        if !status.is_finished() {
            return Err(StoreError::InvalidInput(
                "结束状态必须是 done 或 stopped".into(),
            ));
        }
        let now = now_rfc3339();
        let affected = self.conn.execute(
            "UPDATE agent_runs SET status = ?1, ended_at = ?2, summary = ?3 WHERE id = ?4",
            params![status.as_str(), now, summary, id],
        )?;
        if affected == 0 {
            return Err(StoreError::NotFound);
        }
        self.get_agent_run(id)
    }

    /// 更新运行状态但不写结束时间（审批、偏差、暂停等中间态）。
    pub fn set_agent_run_status(
        &mut self,
        id: &str,
        status: AgentRunStatus,
    ) -> Result<AgentRun, StoreError> {
        let affected = self.conn.execute(
            "UPDATE agent_runs SET status = ?1 WHERE id = ?2",
            params![status.as_str(), id],
        )?;
        if affected == 0 {
            return Err(StoreError::NotFound);
        }
        self.get_agent_run(id)
    }

    /// 应用重启后的状态归位：运行 → paused，运行中步骤 → interrupted，
    /// 等待审批步骤 → pending。返回被归位的运行数量。
    pub fn recover_interrupted_agent_runs(&mut self) -> Result<usize, StoreError> {
        let tx = self.conn.transaction()?;
        tx.execute(
            "UPDATE agent_run_steps SET status = 'interrupted' WHERE status = 'running'",
            [],
        )?;
        tx.execute(
            "UPDATE agent_run_steps SET status = 'pending' WHERE status = 'awaiting'",
            [],
        )?;
        let runs = tx.execute(
            "UPDATE agent_runs SET status = 'paused' WHERE status IN ('running', 'awaiting')",
            [],
        )?;
        tx.commit()?;
        Ok(runs)
    }

    /// 只保留最近的 `keep` 次运行；步骤与事件由外键级联删除。
    pub fn prune_agent_runs(&mut self, keep: usize) -> Result<usize, StoreError> {
        let affected = self.conn.execute(
            "DELETE FROM agent_runs WHERE id NOT IN ( \
               SELECT id FROM agent_runs ORDER BY started_at DESC, id DESC LIMIT ?1 \
             )",
            params![keep as i64],
        )?;
        Ok(affected)
    }
}

fn required<'a>(label: &str, value: &'a str) -> Result<&'a str, StoreError> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(StoreError::InvalidInput(format!("{label}不能为空")));
    }
    Ok(trimmed)
}

fn row_to_run(row: &Row<'_>) -> rusqlite::Result<AgentRun> {
    Ok(AgentRun {
        id: row.get(0)?,
        session_id: row.get(1)?,
        title: row.get(2)?,
        intent: row.get(3)?,
        host: row.get(4)?,
        status: AgentRunStatus::from_db(&row.get::<_, String>(5)?),
        started_at: row.get(6)?,
        ended_at: row.get(7)?,
        summary: row.get(8)?,
    })
}

#[cfg(test)]
mod tests {
    use crate::agent::models::{AgentRisk, AgentRunStatus};
    use crate::models::AgentMode;
    use crate::{Store, StoreError};

    fn session(store: &mut Store) {
        store
            .create_agent_session("s-1", "巡检", AgentMode::Auto, None)
            .unwrap();
    }

    #[test]
    fn run_crud_and_finish() {
        let mut store = Store::open_in_memory().unwrap();
        session(&mut store);

        let run = store
            .create_agent_run("r-1", "s-1", " 只读巡检 ", "检查磁盘", "127.0.0.1")
            .unwrap();
        assert_eq!(run.title, "只读巡检");
        assert_eq!(run.status, AgentRunStatus::Running);
        assert!(run.ended_at.is_none());

        store
            .set_agent_run_status("r-1", AgentRunStatus::Awaiting)
            .unwrap();
        assert_eq!(
            store.get_agent_run("r-1").unwrap().status,
            AgentRunStatus::Awaiting
        );

        let finished = store
            .finish_agent_run("r-1", AgentRunStatus::Done, Some("磁盘正常"))
            .unwrap();
        assert_eq!(finished.status, AgentRunStatus::Done);
        assert!(finished.ended_at.is_some());
        assert_eq!(finished.summary.as_deref(), Some("磁盘正常"));
    }

    #[test]
    fn rejects_invalid_runs_and_finish_states() {
        let mut store = Store::open_in_memory().unwrap();
        session(&mut store);

        assert!(matches!(
            store.create_agent_run("r-1", "missing", "t", "i", "h"),
            Err(StoreError::NotFound)
        ));
        assert!(matches!(
            store.create_agent_run("r-2", "s-1", " ", "i", "h"),
            Err(StoreError::InvalidInput(_))
        ));
        assert!(matches!(
            store.finish_agent_run("missing", AgentRunStatus::Done, None),
            Err(StoreError::NotFound)
        ));
        store.create_agent_run("r-3", "s-1", "t", "i", "h").unwrap();
        assert!(matches!(
            store.finish_agent_run("r-3", AgentRunStatus::Paused, None),
            Err(StoreError::InvalidInput(_))
        ));
    }

    #[test]
    fn recovery_pauses_runs_and_interrupts_steps() {
        let mut store = Store::open_in_memory().unwrap();
        session(&mut store);
        store
            .create_agent_run("r-1", "s-1", "巡检", "检查", "h")
            .unwrap();
        store
            .create_agent_step("st-1", "r-1", "运行中", "uptime", AgentRisk::Read)
            .unwrap();
        store.start_agent_step("st-1").unwrap();
        store
            .create_agent_step(
                "st-2",
                "r-1",
                "待审批",
                "systemctl restart nginx",
                AgentRisk::High,
            )
            .unwrap();
        store
            .set_agent_step_status("st-2", crate::agent::models::AgentStepStatus::Awaiting)
            .unwrap();

        let recovered = store.recover_interrupted_agent_runs().unwrap();

        assert_eq!(recovered, 1);
        assert_eq!(
            store.get_agent_run("r-1").unwrap().status,
            AgentRunStatus::Paused
        );
        let steps = store.list_agent_run_steps("r-1").unwrap();
        assert_eq!(
            steps[0].status,
            crate::agent::models::AgentStepStatus::Interrupted
        );
        assert_eq!(
            steps[1].status,
            crate::agent::models::AgentStepStatus::Pending
        );
    }

    #[test]
    fn prune_keeps_the_most_recent_runs() {
        let mut store = Store::open_in_memory().unwrap();
        session(&mut store);
        for id in ["r-1", "r-2", "r-3"] {
            store.create_agent_run(id, "s-1", id, "i", "h").unwrap();
        }

        let removed = store.prune_agent_runs(2).unwrap();

        assert_eq!(removed, 1);
        assert_eq!(store.list_agent_runs("s-1").unwrap().len(), 2);
    }
}
