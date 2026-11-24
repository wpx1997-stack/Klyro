# QuickShell M2 真实终端 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 QuickShell 从“会话管理器 + 连接测试”推进到可用的真实 SSH 终端工作区：PTY、xterm.js、二进制字节流、多标签、resize、搜索、重连和主题同步。

**Architecture:** `quickshell-core` 增加不依赖 Tauri 的 PTY 会话；`src-tauri` 增加按 `terminalId` 管理连接的 TerminalManager，用 Tauri Channel 原始字节流传输输出；前端用 xterm 6 + 多标签 Workspace，主题从现有语义 CSS token 生成。M2 终端先全宽，M3 再加左侧 SFTP 文件树。

**Tech Stack:** Rust 1.100、`russh 0.65`、Tokio、Tauri 2 Channel（`InvokeResponseBody::Raw`）、TypeScript 6、Vite 8、`@xterm/xterm 6.0.0` + Fit/WebGL/Search/Unicode11、Vitest 5。

**Spec:** `docs/superpowers/specs/2026-11-24-m2-terminal-design.md`

## Global Constraints

- 分支：`m2-real-terminal`；不修改 `prototype/`。
- 终端输出必须走 `Channel<tauri::ipc::InvokeResponseBody>` 的 `Raw`（前端收到 `ArrayBuffer`）；禁止 `Channel<Vec<u8>>`（JSON 数字数组）。
- PTY 输出保持原始字节；不得先转 UTF-8 或 `from_utf8_lossy`；UTF-8 跨 chunk 由 xterm 处理。
- `SshClient` 由 `TerminalManager` 持有；终端 reader/writer 只持有 channel 半部，供 M3 复用同一 SSH 连接。
- 终端输出/输入不进 SQLite、localStorage、日志、URL；密码/口令不发往前端。
- 打开终端前必须做 known_hosts 校验；未知主机需显式确认；主机密钥变化硬失败。
- 认证失败、主机密钥变化、`user` 关闭、`remote_exit` 不自动重连；只有 `network`/`unknown` 自动重连，最多 3 次（1s/2s/4s）。
- 输出批处理：8ms 或 16KB；不把逐字节数据直接发 IPC。
- 工作区先全宽终端；M2 不放假文件树；M3 再加左 1/4 SFTP。
- 终端主题只从语义 CSS token 生成；ANSI 16 色固定按 dark/light，强调色只影响 cursor/selection/link。
- 使用 M1 的样式分层和 `npm run check:styles`；xterm 自带 CSS 作为 vendor 例外。
- 所有 Tauri 命令 async；阻塞 SQLite/keyring 读取必须 `spawn_blocking`，不跨 `.await` 持锁。
- 不引入系统 OpenSSH/ConPTY、React 或本地 HTTP/WebSocket。
- 每个任务结束前跑该任务检查并提交；提交信息按任务给出。

## Review Focus

1. **终端字节正确性**：二进制/UTF-8 跨 chunk、`ArrayBuffer` 原始传输、8ms/16KB 批处理不能丢字节或重复。
2. **PTY 生命周期与关闭原因**：连接/读写/resize/关闭不悬挂；正常 `exit` 不触发重连；用户关闭不留下后台 SSH。
3. **M3 连接复用**：`SshClient` 必须留在 manager，终端任务不能消费它；M3 SFTP 可复用同一连接。
4. **resize 与隐藏标签**：初始 0 尺寸、切换标签、窗口 resize 后 `stty size` 正确；xterm 不重建。
5. **安全与主题**：known_hosts/认证错误不泄露秘密；xterm 主题/字体在深浅/强调色切换后正确，且不硬编码颜色。

---
### Task 1: Core PTY terminal session

**Files:**
- Create: `crates/quickshell-core/src/terminal.rs`
- Modify: `crates/quickshell-core/src/lib.rs`
- Modify: `crates/quickshell-core/tests/live_ssh.rs`

**Interfaces:**
- Consumes: `SshClient`, `CoreError`, `russh::ChannelMsg`
- Produces:
  - `TerminalOutput { Data(Vec<u8>), ExitStatus(u32) }`
  - `TerminalSession { read, write }`（不持有 SshClient）
  - `SshClient::open_terminal(&self, cols: u32, rows: u32) -> Result<TerminalSession, CoreError>`
  - `TerminalSession::split(self) -> (TerminalReader, TerminalWriter)`
  - `TerminalReader::next_output(&mut self) -> Result<Option<TerminalOutput>, CoreError>`
  - `TerminalWriter::{write(&self, data: Vec<u8>), resize(&self, cols: u32, rows: u32), close(&self)}`
  - `normalize_terminal_size(cols: u32, rows: u32) -> (u32, u32)`

