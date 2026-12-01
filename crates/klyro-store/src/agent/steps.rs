use rusqlite::{params, OptionalExtension, Row};

use crate::agent::models::{AgentRisk, AgentRunStep, AgentStepStatus};
use crate::db::now_rfc3339;
use crate::error::StoreError;
use crate::Store;

const COLUMNS: &str = "id, run_id, seq, title, command, risk, status, started_at, ended_at, \
     exit_code, output_excerpt, approval_at";
const MAX_EXCERPT_BYTES: usize = 8 * 1024;

impl Store {
    /// 追加一个步骤；序号在事务内取当前最大值 + 1，初始状态 `pending`。
    pub fn create_agent_step(
        &mut self,
        id: &str,
        run_id: &str,
        title: &str,
        command: &str,
        risk: AgentRisk,
    ) -> Result<AgentRunStep, StoreError> {
        let title = required("步骤标题", title)?;
        let command = required("命令", command)?;
        if command.chars().count() > 4096 {
            return Err(StoreError::InvalidInput(
                "命令长度不能超过 4096 字符".into(),
            ));
        }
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
            "SELECT COALESCE(MAX(seq), 0) + 1 FROM agent_run_steps WHERE run_id = ?1",
            params![run_id],
            |row| row.get(0),
        )?;
        tx.execute(
            "INSERT INTO agent_run_steps \
             (id, run_id, seq, title, command, risk, status) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                id,
                run_id,
                seq,
                title,
                command,
                risk.as_str(),
                AgentStepStatus::Pending.as_str()
            ],
        )?;
        tx.commit()?;
        self.get_agent_step(id)
    }

    pub fn get_agent_step(&self, id: &str) -> Result<AgentRunStep, StoreError> {
        self.conn
            .query_row(
                &format!("SELECT {COLUMNS} FROM agent_run_steps WHERE id = ?1"),
                params![id],
                row_to_step,
            )
            .optional()?
            .ok_or(StoreError::NotFound)
    }

    pub fn list_agent_run_steps(&self, run_id: &str) -> Result<Vec<AgentRunStep>, StoreError> {
        let mut stmt = self.conn.prepare(&format!(
            "SELECT {COLUMNS} FROM agent_run_steps WHERE run_id = ?1 ORDER BY seq"
        ))?;
        let rows = stmt.query_map(params![run_id], row_to_step)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// 仅更新状态（审批等待、偏差等中间态），不改时间戳。
    pub fn set_agent_step_status(
        &mut self,
        id: &str,
        status: AgentStepStatus,
    ) -> Result<AgentRunStep, StoreError> {
        let affected = self.conn.execute(
            "UPDATE agent_run_steps SET status = ?1 WHERE id = ?2",
            params![status.as_str(), id],
        )?;
        if affected == 0 {
            return Err(StoreError::NotFound);
        }
        self.get_agent_step(id)
    }

    /// 开始执行：写入 `running` 与开始时间。
    pub fn start_agent_step(&mut self, id: &str) -> Result<AgentRunStep, StoreError> {
        let now = now_rfc3339();
        let affected = self.conn.execute(
            "UPDATE agent_run_steps SET status = 'running', started_at = ?1, ended_at = NULL \
             WHERE id = ?2",
            params![now, id],
        )?;
        if affected == 0 {
            return Err(StoreError::NotFound);
        }
        self.get_agent_step(id)
    }

    /// 结束步骤：只接受终态，写入结束时间、退出码与截断后的输出摘要。
    pub fn finish_agent_step(
        &mut self,
        id: &str,
        status: AgentStepStatus,
        exit_code: Option<i64>,
        output_excerpt: Option<&str>,
    ) -> Result<AgentRunStep, StoreError> {
        if !status.is_terminal() {
            return Err(StoreError::InvalidInput(
                "结束状态必须是 done/failed/skipped/interrupted".into(),
            ));
        }
        let now = now_rfc3339();
        let excerpt = output_excerpt.map(truncate_excerpt);
        let affected = self.conn.execute(
            "UPDATE agent_run_steps SET status = ?1, ended_at = ?2, exit_code = ?3, \
             output_excerpt = ?4 WHERE id = ?5",
            params![status.as_str(), now, exit_code, excerpt, id],
        )?;
        if affected == 0 {
            return Err(StoreError::NotFound);
        }
        self.get_agent_step(id)
    }

    /// 记录审批时间；审批不改变步骤状态。
    pub fn mark_agent_step_approved(&mut self, id: &str) -> Result<AgentRunStep, StoreError> {
        let now = now_rfc3339();
        let affected = self.conn.execute(
            "UPDATE agent_run_steps SET approval_at = ?1 WHERE id = ?2",
            params![now, id],
        )?;
        if affected == 0 {
            return Err(StoreError::NotFound);
        }
        self.get_agent_step(id)
    }
}

