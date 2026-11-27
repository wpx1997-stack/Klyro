# M6 打包、日志与跨平台交付 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 QuickShell 0.2.0 做成可安装、可诊断、可验收的 Windows 桌面应用，完成 release 性能验收和 macOS 静态准备。

**Architecture:** 版本以 `tauri.conf.json` 为事实源并由脚本校验三处一致；Windows 用平台配置文件生成 NSIS/MSI，脚本额外生成便携 zip；应用日志用 `tauri-plugin-log` 写入独立目录并按 5 MB × 5 轮转，前端未捕获错误通过命令写入同一日志；SFTP 列表改为固定行高虚拟滚动以满足 5000 项首屏目标；release 性能用 CDP、PowerShell 和 Rust 侧计数测量。

**Tech Stack:** Rust、Tauri 2、tauri-plugin-log 2、TypeScript、Vite 8、Vitest、xterm.js、Gitee Go、NSIS/MSI、PowerShell。

**Spec:** `docs/superpowers/specs/2026-11-27-m6-packaging-design.md`

## Global Constraints

- 版本统一为 `0.2.0`：`package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml`；`check-versions.mjs` 不一致必须失败。
- 用户可见文案全中文；样式只用 `--qs-*` 语义 token；不得修改 `prototype/`。
- 日志不得包含密码、口令、代理密码、私钥内容、认证报文、终端输入、文件内容；不得引入遥测或远程上报。
- Windows 主推 NSIS 当前用户安装（不触发 UAC）；MSI 按机器安装；便携 zip 仍依赖系统 WebView2。
- 不签名发布 0.2.0；SmartScreen/Gatekeeper 提示按文档说明，不隐藏。
- 0.2.0 不做自动更新、不做 SSH Agent/2FA、不做 macOS 实机验收声明。
- 性能数据必须来自 release 构建和真实 WebView2；jsdom/debug 数据只能作为对照，不能混入验收结论。
- 保持既有前端测试、`tsc --noEmit`、样式检查、生产构建、`cargo test --workspace`、`cargo fmt`、`cargo clippy -D warnings` 通过。
- 每个任务单独提交；最终独立审查通过后再推送 `origin/master`。

## Review Focus

- 三个版本文件和两个 lockfile 必须一致；徽标、关于页、退出确认不再出现 `M2`；Vite 注入版本与后端 `CARGO_PKG_VERSION` 一致。
- `log_frontend` 必须限长、清洗控制字符、级别白名单；任何日志路径都不能写出秘密。
- 虚拟滚动不能丢行、丢选中、破坏键盘导航/ARIA/过滤；jsdom 无高度时要有确定性回退；5000 项 DOM 行数必须远小于 5000。
- NSIS 不能意外要求管理员；MSI 语义必须清楚；升级必须保持 `com.quickshell.desktop` 和已有数据；便携 zip 不能宣称“无痕”。
- 性能结论必须写清构建类型、机器、进程口径和原始数据；不达标不能藏。
- macOS 未实机跑过就不能标“已支持”。

---

### Task 1: 版本校验、0.2.0 与品牌文案

**Files:**
- Create: `scripts/check-versions.mjs`
- Modify: `package.json`
- Modify: `package-lock.json`（由 npm 生成）
- Modify: `src-tauri/Cargo.toml`
- Modify: `src-tauri/Cargo.lock`（由 cargo 生成）
- Modify: `src-tauri/tauri.conf.json`
- Modify: `vite.config.ts`
- Modify: `src/vite-env.d.ts`
- Modify: `src/app.ts`
- Modify: `src/views/settings-dialog.ts`
- Modify: `src/lib/window-close.ts`
- Modify: `src/app.test.ts`（如断言徽标）
- Modify: `src/lib/window-close.test.ts`（如断言退出文案）

**Interfaces:**
- Produces `node scripts/check-versions.mjs`：读取三个文件，版本不一致或不是 `0.2.0` 时非零退出。
- Produces Vite 全局 `__APP_VERSION__: string`，来源为 `src-tauri/tauri.conf.json` 的 `version`。

- [ ] **Step 1: Write the version check script**

```js
// scripts/check-versions.mjs
import { readFileSync } from "node:fs";

const packageJson = JSON.parse(readFileSync("package.json", "utf8"));
const tauri = JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8"));
const cargo = readFileSync("src-tauri/Cargo.toml", "utf8");
const cargoVersion = cargo.match(/^version = "([^"]+)"/m)?.[1];

// tauri.conf.json is the single source of truth for the shipped version.
const expected = tauri.version;
const versions = {
  "package.json": packageJson.version,
  "src-tauri/tauri.conf.json": tauri.version,
  "src-tauri/Cargo.toml": cargoVersion,
};

if (!expected) {
  console.error("src-tauri/tauri.conf.json has no version");
  process.exit(1);
}
const mismatched = Object.entries(versions).filter(([, v]) => v !== expected);
if (mismatched.length > 0) {
  console.error(`Version mismatch (expected ${expected}):`, versions);
  process.exit(1);
}
console.log(`versions ok: ${expected}`);
```