- [ ] **Step 1: 写失败的纯函数/边界测试**

在 `terminal.rs` 的 `#[cfg(test)]` 中：

```rust
#[test]
fn terminal_size_is_clamped() {
    assert_eq!(normalize_terminal_size(0, 0), (2, 2));
    assert_eq!(normalize_terminal_size(80, 24), (80, 24));
    assert_eq!(normalize_terminal_size(999, 999), (500, 500));
}
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cargo test -p quickshell-core terminal`

Expected: FAIL，`terminal`/`normalize_terminal_size` 未定义。

- [ ] **Step 3: 实现 `TerminalSession`**

- `open_terminal` 用 `self.open_session()`；`request_pty(true, "xterm-256color", cols, rows, 0, 0, &[])`；`request_shell(true)`；`split()`。
- `TerminalReader::next_output`：`Data`/`ExtendedData` → `Data`；`ExitStatus` → `ExitStatus`；`Eof`/`Close`/`None`/`Failure` → `None`；其它忽略。
- `TerminalWriter::write` 用 `data_bytes(Vec<u8>)`（`Vec<u8>: Into<Bytes>`）；`resize` 用 `window_change`；`close` 先 `eof` 再 `close`，重复关闭返回 Ok。
- `normalize_terminal_size` clamp 2–500。
- 输出不转字符串。

- [ ] **Step 4: 加 live ignored 终端测试**

在 `tests/live_ssh.rs` 增加 `#[ignore]` 测试 `terminal_streams_and_resizes`：

- 连接测试服务器；
- `open_terminal(80, 24)`；
- `write(b"printf 'terminal-ok\\n'")`，循环 `next_output` 直到包含 `terminal-ok`；
- `resize(100, 40)`；`write(b"stty size\n")`，读到 `40 100`；
- `close()`；reader 最终返回 `None`。
- 测试保持 `SshClient` alive，直到 reader 结束。

- [ ] **Step 5: 运行测试**

Run: `cargo test -p quickshell-core terminal`

Expected: 纯函数测试 PASS；live 测试默认 ignored。

Run（有一次性服务器时）：
`cargo test -p quickshell-core --test live_ssh terminal_streams_and_resizes -- --ignored --nocapture`

- [ ] **Step 6: Commit**

```powershell
git add crates/quickshell-core
git commit -m "feat(core): add PTY terminal session"
```

---
### Task 2: Tauri terminal manager、批处理与关闭分类

**Files:**
- Create: `src-tauri/src/terminal/mod.rs`
- Create: `src-tauri/src/terminal/batch.rs`
- Create: `src-tauri/src/terminal/manager.rs`
- Modify: `src-tauri/src/state.rs`
- Modify: `src-tauri/src/lib.rs`

**Interfaces:**
- Consumes: `quickshell_core::{SshClient, TerminalReader, TerminalWriter, TerminalOutput}`
- Produces:
  - `TerminalCloseCause::{User, RemoteExit, Network, Unknown}`（serde snake_case）
  - `TerminalEvent::{Connected { cols, rows }, Closed { cause, exit_status, reason }, Error { message }}`（camelCase fields）
  - `TerminalCommand::{Write(Vec<u8>), Resize { cols, rows }, Close}`
  - `ManagedTerminal { client: SshClient, control: TerminalControl }`
  - `TerminalControl { tx: tokio::sync::mpsc::Sender<TerminalCommand> }`
  - `TerminalManager { ... }` with `insert`, `remove`, `send`, `disconnect`, `len`
  - `BatchBuffer`/`FLUSH_INTERVAL_MS=8`/`FLUSH_THRESHOLD_BYTES=16384`
  - `classify_close(user_closed: bool, exit_status: Option<u32>) -> TerminalCloseCause`

- [ ] **Step 1: 写失败的批处理/分类测试**

