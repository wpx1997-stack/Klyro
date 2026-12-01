use serde::{Deserialize, Deserializer, Serialize};
use std::collections::BTreeMap;

/// A session group. M1 only creates top-level folders; `parent_id` reserves
/// space for a future nested tree.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Folder {
    pub id: String,
    pub name: String,
    pub parent_id: Option<String>,
    pub sort_order: i64,
    pub created_at: String,
    pub updated_at: String,
}

/// A saved command snippet. Commands are single-line: they are inserted into a
/// live shell and must never carry CR/LF by themselves.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Snippet {
    pub id: String,
    pub name: String,
    pub command: String,
    pub category: String,
    pub description: String,
    pub last_used_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

/// SSH authentication method. Secret material (passwords, passphrases) is never
/// stored here; only the chosen method and an optional key path.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AuthType {
    Password,
    Key,
}

impl AuthType {
    pub(crate) fn as_str(&self) -> &'static str {
        match self {
            AuthType::Password => "password",
            AuthType::Key => "key",
        }
    }

    pub(crate) fn from_db(s: &str) -> AuthType {
        match s {
            "key" => AuthType::Key,
            _ => AuthType::Password,
        }
    }
}

/// Proxy configuration saved with a session. Passwords live in the OS
/// credential store, never in these fields.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProxyType {
    None,
    Http,
    Socks5,
}

impl ProxyType {
    pub(crate) fn as_str(&self) -> &'static str {
        match self {
            ProxyType::None => "none",
            ProxyType::Http => "http",
            ProxyType::Socks5 => "socks5",
        }
    }

    pub(crate) fn from_db(s: &str) -> ProxyType {
        match s {
            "http" => ProxyType::Http,
            "socks5" => ProxyType::Socks5,
            _ => ProxyType::None,
        }
    }
}

/// A saved port-forwarding rule. Runtime state is owned by the app layer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ForwardType {
    Local,
    Remote,
    Socks5,
}

impl ForwardType {
    pub(crate) fn as_str(&self) -> &'static str {
        match self {
            ForwardType::Local => "local",
            ForwardType::Remote => "remote",
            ForwardType::Socks5 => "socks5",
        }
    }

    pub(crate) fn from_db(s: &str) -> ForwardType {
        match s {
            "remote" => ForwardType::Remote,
            "socks5" => ForwardType::Socks5,
            _ => ForwardType::Local,
        }
    }
}

/// A single forwarding rule as persisted (includes the generated `id`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Forward {
    pub id: String,
    pub session_id: String,
    pub r#type: ForwardType,
    pub bind: String,
    pub local_port: i64,
    pub remote_host: Option<String>,
    pub remote_port: Option<i64>,
    pub enabled: bool,
}

/// A forwarding rule supplied by a caller (no id; the store generates it).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForwardInput {
    pub r#type: ForwardType,
    pub bind: String,
    pub local_port: i64,
    pub remote_host: Option<String>,
    pub remote_port: Option<i64>,
    pub enabled: bool,
}

/// A saved session with its forwarding rules.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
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
    pub forwards: Vec<Forward>,
}

/// A session supplied by a caller. Mirrors [`Session`] minus the id and
/// timestamps, and uses [`ForwardInput`] for forwarding rules.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInput {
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
    pub forwards: Vec<ForwardInput>,
}

/// The colour scheme setting. Unknown values in stored JSON fall back to the
/// dark default when read.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum ThemeSetting {
    #[default]
    Dark,
    Light,
    System,
}

impl<'de> Deserialize<'de> for ThemeSetting {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        struct ThemeVisitor;

        impl<'de> serde::de::Visitor<'de> for ThemeVisitor {
            type Value = ThemeSetting;

            fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
                formatter.write_str("a theme name (\"dark\", \"light\", or \"system\")")
            }

            fn visit_str<E>(self, value: &str) -> Result<Self::Value, E>
            where
                E: serde::de::Error,
            {
                Ok(match value {
                    "light" => ThemeSetting::Light,
                    "system" => ThemeSetting::System,
                    _ => ThemeSetting::Dark,
                })
            }
        }

        deserializer.deserialize_str(ThemeVisitor)
    }
}

/// Implements a per-field tolerant `Deserialize` for a closed enum: a known
/// lowercase string maps to its variant, while any unknown value maps to the
/// enum's default variant without failing the enclosing document.
macro_rules! impl_tolerant_deserialize {
    ($ty:ident, $default:ident, [ $(($s:literal, $variant:ident)),+ $(,)? ]) => {
        impl<'de> Deserialize<'de> for $ty {
            fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
            where
                D: Deserializer<'de>,
            {
                struct Visitor;

                impl<'de> serde::de::Visitor<'de> for Visitor {
                    type Value = $ty;

                    fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
                        formatter.write_str("a lowercase setting name")
                    }

                    fn visit_str<E>(self, value: &str) -> Result<Self::Value, E>
                    where
                        E: serde::de::Error,
                    {
                        Ok(match value {
                            $($s => $ty::$variant,)+
                            _ => $ty::$default,
                        })
                    }
                }

                deserializer.deserialize_str(Visitor)
            }
        }
    };
}

