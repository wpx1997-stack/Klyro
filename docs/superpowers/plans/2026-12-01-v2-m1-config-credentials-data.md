# Klyro V2-M1 配置、凭据与数据层 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 Agent 的模型配置可持久化、API Key 只进系统凭据库、运行数据可写入 SQLite，并在设置页提供可验证的 Agent 配置入口。

**Architecture:** `klyro-store` 增加 `005_agent.sql` 与五个 Agent 仓储；`klyro-agent` 增加无副作用的连接探针；`src-tauri` 增加 Key 状态/写入/清除/测试连接四个命令；前端在现有设置弹框增加「Agent」标签，配置走既有 `AppSettings.agent` 保存，Key 立即写入 keyring，测试连接不落库。

**Tech Stack:** Rust 2021（`src-tauri` 为 edition 2024）、`rusqlite`、`keyring` 4、`secrecy`、`reqwest`/`wiremock`、Tauri 2、TypeScript + Vite + vitest（jsdom）。

---

## 范围

**本计划只做 V2-M1：**

- `AppSettings.agent`：启用开关、当前 profile、profile 列表（Provider 预设 / Base URL / 模型）、默认模式、步数与超时/输出上限。
- keyring：`agent:<profile-id>:api-key` 的读取、写入、删除；删除 profile 的同步清理能力由 `agent_clear_api_key` 提供（M1 UI 只有一个默认 profile，多 profile 管理 UI 留给后续）。
- SQLite 迁移 `005_agent.sql`：`agent_sessions / agent_messages / agent_runs / agent_run_steps / agent_run_events` 与五个仓储、保留策略与重启恢复的状态归位。
- `klyro-agent` 连接探针：最小 Chat Completions 请求，区分鉴权、模型/地址不存在、限流、网络、超时、服务端错误。
- Tauri 命令：`agent_api_key_state`、`agent_set_api_key`、`agent_clear_api_key`、`agent_test_connection`。
- 设置页「Agent」标签：启用、Provider 预设、Base URL、模型、默认模式、API Key 保存/清除、测试连接。

**不做（留给后续里程碑）：**

- Agent 面板、问答、流式回答、会话列表 UI（M2）。
- 计划生成、执行、审批、偏差、回放（M3–M5）。
- 多 profile 的新增/重命名/删除 UI；数据模型已支持列表与 `activeProfileId`，M1 只编辑第一个 profile。
- 上下文预算、脱敏、token 计费展示（M6）。

## 与设计的偏差（需要用户批准）

设计 §4.3 列出独立的 `agent_get_settings` / `agent_update_settings`。本计划**不新增这两个命令**，理由：

1. `AppSettings` 已包含 `agent` 字段，现有 `get_settings` / `update_settings` 就是唯一配置文档的事实源；再加两个写命令会产生两个写入路径，设置弹框保存时容易出现「Agent 草稿覆盖另一条路径刚保存的值」。
2. M1 的 Agent 标签与外观/终端标签共用同一个设置草稿与「保存」按钮，一次 `update_settings` 原子写入，失败时统一回滚。

Key 与连接测试仍是独立命令，因为它们有副作用且不属于设置文档。

## 文件结构

```text
crates/klyro-store/
├─ migrations/005_agent.sql                 # 新建：五张表与索引
├─ src/db.rs                                # 修改：迁移列表与版本断言
├─ src/lib.rs                               # 修改：导出 agent 模块与类型
├─ src/models.rs                            # 修改：AppSettings.agent、AgentPreset/Mode/Profile/Settings
├─ src/agent/mod.rs                         # 新建：Agent 仓储模块入口
├─ src/agent/models.rs                      # 新建：会话/消息/运行/步骤/事件模型与枚举
├─ src/agent/sessions.rs                    # 新建：会话仓储
├─ src/agent/messages.rs                    # 新建：消息仓储
├─ src/agent/runs.rs                        # 新建：运行仓储、保留与恢复
├─ src/agent/steps.rs                       # 新建：步骤仓储
└─ src/agent/events.rs                      # 新建：事件仓储

crates/klyro-agent/
├─ src/lib.rs                               # 修改：导出 probe
├─ src/probe.rs                             # 新建：连接探针与错误分类
└─ tests/probe_http.rs                      # 新建：wiremock 200/401/404/500

src-tauri/
├─ Cargo.toml                               # 修改：依赖 klyro-agent
├─ src/vault.rs                             # 修改：agent_api_key_account
├─ src/dto.rs                               # 修改：测试连接请求/结果 DTO
├─ src/commands/mod.rs                      # 修改：注册 agent 模块
├─ src/commands/agent.rs                    # 新建：Key 与连接测试命令、可测试辅助函数
└─ src/lib.rs                               # 修改：注册四个命令

src/
├─ ipc/types.ts                             # 修改：AgentSettings/Agent* DTO
├─ ipc/commands.ts                          # 修改：四个 IPC 封装
├─ store/app-store.ts                       # 修改：四个委托方法
├─ lib/settings-draft.ts                    # 修改：Agent 深拷贝/比较与默认值
├─ views/settings-section.ts                # 新建：共享设置区块/字段辅助
├─ views/agent-settings.ts                  # 新建：Agent 标签面板
├─ views/settings-dialog.ts                 # 修改：加入 Agent 标签与校验
├─ styles/views/settings.css                # 修改：Key 行与测试结果样式
├─ views/agent-settings.test.ts             # 新建：面板单测
├─ views/settings-dialog.test.ts            # 修改：fixture 与 Agent 集成测试
├─ lib/settings-draft.test.ts               # 修改：fixture
└─ store/app-store.test.ts                  # 修改：fixture 与委托方法
```

**职责边界：**

- `klyro-store` 不依赖 Tauri、网络与 keyring；只做校验与持久化。
- `klyro-agent::probe` 只发一次最小请求并分类，不读写数据库、不保存任何东西。
- `src-tauri::commands::agent` 负责 profile 校验、Key 解析与日志；绝不把 Key 写进日志或 SQLite。
- 前端 Agent 面板只改设置草稿与调用四个 IPC；不直接拼 HTTP，也不缓存 Key。

---

## Task 1: `005_agent.sql` 迁移与升级测试

**Files:**
- Modify: `crates/klyro-store/migrations/`（新增 `005_agent.sql`）
- Modify: `crates/klyro-store/src/db.rs:9-14`（迁移列表）
- Test: `crates/klyro-store/src/db.rs:106-259`（现有测试模块）

- [ ] **Step 1: 先改测试，让版本断言失败**

`crates/klyro-store/src/db.rs` 的测试模块中：

1. `rejects_a_database_from_a_newer_application` 把 `user_version` 从 `5` 改为 `6`。
2. 所有 `assert_eq!(store.schema_version().unwrap(), 4)` 改为 `5`（共 5 处）。
3. 在测试模块末尾新增：

```rust
    #[test]
    fn migration_4_to_5_adds_agent_tables_and_preserves_data() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("klyro.db");
        {
            let conn = rusqlite::Connection::open(&path).unwrap();
            conn.execute_batch(include_str!("../migrations/001_init.sql"))
                .unwrap();
            conn.execute_batch(include_str!("../migrations/002_snippets.sql"))
                .unwrap();
            conn.execute_batch(include_str!("../migrations/003_session_logs_opt_in.sql"))
                .unwrap();
            conn.execute_batch(include_str!("../migrations/004_network.sql"))
                .unwrap();
            conn.execute(
                "INSERT INTO sessions \
                 (id, name, host, port, user, auth_type, created_at, updated_at) \
                 VALUES ('s-1', 'web', 'example.com', 22, 'root', 'password', 't', 't')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO settings (key, value) VALUES ('app', ?1)",
                rusqlite::params![serde_json::json!({
                    "theme": "light",
                    "accent": "blue",
                    "density": "compact",
                    "terminalFont": "monospace",
                    "terminalFontSize": 14,
                    "terminalLineHeight": 1.4,
                    "terminalCursor": "block",
                    "terminalCursorBlink": true,
                    "scrollback": 10000,
                    "confirmClose": true,
                })
                .to_string()],
            )
            .unwrap();
            conn.pragma_update(None, "user_version", 4).unwrap();
        }

        let store = Store::open(&path).unwrap();

        assert_eq!(store.schema_version().unwrap(), 5);
        assert_eq!(store.get_session("s-1").unwrap().host, "example.com");
        assert_eq!(store.get_settings().unwrap().theme, ThemeSetting::Light);
        for table in [
            "agent_sessions",
            "agent_messages",
            "agent_runs",
            "agent_run_steps",
            "agent_run_events",
        ] {
            let count: i64 = store
                .conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
                    rusqlite::params![table],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(count, 1, "missing table {table}");
        }
    }
```

- [ ] **Step 2: 运行测试，确认失败**

Run: `cargo test -p klyro-store db::tests`

Expected: FAIL。`migration_sets_user_version_and_is_idempotent` 期望 5、实际 4；`migration_4_to_5_adds_agent_tables_and_preserves_data` 找不到五张表。

- [ ] **Step 3: 写迁移 SQL**

`crates/klyro-store/migrations/005_agent.sql` 全文：

```sql
-- Migration 5: agent sessions, messages, runs, steps and events.
-- Agent API keys live in the OS credential store, never in these tables.

CREATE TABLE agent_sessions (
    id                  TEXT PRIMARY KEY,
    title               TEXT NOT NULL,
    chat_mode           TEXT NOT NULL DEFAULT 'auto'
                        CHECK (chat_mode IN ('auto', 'plan', 'flow')),
    terminal_session_id TEXT,
    created_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL
);

CREATE TABLE agent_messages (
    id         TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
    seq        INTEGER NOT NULL,
    role       TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
    content    TEXT NOT NULL,
    payload    TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (session_id, seq)
);

CREATE TABLE agent_runs (
    id         TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
    title      TEXT NOT NULL,
    intent     TEXT NOT NULL,
    host       TEXT NOT NULL,
    status     TEXT NOT NULL,
    started_at TEXT NOT NULL,
    ended_at   TEXT,
    summary    TEXT
);

CREATE TABLE agent_run_steps (
    id             TEXT PRIMARY KEY,
    run_id         TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
    seq            INTEGER NOT NULL,
    title          TEXT NOT NULL,
    command        TEXT NOT NULL,
    risk           TEXT NOT NULL CHECK (risk IN ('read', 'write', 'high')),
    status         TEXT NOT NULL,
    started_at     TEXT,
    ended_at       TEXT,
    exit_code      INTEGER,
    output_excerpt TEXT,
    approval_at    TEXT,
    UNIQUE (run_id, seq)
);

CREATE TABLE agent_run_events (
    id      INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id  TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
    seq     INTEGER NOT NULL,
    at      TEXT NOT NULL,
    type    TEXT NOT NULL,
    payload TEXT NOT NULL,
    UNIQUE (run_id, seq)
);

CREATE INDEX idx_agent_sessions_updated_at ON agent_sessions(updated_at);
CREATE INDEX idx_agent_runs_session_started ON agent_runs(session_id, started_at);
```

说明：`UNIQUE (session_id, seq)` / `UNIQUE (run_id, seq)` 自带索引，覆盖设计要求的按父记录 + 序号查询；再建同名普通索引只会增加写放大，因此不重复创建。

- [ ] **Step 4: 注册迁移**

`crates/klyro-store/src/db.rs` 的 `MIGRATIONS` 改为：

```rust
const MIGRATIONS: &[&str] = &[
    include_str!("../migrations/001_init.sql"),
    include_str!("../migrations/002_snippets.sql"),
    include_str!("../migrations/003_session_logs_opt_in.sql"),
    include_str!("../migrations/004_network.sql"),
    include_str!("../migrations/005_agent.sql"),
];
```

- [ ] **Step 5: 运行测试，确认通过**

Run: `cargo test -p klyro-store db::tests`

Expected: PASS（含新增的升级测试）。

- [ ] **Step 6: 提交**

```bash
git add crates/klyro-store/migrations/005_agent.sql crates/klyro-store/src/db.rs
git commit -m "feat(store): add agent schema migration"
```

