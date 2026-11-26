# QuickShell — 终端分屏实时日志设计

- 日期：2026-11-26
- 状态：待批准
- 关联：M4 工作区效率功能；原型 `renderSplitTerminal`

## 1. 目标

在当前终端标签页内增加一块远程日志面板，边操作边看日志：

- 终端 + 远程日志左右或上下分屏，分隔条可拖动。
- 从 SFTP 选中文件后右键/标签页菜单“分屏查看”；未选中文件时弹出路径输入框。
- 日志通过现有 SSH 连接执行 `tail -F -n 200 -- <path>` 实时读取。
- 支持暂停/继续、清空、关闭；暂停时缓冲新行，继续时补上。
- 终端重连后自动重启日志流；标签页关闭时释放 tail 通道。
- 每个标签页最多一个日志分屏；已分屏时再次选择方向只切换布局，保留当前路径、内容和 tail。
- SFTP 文件行右键菜单也提供“向右/向下分屏查看日志”；目录不显示这两个动作。
- tail 任务由后端按 terminal 索引清理；终端结束/断开/重连时不会泄漏 SSH 通道。

## 2. 非目标

- 第二终端分屏、同一标签页多个分屏。
- 本地会话日志分屏（已有会话日志弹框）。
- 日志搜索/高亮、正则过滤、行号、导出。
- 非 Linux 远端或无 `tail` 环境的替代读取。
- 应用重启后恢复分屏布局。
- 日志写入会话日志或上传。

## 3. 已确认的决定

- 第二块面板：远程日志文件 tail。
- 读取方式：SSH exec `tail -F`，复用当前终端的 SSH 连接。
- 文件入口：SFTP 选中文件优先；未选中时路径输入框。
- 方向：左右（vertical）和上下（horizontal），可拖拽。
- 暂停：前端冻结显示并缓存新行（最多 500 行），继续时补上。

## 4. 实现方式

**选择 A：核心层命令流 + Tauri TailManager。**

- `quickshell-core` 的 `SshClient` 增加流式命令读取器（复用 `open_session` + `exec`）。
- Tauri 新增 `LogTailManager`：按 tail id 管理任务，向 `Channel<TailEvent>` 推送行、错误和结束。
- 前端 `LogSplitPane` 渲染行并控制暂停/清空/关闭；`WorkspaceView` 负责布局、入口和重连。

**未选 B（SFTP 轮询）**：延迟/开销高，轮转和截断处理复杂。

## 5. 后端

### 5.1 核心命令读取器

`crates/quickshell-core/src/ssh.rs`：

```rust
pub struct CommandReader { channel: russh::Channel<...> }

pub enum CommandOutput {
    Data(Vec<u8>),
    Stderr(Vec<u8>),
    ExitStatus(u32),
}

impl SshClient {
    pub async fn start_command(&self, command: &str) -> Result<CommandReader, CoreError>;
}

impl CommandReader {
    pub async fn next_output(&mut self) -> Result<Option<CommandOutput>, CoreError>;
    pub async fn close(&mut self);
}
```

- `start_command` 打开 session channel，`exec(true, command)`。
- `next_output` 读取 `ChannelMsg::Data/ExtendedData/ExitStatus`；EOF 进入有界宽限期等待 `exit-status`/`Close`，`Failure`/`Close`/超时返回 `None`。
- 读取器 `Drop` 兜底发送 `CHANNEL_CLOSE`，避免任务取消时泄漏远端命令。
- 不暴露 russh 类型给 Tauri。

### 5.2 命令构造

```text
tail -F -n 200 -- '<path>'
```

- 单引号转义：`'` → `'\''`；拒绝空路径、NUL、换行/回车。
- `-F` 跟随轮转；`--` 防止路径被当作参数。
- 目标为 Linux；命令失败通过 stderr/退出码显示。

### 5.3 LogTailManager

`src-tauri/src/tail/manager.rs`：

```rust
#[derive(Clone, Default)]
pub struct LogTailManager { /* tail_id -> { terminal_id, task } */ }

impl LogTailManager {
    pub async fn start(
        &self,
        terminal_id: &str,
        client: Arc<SshClient>,
        path: String,
        on_event: Channel<TailEvent>,
    ) -> Result<String, CommandError>;
    pub fn stop(&self, tail_id: &str);
    pub fn stop_terminal(&self, terminal_id: &str);
    pub fn stop_all(&self);
}
```

