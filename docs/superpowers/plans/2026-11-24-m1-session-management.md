# QuickShell M1 会话管理 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 QuickShell 从 M0 骨架推进到可用的本地会话管理器：SQLite 持久化分组/会话/设置、系统凭据库保存密码、Tauri CRUD、正式会话管理首屏、四标签会话编辑器、快速连接和真实 SSH 测试连接。

**Architecture:** 新增 UI 无关的 `quickshell-store` 管理 SQLite；`src-tauri` 增加凭据库、DTO、命令和可测试的服务层；前端用无框架 TypeScript + 分层 CSS（tokens/theme/components/views）重写 M1 界面，不搬运原型模拟代码。凭据与数据库通过明确的补偿顺序保持一致。

**Tech Stack:** Rust 1.100、Tauri 2、`rusqlite 0.43`（bundled）、`keyring 4`、`secrecy 0.10`、`uuid 1`、TypeScript 6、Vite 8、Vitest 5、CSS Cascade Layers + custom properties。

**Spec:** `docs/superpowers/specs/2026-11-23-m1-session-management-design.md`

## Global Constraints

- 分支：`m1-session-management`；不修改 `prototype/`。
- 前端不使用 React 或其它 UI 框架；只用 TypeScript、Vite、原生 DOM。
- 样式只有一个入口 `src/styles/index.css`；主题只由 `<html data-theme/data-accent/data-density>` 控制；组件内禁止硬编码颜色和 `[data-theme=...]` 分支；`npm run check:styles` 必须通过。
- 所有 IPC 使用 Tauri commands；DTO 一律 camelCase；命令返回 `Result<T, CommandError>`。
- 密码、私钥口令、私钥内容绝不进 SQLite、localStorage、日志、URL 或错误消息。
- 数据库：`<app_data_dir>/quickshell.db`；known_hosts：`<app_data_dir>/known_hosts`。
- 凭据：`keyring` service=`quickshell`；account=`session:<id>:password` / `session:<id>:passphrase`。
- 公钥认证的口令可缺省；密码认证在正常状态下必须有密码。
- 代理/跳板和实际端口转发在 M1 只保存配置，不建立连接；测试连接遇到它们返回 `unsupported`。
- 测试连接必须有 1–120 秒超时；known_hosts 测试连接全局串行。
- Rust 命令中数据库/凭据库的阻塞操作必须 `spawn_blocking`；网络操作必须可超时。
- 所有时间用 UTC RFC3339；ID 在 `src-tauri` 服务/命令层用 `uuid::Uuid::new_v4()` 生成，store 接收 ID。
- 每个任务结束前跑该任务的检查并提交；不要积压未提交改动。

## Review Focus

这些是 spec 隐含、最容易出问题、且必须由测试钉住的行为（按风险排序）：

1. **秘密生命周期**：编辑留空应保留旧密码；输入新值应覆盖；切换认证方式应删除旧秘密；删除/复制会话不得留下或丢失错误凭据。
2. **凭据库不可用**：会话列表必须仍能加载并标记 `unavailable`，不能因为 Credential Manager 锁住就整页失败；需要秘密的操作必须明确报错。
3. **连接失败路径**：未知主机必须停在指纹确认；known_hosts 变化必须硬失败；超时/拒绝/认证失败必须有界返回，不能无限转圈。
4. **主题完整性**：浅色主题必须覆盖所有界面和状态；组件不得残留硬编码颜色或只写深色；切换主题不能出现不可读文字。
5. **快速连接输入**：`user@host:port`、缺省端口、IPv6、非法输入、秘密只在内存传入编辑器。

---
### Task 1: Store crate、迁移与分组仓储

**Files:**
- Create: `crates/quickshell-store/Cargo.toml`
- Create: `crates/quickshell-store/migrations/001_init.sql`
- Create: `crates/quickshell-store/src/lib.rs`
- Create: `crates/quickshell-store/src/error.rs`
- Create: `crates/quickshell-store/src/models.rs`
- Create: `crates/quickshell-store/src/db.rs`
- Create: `crates/quickshell-store/src/folders.rs`
- Modify: `Cargo.toml`

**Interfaces:**
- Consumes: 无
- Produces:
  - `Store::open(path: impl AsRef<Path>) -> Result<Store, StoreError>`
  - `Store::open_in_memory() -> Result<Store, StoreError>`
  - `Store::schema_version(&self) -> Result<i64, StoreError>`
  - `Store::list_folders() -> Result<Vec<Folder>, StoreError>`
  - `Store::create_folder(id: &str, name: &str, parent_id: Option<&str>) -> Result<Folder, StoreError>`
  - `Store::rename_folder(id: &str, name: &str) -> Result<Folder, StoreError>`
  - `Store::delete_folder(id: &str) -> Result<(), StoreError>`
  - `Folder { id: String, name: String, parent_id: Option<String>, sort_order: i64, created_at: String, updated_at: String }`
  - `StoreError::{InvalidInput(String), NotFound, Db(rusqlite::Error), Migration(String), Serde(serde_json::Error)}`

- [ ] **Step 1: 创建 crate 和 workspace 成员**

`Cargo.toml` 的 workspace 改为：

```toml
members = ["src-tauri", "crates/quickshell-core", "crates/quickshell-store", "tools/ssh-probe"]
```

`crates/quickshell-store/Cargo.toml`：

```toml
[package]
name = "quickshell-store"
version = "0.1.0"
edition = "2021"

[dependencies]
chrono = "0.4"
rusqlite = { version = "0.43", features = ["bundled"] }
serde = { version = "1", features = ["derive"] }
serde_json = "1"
thiserror = "2"

[dev-dependencies]
tempfile = "3"
```

- [ ] **Step 2: 写失败的迁移/分组测试**

在 `folders.rs` 或 `db.rs` 的 `#[cfg(test)]` 中写：

```rust
#[test]
fn migration_sets_user_version_and_is_idempotent() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("quickshell.db");
    let store = Store::open(&path).unwrap();
    assert_eq!(store.schema_version().unwrap(), 1);
    drop(store);
    let store = Store::open(&path).unwrap();
    assert_eq!(store.schema_version().unwrap(), 1);
}

#[test]
fn folder_crud_roundtrip() {
    let mut store = Store::open_in_memory().unwrap();
    let created = store.create_folder("f-prod", " 生产环境 ", None).unwrap();
    assert_eq!(created.name, "生产环境");
    assert_eq!(store.list_folders().unwrap().len(), 1);
    let renamed = store.rename_folder("f-prod", "生产").unwrap();
    assert_eq!(renamed.name, "生产");
    store.delete_folder("f-prod").unwrap();
    assert!(store.list_folders().unwrap().is_empty());
}

#[test]
fn rejects_empty_folder_name() {
    let mut store = Store::open_in_memory().unwrap();
    assert!(matches!(
        store.create_folder("f-empty", "   ", None),
        Err(StoreError::InvalidInput(_))
    ));
}

#[test]
fn delete_folder_cascades_children() {
    let mut store = Store::open_in_memory().unwrap();
    store.create_folder("f-prod", "生产", None).unwrap();
    store.create_folder("f-web", "Web", Some("f-prod")).unwrap();
    store.delete_folder("f-prod").unwrap();
    assert!(store.list_folders().unwrap().is_empty());
}
```

- [ ] **Step 3: 运行测试确认失败**

Run: `cargo test -p quickshell-store`

Expected: FAIL，`Store` / `StoreError` / `Folder` 未定义。

- [ ] **Step 4: 写迁移 SQL 与 `Store` 骨架**

`migrations/001_init.sql` 使用设计文档 §6.2 的完整 schema（folders/sessions/forwards/settings + 索引），`include_str!` 嵌入。`db.rs`：

- `Store::open` 创建父目录、打开连接、`PRAGMA foreign_keys = ON`、`PRAGMA busy_timeout = 5000`；文件数据库再启用 WAL；内存数据库不启用 WAL。
- `migrate()` 在事务中按 `PRAGMA user_version` 执行迁移 1，成功后设置 `user_version = 1`。
- `schema_version()` 返回 `i64`。
- `now_rfc3339()` 用 `chrono::Utc`。
- ID 由调用方传入；store 不生成 UUID。
- 空名称 trim 后拒绝。

- [ ] **Step 5: 实现分组仓储**

`folders.rs` 实现 `list_folders`（按 `sort_order, name COLLATE NOCASE`）、`create_folder`、`rename_folder`、`delete_folder`。删除分组依赖 SQLite `ON DELETE SET NULL`/`ON DELETE CASCADE`，不使用手写级联。

- [ ] **Step 6: 运行测试确认通过**

Run: `cargo test -p quickshell-store`

Expected: 4 tests PASS。

- [ ] **Step 7: Commit**

```powershell
git add Cargo.toml Cargo.lock crates/quickshell-store
git commit -m "feat(store): add SQLite store, migration, and folder repository"
```

---
### Task 2: 会话、转发与设置仓储

**Files:**
- Modify: `crates/quickshell-store/src/models.rs`
- Create: `crates/quickshell-store/src/sessions.rs`
- Create: `crates/quickshell-store/src/settings.rs`
- Modify: `crates/quickshell-store/src/lib.rs`

