# 会话日志 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 按会话录制终端输出到本地文件，提供自动/暂停/继续、日志文件列表、预览、纯文本导出、删除和保留清理。

**Architecture:** 后端终端 reader 旁路把原始字节写入 `app_data/logs/<session-id>/`；有界异步写入任务负责 500ms flush、20 MB 截断和收尾。`SessionLogManager` 管理每个 terminal 的录制状态；前端提供顶部按钮和会话日志弹框。新增 003 迁移把现有会话日志默认关闭。

**Tech Stack:** Rust/Tauri、tokio fs、chrono、原生 TypeScript、CSS（语义 token）、Vitest、Cargo tests。

**Spec:** `docs/superpowers/specs/2026-11-26-session-logs-design.md`

## Global Constraints

- 中文 UI 文案；样式只用语义 token；不得修改 `prototype/`。
- 只录终端输出；不录连接/SFTP/命令事件；不上传；日志内容不写入 SQLite。
- 现有会话和新会话都默认 `log_enabled = false`；用户主动开启后才自动录制。
- 每会话最多保留 10 个文件；单文件上限 20 MB；超限停止并标记截断。
- 原始字节落盘；查看/导出时清洗 ANSI/控制字符。
- 暂停/继续意图跟随标签页，重连时通过 `logOverride` 覆盖会话默认。
- 写入任务每 500 ms flush；正常关闭窗口前 flush 活动日志。
- 日志失败不影响终端连接/输出；错误走 warning/toast。
- 既有 501 项前端测试、Rust 测试、`tsc`、样式检查、构建保持通过。

## Review Focus

- 升级默认：现有会话迁移后不自动录制；用户在编辑器主动开启后才自动开始；新会话默认关闭。
- 重连意图：暂停后网络重连不自动恢复；手动开始后重连仍录制；`logOverride` 优先于会话设置。
- 录制状态：暂停/达到 20 MB/失败后重开弹框仍显示“继续/重试”；活动文件不可删除；继续创建新文件。
- 写盘可靠性：500ms flush 后预览可见；关窗前 `stop_all` 收尾；截断/丢字节标记存在；写盘从不阻塞终端。
- 安全：日志名不能路径穿越；查看/导出清洗 ANSI；弹框提示敏感信息；日志失败不影响终端。

---

### Task 1: 日志默认关闭迁移与新会话默认值

**Files:**
- Create: `crates/quickshell-store/migrations/003_session_logs_opt_in.sql`
- Modify: `crates/quickshell-store/src/db.rs`
- Modify: `src/lib/session-form.ts`
- Test: `crates/quickshell-store/src/db.rs` tests, `src/lib/session-form.test.ts`

**Interfaces:**
- Produces: schema version 3; existing `sessions.log_enabled = 0`; `createFormDefaults().logEnabled === false`.

- [ ] **Step 1: Add the migration and failing store tests**

Create `003_session_logs_opt_in.sql`:

```sql
-- Session logging shipped after sessions already existed. Default it off so
-- an upgrade never starts recording terminal output without explicit consent.
UPDATE sessions SET log_enabled = 0;
```

Update `db.rs`:
- `MIGRATIONS` includes `003_session_logs_opt_in.sql`.
- `rejects_a_database_from_a_newer_application` uses `user_version = 4`.
- `migration_sets_user_version_and_is_idempotent` expects 3.
- `upgrading_a_v1_database_preserves_existing_data` expects 3, and asserts the existing session `log_enabled` is `false`.
- Add `migration_disables_existing_session_logging`: build a v2 fixture manually (001 + 002, `user_version = 2`), insert a session with `log_enabled = 1`, open `Store`, assert version 3 and `list_sessions()[0].log_enabled == false`.

Run: `cargo test -p quickshell-store migration`
Expected: FAIL — schema version is 2 and log_enabled remains true.

- [ ] **Step 2: Implement the migration and update the form default**

