# QuickShell M2 设计：真实 SSH 终端与工作区

- 状态：已实现（2026-11-24）
- 日期：2026-11-24
- 关联：`docs/SPEC.md`、`docs/ARCHITECTURE.md`、`docs/ROADMAP.md`、`docs/superpowers/specs/2026-11-23-m1-session-management-design.md`
- 前置：M0 SSH/SFTP 核心、M1 SQLite 会话管理已完成；当前 `master` = `8f5f5bf`
- 已选方案：B（直接做完整工作区 + 多标签）；入口方案 1（卡片主按钮“打开终端”，测试连接留在编辑器）

## 1. 意图与成功标准

M2 要让“打开会话”真正进入一个可用的 SSH 终端，而不是只做连接测试：

- 点击会话卡片的 **打开终端**，进入工作区并建立真实 SSH PTY。
- 终端支持输入、输出、resize、Ctrl+C、复制粘贴、搜索、`vim`、`tail -f`。
- 多个会话以标签页并存，切换标签不重建终端、不丢输出。
- 断线有明确状态；可手动重连；按会话设置尝试有限次自动重连。
- 未知主机在打开终端前弹出指纹确认；主机密钥变化硬失败。
- 终端视觉跟随 M1 的深/浅主题、强调色、字体设置，不另造一套颜色系统。
- M2 不实现 SFTP 文件树；工作区终端先占满内容区，M3 再切成“左 1/4 文件树 + 右终端”，不放假文件树。

M2 验收：真实服务器上连续执行命令、`vim`、`tail -f`、resize、Ctrl+C、断开/重连；10MB/s 合成输出时 UI 仍可操作。

## 2. 范围

### 2.1 做

- `quickshell-core` 新增 PTY 终端会话：打开、写入、读取、resize、关闭。
- Tauri 连接管理器：按 `terminalId` 管理多个 SSH 终端；二进制输出 Channel；输入/resize/断开命令。
- Tauri 命令：`connect_session`、`terminal_write`、`terminal_resize`、`disconnect_terminal`。
- 前端工作区：固定“会话管理”标签 + 多终端标签；状态栏；关闭确认；断线横幅；重连。
- xterm.js 6 + Fit + WebGL + Search + Unicode11；WebGL 失败回退 canvas。
- 终端主题从现有语义 CSS token 读取；字体/字号/行高/光标/滚动缓冲来自 `AppSettings`。
- 终端搜索（Ctrl+F）；复制/粘贴（Ctrl+Shift+C/V）。
- 会话的 `defaultPath` 在每次打开/重连后 `cd`；`startCommand` 在每个标签首次成功连接后执行一次（重连不重复执行）。
- 未知主机指纹确认后重试连接；主机密钥变化硬失败。
- 终端性能基线记录（10MB/s 合成输出、启动/内存量级）。

### 2.2 不做

- SFTP 文件树、上传下载、cwd 跟随（M3）。
- 分屏、多窗口、命令面板、快捷命令、日志导出（M4）。
- 端口转发/跳板机/代理的实际连接（M5）；M2 打开终端遇到这些配置时仍返回 `unsupported`。
- Quick Connect 不保存会话直接开终端（M2 保持“测试连接 / 保存为会话”；保存后从卡片打开）。
- keepalive 的实际应用留到 M5（会话字段继续保存）；M2 的断线处理以显式重连为主。
- SFTP 文件树复用同一 SSH 连接的实现留到 M3；M2 的连接管理器必须保留 SshClient，不能把连接所有权交给终端任务。
- SSH Agent、2FA、键盘交互认证。
- 终端日志落盘、会话录制。
- 假终端、假文件树、假连接状态。

### 2.3 反目标

- 用 JSON 数字数组传终端输出（10MB/s 会严重放大并卡 UI）。
- 把 xterm 主题颜色硬编码成与 CSS tokens 无关的一套。
- 断开后静默失败或无限重连。
- 切换标签时销毁并重建 xterm，导致滚动历史和选择丢失。
- 在异步运行时线程上做阻塞 keyring/SQLite 读取。
- 把密码、口令或终端输出写进日志 / SQLite / localStorage。

## 3. 约束