**Interfaces:**
- Consumes: `Store`, `Folder`, `StoreError`
- Produces:
  - `AuthType::{Password, Key}`、`ProxyType::{None, Http, Socks5}`、`ForwardType::{Local, Remote, Socks5}`
  - `Forward { id, session_id, r#type, bind, local_port, remote_host, remote_port, enabled }`
  - `ForwardInput { r#type, bind, local_port, remote_host, remote_port, enabled }`
  - `Session { id, name, folder_id, host, port, user, auth_type, key_path, proxy_type, proxy_host, proxy_port, jump_host, keepalive, timeout, auto_reconnect, default_path, start_command, log_enabled, tags, note, color, favorite, last_connected_at, created_at, updated_at, forwards }`
  - `SessionInput { 与 Session 相同的非 id/时间字段，forward 用 ForwardInput }`
  - `Store::list_sessions() -> Result<Vec<Session>, StoreError>`
  - `Store::get_session(id: &str) -> Result<Session, StoreError>`
  - `Store::create_session(id: &str, input: &SessionInput) -> Result<Session, StoreError>`
  - `Store::update_session(id: &str, input: &SessionInput) -> Result<Session, StoreError>`
  - `Store::delete_session(id: &str) -> Result<(), StoreError>`
  - `Store::touch_last_connected(id: &str) -> Result<(), StoreError>`
  - `AppSettings { theme, accent, density, terminal_font, terminal_font_size, terminal_line_height, terminal_cursor, terminal_cursor_blink, scrollback, confirm_close }`
  - `Store::get_settings() -> Result<AppSettings, StoreError>`
  - `Store::update_settings(settings: &AppSettings) -> Result<AppSettings, StoreError>`

- [ ] **Step 1: 写失败的仓储测试**

至少包含：

```rust
#[test]
fn session_crud_persists_tags_and_forwards() {
    let mut store = Store::open_in_memory().unwrap();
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
    store.create_session("s-1", &sample_input("old", None)).unwrap();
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
    store.create_session("s-1", &sample_input("prod-web-01", Some("f-prod"))).unwrap();
    store.delete_folder("f-prod").unwrap();
    assert_eq!(store.get_session("s-1").unwrap().folder_id, None);
}

#[test]
fn delete_session_cascades_forwards() {
    let mut store = Store::open_in_memory().unwrap();
    store.create_session("s-1", &sample_input("s", None)).unwrap();
    store.delete_session("s-1").unwrap();
    assert!(matches!(store.get_session("s-1"), Err(StoreError::NotFound)));
}

#[test]
fn settings_defaults_roundtrip_and_fallback() {
    let mut store = Store::open_in_memory().unwrap();
    let defaults = store.get_settings().unwrap();
    assert_eq!(defaults.theme, ThemeSetting::Dark);
    assert_eq!(defaults.terminal_font_size, 14);
    let mut changed = defaults.clone();
    changed.theme = ThemeSetting::Light;
    store.update_settings(&changed).unwrap();
    assert_eq!(store.get_settings().unwrap().theme, ThemeSetting::Light);
    store.set_setting_raw_for_test("app", "{bad json").unwrap();
    assert_eq!(store.get_settings().unwrap().theme, ThemeSetting::Dark);
}

#[test]
fn settings_are_clamped() {
    let mut s = AppSettings::default();
    s.terminal_font_size = 99;
    s.terminal_line_height = 9.0;
    s.scrollback = 1;
    let s = s.sanitized();
    assert_eq!(s.terminal_font_size, 24);
    assert_eq!(s.terminal_line_height, 1.8);
    assert_eq!(s.scrollback, 1000);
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
```

`sample_input` 返回完整字段：port 22、user `deploy`、password 类型、1 个 local forward、tags 两个、favorite false、keepalive 30、timeout 10、auto_reconnect true、log_enabled true、color blue。`sample_forward()` 返回 `127.0.0.1:3306 -> db.internal:3306` 的启用 local 规则。

- [ ] **Step 2: 运行测试确认失败**

Run: `cargo test -p quickshell-store sessions`

Expected: FAIL，`SessionInput` / `sessions` 未定义。

- [ ] **Step 3: 实现模型、序列化与校验**

- 枚举用 `#[serde(rename_all = "lowercase")]`；`AppSettings` 与 `Session` 用 camelCase serde（后续 DTO 直接复用设置类型）。
- `SessionInput::validate()`：name/host/user 非空；port 1–65535；keepalive 1–3600；timeout 1–120；代理字段按类型；转发端口/主机按类型；tags 最多 20 个、每个 ≤ 40 字符。
- `AppSettings::default()` 值：dark/blue/compact、`Cascadia Code, SF Mono, Menlo, JetBrains Mono, monospace`、14、1.4、block、true、10000、true。
- `sanitized()`：font size 10–24、line height 1.0–1.8、scrollback 1000–100000、空字体回退默认。

- [ ] **Step 4: 实现会话与转发事务**

- `create_session`/`update_session` 在同一 `rusqlite::Transaction` 中写 sessions + forwards；更新时先 `DELETE FROM forwards WHERE session_id=?` 再插入。
- 读取时先查 session，再查 forwards；`tags` 用 serde_json 解码。
- `list_sessions` 按 `name COLLATE NOCASE`；每个会话附带 forwards。
- `update_session` 保留 created_at、last_connected_at，刷新 updated_at。
- `touch_last_connected` 只更新该字段和 updated_at。
- `get_session` 不存在返回 `StoreError::NotFound`。

- [ ] **Step 5: 实现设置仓储**

- `settings` 表 key=`app`，value 为 JSON。
- 缺失/坏 JSON/未知枚举值回退默认值并 `sanitized()`；写入前 `sanitized()`。
- 测试辅助方法 `set_setting_raw_for_test` / `session_column_names_for_test` 用 `#[cfg(test)]` 或 `pub(crate)`。

- [ ] **Step 6: 运行测试确认通过**

Run: `cargo test -p quickshell-store`

Expected: Task 1 + Task 2 全部 PASS。

- [ ] **Step 7: Commit**

```powershell
git add Cargo.lock crates/quickshell-store
git commit -m "feat(store): add session, forward, and settings repositories"
```

---
### Task 3: OS 凭据库与秘密变更计划

**Files:**
- Modify: `src-tauri/Cargo.toml`
- Create: `src-tauri/src/vault.rs`
- Create: `src-tauri/src/secrets.rs`
- Modify: `src-tauri/src/lib.rs`

**Interfaces:**
- Consumes: `quickshell_store::AuthType`
- Produces:
  - `trait CredentialStore: Send + Sync { fn get(&self, account:&str)->Result<Option<SecretString>,VaultError>; fn set(&self, account:&str, secret:&SecretString)->Result<(),VaultError>; fn delete(&self, account:&str)->Result<(),VaultError>; }`
  - `KeyringStore::new() -> Self`
  - `MemoryCredentialStore::default()`（测试用）
  - `password_account(id: &str) -> String`、`passphrase_account(id: &str) -> String`
  - `SecretMode::{Create, Update}`
  - `SecretChanges { set: Vec<(String, SecretString)>, delete: Vec<String> }`
  - `plan_secret_changes(mode, session_id, old_auth: Option<AuthType>, new_auth: AuthType, password: Option<SecretString>, passphrase: Option<SecretString>, clear_password: bool, clear_passphrase: bool) -> Result<SecretChanges, SecretError>`
  - `snapshot_secrets(vault: &dyn CredentialStore, id: &str) -> Result<SecretSnapshot, VaultError>`
  - `apply_secret_changes(vault: &dyn CredentialStore, changes: &SecretChanges) -> Result<(), VaultError>`
  - `restore_secrets(vault: &dyn CredentialStore, id: &str, snapshot: &SecretSnapshot) -> Result<(), VaultError>`

- [ ] **Step 1: 写失败的秘密计划测试**

```rust
#[test]
fn create_password_requires_password() {
    let err = plan_secret_changes(
        SecretMode::Create, "s-1", None, AuthType::Password,
        None, None, false, false,
    ).unwrap_err();
    assert!(matches!(err, SecretError::PasswordRequired));
}

#[test]
fn update_blank_password_keeps_existing() {
    let changes = plan_secret_changes(
        SecretMode::Update, "s-1", Some(AuthType::Password), AuthType::Password,
        None, None, false, false,
    ).unwrap();
    assert!(changes.set.is_empty());
    assert!(changes.delete.is_empty());
}

#[test]
fn update_new_password_sets_it() {
    let changes = plan_secret_changes(
        SecretMode::Update, "s-1", Some(AuthType::Password), AuthType::Password,
        Some(SecretString::from("new".to_owned())), None, false, false,
    ).unwrap();
    assert_eq!(changes.set.len(), 1);
    assert_eq!(changes.set[0].0, "session:s-1:password");
}

#[test]
fn switching_password_to_key_deletes_password() {
    let changes = plan_secret_changes(
        SecretMode::Update, "s-1", Some(AuthType::Password), AuthType::Key,
        None, None, false, false,
    ).unwrap();
    assert_eq!(changes.delete, vec!["session:s-1:password".to_owned()]);
}

#[test]
fn switching_key_to_password_requires_password() {
    let err = plan_secret_changes(
        SecretMode::Update, "s-1", Some(AuthType::Key), AuthType::Password,
        None, None, false, false,
    ).unwrap_err();
    assert!(matches!(err, SecretError::PasswordRequired));
}

#[test]
fn clearing_password_while_staying_password_is_rejected() {
    let err = plan_secret_changes(
        SecretMode::Update, "s-1", Some(AuthType::Password), AuthType::Password,
        None, None, true, false,
    ).unwrap_err();
    assert!(matches!(err, SecretError::PasswordRequired));
}

#[test]
fn memory_vault_crud() {
    let vault = MemoryCredentialStore::default();
    let account = password_account("s-1");
    assert_eq!(vault.get(&account).unwrap(), None);
    vault.set(&account, &SecretString::from("pw".to_owned())).unwrap();
    assert_eq!(vault.get(&account).unwrap().unwrap().expose_secret(), "pw");
    vault.delete(&account).unwrap();
    assert_eq!(vault.get(&account).unwrap(), None);
}
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cargo test -p quickshell --lib secrets`