- `start_log_tail` 先从 `state.terminals.client(&terminal_id)` 解析客户端；不存在返回 `not_found`，不创建面板。
- `start` 生成 tail id，校验路径，构造命令，打开 `CommandReader`，spawn 任务；条目记录 `terminal_id`。
- 任务读取输出，按 UTF-8 lossy 解码；**只按 `\n` 切行**，删除行内所有 `\r`（含 `\r\n` 的尾部 CR）；EOF 前把最后一条未换行内容作为一行发出。
- 批量：每 100 ms 或 200 行发送一次 `TailEvent::Lines`。
- 单行上限 4096 字符，超出截断并追加 `…`。
- stderr → `TailEvent::Error`（保留最后一条）；退出/EOF → `TailEvent::Closed { reason }`，reason 包含退出码和最后 stderr（若有），移除任务。
- `stop` 通过取消信号让任务调用 `CommandReader::close()` 发送 CHANNEL_CLOSE，再移除条目；`stop_terminal` 清理该 terminal 的所有 tail。任务自然结束由清理守卫移除条目。
- 清理钩子：
  - `disconnect_terminal` 在断开前调用 `stop_terminal`。
  - `services::terminal::run_reader` 结束时调用 `stop_terminal`。
  - `Connected` 事件发送失败/连接收尾失败时也要清理。
  - 应用退出时 `stop_all`。
- tail 任务发送事件失败（webview 消失）时自行结束并移除，不持有连接。
- 每行/批量不写终端日志；tail 输出不进入会话日志。

DTO：

```ts
type TailEvent =
  | { type: "lines"; payload: { lines: string[] } }
  | { type: "error"; payload: { message: string } }
  | { type: "closed"; payload: { reason: string | null } };
```

Tauri commands：

- `start_log_tail(terminal_id, path, on_event) -> tail_id`
- `stop_log_tail(tail_id) -> ()`
- 注册到 `lib.rs`；`AppState` 增加 `tail: LogTailManager`。

### 5.4 安全

- 路径只用于构造单引号包裹的 shell 参数；拒绝控制字符。
- 只允许当前终端对应的已认证 SSH 客户端；会话断开后不能 tail。
- 不返回绝对远端路径到日志/错误之外的持久化位置。
- stderr 只显示，不写磁盘。

## 6. 前端

### 6.1 布局

`WorkspaceView` 为每个标签页维护 `splitPanes`。

- `split === "vertical"`：终端左、日志右；`horizontal`：终端上、日志下。
- 在 `.qs-workspace-terminal` 上增加 `is-split-vertical` / `is-split-horizontal`，使用 CSS Grid：
  - `ratio` 始终表示**日志面板**占分隔轴的比例（20%–80%），与拖拽/键盘一致。
  - 竖直：`auto minmax(0,1fr)` 行、`minmax(0,1fr) 5px minmax(0,ratio)` 列。
  - 水平：`auto minmax(0,1fr) 5px minmax(0,ratio)` 行、单列。
  - 终端 banner `grid-column: 1 / -1`；终端 host、分隔条、日志面板放在第二行/列。
- 分隔条 `qs-split-resizer`：拖动调整比例 20%–80%；键盘方向键调整 5%；比例存 `localStorage`（`qs.split.ratio`）。
- 终端区域尺寸变化由 xterm 的 ResizeObserver 自动 fit。
- 日志面板 `section.qs-split-log`：
  - 头部：`i-log`、文件名/路径、LIVE 点、暂停/继续、清空、关闭。
  - 内容：`.qs-split-log-lines`，最多 500 行 DOM；贴底时自动滚动，否则保持位置。
- 关闭分屏后移除面板/分隔条和 class，终端恢复全宽。

### 6.2 入口

- 标签页右键菜单新增：
  - `向右分屏查看日志`（`i-columns`）
  - `向下分屏查看日志`（`i-rows`）
  - 已分屏时额外 `关闭分屏`（`i-x`）
- 已分屏时选择方向只切换布局，保留当前路径、行内容和暂停状态，不重启 tail；同方向为 no-op。要换文件先关闭分屏。
- 当前标签页未连接时禁用分屏入口；已分屏但断开时只保留关闭。
- SFTP 文件行右键菜单为普通文件增加“向右/向下分屏查看日志”；目录不显示。
- 优先使用该标签页 SFTP 面板当前选中的文件；选中的是目录/无选中时，弹出路径输入框。
- 命令面板（Ctrl+K）在活动终端标签页下提供同样三个动作。
- 路径输入框：
  - 标题“分屏查看远程日志”
  - 输入框默认：选中文件路径，否则当前 SFTP 目录 + `/`，再否则 `/var/log/`
  - 校验：非空、绝对路径、无控制字符；失败保持弹框并显示错误。
  - Enter 打开；取消不启动 tail。
  - 提交后若 `start_log_tail` 同步失败（terminal 已消失等），弹框已关闭；用 toast 报错且不创建分屏。

### 6.3 SFTP 选择

`SftpPanelLike` 增加：

```ts
selectedPath?(): string | null; // only regular files
currentPath?(): string | null;
```

`SftpPanel` 实现：从 store 的 selection/entries 取普通文件；`currentPath` 返回当前目录。

### 6.4 实时流与暂停

`LogSplitPane`：

- `start(terminalId, path)`：停止旧 tail，调用 `startLogTail`，绑定事件。
- `lines` 事件：
  - 未暂停：追加行，超过 500 删除最旧；贴底自动滚动。
  - 暂停：写入 pending 缓冲（最多 500，丢弃最旧）。