- 继续使用 `russh 0.65` + `tokio`；不引入系统 OpenSSH/ConPTY。
- 前端无 React；xterm 作为原生 DOM 模块接入。
- 依赖版本（当前最新）：`@xterm/xterm 6.0.0`、`@xterm/addon-fit 0.11.0`、`@xterm/addon-webgl 0.19.0`、`@xterm/addon-search 0.16.0`、`@xterm/addon-unicode11 0.9.0`。
- Tauri 2 `Channel` 的二进制传输：数据用 `Channel<tauri::ipc::InvokeResponseBody>` 发送 `Raw(Vec<u8>)`，前端收到 `ArrayBuffer`；控制/状态用 JSON `Channel<TerminalEvent>`。禁止用 `Channel<Vec<u8>>`（会变成 JSON 数字数组）。
- 终端数据不进 SQLite；不写日志；不落 localStorage。
- 主题/样式继续遵守 M1 §9.7：唯一 CSS 入口、tokens/themes、组件不写死颜色。xterm 自身 CSS 作为 vendor 例外，由终端模块导入。
- 不修改 `prototype/`。
- 阻断操作（连接、读写、resize）都必须有界、可关闭；不无限等待。

## 4. 方案选择

- **A. 单终端竖切，后补多标签**：先打通 PTY + xterm + resize，再补标签。更快看到终端，但连接管理器、工作区壳和标签会返工，M3 还要再改布局。放弃。
- **B. 完整工作区 + 多标签（已选）**：从开始做 `terminalId` 连接管理器、标签、状态栏、重连；终端先全宽，M3 只加文件树。工作量更大，但架构一次到位。
- **C. 系统 OpenSSH / ConPTY**：少写 PTY 桥，但偏离纯 Rust 核心，Windows/macOS 行为不一致。放弃。

入口选择：卡片主按钮改为 **打开终端**；测试连接保留在会话编辑器底部。与原型播放按钮一致，避免卡片上两个含义相近的按钮。

## 5. 总体结构

```text
quickshell-core
  src/terminal.rs
    TerminalSession { client, read_half, write_half }
    TerminalReader / TerminalWriter
    TerminalOutput { Data(Vec<u8>), ExitStatus(u32) }
    SshClient::open_terminal(self, cols, rows) -> TerminalSession
    TerminalSession::split() -> (TerminalReader, TerminalWriter)
    TerminalReader::next_output() -> Result<Option<TerminalOutput>>
    TerminalWriter::{write, resize, close}

src-tauri
  src/terminal/manager.rs     TerminalManager：terminalId -> control sender
  src/terminal/reader.rs      读取循环 + 8ms/16KB 输出批处理 + Channel 发送
  src/terminal/writer.rs      输入/resize/close 命令循环
  src/commands/terminal.rs    connect_session / terminal_write / terminal_resize / disconnect_terminal
  src/state.rs                AppState 增加 terminals: TerminalManager
  src/services/connection.rs  复用凭据解析、known_hosts、超时、unsupported 逻辑

src/
  workspace/store.ts          标签页、activeTab、连接状态、尺寸
  workspace/workspace.ts      工作区视图 + 标签栏 + 状态栏 + 重连横幅
  terminal/xterm-view.ts      创建/销毁 xterm、Fit/WebGL/Search/Unicode11
  terminal/terminal-theme.ts  从语义 CSS token 生成 ITheme
  terminal/terminal-session.ts 前端 terminalId 生命周期、Channel 绑定、输入/resize
  views/session-manager.ts    卡片“打开终端”接入
  styles/views/workspace.css  工作区、标签、状态栏、断线横幅、搜索框
```

依赖方向：core 不依赖 Tauri；Tauri 终端模块依赖 core + 现有 `AppState`；前端通过 IPC 只拿 `terminalId` 和字节流。

## 6. 核心 PTY API

```rust
pub struct TerminalSession {
    // only channel halves; the manager keeps SshClient alive
    read: russh::ChannelReadHalf,
    write: russh::ChannelWriteHalf<russh::client::Msg>,
}

pub enum TerminalOutput {
    Data(Vec<u8>),
    ExitStatus(u32),
}

impl SshClient {
    pub async fn open_terminal(
        &self,
        cols: u32,
        rows: u32,
    ) -> Result<TerminalSession, CoreError>;
}

impl TerminalSession {
    pub fn split(self) -> (TerminalReader, TerminalWriter);
}

impl TerminalReader {
    pub async fn next_output(&mut self) -> Result<Option<TerminalOutput>, CoreError>;
}

impl TerminalWriter {
    pub async fn write(&self, data: Vec<u8>) -> Result<(), CoreError>;
    pub async fn resize(&self, cols: u32, rows: u32) -> Result<(), CoreError>;
    pub async fn close(&self) -> Result<(), CoreError>;
}
```

