//! camelCase DTOs exchanged with the frontend.

use serde::{Deserialize, Serialize};

use klyro_core::{DirListing, RemoteEntry, TextEncoding, TextFile, TrustedHostKey};
use klyro_store::{
    AuthType, Folder, Forward, ForwardInput, ForwardType, ProxyType, Session, SessionInput, Snippet,
};
use klyro_store::agent::AgentMessage;

/// A folder as returned to the frontend.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderDto {
    pub id: String,
    pub name: String,
    pub parent_id: Option<String>,
    pub sort_order: i64,
    pub created_at: String,
    pub updated_at: String,
}

impl From<Folder> for FolderDto {
    fn from(folder: Folder) -> Self {
        FolderDto {
            id: folder.id,
            name: folder.name,
            parent_id: folder.parent_id,
            sort_order: folder.sort_order,
            created_at: folder.created_at,
            updated_at: folder.updated_at,
        }
    }
}

/// A saved command snippet returned to the frontend.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SnippetDto {
    pub id: String,
    pub name: String,
    pub command: String,
    pub category: String,
    pub description: String,
    pub last_used_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

impl From<Snippet> for SnippetDto {
    fn from(snippet: Snippet) -> Self {
        SnippetDto {
            id: snippet.id,
            name: snippet.name,
            command: snippet.command,
            category: snippet.category,
            description: snippet.description,
            last_used_at: snippet.last_used_at,
            created_at: snippet.created_at,
            updated_at: snippet.updated_at,
        }
    }
}

/// A command snippet submitted by the frontend for creation or update.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnippetFormDto {
    pub name: String,
    pub command: String,
    pub category: String,
    pub description: String,
}

/// Whether the credential a session needs is available. Serialized as
/// `present | missing | not_required | unavailable`; it never carries the
/// secret value itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CredentialState {
    Present,
    Missing,
    NotRequired,
    Unavailable,
}

/// A forwarding rule as returned to the frontend (without `session_id`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForwardDto {
    pub id: String,
    pub r#type: ForwardType,
    pub bind: String,
    pub local_port: i64,
    pub remote_host: Option<String>,
    pub remote_port: Option<i64>,
    pub enabled: bool,
}

impl From<Forward> for ForwardDto {
    fn from(forward: Forward) -> Self {
        ForwardDto {
            id: forward.id,
            r#type: forward.r#type,
            bind: forward.bind,
            local_port: forward.local_port,
            remote_host: forward.remote_host,
            remote_port: forward.remote_port,
            enabled: forward.enabled,
        }
    }
}

/// One forwarding rule's runtime status in the network popover.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForwardRuntimeDto {
    pub id: String,
    pub r#type: ForwardType,
    pub bind: String,
    pub local_port: i64,
    pub remote_host: Option<String>,
    pub remote_port: Option<i64>,
    pub enabled: bool,
    pub state: crate::services::forwards::ForwardState,
    pub message: Option<String>,
}

/// A live session and all of its forwarding rules.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkSessionDto {
    pub session_id: String,
    pub session_name: String,
    pub connected: bool,
    pub forwards: Vec<ForwardRuntimeDto>,
}

/// A session plus its forwarding rules and credential state, returned to the
/// frontend. Never contains secret material.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionDto {
    pub id: String,
    pub name: String,
    pub folder_id: Option<String>,
    pub host: String,
    pub port: i64,
    pub user: String,
    pub auth_type: AuthType,
    pub key_path: Option<String>,
    pub proxy_type: ProxyType,
    pub proxy_host: Option<String>,
    pub proxy_port: Option<i64>,
    pub proxy_username: Option<String>,
    pub jump_host: Option<String>,
    pub jump_sessions: Vec<String>,
    pub keepalive: i64,
    pub timeout: i64,
    pub auto_reconnect: bool,
    pub default_path: Option<String>,
    pub start_command: Option<String>,
    pub log_enabled: bool,
    pub tags: Vec<String>,
    pub note: Option<String>,
    pub color: String,
    pub favorite: bool,
    pub last_connected_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub forwards: Vec<ForwardDto>,
    pub credential_state: CredentialState,
    pub proxy_credential_state: CredentialState,
}

