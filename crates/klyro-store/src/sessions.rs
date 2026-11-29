use rusqlite::{params, Connection, OptionalExtension, Row};

use crate::db::now_rfc3339;
use crate::error::StoreError;
use crate::models::{
    AuthType, Forward, ForwardInput, ForwardType, ProxyType, Session, SessionInput,
};
use crate::Store;

const SESSION_COLUMNS: &str = "id, name, folder_id, host, port, user, auth_type, key_path, \
     proxy_type, proxy_host, proxy_port, proxy_username, jump_host, keepalive, timeout, \
     auto_reconnect, default_path, start_command, log_enabled, tags, note, color, favorite, \
     last_connected_at, created_at, updated_at";

impl Store {
    /// Lists all sessions ordered by name (case-insensitive), each with its
    /// forwarding rules attached.
    pub fn list_sessions(&self) -> Result<Vec<Session>, StoreError> {
        let mut sessions = {
            let mut stmt = self.conn.prepare(&format!(
                "SELECT {SESSION_COLUMNS} FROM sessions ORDER BY name COLLATE NOCASE"
            ))?;
            let rows = stmt.query_map([], row_to_session)?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row?);
            }
            out
        };
        for session in &mut sessions {
            session.forwards = self.forwards_for_session(&session.id)?;
            session.jump_sessions = self.jump_sessions_for_session(&session.id)?;
        }
        Ok(sessions)
    }

    /// Fetches a single session, or `NotFound` if it does not exist.
    pub fn get_session(&self, id: &str) -> Result<Session, StoreError> {
        let session = self
            .conn
            .query_row(
                &format!("SELECT {SESSION_COLUMNS} FROM sessions WHERE id = ?1"),
                params![id],
                row_to_session,
            )
            .optional()?;
        let mut session = match session {
            Some(session) => session,
            None => return Err(StoreError::NotFound),
        };
        session.forwards = self.forwards_for_session(id)?;
        session.jump_sessions = self.jump_sessions_for_session(id)?;
        Ok(session)
    }

    /// Creates a session and its forwarding rules in a single transaction.
    pub fn create_session(
        &mut self,
        id: &str,
        input: &SessionInput,
    ) -> Result<Session, StoreError> {
        input.validate()?;
        validate_jump_chain(&self.conn, id, &input.jump_sessions)?;
        let now = now_rfc3339();
        let tx = self.conn.transaction()?;
        insert_session_row(&tx, id, input, &now, &now)?;
        insert_jumps(&tx, id, &input.jump_sessions)?;
        insert_forwards(&tx, id, &input.forwards)?;
        tx.commit()?;
        self.get_session(id)
    }

    /// Replaces a session's fields and forwarding rules atomically. The
    /// original `created_at` and `last_connected_at` are preserved and
    /// `updated_at` is refreshed.
    pub fn update_session(
        &mut self,
        id: &str,
        input: &SessionInput,
    ) -> Result<Session, StoreError> {
        input.validate()?;
        validate_jump_chain(&self.conn, id, &input.jump_sessions)?;
        let now = now_rfc3339();
        let tx = self.conn.transaction()?;
        let affected = update_session_row(&tx, id, input, &now)?;
        if affected == 0 {
            return Err(StoreError::NotFound);
        }
        tx.execute(
            "DELETE FROM session_jumps WHERE session_id = ?1",
            params![id],
        )?;
        insert_jumps(&tx, id, &input.jump_sessions)?;
        tx.execute("DELETE FROM forwards WHERE session_id = ?1", params![id])?;
        insert_forwards(&tx, id, &input.forwards)?;
        tx.commit()?;
        self.get_session(id)
    }

    /// Deletes a session; its forwarding rules are removed by the foreign-key
    /// cascade.
    pub fn delete_session(&mut self, id: &str) -> Result<(), StoreError> {
        let affected = self
            .conn
            .execute("DELETE FROM sessions WHERE id = ?1", params![id])?;
        if affected == 0 {
            return Err(StoreError::NotFound);
        }
        Ok(())
    }

    /// Marks a session as recently connected.
    pub fn touch_last_connected(&mut self, id: &str) -> Result<(), StoreError> {
        let now = now_rfc3339();
        let affected = self.conn.execute(
            "UPDATE sessions SET last_connected_at = ?1, updated_at = ?1 WHERE id = ?2",
            params![now, id],
        )?;
        if affected == 0 {
            return Err(StoreError::NotFound);
        }
        Ok(())
    }

    fn jump_sessions_for_session(&self, session_id: &str) -> Result<Vec<String>, StoreError> {
        let mut stmt = self.conn.prepare(
            "SELECT jump_session_id FROM session_jumps WHERE session_id = ?1 \
             ORDER BY sort_order",
        )?;
        let rows = stmt.query_map(params![session_id], |row| row.get(0))?;
        let mut jumps = Vec::new();
        for row in rows {
            jumps.push(row?);
        }
        Ok(jumps)
    }

    fn forwards_for_session(&self, session_id: &str) -> Result<Vec<Forward>, StoreError> {
        let mut stmt = self.conn.prepare(
            "SELECT id, session_id, type, bind, local_port, remote_host, remote_port, enabled \
             FROM forwards WHERE session_id = ?1 ORDER BY rowid",
        )?;
        let rows = stmt.query_map(params![session_id], row_to_forward)?;
        let mut forwards = Vec::new();
        for row in rows {
            forwards.push(row?);
        }
        Ok(forwards)
    }
}