Expected: FAIL，模块/类型未定义。

- [ ] **Step 3: 实现 `CredentialStore` 与 keyring**

- 依赖加 `keyring = "4"`、`secrecy = "0.10"`；网络/超时任务再加 `tokio = { version = "1", features = ["time", "sync", "rt"] }`。
- `KeyringStore` 使用 `keyring::Entry::new("quickshell", account)`；`get` 把 `keyring::Error::NoEntry` 映射为 `Ok(None)`，其它错误映射 `VaultError::Unavailable("系统凭据库不可用".into())`。
- `MemoryCredentialStore` 用 `Mutex<HashMap<String, String>>`；测试实现不接触真实 Credential Manager。
- `SecretString` 的 Debug 不泄露；`SecretSnapshot` 实现 Debug 时同样不能打印秘密。

- [ ] **Step 4: 实现秘密计划与补偿辅助**

按设计 §7 的语义实现；`plan_secret_changes` 只返回操作，不直接访问 vault。`clear_password` 在仍为密码认证时返回 `PasswordRequired`；切到公钥时忽略 `clear_password` 并删除密码。`clear_passphrase` 允许删除。空字符串秘密视为 None。

- [ ] **Step 5: 运行测试确认通过**

Run: `cargo test -p quickshell --lib secrets`

Expected: 7 tests PASS。

- [ ] **Step 6: Commit**

```powershell
git add Cargo.toml Cargo.lock src-tauri/Cargo.toml src-tauri/src
git commit -m "feat(vault): add OS credential store and secret change planning"
```

---
### Task 4: Tauri 状态、DTO、错误映射、分组/设置命令

**Files:**
- Modify: `src-tauri/Cargo.toml`
- Modify: `src-tauri/src/lib.rs`
- Modify: `src-tauri/capabilities/default.json`
- Create: `src-tauri/src/state.rs`
- Create: `src-tauri/src/dto.rs`
- Create: `src-tauri/src/error.rs`
- Create: `src-tauri/src/commands/mod.rs`
- Create: `src-tauri/src/commands/folders.rs`
- Create: `src-tauri/src/commands/settings.rs`

**Interfaces:**
- Consumes: `Store`, `KeyringStore`, `CredentialStore`
- Produces:
  - `AppPaths { db: PathBuf, known_hosts: PathBuf, app_data: PathBuf }`
  - `AppState { store: Arc<Mutex<Store>>, vault: Arc<dyn CredentialStore>, paths: AppPaths, test_lock: tokio::sync::Mutex<()> }`
  - `AppState::new(store, vault, paths) -> Self`
  - `CommandError { code: String, message: String, details: Option<serde_json::Value> }`
  - `FolderDto { id, name, parentId, sortOrder, createdAt, updatedAt }`
  - `AppSettingsDto = quickshell_store::AppSettings`（camelCase）
  - `AppInfoDto { version: String, appDataDir: String }`
  - Tauri commands `list_folders`、`create_folder`、`rename_folder`、`delete_folder`、`get_settings`、`update_settings`、`get_app_info`

- [ ] **Step 1: 写失败的 DTO/错误测试**

```rust
#[test]
fn folder_dto_uses_camel_case_fields() {
    let folder = Folder { id: "f-1".into(), name: "生产".into(), parent_id: None,
        sort_order: 0, created_at: "t".into(), updated_at: "t".into() };
    let dto: FolderDto = folder.into();
    let json = serde_json::to_string(&dto).unwrap();
    assert!(json.contains("\"parentId\":null"));
    assert!(json.contains("\"createdAt\":\"t\""));
}

#[test]
fn store_error_maps_to_command_codes() {
    assert_eq!(CommandError::from(StoreError::NotFound).code, "not_found");
    assert_eq!(CommandError::from(StoreError::InvalidInput("x".into())).code, "invalid_input");
    assert_eq!(CommandError::from(StoreError::Migration("x".into())).code, "database");
}
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cargo test -p quickshell --lib dto`

Expected: FAIL。

- [ ] **Step 3: 实现 DTO 与错误类型**

- `FolderDto` 用 `#[serde(rename_all = "camelCase")]`。
- 设置命令直接使用 `quickshell_store::AppSettings`（已 camelCase）；`get_settings`/`update_settings` 包装。
- `CommandError::new(code, message)`；`impl From<StoreError>` 映射 `invalid_input`/`not_found`/`database`；`impl From<VaultError>` 映射 `credential`。
- `CommandError` 必须可序列化；details 用于 unknown_host 等。

- [ ] **Step 4: 初始化 `AppState`**

`src-tauri/Cargo.toml` 增加：

```toml
quickshell-store = { path = "../crates/quickshell-store" }
uuid = { version = "1", features = ["v4"] }
tokio = { version = "1", features = ["sync", "rt-multi-thread", "time", "net", "macros"] }
tauri-plugin-dialog = "2"
```

删除 `tauri-plugin-opener`；`package.json` 同时删除 `@tauri-apps/plugin-opener`。

`lib.rs` 的 `run()`：

- 删除 `greet` 命令和 `tauri-plugin-opener`（同时移除 Cargo 依赖、capabilities、package.json 依赖）。
- 加 `tauri-plugin-dialog` 插件和 `dialog:default` permission。
- `setup` 中解析 `app.path().app_data_dir()`，创建目录，`Store::open(app_data.join("quickshell.db"))`，创建 `AppPaths`，`Arc::new(KeyringStore::new())`，`app.manage(AppState::new(...))`。
- 初始化失败：用 `app.dialog().message(...).blocking_show()` 显示可读错误，然后返回错误退出；不得静默用内存数据库。
- 注册分组/设置命令。

- [ ] **Step 5: 实现分组/设置命令**

- 所有命令 async，克隆 `Arc<Mutex<Store>>` 后 `tauri::async_runtime::spawn_blocking`。
- `create_folder` 在命令层生成 `Uuid::new_v4().to_string()`，`parentId` 固定传 None（M1 UI 一级分组）。
- `update_settings` 返回 sanitized 后的设置。
- `get_app_info` 返回 `env!("CARGO_PKG_VERSION")` 和 `paths.app_data` 的字符串；不返回数据库内容或秘密。
- 命令参数：`create_folder(name: String)`、`rename_folder(id: String, name: String)`、`delete_folder(id: String)`。

- [ ] **Step 6: 运行编译与测试**

Run: `cargo test -p quickshell --lib`

Expected: DTO/错误测试 PASS；`cargo check -p quickshell` 无错误。

- [ ] **Step 7: Commit**

```powershell
git add Cargo.toml Cargo.lock package.json src-tauri
git commit -m "feat(app): initialize app state and add folder/settings commands"
```

---
### Task 5: 会话服务、凭据补偿与命令

**Files:**
- Create: `src-tauri/src/services/mod.rs`
- Create: `src-tauri/src/services/sessions.rs`
- Create: `src-tauri/src/commands/sessions.rs`
- Modify: `src-tauri/src/dto.rs`
- Modify: `src-tauri/src/commands/mod.rs`
- Modify: `src-tauri/src/lib.rs`

**Interfaces:**
- Consumes: `Store`, `CredentialStore`, `plan_secret_changes`, `apply_secret_changes`, `snapshot_secrets`, `restore_secrets`
- Produces:
  - `CredentialState::{Present, Missing, NotRequired, Unavailable}`（`#[serde(rename_all = "snake_case")]`，序列化为 `present|missing|not_required|unavailable`）
  - `ForwardDto { id, r#type, bind, localPort, remoteHost, remotePort, enabled }`
  - `SessionDto { ...Session 字段, forwards: Vec<ForwardDto>, credentialState: CredentialState }`
  - `ForwardFormDto { r#type, bind, localPort, remoteHost, remotePort, enabled }`
  - `SessionFormDto { ...SessionInput 字段, forwards: Vec<ForwardFormDto>, password?: String, passphrase?: String, clearPassword: bool, clearPassphrase: bool }`
  - `SessionRepository` trait（`list_sessions/get_session/create_session/update_session/delete_session/touch_last_connected`），`impl SessionRepository for Store`
  - `sessions::list(store: &dyn SessionRepository, vault: &dyn CredentialStore) -> Result<Vec<SessionDto>, CommandError>`
  - `sessions::create(store: &mut dyn SessionRepository, vault: &dyn CredentialStore, form: SessionFormDto) -> Result<SessionDto, CommandError>`
  - `sessions::update(store: &mut dyn SessionRepository, vault: &dyn CredentialStore, id: &str, form: SessionFormDto) -> Result<SessionDto, CommandError>`
  - `sessions::delete(store: &mut dyn SessionRepository, vault: &dyn CredentialStore, id: &str) -> Result<(), CommandError>`
  - `sessions::duplicate(store: &mut dyn SessionRepository, vault: &dyn CredentialStore, id: &str) -> Result<SessionDto, CommandError>`
  - Tauri commands `list_sessions`、`create_session`、`update_session`、`delete_session`、`duplicate_session`