/// Builds a [`SessionDto`] from a stored [`Session`] and its computed
/// [`CredentialState`], copying every field.
pub fn to_session_dto(
    session: Session,
    state: CredentialState,
    proxy_state: CredentialState,
) -> SessionDto {
    SessionDto {
        id: session.id,
        name: session.name,
        folder_id: session.folder_id,
        host: session.host,
        port: session.port,
        user: session.user,
        auth_type: session.auth_type,
        key_path: session.key_path,
        proxy_type: session.proxy_type,
        proxy_host: session.proxy_host,
        proxy_port: session.proxy_port,
        proxy_username: session.proxy_username,
        jump_host: session.jump_host,
        jump_sessions: session.jump_sessions,
        keepalive: session.keepalive,
        timeout: session.timeout,
        auto_reconnect: session.auto_reconnect,
        default_path: session.default_path,
        start_command: session.start_command,
        log_enabled: session.log_enabled,
        tags: session.tags,
        note: session.note,
        color: session.color,
        favorite: session.favorite,
        last_connected_at: session.last_connected_at,
        created_at: session.created_at,
        updated_at: session.updated_at,
        forwards: session.forwards.into_iter().map(ForwardDto::from).collect(),
        credential_state: state,
        proxy_credential_state: proxy_state,
    }
}

/// A forwarding rule submitted by the frontend (no id).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForwardFormDto {
    pub r#type: ForwardType,
    pub bind: String,
    pub local_port: i64,
    pub remote_host: Option<String>,
    pub remote_port: Option<i64>,
    pub enabled: bool,
}

impl ForwardFormDto {
    /// Converts to the store's [`ForwardInput`] representation.
    pub fn into_input(self) -> ForwardInput {
        ForwardInput {
            r#type: self.r#type,
            bind: self.bind,
            local_port: self.local_port,
            remote_host: self.remote_host,
            remote_port: self.remote_port,
            enabled: self.enabled,
        }
    }
}

/// A session submitted by the frontend for creation or update.
///
/// Carries optional secret fields (`password` / `passphrase`), so it
/// deliberately does **not** derive `Debug` and must never be logged.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionFormDto {
    pub name: String,
    pub folder_id: Option<String>,
    pub host: String,
    pub port: i64,
    pub user: String,
    pub auth_type: AuthType,
    pub key_path: Option<String>,
    pub proxy_type: ProxyType,
    pub proxy_host: Option<String>,
    pub proxy_port: Option<i64>,
    #[serde(default)]
    pub proxy_username: Option<String>,
    pub jump_host: Option<String>,
    #[serde(default)]
    pub jump_sessions: Vec<String>,
    pub keepalive: i64,
    pub timeout: i64,
    pub auto_reconnect: bool,
    pub default_path: Option<String>,
    pub start_command: Option<String>,
    pub log_enabled: bool,
    pub tags: Vec<String>,
    pub note: Option<String>,
    pub color: String,
    pub favorite: bool,
    pub forwards: Vec<ForwardFormDto>,
    pub password: Option<String>,
    pub passphrase: Option<String>,
    pub proxy_password: Option<String>,
    #[serde(default)]
    pub clear_password: bool,
    #[serde(default)]
    pub clear_passphrase: bool,
    #[serde(default)]
    pub clear_proxy_password: bool,
}

