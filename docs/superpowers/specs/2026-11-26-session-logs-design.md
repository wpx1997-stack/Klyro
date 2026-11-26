# QuickShell — 会话日志设计

- 日期：2026-11-26
- 状态：待批准
- 关联：M4 工作区效率功能；后续“终端 + 实时日志分屏”

## 1. 目标

把终端输出按会话录制到本地，并提供查看、导出、删除和录制控制：

- 会话勾选“启用会话日志”后，连接成功自动开始录制。
- 当前标签页可在日志弹框中暂停/继续录制；继续时新建文件。
- 顶部“会话日志”入口打开当前标签页所属会话的日志弹框。
- 弹框列出本会话日志文件，支持预览（末尾内容）、导出纯文本、删除和打开日志目录。
- 每个会话最多保留 10 个文件，单文件上限 20 MB；超限停止并标记截断。
- 日志只保存在本机应用数据目录，不上传、不写入 SQLite。

## 2. 非目标

- 实时日志侧栏/分屏、滚动 tail、日志搜索高亮。
- 记录连接/SFTP/命令事件（原型里的活动日志），只录终端输出。
- 云端同步、日志加密、按行时间戳、可配置保留策略。
- 记录或展示密码、私钥、认证报文。
- 跨平台系统日志目录；v1 以 Windows 为主，路径仍用 Tauri app-data。

## 3. 已确认的决定

- 内容：终端输出录制。
- 控制：自动开始 + 弹框内暂停/继续；继续新建文件。
- 界面：会话日志模态弹框，不做常驻面板。
- 保留：每会话最近 10 个文件，单文件 20 MB。
- 存储：后端 tee 原始字节到文件，目录扫描列表；不新增日志存储表。
- 升级默认：现有会话改为默认关闭，用户主动开启后才自动录制（新增 003 opt-out 迁移）。
- 重连：暂停/继续意图跟随标签页，网络重连后不被会话默认值覆盖。
- 刷盘：写入任务每 500 ms flush；正常关闭窗口前先停止并 flush 活动日志。
- 查看/导出：磁盘保留原始字节，查看和导出时清洗 ANSI/控制字符，输出纯文本。

## 4. 实现方式

**选择 A：后端截流 + 文件目录。**

- 在 Tauri 的终端 reader 任务中旁路输出，异步写文件；写盘不阻塞终端。
- 文件位于 `app_data/logs/<session-id>/`，文件名含时间戳和终端短 id。
- 列表、大小、修改时间直接扫描目录；活动文件由 `SessionLogManager` 标记。
- 不新增日志存储表；会话删除后遗留的日志文件暂不自动清理。
- 仅新增 `003_session_logs_opt_in.sql`，把现有会话的 `log_enabled` 置为 0，避免升级后静默录制。

**未选 B（前端 xterm 缓冲抓取）**：会漏掉视图创建前的输出，重连/刷新不可靠。
**未选 C（SQLite 元数据表）**：每会话仅 10 个文件，目录扫描足够，迁移收益不足。

## 5. 数据与文件格式

### 5.1 目录

```
<app_data>/logs/<session-id>/20261126-164512-a1b2c3d4.log
```

- 启动时创建 `<app_data>/logs`。
- 每个会话一个子目录，名称为 session id（UUID）。
- 文件名：`YYYYMMDD-HHMMSS-<terminal-id 前 8 位>.log`；同一秒冲突时追加 `-2`、`-3`。

### 5.2 文件内容

原始终端字节 + 开头 UTF-8 文本头：

```
# QuickShell 会话日志
# 会话: <session name>
# 主机: <user>@<host>:<port>
# 开始: <RFC3339>
# 提示: 日志可能包含敏感信息，仅保存在本机。
```

- 不加每行时间戳，保持输出原貌。
- 达到 20 MB 时追加：
  `# 日志已达 20 MB 上限，后续输出未记录。`
- 写入通道满导致丢字节时，关闭前追加：
  `# 部分输出因日志写入过慢未记录。`
- 文件始终 UTF-8；非法字节在查看/导出时替换为 U+FFFD。

### 5.3 会话日志 DTO

```ts
interface SessionLogFile {
  name: string;
  size: number;
  modifiedAt: string; // RFC3339
  active: boolean;
  truncated: boolean;
}

type SessionLogState = "idle" | "recording" | "paused" | "failed";

interface SessionLogStatus {
  state: SessionLogState;
  fileName: string | null;
  message: string | null;
}
```

- `active` 由后端活动文件集合判断；`truncated` 为 `size >= 20 MB` 或状态标记。
- 状态含义：
  - `idle`：当前终端没有录制过，按钮“开始”。
  - `recording`：正在写入，按钮“暂停”。
  - `paused`：用户暂停或达到 20 MB；保留最后文件名，按钮“继续”。
  - `failed`：启动/写入失败；保留错误信息，按钮“重试”。