/// Accent colour options. Unknown values fall back to the blue default without
/// failing the whole settings document.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Accent {
    #[default]
    Blue,
    Cyan,
    Purple,
    Green,
    Amber,
}

/// Layout density options. Unknown values fall back to the compact default.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Density {
    #[default]
    Compact,
    Comfortable,
}

/// Terminal cursor style options. Unknown values fall back to the block default.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum CursorStyle {
    #[default]
    Block,
    Bar,
    Underline,
}

impl_tolerant_deserialize!(
    Accent,
    Blue,
    [
        ("blue", Blue),
        ("cyan", Cyan),
        ("purple", Purple),
        ("green", Green),
        ("amber", Amber),
    ]
);
impl_tolerant_deserialize!(
    Density,
    Compact,
    [("compact", Compact), ("comfortable", Comfortable)]
);
impl_tolerant_deserialize!(
    CursorStyle,
    Block,
    [("block", Block), ("bar", Bar), ("underline", Underline)]
);

/// Agent 模型服务预设。未知值回退到自定义地址，避免旧配置让整个设置不可读。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum AgentPreset {
    OpenAi,
    DeepSeek,
    DashScope,
    Moonshot,
    #[default]
    Custom,
}

impl AgentPreset {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            AgentPreset::OpenAi => "openai",
            AgentPreset::DeepSeek => "deepseek",
            AgentPreset::DashScope => "dashscope",
            AgentPreset::Moonshot => "moonshot",
            AgentPreset::Custom => "custom",
        }
    }

    /// 预设对应的默认 OpenAI 兼容 Base URL；自定义预设没有默认值。
    pub(crate) fn default_base_url(self) -> &'static str {
        match self {
            AgentPreset::OpenAi => "https://api.openai.com/v1",
            AgentPreset::DeepSeek => "https://api.deepseek.com",
            AgentPreset::DashScope => "https://dashscope.aliyuncs.com/compatible-mode/v1",
            AgentPreset::Moonshot => "https://api.moonshot.cn/v1",
            AgentPreset::Custom => "",
        }
    }
}

/// Agent 处理模式，同时用于会话的 `chat_mode` 与全局默认模式。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum AgentMode {
    #[default]
    Auto,
    Plan,
    Flow,
}

impl AgentMode {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            AgentMode::Auto => "auto",
            AgentMode::Plan => "plan",
            AgentMode::Flow => "flow",
        }
    }

    pub(crate) fn from_db(value: &str) -> AgentMode {
        match value {
            "plan" => AgentMode::Plan,
            "flow" => AgentMode::Flow,
            _ => AgentMode::Auto,
        }
    }
}

impl_tolerant_deserialize!(
    AgentPreset,
    Custom,
    [
        ("openai", OpenAi),
        ("deepseek", DeepSeek),
        ("dashscope", DashScope),
        ("moonshot", Moonshot),
        ("custom", Custom),
    ]
);
impl_tolerant_deserialize!(
    AgentMode,
    Auto,
    [("auto", Auto), ("plan", Plan), ("flow", Flow)]
);

pub const AGENT_DEFAULT_PROFILE_ID: &str = "default";
pub const AGENT_MAX_PROFILES: usize = 8;

/// 一个可切换的模型配置。API Key 不在这里，按 `id` 存系统凭据库。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentProfile {
    pub id: String,
    pub name: String,
    pub preset: AgentPreset,
    pub base_url: String,
    pub model: String,
}

fn default_agent_profile() -> AgentProfile {
    AgentProfile {
        id: AGENT_DEFAULT_PROFILE_ID.into(),
        name: "DeepSeek".into(),
        preset: AgentPreset::DeepSeek,
        base_url: AgentPreset::DeepSeek.default_base_url().into(),
        model: "deepseek-chat".into(),
    }
}

/// Agent 全局配置。旧设置的 JSON 没有这个字段时使用默认值。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSettings {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_agent_profile_id")]
    pub active_profile_id: String,
    #[serde(default)]
    pub profiles: Vec<AgentProfile>,
    #[serde(default)]
    pub default_mode: AgentMode,
    #[serde(default = "default_agent_max_steps")]
    pub max_steps: i32,
    #[serde(default = "default_agent_read_timeout")]
    pub read_timeout_seconds: i32,
    #[serde(default = "default_agent_write_timeout")]
    pub write_timeout_seconds: i32,
    #[serde(default = "default_agent_max_output_kb")]
    pub max_output_kb: i32,
}

fn default_agent_profile_id() -> String {
    AGENT_DEFAULT_PROFILE_ID.into()
}

fn default_agent_max_steps() -> i32 {
    20
}

fn default_agent_read_timeout() -> i32 {
    30
}

fn default_agent_write_timeout() -> i32 {
    120
}

fn default_agent_max_output_kb() -> i32 {
    64
}