impl SessionFormDto {
    /// Converts the non-secret fields into a validated [`SessionInput`].
    ///
    /// The caller is responsible for extracting the secret fields first and
    /// passing them to the secret-planning layer.
    pub fn into_input(self) -> Result<SessionInput, klyro_store::StoreError> {
        let input = SessionInput {
            name: self.name,
            folder_id: self.folder_id,
            host: self.host,
            port: self.port,
            user: self.user,
            auth_type: self.auth_type,
            key_path: self.key_path,
            proxy_type: self.proxy_type,
            proxy_host: self.proxy_host,
            proxy_port: self.proxy_port,
            proxy_username: self.proxy_username,
            jump_host: self.jump_host,
            jump_sessions: self.jump_sessions,
            keepalive: self.keepalive,
            timeout: self.timeout,
            auto_reconnect: self.auto_reconnect,
            default_path: self.default_path,
            start_command: self.start_command,
            log_enabled: self.log_enabled,
            tags: self.tags,
            note: self.note,
            color: self.color,
            favorite: self.favorite,
            forwards: self
                .forwards
                .into_iter()
                .map(ForwardFormDto::into_input)
                .collect(),
        };
        input.validate()?;
        Ok(input)
    }
}

/// Application settings are passed through unchanged: `AppSettings` is already
/// camelCase.
pub type AppSettingsDto = klyro_store::AppSettings;

/// Minimal app metadata shown in the settings "About" pane.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfoDto {
    pub version: String,
    pub app_data_dir: String,
    pub app_log_dir: String,
}

/// A connection-test request.
///
/// Carries optional secret fields (`password` / `passphrase`), so it
/// deliberately does **not** derive `Debug` and must never be logged.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestConnectionRequest {
    pub session_id: Option<String>,
    pub host: String,
    pub port: u16,
    pub user: String,
    pub auth_type: AuthType,
    pub key_path: Option<String>,
    pub password: Option<String>,
    pub passphrase: Option<String>,
    pub timeout_seconds: u64,
    pub proxy_type: ProxyType,
    pub proxy_host: Option<String>,
    pub proxy_port: Option<i64>,
    #[serde(default)]
    pub proxy_username: Option<String>,
    pub proxy_password: Option<String>,
    #[serde(default)]
    pub jump_sessions: Vec<String>,
    #[serde(default)]
    pub trusted_hosts: Vec<TrustedHostKey>,
}

impl TestConnectionRequest {
    /// Normalizes the optional passphrase: an empty string means "no
    /// passphrase" and becomes `None`.
    pub fn normalized_passphrase(&self) -> Option<String> {
        match &self.passphrase {
            Some(passphrase) if !passphrase.is_empty() => Some(passphrase.clone()),
            _ => None,
        }
    }
}

/// The outcome of a successful connection test.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TestConnectionResult {
    pub ok: bool,
    pub latency_ms: u128,
    pub host: String,
    pub port: u16,
}

/// Agent 连接测试请求。携带可选的未保存 Key，因此不实现 `Debug`，也不得记录。
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentTestConnectionRequest {
    pub profile_id: String,
    pub base_url: String,
    pub model: String,
    #[serde(default)]
    pub api_key: Option<String>,
}

/// Agent 连接测试结果。`kind` 为 `ok | auth | not_found | rate_limit | network |
/// timeout | missing_key | config | server | other`。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentTestConnectionResult {
    pub ok: bool,
    pub kind: String,
    pub message: String,
    pub latency_ms: u128,
}

/// A request to open an interactive terminal for a saved session.
///
/// The request carries no secret material: credentials are resolved from the
/// OS credential store by session id.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectSessionRequest {
    pub session_id: String,
    pub cols: u32,
    pub rows: u32,
    #[serde(default)]
    pub trusted_hosts: Vec<TrustedHostKey>,
    /// Manual logging intent for this tab; `None` uses the session setting.
    #[serde(default)]
    pub log_override: Option<bool>,
}

/// A live terminal returned to the frontend after the PTY is open.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectSessionResult {
    pub terminal_id: String,
    pub session_id: String,
    pub title: String,
    pub cols: u32,
    pub rows: u32,
}

/// A remote SFTP directory entry returned to the frontend.
///
/// `kind` is `file | dir | symlink | other` and `mode` carries permission bits
/// only (`0o7777`), so the UI never has to mask out file-type bits.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteEntryDto {
    pub name: String,
    pub path: String,
    pub kind: klyro_core::RemoteEntryKind,
    pub size: u64,
    pub modified: Option<u64>,
    pub mode: Option<u32>,
}