impl SessionInput {
    /// Validates the session's required fields and ranges.
    pub fn validate(&self) -> Result<(), StoreError> {
        if self.name.trim().is_empty() {
            return Err(StoreError::InvalidInput("会话名称不能为空".into()));
        }
        if self.host.trim().is_empty() {
            return Err(StoreError::InvalidInput("主机不能为空".into()));
        }
        if self.user.trim().is_empty() {
            return Err(StoreError::InvalidInput("用户名不能为空".into()));
        }
        if !(1..=65535).contains(&self.port) {
            return Err(StoreError::InvalidInput("端口必须在 1–65535 之间".into()));
        }
        if !(1..=3600).contains(&self.keepalive) {
            return Err(StoreError::InvalidInput(
                "保活间隔必须在 1–3600 秒之间".into(),
            ));
        }
        if !(1..=120).contains(&self.timeout) {
            return Err(StoreError::InvalidInput("超时必须在 1–120 秒之间".into()));
        }
        if self.auth_type == AuthType::Key
            && self
                .key_path
                .as_deref()
                .map(str::trim)
                .unwrap_or("")
                .is_empty()
        {
            return Err(StoreError::InvalidInput("公钥认证需要提供私钥路径".into()));
        }
        match self.proxy_type {
            ProxyType::None => {}
            ProxyType::Http | ProxyType::Socks5 => {
                if self
                    .proxy_host
                    .as_deref()
                    .map(str::trim)
                    .unwrap_or("")
                    .is_empty()
                {
                    return Err(StoreError::InvalidInput("代理主机不能为空".into()));
                }
                match self.proxy_port {
                    Some(port) if (1..=65535).contains(&port) => {}
                    _ => {
                        return Err(StoreError::InvalidInput(
                            "代理端口必须在 1–65535 之间".into(),
                        ))
                    }
                }
            }
        }
        if self.tags.len() > 20 {
            return Err(StoreError::InvalidInput("标签最多 20 个".into()));
        }
        for tag in &self.tags {
            if tag.chars().count() > 40 {
                return Err(StoreError::InvalidInput(
                    "单个标签不能超过 40 个字符".into(),
                ));
            }
        }
        for forward in &self.forwards {
            forward.validate()?;
        }
        Ok(())
    }
}

impl ForwardInput {
    /// Validates a forwarding rule against its type.
    pub fn validate(&self) -> Result<(), StoreError> {
        if !(1..=65535).contains(&self.local_port) {
            return Err(StoreError::InvalidInput(
                "转发本地端口必须在 1–65535 之间".into(),
            ));
        }
        match self.r#type {
            ForwardType::Local | ForwardType::Remote => {
                if self
                    .remote_host
                    .as_deref()
                    .map(str::trim)
                    .unwrap_or("")
                    .is_empty()
                {
                    return Err(StoreError::InvalidInput("转发远端主机不能为空".into()));
                }
                match self.remote_port {
                    Some(port) if (1..=65535).contains(&port) => {}
                    _ => {
                        return Err(StoreError::InvalidInput(
                            "转发远端端口必须在 1–65535 之间".into(),
                        ))
                    }
                }
            }
            ForwardType::Socks5 => {}
        }
        Ok(())
    }
}