---

## Task 2: `AppSettings.agent` 模型、默认值与清洗

**Files:**
- Modify: `crates/klyro-store/src/models.rs`
- Test: `crates/klyro-store/src/settings.rs`（测试模块）
- Test: `crates/klyro-store/src/models.rs`（新增测试模块）

- [ ] **Step 1: 写失败测试**

在 `crates/klyro-store/src/settings.rs` 的测试模块中新增：

```rust
    #[test]
    fn legacy_settings_get_agent_defaults() {
        let store = Store::open_in_memory().unwrap();
        store
            .set_setting_raw_for_test(
                "app",
                r#"{"theme":"light","accent":"blue","density":"compact",
                "terminalFont":"monospace","terminalFontSize":16,"terminalLineHeight":1.5,
                "terminalCursor":"bar","terminalCursorBlink":false,"scrollback":20000,
                "confirmClose":false}"#,
            )
            .unwrap();

        let settings = store.get_settings().unwrap();
        assert_eq!(settings.theme, ThemeSetting::Light);
        assert!(settings.agent.enabled);
        assert_eq!(settings.agent.active_profile_id, "default");
        assert_eq!(settings.agent.profiles.len(), 1);
        assert_eq!(settings.agent.profiles[0].preset, AgentPreset::DeepSeek);
        assert_eq!(settings.agent.default_mode, AgentMode::Auto);
        assert_eq!(settings.agent.max_steps, 20);
        assert_eq!(settings.agent.read_timeout_seconds, 30);
        assert_eq!(settings.agent.write_timeout_seconds, 120);
        assert_eq!(settings.agent.max_output_kb, 64);
    }

    #[test]
    fn agent_settings_roundtrip_and_clamp() {
        let mut store = Store::open_in_memory().unwrap();
        let mut settings = store.get_settings().unwrap();
        settings.agent.enabled = false;
        settings.agent.default_mode = AgentMode::Flow;
        settings.agent.max_steps = 999;
        settings.agent.read_timeout_seconds = 1;
        settings.agent.write_timeout_seconds = 9999;
        settings.agent.max_output_kb = 1;
        settings.agent.profiles[0].base_url = " https://example.com/v1/ ".into();
        settings.agent.profiles[0].model = " custom-model ".into();

        let saved = store.update_settings(&settings).unwrap();
        assert!(!saved.agent.enabled);
        assert_eq!(saved.agent.default_mode, AgentMode::Flow);
        assert_eq!(saved.agent.max_steps, 20);
        assert_eq!(saved.agent.read_timeout_seconds, 5);
        assert_eq!(saved.agent.write_timeout_seconds, 600);
        assert_eq!(saved.agent.max_output_kb, 8);
        assert_eq!(saved.agent.profiles[0].base_url, "https://example.com/v1");
        assert_eq!(saved.agent.profiles[0].model, "custom-model");

        let reread = store.get_settings().unwrap();
        assert_eq!(reread.agent, saved.agent);
    }

    #[test]
    fn agent_profiles_are_cleaned_and_active_id_is_repaired() {
        let mut settings = AgentSettings::default();
        settings.profiles = vec![
            AgentProfile {
                id: "  ".into(),
                name: "空 id".into(),
                preset: AgentPreset::Custom,
                base_url: "".into(),
                model: "".into(),
            },
            AgentProfile {
                id: " p-1 ".into(),
                name: "".into(),
                preset: AgentPreset::OpenAi,
                base_url: "".into(),
                model: " gpt-4o-mini ".into(),
            },
            AgentProfile {
                id: "p-1".into(),
                name: "重复".into(),
                preset: AgentPreset::DeepSeek,
                base_url: "https://api.deepseek.com".into(),
                model: "deepseek-chat".into(),
            },
        ];
        settings.active_profile_id = "missing".into();

        let cleaned = settings.sanitized();
        assert_eq!(cleaned.profiles.len(), 1);
        assert_eq!(cleaned.profiles[0].id, "p-1");
        assert_eq!(cleaned.profiles[0].name, "p-1");
        assert_eq!(cleaned.profiles[0].base_url, "https://api.openai.com/v1");
        assert_eq!(cleaned.profiles[0].model, "gpt-4o-mini");
        assert_eq!(cleaned.active_profile_id, "p-1");
    }

    #[test]
    fn empty_agent_profiles_fall_back_to_the_default_profile() {
        let mut settings = AgentSettings::default();
        settings.profiles.clear();

        let cleaned = settings.sanitized();
        assert_eq!(cleaned.profiles.len(), 1);
        assert_eq!(cleaned.profiles[0].id, "default");
        assert_eq!(cleaned.active_profile_id, "default");
    }
```

同时把该文件顶部的 `use crate::models::{Accent, AppSettings, ThemeSetting};` 改为：

```rust
    use crate::models::{
        Accent, AgentMode, AgentPreset, AgentProfile, AgentSettings, AppSettings, ThemeSetting,
    };
```

- [ ] **Step 2: 运行测试，确认编译失败**

Run: `cargo test -p klyro-store settings::tests`

Expected: FAIL，提示 `AgentSettings` / `AgentProfile` / `AgentPreset` / `AgentMode` 未定义，以及 `AppSettings` 没有 `agent` 字段。

- [ ] **Step 3: 在 `models.rs` 增加 Agent 设置类型**

在 `crates/klyro-store/src/models.rs` 的 `impl_tolerant_deserialize!` 调用之后（`AppSettings` 定义之前）加入：

```rust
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
```

- [ ] **Step 4: 把 `agent` 接入 `AppSettings`**

在 `AppSettings` 结构体中加入：

```rust
    /// Agent 配置。旧设置 JSON 没有该字段时使用默认值。
    #[serde(default)]
    pub agent: AgentSettings,
```

在 `impl Default for AppSettings` 的末尾（`confirm_risky_paste: true,` 之后）加入：

```rust
            agent: AgentSettings::default(),
```

在 `AppSettings::sanitized` 的 `self.scrollback = ...` 之前加入：

```rust
        self.agent = std::mem::take(&mut self.agent).sanitized();
```

- [ ] **Step 5: 运行测试，确认通过**

Run: `cargo test -p klyro-store`

Expected: PASS（迁移、设置、会话、分组、片段全部通过）。

- [ ] **Step 6: 提交**

```bash
git add crates/klyro-store/src/models.rs crates/klyro-store/src/settings.rs
git commit -m "feat(store): add agent settings model"
```

---

## Task 3: Agent 仓储模型与会话存储

**Files:**
- Create: `crates/klyro-store/src/agent/models.rs`
- Create: `crates/klyro-store/src/agent/sessions.rs`
- Create: `crates/klyro-store/src/agent/mod.rs`
- Modify: `crates/klyro-store/src/lib.rs`

- [ ] **Step 1: 写会话仓储、模块入口与失败测试**

创建 `crates/klyro-store/src/agent/sessions.rs`：

```rust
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
        let terminal_session_id = terminal_session_id.map(str::trim).filter(|value| !value.is_empty());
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

    pub fn rename_agent_session(&mut self, id: &str, title: &str) -> Result<AgentSession, StoreError> {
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
```

同时创建 `crates/klyro-store/src/agent/mod.rs`，暂时只声明：

```rust
//! Agent 会话、消息、运行、步骤与事件的持久化仓储。

pub mod models;
pub mod sessions;
```

并在 `crates/klyro-store/src/lib.rs` 加入：

```rust
pub mod agent;
```

- [ ] **Step 2: 运行测试，确认编译失败**

Run: `cargo test -p klyro-store agent::sessions`

Expected: FAIL，`agent/models.rs` 尚不存在、`AgentSession` 未定义。

- [ ] **Step 3: 写 Agent 模型**

`crates/klyro-store/src/agent/models.rs` 全文：

```rust
//! Agent 持久化模型。字段与 `005_agent.sql` 一一对应。

use serde::{Deserialize, Serialize};

use crate::models::AgentMode;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentRole {
    User,
    Assistant,
    System,
}

impl AgentRole {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            AgentRole::User => "user",
            AgentRole::Assistant => "assistant",
            AgentRole::System => "system",
        }
    }

    pub(crate) fn from_db(value: &str) -> AgentRole {
        match value {
            "user" => AgentRole::User,
            "system" => AgentRole::System,
            _ => AgentRole::Assistant,
        }
    }
}

/// 步骤风险档位。数据库未知值按最高风险处理。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentRisk {
    Read,
    Write,
    High,
}

impl AgentRisk {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            AgentRisk::Read => "read",
            AgentRisk::Write => "write",
            AgentRisk::High => "high",
        }
    }

    pub(crate) fn from_db(value: &str) -> AgentRisk {
        match value {
            "read" => AgentRisk::Read,
            "write" => AgentRisk::Write,
            _ => AgentRisk::High,
        }
    }
}

/// 一次运行的状态，沿用设计 §7.1 的计划状态集合。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentRunStatus {
    Draft,
    Running,
    Awaiting,
    Deviation,
    Paused,
    Done,
    Stopped,
}

impl AgentRunStatus {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            AgentRunStatus::Draft => "draft",
            AgentRunStatus::Running => "running",
            AgentRunStatus::Awaiting => "awaiting",
            AgentRunStatus::Deviation => "deviation",
            AgentRunStatus::Paused => "paused",
            AgentRunStatus::Done => "done",
            AgentRunStatus::Stopped => "stopped",
        }
    }

    pub(crate) fn from_db(value: &str) -> AgentRunStatus {
        match value {
            "draft" => AgentRunStatus::Draft,
            "running" => AgentRunStatus::Running,
            "awaiting" => AgentRunStatus::Awaiting,
            "deviation" => AgentRunStatus::Deviation,
            "done" => AgentRunStatus::Done,
            "stopped" => AgentRunStatus::Stopped,
            // 未知状态不能伪装成可继续运行。
            _ => AgentRunStatus::Paused,
        }
    }

    pub(crate) fn is_finished(self) -> bool {
        matches!(self, AgentRunStatus::Done | AgentRunStatus::Stopped)
    }
}

/// 单个步骤的状态。数据库未知值按 `interrupted` 处理，避免重启后被自动执行。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentStepStatus {
    Pending,
    Running,
    Awaiting,
    Done,
    Failed,
    Skipped,
    Interrupted,
}

impl AgentStepStatus {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            AgentStepStatus::Pending => "pending",
            AgentStepStatus::Running => "running",
            AgentStepStatus::Awaiting => "awaiting",
            AgentStepStatus::Done => "done",
            AgentStepStatus::Failed => "failed",
            AgentStepStatus::Skipped => "skipped",
            AgentStepStatus::Interrupted => "interrupted",
        }
    }

    pub(crate) fn from_db(value: &str) -> AgentStepStatus {
        match value {
            "pending" => AgentStepStatus::Pending,
            "running" => AgentStepStatus::Running,
            "awaiting" => AgentStepStatus::Awaiting,
            "done" => AgentStepStatus::Done,
            "failed" => AgentStepStatus::Failed,
            "skipped" => AgentStepStatus::Skipped,
            _ => AgentStepStatus::Interrupted,
        }
    }

    pub(crate) fn is_terminal(self) -> bool {
        matches!(
            self,
            AgentStepStatus::Done
                | AgentStepStatus::Failed
                | AgentStepStatus::Skipped
                | AgentStepStatus::Interrupted
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSession {
    pub id: String,
    pub title: String,
    pub chat_mode: AgentMode,
    pub terminal_session_id: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentMessage {
    pub id: String,
    pub session_id: String,
    pub seq: i64,
    pub role: AgentRole,
    pub content: String,
    /// 计划 / 偏差 / 结论 JSON；普通文本消息为 `None`。
    pub payload: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRun {
    pub id: String,
    pub session_id: String,
    pub title: String,
    pub intent: String,
    pub host: String,
    pub status: AgentRunStatus,
    pub started_at: String,
    pub ended_at: Option<String>,
    pub summary: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRunStep {
    pub id: String,
    pub run_id: String,
    pub seq: i64,
    pub title: String,
    pub command: String,
    pub risk: AgentRisk,
    pub status: AgentStepStatus,
    pub started_at: Option<String>,
    pub ended_at: Option<String>,
    pub exit_code: Option<i64>,
    pub output_excerpt: Option<String>,
    pub approval_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRunEvent {
    pub id: i64,
    pub run_id: String,
    pub seq: i64,
    pub at: String,
    #[serde(rename = "type")]
    pub event_type: String,
    /// JSON 字符串；仓储层校验其合法性。
    pub payload: String,
}
```