```rust
#[test]
fn batch_flushes_at_16k() {
    let mut b = BatchBuffer::new();
    assert!(b.push(&vec![1; 10_000]).is_none());
    let flushed = b.push(&vec![2; 6_000]).expect("16k flush");
    assert_eq!(flushed.len(), 16_000);
    assert!(b.take().is_empty());
}

#[test]
fn close_cause_classification() {
    assert_eq!(classify_close(true, Some(0)), TerminalCloseCause::User);
    assert_eq!(classify_close(false, Some(7)), TerminalCloseCause::RemoteExit);
    assert_eq!(classify_close(false, None), TerminalCloseCause::Network);
}
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cargo test -p quickshell --lib terminal::batch`

Expected: FAIL。

- [ ] **Step 3: 实现类型与 manager**

- `TerminalManager` 内部为 `Arc<tokio::sync::Mutex<HashMap<String, ManagedTerminal>>>`；map 值持有 `SshClient` 和 control。命令只做 mpsc send。
- `insert` 返回错误/覆盖策略：重复 terminalId 返回 `invalid_input`；M2 使用 UUID，不会发生。
- `remove` 幂等；`len` 用于测试。
- `BatchBuffer::push` 达到 16KB 返回 `Some(Vec<u8>)`；`take` 清空并返回剩余；时间 flush 由 reader loop 负责。
- `AppState` 增加 `terminals: TerminalManager`；`TerminalManager::default()`。

- [ ] **Step 4: 运行测试确认通过**

Run: `cargo test -p quickshell --lib terminal::batch`

Expected: 2 tests PASS。

- [ ] **Step 5: Commit**

```powershell
git add src-tauri
git commit -m "feat(app): add terminal manager and output batching"
```

---
### Task 3: Tauri connect/terminal commands 与字节流

**Files:**
- Create: `src-tauri/src/commands/terminal.rs`
- Create: `src-tauri/src/services/terminal.rs`
- Modify: `src-tauri/src/commands/mod.rs`
- Modify: `src-tauri/src/lib.rs`
- Modify: `src-tauri/src/state.rs`
- Modify: `src-tauri/src/services/connection.rs`
- Modify: `src-tauri/src/dto.rs`

**Interfaces:**
- Consumes: `TerminalManager`, `SshClient::open_terminal`, `services::connection` 的凭据/known_hosts/错误映射
- Produces:
  - `ConnectSessionRequest { sessionId: String, cols: u32, rows: u32, trustNewHost: bool }`（camelCase）
  - `ConnectSessionResult { terminalId: String, sessionId: String, title: String, cols: u32, rows: u32 }`
  - `connect_session(state, request, on_data: Channel<InvokeResponseBody>, on_event: Channel<TerminalEvent>) -> Result<ConnectSessionResult, CommandError>`
  - `terminal_write(state, terminal_id: String, data: Vec<u8>) -> Result<(), CommandError>`
  - `terminal_resize(state, terminal_id: String, cols: u32, rows: u32) -> Result<(), CommandError>`
  - `disconnect_terminal(state, terminal_id: String) -> Result<(), CommandError>`
  - `known_hosts_lock`（由 M1 `test_lock` 改名，测试连接和终端连接共用）

- [ ] **Step 1: 写失败的服务/映射测试**

至少：

```rust
#[test]
fn terminal_request_maps_unknown_host_to_hint() {
    // pure mapping of ConnectSessionRequest/defaults or a helper
}

#[test]
fn terminal_size_clamps_command() {
    // command-level helper clamps 0 -> 2 and 999 -> 500
}
```

若无法直接测 Tauri command，把 size clamp、exit status/cause 分类、错误映射提取成纯函数并测试。

- [ ] **Step 2: 运行测试确认失败**

Run: `cargo test -p quickshell --lib terminal`

Expected: FAIL。

- [ ] **Step 3: 实现连接服务**

- 用 `spawn_blocking` 从 `Store` 读会话；从 `vault` 读密码/口令；复用 M1 的 `resolve_auth` 或提取一个 `resolve_session_auth(session, vault)`。
- proxy/jump host 非空 → `unsupported`；cols/rows clamp。
- 用 session.timeout 作为连接超时；known_hosts `trust_new` 来自请求；锁用 `known_hosts_lock`。
- `SshClient::connect` 成功后 `open_terminal`；生成 `terminalId`；插入 `TerminalManager`。
- 失败时连接前不注册 terminal；不会留下空 manager entry。

- [ ] **Step 4: 实现 reader/writer tasks**