fn insert_session_row(
    conn: &Connection,
    id: &str,
    input: &SessionInput,
    created_at: &str,
    updated_at: &str,
) -> Result<(), StoreError> {
    let tags = serde_json::to_string(&input.tags)?;
    conn.execute(
        "INSERT INTO sessions (id, name, folder_id, host, port, user, auth_type, key_path, \
         proxy_type, proxy_host, proxy_port, proxy_username, jump_host, keepalive, timeout, \
         auto_reconnect, default_path, start_command, log_enabled, tags, note, color, favorite, \
         last_connected_at, created_at, updated_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, \
         ?18, ?19, ?20, ?21, ?22, ?23, NULL, ?24, ?25)",
        params![
            id,
            input.name.trim(),
            &input.folder_id,
            input.host.trim(),
            input.port,
            input.user.trim(),
            input.auth_type.as_str(),
            &input.key_path,
            input.proxy_type.as_str(),
            &input.proxy_host,
            input.proxy_port,
            &input.proxy_username,
            &input.jump_host,
            input.keepalive,
            input.timeout,
            input.auto_reconnect as i64,
            &input.default_path,
            &input.start_command,
            input.log_enabled as i64,
            tags,
            &input.note,
            input.color.as_str(),
            input.favorite as i64,
            created_at,
            updated_at,
        ],
    )?;
    Ok(())
}

fn update_session_row(
    conn: &Connection,
    id: &str,
    input: &SessionInput,
    updated_at: &str,
) -> Result<usize, StoreError> {
    let tags = serde_json::to_string(&input.tags)?;
    Ok(conn.execute(
        "UPDATE sessions SET name = ?1, folder_id = ?2, host = ?3, port = ?4, user = ?5, \
         auth_type = ?6, key_path = ?7, proxy_type = ?8, proxy_host = ?9, proxy_port = ?10, \
         proxy_username = ?11, jump_host = ?12, keepalive = ?13, timeout = ?14, \
         auto_reconnect = ?15, default_path = ?16, start_command = ?17, log_enabled = ?18, \
         tags = ?19, note = ?20, color = ?21, favorite = ?22, updated_at = ?23 WHERE id = ?24",
        params![
            input.name.trim(),
            &input.folder_id,
            input.host.trim(),
            input.port,
            input.user.trim(),
            input.auth_type.as_str(),
            &input.key_path,
            input.proxy_type.as_str(),
            &input.proxy_host,
            input.proxy_port,
            &input.proxy_username,
            &input.jump_host,
            input.keepalive,
            input.timeout,
            input.auto_reconnect as i64,
            &input.default_path,
            &input.start_command,
            input.log_enabled as i64,
            tags,
            &input.note,
            input.color.as_str(),
            input.favorite as i64,
            updated_at,
            id,
        ],
    )?)
}

fn validate_jump_chain(
    conn: &Connection,
    session_id: &str,
    jump_sessions: &[String],
) -> Result<(), StoreError> {
    if jump_sessions.len() > 10 {
        return Err(StoreError::InvalidInput("跳板机最多 10 跳".into()));
    }

    let mut seen = std::collections::HashSet::new();
    for jump_id in jump_sessions {
        if jump_id == session_id {
            return Err(StoreError::InvalidInput("不能把当前会话设为跳板机".into()));
        }
        if !seen.insert(jump_id) {
            return Err(StoreError::InvalidInput("跳板机不能重复".into()));
        }
        let exists = conn
            .query_row(
                "SELECT 1 FROM sessions WHERE id = ?1",
                params![jump_id],
                |_| Ok(()),
            )
            .optional()?
            .is_some();
        if !exists {
            return Err(StoreError::InvalidInput("跳板机会话不存在".into()));
        }
    }
    Ok(())
}

fn insert_jumps(
    conn: &Connection,
    session_id: &str,
    jump_sessions: &[String],
) -> Result<(), StoreError> {
    for (index, jump_id) in jump_sessions.iter().enumerate() {
        conn.execute(
            "INSERT INTO session_jumps (session_id, jump_session_id, sort_order) \
             VALUES (?1, ?2, ?3)",
            params![session_id, jump_id, index as i64],
        )?;
    }
    Ok(())
}

fn insert_forwards(
    conn: &Connection,
    session_id: &str,
    forwards: &[ForwardInput],
) -> Result<(), StoreError> {
    for (index, forward) in forwards.iter().enumerate() {
        let id = format!("{session_id}:f{index}");
        let bind = if forward.bind.trim().is_empty() {
            "127.0.0.1".to_string()
        } else {
            forward.bind.trim().to_string()
        };
        conn.execute(
            "INSERT INTO forwards (id, session_id, type, bind, local_port, remote_host, \
             remote_port, enabled) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                id,
                session_id,
                forward.r#type.as_str(),
                bind,
                forward.local_port,
                &forward.remote_host,
                forward.remote_port,
                forward.enabled as i64,
            ],
        )?;
    }
    Ok(())
}