- [ ] **Step 1: 写失败的服务测试**

至少覆盖：

```rust
#[test]
fn create_password_session_writes_vault_and_not_db_file() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = Store::open(dir.path().join("qs.db")).unwrap();
    let vault = MemoryCredentialStore::default();
    let form = sample_form();
    let dto = sessions::create(&mut store, &vault, form).unwrap();
    assert_eq!(dto.credential_state, CredentialState::Present);
    assert_eq!(
        vault.get(&password_account(&dto.id)).unwrap().unwrap().expose_secret(),
        "qs-test-password"
    );
    let bytes = std::fs::read(dir.path().join("qs.db")).unwrap();
    assert!(!String::from_utf8_lossy(&bytes).contains("qs-test-password"));
}

#[test]
fn create_rolls_back_when_vault_write_fails() {
    let mut store = Store::open_in_memory().unwrap();
    let vault = FailingVault::fail_on_set();
    let err = sessions::create(&mut store, &vault, sample_form()).unwrap_err();
    assert_eq!(err.code, "credential");
    assert!(store.list_sessions().unwrap().is_empty());
}

#[test]
fn update_blank_password_keeps_secret() {
    let mut store = Store::open_in_memory().unwrap();
    let vault = MemoryCredentialStore::default();
    let created = sessions::create(&mut store, &vault, sample_form()).unwrap();
    let mut form = sample_form();
    form.password = None;
    let updated = sessions::update(&mut store, &vault, &created.id, form).unwrap();
    assert_eq!(updated.credential_state, CredentialState::Present);
    assert_eq!(
        vault.get(&password_account(&created.id)).unwrap().unwrap().expose_secret(),
        "qs-test-password"
    );
}

#[test]
fn switching_to_key_deletes_password() {
    let mut store = Store::open_in_memory().unwrap();
    let vault = MemoryCredentialStore::default();
    let created = sessions::create(&mut store, &vault, sample_form()).unwrap();
    let mut form = sample_form();
    form.auth_type = AuthType::Key;
    form.key_path = Some("C:/keys/id_ed25519".into());
    form.password = None;
    sessions::update(&mut store, &vault, &created.id, form).unwrap();
    assert!(vault.get(&password_account(&created.id)).unwrap().is_none());
}

#[test]
fn update_restores_old_secret_when_db_fails() {
    let mut real = Store::open_in_memory().unwrap();
    let vault = MemoryCredentialStore::default();
    let created = sessions::create(&mut real, &vault, sample_form()).unwrap();
    let mut store = FailingStore::fail_on_update(real);
    let mut form = sample_form();
    form.password = Some("new-secret".into());
    let err = sessions::update(&mut store, &vault, &created.id, form).unwrap_err();
    assert_eq!(err.code, "database");
    assert_eq!(
        vault.get(&password_account(&created.id)).unwrap().unwrap().expose_secret(),
        "qs-test-password"
    );
}

#[test]
fn delete_aborts_when_vault_delete_fails() {
    let mut store = Store::open_in_memory().unwrap();
    let vault = FailingVault::fail_on_delete();
    let created = sessions::create(&mut store, &vault, sample_form()).unwrap();
    let err = sessions::delete(&mut store, &vault, &created.id).unwrap_err();
    assert_eq!(err.code, "credential");
    assert!(store.get_session(&created.id).is_ok());
}

#[test]
fn duplicate_copies_config_and_secret_with_new_name() {
    let mut store = Store::open_in_memory().unwrap();
    let vault = MemoryCredentialStore::default();
    let created = sessions::create(&mut store, &vault, sample_form()).unwrap();
    let copy = sessions::duplicate(&mut store, &vault, &created.id).unwrap();
    assert_eq!(copy.name, "prod-web-01 副本");
    assert_eq!(copy.last_connected_at, None);
    assert_eq!(
        vault.get(&password_account(&copy.id)).unwrap().unwrap().expose_secret(),
        "qs-test-password"
    );
}

#[test]
fn list_marks_unavailable_vault_without_failing() {
    let mut store = Store::open_in_memory().unwrap();
    let vault = MemoryCredentialStore::default();
    sessions::create(&mut store, &vault, sample_form()).unwrap();
    let failing = FailingVault::fail_on_get();
    let list = sessions::list(&mut store, &failing).unwrap();
    assert_eq!(list[0].credential_state, CredentialState::Unavailable);
}
```

`FailingVault` 在 `#[cfg(test)]` 中实现，可配置 set/get/delete 失败。`sample_form()` 返回与 `sample_input` 同字段的 `SessionFormDto`，密码固定为 `"qs-test-password"`。`FailingStore` 包装真实 `Store`，按配置让 update/delete 失败；`SessionRepository` 的其它方法透传。

- [ ] **Step 2: 运行测试确认失败**

Run: `cargo test -p quickshell --lib services::sessions`

Expected: FAIL。

- [ ] **Step 3: 实现 DTO 与 `credential_state`**

- `SessionDto`/`ForwardDto`/`SessionFormDto` camelCase。
- `to_session_dto(session, state)` 复制字段；`SessionFormDto::into_input()` 校验并转 `SessionInput`。
- `credential_state(vault, session)`：
  - 密码：present/missing/unavailable。
  - 公钥：有口令 present；无口令 not_required；读取失败 unavailable。
  - `get` 返回 `VaultError` 时 `unavailable`，不要让整个 list 失败。

- [ ] **Step 4: 实现服务层补偿**

在 `services/sessions.rs` 定义 `SessionRepository` trait，并 `impl SessionRepository for quickshell_store::Store`；测试用 `FailingStore` 包装真实 Store，按配置让 update/delete 失败。

严格按设计 §7.1：

- create：计划并应用秘密 → `store.create_session`；DB 失败删除新秘密。
- update：读旧快照 → 计划/应用 → `store.update_session`；DB 失败恢复快照。
- delete：读快照 → 删除秘密 → `store.delete_session`；DB 失败恢复快照；秘密删除失败则不删 DB。
- duplicate：读源快照 → 生成新 ID → 复制秘密 → `store.create_session`；DB 失败删新秘密。名称使用 `"<原名> 副本"`，若已存在则依次尝试 `"<原名> 副本 2"`、`3`…；副本 `last_connected_at` 为空。
- 所有 `SessionFormDto` 秘密字段立即转 `SecretString`；不要在错误/Debug 中带出。

- [ ] **Step 5: 加 Tauri 命令包装**

命令克隆 `store`/`vault`，`spawn_blocking` 调服务层；注册到 `invoke_handler`。命令层不做业务判断。

- [ ] **Step 6: 运行测试确认通过**

Run: `cargo test -p quickshell --lib`

Expected: 新增 5+ tests PASS。

- [ ] **Step 7: Commit**

```powershell
git add Cargo.lock src-tauri
git commit -m "feat(app): add session CRUD services with credential compensation"
```

---
### Task 6: SSH 测试连接、known_hosts 与超时

**Files:**
- Create: `src-tauri/src/services/connection.rs`
- Create: `src-tauri/src/commands/connection.rs`
- Modify: `src-tauri/src/dto.rs`
- Modify: `src-tauri/src/error.rs`
- Modify: `src-tauri/src/services/mod.rs`
- Modify: `src-tauri/src/commands/mod.rs`
- Modify: `src-tauri/src/lib.rs`
- Modify: `src-tauri/Cargo.toml`

**Interfaces:**
- Consumes: `SshClient`, `ConnectConfig`, `AuthMethod`, `KnownHosts`, `CredentialStore`, `AppPaths`, `test_lock`
- Produces:
  - `TestConnectionRequest { sessionId: Option<String>, host: String, port: u16, user: String, authType: AuthType, keyPath: Option<String>, password: Option<String>, passphrase: Option<String>, trustNewHost: bool, timeoutSeconds: u64, proxyType: ProxyType, jumpHost: Option<String> }`
  - `TestConnectionResult { ok: bool, latencyMs: u128, host: String, port: u16 }`
  - `connection::test(store: Arc<Mutex<Store>>, vault: Arc<dyn CredentialStore>, paths: AppPaths, lock: &tokio::sync::Mutex<()>, request: TestConnectionRequest) -> Result<TestConnectionResult, CommandError>`（async；网络操作期间不持有 store 锁，先取得 `lock`）
  - Tauri command `test_connection`

- [ ] **Step 1: 写失败的超时/秘密/unsupported 测试**

```rust
#[tokio::test]
async fn rejects_proxy_and_jump_host_as_unsupported() {
    let mut req = sample_request();
    req.proxy_type = ProxyType::Http;
    let err = connection::test(store_handle(), vault_handle(), paths(), &test_lock(), req)
        .await
        .unwrap_err();
    assert_eq!(err.code, "unsupported");

    let mut req = sample_request();
    req.jump_host = Some("ops@10.0.0.5".into());
    let err = connection::test(store_handle(), vault_handle(), paths(), &test_lock(), req)
        .await
        .unwrap_err();
    assert_eq!(err.code, "unsupported");
}

#[tokio::test]
async fn unreachable_sshd_times_out() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let mut req = sample_request();
    req.host = "127.0.0.1".into();
    req.port = addr.port();
    req.timeout_seconds = 1;
    let err = connection::test(store_handle(), vault_handle(), paths(), &test_lock(), req)
        .await
        .unwrap_err();
    assert_eq!(err.code, "timeout");
}

#[test]
fn unknown_host_maps_to_code_and_fingerprint() {
    let err = CommandError::from_core(CoreError::UnknownHostKey {
        host: "127.0.0.1".into(), port: 2222, fingerprint: "SHA256:abc".into(),
    });
    assert_eq!(err.code, "unknown_host_key");
    assert_eq!(err.details.unwrap()["fingerprint"], "SHA256:abc");
}

#[test]
fn empty_passphrase_becomes_none() {
    let mut req = sample_request();
    req.auth_type = AuthType::Key;
    req.key_path = Some("C:/key".into());
    req.passphrase = Some(String::new());
    assert!(req.normalized_passphrase().is_none());
}
```

