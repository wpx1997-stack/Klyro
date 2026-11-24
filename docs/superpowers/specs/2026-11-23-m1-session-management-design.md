# QuickShell M1 设计：会话存储与会话管理

- 状态：已实现（2026-11-24）
- 日期：2026-11-23
- 关联：`docs/SPEC.md`、`docs/ARCHITECTURE.md`、`docs/ROADMAP.md`、`prototype/`
- 前置：M0 已完成（Tauri 2 壳、`quickshell-core` SSH/SFTP、`ssh-probe`）
- 已选方案：B（保留原型视觉，重写 M1 所需前端；不直接搬运原型 5240 行模拟代码）

## 1. 意图与成功标准

M1 要把 QuickShell 从“能连 SSH 的骨架”变成“可日常打理的会话管理器”：

- 第一次打开就是正式会话管理首屏，不再是 Tauri hello 页面。
- 会话、分组、设置保存在本机 SQLite；重启 App 后仍在。
- 密码和私钥口令只进 Windows Credential Manager（后续 macOS Keychain），绝不进 SQLite、日志或前端持久化。
- 新建/编辑会话是居中弹框，认证只做密码 + 公钥。
- 可以在保存前测试真实 SSH 连接；真正的终端和 SFTP 工作区仍属于 M2/M3。
- 视觉上延续原型：深色默认、电光蓝强调、紧凑专业、中文优先。

M1 验收的最终标准：新建密码会话和公钥会话，重启后仍存在；密码/口令在 SQLite 中不可见；测试连接能成功、能报错、能处理未知主机指纹；界面无模拟终端。

## 2. 范围

### 2.1 做

- 新增 `crates/quickshell-store`：SQLite 连接、迁移、会话/分组/转发/设置仓储与单测。
- 新增 OS 凭据库封装：保存、读取、删除会话密码与私钥口令。
- Tauri 命令：分组 CRUD、会话 CRUD/复制、设置读写、连接测试。
- 前端会话管理首屏：左侧分组树，右侧最近/收藏/全部会话，搜索、网格/列表、收藏、拖拽移动到分组。
- 会话编辑器居中弹框：基础（含认证）、网络、转发、终端四个标签；字段持久化。
- 快速连接：解析 `user@host:port`，可测试连接，可带入编辑器保存为正式会话。
- 设置居中弹框：主题、强调色、密度、终端外观参数；快捷键页先只读。
- 未知主机指纹确认弹框；“信任并重试”后才写 known_hosts。
- 空状态、错误提示、toast、表单校验。

### 2.2 不做

- 真实终端、xterm.js、SSH 会话保持、标签页、分屏（M2）。
- SFTP 文件树、上传下载（M3）。
- 端口转发的实际启停（M5）；M1 只保存转发规则。
- 代理、跳板机的实际连接（M5）；M1 保存字段，测试连接遇到这些配置时明确返回“暂不支持”。
- 命令面板、快捷命令、日志导出、快捷键自定义（M4）。
- SSH Agent、2FA、keyboard-interactive。
- 导入 Xshell/MobaXterm/PuTTY、云同步、插件。
- 修改 `prototype/`。

### 2.3 反目标

- 为了快而把原型模拟终端/模拟文件系统带进正式工程。
- 把密码、口令或私钥内容写进 SQLite、localStorage、日志、URL 或错误消息。
- 做出一个看似可用的假终端或假连接。
- 在 M1 引入 React 或重写 SSH 核心。

## 3. 约束

- 前端：TypeScript + Vite，无 React；复用原型 CSS 设计变量和组件观感。
- **样式单一入口**：所有样式从 `src/styles/index.css` 进入，使用 CSS `@layer` 固定层级；组件样式只消费语义变量，不在组件里硬编码颜色/主题分支。
- **主题统一管理**：深色/浅色、强调色、密度只通过 `<html>` 上的 `data-theme` / `data-accent` / `data-density` 切换；只有 `theme.ts` 允许修改这些属性。
- 后端：Tauri 2 命令做薄适配；SSH 继续使用 `quickshell-core`。
- 存储：`rusqlite` bundled；数据库和 known_hosts 放 Tauri app data 目录。
- 凭据：`keyring`，service 固定为 `quickshell`。
- 跨平台：路径、凭据、字体不写死 Windows；Windows 先行，macOS 后续可直接编译。
- 测试优先：存储和纯前端逻辑先写失败测试；Tauri 命令层靠薄逻辑 + 手动 smoke。
- 不使用生产凭据；live 测试继续用一次性 WSL/测试机。

## 4. 方案选择

- **A. 直接移植原型**：最快拿到完整界面，但会把 5240 行模拟终端/文件树/localStorage 代码带入正式工程，M2/M3 需要反复清理。放弃。
- **B. 保留视觉，重写 M1 界面（已选）**：复用原型的 CSS 变量、组件样式、截图级布局，但只实现 M1 所需的 TS 模块；存储独立 crate、凭据可替换、测试充分。
- **C. 后端优先 + 最简 UI**：实现最快，但 App 首屏不像产品，和 M1 目标冲突。放弃。