fn row_to_session(row: &Row<'_>) -> rusqlite::Result<Session> {
    let tags_json: String = row.get(19)?;
    let tags: Vec<String> = serde_json::from_str(&tags_json).unwrap_or_default();
    Ok(Session {
        id: row.get(0)?,
        name: row.get(1)?,
        folder_id: row.get(2)?,
        host: row.get(3)?,
        port: row.get(4)?,
        user: row.get(5)?,
        auth_type: AuthType::from_db(&row.get::<_, String>(6)?),
        key_path: row.get(7)?,
        proxy_type: ProxyType::from_db(&row.get::<_, String>(8)?),
        proxy_host: row.get(9)?,
        proxy_port: row.get(10)?,
        proxy_username: row.get(11)?,
        jump_host: row.get(12)?,
        jump_sessions: Vec::new(),
        keepalive: row.get(13)?,
        timeout: row.get(14)?,
        auto_reconnect: row.get::<_, i64>(15)? != 0,
        default_path: row.get(16)?,
        start_command: row.get(17)?,
        log_enabled: row.get::<_, i64>(18)? != 0,
        tags,
        note: row.get(20)?,
        color: row.get(21)?,
        favorite: row.get::<_, i64>(22)? != 0,
        last_connected_at: row.get(23)?,
        created_at: row.get(24)?,
        updated_at: row.get(25)?,
        forwards: Vec::new(),
    })
}

fn row_to_forward(row: &Row<'_>) -> rusqlite::Result<Forward> {
    Ok(Forward {
        id: row.get(0)?,
        session_id: row.get(1)?,
        r#type: ForwardType::from_db(&row.get::<_, String>(2)?),
        bind: row.get(3)?,
        local_port: row.get(4)?,
        remote_host: row.get(5)?,
        remote_port: row.get(6)?,
        enabled: row.get::<_, i64>(7)? != 0,
    })
}

#[cfg(test)]
impl Store {
    pub(crate) fn session_column_names_for_test(&self) -> Result<Vec<String>, StoreError> {
        let mut stmt = self.conn.prepare("PRAGMA table_info(sessions)")?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(1))?;
        let mut names = Vec::new();
        for name in rows {
            names.push(name?);
        }
        Ok(names)
    }
}

#[cfg(test)]
mod tests {
    use crate::models::{AuthType, ForwardInput, ForwardType, ProxyType, SessionInput};
    use crate::{Store, StoreError};

    fn sample_forward() -> ForwardInput {
        ForwardInput {
            r#type: ForwardType::Local,
            bind: "127.0.0.1".into(),
            local_port: 3306,
            remote_host: Some("db.internal".into()),
            remote_port: Some(3306),
            enabled: true,
        }
    }

    fn sample_input(name: &str, folder_id: Option<&str>) -> SessionInput {
        SessionInput {
            name: name.into(),
            folder_id: folder_id.map(String::from),
            host: "example.com".into(),
            port: 22,
            user: "deploy".into(),
            auth_type: AuthType::Password,
            key_path: None,
            proxy_type: ProxyType::None,
            proxy_host: None,
            proxy_port: None,
            proxy_username: None,
            jump_host: None,
            jump_sessions: Vec::new(),
            keepalive: 30,
            timeout: 10,
            auto_reconnect: true,
            default_path: None,
            start_command: None,
            log_enabled: true,
            tags: vec!["Nginx".into(), "Docker".into()],
            note: None,
            color: "blue".into(),
            favorite: false,
            forwards: vec![sample_forward()],
        }
    }

    #[test]
    fn session_crud_persists_tags_and_forwards() {
        let mut store = Store::open_in_memory().unwrap();
        store.create_folder("f-prod", "生产", None).unwrap();
        let input = sample_input("prod-web-01", Some("f-prod"));
        let created = store.create_session("s-1", &input).unwrap();
        assert_eq!(created.name, "prod-web-01");
        assert_eq!(created.tags, vec!["Nginx", "Docker"]);
        assert_eq!(created.forwards.len(), 1);
        let loaded = store.get_session("s-1").unwrap();
        assert_eq!(loaded, created);
    }

