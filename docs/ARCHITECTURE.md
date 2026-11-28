# QuickShell 架构设计

> 本文是 v1 的技术基线，配套：`docs/SPEC.md`、`docs/ROADMAP.md`。
> UI 参照：`prototype/`。

## 1. 已确认技术栈

| 层 | 选型 | 原因 |
| --- | --- | --- |
| 语言 | Rust stable（MSVC toolchain） | 安全、异步、单二进制、SSH 生态可用 |
| 桌面壳 | Tauri 2 | 复用 Web UI、体积和内存远小于 Electron |
| 前端 | TypeScript + Vite | 复用原型视觉；v1 不引入 React |
| 终端 | xterm.js + WebGL / Fit / Search / Unicode11 | 成熟终端渲染，避免自研终端模拟器 |
| SSH | `russh` | 纯 Rust、异步、支持密码/公钥/转发 |
| SFTP | `russh-sftp` | 与 russh 配套 |
| 异步 | `tokio` | 连接、PTY 通道、转发 |
| 存储 | SQLite（`rusqlite` bundled） | 本地结构化数据、迁移方便 |
| 凭据 | OS keychain（Windows Credential Manager / macOS Keychain） | 不落明文 |
| 日志 | `log` + `tauri-plugin-log` | 分级、落文件、5 MB × 5 轮转 |
| IPC | Tauri commands + Channel / events | 流式数据不走 request/response |
| 打包 | Tauri NSIS / MSI（Windows），后续 .dmg（macOS） | 原生安装体验 |

**明确的非选择：**

- 不用纯 Rust GUI（egui / iced / GPUI）做 v1：终端控件、IME、选中、滚动都要自研，工程量不可控。
- 不用 Electron：与“轻快”目标冲突。
- 不用 REST 做 UI ↔ Rust 通信：终端是长连接字节流，REST 不合适；本地 HTTP 还多一层安全面。
- 不做 SSH Agent / 2FA（按产品决定）。

## 2. 进程与数据流

```text
┌──────────────────────────────────────────────────────┐
│  Frontend（WebView2 / WKWebView）                     │
│  TypeScript + Vite + xterm.js                         │
│  会话管理 / 工作区 / 文件树 / 设置 / 命令面板          │
└───────────────┬──────────────────────────────────────┘
                │ Tauri IPC
                │  - commands：CRUD、连接、SFTP 操作
                │  - Channel：终端字节流、状态事件
┌───────────────▼──────────────────────────────────────┐
│  src-tauri（Tauri app）                               │
│  commands/       薄适配层：DTO <-> core               │
│  state.rs        AppState：会话表、数据库、配置        │
│  vault.rs        OS keychain                          │
└───────────────┬──────────────────────────────────────┘
                │ Rust API
┌───────────────▼──────────────────────────────────────┐
│  crates/quickshell-core（UI 无关，可单独测试）          │
│  ssh/            连接、认证、PTY、exec                 │
│  sftp/           目录、上传、下载、权限                 │
│  forward/        本地 / 远程 / SOCKS5                  │
│  known_hosts/    校验与首次信任                        │
│  config/         ConnectConfig / AuthMethod            │
│  error/          CoreError                             │
└──────────────────────────────────────────────────────┘
```

### 2.1 终端数据流

```text
xterm.onData
  -> invoke terminal_write(session_id, Uint8Array batch)
  -> Rust: channel.data(bytes)

SSH ChannelMsg::Data { data }
  -> Rust: TerminalEvent::Data(Vec<u8>) via Tauri Channel
  -> xterm.write(Uint8Array)
```

关键约束：

- **原始字节**，不要先转 `String`；UTF-8 多字节序列可能跨 chunk。
- Rust 侧按时间/大小聚合后发送（例如 8–16KB 或 8–16ms），避免每字节 IPC。
- 前端侧 `xterm.write()` 已自带缓冲；不要在数据事件里重渲染整个页面。
- resize：xterm `onResize` → `terminal_resize(session_id, cols, rows)` → SSH `window_change`。
- 断开：发送 `TerminalEvent::Closed`，前端显示重连横幅；不要静默丢连接。

### 2.2 SFTP 数据流

- 所有操作走 Tauri command：`sftp_list`、`sftp_read`、`sftp_write`、`sftp_remove`、`sftp_rename`、`sftp_mkdir`、`sftp_chmod`。
- 文件内容读写走临时文件 / 流式分块；不要把大文件整体塞进 JSON IPC。
- 上传 / 下载队列由前端维护，Rust 侧逐块读写并回报进度。
- 文件名按 UTF-8 处理；非 UTF-8 名称在 v1 明确拒绝并显示错误，不做静默替换。