- [ ] **Step 4: 补全模块 re-export 与 crate 导出**

`crates/klyro-store/src/agent/mod.rs` 改为（此时只声明已存在的 models 与 sessions）：

```rust
//! Agent 会话、消息、运行、步骤与事件的持久化仓储。

pub mod models;
pub mod sessions;

pub use models::{
    AgentMessage, AgentRisk, AgentRole, AgentRun, AgentRunEvent, AgentRunStatus, AgentRunStep,
    AgentSession, AgentStepStatus,
};
```

`crates/klyro-store/src/lib.rs` 已在前一步加入 `pub mod agent;`；再把根导出改为：

```rust
pub use models::{
    Accent, AgentMode, AgentPreset, AgentProfile, AgentSettings, AppSettings, AuthType,
    CursorStyle, Density, Folder, Forward, ForwardInput, ForwardType, ProxyType, Session,
    SessionInput, Snippet, ThemeSetting, AGENT_DEFAULT_PROFILE_ID, AGENT_MAX_PROFILES,
};
```

- [ ] **Step 5: 运行测试，确认通过**

Run: `cargo test -p klyro-store agent::sessions`

Expected: PASS（4 项）。

- [ ] **Step 6: 提交**

```bash
git add crates/klyro-store/src/agent crates/klyro-store/src/lib.rs
git commit -m "feat(store): add agent session repository"
```

---

## Task 4: Agent 消息仓储

**Files:**
- Create: `crates/klyro-store/src/agent/messages.rs`
- Modify: `crates/klyro-store/src/agent/mod.rs`（加入 `pub mod messages;`）

- [ ] **Step 1: 写消息仓储与测试**

`crates/klyro-store/src/agent/messages.rs` 全文（实现与测试在同一文件）：

```rust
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
```

- [ ] **Step 2: 注册模块并运行测试**

在 `crates/klyro-store/src/agent/mod.rs` 加入：

```rust
pub mod messages;
```

Run: `cargo test -p klyro-store agent::messages`

Expected: PASS（4 项）。

- [ ] **Step 3: 提交**

```bash
git add crates/klyro-store/src/agent/messages.rs
git commit -m "feat(store): add agent message repository"
```

---

## Task 5: 运行、步骤与事件仓储

**Files:**
- Create: `crates/klyro-store/src/agent/runs.rs`
- Create: `crates/klyro-store/src/agent/steps.rs`
- Create: `crates/klyro-store/src/agent/events.rs`
- Modify: `crates/klyro-store/src/agent/mod.rs`

- [ ] **Step 1: 写运行仓储与测试**

`crates/klyro-store/src/agent/runs.rs` 全文：

```rust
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
        store
            .create_agent_run("r-3", "s-1", "t", "i", "h")
            .unwrap();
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
            .create_agent_step("st-2", "r-1", "待审批", "systemctl restart nginx", AgentRisk::High)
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
        assert_eq!(steps[0].status, crate::agent::models::AgentStepStatus::Interrupted);
        assert_eq!(steps[1].status, crate::agent::models::AgentStepStatus::Pending);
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
```

- [ ] **Step 2: 写步骤仓储**

`crates/klyro-store/src/agent/steps.rs` 全文：

```rust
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
            return Err(StoreError::InvalidInput("命令长度不能超过 4096 字符".into()));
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
            .create_agent_step("st-2", "r-1", "重启", "systemctl restart nginx", AgentRisk::High)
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
            .create_agent_step("st-1", "r-1", "重启", "systemctl restart nginx", AgentRisk::High)
            .unwrap();

        let started = store.start_agent_step("st-1").unwrap();
        assert_eq!(started.status, AgentStepStatus::Running);
        assert!(started.started_at.is_some());

        let approved = store.mark_agent_step_approved("st-1").unwrap();
        assert!(approved.approval_at.is_some());

        let finished = store
            .finish_agent_step(
                "st-1",
                AgentStepStatus::Failed,
                Some(1),
                Some("Job failed"),
            )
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
```

- [ ] **Step 3: 写事件仓储**

`crates/klyro-store/src/agent/events.rs` 全文：

```rust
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

        store.conn.execute("DELETE FROM agent_runs WHERE id = 'r-1'", []).unwrap();

        let steps: i64 = store
            .conn
            .query_row("SELECT COUNT(*) FROM agent_run_steps", [], |row| row.get(0))
            .unwrap();
        let events: i64 = store
            .conn
            .query_row("SELECT COUNT(*) FROM agent_run_events", [], |row| row.get(0))
            .unwrap();
        assert_eq!(steps, 0);
        assert_eq!(events, 0);
    }
}
```

- [ ] **Step 4: 注册模块并运行测试**

把 `crates/klyro-store/src/agent/mod.rs` 的模块声明补全为：

```rust
pub mod events;
pub mod messages;
pub mod models;
pub mod runs;
pub mod sessions;
pub mod steps;
```

Run: `cargo test -p klyro-store agent::`

Expected: PASS（sessions 4、messages 4、runs 4、steps 4、events 3）。

- [ ] **Step 5: 提交**

```bash
git add crates/klyro-store/src/agent/runs.rs crates/klyro-store/src/agent/steps.rs crates/klyro-store/src/agent/events.rs
git commit -m "feat(store): add agent run, step and event repositories"
```

---

## Task 6: `klyro-agent` 连接探针

**Files:**
- Modify: `crates/klyro-agent/src/lib.rs`
- Create: `crates/klyro-agent/src/probe.rs`
- Create: `crates/klyro-agent/tests/probe_http.rs`

- [ ] **Step 1: 写失败的 HTTP 测试**

`crates/klyro-agent/tests/probe_http.rs` 全文：

```rust
use klyro_agent::probe::{probe, ProbeOutcome};
use klyro_agent::provider::OpenAiProvider;
use serde_json::json;
use wiremock::matchers::{method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

fn provider(server: &MockServer) -> OpenAiProvider {
    OpenAiProvider::new(server.uri(), "test-key", "test-model").unwrap()
}

#[tokio::test]
async fn probe_reports_success() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/chat/completions"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "choices": [{ "message": { "content": "pong" } }]
        })))
        .mount(&server)
        .await;

    let report = probe(&provider(&server)).await;

    assert_eq!(report.outcome, ProbeOutcome::Ok);
}

#[tokio::test]
async fn probe_reports_authentication_failure() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/chat/completions"))
        .respond_with(ResponseTemplate::new(401).set_body_string("unauthorized"))
        .mount(&server)
        .await;

    assert_eq!(probe(&provider(&server)).await.outcome, ProbeOutcome::Auth);
}

#[tokio::test]
async fn probe_reports_missing_model_or_endpoint() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/chat/completions"))
        .respond_with(ResponseTemplate::new(404).set_body_string("model not found"))
        .mount(&server)
        .await;

    assert_eq!(
        probe(&provider(&server)).await.outcome,
        ProbeOutcome::NotFound
    );
}

#[tokio::test]
async fn probe_reports_server_errors() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/chat/completions"))
        .respond_with(ResponseTemplate::new(500).set_body_string("boom"))
        .mount(&server)
        .await;

    assert_eq!(
        probe(&provider(&server)).await.outcome,
        ProbeOutcome::Server { status: 500 }
    );
}
```

- [ ] **Step 2: 运行测试，确认编译失败**

Run: `cargo test -p klyro-agent --test probe_http`

Expected: FAIL，`klyro_agent::probe` 不存在。

- [ ] **Step 3: 写探针实现**

`crates/klyro-agent/src/probe.rs` 全文：

```rust
//! 连接测试：发送一次最小 Chat Completions 请求，把结果归类为可展示的错误。
//!
//! 探针不写数据库、不保存 Key，只用于设置页的「测试连接」。

use std::time::{Duration, Instant};

use crate::error::AgentError;
use crate::provider::{ChatMessage, ChatProvider, ChatRequest};

/// 探针整体超时。`reqwest` 自身的读超时是 60 秒，这里更早放弃。
const PROBE_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProbeOutcome {
    Ok,
    Auth,
    NotFound,
    RateLimit { retry_after: Option<u64> },
    Network,
    Timeout,
    Config(String),
    Server { status: u16 },
    Http { status: u16 },
    InvalidResponse(String),
    Other(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProbeReport {
    pub outcome: ProbeOutcome,
    pub latency_ms: u128,
}

/// 把 Provider 错误映射为探针分类，供命令层转成用户提示。
pub fn classify_error(error: &AgentError) -> ProbeOutcome {
    match error {
        AgentError::Auth => ProbeOutcome::Auth,
        AgentError::NotFound => ProbeOutcome::NotFound,
        AgentError::RateLimit { retry_after } => ProbeOutcome::RateLimit {
            retry_after: *retry_after,
        },
        AgentError::Network(_) | AgentError::Io(_) => ProbeOutcome::Network,
        AgentError::Timeout => ProbeOutcome::Timeout,
        AgentError::Config(message) => ProbeOutcome::Config(message.clone()),
        AgentError::Server { status, .. } => ProbeOutcome::Server { status: *status },
        AgentError::Http { status, .. } => ProbeOutcome::Http { status: *status },
        AgentError::Json(message) | AgentError::Stream(message) => {
            ProbeOutcome::InvalidResponse(message.clone())
        }
        other => ProbeOutcome::Other(other.to_string()),
    }
}

/// 发一次 `max_tokens = 1` 的请求，验证鉴权、模型与网络可达性。
pub async fn probe(provider: &dyn ChatProvider) -> ProbeReport {
    let request = ChatRequest {
        messages: vec![ChatMessage::user("ping")],
        temperature: 0.0,
        max_tokens: Some(1),
        json_mode: false,
    };
    let started = Instant::now();
    let outcome = match tokio::time::timeout(PROBE_TIMEOUT, provider.complete(&request)).await {
        Ok(Ok(_)) => ProbeOutcome::Ok,
        Ok(Err(error)) => classify_error(&error),
        Err(_) => ProbeOutcome::Timeout,
    };
    ProbeReport {
        outcome,
        latency_ms: started.elapsed().as_millis(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider::{ChatCompletion, Usage};
    use async_trait::async_trait;
    use std::sync::Mutex;

    struct RecordingProvider {
        seen: Mutex<Option<ChatRequest>>,
    }

    #[async_trait]
    impl ChatProvider for RecordingProvider {
        async fn complete(&self, request: &ChatRequest) -> Result<ChatCompletion, AgentError> {
            *self.seen.lock().unwrap() = Some(request.clone());
            Ok(ChatCompletion {
                content: "pong".into(),
                usage: None,
            })
        }

        async fn stream(
            &self,
            _request: &ChatRequest,
            _on_delta: &mut (dyn for<'a> FnMut(&'a str) + Send),
        ) -> Result<Option<Usage>, AgentError> {
            Ok(None)
        }
    }

    #[tokio::test]
    async fn probe_sends_one_tiny_message() {
        let provider = RecordingProvider {
            seen: Mutex::new(None),
        };

        let report = probe(&provider).await;

        assert_eq!(report.outcome, ProbeOutcome::Ok);
        let request = provider.seen.lock().unwrap().clone().unwrap();
        assert_eq!(request.messages.len(), 1);
        assert_eq!(request.messages[0].content, "ping");
        assert_eq!(request.max_tokens, Some(1));
        assert!(!request.json_mode);
    }

    #[test]
    fn maps_every_error_variant_to_a_probe_outcome() {
        assert_eq!(classify_error(&AgentError::Auth), ProbeOutcome::Auth);
        assert_eq!(classify_error(&AgentError::NotFound), ProbeOutcome::NotFound);
        assert_eq!(
            classify_error(&AgentError::RateLimit {
                retry_after: Some(7)
            }),
            ProbeOutcome::RateLimit {
                retry_after: Some(7)
            }
        );
        assert_eq!(
            classify_error(&AgentError::Network("dns".into())),
            ProbeOutcome::Network
        );
        assert_eq!(
            classify_error(&AgentError::Io(std::io::Error::other("io"))),
            ProbeOutcome::Network
        );
        assert_eq!(classify_error(&AgentError::Timeout), ProbeOutcome::Timeout);
        assert_eq!(
            classify_error(&AgentError::Config("bad url".into())),
            ProbeOutcome::Config("bad url".into())
        );
        assert_eq!(
            classify_error(&AgentError::Server {
                status: 503,
                body: String::new()
            }),
            ProbeOutcome::Server { status: 503 }
        );
        assert_eq!(
            classify_error(&AgentError::Http {
                status: 418,
                body: String::new()
            }),
            ProbeOutcome::Http { status: 418 }
        );
        assert_eq!(
            classify_error(&AgentError::Json("bad json".into())),
            ProbeOutcome::InvalidResponse("bad json".into())
        );
        assert_eq!(
            classify_error(&AgentError::Stream("broken".into())),
            ProbeOutcome::InvalidResponse("broken".into())
        );
        assert_eq!(
            classify_error(&AgentError::Cancelled),
            ProbeOutcome::Other("操作已取消".into())
        );
    }
}
```