impl From<RemoteEntry> for RemoteEntryDto {
    fn from(entry: RemoteEntry) -> Self {
        RemoteEntryDto {
            name: entry.name,
            path: entry.path,
            kind: entry.kind,
            size: entry.size,
            modified: entry.modified,
            mode: entry.mode,
        }
    }
}

/// One remote directory listing.
///
/// `hiddenNonUtf8` counts names the core layer decoded lossily (U+FFFD); they
/// are not in `entries` and must never be operated on.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirListingDto {
    pub entries: Vec<RemoteEntryDto>,
    pub hidden_non_utf8: usize,
}

impl From<DirListing> for DirListingDto {
    fn from(listing: DirListing) -> Self {
        DirListingDto {
            entries: listing
                .entries
                .into_iter()
                .map(RemoteEntryDto::from)
                .collect(),
            hidden_non_utf8: listing.hidden_non_utf8,
        }
    }
}

/// Lowercase hex SHA-256 used as the text-editing save baseline.
pub fn sha256_hex(hash: &[u8; 32]) -> String {
    use std::fmt::Write;

    let mut out = String::with_capacity(64);
    for byte in hash {
        // Writing into a String cannot fail.
        let _ = write!(out, "{byte:02x}");
    }
    out
}

/// A decoded remote text file plus the baseline needed to save it safely.
#[derive(Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SftpTextFileDto {
    pub content: String,
    pub encoding: TextEncoding,
    pub had_bom: bool,
    pub size: u64,
    /// Lowercase hex SHA-256 of the raw file bytes at open time.
    pub sha256: String,
    pub mode: Option<u32>,
}

// Manual `Debug` so a file's content can never leak through a log line or a
// panic message.
impl std::fmt::Debug for SftpTextFileDto {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SftpTextFileDto")
            .field("encoding", &self.encoding)
            .field("had_bom", &self.had_bom)
            .field("size", &self.size)
            .field("sha256", &self.sha256)
            .field("mode", &self.mode)
            .field("content_bytes", &self.content.len())
            .finish()
    }
}

impl From<TextFile> for SftpTextFileDto {
    fn from(file: TextFile) -> Self {
        SftpTextFileDto {
            content: file.content,
            encoding: file.encoding,
            had_bom: file.had_bom,
            size: file.size,
            sha256: sha256_hex(&file.sha256),
            mode: file.mode,
        }
    }
}

/// Preflight result for an upload or download plan.
///
/// The full file list stays in the backend; the frontend receives only the
/// totals needed for the size threshold and conflict summary dialogs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferPlanSummary {
    pub plan_id: String,
    pub direction: crate::sftp::TransferDirection,
    pub total_files: u64,
    pub total_bytes: u64,
    pub conflicts: Vec<String>,
    pub warnings: Vec<String>,
}