- `SessionLogStatus` 只描述终端连接期间的录制状态；“未连接”由前端根据标签页状态显示。
- 终端关闭后 manager 通过 `finish` 移除该 terminal 的条目；旧日志仍可查看/导出。

## 6. 后端设计

### 6.1 AppPaths

新增 `logs: PathBuf`，值为 `app_data.join("logs")`；setup 时创建目录。
`commands/terminal.rs` 构造 `AppPaths` 时带上该字段。

### 6.2 SessionLogManager

`src-tauri/src/terminal/logs.rs`：

```rust
pub struct SessionLogManager { inner: Mutex<HashMap<String, LogEntry>> }
```

- key 为 `terminal_id`。
- `LogEntry` 持有状态、写入通道（仅 recording 时）、最后文件名、会话 id、错误信息、结束句柄。
- 方法：
  - `start(terminal_id, session, logs_root) -> Result<SessionLogStatus, LogError>`
  - `pause(terminal_id) -> Result<SessionLogStatus, LogError>`（幂等；等待写入任务收尾，状态转 `paused`，条目保留）
  - `finish(terminal_id) -> ()`（终端结束：收尾并移除条目）
  - `write(terminal_id, bytes)`（`try_send`，从不阻塞）
  - `status(terminal_id) -> SessionLogStatus`（无条目且终端存活时返回 `idle`）
  - `active_paths() -> HashSet<PathBuf>`（只包含 recording 条目；保留清理时跳过）
  - `stop_all() -> ()`（应用退出前停止并 flush 所有活动日志）
- 状态转换：
  - `idle → recording`：手动开始或自动开始。
  - `recording → paused`：手动暂停、达到 20 MB、或终端关闭前收尾。
  - `recording → failed`：文件创建/写入失败。
  - `paused/failed → recording`：继续/重试，始终新建文件。
- 20 MB 上限：写入任务停止写入、追加截断标记，状态转 `paused`，message 说明“已达 20 MB”。
- 自动启动失败不影响连接：记录 `failed` 状态并发送 `TerminalEvent::SessionLogWarning { message }`；弹框打开时显示。
- 终端 reader 结束时调用 `finish`：收尾文件并移除条目。

### 6.3 写入任务

- 使用 `tokio::fs::File` + `BufWriter`，tokio 增加 `fs`、`io-util` feature。
- 有界通道容量 64；reader 侧 `try_send`，满时丢弃并置 dropped 标记。
- 写入任务负责：文件头、字节计数、20 MB 上限、截断标记、关闭。
- 写入任务每 500 ms flush 一次（即使没有新输出也检查），保证弹框预览/导出能看到近期内容；关闭/暂停时强制 flush。
- `pause` 通过 drop sender 让任务收尾，并 await 句柄，确保文件可立即列出/导出/删除。
- 正常关闭窗口前调用 `stop_all`；进程被强杀时最多丢失 500 ms 内的缓冲，接受此风险。

### 6.4 reader tee

`run_reader` 新增 `logs: SessionLogManager` 参数：

- 收到 `TerminalOutput::Data(bytes)` 时，先 `logs.write(terminal_id, &bytes)`，再走原有批量发送。
- 结束循环后 `logs.finish(terminal_id).await`。
- 日志失败只记录状态，不影响终端输出/关闭分类。

### 6.5 自动启动

`services::terminal::connect` 在 reader 启动前：

- `ConnectSessionRequest` 新增 `log_override: Option<bool>`（camelCase `logOverride`）。
- 是否录制：`log_override.unwrap_or(session.log_enabled)`。
- 首次连接传 `None`，使用会话设置；手动暂停/开始后，前端标签页记录 `logIntent: bool | null`，自动重连时传该值。
- 失败时继续连接并发送 warning 事件。
- 不自动清理会话目录；只在新文件创建前做保留清理。

会话语义：

- 003 迁移把现有会话 `log_enabled` 置为 0；新建会话表单默认 `logEnabled: false`。
- 用户必须在会话编辑器中主动勾选，之后连接才自动录制。
- 标签页暂停后，即使网络重连也不自动恢复；手动开始后，即使会话默认关闭，重连仍保持录制。

### 6.6 保留与清理

新文件创建前：

- 列出会话目录内 `.log` 文件，按文件名排序（时间前缀）。
- 跳过活动文件（`active_paths`）。
- 删除最旧文件，直到非活动文件数 < 10（保证新文件加入后总数约 10）。
- 删除失败不阻塞录制，记录 warning；下次再清。

### 6.7 查看与导出清洗