B 的代价是前端工作量比 A 大，但换来可持续的 M2/M3 基础。M0 的 SSH 核心不重写。

## 5. 总体结构

```text
Frontend (TypeScript, no framework)
  src/main.ts                 boot
  src/app.ts                  shell, dialogs, global events
  src/ipc/                    invoke 包装、DTO 类型、错误映射
  src/store/                  AppStore：状态、筛选、订阅
  src/views/                  session-manager / session-editor / quick-connect / settings / host-key
  src/components/             dialog、toast、menu、field、empty-state、session-card
  src/lib/                    dom、format、validate、quick-connect 解析
  src/styles/
    index.css                 唯一样式入口 + @layer 顺序
    tokens.css                颜色原语、间距、字体、圆角、阴影、动效
    themes.css                深/浅主题 + 强调色 + 密度的语义变量
    base.css                  reset、全局排版、焦点环、滚动条
    layout.css                App 外壳、顶部栏、侧栏、主内容
    components/               button / field / dialog / menu / toast / card / tree / tabs
    views/                    session-manager / session-editor / settings / quick-connect

Tauri (Rust)
  src-tauri/src/commands/     folders / sessions / settings / connection
  src-tauri/src/state.rs      AppState：Store + Vault + paths
  src-tauri/src/vault.rs      CredentialStore trait + keyring 实现 + 内存测试实现
  src-tauri/src/dto.rs        camelCase DTO、CommandError

Storage
  crates/quickshell-store/src/lib.rs
    migrations/001_init.sql（include_str!）
    models.rs / folders.rs / sessions.rs / settings.rs / error.rs
```

依赖方向：`src-tauri` → `quickshell-store` + `quickshell-core`；`quickshell-store` 不依赖 Tauri 和 SSH；前端只通过 IPC 访问数据。

## 6. 数据与存储

### 6.1 位置

- 数据库：`<app_data_dir>/quickshell.db`
- known_hosts：`<app_data_dir>/known_hosts`（OpenSSH 格式，不碰用户 `~/.ssh/known_hosts`）
- 日志：M1 只输出到开发控制台；不落含参数的日志。M6 再做文件日志轮转。
- 测试：`Store::open_in_memory()`；临时目录用于迁移/文件测试。

### 6.2 迁移

`quickshell-store` 内嵌 SQL，使用 `PRAGMA user_version` 顺序迁移，启动时在事务内执行。连接初始化：

```sql
PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
```

迁移 1 创建下列表（所有时间用 UTC RFC3339 文本）：

```sql
folders(
  id TEXT PRIMARY KEY, name TEXT NOT NULL,
  parent_id TEXT REFERENCES folders(id) ON DELETE CASCADE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
)

sessions(
  id TEXT PRIMARY KEY, name TEXT NOT NULL,
  folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL,
  host TEXT NOT NULL, port INTEGER NOT NULL,
  user TEXT NOT NULL,
  auth_type TEXT NOT NULL CHECK (auth_type IN ('password','key')),
  key_path TEXT,
  proxy_type TEXT NOT NULL DEFAULT 'none' CHECK (proxy_type IN ('none','http','socks5')),
  proxy_host TEXT, proxy_port INTEGER,
  jump_host TEXT,
  keepalive INTEGER NOT NULL DEFAULT 30,
  timeout INTEGER NOT NULL DEFAULT 10,
  auto_reconnect INTEGER NOT NULL DEFAULT 1,
  default_path TEXT, start_command TEXT,
  log_enabled INTEGER NOT NULL DEFAULT 1,
  tags TEXT NOT NULL DEFAULT '[]',
  note TEXT,
  color TEXT NOT NULL DEFAULT 'blue',
  favorite INTEGER NOT NULL DEFAULT 0,
  last_connected_at TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
)

forwards(
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('local','remote','socks5')),
  bind TEXT NOT NULL DEFAULT '127.0.0.1',
  local_port INTEGER NOT NULL,
  remote_host TEXT, remote_port INTEGER,
  enabled INTEGER NOT NULL DEFAULT 1
)

settings(key TEXT PRIMARY KEY, value TEXT NOT NULL)
```

索引：`sessions(folder_id)`、`sessions(last_connected_at DESC)`、`forwards(session_id)`、`folders(parent_id)`。

**没有密码、口令或私钥内容列。** `tags` 存 JSON 字符串；`favorite`/`enabled`/`log_enabled` 用 0/1。

### 6.3 仓储行为

- `create_folder` / `rename_folder` / `delete_folder` / `list_folders`。
  - 删除分组：其会话 `folder_id` 置 NULL（回到未分组），子分组级联删除。
  - M1 UI 只创建一级分组；`parent_id` 为后续嵌套树保留。