- `暂停`：显示“已暂停”，隐藏 LIVE；`继续`：追加 pending，恢复 LIVE。
- `清空`：清空 DOM 与 pending，不停止 tail。
- `error`：红色状态 + 错误文案；保留最后一条错误。
- `closed`：若已有错误，保留错误文案；否则显示 `reason` 或“日志流已结束”。显示“重试”按钮；重试使用同一路径重启 tail。
- 状态优先级：`连接已断开` > `错误/closed.reason` > `已暂停` > `LIVE`。终端断开时忽略随后到达的 tail closed，不覆盖“连接已断开”。
- `close`：停止 tail，通知 WorkspaceView 移除。
- `dispose`：停止 tail 并清空事件绑定。

### 6.5 重连与关闭

- 标签页断开：停止旧 tail，日志面板显示“连接已断开”，保留路径和行。
- 标签页重连成功（新 terminalId）：若分屏仍打开，自动用同一路径重启 tail。
- 关闭标签页：`dispose` 分屏并 `stop_log_tail`。
- 切换标签页：分屏保持挂载；tail 继续，行数继续受 500 限制。
- 应用关闭：对全部 tail 发送取消信号，任务关闭 SSH 通道（进程退出前不等待 flush）。

## 7. 代码边界

- Create：
  - `src-tauri/src/tail/mod.rs`
  - `src-tauri/src/tail/manager.rs`
  - `src-tauri/src/tail/command.rs`（路径校验/引号/行切分）
  - `src-tauri/src/commands/tail.rs`
  - `src/workspace/split-log.ts`
  - `src/workspace/split-log.test.ts`
  - `src/workspace/split-path-dialog.ts`
  - `src/workspace/split-path-dialog.test.ts`
  - `src/styles/views/split-log.css`
- Modify：
  - `crates/quickshell-core/src/ssh.rs`、`lib.rs`（CommandReader 导出）
  - `src-tauri/src/state.rs`（LogTailManager）
  - `src-tauri/src/lib.rs`（命令注册）
  - `src-tauri/src/dto.rs`（TailEvent）
  - `src/ipc/types.ts`、`src/ipc/commands.ts`
  - `src/workspace/workspace.ts`（布局、菜单、入口、重连）
  - `src/workspace/workspace.test.ts`
  - `src/sftp/panel.ts`（selectedPath/currentPath、分屏菜单回调）
  - `src/sftp/file-ops.ts`（文件行分屏菜单项）
  - `src/commands/app-commands.ts`、tests（分屏命令）
  - `src/main.ts`（动作接线）
  - `src/styles/index.css`
  - `docs/ROADMAP.md`

## 8. 测试

Rust：

- `shell_quote`：普通路径、空格、单引号、中文；拒绝空/NUL/换行。
- 行切分：跨 chunk、CRLF、裸 CR（删除但不换行）、EOF 最后一行、超长行截断。
- `LogTailManager`：start/stop 幂等；任务结束移除；无 terminal 报 `not_found`。
- `CommandReader` 用真实 sshd 的 live 测试可选（`#[ignore]`）。

前端：

- 标签页菜单：未连接禁用；有选中文件直接打开；无选中弹路径框；已分屏只切方向。
- SFTP 文件右键菜单：普通文件显示两个方向；目录不显示。
- 路径框：默认值、校验、Enter、取消。
- 分屏布局：方向 class、分隔条拖动/键盘、比例存储、关闭恢复。
- 日志面板：start 调用、LIVE、行追加上限、贴底滚动、暂停缓冲/继续补行、清空、错误、关闭、重试。
- 重连：断开显示、重连自动重启、关闭标签页停止 tail。
- 命令面板动作与状态。
- 全量门禁：前端测试、tsc、样式、构建、Rust fmt/clippy/test。

## 9. 风险与取舍

- 依赖远端 `tail`；无 tail 或受限 shell 会显示错误。
- 高吞吐日志（access.log）在前端最多保留 500 行，且 100ms 批量；不保证逐字节完整。
- 暂停缓冲 500 行，超出丢最旧；继续时不会无限增长。
- 全屏/二进制日志按文本 lossy 显示，可能出现乱码。
- tail 通道与终端共享 SSH 连接；连接断开时 tail 一并结束。
- 分屏比例全局保存，每个标签页方向不持久化（标签页本身也不持久化）。
- 日志面板不写入会话日志，避免重复记录。

## 10. 验收

- 选中远程日志文件后可从标签页菜单左右/上下分屏查看。
- 分屏实时追加，LIVE 指示正确；暂停/继续、清空、关闭可用。
- 分隔条可拖动，终端尺寸同步更新。
- 无选中文件时可输入绝对路径打开；非法路径不启动。
- 终端断开显示断开状态；重连后自动恢复同一路径 tail。
- 关闭标签页/分屏后 tail 任务停止，无残留。
- 错误路径/无 tail 环境显示明确错误，不影响终端。
- 既有终端、SFTP、会话日志行为不回归。