`src-tauri/src/terminal/log_sanitize.rs`：

- 去除 CSI、OSC、其他 ESC 序列和除 `\n` / `\t` 外的 C0 控制字符。
- `\r\n` → `\n`；裸 `\r` 按“回到行首”处理：丢弃当前行已累积内容，保留后续覆盖内容（进度条取最后状态）。
- 退格 `\x08` 删除当前行最后一个字符。
- 无效 UTF-8 用替换字符。
- 文件头原样保留。
- 全屏程序（top/vim）仍可能产生重复/错位行；v1 接受，设计说明中标注。

### 6.8 Tauri 命令

`src-tauri/src/commands/session_logs.rs`：

- `list_session_logs(session_id) -> Vec<SessionLogFile>`
- `read_session_log(session_id, name) -> { content, truncated }`（最多末尾 512 KB）
- `export_session_log(session_id, name, target) -> ()`（清洗后写目标）
- `delete_session_log(session_id, name) -> ()`（活动文件返回 `invalid_input`）
- `start_session_log(terminal_id, session_id) -> SessionLogStatus`
- `pause_session_log(terminal_id) -> SessionLogStatus`
- `session_log_status(terminal_id) -> SessionLogStatus`
- `stop_all_session_logs() -> ()`（关闭窗口前 flush 所有活动日志）
- `open_session_logs_folder(session_id) -> ()`（Windows `explorer`；其他平台 fallback）

安全：

- `name` 必须是单一路径组件、`.log` 后缀；canonicalize 后必须仍在会话目录内。
- `session_id` 只用于目录名；拒绝包含分隔符/`..` 的值。
- 不返回绝对路径给前端（导出目标由前端保存对话框选择）。
- 错误消息不含文件内容。

## 7. 前端设计

### 7.1 入口

- 顶部栏新增 `qs-topbar-logs` 图标按钮（`i-log`，title“会话日志”），放在快捷命令和传输之间。
- 当前标签页无 `sessionId`（首页）时禁用；会话标签页（包括已断开）可用，以便查看旧日志。
- 点击打开 `SessionLogDialog`；活动标签页变化时关闭弹框，避免误操作。
- 命令面板新增“打开当前会话日志”，仅在有活动会话标签页时出现。

### 7.2 弹框布局（860px 宽）

```
会话日志 · 生产服务器                         [关闭]
● 记录中   暂停记录   刷新   打开文件夹
日志可能包含敏感信息，仅保存在本机
┌ 文件列表 ─────────────┬ 预览 ─────────────────────┐
│ 今天 16:45 · 12 KB    │ # QuickShell 会话日志      │
│ 今天 15:02 · 8 KB     │ ...                       │
│ 昨天 09:10 · 20 MB 截断│                           │
└───────────────────────┴───────────────────────────┘
                         [导出] [删除]
```

- 左侧列表按时间倒序；活动文件显示“记录中”，达到 20 MB 显示“已截断”。
- 右侧预览读取末尾 512 KB；超过时顶部提示“仅显示末尾部分”。
- 状态行：`未开始` / `记录中` / `已暂停` / `录制失败` / `未连接`；按钮按状态显示“开始 / 暂停 / 继续 / 重试”。
- 会话未连接时：开始/暂停按钮禁用，旧日志仍可查看/导出/删除。
- 暂停后关闭再打开弹框，仍显示“已暂停/继续”；不会退回“未开始”。
- 活动文件删除按钮禁用；删除需确认弹框。
- 空状态：`还没有会话日志`；若在录制中，提示新输出会自动写入。
- 导出：Tauri save 对话框，默认名 `<会话名>-<日志时间>.log`；取消不提示。
- 打开文件夹：打开当前会话日志目录；目录不存在时提示。
- 所有失败走 toast/弹框内错误；不关闭弹框。

### 7.3 会话编辑器

把“启用会话日志”的说明从“日志/录制将在 M4 提供”改为：
“连接成功后自动记录终端输出；可在会话日志弹框暂停或继续。”

### 7.4 终端事件

`TerminalEvent` 增加：

```ts
{ type: "sessionLogWarning"; payload: { message: string } }
```

前端 `TerminalController` 收到后显示一次 warning toast，不改变连接状态。

## 8. 代码边界

- Create：
  - `src-tauri/src/terminal/logs.rs`
  - `src-tauri/src/terminal/log_sanitize.rs`
  - `src-tauri/src/commands/session_logs.rs`
  - `crates/quickshell-store/migrations/003_session_logs_opt_in.sql`
  - `src/session-log/dialog.ts`
  - `src/session-log/dialog.test.ts`
  - `src/session-log/api.ts`（前端 IPC 包装）
  - `src/styles/views/session-log.css`