/// A text save submitted by the editor.
///
/// Carries the file content, so it deliberately does **not** derive `Debug`
/// and must never be logged.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SftpWriteTextRequest {
    pub terminal_id: String,
    pub path: String,
    pub content: String,
    pub encoding: TextEncoding,
    #[serde(default)]
    pub had_bom: bool,
    /// Lowercase (or uppercase) hex SHA-256 of the file when it was opened.
    pub expected_sha256: String,
    /// Overwrite even when the remote file no longer matches the baseline.
    #[serde(default)]
    pub force: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentCreateSessionRequest {
    pub terminal_session_id: Option<String>,
    pub title: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentChatAccepted {
    pub run_id: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentChatStopResult {
    pub stopped: bool,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum AgentIntentKind {
    Reply,
    Task,
    Clarify,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentUsage {
    pub prompt_tokens: u32,
    pub completion_tokens: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(
    tag = "type",
    content = "payload",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum AgentChatEvent {
    Started {
        run_id: String,
        session_id: String,
        user_message: AgentMessage,
    },
    Intent {
        run_id: String,
        session_id: String,
        kind: AgentIntentKind,
    },
    Delta {
        run_id: String,
        session_id: String,
        text: String,
    },
    Done {
        run_id: String,
        session_id: String,
        message: AgentMessage,
        usage: Option<AgentUsage>,
    },
    Stopped {
        run_id: String,
        session_id: String,
        message: Option<AgentMessage>,
        reason: String,
    },
    Error {
        run_id: String,
        session_id: String,
        kind: String,
        message: String,
        #[serde(rename = "partial")]
        message_record: Option<AgentMessage>,
    },
}

#[cfg(test)]
mod tests {
    use super::{
        ConnectSessionRequest, ConnectSessionResult, CredentialState, DirListingDto, FolderDto,
        RemoteEntryDto, SessionDto, SessionFormDto, SftpTextFileDto, SftpWriteTextRequest,
        SnippetDto, SnippetFormDto, TransferPlanSummary,
    };
    use crate::sftp::TransferDirection;
    use klyro_core::{DirListing, RemoteEntry, RemoteEntryKind, TextEncoding, TextFile};
    use klyro_store::{AuthType, Folder, ForwardType};

    #[test]
    fn connect_session_dtos_use_camel_case_fields() {
        let request: ConnectSessionRequest = serde_json::from_str(
            r#"{"sessionId":"s-1","cols":120,"rows":40,"trustedHosts":[{"host":"j","port":22,"fingerprint":"SHA256:x"}],"logOverride":true}"#,
        )
        .unwrap();
        assert_eq!(request.session_id, "s-1");
        assert_eq!(request.cols, 120);
        assert_eq!(request.rows, 40);
        assert_eq!(request.trusted_hosts.len(), 1);
        assert_eq!(request.log_override, Some(true));

        let request: ConnectSessionRequest =
            serde_json::from_str(r#"{"sessionId":"s-1","cols":120,"rows":40}"#).unwrap();
        assert!(request.trusted_hosts.is_empty());
        assert_eq!(request.log_override, None);

        let result = ConnectSessionResult {
            terminal_id: "t-1".into(),
            session_id: "s-1".into(),
            title: "web".into(),
            cols: 120,
            rows: 40,
        };
        let json = serde_json::to_string(&result).unwrap();
        assert!(json.contains("\"terminalId\":\"t-1\""));
        assert!(json.contains("\"sessionId\":\"s-1\""));
        assert!(!json.contains("terminal_id"));
    }

    #[test]
    fn test_connection_request_reads_network_fields() {
        let request: super::TestConnectionRequest = serde_json::from_str(
            r#"{
                "host":"h","port":22,"user":"u","authType":"password",
                "timeoutSeconds":10,"proxyType":"socks5","proxyHost":"p",
                "proxyPort":1080,"proxyUsername":"pu","proxyPassword":"pp",
                "jumpSessions":["j-1","j-2"],
                "trustedHosts":[{"host":"j-1","port":22,"fingerprint":"SHA256:x"}]
            }"#,
        )
        .unwrap();
        assert_eq!(request.proxy_username.as_deref(), Some("pu"));
        assert_eq!(request.jump_sessions, vec!["j-1", "j-2"]);
        assert_eq!(request.trusted_hosts.len(), 1);
    }

    #[test]
    fn agent_test_request_deserializes_camel_case_and_optional_key() {
        let request: super::AgentTestConnectionRequest = serde_json::from_str(
            r#"{"profileId":"default","baseUrl":"https://api.deepseek.com","model":"deepseek-chat","apiKey":"sk-x"}"#,
        )
        .unwrap();
        assert_eq!(request.profile_id, "default");
        assert_eq!(request.base_url, "https://api.deepseek.com");
        assert_eq!(request.model, "deepseek-chat");
        assert_eq!(request.api_key.as_deref(), Some("sk-x"));

        let request: super::AgentTestConnectionRequest = serde_json::from_str(
            r#"{"profileId":"default","baseUrl":"https://api.deepseek.com","model":"deepseek-chat"}"#,
        )
        .unwrap();
        assert_eq!(request.api_key, None);
    }

    #[test]
    fn agent_test_result_serializes_camel_case() {
        let result = super::AgentTestConnectionResult {
            ok: false,
            kind: "auth".into(),
            message: "API Key 无效或无权限".into(),
            latency_ms: 12,
        };
        let value = serde_json::to_value(&result).unwrap();
        assert_eq!(value["ok"], false);
        assert_eq!(value["kind"], "auth");
        assert_eq!(value["latencyMs"], 12);
        assert!(value.get("latency_ms").is_none());
    }

    #[test]
    fn network_status_uses_camel_case_and_lowercase_state() {
        let dto = super::NetworkSessionDto {
            session_id: "s-1".into(),
            session_name: "web".into(),
            connected: true,
            forwards: vec![super::ForwardRuntimeDto {
                id: "f-1".into(),
                r#type: ForwardType::Remote,
                bind: "127.0.0.1".into(),
                local_port: 8080,
                remote_host: Some("localhost".into()),
                remote_port: Some(80),
                enabled: true,
                state: crate::services::forwards::ForwardState::Running,
                message: None,
            }],
        };
        let json = serde_json::to_string(&dto).unwrap();
        assert!(json.contains("\"sessionId\":\"s-1\""));
        assert!(json.contains("\"localPort\":8080"));
        assert!(json.contains("\"state\":\"running\""));
        assert!(!json.contains("session_id"));
    }

    #[test]
    fn folder_dto_uses_camel_case_fields() {
        let folder = Folder {
            id: "f-1".into(),
            name: "生产".into(),
            parent_id: None,
            sort_order: 0,
            created_at: "t".into(),
            updated_at: "t".into(),
        };
        let dto: FolderDto = folder.into();
        let json = serde_json::to_string(&dto).unwrap();
        assert!(json.contains("\"parentId\":null"));
        assert!(json.contains("\"createdAt\":\"t\""));
    }

    #[test]
    fn snippet_dto_and_form_use_camel_case() {
        let dto = SnippetDto {
            id: "s-1".into(),
            name: "查看磁盘".into(),
            command: "df -h".into(),
            category: "系统".into(),
            description: "水位".into(),
            last_used_at: None,
            created_at: "t".into(),
            updated_at: "t".into(),
        };
        let json = serde_json::to_string(&dto).unwrap();
        assert!(json.contains("\"lastUsedAt\":null"));
        assert!(json.contains("\"command\":\"df -h\""));
        assert!(!json.contains("last_used_at"));

        let form: SnippetFormDto = serde_json::from_str(
            r#"{"name":"查看磁盘","command":"df -h","category":"系统","description":"水位"}"#,
        )
        .unwrap();
        assert_eq!(form.name, "查看磁盘");
        assert_eq!(form.command, "df -h");
        assert_eq!(form.category, "系统");
        assert_eq!(form.description, "水位");
    }

    #[test]
    fn credential_state_serializes_snake_case() {
        assert_eq!(
            serde_json::to_string(&CredentialState::Present).unwrap(),
            "\"present\""
        );
        assert_eq!(
            serde_json::to_string(&CredentialState::Missing).unwrap(),
            "\"missing\""
        );
        assert_eq!(
            serde_json::to_string(&CredentialState::NotRequired).unwrap(),
            "\"not_required\""
        );
        assert_eq!(
            serde_json::to_string(&CredentialState::Unavailable).unwrap(),
            "\"unavailable\""
        );
    }

    #[test]
    fn session_dto_uses_camel_case_fields() {
        let dto = SessionDto {
            id: "s-1".into(),
            name: "web".into(),
            folder_id: None,
            host: "h".into(),
            port: 22,
            user: "u".into(),
            auth_type: AuthType::Password,
            key_path: None,
            proxy_type: klyro_store::ProxyType::None,
            proxy_host: None,
            proxy_port: None,
            proxy_username: Some("proxy-user".into()),
            jump_host: None,
            jump_sessions: vec!["j-1".into(), "j-2".into()],
            keepalive: 30,
            timeout: 10,
            auto_reconnect: true,
            default_path: None,
            start_command: None,
            log_enabled: true,
            tags: vec![],
            note: None,
            color: "blue".into(),
            favorite: false,
            last_connected_at: None,
            created_at: "t".into(),
            updated_at: "t".into(),
            forwards: vec![super::ForwardDto {
                id: "f-1".into(),
                r#type: ForwardType::Local,
                bind: "127.0.0.1".into(),
                local_port: 3306,
                remote_host: Some("db".into()),
                remote_port: Some(3306),
                enabled: true,
            }],
            credential_state: CredentialState::Present,
            proxy_credential_state: CredentialState::Present,
        };
        let json = serde_json::to_string(&dto).unwrap();
        assert!(json.contains("\"credentialState\":\"present\""));
        assert!(json.contains("\"proxyCredentialState\":\"present\""));
        assert!(json.contains("\"proxyUsername\":\"proxy-user\""));
        assert!(json.contains("\"jumpSessions\":[\"j-1\",\"j-2\"]"));
        assert!(json.contains("\"autoReconnect\":true"));
        assert!(json.contains("\"logEnabled\":true"));
        assert!(json.contains("\"lastConnectedAt\":null"));
        assert!(json.contains("\"localPort\":3306"));
    }

    #[test]
    fn session_form_dto_deserializes_camel_case() {
        let json = r#"{
            "name": "web",
            "host": "h",
            "port": 22,
            "user": "u",
            "authType": "password",
            "proxyType": "none",
            "keepalive": 30,
            "timeout": 10,
            "autoReconnect": true,
            "logEnabled": true,
            "tags": [],
            "color": "blue",
            "favorite": false,
            "forwards": [],
            "clearPassword": false,
            "clearPassphrase": false
        }"#;
        let form: SessionFormDto = serde_json::from_str(json).unwrap();
        assert_eq!(form.name, "web");
        assert_eq!(form.auth_type, AuthType::Password);
        let input = form.into_input().unwrap();
        assert_eq!(input.host, "h");
    }

    #[test]
    fn session_form_dto_defaults_clear_flags_to_false() {
        let json = r#"{
            "name": "web",
            "host": "h",
            "port": 22,
            "user": "u",
            "authType": "password",
            "proxyType": "none",
            "keepalive": 30,
            "timeout": 10,
            "autoReconnect": true,
            "logEnabled": true,
            "tags": [],
            "color": "blue",
            "favorite": false,
            "forwards": []
        }"#;
        let form: SessionFormDto = serde_json::from_str(json).unwrap();
        assert!(!form.clear_password);
        assert!(!form.clear_passphrase);
    }

    fn remote_entry(kind: RemoteEntryKind) -> RemoteEntry {
        RemoteEntry {
            name: "item".into(),
            path: "/home/qs/item".into(),
            kind,
            size: 12,
            modified: Some(1_700_000_000),
            mode: Some(0o755),
        }
    }

    #[test]
    fn remote_entry_dto_uses_camel_case_and_lowercase_kind() {
        let dto: RemoteEntryDto = remote_entry(RemoteEntryKind::Dir).into();
        let value = serde_json::to_value(&dto).unwrap();

        assert_eq!(value["kind"], "dir");
        assert_eq!(value["size"], 12);
        assert_eq!(value["modified"], 1_700_000_000u64);
        assert_eq!(value["mode"], 0o755);
        assert!(value.get("hiddenNonUtf8").is_none());
    }

    #[test]
    fn remote_entry_dto_serializes_every_kind_as_a_lowercase_string() {
        for (kind, expected) in [
            (RemoteEntryKind::File, "file"),
            (RemoteEntryKind::Dir, "dir"),
            (RemoteEntryKind::Symlink, "symlink"),
            (RemoteEntryKind::Other, "other"),
        ] {
            let value = serde_json::to_value(RemoteEntryDto::from(remote_entry(kind))).unwrap();
            assert_eq!(value["kind"], expected, "kind {kind:?} must serialize");
        }
    }

    #[test]
    fn dir_listing_dto_uses_camel_case_and_keeps_hidden_count() {
        let dto = DirListingDto::from(DirListing {
            entries: vec![remote_entry(RemoteEntryKind::File)],
            hidden_non_utf8: 3,
        });
        let json = serde_json::to_string(&dto).unwrap();
        assert!(json.contains("\"hiddenNonUtf8\":3"));
        assert!(json.contains("\"kind\":\"file\""));
        assert!(!json.contains("hidden_non_utf8"));
        assert!(!json.contains("hiddenNonUTF8"));
    }

    #[test]
    fn text_file_dto_uses_a_lowercase_hex_sha256() {
        let dto = SftpTextFileDto::from(TextFile {
            content: "hello\n".into(),
            encoding: TextEncoding::Utf8,
            had_bom: true,
            size: 6,
            sha256: [0xAB; 32],
            mode: Some(0o640),
        });
        let value = serde_json::to_value(&dto).unwrap();

        let sha = value["sha256"].as_str().expect("sha256 must be a string");
        assert_eq!(sha.len(), 64);
        assert_eq!(sha, "ab".repeat(32));
        assert!(
            sha.chars()
                .all(|ch| ch.is_ascii_hexdigit() && !ch.is_ascii_uppercase())
        );
        assert_eq!(value["hadBom"], true);
        assert_eq!(value["encoding"], "utf8");
        assert_eq!(value["mode"], 0o640);
    }

    #[test]
    fn transfer_plan_summary_uses_camel_case_and_lowercase_direction() {
        let dto = TransferPlanSummary {
            plan_id: "p-1".into(),
            direction: TransferDirection::Download,
            total_files: 12,
            total_bytes: 34,
            conflicts: vec!["/remote/a.txt".into()],
            warnings: vec!["跳过符号链接".into()],
        };
        let value = serde_json::to_value(&dto).unwrap();
        assert_eq!(value["planId"], "p-1");
        assert_eq!(value["direction"], "download");
        assert_eq!(value["totalFiles"], 12);
        assert_eq!(value["totalBytes"], 34);
        assert_eq!(value["conflicts"][0], "/remote/a.txt");
        assert_eq!(value["warnings"][0], "跳过符号链接");
        assert!(value.get("plan_id").is_none());
    }

    #[test]
    fn write_text_request_deserializes_camel_case_and_flags() {
        let json = format!(
            r#"{{
                "terminalId": "t-1",
                "path": "/home/qs/a.txt",
                "content": "hi",
                "encoding": "gbk",
                "hadBom": true,
                "expectedSha256": "{}",
                "force": true
            }}"#,
            "ab".repeat(32)
        );
        let request: SftpWriteTextRequest = serde_json::from_str(&json).unwrap();
        assert_eq!(request.terminal_id, "t-1");
        assert_eq!(request.path, "/home/qs/a.txt");
        assert_eq!(request.content, "hi");
        assert_eq!(request.encoding, TextEncoding::Gbk);
        assert!(request.had_bom);
        assert_eq!(request.expected_sha256, "ab".repeat(32));
        assert!(request.force);
    }

    #[test]
    fn write_text_request_defaults_flags_to_false() {
        let json = format!(
            r#"{{
                "terminalId": "t-1",
                "path": "/home/qs/a.txt",
                "content": "",
                "encoding": "utf8",
                "expectedSha256": "{}"
            }}"#,
            "00".repeat(32)
        );
        let request: SftpWriteTextRequest = serde_json::from_str(&json).unwrap();
        assert!(!request.had_bom);
        assert!(!request.force);
    }

    #[test]
    fn text_file_dto_debug_does_not_include_content() {
        let dto = SftpTextFileDto::from(TextFile {
            content: "secret-content".into(),
            encoding: TextEncoding::Utf8,
            had_bom: false,
            size: 14,
            sha256: [0; 32],
            mode: None,
        });

        let rendered = format!("{dto:?}");
        assert!(
            !rendered.contains("secret-content"),
            "Debug must not leak file content: {rendered}"
        );
        assert!(
            rendered.contains("content_bytes"),
            "Debug should still describe the content size: {rendered}"
        );
    }
}