## 3. 仓库结构

```text
QuickShell/
├─ Cargo.toml                 # workspace
├─ crates/
│  └─ quickshell-core/        # UI 无关的 SSH/SFTP/转发/known_hosts
├─ tools/
│  └─ ssh-probe/              # 第一阶段 CLI 验证工具（保留为开发工具）
├─ src-tauri/
│  ├─ src/
│  │  ├─ lib.rs / main.rs
│  │  ├─ commands/
│  │  ├─ state.rs
│  │  └─ vault.rs
│  ├─ Cargo.toml
│  └─ tauri.conf.json
├─ src/                       # 正式前端（TypeScript）
│  ├─ main.ts
│  ├─ views/
│  ├─ components/
│  ├─ terminal/
│  ├─ ipc/
│  ├─ store/
│  └─ styles/
├─ prototype/                 # 原型归档，不参与构建
├─ docs/
│  ├─ SPEC.md
│  ├─ ARCHITECTURE.md
│  ├─ ROADMAP.md
│  └─ superpowers/plans/
├─ package.json
└─ README.md
```

Cargo workspace：

```toml
[workspace]
resolver = "2"
members = ["src-tauri", "crates/quickshell-core", "tools/ssh-probe"]
```

设计原则：

- `quickshell-core` 不依赖 Tauri，方便单测和 CLI 验证。
- Tauri 命令很薄，只做 DTO 转换、状态、错误映射。
- 前端 IPC 类型手写在 `src/ipc/types.ts`，与 Rust `serde` 结构一一对应。
- `prototype/` 只作为视觉参照，不进入打包产物。

## 4. Rust 核心接口（规划）

```rust
pub struct ConnectConfig {
    pub host: String,
    pub port: u16,
    pub user: String,
    pub auth: AuthMethod,
}

pub enum AuthMethod {
    Password { password: SecretString },
    PublicKey { key_path: PathBuf, passphrase: Option<SecretString> },
}

pub struct KnownHosts {
    pub path: PathBuf,
    pub trust_new: bool, // 仅 UI 明确确认后为 true；默认 false
}

pub struct SshClient { /* russh handle + metadata */ }

impl SshClient {
    pub async fn connect(config: &ConnectConfig, known_hosts: KnownHosts) -> Result<Self, CoreError>;

    pub async fn exec(&mut self, command: &str) -> Result<ExecOutput, CoreError>;

    pub async fn open_terminal(
        &mut self,
        cols: u32,
        rows: u32,
        events: TerminalSink,
    ) -> Result<TerminalHandle, CoreError>;

    pub async fn open_sftp(&mut self) -> Result<SftpHandle, CoreError>;
}

pub struct ExecOutput {
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub exit_status: Option<u32>,
}
```

核心错误：

```rust
#[derive(Debug, thiserror::Error)]
pub enum CoreError {
    #[error("配置无效：{0}")] InvalidConfig(String),
    #[error("未知主机密钥：{host}:{port}，指纹 {fingerprint}")]
    UnknownHostKey { host: String, port: u16, fingerprint: String },
    #[error("主机密钥不匹配：{host}:{port}")]
    HostKeyMismatch { host: String, port: u16 },
    #[error("认证失败：{0}")] Auth(String),
    #[error("私钥错误：{0}")] Key(String),
    #[error("SSH 错误：{0}")] Ssh(#[from] russh::Error),
    #[error("SFTP 错误：{0}")] Sftp(#[from] russh_sftp::client::error::Error),
    #[error("IO 错误：{0}")] Io(#[from] std::io::Error),
}
```

## 5. Tauri 命令与类型（规划）

命令：

| 命令 | 说明 |
| --- | --- |
| `list_folders` / `create_folder` / `rename_folder` / `delete_folder` | 分组 |
| `list_sessions` / `create_session` / `update_session` / `delete_session` | 会话 |
| `connect_session` / `disconnect_terminal` | SSH 生命周期 |
| `terminal_write` / `terminal_resize` | 终端输入与尺寸 |
| `sftp_list` / `sftp_read` / `sftp_write` / `sftp_mkdir` / `sftp_remove` / `sftp_rename` / `sftp_chmod` | 文件 |
| `test_connection` | 用当前表单的代理/跳板链测试，不建立持久会话 |
| `list_network_status` | 活动会话的转发运行状态 |
| `start_forward` / `stop_forward` | 手动启停单条转发 |
| `get_settings` / `update_settings` | 设置 |

终端事件：

```rust
#[serde(tag = "type", content = "payload")]
pub enum TerminalEvent {
    Data(Vec<u8>),
    Closed { reason: Option<String> },
    Error { message: String },
}
```