    #[test]
    fn update_session_replaces_forwards() {
        let mut store = Store::open_in_memory().unwrap();
        store
            .create_session("s-1", &sample_input("old", None))
            .unwrap();
        let mut input = sample_input("new", None);
        input.forwards = vec![];
        store.update_session("s-1", &input).unwrap();
        assert_eq!(store.get_session("s-1").unwrap().name, "new");
        assert!(store.get_session("s-1").unwrap().forwards.is_empty());
    }

    #[test]
    fn delete_folder_sets_session_folder_to_null() {
        let mut store = Store::open_in_memory().unwrap();
        store.create_folder("f-prod", "生产", None).unwrap();
        store
            .create_session("s-1", &sample_input("prod-web-01", Some("f-prod")))
            .unwrap();
        store.delete_folder("f-prod").unwrap();
        assert_eq!(store.get_session("s-1").unwrap().folder_id, None);
    }

    #[test]
    fn key_auth_requires_a_key_path() {
        for key_path in [None, Some(""), Some("   ")] {
            let mut input = sample_input("key-session", None);
            input.auth_type = AuthType::Key;
            input.key_path = key_path.map(String::from);
            match input.validate() {
                Err(StoreError::InvalidInput(message)) => {
                    assert!(message.contains("私钥路径"));
                }
                other => panic!("unexpected validation result: {other:?}"),
            }
        }

        let mut valid = sample_input("key-session", None);
        valid.auth_type = AuthType::Key;
        valid.key_path = Some("C:/keys/id_ed25519".into());
        valid.validate().unwrap();
    }

    #[test]
    fn delete_session_cascades_forwards() {
        let mut store = Store::open_in_memory().unwrap();
        store
            .create_session("s-1", &sample_input("s", None))
            .unwrap();
        store.delete_session("s-1").unwrap();
        assert!(matches!(
            store.get_session("s-1"),
            Err(StoreError::NotFound)
        ));
    }

    #[test]
    fn schema_has_no_secret_columns() {
        let store = Store::open_in_memory().unwrap();
        let columns = store.session_column_names_for_test().unwrap();
        for name in columns {
            assert!(!name.contains("password"));
            assert!(!name.contains("passphrase"));
            assert!(!name.contains("secret"));
        }
    }

    #[test]
    fn jump_chain_roundtrips_in_order() {
        let mut store = Store::open_in_memory().unwrap();
        let mut jump_a = sample_input("jump-a", None);
        jump_a.jump_sessions = vec![];
        let mut jump_b = sample_input("jump-b", None);
        jump_b.jump_sessions = vec![];
        store.create_session("j-a", &jump_a).unwrap();
        store.create_session("j-b", &jump_b).unwrap();

        let mut target = sample_input("target", None);
        target.jump_sessions = vec!["j-b".into(), "j-a".into()];
        target.proxy_username = Some("proxy-user".into());
        let created = store.create_session("s-1", &target).unwrap();
        assert_eq!(created.jump_sessions, vec!["j-b", "j-a"]);
        assert_eq!(created.proxy_username.as_deref(), Some("proxy-user"));
        assert_eq!(
            store.get_session("s-1").unwrap().jump_sessions,
            vec!["j-b", "j-a"]
        );
    }

    #[test]
    fn jump_chain_rejects_self_duplicate_missing_and_overflow() {
        let mut store = Store::open_in_memory().unwrap();
        let mut input = sample_input("target", None);
        input.jump_sessions = vec!["s-1".into()];
        assert!(store.create_session("s-1", &input).is_err());

        input.jump_sessions = vec!["missing".into()];
        assert!(store.create_session("s-1", &input).is_err());

        input.jump_sessions = vec!["dup".into(), "dup".into()];
        assert!(store.create_session("s-1", &input).is_err());

        input.jump_sessions = (0..11).map(|i| format!("j-{i}")).collect();
        assert!(store.create_session("s-1", &input).is_err());
    }

    #[test]
    fn deleting_a_jump_session_removes_it_from_chains() {
        let mut store = Store::open_in_memory().unwrap();
        let mut jump = sample_input("jump", None);
        jump.jump_sessions = vec![];
        store.create_session("j-1", &jump).unwrap();
        let mut target = sample_input("target", None);
        target.jump_sessions = vec!["j-1".into()];
        store.create_session("s-1", &target).unwrap();

        store.delete_session("j-1").unwrap();
        assert!(store.get_session("s-1").unwrap().jump_sessions.is_empty());
    }
}