- [ ] **Step 2: Verify mismatch detection against the current tree**

Run: `node scripts/check-versions.mjs`
Expected: PASS — 当前三处都是 `0.1.0` 且彼此一致。

再临时把 `package.json` 改成 `0.0.0` 运行一次，确认脚本非零退出，然后改回。真正的版本统一在下一步。

- [ ] **Step 3: Bump the three versions**

- `package.json` → `"version": "0.2.0"`
- `src-tauri/tauri.conf.json` → `"version": "0.2.0"`
- `src-tauri/Cargo.toml` → `version = "0.2.0"`

Run:

```powershell
npm install --package-lock-only
cargo check -p quickshell
```

Expected: lockfiles updated, `node scripts/check-versions.mjs` PASS.

- [ ] **Step 4: Inject the version into Vite**

In `vite.config.ts` read `src-tauri/tauri.conf.json` with `node:fs` and add:

```ts
define: {
  __APP_VERSION__: JSON.stringify(tauriConfig.version),
}
```

In `src/vite-env.d.ts`:

```ts
declare const __APP_VERSION__: string;
```

- [ ] **Step 5: Replace the visible milestone strings**

- `src/app.ts`：badge 文本从 `M2` 改为 `v${__APP_VERSION__}`；顶栏 `Ctrl K` 保持不变（Task 10 处理平台差异）。
- `src/views/settings-dialog.ts`: 关于页副标题 `本地优先的 SSH 客户端 · M2` → `本地优先的 SSH 客户端`。
- `src/lib/window-close.ts`: 退出确认详情 → `退出后所有终端连接将断开，未保存的终端状态不会保留。`

- [ ] **Step 6: Update tests and run**

- 徽标断言改为正则 `/^v\d+\.\d+\.\d+$/`。
- 退出确认断言匹配新文案。
- 运行：

```powershell
npx vitest run src/app.test.ts src/lib/window-close.test.ts src/views/settings-dialog.test.ts
npx tsc --noEmit
node scripts/check-versions.mjs
```

Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add package.json package-lock.json src-tauri/Cargo.toml src-tauri/Cargo.lock src-tauri/tauri.conf.json vite.config.ts src/vite-env.d.ts src/app.ts src/views/settings-dialog.ts src/lib/window-close.ts src/app.test.ts src/lib/window-close.test.ts
git commit -m "chore(release): unify version 0.2.0 and remove M2 branding"
```

---

### Task 2: 应用日志基础设施

**Files:**
- Modify: `src-tauri/Cargo.toml`
- Create: `src-tauri/src/logging.rs`
- Modify: `src-tauri/src/lib.rs`
- Modify: `src-tauri/src/state.rs`
- Create: `src-tauri/src/commands/app_logs.rs`
- Modify: `src-tauri/src/commands/mod.rs`
- Modify: `src-tauri/src/dto.rs`
- Modify: `src-tauri/src/commands/settings.rs`
- Modify: `src-tauri/src/commands/session_logs.rs`（导出 `open_folder` 供复用）

**Interfaces:**
- Produces:

```rust
// logging.rs
pub fn parse_log_level(value: Option<&str>) -> log::LevelFilter;
pub fn log_level_from_env() -> log::LevelFilter;
pub fn sanitize_log_field(input: &str, max_bytes: usize) -> String;
```

- Produces commands:

```text
log_frontend(level: String, message: String, context: Option<String>) -> Result<(), CommandError>
open_app_logs_folder(state) -> Result<(), CommandError>
```

- `AppInfoDto` 增加 `app_log_dir: String`；`AppPaths` 增加 `app_log_dir: PathBuf`。

- [ ] **Step 1: Write failing tests**

In `logging.rs` tests:

```rust
#[test]
fn sanitize_strips_control_characters_and_caps_length() {
    let value = sanitize_log_field("a\u{0}b\nc\u{1b}[31m", 8);
    assert!(!value.contains('\u{0}'));
    assert!(!value.contains('\u{1b}'));
    assert!(value.len() <= 8);
}