`crates/klyro-agent/src/lib.rs` 加入：

```rust
pub mod probe;
```

- [ ] **Step 4: 运行测试，确认通过**

Run: `cargo test -p klyro-agent`

Expected: PASS（原有 60+ 项与 probe_http 4 项、probe 单测 2 项全部通过）。

- [ ] **Step 5: 提交**

```bash
git add crates/klyro-agent/src/lib.rs crates/klyro-agent/src/probe.rs crates/klyro-agent/tests/probe_http.rs
git commit -m "feat(agent): add provider connection probe"
```

---

## Task 7: Key 状态、写入与清除命令

**Files:**
- Modify: `src-tauri/src/vault.rs`
- Modify: `src-tauri/src/commands/mod.rs`
- Create: `src-tauri/src/commands/agent.rs`
- Modify: `src-tauri/src/lib.rs:80-140`（命令注册）

- [ ] **Step 1: 写失败的辅助函数测试**

创建 `src-tauri/src/commands/agent.rs`（先写测试与辅助函数签名；`ensure_profile` / `key_state` / `set_key` / `clear_key` 未实现时编译失败）：

```rust
//! Agent 配置凭据与连接测试命令。
//!
//! API Key 只在 keyring 与本进程内存中出现；任何日志只记录 profile id 与结果。

use tauri::State;

use crate::commands::with_store_and_vault;
use crate::dto::CredentialState;
use crate::error::CommandError;
use crate::state::AppState;
use crate::vault::{agent_api_key_account, CredentialStore};

fn key_state(vault: &dyn CredentialStore, profile_id: &str) -> CredentialState {
    match vault.get(&agent_api_key_account(profile_id)) {
        Ok(Some(_)) => CredentialState::Present,
        Ok(None) => CredentialState::Missing,
        Err(_) => CredentialState::Unavailable,
    }
}

fn ensure_profile(store: &klyro_store::Store, profile_id: &str) -> Result<(), CommandError> {
    let settings = store.get_settings()?;
    if settings
        .agent
        .profiles
        .iter()
        .any(|profile| profile.id == profile_id)
    {
        Ok(())
    } else {
        Err(CommandError::new("invalid_input", "Agent 配置不存在"))
    }
}

fn set_key(
    store: &klyro_store::Store,
    vault: &dyn CredentialStore,
    profile_id: &str,
    api_key: &str,
) -> Result<(), CommandError> {
    ensure_profile(store, profile_id)?;
    let key = api_key.trim();
    if key.is_empty() {
        return Err(CommandError::new("invalid_input", "API Key 不能为空"));
    }
    if key.chars().count() > 4096 {
        return Err(CommandError::new("invalid_input", "API Key 过长"));
    }
    vault.set(
        &agent_api_key_account(profile_id),
        &secrecy::SecretString::from(key.to_string()),
    )?;
    Ok(())
}

fn clear_key(
    store: &klyro_store::Store,
    vault: &dyn CredentialStore,
    profile_id: &str,
) -> Result<(), CommandError> {
    ensure_profile(store, profile_id)?;
    vault.delete(&agent_api_key_account(profile_id))?;
    Ok(())
}

#[tauri::command]
pub async fn agent_api_key_state(
    state: State<'_, AppState>,
    profile_id: String,
) -> Result<CredentialState, CommandError> {
    with_store_and_vault(state.inner(), move |store, vault| {
        ensure_profile(store, &profile_id)?;
        Ok(key_state(vault, &profile_id))
    })
    .await
}

#[tauri::command]
pub async fn agent_set_api_key(
    state: State<'_, AppState>,
    profile_id: String,
    api_key: String,
) -> Result<(), CommandError> {
    let id = profile_id.clone();
    with_store_and_vault(state.inner(), move |store, vault| {
        set_key(store, vault, &profile_id, &api_key)
    })
    .await?;
    log::info!("agent api key set: profile={id}");
    Ok(())
}

#[tauri::command]
pub async fn agent_clear_api_key(
    state: State<'_, AppState>,
    profile_id: String,
) -> Result<(), CommandError> {
    let id = profile_id.clone();
    with_store_and_vault(state.inner(), move |store, vault| {
        clear_key(store, vault, &profile_id)
    })
    .await?;
    log::info!("agent api key cleared: profile={id}");
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use klyro_store::Store;

    use super::{clear_key, ensure_profile, key_state, set_key};
    use crate::dto::CredentialState;
    use crate::vault::MemoryCredentialStore;

    fn directory_contains(dir: &Path, needle: &[u8]) -> bool {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if !path.is_file() {
                continue;
            }
            let bytes = std::fs::read(&path).unwrap();
            if bytes.windows(needle.len()).any(|window| window == needle) {
                return true;
            }
        }
        false
    }

    #[test]
    fn key_helpers_validate_profiles_and_roundtrip() {
        let store = Store::open_in_memory().unwrap();
        let vault = MemoryCredentialStore::default();

        assert_eq!(key_state(&vault, "default"), CredentialState::Missing);
        assert!(ensure_profile(&store, "default").is_ok());
        assert!(ensure_profile(&store, "missing").is_err());

        set_key(&store, &vault, "default", "  sk-test-1234  ").unwrap();
        assert_eq!(key_state(&vault, "default"), CredentialState::Present);

        clear_key(&store, &vault, "default").unwrap();
        assert_eq!(key_state(&vault, "default"), CredentialState::Missing);
    }

    #[test]
    fn rejects_empty_and_unknown_profile_keys() {
        let store = Store::open_in_memory().unwrap();
        let vault = MemoryCredentialStore::default();

        assert!(set_key(&store, &vault, "default", "   ").is_err());
        assert!(set_key(&store, &vault, "missing", "sk-x").is_err());
        assert!(clear_key(&store, &vault, "missing").is_err());
        assert_eq!(vault.secret_count(), 0);
    }

    #[test]
    fn api_key_never_reaches_database_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("klyro.db");
        let mut store = Store::open(&path).unwrap();
        let vault = MemoryCredentialStore::default();
        let key = "sk-test-do-not-store-1234567890";

        let mut settings = store.get_settings().unwrap();
        settings.agent.profiles[0].base_url = "https://api.deepseek.com".into();
        store.update_settings(&settings).unwrap();
        set_key(&store, &vault, "default", key).unwrap();

        drop(store);

        assert!(
            !directory_contains(dir.path(), key.as_bytes()),
            "API Key must not appear in any database file"
        );
        assert_eq!(vault.secret_count(), 1);
    }
}
```

- [ ] **Step 2: 注册模块，确认编译失败**

在 `src-tauri/src/commands/mod.rs` 的模块列表加入：

```rust
pub mod agent;
```

Run: `cargo test -p klyro --lib commands::agent`

Expected: FAIL，`crate::vault::agent_api_key_account` 尚不存在。

- [ ] **Step 3: 加凭据账户名**

`src-tauri/src/vault.rs` 在 `proxy_password_account` 之后加入：

```rust
/// The account name under which an Agent profile's API key is stored.
pub fn agent_api_key_account(profile_id: &str) -> String {
    format!("agent:{profile_id}:api-key")
}
```

- [ ] **Step 4: 注册命令并运行测试**

`src-tauri/src/lib.rs` 的 `invoke_handler` 中，在 `commands::settings::get_app_info,` 之后加入：

```rust
            commands::agent::agent_api_key_state,
            commands::agent::agent_set_api_key,
            commands::agent::agent_clear_api_key,
```

Run: `cargo test -p klyro --lib commands::agent`

Expected: PASS（3 项）。

- [ ] **Step 5: 提交**

```bash
git add src-tauri/src/vault.rs src-tauri/src/commands/mod.rs src-tauri/src/commands/agent.rs src-tauri/src/lib.rs
git commit -m "feat(app): add agent api key commands"
```

---

## Task 8: 测试连接命令与错误分类

**Files:**
- Modify: `src-tauri/Cargo.toml`
- Modify: `src-tauri/src/dto.rs`
- Modify: `src-tauri/src/commands/agent.rs`
- Modify: `src-tauri/src/lib.rs`

- [ ] **Step 1: 写失败的 DTO 与映射测试**

在 `src-tauri/src/dto.rs` 的测试模块中加入：

```rust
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
```

在 `src-tauri/src/commands/agent.rs` 的测试模块中加入：

```rust
    use klyro_agent::probe::{ProbeOutcome, ProbeReport};

    fn report(outcome: ProbeOutcome) -> ProbeReport {
        ProbeReport {
            outcome,
            latency_ms: 7,
        }
    }

    #[test]
    fn test_result_maps_every_outcome_to_a_user_message() {
        let ok = super::test_result(report(ProbeOutcome::Ok));
        assert!(ok.ok);
        assert_eq!(ok.kind, "ok");
        assert_eq!(ok.latency_ms, 7);

        assert_eq!(
            super::test_result(report(ProbeOutcome::Auth)).kind,
            "auth"
        );
        assert_eq!(
            super::test_result(report(ProbeOutcome::NotFound)).kind,
            "not_found"
        );
        assert_eq!(
            super::test_result(report(ProbeOutcome::Network)).kind,
            "network"
        );
        assert_eq!(
            super::test_result(report(ProbeOutcome::Timeout)).kind,
            "timeout"
        );
        assert_eq!(
            super::test_result(report(ProbeOutcome::Config("bad url".into()))).kind,
            "config"
        );
        assert_eq!(
            super::test_result(report(ProbeOutcome::Server { status: 503 })).kind,
            "server"
        );
        assert_eq!(
            super::test_result(report(ProbeOutcome::Http { status: 418 })).kind,
            "other"
        );
        assert_eq!(
            super::test_result(report(ProbeOutcome::InvalidResponse("bad".into()))).kind,
            "other"
        );
        assert_eq!(
            super::test_result(report(ProbeOutcome::Other("x".into()))).kind,
            "other"
        );

        let limited = super::test_result(report(ProbeOutcome::RateLimit {
            retry_after: Some(5),
        }));
        assert_eq!(limited.kind, "rate_limit");
        assert!(limited.message.contains("5"));
    }
```

- [ ] **Step 2: 运行测试，确认编译失败**

Run: `cargo test -p klyro --lib dto::tests::agent`

Expected: FAIL，`AgentTestConnectionRequest` / `AgentTestConnectionResult` / `test_result` 未定义。

- [ ] **Step 3: 加 DTO**

`src-tauri/src/dto.rs` 在 `TestConnectionResult` 之后加入：

```rust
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
```

- [ ] **Step 4: 依赖 Agent crate**

`src-tauri/Cargo.toml` 的 `[dependencies]` 中加入：