impl Default for AgentSettings {
    fn default() -> Self {
        AgentSettings {
            enabled: true,
            active_profile_id: AGENT_DEFAULT_PROFILE_ID.into(),
            profiles: vec![default_agent_profile()],
            default_mode: AgentMode::Auto,
            max_steps: default_agent_max_steps(),
            read_timeout_seconds: default_agent_read_timeout(),
            write_timeout_seconds: default_agent_write_timeout(),
            max_output_kb: default_agent_max_output_kb(),
        }
    }
}

impl AgentSettings {
    /// 去掉空白、丢弃空 id、去重、限制数量，并保证 `active_profile_id` 指向存在的 profile。
    pub fn sanitized(mut self) -> AgentSettings {
        self.max_steps = self.max_steps.clamp(1, 20);
        self.read_timeout_seconds = self.read_timeout_seconds.clamp(5, 120);
        self.write_timeout_seconds = self.write_timeout_seconds.clamp(5, 600);
        self.max_output_kb = self.max_output_kb.clamp(8, 1024);

        let mut seen = std::collections::HashSet::new();
        self.profiles = std::mem::take(&mut self.profiles)
            .into_iter()
            .filter_map(|profile| {
                let id = profile.id.trim().to_string();
                if id.is_empty() {
                    return None;
                }
                let name = {
                    let trimmed = profile.name.trim();
                    if trimmed.is_empty() {
                        id.clone()
                    } else {
                        trimmed.to_string()
                    }
                };
                let base_url = {
                    let trimmed = profile.base_url.trim().trim_end_matches('/');
                    if trimmed.is_empty() {
                        profile.preset.default_base_url().to_string()
                    } else {
                        trimmed.to_string()
                    }
                };
                Some(AgentProfile {
                    id,
                    name,
                    preset: profile.preset,
                    base_url,
                    model: profile.model.trim().to_string(),
                })
            })
            .filter(|profile| seen.insert(profile.id.clone()))
            .take(AGENT_MAX_PROFILES)
            .collect();

        if self.profiles.is_empty() {
            self.profiles.push(default_agent_profile());
        }

        self.active_profile_id = self.active_profile_id.trim().to_string();
        if !self
            .profiles
            .iter()
            .any(|profile| profile.id == self.active_profile_id)
        {
            self.active_profile_id = self.profiles[0].id.clone();
        }
        self
    }
}

/// Global application settings, serialized as a single JSON document under the
/// `app` key in the `settings` table.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    pub theme: ThemeSetting,
    pub accent: Accent,
    pub density: Density,
    pub terminal_font: String,
    pub terminal_font_size: i32,
    pub terminal_line_height: f64,
    pub terminal_cursor: CursorStyle,
    pub terminal_cursor_blink: bool,
    pub scrollback: i32,
    pub confirm_close: bool,
    /// User overrides keyed by shortcut action id; missing entries use the
    /// frontend defaults. Old settings JSON simply omits this map.
    #[serde(default)]
    pub shortcuts: BTreeMap<String, String>,
    /// Ask before pasting multiline/control/large clipboard text.
    #[serde(default = "default_true")]
    pub confirm_risky_paste: bool,
    /// Agent 配置。旧设置 JSON 没有该字段时使用默认值。
    #[serde(default)]
    pub agent: AgentSettings,
}

fn default_true() -> bool {
    true
}

impl Default for AppSettings {
    fn default() -> Self {
        AppSettings {
            theme: ThemeSetting::Dark,
            accent: Accent::Blue,
            density: Density::Compact,
            terminal_font: "Cascadia Code, SF Mono, Menlo, JetBrains Mono, monospace".into(),
            terminal_font_size: 14,
            terminal_line_height: 1.4,
            terminal_cursor: CursorStyle::Block,
            terminal_cursor_blink: true,
            scrollback: 10000,
            confirm_close: true,
            shortcuts: BTreeMap::new(),
            confirm_risky_paste: true,
            agent: AgentSettings::default(),
        }
    }
}

impl AppSettings {
    /// Returns a copy with numeric ranges clamped and an empty terminal font
    /// replaced by the default. Used both before writing and after reading.
    pub fn sanitized(mut self) -> AppSettings {
        self.terminal_font_size = self.terminal_font_size.clamp(10, 24);
        self.terminal_line_height = self.terminal_line_height.clamp(1.0, 1.8);
        self.agent = std::mem::take(&mut self.agent).sanitized();
        self.scrollback = self.scrollback.clamp(1000, 100_000);
        if self.terminal_font.trim().is_empty() {
            self.terminal_font = AppSettings::default().terminal_font;
        }
        self.shortcuts = std::mem::take(&mut self.shortcuts)
            .into_iter()
            .filter_map(|(key, value)| {
                let key = key.trim();
                let value = value.trim();
                (!key.is_empty() && !value.is_empty() && key.len() <= 64 && value.len() <= 64)
                    .then(|| (key.to_string(), value.to_string()))
            })
            .take(64)
            .collect();
        self
    }
}