实现要点：

- `open_terminal` 使用 `&self`，不消费 `SshClient`；Tauri `TerminalManager` 持有 `SshClient`，保证连接和 M3 SFTP 可复用。终端 reader/writer 只持有 channel 半部；manager 丢弃 SshClient 时终端随之关闭。
- `channel_open_session` → `request_pty(true, "xterm-256color", cols, rows, 0, 0, &[])` → `request_shell(true)` → `split()`。
- `next_output` 把 `ChannelMsg::Data`/`ExtendedData` 映射为 `Data`，`ExitStatus` 映射为 `ExitStatus`，`Eof`/`Close`/`None` 结束；`Failure` 视为结束。
- 输入使用 `data_bytes(Bytes)`，避免多余拷贝；resize 使用 `window_change(cols, rows, 0, 0)`。
- cols/rows 限制 2–500；close 先 `eof` 再 `close`，忽略重复关闭错误。
- 输出保持原始字节，不转 UTF-8，不 `from_utf8_lossy`。

## 7. Tauri 连接管理器与字节流

### 7.1 类型

```rust
#[derive(serde::Serialize, Clone)]
#[serde(tag = "type", content = "payload", rename_all = "camelCase")]
pub enum TerminalEvent {
    Connected { cols: u32, rows: u32 },
    Closed {
        cause: TerminalCloseCause,
        exit_status: Option<u32>,
        reason: Option<String>,
    },
    Error { message: String },
}

#[derive(serde::Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TerminalCloseCause {
    User,
    RemoteExit,
    Network,
    Unknown,
}

pub struct ManagedTerminal {
    pub client: SshClient, // kept alive for M3 SFTP reuse
    pub control: TerminalControl,
}

pub struct TerminalControl {
    tx: tokio::sync::mpsc::Sender<TerminalCommand>,
}

enum TerminalCommand {
    Write(Vec<u8>),
    Resize { cols: u32, rows: u32 },
    Close,
}
```

`AppState` 增加 `terminals: TerminalManager`；manager 的 map 值同时持有 `SshClient` 和 control sender。

### 7.2 `connect_session`

请求：

```text
connect_session({
  sessionId, cols, rows, trustNewHost,
  onData: Channel<InvokeResponseBody>,   // raw ArrayBuffer
  onEvent: Channel<TerminalEvent>,      // JSON
})
```

流程：

1. 校验 cols/rows；校验会话存在。
2. `spawn_blocking` 读取会话 + 凭据（密码/口令）；代理/跳板机非空 → `unsupported`。
3. 用会话的 `timeout` 或 15s 作为连接超时；known_hosts 路径使用 app data，`trust_new` 来自请求。
4. `SshClient::connect`；未知主机/密钥变化返回结构化 `CommandError`，不创建终端。
5. `open_terminal(cols, rows)`；生成 `terminalId = Uuid::new_v4()`。
6. 创建 `TerminalControl` 的 mpsc；把 terminalId 放入 manager。
7. 启动 reader task：读取输出、8ms/16KB 批处理、`onData.send(Raw)`；结束时发 `Closed` 并从 manager 移除。
8. 启动 writer task：处理 Write/Resize/Close；close 时调用 terminal writer close。
9. 返回 `{ terminalId, sessionId, title, cols, rows }`。
10. 连接成功后立即发 `Connected`（在 terminal 开始读之前或之后都行，前端以首个 Data 为准）。
11. **标签创建时机**：前端首次打开会话时只置“连接中”状态，不创建工作区标签；`connect_session` 成功后才创建并激活标签。失败/取消指纹时不留下空标签，卡片按钮恢复可重试。重连发生在已有标签内。
12. **首批数据不能丢**：前端在调用 `connect_session` 之前创建 xterm view（隐藏容器）和两个 Channel；`Connected`/首批 `Data` 先写入 xterm 缓冲，连接成功后挂载标签，失败则 dispose。不要等命令返回后才创建 xterm。

### 7.3 输出批处理