```toml
klyro-agent = { path = "../crates/klyro-agent" }
```

- [ ] **Step 5: 写命令与映射**

`src-tauri/src/commands/agent.rs` 顶部改为：

```rust
//! Agent 配置凭据与连接测试命令。
//!
//! API Key 只在 keyring 与本进程内存中出现；任何日志只记录 profile id 与结果。

use secrecy::ExposeSecret;
use tauri::State;

use klyro_agent::probe::{classify_error, probe, ProbeOutcome, ProbeReport};
use klyro_agent::provider::OpenAiProvider;

use crate::commands::with_store_and_vault;
use crate::dto::{AgentTestConnectionRequest, AgentTestConnectionResult, CredentialState};
use crate::error::CommandError;
use crate::state::AppState;
use crate::vault::{agent_api_key_account, CredentialStore};
```

在 `agent_clear_api_key` 之后加入：

```rust
#[tauri::command]
pub async fn agent_test_connection(
    state: State<'_, AppState>,
    request: AgentTestConnectionRequest,
) -> Result<AgentTestConnectionResult, CommandError> {
    let typed_key = request
        .api_key
        .as_deref()
        .map(str::trim)
        .filter(|key| !key.is_empty());

    let key = match typed_key {
        Some(key) => secrecy::SecretString::from(key.to_string()),
        None => {
            let profile_id = request.profile_id.clone();
            let stored = with_store_and_vault(state.inner(), move |store, vault| {
                ensure_profile(store, &profile_id)?;
                Ok(vault.get(&agent_api_key_account(&profile_id))?)
            })
            .await?;
            match stored {
                Some(key) => key,
                None => {
                    return Ok(AgentTestConnectionResult {
                        ok: false,
                        kind: "missing_key".into(),
                        message: "尚未保存 API Key".into(),
                        latency_ms: 0,
                    })
                }
            }
        }
    };

    let provider = match OpenAiProvider::new(
        request.base_url.trim(),
        key.expose_secret(),
        request.model.trim(),
    ) {
        Ok(provider) => provider,
        Err(error) => {
            let result = test_result(ProbeReport {
                outcome: classify_error(&error),
                latency_ms: 0,
            });
            log::info!("agent connection test: kind={}", result.kind);
            return Ok(result);
        }
    };

    let result = test_result(probe(&provider).await);
    log::info!(
        "agent connection test: kind={} latency_ms={}",
        result.kind,
        result.latency_ms
    );
    Ok(result)
}

fn test_result(report: ProbeReport) -> AgentTestConnectionResult {
    let latency_ms = report.latency_ms;
    let (ok, kind, message) = match report.outcome {
        ProbeOutcome::Ok => (true, "ok", "连接成功".to_string()),
        ProbeOutcome::Auth => (false, "auth", "API Key 无效或无权限".to_string()),
        ProbeOutcome::NotFound => (
            false,
            "not_found",
            "Base URL 或模型名不存在".to_string(),
        ),
        ProbeOutcome::RateLimit { retry_after } => {
            let message = match retry_after {
                Some(seconds) => format!("触发限流，请 {seconds} 秒后重试"),
                None => "触发限流，请稍后重试".to_string(),
            };
            (false, "rate_limit", message)
        }
        ProbeOutcome::Network => (
            false,
            "network",
            "网络不可达，请检查 Base URL 与网络".to_string(),
        ),
        ProbeOutcome::Timeout => (false, "timeout", "请求超时".to_string()),
        ProbeOutcome::Config(message) => (false, "config", message),
        ProbeOutcome::Server { status } => (
            false,
            "server",
            format!("模型服务暂时不可用（HTTP {status}）"),
        ),
        ProbeOutcome::Http { status } => (false, "other", format!("请求失败（HTTP {status}）")),
        ProbeOutcome::InvalidResponse(message) => {
            (false, "other", format!("响应格式异常：{message}"))
        }
        ProbeOutcome::Other(message) => (false, "other", message),
    };
    AgentTestConnectionResult {
        ok,
        kind: kind.to_string(),
        message,
        latency_ms,
    }
}
```

- [ ] **Step 6: 注册命令**

`src-tauri/src/lib.rs` 的 `invoke_handler` 中，在 `commands::agent::agent_clear_api_key,` 之后加入：

```rust
            commands::agent::agent_test_connection,
```

- [ ] **Step 7: 运行测试，确认通过**

Run: `cargo test -p klyro --lib`

Expected: PASS（原有命令测试 + agent 5 项：3 个 Key 测试、2 个映射/序列化测试）。

- [ ] **Step 8: 提交**

```bash
git add src-tauri/Cargo.toml Cargo.lock src-tauri/src/dto.rs src-tauri/src/commands/agent.rs src-tauri/src/lib.rs
git commit -m "feat(app): add agent connection test command"
```

---

## Task 9: 前端类型、IPC 封装、Store 与默认值

**Files:**
- Modify: `src/ipc/types.ts`
- Modify: `src/ipc/commands.ts`
- Modify: `src/store/app-store.ts`
- Modify: `src/lib/settings-draft.ts`
- Test: `src/store/app-store.test.ts`
- Test: `src/lib/settings-draft.test.ts`

- [ ] **Step 1: 写前端 Agent 默认值与草稿测试（先失败）**

`src/lib/settings-draft.test.ts`：把现有的 `SettingsDraft` import 改为同时导入 `DEFAULT_AGENT_SETTINGS`，用它补全 fixture，并新增深拷贝测试：

```ts
import { DEFAULT_AGENT_SETTINGS, SettingsDraft } from "./settings-draft";
```

`defaultSettings` 对象末尾加入：

```ts
  agent: DEFAULT_AGENT_SETTINGS,
```

在 `describe("SettingsDraft", ...)` 内新增：

```ts
  it("tracks nested agent profile edits and reverts them", () => {
    const draft = new SettingsDraft(defaultSettings);
    const profiles = draft.draft.agent.profiles.map((profile, index) =>
      index === 0 ? { ...profile, model: "custom-model" } : profile,
    );
    draft.set({ agent: { ...draft.draft.agent, profiles } });

    expect(draft.isDirty()).toBe(true);
    expect(draft.base.agent.profiles[0].model).toBe("deepseek-chat");
    expect(draft.draft.agent.profiles[0].model).toBe("custom-model");

    draft.revert();
    expect(draft.draft.agent.profiles[0].model).toBe("deepseek-chat");
    expect(draft.isDirty()).toBe(false);
  });
```

- [ ] **Step 2: 运行测试，确认失败**

Run: `npx vitest run src/lib/settings-draft.test.ts`

Expected: FAIL，`DEFAULT_AGENT_SETTINGS` 未导出，`AppSettings.agent` 不存在。

- [ ] **Step 3: 扩展前端类型**

`src/ipc/types.ts` 在 `AppSettings` 之前加入：

```ts
export type AgentPreset = "openai" | "deepseek" | "dashscope" | "moonshot" | "custom";
export type AgentMode = "auto" | "plan" | "flow";

export interface AgentProfile {
  id: string;
  name: string;
  preset: AgentPreset;
  baseUrl: string;
  model: string;
}

export interface AgentSettings {
  enabled: boolean;
  activeProfileId: string;
  profiles: AgentProfile[];
  defaultMode: AgentMode;
  maxSteps: number;
  readTimeoutSeconds: number;
  writeTimeoutSeconds: number;
  maxOutputKb: number;
}
```

`AppSettings` 接口末尾加入：

```ts
  agent: AgentSettings;
```

在 `TestConnectionResult` 之后加入：

```ts
export type AgentTestKind =
  | "ok"
  | "auth"
  | "not_found"
  | "rate_limit"
  | "network"
  | "timeout"
  | "missing_key"
  | "config"
  | "server"
  | "other";

export interface AgentTestConnectionRequest {
  profileId: string;
  baseUrl: string;
  model: string;
  /** 未保存的新 Key；留空时后端使用已保存的 Key。 */
  apiKey?: string;
}

export interface AgentTestConnectionResult {
  ok: boolean;
  kind: AgentTestKind;
  message: string;
  latencyMs: number;
}
```

- [ ] **Step 4: 默认值与深比较**

`src/lib/settings-draft.ts` 的 import 改为：

```ts
import type { AgentSettings, AppSettings } from "../ipc/types";
```

在 `DEFAULT_SETTINGS` 之前加入：

```ts
/** Mirrors the backend `AgentSettings::default()` values. */
export const DEFAULT_AGENT_SETTINGS: AgentSettings = {
  enabled: true,
  activeProfileId: "default",
  profiles: [
    {
      id: "default",
      name: "DeepSeek",
      preset: "deepseek",
      baseUrl: "https://api.deepseek.com",
      model: "deepseek-chat",
    },
  ],
  defaultMode: "auto",
  maxSteps: 20,
  readTimeoutSeconds: 30,
  writeTimeoutSeconds: 120,
  maxOutputKb: 64,
};
```

`DEFAULT_SETTINGS` 末尾加入：

```ts
  agent: cloneAgent(DEFAULT_AGENT_SETTINGS),
```

在 `function cloneSettings` 之前加入：

```ts
function cloneAgent(agent: AgentSettings): AgentSettings {
  return {
    ...agent,
    profiles: agent.profiles.map((profile) => ({ ...profile })),
  };
}

function agentEqual(a: AgentSettings, b: AgentSettings): boolean {
  return (
    a.enabled === b.enabled &&
    a.activeProfileId === b.activeProfileId &&
    a.defaultMode === b.defaultMode &&
    a.maxSteps === b.maxSteps &&
    a.readTimeoutSeconds === b.readTimeoutSeconds &&
    a.writeTimeoutSeconds === b.writeTimeoutSeconds &&
    a.maxOutputKb === b.maxOutputKb &&
    a.profiles.length === b.profiles.length &&
    a.profiles.every((profile, index) => {
      const other = b.profiles[index];
      return (
        profile.id === other.id &&
        profile.name === other.name &&
        profile.preset === other.preset &&
        profile.baseUrl === other.baseUrl &&
        profile.model === other.model
      );
    })
  );
}
```

`cloneSettings` 改为：

```ts
function cloneSettings(settings: AppSettings): AppSettings {
  return {
    ...settings,
    shortcuts: { ...settings.shortcuts },
    agent: cloneAgent(settings.agent),
  };
}
```

`settingsEqual` 在 `shortcutMapsEqual(...)` 之后加入：

```ts
    agentEqual(a.agent, b.agent)
```

注意：`agentEqual(...)` 前需要保留 `&&`，最终形如：

```ts
    a.confirmRiskyPaste === b.confirmRiskyPaste &&
    shortcutMapsEqual(a.shortcuts, b.shortcuts) &&
    agentEqual(a.agent, b.agent)
```

- [ ] **Step 5: 加 IPC 封装**

`src/ipc/commands.ts` 的 `AppApi` 接口在 `getAppInfo` 之后加入：

```ts
  agentApiKeyState(profileId: string): Promise<CredentialState>;
  /** Writes the key to the OS credential store; never persists it in SQLite. */
  agentSetApiKey(profileId: string, apiKey: string): Promise<void>;
  agentClearApiKey(profileId: string): Promise<void>;
  agentTestConnection(
    request: AgentTestConnectionRequest,
  ): Promise<AgentTestConnectionResult>;
```

import 列表加入：

```ts
  AgentTestConnectionRequest,
  AgentTestConnectionResult,
  CredentialState,
```

实现对象在 `getAppInfo` 之后加入：

```ts
  agentApiKeyState: (profileId) =>
    call<CredentialState>("agent_api_key_state", { profileId }),
  agentSetApiKey: (profileId, apiKey) =>
    call<void>("agent_set_api_key", { profileId, apiKey }),
  agentClearApiKey: (profileId) =>
    call<void>("agent_clear_api_key", { profileId }),
  agentTestConnection: (request) =>
    call<AgentTestConnectionResult>("agent_test_connection", { request }),
```

- [ ] **Step 6: 加 AppStore 委托**

`src/store/app-store.ts` 的 import 加入：

```ts
  AgentTestConnectionRequest,
  AgentTestConnectionResult,
  CredentialState,
```