- `create_session` / `update_session` / `delete_session` / `list_sessions` / `duplicate_session`。
  - 更新/创建会话与转发规则在**同一事务**内完成。
  - 复制会话：复制非秘密配置和转发规则；秘密由命令层单独复制。名称使用 `"<原名> 副本"`，重名时追加 `2`、`3`；副本的 `last_connected_at` 置空，时间戳重新生成。
  - 删除会话：级联删除转发规则；命令层同时清理凭据（见 §7.1）。
  - 会话按名称排序；最近连接按 `last_connected_at DESC`。
  - 私钥路径按用户输入原样保存（文件选择器返回绝对路径）；仅在读取私钥时展开开头的 `~/` 或 `~\`。
  - 跳板机在 v1 按 `user@host[:port]` 字符串保存；M1 只校验非空格式，不建立跳板连接。
- `get_settings` / `update_settings`：`AppSettings` 整体序列化为 JSON，存 `settings('app', json)`；缺失时返回默认值。
  - 读取时做范围/枚举归一化，坏值回退默认值，不 panic。
- 所有输入做长度/范围校验，错误用 `StoreError::{InvalidInput, NotFound, Db, Migration, Serde}` 区分。

## 7. 凭据存储

`CredentialStore` trait：

```rust
fn get(&self, account: &str) -> Result<Option<SecretString>, VaultError>;
fn set(&self, account: &str, secret: &SecretString) -> Result<(), VaultError>;
fn delete(&self, account: &str) -> Result<(), VaultError>;
fn exists(&self, account: &str) -> Result<bool, VaultError>;
```

- 生产实现：`keyring`，service = `quickshell`，account = `session:<id>:password` / `session:<id>:passphrase`。
- 测试实现：进程内 `Mutex<HashMap>`；测试绝不碰真实 Credential Manager。
- 前端 DTO 只返回 `credentialState`（present/missing/not_required/unavailable），永不返回秘密。
- 保存语义：
  - 新建密码会话：必须提供非空密码。
  - 编辑已有密码会话：密码输入留空 = 保留原密码；输入新值 = 覆盖；点“清除密码”会清空输入并要求重新输入；若仍保持密码认证，保存时必须有新密码，只有切换到公钥才会实际删除密码凭据。
  - 切换认证方式：删除旧方式的凭据（password ↔ key 的口令）。
  - 删除/复制会话：对应删除/复制凭据。
- **硬不变式**：M1 创建的密码会话在正常状态下必须有一条密码凭据。列表读取时若凭据缺失，标记为 `missing`；此时编辑保存（密码留空）或测试连接都返回可读错误，要求重新输入，不静默产生永远无法连接的会话。
- 公钥认证的口令是可选的：空字符串视为 `None`，不触发“缺少口令”错误。

### 7.1 SQLite 与凭据库的一致性

SQLite 是会话是否存在的唯一真相；凭据库只存秘密。命令执行顺序固定为“秘密操作 → 数据库提交”，失败时做补偿：

- **create_session**：先写秘密，再插入数据库（含转发，事务）。数据库失败 → 删除刚写入的秘密；秘密写入失败 → 不写数据库。返回对应错误。
- **update_session**：先读取旧秘密快照（用于回滚），再应用新秘密，最后更新数据库事务。数据库失败 → 恢复旧秘密（有则写回，无则删除），返回数据库错误；秘密操作失败 → 不更新数据库。
- **delete_session**：先删除密码/口令凭据，再删除数据库行。数据库删除失败 → 尝试恢复刚删除的凭据；凭据删除失败 → 不删除数据库，返回 `credential`，避免产生无法追踪的孤儿秘密。
- **duplicate_session**：先生成新 ID，复制旧秘密到新 ID，再插入副本。数据库失败 → 删除新 ID 的秘密；秘密复制失败 → 回滚新行，返回 `credential`。
- 补偿操作本身失败时返回 `credential` 或 `internal`，消息说明“凭据可能未完全同步”，不假装成功。
- 以上流程做成命令层可单测的纯逻辑（注入内存 `CredentialStore` 和临时 `Store`）。

### 7.2 凭据库不可用

`list_sessions` 不为每个会话硬失败。每个 `SessionDto` 带 `credentialState`：

- `present`：当前认证方式所需凭据已存在。
- `missing`：密码会话没有密码，或公钥会话存在但找不到已保存口令（口令本可选，缺失通常不提示）。
- `not_required`：公钥会话没有保存口令；这是正常状态。
- `unavailable`：本次读取凭据库失败。

只要有一个会话是 `unavailable`，前端顶部显示一次警告条“系统凭据库暂时不可用，部分已保存密码无法读取”；会话列表仍可用。测试连接在需要秘密但读不到时返回 `credential` 错误。

- 错误信息只包含会话 ID 和操作，不含秘密。
- 私钥路径支持把开头的 `~/` 或 `~\` 展开为用户 home 目录；文件选择用 `tauri-plugin-dialog`。

## 8. Tauri 命令与错误

所有命令 async；SQLite/keyring 的阻塞操作通过 `spawn_blocking` 执行。DTO 用 `serde(rename_all = "camelCase")`。

| 命令 | 输入 | 输出 |
| --- | --- | --- |
| `list_folders` | — | `FolderDto[]` |
| `create_folder` | `{name}` | `FolderDto` |
| `rename_folder` | `{id,name}` | `FolderDto` |
| `delete_folder` | `{id}` | `()` |
| `list_sessions` | — | `SessionDto[]`（含 `credentialState`、转发规则） |
| `create_session` | `SessionFormDto` | `SessionDto` |
| `update_session` | `{id, form}` | `SessionDto` |
| `delete_session` | `{id}` | `()` |
| `duplicate_session` | `{id}` | `SessionDto` |
| `get_settings` | — | `AppSettingsDto` |
| `update_settings` | `AppSettingsDto` | `AppSettingsDto` |
| `test_connection` | `TestConnectionDto` | `TestConnectionResultDto` |

`SessionFormDto`（非秘密 + 可选秘密）：

- `name, folderId, host, port, user, authType, keyPath, proxyType, proxyHost, proxyPort, jumpHost, keepalive, timeout, autoReconnect, defaultPath, startCommand, logEnabled, tags, note, color, favorite, forwards`
- 秘密相关：`password?: string`、`passphrase?: string`、`clearPassword?: bool`、`clearPassphrase?: bool`
- 所有字符串到达 Rust 后尽快包进 `SecretString`；不打印、不 Debug 输出。

`TestConnectionDto`：

- `sessionId?: string`（编辑已保存会话时用于回退读取已存凭据）
- `host, port, user, authType, keyPath`
- `password?: string`、`passphrase?: string`
- `trustNewHost: boolean`
- `timeoutSeconds: number`（1–120，默认取会话的 `timeout`，再回退 10）
- `proxyType`、`jumpHost`：非 none/空时返回 `unsupported`（M5 才支持）。

`TestConnectionResultDto`：`{ ok: true, latencyMs, host, port }`。

`CommandError` 序列化为：

```json
{ "code": "unknown_host_key", "message": "未知主机密钥...", "details": { "host": "...", "port": 2222, "fingerprint": "SHA256:..." } }
```

错误码：`invalid_input`、`not_found`、`database`、`credential`、`unsupported`、`unknown_host_key`、`host_key_mismatch`、`auth`、`key`、`ssh`、`io`、`timeout`、`internal`。

连接测试流程：

1. 前端校验表单；构造 DTO。
2. Rust 解析秘密：优先请求中的值；否则用 `sessionId` 从凭据库读取。密码认证没有任何可用密码 → `invalid_input`；公钥认证的口令可缺省，空字符串按 `None` 处理。
3. 用 `tokio::time::timeout(timeoutSeconds)` 包住 `SshClient::connect` + `exec("true")`，超时返回 `timeout`，并断开/丢弃连接。
4. 成功后断开；若 `sessionId` 存在，更新 `last_connected_at`；返回耗时。
5. 未知主机：返回 `unknown_host_key` + 指纹；前端弹框确认，用户点“信任并重试”后同一请求带 `trustNewHost=true` 重试。
6. 指纹变化：返回 `host_key_mismatch`，硬失败，无“忽略”入口。
7. 认证失败：`auth`，不区分“用户不存在/密码错”，避免枚举。
8. 用户关闭测试弹框不取消后端请求；请求受超时约束，前端忽略过期结果。M1 不提供单独的取消命令。

known_hosts 写入是全局串行化的：`AppState` 持有 `tokio::sync::Mutex<()>`，所有 `test_connection` 调用先取得该锁，避免并发学习同一主机时交错写文件。

`AppState`：`Mutex<Store>`、`Arc<dyn CredentialStore>`、`test_lock: tokio::sync::Mutex<()>`、`paths { db, known_hosts, app_data }`。启动时创建目录、打开数据库、跑迁移；失败则用原生错误弹框显示可读原因并退出，不静默降级到内存数据库。

## 9. 前端信息架构与交互

### 9.1 外壳

- 保留系统原生标题栏（架构决定）；应用内顶部栏参考原型：品牌、会话搜索、快速连接、设置。
- 顶部标签栏 M1 只显示固定的“会话管理”；M2 再扩展会话标签。
- 左侧栏 260px：品牌/会话、分组树、底部“本地模式”安全说明。
- 主区：标题、会话统计、搜索框、网格/列表切换、新建会话。
- 居中弹框统一宽 `min(860px, 92vw)`、高 `min(760px, 86vh)`，内容滚动、底部操作固定。
- 无 React；用 DOM 构造函数 + 小型 `AppStore` 订阅。渲染只更新受影响容器，不在每次按键时重绘整页。

### 9.2 会话管理首屏

- 分组树：全部会话、最近连接、收藏、分隔线、自定义分组 + “新建分组”。
- 主区分三段：最近连接（最多 4）、收藏、全部会话；选择某个分组时只显示该组会话。
- 网格卡片：图标/颜色、名称、`user@host:port`、认证徽标、标签、最近时间、收藏星、测试连接按钮、更多菜单。
- 列表视图：同字段的紧凑行。
- 搜索：按名称、主机、用户、标签、备注即时过滤（前端过滤，数据量 M1 很小）。
- 拖拽会话到分组：调用 `update_session` 只改 `folderId`；失败回滚并 toast。
- 空状态：没有会话时引导“新建会话”或“快速连接”。
- 状态：M1 只有“未测试 / 测试中 / 成功 / 失败”，保存在内存，不写库；重启后回到未测试。
- 交互：单击卡片选中；双击或 Enter 打开编辑器；卡片主按钮是 **测试连接**，成功会更新最近连接；更多菜单提供编辑/复制/收藏/移动/删除。真正的“打开终端”在 M2 出现，M1 不放置假终端入口。

### 9.3 会话编辑器

四标签，基础默认：

- **基础**：会话名称*、分组、标签、主机*、端口*、用户名*、备注、认证方式（密码/公钥分段控件）、密码（显示“已保存，留空保持不变”+ 清除）或私钥路径 + 口令（同样语义）、颜色、收藏。
- **网络**：代理类型（无/HTTP/SOCKS5）、代理主机/端口、跳板机、keepalive、超时、自动重连。M1 只保存，测试连接遇到非直接连接会明确提示暂不支持。
- **转发**：规则表（local/remote/socks5、绑定地址、本地端口、远端主机、远端端口、启用）；可增删行，随会话保存；M1 不启动转发。
- **终端**：默认路径、登录后执行命令、启用会话日志；终端字体/字号从全局设置继承，M1 不预览终端。

校验：名称/主机/用户名非空；端口 1–65535；密码认证在新建时必须提供密码；公钥认证必须提供路径；代理/转发字段按类型条件校验；错误就地显示，不用 alert。

底部：测试连接、取消、保存。保存成功后刷新列表、关闭弹框、toast；测试成功只显示结果，不自动保存。

### 9.4 快速连接

- 输入 `user@host:port`（端口可省略；支持 `user@[::1]:22`）。
- 选择密码/公钥并输入对应凭据，或复用已保存会话？M1 只做临时连接，不提供“选择已保存会话”。
- 操作：测试连接、保存为会话（打开编辑器并预填，不直接落库）。
- **秘密传递**：密码/口令只在内存中随预填进入编辑器，作为“尚未保存的新值”处理；保存时写入凭据库。编辑器不得把它写进 localStorage、URL 或 DOM 之外的持久化位置；取消则丢弃。
- 解析/校验放纯函数，用 vitest 覆盖；快捷输入不写 localStorage。

### 9.5 设置

- 外观：主题（深色/浅色/跟随系统）、5 种强调色、密度（紧凑/舒适）、语言固定中文。
- 终端：字体栈、字号、行高、光标样式/闪烁、滚动缓冲、关闭确认；M1 持久化，M2 生效。
- 快捷键：展示当前快捷键表，只读；自定义留到 M4。
- 关于：版本、数据目录（只读展示）、不使用遥测。
- **设置采用“草稿 + 实时预览 + 一次保存”**：打开弹框时复制一份已保存设置；修改主题/强调色/密度立即预览到 `<html>`，但不写库；点“保存”调用一次 `update_settings`，成功后关闭；点“取消”/Esc 恢复已保存设置。终端设置在 M1 只保存，不产生预览。
- 设置写库失败时回滚预览并 toast，不假装成功。
- 跟随系统主题用 `matchMedia` 监听；系统主题变化只在当前设置为 `system` 时生效。

### 9.6 主机指纹弹框

- 显示 `host:port` 和 SHA256 指纹，文案说明“只在你确认这是目标服务器时继续”。
- 按钮：取消 / 信任并重试。
- 指纹不匹配时不显示“信任”按钮，只显示硬失败和“取消”。

### 9.7 样式与主题架构

目标：深色/浅色、强调色、密度全局一致；样式只有一个来源，组件里不出现“东一块西一块”的颜色和主题判断。

**分层**

`src/styles/index.css` 是唯一样式入口，按固定顺序声明 CSS Cascade Layers：

```css
@layer reset, tokens, theme, base, components, views, utilities;
```

1. `tokens.css`：原语（primitive）。原始色板、间距刻度、字号、行高、圆角、阴影、层级、动效时长。只允许这里出现十六进制/`rgb()` 颜色字面量。
2. `themes.css`：语义层（semantic）。把原语映射为组件真正使用的变量，例如：
   - `--qs-color-bg`、`--qs-color-surface`、`--qs-color-surface-muted`
   - `--qs-color-text`、`--qs-color-text-muted`、`--qs-color-text-faint`
   - `--qs-color-border`、`--qs-color-border-strong`
   - `--qs-color-accent`、`--qs-color-accent-soft`、`--qs-color-accent-border`
   - `--qs-color-danger`、`--qs-color-success`、`--qs-color-warning`
   - `--qs-control-height`、`--qs-space-1..8`、`--qs-radius-sm/md/lg`、`--qs-shadow-1/2`
3. `base.css`：reset、全局排版、selection、scrollbar、`:focus-visible` 焦点环、`prefers-reduced-motion`。
4. `components/`：button、input、select、checkbox、dialog、menu、toast、badge、card、tree、tabs 等，只消费语义变量。
5. `views/`：会话管理、编辑器、设置、快速连接等布局组合；只通过根类名限定作用域（如 `.qs-view-settings`），不写全局标签选择器。
6. `utilities.css`：少量布局工具类；不提供颜色类，避免绕过主题。

**主题、强调色、密度**

- 主题只由 `<html data-theme="dark|light">` 决定；`themes.css` 同时定义两份完整语义变量。组件文件中**禁止**出现 `[data-theme=...]` 分支或深/浅色两套样式。
- 强调色由 `<html data-accent="blue|cyan|purple|green|amber">` 决定，只覆盖 accent 系列变量；柔和色/边框色用 `color-mix()` 从 accent 派生。
- 密度由 `<html data-density="compact|comfortable">` 决定，只覆盖控制高度、间距、行距相关变量。
- 组件只使用 `--qs-*` 语义变量；动态值（例如未来文件树宽度）允许 JS 设置 CSS 变量，但不允许 JS 直接写颜色/背景。
- 如果某个组件确实需要主题特例，只能写在 `themes.css` 并注明原因，不能散落在组件文件。

**主题切换模式**

新增唯一主题模块 `src/lib/theme.ts`：

- `resolveTheme(setting, prefersDark): "dark" | "light"`：纯函数，处理 `system`。
- `applyAppearance(settings)`：唯一允许写 `document.documentElement.dataset` 的地方。
- `watchSystemTheme()`：只有当前设置为 `system` 时监听 `matchMedia` 变化。
- 设置弹框预览用 `applyAppearance(draft)`；取消时用已保存设置重新 apply；保存成功后持久化。
- 启动时先应用已保存设置，再渲染主界面；`index.html` 初始为深色背景和启动占位，避免白屏闪烁。

**命名与约束**

- 类名使用 `qs-` 前缀 + BEM 近似写法：`qs-session-card`、`qs-session-card__title`、`qs-dialog__footer`。
- 状态用 `.is-active` / `.is-open` / `[aria-selected="true"]`；变体优先用 `data-*` 属性。
- 图标统一用 SVG sprite + `currentColor`，不写死颜色。
- 深/浅主题都满足可读对比度；focus ring、危险色、禁用态在两套主题下都要检查。
- 新增 `npm run check:styles`：扫描 `src/styles` 和 `src/**/*.ts`，阻止以下回归：
  - 除 `tokens.css` 外出现十六进制/`rgb()/hsl()` 颜色字面量；
  - `themes.css` 之外出现 `[data-theme=` 选择器；
  - TS 里直接给 `style.color/background/borderColor` 赋色值。
  该检查并入 `npm run build` 或验收命令。


## 10. 安全与隐私

- 秘密只在内存和 OS 凭据库中；SQLite schema 无秘密列，前端不持久化秘密。
- 响应 DTO 只含 `credentialState`（present/missing/not_required/unavailable），不含秘密。
- 日志只记录命令名、会话 ID、错误码，不记录表单、密码、口令、私钥内容、完整认证报文。
- 私钥只保存路径和口令，不复制私钥内容。
- known_hosts 默认严格校验；首次信任必须用户显式点确认。
- known_hosts 使用 app data 文件，不修改用户 OpenSSH 配置。
- 测试和仓库不使用生产凭据；`.tmp` 继续被忽略。
- Tauri CSP 暂保持 M0 配置；M1 不新增远程内容加载。

## 11. 测试

### Rust

- `quickshell-store`（内存/临时 DB）：
  - 迁移可从空库执行且幂等；`user_version` 正确。
  - 分组 CRUD；删除分组后会话回到未分组；子分组级联。
  - 会话 CRUD、转发替换事务、复制、最近排序、收藏。
  - 设置默认值、往返、坏 JSON 回退。
  - 数据库文件不含密码字符串的集成断言（用带标记的假密码保存会话，再扫描 DB 字节）。
- `src-tauri`：
  - `MemoryCredentialStore` 的保存/读取/删除/存在性。
  - 秘密合并语义（新建必须密码、留空保留、清除删除、切换认证删除旧秘密）做成纯函数单测。
  - SQLite/凭据一致性：注入会失败的 Store/Vault，验证 create 失败回滚、update 失败恢复旧秘密、delete 凭据失败不删行、duplicate 失败回滚。
  - `credentialState` 映射：present/missing/not_required/unavailable；凭据库不可用不影响 `list_sessions`。
  - 错误映射到 `CommandError` 的 code/details；超时映射为 `timeout`。
  - 连接测试 DTO 的输入校验、公钥口令可缺省、unsupported、超时分支。
- 可选 live：沿用 `QS_TEST_SSH_*` 环境变量，手动跑 App 内“测试连接”；不把真实凭据写进测试。

### 前端

- 新增 vitest：`npm test`。
- 纯函数测试：`user@host:port` 解析（含 IPv6、非法输入）、表单校验、设置归一化、筛选/最近/收藏逻辑。
- 主题：`resolveTheme()` 的 dark/light/system 分支；`applyAppearance()` 写入正确 `data-*`；设置预览/取消恢复。
- 样式约束：`npm run check:styles` 通过（无散落颜色、无组件主题分支、无 JS 直接写颜色）。
- 设置弹框：预览/取消恢复/保存成功/保存失败回滚（用 mock IPC）。
- 快速连接秘密传递：只进入编辑器内存状态，取消不落库。
- `tsc`（含在 `npm run build`）保证 IPC 类型对齐。
- 手动验收：Tauri debug 构建 + 一次性 WSL SSH。

### 全局检查

`cargo fmt --check`、`cargo clippy --workspace --all-targets -D warnings`、`cargo test --workspace`、`npm run check:styles`、`npm test`、`npm run build`、`cargo check --manifest-path src-tauri/Cargo.toml`、debug App smoke。

## 12. 实施任务轮廓（供计划展开）

1. `quickshell-store`：crate、迁移、模型、分组/会话/转发/设置仓储 + 测试。
2. 凭据层：`CredentialStore`、keyring 实现、内存实现、秘密合并纯函数 + 测试。
3. Tauri 状态与命令：`AppState`、DTO、`CommandError`、CRUD/设置命令 + 测试。
4. 连接测试命令：known_hosts、未知指纹、unsupported、超时/错误映射。
5. 前端基础：IPC 类型/包装、AppStore、DOM 工具、CSS Layers + tokens + 主题模块、外壳和设置应用。
6. 会话管理首屏：分组树、最近/收藏/全部、卡片/列表、搜索、收藏、拖拽。
7. 会话编辑器：四标签、凭据语义、校验、保存/复制/删除。
8. 快速连接 + 测试连接 + 指纹弹框。
9. 设置弹框：外观/终端/快捷键（只读）/关于。
10. 验收：手动 UI 流程、SQLite/日志秘密扫描、性能粗测、文档更新。

## 13. 验收清单

验收状态：2026-11-24。图例：**live** = 在 debug App 中用真实 SQLite / 凭据库 / SSH
一次性服务器操作；**unit** = Rust 或前端单元测试覆盖；**inspect** = 代码、DOM 或截图
检查；**deferred** = 按设计留到后续里程碑。M1 没有文件日志（仅致命启动错误写 stderr
和错误弹框，内容为通用错误信息，不含秘密）。

- [x] 新建/重命名/删除分组；删除分组后会话回到未分组。— live（T14 新建/删除；T10 重命名/删除分组）+ unit（`delete_folder_sets_session_folder_to_null`）；删除分组回未分组为 combined（T14 删除后的界面检查 + 上列 unit），未单独做 live 数据核对。
- [x] 新建/编辑/复制/删除密码会话和公钥会话；重启 App 后仍在。— live（T14 两种认证、编辑/复制/删除、进程重启后仍存在）。
- [x] 复制会话生成 `"<原名> 副本"`，凭据一并复制，最近连接为空。— live 名称/凭据（T14）；unit（`duplicate_copies_config_and_secret_with_new_name` 覆盖副本 `last_connected_at = None`）。
- [x] 密码/口令只出现在 Credential Manager；SQLite 字节扫描和日志中无秘密。— live：app-data（db / wal / shm / known_hosts）按字节扫描 clean，`cmdkey` 仅见会话凭据；M1 尚无文件日志（见上方说明）。
- [x] 编辑会话留空秘密时保留原值；“清除密码”后必须输入新密码；切换到公钥后旧密码凭据被删除。— live 留空保存和切换公钥删除旧密码（T14）；unit（`update_blank_password_keeps_secret`、`clearing_password_while_staying_password_is_rejected`、`switching_password_to_key_deletes_password`）。
- [x] 凭据库不可用时会话列表仍能加载，并显示一次警告；需要秘密的操作返回 `credential`。— unit（`list_marks_unavailable_vault_without_failing` + 错误映射测试）+ inspect（列表警告与错误文案）；未在本机注入真实凭据库故障。
- [x] 测试连接成功、密码错误、未知主机指纹确认、主机密钥变化、超时五种路径正确。— live 前四项（T14，含信任后重试和再次测试无提示）；超时由 unit（`unreachable_sshd_times_out`）覆盖。
- [x] 快速连接解析、测试、保存为会话可用；秘密只在内存中传入编辑器。— live 解析/测试（T14）；保存为会话为 combined（T12 编辑器预填 inspect + 会话创建 unit），未以 live 完成整条保存流程；秘密清理为 inspect + 单测覆盖。
- [x] 搜索、分组筛选、收藏、最近连接、网格/列表、拖拽移动可用。— live 分组筛选/收藏/网格/拖拽（T14）；搜索/最近/列表选择器由 T8 unit 覆盖并做界面 inspect。
- [x] 深色/浅色主题覆盖首页、编辑器、设置、快速连接、指纹弹框和 toast，无遗漏、无不可读文字。— live 深色覆盖六类界面；浅色 live 覆盖首页、编辑器、设置、快速连接和 toast；指纹弹框浅色未单独截图，使用同一套语义 token（样式检查通过）。
- [x] 强调色和密度切换只改全局语义变量，所有界面同步变化。— live 5 种强调色 + 2 档密度，`--qs-color-accent` / `--qs-control-height` 等变量随之切换。
- [x] `npm run check:styles` 通过，组件中没有散落颜色或主题分支。— live/静态检查：`style check: ok`；TypeScript 中无颜色字面量；仅 `theme.ts` 写 `data-*` 外观属性。
- [x] 设置弹框预览可取消恢复；保存后主题/强调色/密度即时生效并在重启后保留；终端设置持久化。— live 预览取消（T13）、保存即时生效（T14）、终端设置重启后保留（T13）。
- [x] 没有假终端、假 SFTP、假连接状态；M1 界面不出现“已连接”的长期会话。— inspect：没有终端/SFTP 实现；测试连接只返回一次性结果，界面不显示长期“已连接”状态。
- [x] 所有全局检查通过；debug App 在 Windows 上可启动。— live/CI：fmt、clippy、workspace tests、`check:styles`、前端测试、build、cargo check 全部通过；debug App 启动并完成 CDP 验收。

## 14. 留给实施者的空间

- 原型 CSS 的具体组件类名、间距、动画时长等微观取值；§9.7 的分层、tokens 约束和主题机制不可变。
- 图标选择、空状态文案、toast 文案、键盘可达性细节。
- 编辑器/设置弹框内部的栅格与响应式细节（1000×700 下不溢出）。
- SQLite 查询的具体写法、索引微调。
- 卡片/列表的密度微调；以原型截图为准。
- 具体 keyring/rusqlite 版本与 API 适配（以当前可解析版本为准）。

## 15. 风险

- **keyring 平台差异**：Windows Credential Manager 更新/删除语义、长度限制；用 trait 隔离并提供内存测试，手动验收真实读写。
- **Tauri 命令阻塞**：SQLite/keyring 阻塞调用必须 `spawn_blocking`，避免卡 UI。
- **前端无框架的复杂度**：必须保持模块边界和小型 store，避免重演原型 5000 行单文件。
- **提示“连接成功”但没有终端**：文案明确“测试连接成功，终端将在后续版本提供”，避免误解。
- **代理/跳板机字段可保存但不可用**：测试连接必须明确报 unsupported，不能静默忽略配置。

## 16. Builder check 后的实现决策（设计者拍板）

独立审查提出了 5 个会显著影响计划的问题，已按下列方式解决并回写正文：

1. **SQLite 与凭据库一致性**：秘密操作先于数据库提交；失败时按 §7.1 补偿。密码会话的正常状态必须存在密码凭据；缺失时列表标记 `missing`，测试/保存要求重新输入。
2. **凭据库不可用**：`list_sessions` 不硬失败，用 `credentialState=unavailable` + 全局警告；需要秘密的操作返回 `credential`。
3. **公钥口令与超时**：公钥口令可缺省（空字符串 = None）；测试连接新增 `timeoutSeconds`（1–120），命令层用 `tokio::time::timeout` 包装，超时错误码 `timeout`；关闭弹框不取消后端请求。
4. **快速连接秘密传递**：密码/口令在内存中带入编辑器，作为未保存的新值；保存时写入凭据库，取消即丢弃，不持久化。
5. **设置保存方式**：草稿 + 实时预览 + 一次保存；取消恢复已保存设置，保存失败回滚。
6. **样式与主题统一（用户明确要求）**：§9.7 的 CSS Layers + 三层 tokens + 全局面板；组件不写死颜色、不写主题分支；深/浅主题完整覆盖；`check:styles` 自动检查回归。

同时明确：复制会话命名 `"<原名> 副本"`（冲突时加序号）、副本最近连接置空；私钥路径原样保存、使用时展开 `~`；跳板机为 `user@host[:port]` 字符串；known_hosts 测试连接全局串行；启动数据库失败用原生错误弹框后退出。