- reader 维护 `Vec<u8>` 和 8ms 定时器（`tokio::time::interval`，`MissedTickBehavior::Delay`）。
- 达到 16KB 立即 flush；否则每 8ms flush；最后一批在 Closed 前 flush。
- 单次 Channel 发送为 `InvokeResponseBody::Raw(buffer)`；前端 `onData` 收到 `ArrayBuffer` 后 `term.write(new Uint8Array(buffer))`。
- 发送失败（webview 关闭）→ 关闭终端、清理 manager。
- 不在批处理里做 UTF-8 转换。

### 7.4 输入/resize/断开命令

- `terminal_write(terminalId, data: Vec<u8>)`：查找 control，发送 Write；不存在返回 `not_found`。
- `terminal_resize(terminalId, cols, rows)`：clamp 2–500，发送 Resize。
- `disconnect_terminal(terminalId)`：发送 Close，等待 reader 结束/从 manager 移除；幂等。
- 所有命令 async；不持有 SQLite 锁；写命令只做 mpsc send。
- 终端关闭后 manager 移除；重复 disconnect 返回成功（幂等）。

### 7.5 超时与错误

- 连接阶段沿用 M1 的 `timeout`、`unknown_host_key`、`host_key_mismatch`、`auth`、`key`、`ssh`、`io`、`unsupported` 映射。
- 终端打开后断线：reader 结束 → `Closed { cause, exitStatus, reason }`；不再把网络错误当 command 错误。
- **关闭原因判定**：writer 收到用户 Close 时置 `userClosed` 原子标记；reader 结束时若 userClosed → `user`；否则若收到过 `ExitStatus` → `remote_exit`；否则 `network`（无退出码且非用户关闭）。`unknown` 仅用于无法分类的异常。
- 自动重连只对 `network`/`unknown` 触发；`user`、`remote_exit` 不重连。`remote_exit` 保留标签，状态“已退出”，提供“重新打开”。
- 认证失败/主机密钥变化不自动重连。
- 终端输出/输入不记录日志；错误消息不含秘密。

### 7.6 默认路径与启动命令

- `defaultPath`：每次成功打开或重连后，前端在收到首个终端数据后发送 `cd -- <POSIX 单引号转义路径>`；失败由 shell 输出错误，不阻断连接。
- `startCommand`：每个标签**首次成功连接**后执行一次（发送命令 + 换行）；自动/手动重连不重复执行，避免重复副作用。
- 命令通过现有 `terminal_write` 发送，不另建 exec 通道；不等待/不解析退出码。
- 用户若在首屏数据到达前开始输入，启动命令可能排在其后；这是可接受的原型级行为。

## 8. 前端工作区与标签

### 8.1 状态

新增 `src/workspace/store.ts`（与 M1 `AppStore` 分离）：

```ts
type TabStatus = "connecting" | "connected" | "disconnected" | "error";

interface WorkspaceTab {
  id: string;             // UI tab id
  sessionId: string;      // DB session id
  terminalId: string | null;
  title: string;
  status: TabStatus;
  cols: number;
  rows: number;
  autoReconnect: boolean;
  reconnectAttempt: number;
}
```

- `tabs` 数组 + `activeTabId`（`"home"` 或 tab id）。
- `home` 固定，不可关闭。
- 打开会话：若已有同 `sessionId` 的标签则聚焦；否则把会话加入 `connectingSessions`，调用 `connect_session`，成功后才创建标签并激活。失败只显示 toast/错误，不留下空标签。
- 关闭 tab：确认（如果 `settings.confirmClose` 且 status=connected）→ `disconnect_terminal` → 移除 tab；若关闭 active，切到前一个 tab，否则 home。
- 切换 tab 只切换可见性，不销毁 xterm/DOM。
- 删除会话时若存在对应 tab，先关闭。
- 重连期间关闭 tab：递增该 tab 的 generation 并标记 closed；若迟到的连接结果返回 terminalId，立即 `disconnect_terminal`，不重新打开视图。

### 8.2 视图