- Add the migration file content and register it.
- In `src/lib/session-form.ts`, change `DEFAULTS.logEnabled` to `false`.

Add to `session-form.test.ts`:

```ts
it("defaults session logging off for new sessions", () => {
  expect(createFormDefaults().logEnabled).toBe(false);
});
```

Run: `cargo test -p quickshell-store migration` and `npx vitest run src/lib/session-form.test.ts`
Expected: PASS.

- [ ] **Step 3: Run broader backend/frontend checks**

Run: `cargo test -p quickshell-store` and `npm test -- --run`
Expected: PASS; session tests that explicitly set `logEnabled` still work.

- [ ] **Step 4: Commit**

```bash
git add crates/quickshell-store/migrations/003_session_logs_opt_in.sql crates/quickshell-store/src/db.rs src/lib/session-form.ts src/lib/session-form.test.ts
git commit -m "feat(store): default session logging off"
```

---

### Task 2: ANSI/控制字符清洗

**Files:**
- Create: `src-tauri/src/terminal/log_sanitize.rs`
- Modify: `src-tauri/src/terminal/mod.rs`
- Test: `src-tauri/src/terminal/log_sanitize.rs` tests

**Interfaces:**
- Produces: `pub fn sanitize_log_bytes(bytes: &[u8]) -> String`.

- [ ] **Step 1: Write the failing sanitizer tests**

In `log_sanitize.rs`:

```rust
#[cfg(test)]
mod tests {
    use super::sanitize_log_bytes;

    #[test]
    fn strips_sgr_and_keeps_text() {
        assert_eq!(
            sanitize_log_bytes(b"\x1b[31mred\x1b[0m\r\n"),
            "red\n"
        );
    }

    #[test]
    fn strips_osc_titles() {
        assert_eq!(
            sanitize_log_bytes(b"\x1b]0;window title\x07hello\n"),
            "hello\n"
        );
    }

    #[test]
    fn applies_carriage_return_as_line_reset() {
        assert_eq!(
            sanitize_log_bytes(b"progress 10%\rprogress 50%\rprogress 100%\n"),
            "progress 100%\n"
        );
    }

    #[test]
    fn applies_backspace() {
        assert_eq!(sanitize_log_bytes(b"abc\x08d\n"), "abd\n");
    }

    #[test]
    fn preserves_utf8_and_replaces_invalid_bytes() {
        assert_eq!(sanitize_log_bytes("中文\n".as_bytes()), "中文\n");
        assert_eq!(sanitize_log_bytes(b"\xffok\n"), "�ok\n");
    }

    #[test]
    fn keeps_header_lines() {
        assert_eq!(
            sanitize_log_bytes(b"# QuickShell\n# host: x\noutput\n"),
            "# QuickShell\n# host: x\noutput\n"
        );
    }
}
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cargo test -p quickshell log_sanitize`
Expected: FAIL — function missing.

- [ ] **Step 3: Implement the sanitizer**

Implement a byte/char state machine:

- `String::from_utf8_lossy` first.
- States: normal, ESC, CSI (consume until final byte `0x40..=0x7e`), OSC (consume until BEL or ESC `\`).
- Normal: drop other C0 controls except `\n` and `\t`; `\r` resets the current logical line (discard accumulated text since last newline) unless followed by `\n`; `\x08` removes the last char of the current line.
- Keep printable Unicode and header text.

Export `pub mod log_sanitize;` from `terminal/mod.rs`.

Run: `cargo test -p quickshell log_sanitize`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add src-tauri/src/terminal/log_sanitize.rs src-tauri/src/terminal/mod.rs
git commit -m "feat(terminal): sanitize session log text"
```

---

### Task 3: 单文件日志写入器

**Files:**
- Create: `src-tauri/src/terminal/log_writer.rs`
- Modify: `src-tauri/src/terminal/mod.rs`
- Modify: `src-tauri/Cargo.toml` (`tokio` features `fs`, `io-util`)
- Test: `src-tauri/src/terminal/log_writer.rs` tests

**Interfaces:**
- Produces:
  ```rust
  pub const MAX_LOG_BYTES: u64 = 20 * 1024 * 1024;
  pub const LOG_FLUSH_INTERVAL: Duration = Duration::from_millis(500);

  pub struct SessionLogWriter { /* sender, join, path */ }
  pub struct WriterResult { pub bytes: u64, pub truncated: bool, pub dropped: u64 }

  impl SessionLogWriter {
      pub async fn create(path: PathBuf, header: String) -> std::io::Result<Self>;
      pub async fn create_with_limit(path: PathBuf, header: String, max_bytes: u64) -> std::io::Result<Self>;
      pub fn write(&self, bytes: &[u8]);
      pub async fn finish(self) -> std::io::Result<WriterResult>;
  }
  ```
- `create` uses `MAX_LOG_BYTES`; `create_with_limit` is used by tests and the cap test.

- [ ] **Step 1: Write the failing writer tests**

Tests (tokio tests, tempfile):

```rust
#[tokio::test]
async fn writes_header_and_chunks() { /* create, write "hello\n", finish, read file contains header + hello */ }

#[tokio::test]
async fn flush_interval_makes_output_visible_while_recording() { /* write, sleep 700ms, read file contains chunk before finish */ }

#[tokio::test]
async fn caps_the_file_and_appends_a_marker() { /* create_with_limit(..., 32), write 64 bytes, finish; file len >= 32 and contains 20 MB marker text */ }
```

The marker text is exactly `# 日志已达 20 MB 上限，后续输出未记录。` even when the test limit is smaller; keep the user-facing message constant.

Run: `cargo test -p quickshell log_writer`
Expected: FAIL — module missing.

- [ ] **Step 2: Implement the writer**

- `create(_with_limit)` opens the file with `tokio::fs::File`, writes the header, spawns a task with a bounded `mpsc` channel (64).
- `write` uses `try_send`; on full, increment an `AtomicU64` dropped counter; never await.
- The task loops on `tokio::select!`: channel recv and 500ms interval.
  - Write chunks with `BufWriter`.
  - When `written + chunk.len() > max_bytes`, write only the prefix that fits, append the truncation marker, set `truncated`, and drain/ignore remaining chunks.
  - Flush on every interval tick and before close.
- `finish` drops the sender, awaits the task, and returns bytes/truncated/dropped. Append `# 部分输出因日志写入过慢未记录。` once if dropped > 0 and not truncated.

Add features to `tokio` in `src-tauri/Cargo.toml`: `fs`, `io-util`.

Run: `cargo test -p quickshell log_writer`
Expected: PASS.

- [ ] **Step 3: Commit**

```bash
git add src-tauri/src/terminal/log_writer.rs src-tauri/src/terminal/mod.rs src-tauri/Cargo.toml Cargo.lock
git commit -m "feat(terminal): write session logs asynchronously"
```

---

### Task 4: SessionLogManager、状态与保留清理

**Files:**
- Create: `src-tauri/src/terminal/logs.rs`
- Modify: `src-tauri/src/terminal/mod.rs`
- Modify: `src-tauri/Cargo.toml` (add `chrono = "0.4"` if not already available)
- Test: `src-tauri/src/terminal/logs.rs` tests

**Interfaces:**
- Produces:
  ```rust
  #[derive(Clone, Copy, Serialize, PartialEq, Eq)]
  #[serde(rename_all = "lowercase")]
  pub enum SessionLogState { Idle, Recording, Paused, Failed }

  #[derive(Clone, Serialize, PartialEq, Eq)]
  #[serde(rename_all = "camelCase")]
  pub struct SessionLogStatus {
      pub state: SessionLogState,
      pub file_name: Option<String>,
      pub message: Option<String>,
  }

  #[derive(Clone, Serialize)]
  #[serde(rename_all = "camelCase")]
  pub struct SessionLogFile {
      pub name: String,
      pub size: u64,
      pub modified_at: String,
      pub active: bool,
      pub truncated: bool,
  }

  pub struct SessionLogContext {
      pub session_id: String,
      pub name: String,
      pub host: String,
      pub port: i64,
      pub user: String,
  }

  #[derive(Clone, Default)]
  pub struct SessionLogManager { /* Arc<Mutex<HashMap<String, Entry>>> */ }

  impl SessionLogManager {
      pub async fn start(&self, terminal_id: &str, context: &SessionLogContext, root: &Path) -> Result<SessionLogStatus, String>;
      pub async fn pause(&self, terminal_id: &str) -> SessionLogStatus;
      pub async fn finish(&self, terminal_id: &str);
      pub fn write(&self, terminal_id: &str, bytes: &[u8]);
      pub fn status(&self, terminal_id: &str) -> SessionLogStatus;
      pub fn active_paths(&self) -> HashSet<PathBuf>;
      pub async fn stop_all(&self);
  }
  ```
- `SessionLogContext::from_session(&Session)` writes name/host/port/user/id.
- File name: `YYYYMMDD-HHMMSS-<terminal_id[..8]>.log`, collision suffix `-2`; header as spec §5.2.
- `MAX_LOG_FILES: usize = 10`.

- [ ] **Step 1: Write the failing manager tests**

Tests in `logs.rs` with `tempfile` and `#[tokio::test]`:

- `start_creates_a_file_and_reports_recording` — start, assert status `Recording`, file exists, header contains session name.
- `pause_keeps_the_file_name_and_state` — start, write, pause; status `Paused` with same `file_name`; file readable.
- `resume_creates_a_new_file` — start, pause, start again; two files; status recording.
- `finish_removes_the_entry` — start, finish; status `Idle`.
- `prunes_old_files_but_skips_active` — create 12 old `.log` files; start; assert old count reduced; create a second active file and assert it is not pruned.
- `active_paths_only_contains_recording` — start, pause; set is empty; start again; set contains new file.
- `failed_start_reports_failed` — point root at a file path (not directory) or use a read-only path; status `Failed` with message.

Run: `cargo test -p quickshell session_logs`
Expected: FAIL — module missing.

- [ ] **Step 2: Implement the manager**

- Use `std::sync::Mutex<HashMap<String, Entry>>`; never hold the lock across `.await`.
- `Entry { state, file_name, message, writer: Option<SessionLogWriter> }`.
- `start`:
  - pause an existing writer first.
  - prune the session dir (skip `active_paths`), keeping 9 closed files before adding the new one.
  - create header/file/writer; insert `Recording`.
- `pause`: mark `Paused`, take writer, await `finish`, store message if truncated.
- `finish`: pause then remove the entry.
- `write`: lock briefly, if `Recording` call `writer.write`.
- `status`: entry or `Idle`.
- `active_paths`: recording entries only.
- `stop_all`: collect keys, pause each.

Run: `cargo test -p quickshell session_logs`
Expected: PASS.

- [ ] **Step 3: Commit**

```bash
git add src-tauri/src/terminal/logs.rs src-tauri/src/terminal/mod.rs src-tauri/Cargo.toml Cargo.lock
git commit -m "feat(terminal): manage session log files"
```

---

### Task 5: 终端接入、DTO 与 Tauri 命令

**Files:**
- Modify: `src-tauri/src/terminal/mod.rs`
- Modify: `src-tauri/src/services/terminal.rs`
- Modify: `src-tauri/src/commands/terminal.rs`
- Modify: `src-tauri/src/commands/mod.rs`
- Create: `src-tauri/src/commands/session_logs.rs`
- Modify: `src-tauri/src/state.rs`
- Modify: `src-tauri/src/lib.rs`
- Modify: `src-tauri/src/dto.rs`
- Modify: `src-tauri/src/error.rs` only if a new error code is needed (no)
- Test: Rust unit tests in these files

**Interfaces:**
- `ConnectSessionRequest` adds `#[serde(default)] pub log_override: Option<bool>` (camelCase `logOverride`).
- `TerminalEvent` adds `SessionLogWarning { message: String }`.
- `AppPaths` adds `pub logs: PathBuf`; setup creates it.
- `AppState` adds `pub session_logs: SessionLogManager`.
- Connect/reader take `SessionLogManager` and `logs_root`.
- Commands listed in spec §6.8.

- [ ] **Step 1: Write failing DTO/event/resolution tests**

- `dto.rs`: `connect_session_dtos_use_camel_case_fields` includes `"logOverride":true`; a request without it deserializes to `None`.
- `terminal/mod.rs`: `TerminalEvent::SessionLogWarning` serializes as `type: "sessionLogWarning"` with `payload.message`.
- `services/terminal.rs`: add a pure helper
  ```rust
  fn should_record(log_override: Option<bool>, session_log_enabled: bool) -> bool
  ```
  with tests: `(None,true)=true`, `(None,false)=false`, `(Some(true),false)=true`, `(Some(false),true)=false`.
- `commands/session_logs.rs`: add tests for `resolve_log_path` rejecting `..`, `a/b`, `a\\b`, `x.txt` and accepting a timestamped `.log` name inside the session dir; add a `read_log_tail` test that caps at 512 KB and reports `truncated`.

Run: `cargo test -p quickshell log_override` and `cargo test -p quickshell session_log_warning` and `cargo test -p quickshell resolve_log_path`
Expected: FAIL.

- [ ] **Step 2: Implement backend integration**

- Add `log_override` to the DTO and TS type.
- Add the event variant and serialization.
- Add `SessionLogContext::from_session` use in connect.
- In `connect`:
  - add `logs: SessionLogManager` and `logs_root: PathBuf` args.
  - after the terminal is registered and before spawning `run_reader`, if `should_record(...)`, call `logs.start(...)`; on error send `SessionLogWarning` and continue.
  - pass `logs.clone()` into `run_reader`; on every `Data` call `logs.write(terminal_id, &bytes)`; on reader end call `logs.finish(terminal_id).await`.
- `AppState`: add `session_logs: SessionLogManager` and initialize it in `new`.
- `AppPaths`: add `logs`; `resolve_paths` sets `app_data.join("logs")` and creates it; `commands/terminal.rs` copies it.
- `commands/terminal.rs`: pass `app.session_logs.clone()` and `app.paths.logs.clone()` to connect.
- Implement `commands/session_logs.rs`:
  - `list_session_logs`, `read_session_log` (tail 512 KB), `export_session_log`, `delete_session_log`, `start_session_log`, `pause_session_log`, `session_log_status`, `stop_all_session_logs`, `open_session_logs_folder`.
  - Use `resolve_log_path(root, session_id, name)` with single-component validation and `.log` suffix.
  - Export reads raw, sanitizes, writes target UTF-8.
  - Delete rejects active paths (`invalid_input`).
  - Open folder uses `explorer` on Windows; `open`/`xdg-open` fallbacks.
- Register module and commands in `lib.rs`.
- Add TS `TerminalController` handling later (Task 7); this task only backend.

Run: `cargo test -p quickshell` and `cargo test -p quickshell-store`
Expected: PASS.

- [ ] **Step 3: Run Rust gates**

Run: `cargo fmt --all -- --check`, `cargo clippy --workspace --all-targets -- -D warnings`, `cargo test --workspace`.
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add src-tauri/src/terminal/mod.rs src-tauri/src/services/terminal.rs src-tauri/src/commands/terminal.rs src-tauri/src/commands/mod.rs src-tauri/src/commands/session_logs.rs src-tauri/src/state.rs src-tauri/src/lib.rs src-tauri/src/dto.rs
git commit -m "feat(backend): record and serve session logs"
```

---

### Task 6: 前端 IPC 与会话日志弹框

**Files:**
- Create: `src/session-log/api.ts`
- Create: `src/session-log/dialog.ts`
- Create: `src/session-log/dialog.test.ts`
- Create: `src/styles/views/session-log.css`
- Modify: `src/ipc/types.ts`
- Modify: `src/ipc/commands.ts`
- Modify: `src/styles/index.css`
- Test: dialog tests

**Interfaces:**
- `src/ipc/types.ts`:
  ```ts
  export type SessionLogState = "idle" | "recording" | "paused" | "failed";
  export interface SessionLogFile { name: string; size: number; modifiedAt: string; active: boolean; truncated: boolean; }
  export interface SessionLogStatus { state: SessionLogState; fileName: string | null; message: string | null; }
  export interface SessionLogContent { content: string; truncated: boolean; }
  ```
- `AppApi` methods:
  ```ts
  listSessionLogs(sessionId: string): Promise<SessionLogFile[]>;
  readSessionLog(sessionId: string, name: string): Promise<SessionLogContent>;
  exportSessionLog(sessionId: string, name: string, target: string): Promise<void>;
  deleteSessionLog(sessionId: string, name: string): Promise<void>;
  startSessionLog(terminalId: string, sessionId: string): Promise<SessionLogStatus>;
  pauseSessionLog(terminalId: string): Promise<SessionLogStatus>;
  sessionLogStatus(terminalId: string): Promise<SessionLogStatus>;
  stopAllSessionLogs(): Promise<void>;
  openSessionLogsFolder(sessionId: string): Promise<void>;
  ```
- `src/session-log/api.ts`: `export type SessionLogApi = Pick<AppApi, ...>` and `export const api` default.
- `SessionLogDialogOptions`:
  ```ts
  export interface SessionLogTab {
    tabId: string;
    sessionId: string;
    title: string;
    status: TabStatus;
    terminalId: string | null;
  }
  export interface SessionLogTabs {
    activeTab(): SessionLogTab | null;
    subscribe(listener: () => void): () => void;
  }
  export interface SessionLogDialogOptions {
    api: SessionLogApi;
    tabs: SessionLogTabs;
    onLogIntent?(tabId: string, enabled: boolean): void;
    onError?(message: string): void;
  }
  ```
- `SessionLogDialog` exposes `readonly button`, `readonly element?` (dialog is created on open), `open()`, `dispose()`.

- [ ] **Step 1: Write the failing dialog tests**

Use a fake `SessionLogApi` and fake tabs. Cover:

- button disabled when `activeTab()` is null; enabled for a session tab.
- open renders title `会话日志 · 生产`, status `记录中`, file list, active badge.
- selecting a file calls `readSessionLog` and shows the preview.
- empty list shows `还没有会话日志`.
- pause calls `pauseSessionLog`, invokes `onLogIntent(tabId, false)`, refreshes status to `已暂停`.
- start/resume calls `startSessionLog(terminalId, sessionId)`, invokes `onLogIntent(tabId, true)`.
- disconnected tab disables start/pause.
- export calls the save picker and `exportSessionLog`; cancel does not call API.
- delete confirms and calls `deleteSessionLog`; active file delete disabled.
- failure shows `onError`/inline and keeps the dialog open.
- tab switch closes the dialog.
- active file list ordering/truncated badge.

Mock the Tauri save dialog behind an injectable `pickExportPath?: (defaultName: string) => Promise<string | null>` option (default uses plugin-dialog `save`).

Run: `npx vitest run src/session-log/dialog.test.ts`
Expected: FAIL — module missing.

- [ ] **Step 2: Implement IPC types and wrappers**

Add the types, AppApi methods, and `call` wrappers. Add `ConnectSessionRequest.logOverride?: boolean` and `TerminalEvent` warning support in the same file:
```ts
| { type: "sessionLogWarning"; payload: { message: string } }
```

- [ ] **Step 3: Implement the dialog**

- Build the topbar button `.qs-topbar-session-log` with `i-log`.
- `open()` snapshots the active tab; if none, return. Build an `openDialog({ wide: true, title: \`会话日志 · ${tab.title}\`, body, footer })`.
- Body:
  - status row (`.qs-session-log-status`) with dot/text and start/pause button.
  - warning line `日志可能包含敏感信息，仅保存在本机。`
  - two-pane `.qs-session-log-body`: file list + preview; selected file class `is-active`.
  - list rows show time, size, `记录中`/`已截断`.
- Footer: `打开文件夹`, `导出`, `删除`, `关闭`.
- `refresh()` loads status + list; if a selected file disappears, clear preview.
- `selectFile(name)` calls `readSessionLog`, renders `<pre>`; show tail notice when truncated.
- Start/pause:
  - `startSessionLog(terminalId, sessionId)` / `pauseSessionLog(terminalId)`.
  - On success call `onLogIntent(tabId, enabled)` and refresh.
  - Disable while pending.
- Export uses `pickExportPath` default:
  ```ts
  import { save } from "@tauri-apps/plugin-dialog";
  save({ title: "导出会话日志", defaultPath: defaultName })
  ```
  Default name `<sanitized title>-<log timestamp>.log`.
- Delete uses `confirmDialog`; active file disabled.
- Open folder calls `openSessionLogsFolder(sessionId)`.
- Subscribe to tabs; on active tab change close the dialog.
- Errors call `onError` and/or show inline.

- [ ] **Step 4: Add styles**

Create `src/styles/views/session-log.css` under `@layer views`: topbar button, status row, two-pane layout, list rows, active/truncated badges, preview monospace, warning line, footer. Add the import to `src/styles/index.css`.

- [ ] **Step 5: Run dialog tests and typecheck**

Run: `npx vitest run src/session-log/dialog.test.ts` and `npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/session-log/api.ts src/session-log/dialog.ts src/session-log/dialog.test.ts src/styles/views/session-log.css src/styles/index.css src/ipc/types.ts src/ipc/commands.ts
git commit -m "feat(ui): add the session log dialog"
```

---

### Task 7: 顶栏、命令面板、重连意图、退出 flush 与文档

**Files:**
- Modify: `src/app.ts` (if needed for topbar actions; likely already supports an array)
- Modify: `src/main.ts`
- Modify: `src/commands/app-commands.ts`
- Modify: `src/commands/app-commands.test.ts`
- Modify: `src/workspace/store.ts`
- Modify: `src/workspace/workspace.ts` only if tab exposed fields require it
- Modify: `src/terminal/terminal-session.ts`
- Modify: `src/terminal/terminal-session.test.ts`
- Modify: `src/lib/window-close.ts`
- Modify: `src/lib/window-close.test.ts`
- Modify: `src/views/session-editor.ts`
- Modify: `docs/ROADMAP.md`
- Test: affected frontend tests

**Interfaces:**
- `WorkspaceTab.logIntent: boolean | null`; `WorkspaceStore.setLogIntent(tabId, logIntent)`.
- `TerminalController.connectWithTrust` sends `logOverride` when the tab has a non-null intent.
- `TerminalController.handleEvent` shows a warning toast for `sessionLogWarning`.
- `WindowCloseGuardOptions.flushLogs?: () => Promise<void>`; guard flushes before destroy when any live terminal exists.
- `AppCommandActions.openSessionLog(): void`.

- [ ] **Step 1: Write failing tests**

- `workspace/store.test.ts`: `setLogIntent` updates a tab; add `logIntent` to tab fixtures.
- `terminal-session.test.ts`:
  - initial `openSession` request has `logOverride === undefined`.
  - after `workspaceStore.setLogIntent(tabId, false)` and `reconnect`, the connect request has `logOverride: false`; with true, `true`.
  - `sessionLogWarning` event calls `notify("warning", "会话日志", "…")`.
- `window-close.test.ts`:
  - live tab + `confirmClose: false` still prevents default, awaits `flushLogs`, disposes, destroys.
  - no live tabs leaves the close to Tauri.
  - `flushLogs` failure is reported but destroy still runs.
- `app-commands.test.ts`: `open-session-log` appears only when an active tab exists and calls `actions.openSessionLog()`.

Run: `npx vitest run src/workspace/store.test.ts src/terminal/terminal-session.test.ts src/lib/window-close.test.ts src/commands/app-commands.test.ts`
Expected: FAIL.

- [ ] **Step 2: Implement log intent and warning handling**

- Add `logIntent: boolean | null` to `WorkspaceTab`; add `setLogIntent`.
- Set `logIntent: null` in `mountBridge` `addTab`.
- In `connectWithTrust`, read the tab and add `logOverride` only when `logIntent !== null`.
- Handle `sessionLogWarning` before `closed`; call `notify("warning", "会话日志", message)` and return.
- Update all `WorkspaceTab` test fixtures with `logIntent: null`.

- [ ] **Step 3: Implement exit flush**

In `window-close.ts`:

- Add `flushLogs?: () => Promise<void>`.
- Intercept when `hasLiveTerminal(tabs)` (regardless of `confirmClose`).
- If `shouldConfirmWindowClose`, prompt; cancel keeps the window open.
- Before `dispose`/`destroy`, `await flushLogs()` best-effort; report failure and continue.

In `main.ts`, pass:
```ts
flushLogs: () => api.stopAllSessionLogs(),
```

- [ ] **Step 4: Wire the dialog, topbar and palette**

In `main.ts`:

- Create `SessionLogDialog` with a `tabs` adapter over `WORKSPACE`:
  ```ts
  activeTab: () => {
    const ws = workspaceStore.snapshot();
    if (ws.activeTabId === HOME_TAB_ID) return null;
    const tab = workspaceStore.tabForId(ws.activeTabId);
    return tab ? { tabId: tab.id, sessionId: tab.sessionId, title: tab.title, status: tab.status, terminalId: tab.terminalId } : null;
  },
  subscribe: (listener) => workspaceStore.subscribe(listener),
  onLogIntent: (tabId, enabled) => workspaceStore.setLogIntent(tabId, enabled),
  onError: (message) => showToast("error", "会话日志", message),
  ```
- `topbarActions: [snippetPopover.button, sessionLogDialog.button, transferPopover.button]`.
- `root.append` no dialog element needed (dialog mounts on open), but call `dispose` on unload if needed.
- Add `openSessionLog: () => sessionLogDialog.open()` to palette actions and `open-session-log` command to `buildAppCommands` under the active tab group.

- [ ] **Step 5: Update session editor copy**

Change:
- `"启用会话日志"` hint to `连接成功后自动记录终端输出；可在会话日志弹框暂停或继续。`
- The terminal tab inline note to mention session logs, not “M4 提供”。

- [ ] **Step 6: Update the roadmap**

Mark session logs delivered, update the frontend test count after full gates, and note the opt-in default.

- [ ] **Step 7: Run all gates**

```bash
npm test -- --run
npm run build
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
```

Expected: PASS; new tests increase the frontend/Rust counts.

- [ ] **Step 8: Commit**

```bash
git add src/main.ts src/workspace/store.ts src/terminal/terminal-session.ts src/terminal/terminal-session.test.ts src/lib/window-close.ts src/lib/window-close.test.ts src/views/session-editor.ts src/commands/app-commands.ts src/commands/app-commands.test.ts src/workspace/workspace.ts docs/ROADMAP.md
git commit -m "feat(ui): wire session logs into the workspace"
```