- Modify：
  - `src-tauri/src/terminal/mod.rs`（事件、模块导出）
  - `src-tauri/src/services/terminal.rs`（自动启动、tee、结束收尾）
  - `src-tauri/src/commands/terminal.rs`（AppPaths.logs、logOverride）
  - `src-tauri/src/state.rs`（logs manager、paths）
  - `src-tauri/src/lib.rs`（setup 创建目录、注册命令）
  - `src-tauri/src/dto.rs`（SessionLogFile/Status、ConnectSessionRequest）
  - `src-tauri/Cargo.toml`（tokio fs/io-util）
  - `crates/quickshell-store/src/db.rs`（migration 003、schema version 3）
  - `src/lib/session-form.ts`（新会话 logEnabled 默认 false）
  - `src/lib/window-close.ts`、`src/main.ts`（退出前 stop_all_session_logs）
  - `src/app.ts` / `src/main.ts`（顶栏按钮、命令面板动作、弹框接线）
  - `src/commands/app-commands.ts`、tests（新命令）
  - `src/ipc/types.ts`、`src/ipc/commands.ts`（DTO/API、logOverride）
  - `src/terminal/terminal-session.ts`、tests（warning 事件、logIntent 重连）
  - `src/workspace/store.ts`、`src/workspace/workspace.ts`（标签页 logIntent）
  - `src/views/session-editor.ts`（文案、默认值）
  - `src/styles/index.css`
  - `docs/ROADMAP.md`

## 9. 测试

Rust：

- 清洗：SGR、OSC 标题、光标移动、CRLF、裸 CR 进度条、退格、中文、非法 UTF-8。
- 写入：文件头、追加字节、关闭后可读、20 MB 截断标记、丢字节标记。
- 保留：12 个旧文件 → 新建前删到 9 个；活动文件不被删。
- 路径：合法名、带 `..`/分隔符/错误后缀拒绝。
- Manager：start/pause/status 幂等；自动启动只发生在 log_enabled；写入失败不影响终端；暂停状态在 reopen 后保持；达到 20 MB 转 paused。
- 重连：`log_override` 优先于会话设置；暂停/继续意图保持。
- 迁移：v2 数据库升级到 v3 后现有会话 `log_enabled = 0`，其他数据不变。
- 列表排序、查看末尾限制、导出清洗。
- 退出：`stop_all` 后活动文件可立即读取完整尾部。

前端：

- 顶栏按钮在首页禁用、会话页启用；标签页切换关闭弹框。
- 弹框：列表、状态、活动标记、预览、空状态、错误。
- 暂停/继续/开始调用正确 API，刷新状态；未连接禁用。
- 导出调用 save + export；取消不调用；删除确认与活动文件禁用。
- 命令面板入口存在/不存在。
- `sessionLogWarning` 触发 toast，不改变连接状态。
- 标签页 logIntent 在重连请求中传递；暂停后重连不会自动开始，手动开始后重连仍录制。
- 全量门禁：前端测试、tsc、样式、构建、Rust fmt/clippy/test。

## 10. 风险与取舍

- 原始日志保留 ANSI 控制序列；查看/导出清洗是近似的，全屏程序可能出现重复行。
- 日志可能包含敏感信息；仅本机、弹框内明确提示，不做加密。
- 每会话 10 个 × 20 MB 上限；长时间 `top`/`yes` 会话会提前截断。
- 多标签页同会话可同时录制；清理跳过活动文件，文件数可能暂时超过 10。
- 应用崩溃或强制结束时最多丢失 500 ms 内缓冲；文件留在磁盘，无结束标记，下次可正常查看。
- 会话删除后日志成为孤立文件；v1 不清理，后续可加“清理孤立日志”。
- 003 迁移只关闭日志默认值，不删除任何现有日志（此时还没有日志功能）。

## 11. 验收

- 勾选“启用会话日志”的会话连接后自动生成日志，断开后文件完整。
- 003 迁移后现有会话默认关闭；用户在编辑器勾选后才自动录制；新会话默认关闭。
- 未勾选的会话不自动录制；弹框可手动开始。
- 暂停后停止写入，重开弹框仍显示“已暂停/继续”；继续后生成新文件；活动文件不能删除。
- 网络重连后保持暂停/继续意图，不被会话默认值覆盖。
- 弹框能列出、预览、导出纯文本、删除、打开目录。
- 单文件达到 20 MB 停止并标记；每会话保留约 10 个文件。
- 写入任务每 500 ms flush；关闭窗口前活动日志被停止并 flush。
- 连接日志失败不影响终端使用，并给出一次 warning。
- 不上传；日志内容不写入 SQLite；不在日志中记录密码/私钥。
