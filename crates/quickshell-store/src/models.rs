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

/// Proxy configuration saved with a session. M1 only stores these fields; the
/// actual proxy connection lands in a later milestone.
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

/// A saved port-forwarding rule. M1 stores rules but does not start them.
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
        }
    }
}

impl AppSettings {
    /// Returns a copy with numeric ranges clamped and an empty terminal font
    /// replaced by the default. Used both before writing and after reading.
    pub fn sanitized(mut self) -> AppSettings {
        self.terminal_font_size = self.terminal_font_size.clamp(10, 24);
        self.terminal_line_height = self.terminal_line_height.clamp(1.0, 1.8);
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