- reader：`TerminalReader` + `BatchBuffer`；`tokio::select!` 读取与 8ms interval；`on_data.send(InvokeResponseBody::Raw(buf))`；结束发 `Closed { cause, exitStatus, reason }`，从 manager 移除。
- writer：接收 `TerminalCommand`；Write 调 `writer.write`；Resize 调 `writer.resize`；Close 置 `user_closed` 并调 `writer.close`。
- `Connected` 在终端建立后发一次；发送失败时清理。
- `terminal_write`/`resize`/`disconnect` 只查 manager/send；terminalId 不存在时 `not_found`，disconnect 幂等。
- 不在任何 `.await` 中持 SQLite `MutexGuard`；known_hosts 锁只覆盖 connect 阶段。

- [ ] **Step 5: 注册命令并编译**

`lib.rs` `invoke_handler` 增加四个命令；`commands/mod.rs` 导出。

Run: `cargo test -p quickshell --lib terminal`

Expected: 新增测试 PASS；`cargo check -p quickshell` 无错误。

- [ ] **Step 6: 手工 live 验证**

启动 WSL sshd（`tools/test-ssh/README.md`），用临时前端或后续任务做真实连接；至少用 Rust 测试/命令日志确认 connect 返回 terminalId、data channel 收到字节、disconnect 后 manager 清空。

- [ ] **Step 7: Commit**

```powershell
git add src-tauri
git commit -m "feat(app): add terminal connect and byte-stream commands"
```

---
### Task 4: 前端 xterm 基础、ANSI token 与主题

**Files:**
- Modify: `package.json` / `package-lock.json`
- Modify: `src/styles/tokens.css`
- Modify: `src/styles/themes.css`
- Create: `src/terminal/terminal-theme.ts`
- Create: `src/terminal/terminal-theme.test.ts`
- Create: `src/terminal/xterm-view.ts`
- Create: `src/terminal/xterm-options.test.ts`（可选 pure options）
- Modify: `src/lib/theme.ts`
- Modify: `src/lib/theme.test.ts`
- Create: `src/styles/views/workspace.css`（初始终端容器）

**Interfaces:**
- `buildTerminalTheme(root?: HTMLElement): ITheme`
- `terminalOptions(settings: AppSettings): ITerminalOptions`
- `onAppearanceChanged(listener: (settings: AppearanceSettings) => void): () => void`
- `createTerminalView(container, settings): TerminalView` with `write(ArrayBuffer)`, `fit()`, `focus()`, `dispose()`, `setSettings()`, `setTheme()`
- ANSI tokens: `--qs-term-black` … `--qs-term-bright-white`, plus `--qs-term-cursor`, `--qs-term-selection`, `--qs-term-link`.

- [ ] **Step 1: 安装依赖**

`npm install @xterm/xterm@6.0.0 @xterm/addon-fit@0.11.0 @xterm/addon-webgl@0.19.0 @xterm/addon-search@0.16.0 @xterm/addon-unicode11@0.9.0`

- [ ] **Step 2: 写失败的主题/选项测试**

```ts
it("maps accent cursor and selection", () => {
  const root = document.documentElement;
  root.dataset.accent = "purple";
  root.dataset.theme = "dark";
  root.style.setProperty("--qs-term-cursor", "#a78bfa");
  root.style.setProperty("--qs-term-selection", "#3b2f63");
  root.style.setProperty("--qs-term-black", "#000000");
  const theme = buildTerminalTheme();
  expect(theme.cursor).toBeTruthy();
  expect(theme.selectionBackground).toBeTruthy();
});

it("maps settings to xterm options", () => {
  const options = terminalOptions({ ...defaultSettings, terminalFontSize: 18, scrollback: 20000 });
  expect(options.fontSize).toBe(18);
  expect(options.scrollback).toBe(20000);
});
```

`defaultSettings` 与 M1 `settings-draft.ts` 的默认值一致；测试里可直接 import `DEFAULT_SETTINGS`。

- [ ] **Step 3: 运行测试确认失败**

Run: `npm test -- --run src/terminal/terminal-theme.test.ts`

Expected: FAIL。

- [ ] **Step 4: 实现 token、主题、订阅与 xterm view**