`sample_request()` 返回 `127.0.0.1:22`、用户 `qs`、密码 `qs-test`、timeout 10、无代理/跳板；`store_handle()` 返回 `Arc<Mutex<Store::open_in_memory()>>`；`vault_handle()` 返回空的 `MemoryCredentialStore`；`paths()` 指向临时目录；`test_lock()` 返回新的 `tokio::sync::Mutex<()>`。

- [ ] **Step 2: 运行测试确认失败**

Run: `cargo test -p quickshell --lib connection`

Expected: FAIL。

- [ ] **Step 3: 实现请求校验与秘密解析**

`src-tauri/Cargo.toml` 增加 `quickshell-core = { path = "../crates/quickshell-core" }`（如果 Task 4 未加）。

- `timeoutSeconds` 夹在 1–120；默认由调用方传入。
- 公钥路径先展开开头的 `~/` 或 `~\` 为用户 home 目录，再传给 core；加一个纯函数单测 `expand_key_path("~/.ssh/id_ed25519")`。
- 密码认证：优先请求密码；否则 `sessionId` 读取 vault；仍无 → `invalid_input`。
- 公钥认证：口令优先请求值；空字符串 → None；可缺省。
- `proxyType != None` 或 `jumpHost` 非空 → `unsupported`（在读取秘密前返回）。
- known_hosts 路径用 `paths.known_hosts`。

- [ ] **Step 4: 实现测试连接**

- 取得全局 `test_lock`。
- 构造 `ConnectConfig`/`KnownHosts { path, trust_new: request.trustNewHost }`。
- `tokio::time::timeout(Duration::from_secs(timeout), async { SshClient::connect(...).await?; client.exec("true").await })`。
- 网络操作期间不要持有 SQLite `MutexGuard`；成功后再用 `tokio::task::spawn_blocking` 锁 store 执行 `touch_last_connected`。
- 成功：若 `sessionId` 存在，`store.touch_last_connected(id)`；返回耗时。
- 错误映射：`CoreError::UnknownHostKey` → code `unknown_host_key` + details host/port/fingerprint；`HostKeyMismatch` → `host_key_mismatch`；`Auth` → `auth`；`Key` → `key`；`Ssh` → `ssh`；`Io` → `io`；超时 → `timeout`；无效输入 → `invalid_input`。
- 认证错误消息不区分用户不存在/密码错。

- [ ] **Step 5: 加 Tauri 命令**

`test_connection(state: State<'_, AppState>, request: TestConnectionRequest) -> Result<TestConnectionResult, CommandError>`：网络部分 async，store 访问用 `spawn_blocking`；注册命令。

- [ ] **Step 6: 运行测试确认通过**

Run: `cargo test -p quickshell --lib connection`

Expected: 4 tests PASS。

- [ ] **Step 7: Commit**

```powershell
git add Cargo.lock src-tauri
git commit -m "feat(app): add SSH connection testing with known_hosts and timeout"
```

---
### Task 7: 前端基础、样式系统与外壳

**Files:**
- Modify: `package.json`
- Modify: `index.html`
- Create: `vitest.config.ts`
- Create: `scripts/check-styles.mjs`
- Delete: `src/styles.css`
- Create: `src/styles/index.css`
- Create: `src/styles/tokens.css`
- Create: `src/styles/themes.css`
- Create: `src/styles/base.css`
- Create: `src/styles/layout.css`
- Create: `src/styles/components/button.css`
- Create: `src/styles/components/field.css`
- Create: `src/styles/components/dialog.css`
- Create: `src/styles/components/toast.css`
- Create: `src/styles/views/session-manager.css`（初始空壳）
- Create: `src/lib/theme.ts`
- Create: `src/lib/theme.test.ts`
- Create: `src/app.ts`
- Modify: `src/main.ts`

**Interfaces:**
- Produces:
  - `ThemeSetting = "dark" | "light" | "system"`
  - `Accent = "blue" | "cyan" | "purple" | "green" | "amber"`
  - `Density = "compact" | "comfortable"`
  - `AppearanceSettings { theme: ThemeSetting; accent: Accent; density: Density }`
  - `ResolvedTheme = "dark" | "light"`
  - `resolveTheme(setting: ThemeSetting, prefersDark: boolean): ResolvedTheme`
  - `applyAppearance(settings: AppearanceSettings, doc?: Document): void`
  - `watchSystemTheme(getSetting: () => ThemeSetting, onChange: () => void): () => void`
  - `renderShell(root: HTMLElement): void`
  - `renderBootError(root: HTMLElement, message: string): void`

- [ ] **Step 1: 安装测试与样式检查依赖**

`package.json`：

```json
"scripts": {
  "dev": "vite",
  "build": "npm run check:styles && tsc && vite build",
  "preview": "vite preview",
  "test": "vitest run",
  "check:styles": "node scripts/check-styles.mjs",
  "tauri": "tauri"
}
```

devDependencies 加 `"vitest": "^5.1.1"`、`"jsdom": "^31.0.1"`；dependencies 加 `"@tauri-apps/plugin-dialog": "^2.8.4"`。

`vitest.config.ts`：

```ts
import { defineConfig } from "vitest/config";
export default defineConfig({ test: { environment: "jsdom" } });
```

- [ ] **Step 2: 写失败的主题测试**

`src/lib/theme.test.ts`：

```ts
import { describe, expect, it, beforeEach } from "vitest";
import { applyAppearance, resolveTheme } from "./theme";

describe("theme", () => {
  beforeEach(() => {
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.removeAttribute("data-accent");
    document.documentElement.removeAttribute("data-density");
  });

  it("resolves system theme", () => {
    expect(resolveTheme("system", true)).toBe("dark");
    expect(resolveTheme("system", false)).toBe("light");
    expect(resolveTheme("light", true)).toBe("light");
    expect(resolveTheme("dark", false)).toBe("dark");
  });

  it("applies appearance attributes", () => {
    applyAppearance({ theme: "light", accent: "purple", density: "comfortable" });
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(document.documentElement.dataset.accent).toBe("purple");
    expect(document.documentElement.dataset.density).toBe("comfortable");
  });
});
```

- [ ] **Step 3: 运行测试确认失败**

Run: `npm test -- --run src/lib/theme.test.ts`

Expected: FAIL，`theme.ts` 不存在。

- [ ] **Step 4: 实现主题模块**

- `applyAppearance` 解析 system 后写 `data-theme`；写 `data-accent`/`data-density`。
- `watchSystemTheme` 仅在设置为 system 时触发回调；返回取消函数。
- 只有这个文件写 `document.documentElement.dataset`。

- [ ] **Step 5: 建立 CSS 分层与 tokens**

- `index.css` 第一行声明 `@layer reset, tokens, theme, base, components, views, utilities;`，用 `@import` 引入各层文件（或由 `main.ts` 按顺序 import，但只能有一个入口）。
- `tokens.css`：从 `prototype/styles.css` 的 `:root` / `[data-theme]` 提取原语和暗/亮值；只允许这里出现颜色字面量。
- `themes.css`：定义设计 §9.7 的语义变量；深色 `:root, [data-theme="dark"]` 与 `[data-theme="light"]` 两份完整；accent 5 色；density 两档。
- `base.css`：reset、字体栈、滚动条、selection、focus-visible、reduced-motion。
- `layout.css`：`qs-app`、`qs-topbar`、`qs-sidebar`、`qs-main`、260px 侧栏、窗口最小尺寸适配。
- 初始 components：button、input/field、dialog、toast；只用语义变量。

- [ ] **Step 6: 实现样式检查脚本**

`scripts/check-styles.mjs`：

- 遍历 `src/styles/**/*.css`，跳过 `tokens.css`，禁止 `#hex`、`rgb()`、`hsl()`。
- 非 `themes.css` 禁止 `[data-theme=`。
- 遍历 `src/**/*.ts`，禁止 `style.color|backgroundColor|borderColor` 直接赋值。
- 失败时打印文件/行并退出 1；通过输出 `style check: ok`。

- [ ] **Step 7: 替换 hello 页面为 QuickShell 外壳**

- `index.html`：中文 lang、`data-theme="dark" data-accent="blue" data-density="compact"`、`#app`、`#toast-root`、`<link rel="stylesheet" href="/src/styles/index.css" />`；从 `prototype/index.html` 复制 SVG sprite 块（不修改 prototype）；删除 hello 内容和旧的 `src/styles.css` 引用。
- `app.ts`：`renderShell(root)` 生成顶部栏（品牌、搜索框、快速连接按钮、设置按钮）、侧栏（全部/最近/收藏/自定义分组占位、底部本地模式说明）、主区（标题、统计、搜索、网格/列表切换、新建会话按钮、空状态）。
- `main.ts`：boot 时应用默认外观并渲染外壳；捕获异常调用 `renderBootError`。
- 暂不加载数据；按钮可以显示“即将接入”的 toast 或暂时禁用，但页面必须是 QuickShell 外壳，不是 hello。

- [ ] **Step 8: 运行前端检查与构建**

Run: `npm run check:styles`
Expected: `style check: ok`。

Run: `npm test`
Expected: theme tests PASS。

Run: `npm run build`
Expected: tsc + Vite build 成功。

- [ ] **Step 9: GUI 冒烟**

Run: `npm run tauri build -- --debug --no-bundle`
Expected: `target/debug/quickshell.exe` 构建成功。

启动 exe，确认窗口显示 QuickShell 外壳（深色），不是 Tauri hello。

- [ ] **Step 10: Commit**

```powershell
git add package.json package-lock.json index.html vitest.config.ts scripts src
git commit -m "feat(ui): add design tokens, theme system, and app shell"
```

---
### Task 8: IPC 类型、AppStore 与会话管理只读首屏

**Files:**
- Create: `src/ipc/types.ts`
- Create: `src/ipc/commands.ts`
- Create: `src/ipc/errors.ts`
- Create: `src/store/app-store.ts`
- Create: `src/store/app-store.test.ts`
- Create: `src/lib/selectors.ts`
- Create: `src/lib/selectors.test.ts`
- Create: `src/components/session-card.ts`
- Create: `src/components/empty-state.ts`
- Modify: `src/styles/views/session-manager.css`
- Modify: `src/views/session-manager.ts`（新建）
- Modify: `src/app.ts`
- Modify: `src/main.ts`

**Interfaces:**
- Produces:
  - `Folder`、`Forward`、`Session`、`SessionForm`、`AppSettings`、`CommandError`、`CredentialState`、`TestConnectionRequest`、`TestConnectionResult` 类型（`AppSettings` 继承 `AppearanceSettings` 并追加终端/确认字段）
  - `AppApi` 接口与 `api` 默认实现；方法 `listFolders/listSessions/getSettings/createFolder/renameFolder/deleteFolder/createSession/updateSession/deleteSession/duplicateSession/updateSettings/getAppInfo/testConnection`
  - `AppStore(api: AppApi = api)`、`ViewFilter`、`ViewMode`
  - `visibleSessions(state)`、`recentSessions(state, limit)`、`favoriteSessions(state)`、`folderCounts(state)`

- [ ] **Step 1: 写失败的 selector/store 测试**

```ts
it("filters by search across name, host, user, tag, note", () => {
  const state = storeState({ search: "nginx" });
  expect(visibleSessions(state).map(s => s.id)).toEqual(["s-1"]);
});

it("returns recent sessions sorted and limited", () => {
  const state = storeState();
  expect(recentSessions(state, 4).map(s => s.id)).toEqual(["s-2", "s-1"]);
});

it("counts sessions per folder", () => {
  expect(folderCounts(storeState())).toEqual({ all: 2, recent: 2, favorites: 1, "f-prod": 1 });
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npm test -- --run src/lib/selectors.test.ts`

Expected: FAIL。

- [ ] **Step 3: 实现 IPC 类型与包装**

- 类型与 Rust DTO 一一对应，camelCase。
- `commands.ts` 只做 `invoke<T>(...)`；`errors.ts` 提供 `IpcError` 类，解析 `{code,message,details}`，未知错误映射 `internal`。
- 不在 IPC 层写 UI 逻辑。

- [ ] **Step 4: 实现 AppStore 和纯 selector**

- `AppStore`：`folders`、`sessions`、`settings`、`filter`、`search`、`viewMode`、`loading`、`error`、`connectionStatus`、`credentialWarning`。
- `loadAll()` 并行加载 folders/sessions/settings；失败设置 `error`，保留旧数据。
- `subscribe(listener)` 返回取消函数；`snapshot()` 返回只读状态。
- `selectors.ts` 纯函数；搜索大小写不敏感；recent 只包含 `lastConnectedAt` 非空的会话，按时间降序。

- [ ] **Step 5: 实现会话管理首屏**

- 侧栏：全部、最近、收藏、自定义分组、新建分组按钮（暂未接命令可禁用）。
- 主区：标题、统计、搜索、网格/列表切换、新建会话按钮（暂未接编辑器则禁用）。
- 最近最多 4 个卡片；收藏；全部/当前分组。
- 卡片显示名称、`user@host:port`、认证徽标、标签、最近时间、收藏星、测试连接按钮（暂禁用）、更多菜单（暂禁用）。
- 空状态、加载态、错误态。
- 所有颜色/间距走语义 tokens。

- [ ] **Step 6: 接入 boot**

`main.ts`：创建 AppStore，`await loadAll()`，应用 settings，渲染外壳 + session manager；失败显示 boot error。订阅 store 重绘主区；搜索输入只更新 store。

- [ ] **Step 7: 运行检查**

Run: `npm run check:styles`
Run: `npm test`
Run: `npm run build`

Expected: 全部 PASS。

- [ ] **Step 8: GUI 冒烟**

构建 debug exe 并启动；确认首屏是会话管理空状态（数据库为空），没有 hello 页面或控制台错误。

- [ ] **Step 9: Commit**

```powershell
git add src
git commit -m "feat(ui): load and render sessions on the session manager screen"
```

---
### Task 9: 会话编辑器外壳与基础标签

**Files:**
- Create: `src/components/dialog.ts`
- Create: `src/components/field.ts`
- Create: `src/views/session-editor.ts`
- Create: `src/lib/session-form.ts`
- Create: `src/lib/session-form.test.ts`
- Create: `src/styles/views/session-editor.css`
- Modify: `src/ipc/commands.ts`
- Modify: `src/ipc/types.ts`
- Modify: `src/store/app-store.ts`
- Modify: `src/views/session-manager.ts`
- Modify: `src/app.ts`

**Interfaces:**
- Produces:
  - `SessionFormState`（基础字段 + secrets + `clearPassword`/`clearPassphrase` + `credentialState` + `tab`）
  - `validateSessionForm(state, mode: "create"|"update"): FormErrors`
  - `toSessionFormDto(state): SessionForm`
  - `type OpenSessionEditorOptions = { mode: "create"; prefill?: Partial<SessionFormState>; carrySecret?: boolean } | { mode: "edit"; session: Session }`
  - `openSessionEditor(options: OpenSessionEditorOptions): void`
  - Tauri wrappers `createSession(form)` / `updateSession(id, form)`

- [ ] **Step 1: 写失败的表单校验测试**

```ts
it("requires name, host, user, and valid port", () => {
  const errors = validateSessionForm(emptyForm(), "create");
  expect(errors.name).toBe("请输入会话名称");
  expect(errors.host).toBe("请输入主机地址");
  expect(errors.user).toBe("请输入用户名");
  expect(errors.port).toBe("端口必须在 1–65535 之间");
});

it("requires password on password create", () => {
  const form = { ...validForm(), authType: "password", password: "" };
  expect(validateSessionForm(form, "create").password).toBe("请输入密码");
});

it("does not require password on update when one is saved", () => {
  const form = { ...validForm(), authType: "password", password: "" };
  expect(validateSessionForm(form, "update").password).toBeUndefined();
});

it("requires key path on key auth", () => {
  const form = { ...validForm(), authType: "key", keyPath: "" };
  expect(validateSessionForm(form, "create").keyPath).toBe("请选择或输入私钥路径");
});
```

`emptyForm()` 返回全空、authType=password、port=22、credentialState=missing 的表单；`validForm()` 返回 host `10.0.0.5`、user `deploy`、name `prod-web-01`、credentialState=`present`、密码 `"qs-test-password"`。

- [ ] **Step 2: 运行测试确认失败**

Run: `npm test -- --run src/lib/session-form.test.ts`

Expected: FAIL。

- [ ] **Step 3: 实现通用 dialog/field 与表单校验**

- `dialog.ts`：居中遮罩、标题/描述、内容滚动、footer 固定、Esc 关闭、焦点困在弹框内、打开时记录焦点并在关闭后恢复。
- `field.ts`：label、必填标记、错误文本、hint、输入控件。
- `session-form.ts`：纯状态与校验；新建密码必须有密码；编辑留空保留；公钥路径必填；端口范围；标签最多 2 个展示但保存全部。
- 秘密字段规则：编辑时只有 `credentialState === "present"` 显示“已保存，留空保持不变”；快速连接预填的秘密显示为普通新值。

- [ ] **Step 4: 实现基础标签 UI**

- 字段：名称*、分组 select、标签（逗号分隔）、主机*、端口*、用户名*、备注、认证方式分段控件、密码/私钥路径 + 口令、颜色、收藏。
- 密码/口令有显示/隐藏按钮；清除按钮只设置 flag，保存校验决定是否允许。
- 公钥路径有“选择文件”按钮，使用 `@tauri-apps/plugin-dialog` 的 `open({ multiple:false })`。
- 底部按钮：测试连接（禁用，Task 12 接）、取消、保存。
- 保存调用 create/update；成功刷新 store、关闭、toast；失败显示 `IpcError.message`，不关闭。
- 会话卡片双击/Enter/“编辑”打开编辑器；“新建会话”打开创建模式。

- [ ] **Step 5: 运行检查**

Run: `npm run check:styles`
Run: `npm test`
Run: `npm run build`

Expected: 全部 PASS。

- [ ] **Step 6: 手动验证**

- 构建并启动 App；新建密码会话并保存；列表出现卡片；重启 App 后仍在。
- 编辑会话，密码留空保存；打开编辑器确认仍显示“已保存”。
- 切换认证方式，确认旧字段隐藏、校验正确。

- [ ] **Step 7: Commit**

```powershell
git add src
git commit -m "feat(ui): add session editor shell and basic tab"
```

---
### Task 10: 分组 CRUD、会话操作与拖拽

**Files:**
- Modify: `src/views/session-manager.ts`
- Modify: `src/store/app-store.ts`
- Modify: `src/store/app-store.test.ts`
- Create: `src/components/menu.ts`
- Create: `src/components/confirm-dialog.ts`
- Create: `src/lib/ipc-mock.ts`（测试辅助，可选）
- Modify: `src/styles/views/session-manager.css`
- Modify: `src/styles/components/menu.css`
- Modify: `src/styles/components/dialog.css`

**Interfaces:**
- Produces:
  - `AppStore.createFolder(name)`、`renameFolder(id,name)`、`deleteFolder(id)`
  - `AppStore.deleteSession(id)`、`duplicateSession(id)`、`toggleFavorite(id)`、`moveSession(id, folderId)`
  - 命令包装 `createFolder/renameFolder/deleteFolder/deleteSession/duplicateSession/updateSession`

- [ ] **Step 1: 写失败的 store action 测试（mock IPC）**

```ts
vi.mock("../ipc/commands", () => ({
  createFolder: vi.fn(async name => ({ id: "f-new", name, parentId: null, sortOrder: 0, createdAt: "", updatedAt: "" })),
  updateSession: vi.fn(async (id, form) => ({ ...seedSession(id), folderId: form.folderId })),
  deleteSession: vi.fn(async () => {}),
}));

it("adds a created folder without reloading everything", async () => {
  const app = new AppStore(fakeIpc());
  await app.createFolder("测试");
  expect(app.snapshot().folders.map(f => f.name)).toContain("测试");
});

it("reverts a drag move when update fails", async () => {
  const app = new AppStore(failingIpc());
  await expect(app.moveSession("s-1", "f-x")).rejects.toThrow();
  expect(app.snapshot().sessions[0].folderId).toBe("f-1");
});
```

`fakeIpc()` 返回所有命令成功的内存实现；`failingIpc()` 的 `updateSession` 抛 `IpcError("database", "失败")`，其余成功；`seedSession(id)` 返回 folderId=`f-1` 的会话。

- [ ] **Step 2: 运行测试确认失败**

Run: `npm test -- --run src/store/app-store.test.ts`

Expected: FAIL。

- [ ] **Step 3: 实现分组与操作 UI**

- 分组树右键/更多菜单：新建、重命名、删除；删除确认提示“会话会移到未分组”。
- 会话卡片菜单：编辑、复制、收藏/取消收藏、移动到分组、删除。
- 删除会话确认框；复制后 toast，并保留凭据。
- 拖拽会话到分组：HTML5 dragstart/dragover/drop；乐观更新，失败回滚并 toast。
- `moveSession` 从当前 `Session` 构造完整 `SessionForm`，只改 `folderId`，密码/口令字段留空（后端保留已存秘密），不能只发送 `{folderId}`。
- 空分组/空状态。

- [ ] **Step 4: 实现 store actions 与错误回滚**

- 所有 action 成功后更新本地状态，避免整页 reload。
- 失败时恢复旧状态并抛出 `IpcError`，由视图 toast。
- 删除分组后本地把对应会话 `folderId = null`。
- 复制后刷新该会话的凭据状态（后端返回 DTO）。

- [ ] **Step 5: 运行检查**

Run: `npm test`
Run: `npm run build`

Expected: PASS。

- [ ] **Step 6: 手动验证**

- 新建/重命名/删除分组。
- 新建两个会话，拖拽其中一个到分组。
- 收藏、复制、删除；确认列表和数据库一致（重启后仍在）。

- [ ] **Step 7: Commit**

```powershell
git add src
git commit -m "feat(ui): add folder CRUD, session actions, and drag-and-drop"
```

---
### Task 11: 网络、转发、终端标签

**Files:**
- Modify: `src/views/session-editor.ts`
- Modify: `src/lib/session-form.ts`
- Modify: `src/lib/session-form.test.ts`
- Modify: `src/styles/views/session-editor.css`
- Modify: `src/ipc/types.ts`

**Interfaces:**
- Produces:
  - `validateNetwork(form)` / `validateForwards(form)`（在 `validateSessionForm` 内调用）
  - `ForwardFormState` 与 `toForwardDto(state)`
  - 标签切换不丢失表单状态

- [ ] **Step 1: 写失败的校验测试**

```ts
it("requires proxy host and port for http/socks5", () => {
  const form = { ...validForm(), proxyType: "http", proxyHost: "", proxyPort: null };
  expect(validateSessionForm(form, "create").proxyHost).toBe("请输入代理主机");
  expect(validateSessionForm(form, "create").proxyPort).toBe("请输入代理端口");
});

it("validates forward rows by type", () => {
  const form = { ...validForm(), forwards: [{ type: "local", bind: "127.0.0.1", localPort: 0, remoteHost: "", remotePort: null, enabled: true }] };
  expect(validateSessionForm(form, "create").forwards).toContain("本地端口必须在 1–65535");
});

it("keeps values across tab switches", () => {
  const state = { ...validForm(), tab: "network" };
  state.tab = "terminal";
  state.tab = "basic";
  expect(state.host).toBe("10.0.0.5");
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npm test -- --run src/lib/session-form.test.ts`

Expected: FAIL。

- [ ] **Step 3: 实现网络/转发/终端标签**

- 网络：代理类型、代理主机/端口、跳板机、keepalive、超时、自动重连；条件显示/校验。
- 转发：表格行（类型、绑定、本地端口、远端主机、远端端口、启用），添加/删除行；M1 仅保存，显示“M5 才会实际启用”的说明。
- 终端：默认路径、登录后命令、启用会话日志；显示“终端将在 M2 提供”的说明。
- 标签切换只改 `tab` 状态，不重建表单数据。
- 全部样式走 tokens。

- [ ] **Step 4: 运行检查**

Run: `npm run check:styles`
Run: `npm test`
Run: `npm run build`

Expected: PASS。

- [ ] **Step 5: 手动验证**

编辑一个会话，填代理/转发/终端字段，保存并重启；重新打开编辑器确认字段和转发行都在。测试连接遇到代理配置时显示“暂不支持”。

- [ ] **Step 6: Commit**

```powershell
git add src
git commit -m "feat(ui): add network, forwarding, and terminal tabs"
```

---
### Task 12: 快速连接、真实测试连接与主机指纹弹框

**Files:**
- Create: `src/lib/quick-connect.ts`
- Create: `src/lib/quick-connect.test.ts`
- Create: `src/views/quick-connect.ts`
- Create: `src/views/host-key-dialog.ts`
- Create: `src/lib/connection-flow.ts`
- Create: `src/lib/connection-flow.test.ts`
- Create: `src/styles/views/quick-connect.css`
- Modify: `src/views/session-editor.ts`
- Modify: `src/ipc/commands.ts`
- Modify: `src/ipc/types.ts`
- Modify: `src/app.ts`
- Modify: `src/views/session-manager.ts`

**Interfaces:**
- Produces:
  - `QuickConnectInput { raw, user, host, port, authType, password?, keyPath?, passphrase? }`
  - `parseQuickConnect(raw: string): { user: string; host: string; port: number } | { error: string }`
  - `testConnection(request): Promise<TestConnectionResult>`
  - `ConnectionTestDeps { test(req): Promise<TestConnectionResult>; confirmHostKey(info): Promise<boolean> }`
  - `runConnectionTest(request, deps: ConnectionTestDeps): Promise<TestConnectionResult>`：处理 unknown_host → 确认 → trustNewHost 重试；host_key_mismatch 硬失败
  - `openHostKeyDialog({ host, port, fingerprint, onTrust }): void`

- [ ] **Step 1: 写失败的解析/流程测试**

```ts
it("parses user@host:port", () => {
  expect(parseQuickConnect("deploy@10.0.0.5:2222")).toEqual({ user: "deploy", host: "10.0.0.5", port: 2222 });
});
it("defaults port to 22", () => {
  expect(parseQuickConnect("root@example.com")).toEqual({ user: "root", host: "example.com", port: 22 });
});
it("parses bracketed IPv6", () => {
  expect(parseQuickConnect("root@[::1]:2222")).toEqual({ user: "root", host: "::1", port: 2222 });
});
it("rejects missing user or invalid port", () => {
  expect("error" in parseQuickConnect("example.com")).toBe(true);
  expect("error" in parseQuickConnect("root@host:70000")).toBe(true);
});

it("retries only after trust is confirmed", async () => {
  const calls = [];
  const deps = {
    test: async req => { calls.push(req.trustNewHost); if (!req.trustNewHost) throw unknownHostError(); return okResult(); },
    confirmHostKey: async () => true,
  };
  expect((await runConnectionTest(sampleRequest(), deps)).ok).toBe(true);
  expect(calls).toEqual([false, true]);
});
it("does not offer trust for host key mismatch", async () => {
  const deps = { test: async () => { throw mismatchError(); }, confirmHostKey: async () => true };
  await expect(runConnectionTest(sampleRequest(), deps)).rejects.toMatchObject({ code: "host_key_mismatch" });
});
```

`sampleRequest()` 是合法的 `TestConnectionRequest`；`unknownHostError()`/`mismatchError()` 返回带 code 的 `IpcError`；`okResult()` 返回 `{ok:true, latencyMs:12, host:"10.0.0.5", port:22}`。

- [ ] **Step 2: 运行测试确认失败**

Run: `npm test -- --run src/lib/quick-connect.test.ts src/lib/connection-flow.test.ts`

Expected: FAIL。

- [ ] **Step 3: 实现快速连接**

- 顶栏“快速连接”和空状态按钮打开居中弹框。
- 输入 `user@host:port`；实时解析/错误提示；认证方式分段；密码/公钥字段。
- “测试连接”调用真实 `test_connection`；“保存为会话”把解析值和秘密（仅内存）预填到编辑器，由用户确认保存。
- 弹框内显示“M1 只测试连接，不提供终端”。

- [ ] **Step 4: 实现测试连接流程与指纹弹框**

- 编辑器底部“测试连接”和快速连接共用 `runConnectionTest`。
- 未知主机错误弹指纹确认；点击“信任并重试”带 `trustNewHost=true` 重试；取消结束。
- `host_key_mismatch` 直接显示硬错误，无信任按钮。
- 测试中禁用按钮并显示加载；超时/认证错误显示 `IpcError.message`，不关闭编辑器。
- 成功后 toast“测试连接成功（xx ms），终端将在后续版本提供”。

- [ ] **Step 5: 运行检查**

Run: `npm run check:styles`
Run: `npm test`
Run: `npm run build`

Expected: PASS。

- [ ] **Step 6: 手动 live 验证**

启动 WSL sshd（参考 `tools/test-ssh/README.md`），在 App 中：
- 密码会话测试成功；
- 错误密码显示认证失败；
- 未知主机出现指纹，确认后成功并写入 app data known_hosts；
- 再次测试不再提示；手工改 known_hosts 中的 key 后测试硬失败。

- [ ] **Step 7: Commit**

```powershell
git add src
git commit -m "feat(ui): add quick connect and live connection testing"
```

---
### Task 13: 设置弹框与主题切换

**Files:**
- Create: `src/views/settings-dialog.ts`
- Create: `src/lib/settings-draft.ts`
- Create: `src/lib/settings-draft.test.ts`
- Create: `src/styles/views/settings.css`
- Create: `src/styles/components/tabs.css`
- Modify: `src/app.ts`
- Modify: `src/ipc/commands.ts`
- Modify: `src/store/app-store.ts`

**Interfaces:**
- Produces:
  - `SettingsDraft { base: AppSettings; draft: AppSettings; isDirty(): boolean; set(patch: Partial<AppSettings>): void; revert(): void; }`
  - `openSettingsDialog(store: AppStore): void`
  - `AppStore.saveSettings(settings: AppSettings): Promise<void>`

- [ ] **Step 1: 写失败的草稿测试**

```ts
it("tracks dirty state and reverts", () => {
  const draft = new SettingsDraft(defaultSettings);
  expect(draft.isDirty()).toBe(false);
  draft.set({ theme: "light" });
  expect(draft.isDirty()).toBe(true);
  draft.revert();
  expect(draft.draft.theme).toBe("dark");
  expect(draft.isDirty()).toBe(false);
});
it("previews without committing", () => {
  const draft = new SettingsDraft(defaultSettings);
  applyAppearance(draft.draft);
  draft.set({ accent: "purple" });
  expect(document.documentElement.dataset.accent).toBe("purple");
  draft.revert();
  applyAppearance(draft.draft);
  expect(document.documentElement.dataset.accent).toBe("blue");
});
```

`defaultSettings` 是和后端 `AppSettings::default()` 相同的对象：dark/blue/compact、字体 Cascadia Code 栈、14、1.4、block、true、10000、true。

- [ ] **Step 2: 运行测试确认失败**

Run: `npm test -- --run src/lib/settings-draft.test.ts`

Expected: FAIL。

- [ ] **Step 3: 实现设置弹框**

- 标签：外观、终端、快捷键、关于。
- 外观：深色/浅色/跟随系统、5 强调色、密度、语言固定中文。
- 终端：字体、字号、行高、光标、闪烁、滚动缓冲、关闭确认。
- 快捷键：只读表；注明 M4 支持自定义。
- 关于：版本、app data 路径（调用 `get_app_info` 只读展示）、不使用遥测。
- 草稿 + 实时预览：修改外观立即 apply；取消/Esc 恢复并 apply；保存调用 `update_settings`，成功后更新 store，失败恢复并 toast。
- 点击顶栏齿轮打开。

- [ ] **Step 4: 运行检查**

Run: `npm run check:styles`
Run: `npm test`
Run: `npm run build`

Expected: PASS。

- [ ] **Step 5: 手动验证**

切换浅色/深色、强调色、密度，确认首页、编辑器、设置、快速连接、指纹弹框、toast 全部同步；取消后恢复；保存后重启 App 仍保留。

- [ ] **Step 6: Commit**

```powershell
git add src
git commit -m "feat(ui): add settings dialog with theme preview and persistence"
```

---
### Task 14: M1 总验收

**Files:**
- Modify: `README.md`
- Modify: `docs/ROADMAP.md`
- Modify: `docs/PERF_NOTES.md`（追加 M1 段落）
- Modify: `docs/superpowers/specs/2026-11-23-m1-session-management-design.md`（状态改为已实现，可选）

**Interfaces:**
- Consumes: 全部前序任务
- Produces: M1 验收记录和文档状态

- [ ] **Step 1: 跑完整自动检查**

```powershell
$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
npm run check:styles
npm test
npm run build
cargo check --manifest-path src-tauri/Cargo.toml
```

Expected: 全部通过；6 个 live Rust tests 仍默认 ignored。

- [ ] **Step 2: 准备一次性 SSH 服务器**

按 `tools/test-ssh/README.md` 启动 WSL sshd（2222 / qs / qs-test）并确认：

```powershell
Test-NetConnection 127.0.0.1 -Port 2222 -InformationLevel Quiet
```

Expected: `True`。

- [ ] **Step 3: 手动验收会话与凭据**

- 新建分组、密码会话、公钥会话；编辑、复制、收藏、拖拽、删除。
- 重启 App，确认分组/会话/设置全部保留。
- 编辑密码会话，密码留空保存，再测试连接成功；切换公钥再切回密码，确认旧秘密清理。
- 在 Windows Credential Manager 中确认存在 `quickshell` 条目；删除会话后条目消失（或明确失败提示）。

- [ ] **Step 4: 扫描本地数据确认无秘密**

```powershell
$dir = Join-Path $env:APPDATA "com.quickshell.desktop"
$needles = @("qs-test", "qs-test-password", "PRIVATE KEY")
Get-ChildItem $dir -File | ForEach-Object {
  $text = [Text.Encoding]::UTF8.GetString([IO.File]::ReadAllBytes($_.FullName))
  foreach ($needle in $needles) { if ($text.Contains($needle)) { throw "secret '$needle' found in $($_.Name)" } }
}
"secret scan: clean"
```

Expected: `secret scan: clean`。

- [ ] **Step 5: 测试连接四种路径**

- 正确密码：成功并显示耗时。
- 错误密码：`auth` 错误，不泄露用户是否存在。
- 未知主机：显示 SHA256 指纹；确认后重试成功并写入 known_hosts；再次测试不提示。
- 篡改 known_hosts 中的 key：`host_key_mismatch` 硬失败，无信任按钮。
- 代理/跳板机配置：`unsupported`。

- [ ] **Step 6: 主题与样式验收**

- 深色/浅色/跟随系统、5 种强调色、两档密度全部切换。
- 检查首页、编辑器、设置、快速连接、指纹弹框、toast、空状态、错误态。
- `npm run check:styles` 通过；确认没有硬编码颜色和组件主题分支。

- [ ] **Step 7: 性能粗测**

用任务管理器记录：启动到可交互时间、QuickShell 主进程内存、WebView2 子进程合计；追加到 `docs/PERF_NOTES.md`。只记录量级，不做优化。

- [ ] **Step 8: 更新文档**

- `README.md`：M1 已完成，下一步 M2 真实终端。
- `docs/ROADMAP.md`：M1 标为已完成，列出实际交付与未做项。
- `docs/PERF_NOTES.md`：追加 M1 数据。
- 设计文档状态改为“已实现”。

- [ ] **Step 9: 最终 Commit**

```powershell
git add README.md docs
git commit -m "chore: complete M1 session management acceptance"
```

---
## 计划自检

- **Spec coverage:** 覆盖设计文档 §2.1 的全部 M1 做项；§2.2 的非目标没有被任务偷偷实现；§7 一致性、§9.7 样式架构、§11 测试都在任务中有落点。
- **Review Focus mapping:** 秘密生命周期（Task 3/5/9/10）、凭据库不可用（Task 5/8）、连接失败（Task 6/12/14）、主题完整性（Task 7/13/14）、快速连接（Task 12）。
- **Type consistency:** `SessionFormDto`/`SessionForm`、`credentialState`、`AppSettings`、`TestConnectionRequest` 在前后端任务中保持同一命名；`Store` 接收 ID，命令层负责 UUID。
- **Proportion:** 计划按任务边界描述签名、关键测试和验收，不转录完整实现；实现细节留给执行者。