#[test]
fn log_level_parsing_is_whitelisted_and_defaults_to_info() {
    assert_eq!(parse_log_level(Some("debug")), log::LevelFilter::Debug);
    assert_eq!(parse_log_level(Some("error")), log::LevelFilter::Error);
    assert_eq!(parse_log_level(Some("verbose")), log::LevelFilter::Info);
    assert_eq!(parse_log_level(None), log::LevelFilter::Info);
}
```

`log_level_from_env()` 只负责读取 `QS_LOG` 并调用纯函数 `parse_log_level`，避免测试里修改进程环境（Rust 2024 下 `set_var` 是 unsafe 且并发不安全）。

- [ ] **Step 2: Run tests to verify they fail**

Run: `cargo test -p quickshell logging::tests`
Expected: FAIL — module missing.

- [ ] **Step 3: Add dependencies and plugin**

`src-tauri/Cargo.toml`:

```toml
log = "0.4"
tauri-plugin-log = "2"
```

`src-tauri/src/lib.rs` builder:

```rust
.plugin(
    tauri_plugin_log::Builder::new()
        .target(tauri_plugin_log::Target::new(
            tauri_plugin_log::TargetKind::LogDir {
                file_name: Some("quickshell".to_string()),
            },
        ))
        .max_file_size(5 * 1024 * 1024)
        .rotation_strategy(tauri_plugin_log::RotationStrategy::KeepSome(5))
        .level(logging::log_level_from_env())
        .build(),
)
```

- [ ] **Step 4: Add `app_log_dir` and startup diagnostics**

- `resolve_paths` 增加 `app.path().app_log_dir()`，创建目录，写入 `AppPaths.app_log_dir`。同步更新 `services/connection.rs`、`services/terminal.rs`、`commands/connection.rs`、`commands/terminal.rs`、`commands/sftp.rs` 中的全部 `AppPaths` 测试字面量。
- `AppInfoDto` 增加 `app_log_dir`；`get_app_info` 返回它。
- `setup` 中记录：

```rust
log::info!(
    "QuickShell {} starting on {}-{}; app_data={}; logs={}; app_logs={}",
    env!("CARGO_PKG_VERSION"),
    std::env::consts::OS,
    std::env::consts::ARCH,
    paths.app_data.display(),
    paths.logs.display(),
    paths.app_log_dir.display(),
);
```

- 安装 panic hook：`log::error!("panic: {info}")` 后调用原 hook。
- 数据库打开成功后记录 schema 版本。

- [ ] **Step 5: Add `log_frontend` and `open_app_logs_folder`**

- `log_frontend`：级别白名单 `trace|debug|info|warn|error`，非法值用 `info`；`message` 经 `sanitize_log_field(.., 4096)`；`context` 经 `sanitize_log_field(.., 2048)`；只写日志。
- `open_app_logs_folder`：复用 `session_logs::open_folder`（改为 `pub(crate)` 或移到 `src-tauri/src/util.rs`），打开 `state.paths.app_log_dir`。
- 在 `lib.rs` 注册两个命令；在 About 面板增加“打开日志目录”按钮，路径显示使用 `appInfo.appLogDir`。

- [ ] **Step 6: Run tests and gates**

```powershell
cargo test -p quickshell logging::tests
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
npx vitest run src/views/settings-dialog.test.ts
npx tsc --noEmit
```

Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add src-tauri src/views/settings-dialog.ts src/ipc
git commit -m "feat(logging): add rotating application logs and frontend log command"
```

---

### Task 3: 关键路径日志、终端吞吐计数与前端错误兜底

**Files:**
- Modify: `src-tauri/src/services/terminal.rs`
- Modify: `src-tauri/src/services/connection.rs`
- Modify: `src-tauri/src/services/forwards.rs`
- Modify: `src-tauri/src/sftp/manager.rs`
- Modify: `src-tauri/src/sftp/worker.rs`
- Modify: `src-tauri/src/commands/sessions.rs`
- Modify: `src-tauri/src/terminal/manager.rs`
- Create: `src/lib/app-log.ts`
- Create: `src/lib/app-log.test.ts`
- Modify: `src/ipc/commands.ts`
- Modify: `src/ipc/types.ts`
- Modify: `src/ipc/errors.ts`
- Create: `src/ipc/errors.test.ts`
- Modify: `src/main.ts`

**Interfaces:**
- Produces:

```ts
// src/lib/app-log.ts
export type AppLogLevel = "trace" | "debug" | "info" | "warn" | "error";
export function logFrontend(level: AppLogLevel, message: string, context?: unknown): void;
export function installGlobalErrorLogging(
  logger: typeof logFrontend = logFrontend,
): void;
```

- `AppApi` 增加 `logFrontend(level, message, context?)`。

- [ ] **Step 1: Write failing frontend tests**

```ts
it("maps unknown errors to a localized fallback", () => {
  const error = toIpcError(new TypeError("boom"));
  expect(error.code).toBe("internal");
  expect(error.message).toBe("发生未知错误，请查看应用日志");
});

it("logs global errors once with a sanitized message", () => {
  const calls: unknown[] = [];
  installGlobalErrorLogging({ logFrontend: (...args) => calls.push(args) });
  window.dispatchEvent(new ErrorEvent("error", { message: "x".repeat(5000) }));
  expect(calls).toHaveLength(1);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/ipc/errors.test.ts src/lib/app-log.test.ts`
Expected: FAIL — modules/functions missing.

- [ ] **Step 3: Implement frontend logging and fallback**

- `logFrontend` 调用 IPC，失败时静默（避免日志失败引发二次异常）。
- `installGlobalErrorLogging` 监听 `window.error` 和 `unhandledrejection`，截断消息，安装一次。
- `toIpcError` 的非 `CommandError` 分支改为中文兜底；原始 `message` 不作为用户文案，保留在 `details` 供诊断/日志使用（不得包含秘密）。
- `main.ts` 启动时调用一次 `installGlobalErrorLogging()`。

- [ ] **Step 4: Add Rust log points**