- `tokens.css`/`themes.css` 增加 ANSI 16 色和 cursor/selection/link tokens；深/浅各一套；组件不写颜色。
- `terminal-theme.ts` 只读 computed CSS vars；accent 只映射 cursor/selection/link；ANSI 固定。
- `theme.ts` 增加订阅者集合；`applyAppearance` 成功后通知；取消函数。
- `xterm-view.ts` 创建 Terminal、Fit/WebGL/Search/Unicode11；WebGL 失败回退 canvas；`onData` 由调用方注入；不在创建时绑定 IPC。
- xterm CSS 用 `import "@xterm/xterm/css/xterm.css"`（vendor 例外），自有样式走 semantic tokens。
- `terminalOptions` 映射字体、字号、行高、光标、闪烁、scrollback；`allowProposedApi` 为 Unicode11 所需。

- [ ] **Step 5: 运行检查**

Run: `npm test`
Run: `npm run check:styles`
Run: `npm run build`

Expected: PASS。

- [ ] **Step 6: Commit**

```powershell
git add package.json package-lock.json src
git commit -m "feat(ui): add xterm foundation and terminal theme tokens"
```

---
### Task 5: 工作区 store、标签栏与状态栏

**Files:**
- Create: `src/workspace/store.ts`
- Create: `src/workspace/store.test.ts`
- Create: `src/workspace/workspace.ts`
- Modify: `src/styles/views/workspace.css`
- Modify: `src/app.ts`
- Modify: `src/main.ts`
- Modify: `src/styles/index.css`

**Interfaces:**
- `WorkspaceTab { id, sessionId, terminalId, title, status, cols, rows, autoReconnect, reconnectAttempt }`
- `TabStatus = "connecting"|"connected"|"disconnected"|"error"|"exited"`
- `WorkspaceStore`:
  - `snapshot()`, `subscribe()`
  - `activeTabId` (`"home"` or tab id)
  - `connectingSessions: Set<string>`
  - `beginConnect(sessionId)`, `endConnect(sessionId)`
  - `addTab(tab)`, `focusTab(tabId)`, `removeTab(tabId)`, `setStatus(tabId, status)`, `setTerminalId(tabId, id)`, `setSize(tabId, cols, rows)`
  - `tabForSession(sessionId)`
- `WorkspaceView` renders tabbar + workspace container + status bar; exposes `element`, `showHome()`, `showTab(id)`, `updateTabbar()`, `statusbar`.
- `renderShell(root, home, workspaceView, appStore, workspaceStore)`.

- [ ] **Step 1: 写失败的 store 测试**

```ts
it("keeps home fixed and focuses an existing session tab", () => {
  const store = new WorkspaceStore();
  store.addTab(tab({ id: "t1", sessionId: "s1" }));
  store.addTab(tab({ id: "t2", sessionId: "s2" }));
  store.focusTab("t1");
  expect(store.snapshot().activeTabId).toBe("t1");
  expect(store.tabForSession("s1")?.id).toBe("t1");
});

it("closes active tab and falls back to home", () => {
  const store = new WorkspaceStore();
  store.addTab(tab({ id: "t1", sessionId: "s1" }));
  store.focusTab("t1");
  store.removeTab("t1");
  expect(store.snapshot().activeTabId).toBe("home");
  expect(store.snapshot().tabs).toHaveLength(0);
});

it("tracks connecting sessions outside tabs", () => {
  const store = new WorkspaceStore();
  store.beginConnect("s1");
  expect(store.snapshot().connectingSessions.has("s1")).toBe(true);
  store.endConnect("s1");
  expect(store.snapshot().connectingSessions.has("s1")).toBe(false);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npm test -- --run src/workspace/store.test.ts`

Expected: FAIL。

- [ ] **Step 3: 实现 store 与工作区视图**

- 固定 home；tab id 由前端生成；一个 session 只一个 tab。
- 关闭 active tab 回退前一个 tab 或 home；关闭失败不破坏状态。
- 状态栏：session 名称、`user@host:port`、auth、状态、`cols×rows`；无假延迟。
- 标签栏：home + tabs + 关闭按钮；溢出横向滚动；无终端时显示占位“打开一个会话开始”。
- 只使用 semantic CSS vars。

- [ ] **Step 4: 重构 app shell**

- 把 M1 静态 tabbar 替换为 WorkspaceView 驱动的 tabbar。
- `main.ts` 创建 `AppStore`、`WorkspaceStore`、home view、workspace view；home 仍是会话管理。
- 保持顶栏搜索/快速连接/设置行为；快速连接仍不直接开终端。
- 渲染 home 或 active workspace；切换不销毁 home。

- [ ] **Step 5: 运行检查**