- 顶部栏保留品牌、搜索入口、快速连接、设置；搜索结果仍是会话管理。
- 标签栏：固定“会话管理” + 终端标签（名称、状态点、关闭按钮）；溢出横向滚动；中键/关闭按钮关闭。
- 工作区内容：终端全宽（M3 再切 1/4 文件树 + 终端）。
- 状态栏（底部）：`session.name`、`user@host:port`、认证方式、连接状态、`cols × rows`、重连按钮（断开时）。不显示假延迟。
- 断线横幅：终端顶部显示“连接已断开” + 原因 + 重连按钮；自动重连时显示第 N 次尝试。
- 终端搜索：Ctrl+F 打开浮层输入；Enter 下一个、Shift+Enter 上一个、Esc 关闭；使用 SearchAddon。
- 复制/粘贴：Ctrl+Shift+C / Ctrl+Shift+V；选中文本复制；粘贴用 `navigator.clipboard`。Ctrl+C 保持发送 SIGINT。
- 关闭窗口/标签：`confirmClose` 开启时对已连接 tab 确认；窗口关闭在存在 connected/connecting 标签时确认（实现采用保守超集，connecting 也算活动终端）。窗口关闭不实现复杂会话恢复（M2 只关闭连接）。

### 8.3 打开入口

- 服务器条目 **双击打开终端**（Enter 同样打开）；不再显示卡片主按钮，同一连接可打开多个终端标签。
- 测试连接只保留在会话编辑器底部；卡片不再直接测试。
- 更多菜单保留“打开终端”“编辑”等操作；双击不再打开编辑器。
- 顶部“快速连接”入口移除；空状态“快速连接”仍可用，快速连接只测试/保存，不直接开终端（M2 范围）。

## 9. xterm 接入

### 9.1 终端实例

每个 tab 创建一次 `Terminal`：

```ts
const term = new Terminal({
  cursorBlink: settings.terminalCursorBlink,
  cursorStyle: settings.terminalCursor,
  fontFamily: settings.terminalFont,
  fontSize: settings.terminalFontSize,
  lineHeight: settings.terminalLineHeight,
  scrollback: settings.scrollback,
  allowProposedApi: true,
  theme: buildTerminalTheme(),
});
term.loadAddon(new FitAddon());
term.loadAddon(new SearchAddon());
term.loadAddon(new Unicode11Addon());
term.unicode.activeVersion = "11";
try { term.loadAddon(new WebglAddon()); } catch { /* canvas fallback */ }
```

- FitAddon + ResizeObserver：容器尺寸变化 `fit()`；`term.onResize` 发送 `terminal_resize`。
- 首次挂载等 DOM 可见后 fit，避免 0 尺寸；tab 切换后对 active 终端 fit。
- WebGL context loss：捕获 `onContextLoss`，dispose addon，回退 canvas。
- xterm CSS 在终端模块 `import "@xterm/xterm/css/xterm.css"`，作为 vendor 例外；自有终端容器/搜索/状态栏样式仍走 `workspace.css` + 语义 tokens。

### 9.2 终端主题与字体

- 新增 `src/terminal/terminal-theme.ts`：读取 `getComputedStyle(document.documentElement)` 的语义变量，生成 xterm `ITheme`。
- `tokens.css`/`themes.css` 增加 ANSI 16 色 token（`--qs-term-black` … `--qs-term-bright-white`），深/浅各一套；组件不直接写颜色。
- **强调色只影响光标、选区和链接颜色**（`cursor`/`selectionBackground`/`link` 相关 token 从 accent 派生）；ANSI 16 色保持每套 light/dark 固定，避免切换强调色时破坏 `ls`/`vim` 的语义配色。
- `theme.ts` 的 `applyAppearance` 后通过订阅函数通知工作区（新增 `onAppearanceChanged(listener)`，不依赖 DOM 自定义事件）；工作区对所有终端更新 `term.options.theme`、字体/行高/光标，然后 `fit()`。
- 设置保存后应用新值；终端字号/行高变化时 `fit()`。

### 9.3 数据接收

```ts
const dataChannel = new Channel<ArrayBuffer>();
dataChannel.onmessage = (buffer) => term.write(new Uint8Array(buffer));

const eventChannel = new Channel<TerminalEvent>();
eventChannel.onmessage = (event) => { ... };
```

- `connect_session` 返回 terminalId 后保存到 tab。
- `onData` 直接写 xterm；不经过字符串转换。
- `onEvent::Closed` → 状态 disconnected、显示横幅、按设置尝试重连。
- `onEvent::Error` → 状态 error，显示消息。

### 9.4 重连

- 手动：横幅“重连”按钮，先 `disconnect_terminal`（忽略不存在），再重新 `connect_session`，保留 xterm 缓冲，追加 `\r\n[已重新连接]\r\n`。
- 自动：仅当会话 `autoReconnect` 且 `cause` 为 `network`/`unknown` 时，最多 3 次，退避 1s/2s/4s；认证失败、主机密钥变化、`user`、`remote_exit` 不自动重连。
- 重连期间 tab 状态 `connecting`，按钮禁用；成功后 `connected`，失败后显示最终错误和手动按钮。
- 用户主动关闭 tab 不触发重连；正常 `exit` 显示“已退出”与“重新打开”。