- `services/terminal.rs`：连接开始/成功/失败（会话 id、host:port、耗时、错误码）；阅读器结束原因。
- `services/connection.rs`：连接测试成功/失败。
- `services/forwards.rs`：规则 `starting/running/error/stopped` 迁移。
- `sftp/manager.rs` / `worker.rs`：传输任务创建、完成、取消、失败（文件数、字节数、耗时）。
- `commands/sessions.rs`：创建/更新/删除（id、动作、是否涉及秘密变更布尔值）。
- 所有日志只使用非秘密字段。

- [ ] **Step 5: Add terminal throughput counters**

In `src-tauri/src/terminal/manager.rs`，为每个终端维护：

```rust
struct OutputStats {
    bytes: u64,
    first_output: Option<Instant>,
    last_output: Option<Instant>,
}
```

在输出批处理处累加；终端移除时：

```rust
log::info!(
    "terminal {} closed: reason={:?}, bytes={}, duration_ms={}, avg_kib_s={}",
    terminal_id, reason, stats.bytes, duration_ms, avg_kib_s
);
```

无输出时 `avg_kib_s = 0`，不除零。

- [ ] **Step 6: Run tests and gates**

```powershell
npx vitest run src/ipc/errors.test.ts src/lib/app-log.test.ts src/views/settings-dialog.test.ts
npx tsc --noEmit
cargo test -p quickshell
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
```

Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add src src-tauri
git commit -m "feat(logging): instrument connection, terminal, sftp and forward paths"
```

---

### Task 4: 前端 bundle 拆分

**Files:**
- Modify: `vite.config.ts`

**Interfaces:**
- No runtime interface changes; build output gains an `xterm` vendor chunk.

- [ ] **Step 1: Capture the current warning**

Run: `npm run build`
Expected: 出现 xterm 相关的 >500 kB chunk 警告；记录入口 chunk 大小。

- [ ] **Step 2: Add vendor chunking**

Vite 8 若使用 Rolldown：

```ts
build: {
  rollupOptions: {
    output: {
      advancedChunks: {
        groups: [{ name: "xterm", test: /[\\/]node_modules[\\/]@xterm[\\/]/ }],
      },
    },
  },
},
```

若当前构建仍接受 `manualChunks`：

```ts
manualChunks: {
  xterm: [
    "@xterm/xterm",
    "@xterm/addon-fit",
    "@xterm/addon-search",
    "@xterm/addon-unicode11",
    "@xterm/addon-webgl",
  ],
}
```

以 `vite build` 实际通过为准，不提高 `chunkSizeWarningLimit` 掩盖警告。

- [ ] **Step 3: Verify build and tests**

```powershell
npm run build
npx vitest run src/terminal
```

Expected: 构建成功，无 >500 kB 警告，终端测试通过；记录新的 chunk 大小。

- [ ] **Step 4: Commit**

```bash
git add vite.config.ts
git commit -m "perf(build): split xterm into its own chunk"
```

---

### Task 5: SFTP 列表虚拟滚动

**Files:**
- Modify: `src/sftp/panel.ts`
- Modify: `src/styles/views/sftp.css`
- Create: `src/sftp/virtual-window.ts`
- Create: `src/sftp/virtual-window.test.ts`
- Modify: `src/sftp/panel.test.ts`
- Modify: `src/sftp/perf-5000.test.ts`

**Interfaces:**
- Produces:

```ts
export const SFTP_ROW_HEIGHT = 23;
export const SFTP_OVERSCAN = 8;

export interface RowWindow {
  start: number;
  end: number;
}

export function rowWindow(
  scrollTop: number,
  viewport: number,
  count: number,
  rowHeight?: number,
  overscan?: number,
): RowWindow;
```

- [ ] **Step 1: Write failing window tests**

```ts
it("computes an overscanned window clamped to the list", () => {
  expect(rowWindow(0, 230, 5000)).toEqual({ start: 0, end: 18 });
  expect(rowWindow(2300, 230, 5000).start).toBe(92);
  expect(rowWindow(5000 * 23, 230, 5000).end).toBe(5000);
});