Run: `npm test`
Run: `npm run check:styles`
Run: `npm run build`

Expected: PASS；debug app 显示 home + 空工作区标签结构。

- [ ] **Step 6: Commit**

```powershell
git add src
git commit -m "feat(ui): add workspace tabs and status bar"
```

---
### Task 6: 终端会话控制器与打开/重连流程

**Files:**
- Create: `src/terminal/startup.ts`
- Create: `src/terminal/startup.test.ts`
- Create: `src/terminal/reconnect.ts`
- Create: `src/terminal/terminal-session.ts`
- Create: `src/terminal/terminal-session.test.ts`（纯状态/映射）
- Modify: `src/workspace/workspace.ts`（close callback + pane access）
- Modify: `src/workspace/store.ts`（如需 generation/状态辅助）
- Modify: `src/views/session-manager.ts`
- Modify: `src/app.ts`
- Modify: `src/main.ts`
- Modify: `src/ipc/commands.ts`
- Modify: `src/ipc/types.ts`

**Interfaces:**
- `shellQuote(path: string): string`（POSIX 单引号转义）
- `startupCommands(session: Session, firstConnect: boolean): string[]`（defaultPath 每次都发；startCommand 仅首次）
- `shouldAutoReconnect(cause: TerminalCloseCause, attempt: number, enabled: boolean): boolean`
- `WorkspaceView` 增加 `paneFor(tabId): HTMLElement | null` 与 `onCloseTab` 回调（关闭按钮/中键交给 controller，不能直接 remove 造成终端泄漏）。
- `TerminalController`:
  - `openSession(session: Session): Promise<void>`
  - `reconnect(tabId: string): Promise<void>`
  - `closeTab(tabId: string): Promise<void>`
  - `write(tabId, data: string)`, `resize(tabId, cols, rows)`, `dispose()`
  - `attachTerminal(tabId, container): TerminalView`
- `AppApi.connectSession(request, onData, onEvent)`、`terminalWrite`、`terminalResize`、`disconnectTerminal`
- `ConnectSessionRequest/Result`, `TerminalEvent`, `TerminalCloseCause` TS types.

- [ ] **Step 1: 写失败的 startup/close-cause 测试**

```ts
it("quotes paths for posix shells", () => {
  expect(shellQuote("/tmp/a b'c")).toBe("'/tmp/a b'\\''c'");
});
it("sends defaultPath every time and startCommand only first", () => {
  expect(startupCommands(session, true)).toEqual(["cd -- '/srv/app'", "tmux"]);
  expect(startupCommands(session, false)).toEqual(["cd -- '/srv/app'"]);
});
it("stops auto reconnect on remote exit", () => {
  expect(shouldAutoReconnect("remote_exit", 1, true)).toBe(false);
  expect(shouldAutoReconnect("network", 1, true)).toBe(true);
  expect(shouldAutoReconnect("network", 3, true)).toBe(false);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npm test -- --run src/terminal/startup.test.ts`

Expected: FAIL。

- [ ] **Step 3: 实现 startup 与 IPC 类型/包装**

- startup 命令不解析退出码；defaultPath 每次（含重连），startCommand 首连一次。
- `connectSession` wrapper 使用 `Channel<ArrayBuffer>` + `Channel<TerminalEvent>`；Rust 参数名 `onData`/`onEvent`。
- `IpcError` 的 unknown host details 与 M1 共用。

- [ ] **Step 4: 实现 TerminalController**

- `openSession`: 若已有 tab → focus；否则 `beginConnect`。**在调用 `connect_session` 之前**创建 xterm view/隐藏容器和两个 Channel，确保首批 `Data` 不会因等待命令返回而丢失；数据先写入 xterm 缓冲。连接成功后创建标签、挂载 view、激活；失败则 dispose view、结束 connecting、toast/错误。
- 未知主机：打开现有 `openHostKeyDialog`，确认后带 `trustNewHost=true` 重试；拒绝则结束。
- 数据 channel：`onData` → `term.write(new Uint8Array(buffer))`；首次数据后发送 startup commands。
- 事件：Connected → status connected；Closed → 分类；Error → status error。
- `reconnect`: 保留 tab/xterm；disconnect 旧 terminalId；重新连接；generation 防止迟到结果。
- 关闭 tab：确认（confirmClose + connected）→ disconnect → remove。
- 自动重连：仅 network/unknown，最多 3 次，1s/2s/4s；`exited` 显示“重新打开”。