前端通过 `Channel<TerminalEvent>` 接收；Rust 侧聚合后发送。

## 6. 数据模型（SQLite）

v1 表：

```sql
folders(id TEXT PRIMARY KEY, name TEXT NOT NULL, parent_id TEXT, sort_order INTEGER)
sessions(
  id TEXT PRIMARY KEY, name TEXT NOT NULL, folder_id TEXT,
  host TEXT NOT NULL, port INTEGER NOT NULL, user TEXT NOT NULL,
  auth_type TEXT NOT NULL,            -- password | key
  key_path TEXT,                      -- 公钥认证使用
  proxy_type TEXT, proxy_host TEXT, proxy_port INTEGER, proxy_username TEXT,
  jump_host TEXT, keepalive INTEGER, timeout INTEGER,
  auto_reconnect INTEGER, default_path TEXT, start_command TEXT,
  log_enabled INTEGER, tags TEXT, note TEXT,
  created_at TEXT, updated_at TEXT
)
session_jumps(session_id TEXT, jump_session_id TEXT, sort_order INTEGER,
              PRIMARY KEY(session_id, sort_order),
              UNIQUE(session_id, jump_session_id))
snippets(id TEXT PRIMARY KEY, name TEXT, command TEXT, category TEXT, description TEXT)
forwards(id TEXT PRIMARY KEY, session_id TEXT, type TEXT, bind TEXT, local_port INTEGER, remote_host TEXT, remote_port INTEGER, enabled INTEGER)
settings(key TEXT PRIMARY KEY, value TEXT)
known_hosts 沿用 OpenSSH 格式文件（不存 SQLite）
```

密码 / 私钥口令 / 代理密码不进 SQLite：

- Windows：Credential Manager（`keyring`）
- macOS：Keychain（`keyring`）
- 键名：`quickshell:session:<id>:password` / `quickshell:session:<id>:passphrase` / `quickshell:session:<id>:proxy-password`

转发运行状态不持久化：每个有活动终端的会话拥有一条按引用计数的转发主机连接；最后一个终端关闭时释放。连接相关的会话修改会停止并重建转发主机，规则在下一次连接或手动启动时生效。

## 7. 认证与主机校验

- 认证仅密码 / 公钥；私钥解析使用 `ssh-key`（russh 生态）。
- 私钥口令错误、文件不存在、格式不支持都返回可区分错误。
- `check_server_key` 回调必须走 known_hosts：
  - 未知 host：返回 `UnknownHostKey`，由 UI 弹框确认；确认后 `trust_new=true` 再连接并写入 known_hosts。
  - 已知 host 但指纹不匹配：硬失败，不允许“忽略”。
- 非 22 端口的 host key 记录使用 OpenSSH 的 `[host]:port` 规则。
- 测试与 CI 不使用生产凭据。

## 8. 跨平台设计

- 核心：不引用 Windows API；路径/凭据/日志都走抽象。
- 凭据：`keyring` 在 Windows / macOS 分别落到 Credential Manager / Keychain。
- 前端字体：
  - UI：`"Segoe UI Variable", "PingFang SC", "Microsoft YaHei UI", ...`
  - 终端：`"Cascadia Code", "SF Mono", "Menlo", "JetBrains Mono", ...`
- 快捷键：抽象成 `Mod = Cmd(macOS) / Ctrl(Windows)`；Alt 组合只保留为原型兼容。

### 8.1 自定义快捷键与粘贴保护

- `AppSettings.shortcuts` 只保存用户覆盖项（动作 ID → `Mod` 和弦），运行时与默认值合并；旧配置缺少这两个新字段时补默认值，其他字段解析行为不变。
- 终端内快捷键（搜索/复制/粘贴）由 `xterm-view` 捕获处理；应用/工作区动作由 document 级 `ShortcutManager` 分发。两者共用 `src/shortcuts` 的解析与校验。
- `Mod+C/D/Z` 保留给终端，`Mod+V` 保留给 SFTP 文件区粘贴上传；冲突和保留键在设置界面行内拒绝。
- 设置改动只进入对话框草稿，保存后才持久化并立即应用到已打开终端；支持逐项和全部恢复默认。
- 粘贴先由纯函数 `analyzePaste` 判断多行/控制字符/超大文本；风险确认不修改内容，覆盖自定义快捷键和 WebView 原生 paste 事件。
- 终端搜索使用 SearchAddon decorations 触发结果事件；高亮背景由 accent 与终端背景混合成不透明 `#RRGGBB`（xterm decoration 不接受半透明/color-mix），计数上限显示 `1000+`。