fn required<'a>(label: &str, value: &'a str) -> Result<&'a str, StoreError> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(StoreError::InvalidInput(format!("{label}不能为空")));
    }
    Ok(trimmed)
}

/// 保留头部 8 KiB，按字符边界截断，并标记已截断。
fn truncate_excerpt(text: &str) -> String {
    if text.len() <= MAX_EXCERPT_BYTES {
        return text.to_string();
    }
    let mut end = MAX_EXCERPT_BYTES;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…（已截断）", &text[..end])
}

fn row_to_step(row: &Row<'_>) -> rusqlite::Result<AgentRunStep> {
    Ok(AgentRunStep {
        id: row.get(0)?,
        run_id: row.get(1)?,
        seq: row.get(2)?,
        title: row.get(3)?,
        command: row.get(4)?,
        risk: AgentRisk::from_db(&row.get::<_, String>(5)?),
        status: AgentStepStatus::from_db(&row.get::<_, String>(6)?),
        started_at: row.get(7)?,
        ended_at: row.get(8)?,
        exit_code: row.get(9)?,
        output_excerpt: row.get(10)?,
        approval_at: row.get(11)?,
    })
}

#[cfg(test)]
mod tests {
    use crate::agent::models::{AgentRisk, AgentStepStatus};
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
    fn steps_get_sequence_numbers_and_roundtrip_risk() {
        let mut store = Store::open_in_memory().unwrap();
        run(&mut store);

        let first = store
            .create_agent_step("st-1", "r-1", "磁盘", "df -h", AgentRisk::Read)
            .unwrap();
        let second = store
            .create_agent_step(
                "st-2",
                "r-1",
                "重启",
                "systemctl restart nginx",
                AgentRisk::High,
            )
            .unwrap();

        assert_eq!(first.seq, 1);
        assert_eq!(second.seq, 2);
        assert_eq!(second.risk, AgentRisk::High);
        assert_eq!(store.list_agent_run_steps("r-1").unwrap().len(), 2);
    }

    #[test]
    fn start_finish_and_approve_set_the_expected_fields() {
        let mut store = Store::open_in_memory().unwrap();
        run(&mut store);
        store
            .create_agent_step(
                "st-1",
                "r-1",
                "重启",
                "systemctl restart nginx",
                AgentRisk::High,
            )
            .unwrap();

        let started = store.start_agent_step("st-1").unwrap();
        assert_eq!(started.status, AgentStepStatus::Running);
        assert!(started.started_at.is_some());

        let approved = store.mark_agent_step_approved("st-1").unwrap();
        assert!(approved.approval_at.is_some());

        let finished = store
            .finish_agent_step("st-1", AgentStepStatus::Failed, Some(1), Some("Job failed"))
            .unwrap();
        assert_eq!(finished.status, AgentStepStatus::Failed);
        assert_eq!(finished.exit_code, Some(1));
        assert_eq!(finished.output_excerpt.as_deref(), Some("Job failed"));
        assert!(finished.ended_at.is_some());
    }

    #[test]
    fn output_excerpt_is_truncated_on_a_char_boundary() {
        let mut store = Store::open_in_memory().unwrap();
        run(&mut store);
        store
            .create_agent_step("st-1", "r-1", "输出", "yes", AgentRisk::Read)
            .unwrap();

        let long = "汉".repeat(4000);
        let step = store
            .finish_agent_step("st-1", AgentStepStatus::Done, Some(0), Some(&long))
            .unwrap();
        let excerpt = step.output_excerpt.unwrap();

        assert!(excerpt.ends_with("…（已截断）"));
        assert!(excerpt.len() <= 8 * 1024 + "…（已截断）".len());
    }

    #[test]
    fn rejects_invalid_steps_and_states() {
        let mut store = Store::open_in_memory().unwrap();
        run(&mut store);

        assert!(matches!(
            store.create_agent_step("st-1", "missing", "t", "c", AgentRisk::Read),
            Err(StoreError::NotFound)
        ));
        assert!(matches!(
            store.create_agent_step("st-2", "r-1", " ", "c", AgentRisk::Read),
            Err(StoreError::InvalidInput(_))
        ));
        store
            .create_agent_step("st-3", "r-1", "t", "c", AgentRisk::Read)
            .unwrap();
        assert!(matches!(
            store.finish_agent_step("st-3", AgentStepStatus::Running, None, None),
            Err(StoreError::InvalidInput(_))
        ));
        assert!(matches!(
            store.finish_agent_step("missing", AgentStepStatus::Done, None, None),
            Err(StoreError::NotFound)
        ));
    }
}