- [ ] **Step 5: 接入会话卡片与工作区**

- 卡片主按钮改“打开终端/切换”，调用 controller；测试连接不再在卡片。
- 更多菜单加“打开终端”；编辑器测试按钮保留。
- app shell 把 controller 交给 session manager 和 workspace。
- 状态栏/标签状态更新。

- [ ] **Step 6: 运行检查**

Run: `npm test`
Run: `npm run check:styles`
Run: `npm run build`
Run: debug app smoke（真实 WSL SSH）

Expected: 打开密码会话进入终端，输入 `id` 有输出；关闭 tab 后 manager 清空。

- [ ] **Step 7: Commit**

```powershell
git add src
git commit -m "feat(ui): open real SSH terminals in workspace tabs"
```

---
### Task 7: resize、搜索、复制粘贴、主题/字体实时同步与重连 UI

**Files:**
- Create: `src/terminal/search.ts`
- Create: `src/terminal/clipboard.ts`
- Create: `src/terminal/search.test.ts`（纯 helper）
- Modify: `src/terminal/xterm-view.ts`
- Modify: `src/terminal/terminal-session.ts`
- Modify: `src/workspace/store.ts`（closeCause/exitStatus/closeReason）
- Modify: `src/workspace/workspace.ts`
- Modify: `src/styles/views/workspace.css`
- Modify: `src/styles/views/session-editor.css`（如果共享搜索样式）
- Modify: `src/lib/theme.ts`
- Modify: `src/main.ts`（settings 订阅）
- Modify: `src/views/session-manager.ts`（删除会话先关闭 tab）

**Interfaces:**
- `TerminalSearch` open/next/prev/close; `SearchAddon`
- `isCopyShortcut(event)`, `isPasteShortcut(event)` 纯 helper
- `fitActiveTerminal()`；`resizeTerminalToPane(tabId)`
- `TerminalController.applySettings(settings: AppSettings)`（字体/字号/行高/光标/scrollback）
- `applyAppearanceToTerminals()` 订阅 `onAppearanceChanged`；`main.ts` 另订阅 AppStore settings
- 断线横幅状态：`disconnected | exited | error`，原因/退出码、重连按钮、自动重连计数；`exited` 显示“重新打开”。

- [ ] **Step 1: 写失败的搜索/剪贴板纯函数测试**

```ts
it("recognizes Ctrl+Shift+C/V without hijacking Ctrl+C", () => {
  const copy = { key: "C", ctrlKey: true, shiftKey: true } as unknown as KeyboardEvent;
  const plainC = { key: "c", ctrlKey: true, shiftKey: false } as unknown as KeyboardEvent;
  const paste = { key: "V", ctrlKey: true, shiftKey: true } as unknown as KeyboardEvent;
  expect(isCopyShortcut(copy)).toBe(true);
  expect(isCopyShortcut(plainC)).toBe(false);
  expect(isPasteShortcut(paste)).toBe(true);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npm test -- --run src/terminal/search.test.ts`

Expected: FAIL。

- [ ] **Step 3: 实现交互**

- FitAddon + `ResizeObserver` 观察每个 pane；tab 激活/窗口 resize/字体变化后 fit；`term.onResize` 仅在 connected 时发 `terminal_resize`，避免隐藏 pane 的 0 尺寸与反馈环。
- xterm `onData` 已由 Task 6 接线；Ctrl+C 不拦截；Ctrl+Shift+C 复制选中，Ctrl+Shift+V 粘贴（`navigator.clipboard`，失败静默/提示，不回退 `document.execCommand`）。
- Ctrl+F 搜索浮层（语义 token）：Enter 下一个、Shift+Enter 上一个、Esc/关闭按钮关闭；SearchAddon 清理 disposed listener。
- 主题：`onAppearanceChanged` → 所有 terminal `setTheme(buildTerminalTheme())`。字体/字号/行高/光标/scrollback：`main.ts` 订阅 AppStore，settings 变化时 `controller.applySettings(settings)` → 所有 view `setSettings` 后 fit 当前 tab。终端在 home 隐藏时也必须更新。
- 断线横幅：store 记录 `closeCause/exitStatus/closeReason`；`disconnected | exited | error` 时在 pane 内显示原因、退出码、自动重连计数与按钮。`exited` 文案“重新打开”，`network/unknown` 文案“重新连接”；按钮调用 `controller.reconnect(tabId)`，连接中禁用。横幅不得遮挡/破坏 xterm 尺寸。
- 删除会话：若存在对应 tab，先走关闭流程（不弹关闭确认），再删除会话，避免残留 tab。
- 关闭确认使用 `settings.confirmClose`（Task 6 已实现，回归测试即可）。