it("renders only a small slice of 5000 rows", async () => {
  // mount panel with 5000 entries, open /big
  expect(document.querySelectorAll(".qs-sftp-row").length).toBeLessThan(100);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/sftp/virtual-window.test.ts src/sftp/panel.test.ts`
Expected: FAIL — module missing; 5000 rows currently rendered.

- [ ] **Step 3: Implement the window renderer**

- 保持 `.qs-sftp-list` 为滚动容器；每次渲染：

```ts
const viewport = this.list.clientHeight || 600; // jsdom 回退
const { start, end } = rowWindow(
  this.list.scrollTop,
  viewport,
  entries.length,
);
this.list.style.paddingTop = `${start * SFTP_ROW_HEIGHT}px`;
this.list.style.paddingBottom = `${(entries.length - end) * SFTP_ROW_HEIGHT}px`;
this.list.replaceChildren(...entries.slice(start, end).map((entry, i) => this.createRow(entry, start + i)));
```

- 滚动监听用 `requestAnimationFrame` 合并；窗口范围不变时只更新选中态。
- 过滤、刷新、目录切换：`scrollTop = 0` 后重渲染。
- `renderedRowKey` 改为窗口键 + 行键；同窗口内选中变化只切 class 和 `aria-selected`。
- 行元素补 `aria-setsize={entries.length}`、`aria-posinset={index + 1}`。

- [ ] **Step 4: Preserve keyboard and selection**

- 上下/Home/End/PageUp/PageDown 先更新选中索引，再确保该索引落在窗口内：

```ts
this.list.scrollTop = index * SFTP_ROW_HEIGHT; // 必要时按视口居中
this.renderList(state);
```

- `aria-activedescendant` 只在选中行已渲染时设置；未渲染时先滚入窗口。
- 双击、右键、拖拽逻辑继续使用 `entry.path`，不依赖行是否长期存在。

- [ ] **Step 5: Fix row height in CSS**

```css
.qs-sftp-row {
  height: 23px;
  min-height: 23px;
  box-sizing: border-box;
}
```

确认 `min-height: 23px` 不会因字体/密度被撑高；若其他密度下有不同行高，统一取固定 23 px。

- [ ] **Step 6: Update tests and benchmark**

- `perf-5000.test.ts` 断言 `rows < 100`，记录新的首屏耗时。
- 新增滚动测试：设置 `scrollTop` 并触发 `scroll`，等待 rAF，断言窗口变化、选中项仍可定位。
- 新增过滤测试：过滤到 1 项后只渲染 1 行；清空过滤回到窗口顶部。

Run:

```powershell
npx vitest run src/sftp
$env:QS_PERF="1"; npx vitest run src/sftp/perf-5000.test.ts --reporter=verbose
npx tsc --noEmit
npm run check:styles
```

Expected: PASS；5000 项首屏数据显著低于旧的 418–468 ms。

- [ ] **Step 7: Commit**

```bash
git add src/sftp src/styles/views/sftp.css
git commit -m "perf(sftp): virtualize the 5000-entry file list"
```

---

### Task 6: 性能标记与测量脚本

**Files:**
- Modify: `src/main.ts`
- Modify: `src/sftp/panel.ts`
- Create: `tools/perf/cdp.mjs`
- Create: `tools/perf/startup.mjs`
- Create: `tools/perf/marks.mjs`
- Create: `tools/perf/memory.ps1`
- Modify: `tools/test-ssh/README.md`

**Interfaces:**
- Produces performance entries:
  - `qs:boot:interactive`（首屏可交互）
  - `qs:sftp:first-render`（measure，从打开目录到首批行渲染）
- Produces scripts:
  - `node tools/perf/startup.mjs <exe> [--runs 5]`
  - `node tools/perf/marks.mjs [--port 9223]`
  - `powershell -File tools/perf/memory.ps1 -ProcessName QuickShell`

- [ ] **Step 1: Add marks**

- `main.ts` 在首屏渲染和初始数据加载完成后调用：

```ts
performance.mark("qs:boot:interactive");
```

- `SftpPanel.open` 记录 `const start = performance.now()`；首次成功渲染后：

```ts
performance.measure("qs:sftp:first-render", { start, end: performance.now() });
```

只在该次 open 的首次渲染记录一次；失败/重试不重复。

- [ ] **Step 2: Implement CDP helper**

`tools/perf/cdp.mjs`：

- 读取 `http://127.0.0.1:<port>/json/list`，选 `type === "page"` 的目标；
- 用 Node 全局 `WebSocket` 连接 `webSocketDebuggerUrl`；
- 提供 `evaluate(expression)` 和 `close()`；
- 不引入新依赖。

- [ ] **Step 3: Implement startup measurement**

`startup.mjs`：

1. 记录 `Date.now()`，`Start-Process` 等价启动 exe，环境变量：

```text
WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9223
```

2. 轮询 CDP 直到页面可用；执行：

```js
(() => {
  const e = performance.getEntriesByName("qs:boot:interactive")[0];
  return e ? performance.timeOrigin + e.startTime : null;
})()
```

3. 端到端 = 页面返回的结束时刻 − 启动前墙钟；重复 5 次，输出中位数和范围 JSON。
4. 结束时关闭进程；只在测量期间使用远程调试端口。

- [ ] **Step 4: Implement marks and memory scripts**

- `marks.mjs` 打印所有 `performance.getEntriesByType("measure")`，用于读取 `qs:sftp:first-render`。
- `memory.ps1`：

```powershell
param([string]$ProcessName = "QuickShell")
$main = Get-Process $ProcessName -ErrorAction SilentlyContinue
$webview = Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" |
  Where-Object { $_.CommandLine -like "*com.quickshell.desktop*EBWebView*" }
# 输出主进程工作集、WebView2 合计、总计（MB）
```

- [ ] **Step 5: Add fixture instructions**

在 `tools/test-ssh/README.md` 增加：

```bash
mkdir -p /tmp/qs-5000
cd /tmp/qs-5000
for i in $(seq 1 5000); do : > "file-$i.txt"; done
```

以及 120 个文件 + 1 个 150 MB 文件的生成命令。

- [ ] **Step 6: Smoke-test scripts on a build**

Run:

```powershell
npm run tauri build -- --no-bundle
node tools/perf/startup.mjs src-tauri/target/release/QuickShell.exe --runs 1
```

Expected: 输出启动耗时 JSON；`qs:sftp:first-render` 可在打开目录后读到。

- [ ] **Step 7: Commit**

```bash
git add src/main.ts src/sftp/panel.ts tools
git commit -m "chore(perf): add release measurement marks and scripts"
```

---

### Task 7: Windows 打包配置与脚本

**Files:**
- Modify: `src-tauri/tauri.conf.json`
- Create: `src-tauri/tauri.windows.conf.json`
- Create: `scripts/package-windows.ps1`
- Create: `scripts/verify-artifacts.ps1`

**Interfaces:**
- Produces `dist/0.2.0/QuickShell_0.2.0_x64-setup.exe`、`QuickShell_0.2.0_x64_en-US.msi`、`QuickShell_0.2.0_portable_x64.zip`、`SHA256SUMS.txt`。

- [ ] **Step 1: Add bundle metadata**

`src-tauri/tauri.conf.json` 按设计 §5.2 增加 `publisher`、`copyright`、`category`、`shortDescription`、`longDescription`，保留 `targets: "all"`。

- [ ] **Step 2: Add the Windows platform config**

`src-tauri/tauri.windows.conf.json` 按设计 §5.2 设置：

- `targets: ["nsis", "msi"]`
- `webviewInstallMode: { "type": "downloadBootstrapper" }`
- NSIS `installMode: "currentUser"`、中文/英文语言、关闭语言选择器
- WiX `language: ["zh-CN", "en-US"]`

- [ ] **Step 3: Add the packaging script**

`scripts/package-windows.ps1` 参数：`-SkipGates`、`-OutputDir dist/0.2.0`。步骤：

1. `node scripts/check-versions.mjs`；
2. 未跳过门禁时运行前端与 Rust 全量门禁；
3. `npm run tauri build`；
4. 从 `src-tauri/target/release/bundle/nsis/*.exe`、`bundle/msi/*.msi` 复制产物；
5. 从 `src-tauri/target/release/*.exe` 取主程序，生成 zip：

```powershell
Compress-Archive -Path $exe, $portableReadme -DestinationPath $zip
```

6. 调用 `scripts/verify-artifacts.ps1`；
7. 打印产物清单和总大小。

`便携版说明.txt` 内容必须写明：依赖 WebView2、数据在 `%APPDATA%\com.quickshell.desktop`、无自动更新、未签名。

- [ ] **Step 4: Add artifact verification**

`scripts/verify-artifacts.ps1`：

- 断言三个产物存在且非空；
- 文件名包含 `0.2.0`；
- 计算 SHA256 写入 `SHA256SUMS.txt`；
- 检查 zip 内含主 exe 和说明文件。

- [ ] **Step 5: Build and verify**

```powershell
powershell -File scripts/package-windows.ps1
Get-ChildItem dist/0.2.0
Get-Content dist/0.2.0/SHA256SUMS.txt
```

Expected: NSIS、MSI、zip、校验和齐全；构建无错误；记录产物大小。

- [ ] **Step 6: Commit**

```bash
git add src-tauri/tauri.conf.json src-tauri/tauri.windows.conf.json scripts
git commit -m "build(windows): add NSIS, MSI and portable zip packaging"
```

---

### Task 8: 干净机安装、升级与卸载验收

**Files:**
- Modify: `docs/ROADMAP.md`（M6 验收记录）
- Modify: `docs/PERF_NOTES.md`（安装包大小/安装耗时可选）

**Interfaces:**
- No code interfaces.

- [ ] **Step 1: Prepare the clean VM**

- 干净 Windows 11 x64 VM，未安装 QuickShell；
- 卸载预装 WebView2（如存在），确认 `msedgewebview2.exe` 不存在；
- 确认能联网（下载 WebView2 bootstrapper）并能访问测试 SSH 服务器。

- [ ] **Step 2: NSIS install/launch/uninstall**

按设计 §5.5 第 1–3 项执行，记录：

- SmartScreen 提示与继续步骤；
- 安装路径、快捷方式、安装耗时；
- 新建密码会话、重启后数据仍在；
- 卸载后 app-data 和 Credential Manager 条目是否保留。

- [ ] **Step 3: Upgrade test**

```powershell
# 生成 0.1.0 安装包（不覆盖仓库版本文件）
New-Item -ItemType Directory -Force dist | Out-Null
'{"version":"0.1.0"}' | Set-Content -Encoding ascii dist/version-0.1.0.json
npm run tauri build -- --config dist/version-0.1.0.json
```

- 安装 0.1.0 → 新建会话 → 安装 0.2.0 → 确认会话、分组、凭据仍在。
- 记录升级是否保留快捷方式和安装路径。

- [ ] **Step 4: MSI and portable zip**

- MSI 安装/卸载，确认需要管理员；
- 便携 zip 解压运行，确认无安装项、数据目录与安装版一致；
- 卸载 WebView2 后安装 NSIS，确认 bootstrapper 自动安装运行时。

- [ ] **Step 5: Record results**

在 `docs/ROADMAP.md` M6 段写明：日期、VM/系统版本、安装包大小、通过项、未通过项、降级说明。未执行的项目标“未验收”，不得写“通过”。

- [ ] **Step 6: Commit**

```bash
git add docs/ROADMAP.md docs/PERF_NOTES.md
git commit -m "docs(release): record clean-machine install and upgrade acceptance"
```

---

### Task 9: Release 性能验收

**Files:**
- Modify: `docs/PERF_NOTES.md`
- Modify: `docs/ROADMAP.md`
- Modify: `docs/SPEC.md`（仅当决定修订内存目标时）

**Interfaces:**
- No code interfaces; consumes Task 6 scripts and Task 7 artifacts.

- [ ] **Step 1: Start the test environment**

- 按 `tools/test-ssh/README.md` 启动 WSL sshd；
- 生成 `/tmp/qs-5000`、120 个小文件和 1 个 150 MB 文件；
- 记录机器、Windows、WebView2 版本、构建 commit。

- [ ] **Step 2: Measure startup**

```powershell
node tools/perf/startup.mjs dist/0.2.0/QuickShell_0.2.0_x64-setup.exe --runs 5
```

（实际传入安装后的 exe 路径。）记录 5 次和中位数，与 SPEC ≤ 1 s 对比。

- [ ] **Step 3: Measure memory**

- 打开 10 个会话，空闲 60 秒；
- 运行 `tools/perf/memory.ps1`；
- 记录主进程、WebView2 合计、总计；再测空载基线，给出增量；
- 若总量 > 250 MB，按设计 §4.3 给出进程拆分和结论。

- [ ] **Step 4: Measure terminal throughput**

- 单终端执行 `dd if=/dev/zero bs=1M count=10 | base64`；
- 流式期间输入 `touch` 验证不冻结；
- 关闭标签，读取日志中的字节数/首末时间；
- 3 次取中位数，与 10 MB/s 目标对比。

- [ ] **Step 5: Measure SFTP 5000 and transfers**

- 打开 `/tmp/qs-5000`，读取 `qs:sftp:first-render`，记录 DOM 行数；
- 上传 120 个文件、下载 120 个文件，各 3 次，记录 MB/s 和总耗时；
- 记录传输取消行为（取消后已传文件保留、临时文件清理）。

- [ ] **Step 6: Write results and decisions**

- 在 `docs/PERF_NOTES.md` 新增 “M6 · release 构建” 段，包含完整表格和环境；
- 明确区分“达标 / 未达标 / 未测”；
- 若内存目标不达标，写清是修订 SPEC 还是后续优化，并在 `docs/ROADMAP.md` 记录决定；
- 不在正文删除旧的 debug/jsdom 数据，保留对照。

- [ ] **Step 7: Commit**

```bash
git add docs/PERF_NOTES.md docs/ROADMAP.md docs/SPEC.md
git commit -m "docs(perf): record 0.2.0 release acceptance results"
```

---

### Task 10: macOS 配置、快捷键文案与 smoke 清单

**Files:**
- Create: `src-tauri/tauri.macos.conf.json`
- Modify: `src/styles/tokens.css`
- Modify: `src/app.ts`
- Modify: `src/views/settings-dialog.ts`
- Modify: `src/sftp/editor.ts`
- Modify: `src/app.test.ts`（快捷键文案断言）
- Modify: `src/views/shortcuts-section.test.ts`（如受影响）
- Modify: `src/sftp/editor.test.ts`
- Create: `scripts/build-macos.sh`
- Modify: `docs/ROADMAP.md`
- Modify: `docs/ARCHITECTURE.md`

**Interfaces:**
- No new runtime interfaces; user-visible shortcut labels become platform-aware.

- [ ] **Step 1: Add macOS platform config**

`src-tauri/tauri.macos.conf.json`：

```json
{
  "bundle": {
    "targets": ["app", "dmg"],
    "macOS": {
      "minimumSystemVersion": "12.0"
    }
  }
}
```

不添加 `signingIdentity`、entitlements 或 sandbox 配置。

- [ ] **Step 2: Fix font fallbacks**

`src/styles/tokens.css` 的 mono 栈补 `Menlo`、`Monaco`，保持现有顺序不破坏 Windows：

```css
--qs-font-mono: "Cascadia Code", "JetBrains Mono", "SFMono-Regular", "SF Mono",
  Menlo, Monaco, Consolas, "Liberation Mono", monospace;
```

- [ ] **Step 3: Replace hardcoded Ctrl labels**

- `src/app.ts`：`["Ctrl K"]` → `[formatChord("Mod+K")]`（导入 `formatChord`）。
- `src/views/settings-dialog.ts`：说明改为平台感知；`Ctrl+V` → `formatChord("Mod+V")`，`Ctrl+C / Ctrl+D / Ctrl+Z` 保持字面量。
- `src/sftp/editor.ts`：`"Ctrl+S 保存"` → `` `${formatChord("Mod+S")} 保存` ``。
- 测试在非 mac 环境仍期望 `Ctrl+...`；新增 mac 参数用例断言 `⌘`。

- [ ] **Step 4: Verify keyring features**

Run: `cargo tree -p quickshell -e features | Select-String keyring`
Expected: 默认特性包含平台原生后端。若不包含 macOS，改为：

```toml
keyring = { version = "4", features = ["apple-native", "windows-native"] }
```

并在 Windows 上重新跑 `cargo test --workspace`。

- [ ] **Step 5: Add macOS build script and checklist**

`scripts/build-macos.sh`：

```bash
#!/usr/bin/env bash
set -euo pipefail
npm ci
npm run build
npm run tauri build -- --target aarch64-apple-darwin
```

在设计文档 §9.3 的 smoke 清单基础上，在 `docs/ROADMAP.md` M6 段写明“macOS 配置已准备，未实机验收”；`docs/ARCHITECTURE.md` 记录 macOS 目标、Keychain 和窗口 chrome no-op。

- [ ] **Step 6: Run gates**

```powershell
npx vitest run src/app.test.ts src/sftp/editor.test.ts src/views/shortcuts-section.test.ts
npx tsc --noEmit
npm run check:styles
cargo test --workspace
```

Expected: PASS. 不声称 macOS 构建通过（本机无法执行）。

- [ ] **Step 7: Commit**

```bash
git add src-tauri/tauri.macos.conf.json src scripts docs
git commit -m "feat(macos): prepare platform config, fonts and shortcut labels"
```

---

### Task 11: CI、文档回写与全量门禁

**Files:**
- Create: `.workflow/ci.yml`
- Modify: `docs/ROADMAP.md`
- Modify: `docs/ARCHITECTURE.md`
- Modify: `docs/SPEC.md`（仅必要处）
- Modify: `docs/PERF_NOTES.md`（如 Task 9 未完成）

**Interfaces:**
- Produces Gitee Go pipeline：前端门禁自动运行；Windows 打包任务手动触发，使用自托管 Windows 主机组。

- [ ] **Step 1: Add the Gitee Go pipeline**

```yaml
name: ci
displayName: QuickShell CI
triggers:
  push:
    branches:
      include:
        - master
  pr:
    branches:
      include:
        - master
stages:
  - stage:
    name: frontend
    displayName: 前端门禁
    trigger: auto
    strategy: fast
    steps:
      - step: build@nodejs
        name: frontend_gates
        displayName: 测试与构建
        nodeVersion: "22"
        commands:
          - npm ci
          - npm test
          - npx tsc --noEmit
          - npm run check:styles
          - npm run build
  - stage:
    name: windows
    displayName: Windows 打包
    trigger: manual
    strategy: fast
    steps:
      - step: shell@agent
        name: package_windows
        displayName: NSIS/MSI/portable
        hostGroupID: quickshell-windows
        script:
          - powershell -ExecutionPolicy Bypass -File scripts/package-windows.ps1
```

说明：Gitee Go 云端镜像以 Linux 为主；Windows 任务依赖自托管主机组 `quickshell-windows`。主机组未配置时该 stage 不可用，发布仍按 `scripts/package-windows.ps1` 在本机执行。首次推送后检查 Gitee 是否正确识别 YAML；若插件字段变化，按 Gitee 当前文档校正。

- [ ] **Step 2: Update documentation**

- `docs/ROADMAP.md` M6：状态、交付项、验收证据、未做项（自动更新、签名、macOS 实机）。
- `docs/ARCHITECTURE.md`：应用日志、版本事实源、打包产物、SFTP 虚拟滚动、macOS 说明。
- `docs/SPEC.md`：仅当内存目标或 macOS 支持声明需要修订时更新，并写明依据。
- 不修改 `prototype/`。

- [ ] **Step 3: Run full gates**

```powershell
npm test
npx tsc --noEmit
npm run check:styles
npm run build
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
node scripts/check-versions.mjs
```

Expected: all PASS；构建无 >500 kB 警告；测试计数记录到最终报告。

- [ ] **Step 4: Independent review**

用全新 general-purpose reviewer 审查自 `823c1cc` 以来的全部改动，重点看 Review Focus。修复所有 Critical/Important，补回归测试，重跑门禁。

- [ ] **Step 5: Commit and push**

```bash
git add .workflow docs
git commit -m "ci: add Gitee Go gates and record M6 delivery"
git status --short
```

只有工作区干净、全量门禁通过、审查完成后才执行：

```bash
git push origin master
```

---

## Self-Review Notes

- Spec coverage：版本/品牌（Task 1）、日志与错误（Task 2–3）、bundle（Task 4）、SFTP 虚拟滚动（Task 5）、性能测量（Task 6/9）、Windows 打包（Task 7–8）、macOS（Task 10）、CI/文档（Task 11）。
- Review Focus 对应测试：版本一致性（Task 1 脚本）、日志脱敏（Task 2 单测）、错误兜底（Task 3 测试）、虚拟滚动（Task 5 测试 + 基准）、打包（Task 7 产物校验）、性能口径（Task 9 文档）。
- 未在计划内强行承诺：内存目标是否修订、签名、macOS 实机结果。三者都要求在验收时用数据或环境状态说话。
