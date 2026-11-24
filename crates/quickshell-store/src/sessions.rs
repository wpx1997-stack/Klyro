use rusqlite::{params, Connection, OptionalExtension, Row};

use crate::db::now_rfc3339;
use crate::error::StoreError;
use crate::models::{
    AuthType, Forward, ForwardInput, ForwardType, ProxyType, Session, SessionInput,
};
use crate::Store;

const SESSION_COLUMNS: &str = "id, name, folder_id, host, port, user, auth_type, key_path, \
     proxy_type, proxy_host, proxy_port, jump_host, keepalive, timeout, auto_reconnect, \
     default_path, start_command, log_enabled, tags, note, color, favorite, last_connected_at, \
     created_at, updated_at";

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
        Ok(session)
    }

    /// Creates a session and its forwarding rules in a single transaction.
    pub fn create_session(
        &mut self,
        id: &str,
        input: &SessionInput,
    ) -> Result<Session, StoreError> {
        input.validate()?;
        let now = now_rfc3339();
        let tx = self.conn.transaction()?;
        insert_session_row(&tx, id, input, &now, &now)?;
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
        let now = now_rfc3339();
        let tx = self.conn.transaction()?;
        let affected = update_session_row(&tx, id, input, &now)?;
        if affected == 0 {
            return Err(StoreError::NotFound);
        }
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
         proxy_type, proxy_host, proxy_port, jump_host, keepalive, timeout, auto_reconnect, \
         default_path, start_command, log_enabled, tags, note, color, favorite, \
         last_connected_at, created_at, updated_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, \
         ?18, ?19, ?20, ?21, ?22, NULL, ?23, ?24)",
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
         jump_host = ?11, keepalive = ?12, timeout = ?13, auto_reconnect = ?14, \
         default_path = ?15, start_command = ?16, log_enabled = ?17, tags = ?18, note = ?19, \
         color = ?20, favorite = ?21, updated_at = ?22 WHERE id = ?23",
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
    let tags_json: String = row.get(18)?;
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
        jump_host: row.get(11)?,
        keepalive: row.get(12)?,
        timeout: row.get(13)?,
        auto_reconnect: row.get::<_, i64>(14)? != 0,
        default_path: row.get(15)?,
        start_command: row.get(16)?,
        log_enabled: row.get::<_, i64>(17)? != 0,
        tags,
        note: row.get(19)?,
        color: row.get(20)?,
        favorite: row.get::<_, i64>(21)? != 0,
        last_connected_at: row.get(22)?,
        created_at: row.get(23)?,
        updated_at: row.get(24)?,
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
            jump_host: None,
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
}