在 `getAppInfo` 之前加入：

```ts
  /** Reads whether an Agent profile has an API key in the OS credential store. */
  async getAgentApiKeyState(profileId: string): Promise<CredentialState> {
    try {
      return await this.api.agentApiKeyState(profileId);
    } catch (error) {
      throw toIpcError(error);
    }
  }

  /** Writes an Agent API key to the OS credential store. */
  async saveAgentApiKey(profileId: string, apiKey: string): Promise<void> {
    try {
      await this.api.agentSetApiKey(profileId, apiKey);
    } catch (error) {
      throw toIpcError(error);
    }
  }

  async clearAgentApiKey(profileId: string): Promise<void> {
    try {
      await this.api.agentClearApiKey(profileId);
    } catch (error) {
      throw toIpcError(error);
    }
  }

  async testAgentConnection(
    request: AgentTestConnectionRequest,
  ): Promise<AgentTestConnectionResult> {
    try {
      return await this.api.agentTestConnection(request);
    } catch (error) {
      throw toIpcError(error);
    }
  }
```

- [ ] **Step 7: 更新 `app-store.test.ts`**

顶部 import 加入：

```ts
import { DEFAULT_AGENT_SETTINGS } from "../lib/settings-draft";
```

`settings()` 返回值在 `shortcuts: {},` 之后加入：

```ts
    agent: DEFAULT_AGENT_SETTINGS,
```

`makeApi` 在 `getAppInfo` 之后加入：

```ts
    agentApiKeyState: vi.fn(async () => "present" as const),
    agentSetApiKey: vi.fn(async () => undefined),
    agentClearApiKey: vi.fn(async () => undefined),
    agentTestConnection: vi.fn(),
```

在 `describe("AppStore", ...)` 内新增：

```ts
  it("delegates agent key and connection calls", async () => {
    const api = makeApi({
      agentApiKeyState: vi.fn(async () => "missing" as const),
      agentSetApiKey: vi.fn(async () => undefined),
      agentClearApiKey: vi.fn(async () => undefined),
      agentTestConnection: vi.fn(async () => ({
        ok: true,
        kind: "ok" as const,
        message: "连接成功",
        latencyMs: 3,
      })),
    });
    const store = new AppStore(api);

    await expect(store.getAgentApiKeyState("default")).resolves.toBe("missing");
    await store.saveAgentApiKey("default", "sk-test");
    await store.clearAgentApiKey("default");
    await expect(
      store.testAgentConnection({
        profileId: "default",
        baseUrl: "https://api.deepseek.com",
        model: "deepseek-chat",
      }),
    ).resolves.toMatchObject({ ok: true });

    expect(api.agentSetApiKey).toHaveBeenCalledWith("default", "sk-test");
    expect(api.agentClearApiKey).toHaveBeenCalledWith("default");
  });
```

- [ ] **Step 8: 运行前端测试**

Run: `npx tsc --noEmit` 和 `npx vitest run src/lib/settings-draft.test.ts src/store/app-store.test.ts`

Expected: PASS。`settings-dialog.test.ts` 此时仍会因 fixture 缺 `agent` 和 `AppApi` 缺方法而编译失败，Task 10 修复。

- [ ] **Step 9: 提交**

```bash
git add src/ipc/types.ts src/ipc/commands.ts src/store/app-store.ts src/lib/settings-draft.ts src/lib/settings-draft.test.ts src/store/app-store.test.ts
git commit -m "feat(ui): add agent settings types and ipc"
```

---

## Task 10: 设置页 Agent 标签

**Files:**
- Create: `src/views/settings-section.ts`
- Create: `src/views/agent-settings.ts`
- Modify: `src/views/settings-dialog.ts`
- Modify: `src/styles/views/settings.css`
- Create: `src/views/agent-settings.test.ts`
- Test: `src/views/settings-dialog.test.ts`

- [ ] **Step 1: 抽出共享设置辅助函数**

`src/views/settings-section.ts` 全文：

```ts
/** Shared building blocks for the settings dialog and its sub-panels. */

import { el, icon } from "../lib/dom";

export function settingsSection(title: string, children: Node[]): HTMLElement {
  return el("section", "qs-settings-section", [
    el("div", "qs-settings-section__title", [title]),
    ...children,
  ]);
}

export function settingsNote(iconId: string, text: string): HTMLElement {
  return el("div", "qs-settings-note", [
    icon(iconId),
    el("span", undefined, [text]),
  ]);
}

export function textInput(
  id: string,
  value: string,
  placeholder: string,
): HTMLInputElement {
  const input = document.createElement("input");
  input.id = id;
  input.className = "qs-input";
  input.type = "text";
  input.value = value;
  input.placeholder = placeholder;
  input.spellcheck = false;
  return input;
}

export function selectInput(id: string): HTMLSelectElement {
  const select = document.createElement("select");
  select.id = id;
  select.className = "qs-select";
  return select;
}

export function checkRow(
  id: string,
  checked: boolean,
  label: string,
  description: string,
): { root: HTMLLabelElement; input: HTMLInputElement } {
  const input = document.createElement("input");
  input.type = "checkbox";
  input.id = id;
  input.checked = checked;
  const root = el("label", "qs-settings-check", [
    input,
    el("span", undefined, [label, el("small", undefined, [description])]),
  ]);
  return { root, input };
}
```

`src/views/settings-dialog.ts`：

1. 删除本地的 `settingsSection`、`settingsNote`、`textInput`、`selectInput`、`checkRow` 定义（文件原 83–92、141–177 行）。
2. 在 import 区加入：

```ts
import {
  checkRow,
  selectInput,
  settingsNote,
  settingsSection,
  textInput,
} from "./settings-section";
```

- [ ] **Step 2: 写 Agent 面板失败的测试**

`src/views/agent-settings.test.ts` 全文：

```ts
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AgentProfile,
  AgentSettings,
  AgentTestConnectionResult,
  CredentialState,
} from "../ipc/types";
import { DEFAULT_AGENT_SETTINGS } from "../lib/settings-draft";
import { createAgentSettingsPanel } from "./agent-settings";

function makeAgent(): AgentSettings {
  return {
    ...DEFAULT_AGENT_SETTINGS,
    profiles: DEFAULT_AGENT_SETTINGS.profiles.map((profile) => ({ ...profile })),
  };
}

function setup(overrides: {
  keyState?: CredentialState;
  testResult?: AgentTestConnectionResult;
} = {}) {
  let agent = makeAgent();
  const getApiKeyState = vi.fn(async () => overrides.keyState ?? "present");
  const saveApiKey = vi.fn(async () => undefined);
  const clearApiKey = vi.fn(async () => undefined);
  const testConnection = vi.fn(
    async () =>
      overrides.testResult ?? {
        ok: true,
        kind: "ok" as const,
        message: "连接成功",
        latencyMs: 8,
      },
  );
  const setProfileCalls: Array<Partial<AgentProfile>> = [];

  const panel = createAgentSettingsPanel({
    getAgent: () => agent,
    setAgent: (patch) => {
      agent = { ...agent, ...patch };
    },
    setProfile: (patch) => {
      setProfileCalls.push(patch);
      agent = {
        ...agent,
        profiles: agent.profiles.map((profile, index) =>
          index === 0 ? { ...profile, ...patch } : profile,
        ),
      };
    },
    getApiKeyState,
    saveApiKey,
    clearApiKey,
    testConnection,
  });
  document.body.append(panel.element);

  return {
    panel,
    getAgent: () => agent,
    getApiKeyState,
    saveApiKey,
    clearApiKey,
    testConnection,
    setProfileCalls,
  };
}

function query<T extends HTMLElement>(selector: string): T {
  const node = document.querySelector<T>(selector);
  if (!node) {
    throw new Error(`missing element ${selector}`);
  }
  return node;
}

function button(label: string): HTMLButtonElement {
  const node = Array.from(
    document.querySelectorAll<HTMLButtonElement>("button"),
  ).find((candidate) => candidate.textContent?.trim() === label);
  if (!node) {
    throw new Error(`missing button ${label}`);
  }
  return node;
}

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  document.body.replaceChildren();
});

describe("AgentSettingsPanel", () => {
  it("fills base url and model when a preset is chosen", () => {
    const { panel } = setup();
    const preset = query<HTMLSelectElement>("#qs-settings-agent-preset");

    preset.value = "openai";
    preset.dispatchEvent(new Event("change"));

    expect(panel.validate()).toBeNull();
    expect(query<HTMLInputElement>("#qs-settings-agent-base-url").value).toBe(
      "https://api.openai.com/v1",
    );
    expect(query<HTMLInputElement>("#qs-settings-agent-model").value).toBe(
      "gpt-4o-mini",
    );
  });

  it("writes base url, model and mode edits into the draft", () => {
    const { getAgent } = setup();
    const baseUrl = query<HTMLInputElement>("#qs-settings-agent-base-url");
    baseUrl.value = "https://example.com/v1";
    baseUrl.dispatchEvent(new Event("input"));
    const model = query<HTMLInputElement>("#qs-settings-agent-model");
    model.value = "custom-model";
    model.dispatchEvent(new Event("input"));
    const mode = query<HTMLSelectElement>("#qs-settings-agent-mode");
    mode.value = "plan";
    mode.dispatchEvent(new Event("change"));

    expect(getAgent().profiles[0].baseUrl).toBe("https://example.com/v1");
    expect(getAgent().profiles[0].model).toBe("custom-model");
    expect(getAgent().defaultMode).toBe("plan");
  });

  it("saves and clears the api key without touching settings", async () => {
    const { saveApiKey, clearApiKey, getApiKeyState } = setup({
      keyState: "missing",
    });
    const input = query<HTMLInputElement>("#qs-settings-agent-key");

    input.value = " sk-test ";
    button("保存 Key").click();
    await settle();

    expect(saveApiKey).toHaveBeenCalledWith("default", "sk-test");
    expect(input.value).toBe("");
    await settle();
    expect(getApiKeyState).toHaveBeenCalledTimes(2);

    button("清除 Key").click();
    await settle();
    expect(clearApiKey).toHaveBeenCalledWith("default");
  });

  it("tests the draft configuration with an unsaved key", async () => {
    const { testConnection } = setup({
      testResult: {
        ok: false,
        kind: "auth",
        message: "API Key 无效或无权限",
        latencyMs: 12,
      },
    });
    query<HTMLInputElement>("#qs-settings-agent-key").value = "sk-typed";

    button("测试连接").click();
    await settle();

    expect(testConnection).toHaveBeenCalledWith({
      profileId: "default",
      baseUrl: "https://api.deepseek.com",
      model: "deepseek-chat",
      apiKey: "sk-typed",
    });
    const status = query<HTMLElement>(".qs-agent-test-result");
    expect(status.textContent).toContain("API Key 无效");
    expect(status.classList.contains("is-error")).toBe(true);
  });

  it("rejects an invalid base url when the agent is enabled", () => {
    const { panel } = setup();
    const baseUrl = query<HTMLInputElement>("#qs-settings-agent-base-url");
    baseUrl.value = "api.deepseek.com";
    baseUrl.dispatchEvent(new Event("input"));

    expect(panel.validate()).toContain("http://");

    const enabled = query<HTMLInputElement>("#qs-settings-agent-enabled");
    enabled.checked = false;
    enabled.dispatchEvent(new Event("change"));
    expect(panel.validate()).toBeNull();
  });
});
```

- [ ] **Step 3: 运行测试，确认失败**

Run: `npx vitest run src/views/agent-settings.test.ts`

Expected: FAIL，`./agent-settings` 不存在。

- [ ] **Step 4: 写 Agent 面板**

`src/views/agent-settings.ts` 全文：