## 10. 安全与隐私

- 终端输出/输入不写 SQLite、localStorage、日志或 URL。
- 密码/口令只在 Rust 内存和 OS 凭据库；前端不持有已保存会话的秘密。
- known_hosts 仍严格校验；未知主机必须在打开终端前显式确认；密钥变化硬失败。
- 终端 Channel 只绑定当前 webview；不使用本地 HTTP/WebSocket。
- WebGL/搜索/剪贴板不引入远程内容。
- 错误消息不包含秘密或完整认证报文。
- 关闭/重连时清理旧 terminalId，避免悬挂 channel。

## 11. 测试

### Rust

- core：`open_terminal` live ignored 测试（真实租户服务器）：
  - 写入 `printf 'terminal-ok'`，读到输出；
  - resize 后 `stty size`/`tput cols` 验证；
  - 关闭后 reader 结束。
- core 单测：cols/rows clamp、PTY 请求失败错误、split 后 writer close 幂等（能无服务器测的部分）。
- Tauri：
  - 输出批处理纯函数测试（8ms/16KB 规则，不依赖真实 Channel；例如 `BatchBuffer::push`/`should_flush`）。
  - `TerminalManager` 注册/移除/重复 disconnect 幂等。
  - 连接请求映射/unsupported/凭据解析复用 M1 测试。
  - 二进制 Channel 使用 `InvokeResponseBody::Raw` 的设计断言（代码审查 / 类型）。
- live：终端打开、输入、resize、关闭（ignored，环境变量）。

### 前端

- Vitest：workspace store（打开/聚焦/切换/关闭/自动重连状态）、terminal theme token mapping、xterm options 从 settings 映射、搜索框纯逻辑。
- DOM/jsdom：标签栏点击、关闭确认、状态栏文案、断线横幅按钮（尽量）。
- `npm run check:styles` 继续覆盖自有 CSS；xterm vendor CSS 例外。
- `tsc` + `npm run build`。

### 手工 live

- 密码/公钥会话打开终端；
- 连续命令、`vim`、`tail -f`、Ctrl+C；
- resize 窗口后 `stty size` 变化；
- 未知主机确认后成功；篡改 known_hosts 硬失败；
- 断开网络/WSL sshd → 横幅、手动重连；autoReconnect 开启时自动尝试；正常 `exit` 不自动重连；
- `defaultPath`/`startCommand`：目录/命令正常、目录不存在时 shell 报错但不掉线；
- 多标签切换不丢输出；
- 深浅主题、5 强调色、字体/字号变化即时影响终端；
- 10MB/s 合成输出（`dd`/`base64` 或 `yes`）期间 UI 可操作，记录现象与量级。

## 12. 任务轮廓（供计划展开）

1. core `TerminalSession`/PTY/reader/writer + live ignored 测试。
2. Tauri terminal manager、二进制/事件 Channel、批处理、命令 + 批处理/manager 单测。
3. 前端 xterm 依赖、终端主题 token、xterm-view + 单测。
4. 工作区 store、标签栏、状态栏、切换/关闭确认 + 单测。
5. 连接流程：打开终端、未知主机确认、错误/断线/重连 + 单测/手工。
6. 会话卡片入口改为打开终端、测试连接保留编辑器；工作区接入 app shell。
7. 搜索/复制粘贴/resize/主题字体实时更新。
8. live 验收、性能记录、文档更新。

## 13. 验收清单

- [x] 打开密码/公钥会话进入真实终端。
- [x] 命令输出、`vim`、`tail -f`、Ctrl+C 可用。
- [x] resize 后远端 PTY 尺寸正确。
- [x] 未知主机确认后可连接；密钥变化硬失败。
- [x] 断线显示横幅，手动重连成功；autoReconnect 有限次尝试；正常 `exit` 保留“已退出/重新打开”。
- [x] `defaultPath` 每次连接/重连生效；`startCommand` 仅首次成功连接执行一次。
- [x] 多标签切换不丢输出，关闭确认生效。
- [x] 深浅主题/强调色/字体/字号即时作用于终端。
- [x] 终端输出不使用 JSON 数字数组；10MB/s 合成输出 UI 可操作。
- [x] 无秘密/终端内容落盘；known_hosts 仍严格。
- [x] 所有 Rust/前端/样式/构建检查通过，debug App smoke 通过。