- 窗口：v1 使用系统原生标题栏；自定义标题栏和 macOS traffic lights 放到后续。
- 安装包：Windows NSIS/MSI 先行；macOS `.app` / `.dmg` 配置已准备，签名和公证单独规划。
- WebView：Windows WebView2、macOS WKWebView；避免依赖 Windows 专属 CSS/JS 行为。

### 8.2 平台配置与打包（M6）

- 共享配置 `src-tauri/tauri.conf.json`；Windows 用 `tauri.windows.conf.json`（NSIS `installMode=currentUser`、中英 MSI、WebView2 bootstrapper），macOS 用 `tauri.macos.conf.json`（`app` + `dmg`，最低 12.0，0.2.0 只构建 `aarch64-apple-darwin`）。
- Windows 产物由 `scripts/package-windows.ps1` 生成 NSIS/MSI/便携 zip，`scripts/verify-artifacts.ps1` 校验并写 `SHA256SUMS.txt`；版本事实源是 `tauri.conf.json`，`scripts/check-versions.mjs` 保证三处一致。
- 凭据：`keyring` 4 的默认特性 `v1` 已包含 `apple-native-keyring-store/keychain`，macOS 走 Keychain、Windows 走 Credential Manager，无需额外 feature。
- macOS 构建：`scripts/build-macos.sh`（可选签名/公证环境变量，不在仓库保存证书）；未实机验收前不得声明已支持，smoke 清单见 `docs/superpowers/specs/2026-11-27-m6-packaging-design.md` §9.3。

### 8.3 应用日志与可诊断性（M6）

- `tauri-plugin-log` 写入 `app_log_dir/quickshell.log`，5 MB × 5 轮转；会话日志仍是独立的 20 MB × 10 轮转。
- 前端未捕获错误经 `log_frontend` 写入同一日志（级别白名单、消息截断、无秘密）；未分类的 `CommandError` 显示“发生未知错误，请查看应用日志”。
- 启动记录版本/平台/数据目录，panic hook 与数据库 schema 版本入日志；终端关闭记录输出字节数、时长与平均 KiB/s。
- SFTP 列表为固定 23px 行高虚拟滚动，仅渲染视口 + 8 行 overscan；窗口计算在 `src/sftp/virtual-window.ts`，jsdom 无布局时以 600px 兜底。

## 9. 性能与测试

### 性能 gate

在目标 Windows 物理机上先做最小 Tauri + xterm spike，测：

- 冷启动 ≤ 1s
- 10 会话内存 ≤ 250MB
- 按键回显 ≤ 20ms
- 10MB/s 输出不冻结
- 100k 行滚动 60fps
- 5000 文件列表首屏 < 150ms

达标再继续；不达标再讨论纯 Rust GUI。

### 测试

- Rust：
  - `quickshell-core` 单测：配置校验、known_hosts、密钥解析、错误映射
  - 集成测试（`#[ignore]` + 环境变量）：真实 SSH 连接、exec、SFTP
  - `cargo fmt --check`、`cargo clippy -- -D warnings`、`cargo test`
- 前端：
  - `vitest`：host 解析、表单校验、IPC 类型守卫
  - `tsc --noEmit`
  - 手动 / Playwright 验收关键 UI（后续）
- Tauri：
  - 命令层薄，靠 core 测试覆盖；UI 走手动验收

## 10. 里程碑

| 阶段 | 交付 |
| --- | --- |
| M0 | 工具链、Tauri 2 hello、Cargo workspace、SSH CLI probe |
| M1 | SQLite 会话/分组、Tauri 命令、会话管理弹框 |
| M2 | 真实终端（xterm + Channel + resize + reconnect + known_hosts） |
| M3 | SFTP 文件树、上传下载、跟随 cwd |
| M4 | 多标签 / 分屏 / 快捷命令 / 日志 / 设置 / 命令面板 |
| M5 | 端口转发、跳板机、代理、重连策略 |
| M6 | 打包、性能验收、macOS 适配 |

详细计划见 `docs/ROADMAP.md` 和 `docs/superpowers/plans/`。

## 11. 主要风险

1. **russh 兼容性**：OpenSSH 算法/旧服务器/代理跳转；先用真实测试服务器覆盖。
2. **终端 IPC 吞吐**：必须批处理；必要时改二进制帧。
3. **keyring 平台差异**：Windows/macOS 权限、删除/更新语义；需集成测试。
4. **Tauri/WebView2 性能**：先做 spike，不达标就重新评估 GUI。
5. **Rust 学习曲线**：按竖切推进，不先学完再做；核心 crate 控制在小范围。
6. **公司安全策略**：未签名 exe / 凭据存储限制可能需要在 Windows 签名或便携模式上提前处理。