```ts
/**
 * Agent settings tab: provider preset, base URL, model, mode, API key and a
 * one-shot connection test. Configuration edits go through the settings draft;
 * the API key is written to the OS credential store immediately.
 */

import { createField } from "../components/field";
import { toIpcError } from "../ipc/errors";
import type {
  AgentMode,
  AgentPreset,
  AgentProfile,
  AgentSettings,
  AgentTestConnectionRequest,
  AgentTestConnectionResult,
  CredentialState,
} from "../ipc/types";
import { el, icon, showToast } from "../lib/dom";
import {
  checkRow,
  selectInput,
  settingsNote,
  settingsSection,
  textInput,
} from "./settings-section";

export interface AgentSettingsPanelOptions {
  getAgent(): AgentSettings;
  setAgent(patch: Partial<AgentSettings>): void;
  setProfile(patch: Partial<AgentProfile>): void;
  getApiKeyState(profileId: string): Promise<CredentialState>;
  saveApiKey(profileId: string, apiKey: string): Promise<void>;
  clearApiKey(profileId: string): Promise<void>;
  testConnection(
    request: AgentTestConnectionRequest,
  ): Promise<AgentTestConnectionResult>;
}

export interface AgentSettingsPanel {
  element: HTMLElement;
  /** Re-reads the draft (after a revert or a failed save). */
  refresh(): void;
  /** Returns a user-facing error, or null when the draft may be saved. */
  validate(): string | null;
}

const PRESETS: ReadonlyArray<{
  value: AgentPreset;
  label: string;
  baseUrl: string;
  model: string;
}> = [
  {
    value: "openai",
    label: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
  },
  {
    value: "deepseek",
    label: "DeepSeek",
    baseUrl: "https://api.deepseek.com",
    model: "deepseek-chat",
  },
  {
    value: "dashscope",
    label: "通义 DashScope（兼容模式）",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    model: "qwen-plus",
  },
  {
    value: "moonshot",
    label: "Moonshot",
    baseUrl: "https://api.moonshot.cn/v1",
    model: "moonshot-v1-8k",
  },
  {
    value: "custom",
    label: "自定义 / Ollama",
    baseUrl: "",
    model: "",
  },
];

const MODES: ReadonlyArray<{ value: AgentMode; label: string }> = [
  { value: "auto", label: "自动识别" },
  { value: "plan", label: "先计划后执行" },
  { value: "flow", label: "边执行边观察" },
];

export function createAgentSettingsPanel(
  options: AgentSettingsPanelOptions,
): AgentSettingsPanel {
  const currentAgent = () => options.getAgent();
  const currentProfile = (): AgentProfile => {
    const agent = currentAgent();
    return (
      agent.profiles[0] ?? {
        id: agent.activeProfileId,
        name: "",
        preset: "custom",
        baseUrl: "",
        model: "",
      }
    );
  };

  const enabledCheck = checkRow(
    "qs-settings-agent-enabled",
    currentAgent().enabled,
    "启用 Agent",
    "关闭后不在终端里显示 Agent 入口，也不会发起模型请求",
  );
  enabledCheck.input.addEventListener("change", () => {
    options.setAgent({ enabled: enabledCheck.input.checked });
  });

  const presetSelect = selectInput("qs-settings-agent-preset");
  for (const preset of PRESETS) {
    const node = document.createElement("option");
    node.value = preset.value;
    node.textContent = preset.label;
    presetSelect.append(node);
  }
  presetSelect.addEventListener("change", () => {
    const preset = PRESETS.find((item) => item.value === presetSelect.value);
    if (!preset) {
      return;
    }
    options.setProfile({
      preset: preset.value,
      ...(preset.value === "custom"
        ? {}
        : { baseUrl: preset.baseUrl, model: preset.model }),
    });
    syncProfileInputs();
  });

  const baseUrlInput = textInput(
    "qs-settings-agent-base-url",
    "",
    "https://api.deepseek.com",
  );
  baseUrlInput.addEventListener("input", () => {
    options.setProfile({ baseUrl: baseUrlInput.value });
  });

  const modelInput = textInput(
    "qs-settings-agent-model",
    "",
    "deepseek-chat",
  );
  modelInput.addEventListener("input", () => {
    options.setProfile({ model: modelInput.value });
  });

  const modeSelect = selectInput("qs-settings-agent-mode");
  for (const mode of MODES) {
    const node = document.createElement("option");
    node.value = mode.value;
    node.textContent = mode.label;
    modeSelect.append(node);
  }
  modeSelect.addEventListener("change", () => {
    options.setAgent({ defaultMode: modeSelect.value as AgentMode });
  });

  const keyInput = textInput("qs-settings-agent-key", "", "输入新的 API Key");
  keyInput.type = "password";
  keyInput.autocomplete = "off";

  const keyStateLabel = el("span", "qs-agent-key-state", ["读取中…"]);
  const saveKeyButton = el("button", "qs-btn qs-btn-secondary", ["保存 Key"]);
  saveKeyButton.type = "button";
  const clearKeyButton = el("button", "qs-btn qs-btn-secondary", ["清除 Key"]);
  clearKeyButton.type = "button";

  const testButton = el("button", "qs-btn qs-btn-secondary", [
    icon("i-plug"),
    "测试连接",
  ]);
  testButton.type = "button";
  const testStatus = el("div", "qs-agent-test-result", ["尚未测试"]);

  function syncProfileInputs(): void {
    const profile = currentProfile();
    presetSelect.value = profile.preset;
    baseUrlInput.value = profile.baseUrl;
    modelInput.value = profile.model;
  }

  function refresh(): void {
    enabledCheck.input.checked = currentAgent().enabled;
    modeSelect.value = currentAgent().defaultMode;
    syncProfileInputs();
  }

  async function refreshKeyState(): Promise<void> {
    let state: CredentialState = "unavailable";
    try {
      state = await options.getApiKeyState(currentProfile().id);
    } catch {
      state = "unavailable";
    }
    keyStateLabel.textContent =
      state === "present"
        ? "已保存"
        : state === "missing"
          ? "未保存"
          : "凭据库不可用";
  }

  async function saveKey(): Promise<void> {
    const key = keyInput.value.trim();
    if (!key) {
      showToast("error", "请输入 API Key");
      return;
    }
    saveKeyButton.disabled = true;
    try {
      await options.saveApiKey(currentProfile().id, key);
      keyInput.value = "";
      await refreshKeyState();
      showToast("success", "API Key 已保存", "凭据只保存在本机系统凭据库");
    } catch (error) {
      showToast("error", "保存 API Key 失败", toIpcError(error).message);
    } finally {
      saveKeyButton.disabled = false;
    }
  }

  async function clearKey(): Promise<void> {
    clearKeyButton.disabled = true;
    try {
      await options.clearApiKey(currentProfile().id);
      await refreshKeyState();
      showToast("success", "API Key 已清除");
    } catch (error) {
      showToast("error", "清除 API Key 失败", toIpcError(error).message);
    } finally {
      clearKeyButton.disabled = false;
    }
  }

  function setTestStatus(
    state: "idle" | "pending" | "ok" | "error",
    message: string,
  ): void {
    testStatus.textContent = message;
    testStatus.classList.toggle("is-ok", state === "ok");
    testStatus.classList.toggle("is-error", state === "error");
    testStatus.classList.toggle("is-pending", state === "pending");
  }

  async function testConnection(): Promise<void> {
    const profile = currentProfile();
    if (!/^https?:\/\//i.test(profile.baseUrl.trim())) {
      setTestStatus("error", "Base URL 需以 http:// 或 https:// 开头");
      return;
    }
    if (!profile.model.trim()) {
      setTestStatus("error", "请先填写模型名");
      return;
    }

    const apiKey = keyInput.value.trim();
    testButton.disabled = true;
    setTestStatus("pending", "正在测试…");
    try {
      const result = await options.testConnection({
        profileId: profile.id,
        baseUrl: profile.baseUrl.trim(),
        model: profile.model.trim(),
        apiKey: apiKey || undefined,
      });
      setTestStatus(
        result.ok ? "ok" : "error",
        result.ok ? `${result.message} · ${result.latencyMs} ms` : result.message,
      );
    } catch (error) {
      setTestStatus("error", toIpcError(error).message);
    } finally {
      testButton.disabled = false;
    }
  }

  saveKeyButton.addEventListener("click", () => {
    void saveKey();
  });
  clearKeyButton.addEventListener("click", () => {
    void clearKey();
  });
  testButton.addEventListener("click", () => {
    void testConnection();
  });

  const configGrid = el("div", "qs-settings-grid", [
    createField({
      label: "Provider 预设",
      control: presetSelect,
      controlId: presetSelect.id,
    }).root,
    createField({
      label: "Base URL",
      control: baseUrlInput,
      controlId: baseUrlInput.id,
      hint: "OpenAI 兼容地址，末尾不需要 /chat/completions。",
      full: true,
    }).root,
    createField({
      label: "模型",
      control: modelInput,
      controlId: modelInput.id,
      hint: "使用该服务实际提供的模型名。",
    }).root,
    createField({
      label: "默认模式",
      control: modeSelect,
      controlId: modeSelect.id,
    }).root,
  ]);

  const keyRow = el("div", "qs-agent-key-row", [
    keyInput,
    saveKeyButton,
    clearKeyButton,
    keyStateLabel,
  ]);
  const testRow = el("div", "qs-agent-test-row", [testButton, testStatus]);

  const element = el("div", "qs-settings__panel", [
    settingsSection("Agent 配置", [enabledCheck.root, configGrid]),
    settingsSection("API Key", [
      keyRow,
      settingsNote(
        "i-shield-check",
        "Key 只写入系统凭据库，不进入 SQLite；输入新 Key 后即使配置尚未保存也可以测试连接。",
      ),
    ]),
    settingsSection("连接测试", [testRow]),
  ]);
  element.id = "qs-settings-panel-agent";

  refresh();
  void refreshKeyState();

  return {
    element,
    refresh,
    validate() {
      const agent = currentAgent();
      if (!agent.enabled) {
        return null;
      }
      const profile = currentProfile();
      if (!/^https?:\/\//i.test(profile.baseUrl.trim())) {
        return "Base URL 需以 http:// 或 https:// 开头";
      }
      if (!profile.model.trim()) {
        return "模型名不能为空";
      }
      return null;
    },
  };
}
```

- [ ] **Step 5: 接入设置弹框**

`src/views/settings-dialog.ts`：

1. `SettingsTab` 改为：

```ts
type SettingsTab = "appearance" | "terminal" | "agent" | "shortcuts" | "about";
```

2. `TAB_DEFS` 在终端之后加入：

```ts
  { id: "agent", label: "Agent" },
```

3. import 加入：

```ts
import { createAgentSettingsPanel } from "./agent-settings";
```

4. 在 `terminalPanel` 定义之后加入：

```ts
  // ---- Agent panel ----
  const agentSettingsPanel = createAgentSettingsPanel({
    getAgent: () => draft.draft.agent,
    setAgent: (patch) => {
      draft.set({ agent: { ...draft.draft.agent, ...patch } });
    },
    setProfile: (patch) => {
      const agent = draft.draft.agent;
      const profiles = agent.profiles.map((profile, index) =>
        index === 0 ? { ...profile, ...patch } : profile,
      );
      draft.set({ agent: { ...agent, profiles } });
    },
    getApiKeyState: (profileId) => store.getAgentApiKeyState(profileId),
    saveApiKey: (profileId, apiKey) =>
      store.saveAgentApiKey(profileId, apiKey),
    clearApiKey: (profileId) => store.clearAgentApiKey(profileId),
    testConnection: (request) => store.testAgentConnection(request),
  });
  const agentPanel = agentSettingsPanel.element;
```

5. `panelIds` 加入：

```ts
    agent: agentPanel,
```

6. `panelHost` 的子节点在 `terminalPanel` 之后加入 `agentPanel`：

```ts
  const panelHost = el("div", "qs-settings__panels", [
    appearancePanel,
    terminalPanel,
    agentPanel,
    shortcutsPanel,
    aboutPanel,
  ]);
```

7. `save()` 中 `normalizeTerminalDraft();` 之后加入：

```ts
    const agentError = agentSettingsPanel.validate();
    if (agentError) {
      setStatus(agentError);
      selectTab("agent");
      return;
    }
```

8. `save()` 的 catch 分支在 `syncTerminalControls();` 之后加入：