**验收记录（2026-11-24）：** 在一次性 WSL OpenSSH 上实测密码（Windows
Credential Manager）与公钥两种会话；命令、`vim`、`tail -f` + Ctrl+C、
resize/`stty size`、多标签、搜索/复制粘贴、未知主机确认、主机密钥变更、
断线横幅/手动重连、自动重连 3 次上限、正常 `exit`、`defaultPath`/`startCommand`、
主题/字体实时更新、删除带打开标签的会话、关闭终端与退出窗口确认均通过。
10 MB/s 合成输出约 13.7 MiB 在约 1.5 s 内完整送达并处理，期间输入/滚动可用；
数据见 `docs/PERF_NOTES.md`。关闭窗口确认是 M2 收尾补充：仅在
`confirmClose` 开启且仍有 connected/connecting 终端时拦截，确认后销毁窗口；
M2 不恢复会话。已知未覆盖项：搜索无 N/M 计数、无“仅 EOF”假服务器集成测试、
macOS/WKWebView 未实测。


## 14. 留给实施者的空间

- xterm 主题具体 ANSI 色值、WebGL 回退细节、搜索浮层微交互。
- 状态栏精确文案、标签溢出滚动、关闭确认弹框布局。
- 重连退避的具体实现（1s/2s/4s）与自动重连状态机细节。
- 批处理间隔/阈值的微调（默认 8ms/16KB）。
- 测试中可用的真实 PTY 命令组合。
- 具体 xterm/addon 版本适配与 Tauri Channel 前端类型细节。

## 15. 风险

- **二进制 IPC**：必须使用 `Channel<InvokeResponseBody>` + `Raw`；误用 `Channel<Vec<u8>>` 会变成 JSON 数组，性能崩溃。
- **xterm 容器尺寸**：隐藏 tab/初始 0 尺寸会导致 fit 失败；必须在可见后 fit。
- **WebGL**：部分驱动/远程桌面不可用；必须回退 canvas。
- **PTY 生命周期**：`SshClient` 必须由 `TerminalManager` 持有；终端 reader/writer 只持有 channel 半部，否则 M3 无法复用同一连接，且连接可能提前关闭。
- **自动重连**：可能循环；必须有限次数，认证失败/密钥变化不重连，正常退出不重连。
- **known_hosts 并发**：连接也需要串行写；沿用测试连接的锁或统一 known_hosts 锁。
- **主题同步**：xterm 不认 CSS 变量；必须从 computed tokens 生成 ITheme，避免硬编码第二套颜色。
- **性能验收**：10MB/s 是目标；若 WebView2 IPC 成为瓶颈，需要改用更大批次/二进制 fetch；不在 M2 前优化到过度复杂。
- **默认路径/启动命令**：发送时机是启发式（首个输出后），不保证 shell 完全就绪；失败只显示在终端，不阻断连接。

## 16. Builder check 后的实现决策（设计者拍板）

1. **defaultPath / startCommand 纳入 M2**：每次重连都 `cd defaultPath`；`startCommand` 仅每个标签首次成功连接执行一次；失败由 shell 打印，不阻断连接。由前端在首个终端数据后通过 `terminal_write` 发送。
2. **关闭原因结构化**：`TerminalEvent::Closed { cause, exitStatus, reason }`；`cause` 为 `user|remote_exit|network|unknown`。正常 shell 退出保留标签并提供“重新打开”；自动重连只对 network/unknown。
3. **M3 复用同一 SSH 连接**：`open_terminal(&self)` 不消费 `SshClient`；`TerminalManager` 持有 SshClient，终端任务只持有 channel 半部。M3 SFTP 可在同一 manager 连接上打开。
4. **keepalive 留到 M5**：M2 不修改 `ConnectConfig`/核心连接参数；断线由重连 UI 处理，避免扩大 M2 范围。
5. **首次连接不预建空标签**：连接成功后才创建标签；失败只在卡片/toast/指纹弹框中处理。重连在已有标签内进行，关闭重连中的标签用 generation 忽略迟到结果并断开。
6. **强调色只影响光标/选区/链接**：ANSI 16 色固定 per light/dark；这样既满足“强调色作用于终端”，又不破坏程序语义色。