- [ ] **Step 4: 运行检查**

Run: `npm test`
Run: `npm run check:styles`
Run: `npm run build`

- [ ] **Step 5: 手工 live**

- `vim` 打开/输入/退出；
- `tail -f` 滚动，Ctrl+C；
- 窗口 resize 后 `stty size`；
- Ctrl+F 搜索、复制粘贴；
- 深/浅/强调色/字体/字号切换，终端即时更新；
- 断网/停 sshd → 横幅 → 手动重连；`exit` → “重新打开”。
- 删除带打开 tab 的会话 → tab 关闭、manager 清空。

- [ ] **Step 6: Commit**

```powershell
git add src
git commit -m "feat(ui): add terminal search, clipboard, resize, and theme sync"
```

---
### Task 8: M2 live 验收、性能与文档

**Files:**
- Modify: `docs/PERF_NOTES.md`
- Modify: `docs/ROADMAP.md`
- Modify: `README.md`
- Modify: `docs/superpowers/specs/2026-11-24-m2-terminal-design.md`（状态改为已实现）
- Optional: `tools/test-ssh/README.md`（终端验收命令）

**Interfaces:**
- Consumes: 全部前序任务
- Produces: M2 验收记录与文档状态

- [ ] **Step 1: 完整自动检查**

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

Expected: 全部通过；live 测试仍默认 ignored。

- [ ] **Step 2: 启动一次性 SSH 服务**

按 `tools/test-ssh/README.md` 启动 WSL sshd（2222 / qs / qs-test），确认 `Test-NetConnection 127.0.0.1 -Port 2222 -InformationLevel Quiet` 为 True。

- [ ] **Step 3: 手工 live 验收**

- 打开密码/公钥会话终端；`id`、`ls -la`、`pwd`；
- `vim` 编辑并退出；
- `tail -f` + Ctrl+C；
- resize 1200→1000→1200，`stty size` 正确；
- 未知主机确认；篡改 known_hosts 硬失败；
- `defaultPath` 与 `startCommand` 各验证一次；
- 多标签切换不丢输出；关闭确认；
- 停 sshd → 断线横幅 → 手动重连；autoReconnect 自动尝试且正常 `exit` 不重连；
- 深/浅/强调色/字体切换，终端即时更新。

- [ ] **Step 4: 10MB/s 合成输出**

在终端运行类似：

```bash
dd if=/dev/zero bs=1M count=10 | base64
```

记录：是否仍可输入/滚动、是否冻结、Rust/WebView2 内存量级、输出耗时。追加到 `docs/PERF_NOTES.md`，明确是 debug 构建和一次性 WSL 环境。

- [ ] **Step 5: 更新文档**

- `README.md`：M2 完成，下一步 M3 SFTP。
- `docs/ROADMAP.md`：M2 标记完成，列出交付与剩余。
- `docs/PERF_NOTES.md`：M2 终端数据。
- 设计文档状态改为“已实现”。

- [ ] **Step 6: 最终 Commit**

```powershell
git add README.md docs
git commit -m "chore: complete M2 terminal acceptance"
```

---
## 计划自检

- **Spec coverage:** PTY、xterm、二进制 Channel、批处理、标签、状态栏、resize、搜索、复制粘贴、重连、known_hosts、主题、defaultPath/startCommand、性能与文档都有对应任务。
- **Review Focus mapping:** 字节正确性（Task 3/4/6/7）、PTY 生命周期/关闭原因（Task 1/2/3/6）、M3 连接复用（Task 1/2/3）、resize/隐藏标签（Task 5/7）、安全/主题（Task 4/6/7）。
- **Type consistency:** `TerminalOutput`、`TerminalEvent/TerminalCloseCause`、`ConnectSessionRequest/Result`、`WorkspaceTab`、`onData/onEvent` 命名在前后端任务中保持一致；`SshClient` 留在 manager，终端任务只拿 channel 半部。
- **Proportion:** 计划按任务边界给签名、关键测试和验收，不转录完整实现；细节留给执行者。