```ts
      agentSettingsPanel.refresh();
```

9. 对话框描述改为：

```ts
    description: "外观、终端与 Agent 偏好保存在本机；终端设置保存后立即生效。",
```

10. 保存成功 toast 改为：

```ts
      showToast("success", "设置已保存", "外观、终端与 Agent 设置已更新");
```

- [ ] **Step 6: 加样式**

在 `src/styles/views/settings.css` 的 `@media (max-width: 720px)` 之前加入：

```css
  /* ---- Agent tab ---- */
  .qs-agent-key-row {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .qs-agent-key-row .qs-input {
    flex: 1;
    min-width: 200px;
  }
  .qs-agent-key-state {
    font-size: 10px;
    color: var(--qs-color-text-faint);
    white-space: nowrap;
  }
  .qs-agent-test-row {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
  }
  .qs-agent-test-result {
    flex: 1;
    min-width: 160px;
    font-size: 11px;
    line-height: 1.45;
    color: var(--qs-color-text-muted);
    overflow-wrap: anywhere;
  }
  .qs-agent-test-result.is-ok {
    color: var(--qs-color-success);
  }
  .qs-agent-test-result.is-error {
    color: var(--qs-color-danger);
  }
  .qs-agent-test-result.is-pending {
    color: var(--qs-color-text-faint);
  }
```

- [ ] **Step 7: 更新设置弹框测试 fixture 与集成测试**

`src/views/settings-dialog.test.ts`：

1. import 加入：

```ts
import { DEFAULT_AGENT_SETTINGS } from "../lib/settings-draft";
```

2. `defaultSettings` 末尾加入：

```ts
  agent: DEFAULT_AGENT_SETTINGS,
```

3. `makeApi` 在 `getAppInfo` 之后加入：

```ts
    agentApiKeyState: vi.fn(async () => "present" as const),
    agentSetApiKey: vi.fn(async () => undefined),
    agentClearApiKey: vi.fn(async () => undefined),
    agentTestConnection: vi.fn(),
```

4. 在 describe 内新增：

```ts
  it("saves agent configuration with the shared settings action", async () => {
    const { api, store } = await makeStore();
    openSettingsDialog(store);

    tab("Agent").click();
    const model = dialog().querySelector<HTMLInputElement>(
      "#qs-settings-agent-model",
    );
    if (!model) {
      throw new Error("agent model input is missing");
    }
    model.value = "deepseek-reasoner";
    model.dispatchEvent(new Event("input"));

    dialog()
      .querySelector<HTMLButtonElement>('[data-action="save-settings"]')
      ?.click();
    await settle();

    expect(api.updateSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: expect.objectContaining({
          profiles: [expect.objectContaining({ model: "deepseek-reasoner" })],
        }),
      }),
    );
  });

  it("saves the agent api key without persisting settings", async () => {
    const { api, store } = await makeStore();
    openSettingsDialog(store);

    tab("Agent").click();
    const key = dialog().querySelector<HTMLInputElement>(
      "#qs-settings-agent-key",
    );
    if (!key) {
      throw new Error("agent key input is missing");
    }
    key.value = "sk-test";
    const saveKey = Array.from(
      dialog().querySelectorAll<HTMLButtonElement>("button"),
    ).find((button) => button.textContent?.trim() === "保存 Key");
    saveKey?.click();
    await settle();

    expect(api.agentSetApiKey).toHaveBeenCalledWith("default", "sk-test");
    expect(api.updateSettings).not.toHaveBeenCalled();
  });
```

- [ ] **Step 8: 运行前端门禁**

Run:

```bash
npx vitest run src/views/agent-settings.test.ts src/views/settings-dialog.test.ts src/lib/settings-draft.test.ts src/store/app-store.test.ts
npx tsc --noEmit
npm run check:styles
```

Expected: 全部 PASS。若 `tsc` 报其他测试 fixture 缺 `agent`，按报错文件把 `agent: DEFAULT_AGENT_SETTINGS` 加进对应 `AppSettings` 字面量（当前仓库只有 `settings-dialog.test.ts`、`settings-draft.test.ts`、`app-store.test.ts` 三处完整字面量）。

- [ ] **Step 9: 提交**

```bash
git add src/views/settings-section.ts src/views/agent-settings.ts src/views/settings-dialog.ts src/views/settings-dialog.test.ts src/views/agent-settings.test.ts src/styles/views/settings.css
git commit -m "feat(ui): add agent settings tab"
```

---

## Task 11: 全量门禁、真实验收与路线图

**Files:**
- Modify: `docs/ROADMAP.md:257-265`
- Test: 手动验收（不新增自动化文件）

- [ ] **Step 1: 跑全量门禁**

```bash
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
npx tsc --noEmit
npm test
npm run check:styles
npm run build
```

Expected: 全部通过。若 `fmt --check` 失败，先 `cargo fmt --all` 再重跑；`clippy` 的 `-D warnings` 不允许遗留 warning。

- [ ] **Step 2: 验证配置重启后仍在**

1. 运行 `npm run dev:2.0`（identifier `com.klyro.desktop.dev`）。
2. 设置 → Agent：选择 DeepSeek，确认 Base URL `https://api.deepseek.com`、模型 `deepseek-chat`、默认模式「自动识别」。
3. 输入自己的 API Key，点「保存 Key」，状态变为「已保存」。
4. 保存设置并关闭应用，再次启动；确认 Base URL、模型、模式与「已保存」状态仍在。

记录：实际 Provider、模型、结果。

- [ ] **Step 3: 验证测试连接的三类错误**

在同一页面依次执行并记录截图或文字：

1. 正确 Key + 正确模型：显示「连接成功 · N ms」。
2. 把模型改成 `definitely-not-a-model`：显示「Base URL 或模型名不存在」。
3. 把 Base URL 改成 `https://127.0.0.1:9`：显示「网络不可达，请检查 Base URL 与网络」。
4. （可选）填写错误 Key：显示「API Key 无效或无权限」。

**注意：** 测试期间不要把真实 Key 写入任何文件、终端历史或计划文档。

- [ ] **Step 4: 字节扫描 app-data**

PowerShell（在应用关闭后执行；输入不回显）：

```powershell
$secure = Read-Host "输入刚才保存的 API Key（输入不显示）" -AsSecureString
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
$key = [Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)
[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
if ([string]::IsNullOrEmpty($key)) { throw "API Key 不能为空" }
$needle = [Text.Encoding]::UTF8.GetBytes($key)
$dir = Join-Path $env:APPDATA "com.klyro.desktop.dev"
$hits = @()
Get-ChildItem -Path $dir -Recurse -File | ForEach-Object {
  $bytes = [IO.File]::ReadAllBytes($_.FullName)
  $limit = $bytes.Length - $needle.Length
  for ($i = 0; $i -le $limit; $i++) {
    $match = $true
    for ($j = 0; $j -lt $needle.Length; $j++) {
      if ($bytes[$i + $j] -ne $needle[$j]) { $match = $false; break }
    }
    if ($match) { $hits += $_.FullName; break }
  }
}
if ($hits.Count -eq 0) { "PASS：未在任何 app-data 文件中发现 Key" } else { $hits }
```

Expected: `PASS`。若命中，停止验收并修复泄露路径，不得在 ROADMAP 写「通过」。

- [ ] **Step 5: 验证 1.0.1 数据升级**

1. 关闭 1.0.1 与 2.0 应用，备份 `%APPDATA%\com.klyro.desktop`。
2. 把 1.0.1 数据目录内容复制到 `%APPDATA%\com.klyro.desktop.dev`（含 `klyro.db`、`known_hosts`；如已有 dev 数据先备份）。
3. 启动 `npm run dev:2.0`：会话列表、分组、设置主题仍在；打开一个已保存会话，用原密码/公钥可连接（known_hosts 未触发未知主机）。
4. 用 SQLite 工具确认 `PRAGMA user_version` 为 5，且五张 `agent_*` 表存在。
5. 恢复 dev 数据目录到验收前状态（如需要）。

Expected: 原会话、设置、known_hosts 全部可用；迁移无报错。

- [ ] **Step 6: 回写 ROADMAP**

把 `docs/ROADMAP.md` 的 V2-M1 段改为：

```markdown
## V2-M1 · 配置、凭据与数据层

**状态：** 已完成（YYYY-MM-DD）。**计划：** [2026-12-01-v2-m1-config-credentials-data.md](superpowers/plans/2026-12-01-v2-m1-config-credentials-data.md)。

**实测：** 设置页 Agent 标签可保存 DeepSeek 配置并在重启后保留；API Key 写入系统凭据库，app-data 字节扫描无命中；测试连接区分成功、鉴权失败、模型/地址不存在与网络不可达；1.0.1 数据库升级到 schema 5 后原会话、设置、known_hosts 不受影响。

**目标：** 模型可配置、Key 安全落库、运行数据可持久化。

**交付：** 设置页 Agent 标签；keyring；`005_agent.sql` 与五个仓储；Tauri 凭据/测试连接命令；`AppSettings.agent`。

**验收：** 重启后配置仍在；字节扫描不到 Key；测试连接区分鉴权/模型/网络错误；1.0.1 数据库升级不受影响。

**未做：** 多 profile 管理 UI（数据模型已支持）；上下文预算、脱敏与 Agent 运行 UI 按设计留在 M2–M6。
```

把 `YYYY-MM-DD` 换成实际验收日期，实测内容按实际结果改写；未通过的项必须如实写成「未通过/未验证」，不得写成「通过」。

- [ ] **Step 7: 提交**

```bash
git add docs/ROADMAP.md
git commit -m "docs(roadmap): record v2-m1 acceptance"
```

---

## 计划自检

**1. 规格覆盖**

| 设计 / 路线图要求 | 对应任务 |
| --- | --- |
| `AppSettings.agent`、Provider 预设、默认模式、上限 | Task 2、Task 9 |
| keyring `agent:<profile-id>:api-key` | Task 7（`agent_api_key_account`） |
| 删除 profile 同步删 Key | Task 7 提供 `agent_clear_api_key`；M1 UI 用「清除 Key」覆盖单 profile |
| `005_agent.sql` 五张表 | Task 1 |
| 五个仓储与单测 | Task 3–5 |
| 测试连接区分鉴权/模型/网络 | Task 6、Task 8 |
| 设置页 Agent 标签 | Task 10 |
| 重启后配置仍在 | Task 11 Step 2 |
| 字节扫描不到 Key | Task 7 自动测试 + Task 11 Step 4 |
| 1.0.1 数据库升级 | Task 1 自动测试 + Task 11 Step 5 |
| 保留策略 50/100 | Task 3（`prune_agent_sessions`）、Task 5（`prune_agent_runs`）；M6 接入实际调用 |
| 重启状态归位 | Task 5 `recover_interrupted_agent_runs`；M2 接入启动流程 |

**2. 占位符检查**

本计划没有 TBD/TODO；所有新增文件给了完整代码，所有修改给了可直接粘贴的代码段。

**3. 类型一致性**

- Rust：`AgentSettings` / `AgentProfile` / `AgentPreset` / `AgentMode` 在 `crates/klyro-store/src/models.rs` 定义，TS 镜像同名 camelCase。
- 仓储方法名在 Task 3–5 定义后，Task 5 测试与后续里程碑直接复用，没有同义不同名。
- IPC 命令名：`agent_api_key_state` / `agent_set_api_key` / `agent_clear_api_key` / `agent_test_connection`，与 `lib.rs` 注册、`commands.ts` 封装完全一致。
- `AgentTestKind` 的取值与 `test_result` 中的 `kind` 字符串一一对应。

**4. 已知边界**

- M1 只有一个默认 profile；多 profile 的新增/删除 UI 不在本计划。
- `recover_interrupted_agent_runs` 只提供仓储能力，不在此里程碑接到启动流程（M2 运行时接入）。
- 测试连接会有一次极小的模型调用（`max_tokens = 1`），可能产生可忽略的费用；不内置价格表。
- Windows 凭据库不可用时，「保存/清除 Key」返回 `credential` 错误，Key 状态显示「凭据库不可用」。

