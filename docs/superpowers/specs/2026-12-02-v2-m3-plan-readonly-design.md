# Klyro V2-M3 计划与只读执行设计

> 状态：待审阅（2026-12-02）
> 范围：V2-M3「任务 → 只读计划 → 只读执行 → 结论」
> 上游设计：`docs/superpowers/specs/2026-12-01-v2-agent-program-design.md`
> 路线图：`docs/ROADMAP.md` 的 V2-M3
> UI 参照：`prototype/v2/` 的计划卡与结论卡（只作视觉参照，不参与构建）

## 1. 结论

M3 采用**终端共享执行**：Agent 生成的命令直接写入当前活动终端的 PTY，命令与输出在终端里所见即所得；后台通过终端输出旁路（tap）加唯一标记捕获输出与退出码。执行期间锁定终端输入，结束后释放。只读计划按模式自动或手动执行；计划中只要出现写入/高风险步骤，整份拒绝。运行、步骤、事件立即落库。

该方案覆盖上游设计的 M3 交付，但把上游的「独立 SSH exec 通道、不注入 xterm」改为「复用当前终端 PTY」。这是用户明确要求，属于已确认的设计偏差，见第 12 节。

## 2. 已确认决策

| 决策 | 选择 | 影响 |
| --- | --- | --- |
| 执行连接 | 当前活动终端的现有 SSH 连接 | 所见即所得；无在线终端不执行、不自动建连 |
| 输入控制 | 运行期间锁定终端输入 | 避免用户输入与 Agent 命令、标记解析交错 |
| 执行前清场 | 自动发送 Ctrl+C + Ctrl+U | 保证回到 shell 提示符并清空半行；会中断前台命令，UI 明确提示 |
| 模式 | `auto` 自动执行 + `plan` 先计划后执行 | `flow` 留到 M6 |
| 写入意图 | 整份拒绝 | 不生成不可执行的写入计划，不进入审批 |
| 系统上下文 | 终端可见探测 | 首次任务前执行 `uname -srm` + `pwd`，结果缓存到本次运行 |
| 运行落库 | 立即写 `agent_runs / agent_run_steps / agent_run_events` | 为 M4 审批审计、M5 回放打基础 |
| 结论生成 | 成功时额外一次模型调用；失败/停止用确定性文案 | 控制成本，避免失败场景再烧 token |

## 3. 方案对比

| 方案 | 做法 | 结论 |
| --- | --- | --- |
| **A. 终端共享执行** | 命令写入当前 PTY；输出旁路 tap；唯一标记拿输出与退出码 | **采用**：满足「当前终端执行、所见即所得」 |
| B. 独立 exec 通道 | 上游设计；每个命令开独立 exec 通道 | 不采用：终端看不到命令与输出，与用户要求冲突 |
| C. exec + 回显到 xterm | 执行走 exec，再把命令与输出伪造回显到终端 | 不采用：不是真实终端状态，会误导用户 |

选 A 的代价与缓解：

- PTY 输出包含命令回显、提示符、ANSI、`\r\n`：用唯一 nonce 标记 + ANSI 清理 + 取最后一组标记解析。
- 终端可能正在运行前台程序：执行前自动 Ctrl+C + Ctrl+U；仍无法回到 shell 时按超时失败。
- 用户输入会与命令交错：运行期间前端与后端双重锁输入。
- 没有独立进程退出码：用 `printf ... "$?"` 标记输出退出码。

## 4. 范围

**本阶段交付：**

- 任务意图识别后生成只读计划，实时计划卡展示标题、范围、步骤、风险、理由、进度。
- `auto`：生成后自动执行只读步骤；`plan`：等待用户点「开始执行」。
- 步骤输出节流展示、退出码与耗时记录、64 KiB 输出截断。
- 任务状态栏、停止、结论卡（结论、发现、建议、可选指标）。
- 上下文构建：主机、用户、系统、当前目录、本次运行最近输出。
- 写入/高风险意图在计划阶段整份拒绝并说明原因。
- 运行、步骤、事件落库；token 用量可见。
- 运行期间锁定当前终端输入，结束后释放。

**不做（留给后续里程碑或在 M3 明确排除）：**

- 写入/高风险审批卡、一次性审批令牌、可编辑命令（M4）。
- 偏差卡、重试/跳过/终止、计划修订、回放 UI（M5）。
- `flow` 边执行边观察完整语义（M6）；M3 遇到 `flow` 明确提示未开放，不静默降级。
- 多主机/跨标签编排、后台自主运行、SFTP 工具、常驻 Agent shell。
- 应用重启后继续执行未完成计划（M5）；M3 只恢复展示。

## 4.1 用户流程（所见即所得）

### 4.1.1 auto 模式

1. 用户在 Agent 面板输入任务，当前终端标签在线且主机一致。
2. 终端里先出现两行可见探测命令与结果（`uname -srm`、`pwd`）。
3. 模型生成只读计划；Agent 面板出现计划卡，状态「执行中」。
4. 终端里依次出现每条命令、命令输出、提示符；计划卡同步更新步骤状态。
5. 每条命令前自动 Ctrl+C + Ctrl+U 清场；运行期间终端输入锁定，顶部显示锁条。
6. 全部步骤成功后，计划卡「已完成」，随后出现结论卡；token 用量可见。
7. 任一步失败/超时/用户停止：立即停止后续步骤，计划卡显示失败步骤，结论卡给出确定性说明，终端输入解锁。

### 4.1.2 plan 模式

1. 同上的探测与计划生成。
2. 计划卡停在「草稿」，Footer 显示「开始执行 / 重新描述」；此时终端不锁输入。
3. 用户点「开始执行」后，重新校验终端在线、主机一致、计划未失效，然后进入 5.1 的第 4–7 步。
4. 若终端已切换、关闭或主机不一致，返回提示，不执行。

### 4.1.3 终端里能看到什么

- 能看到：探测命令、每条计划命令、命令输出、提示符、结束标记行。
- 不会发生：隐藏命令、后台静默执行、把输出只留在 Agent 面板。
- 为捕获输出与退出码，每条命令外层有一行可见的标记包装（`printf __KLYRO_B__ ...`）。计划卡展示的是干净命令；终端里能看到包装，二者对应关系明确，不存在“面板一套、终端另一套”。

## 5. 不变量

| 编号 | 不变量 |
| --- | --- |
| I1 | 任务只使用当前活动终端的 PTY；无在线终端不执行、不自动建连 |
| I2 | Agent 会话绑定的保存主机必须与当前终端一致，否则拒绝，避免跑错主机 |
| I3 | 只读硬约束：计划任一 `write`/`high` 整份拒绝；执行前再用风险引擎复核命令 |
| I4 | 运行期间前端与后端双重锁终端输入；停止、结束、失败、终端关闭都释放 |
| I5 | 每条命令使用唯一 nonce；只取 BEGIN..END 之间的输出；缺 END 按超时/中断处理 |
| I6 | 单命令输出上限 64 KiB，保留头尾并标记截断；发送模型前脱敏 |
| I7 | 同一终端最多一个 Agent 运行；同一 Agent 会话同时最多一个 run |
| I8 | 停止/超时/终端关闭都发送 Ctrl+C；命令不自动重试 |
| I9 | 每次运行恰好一个终止事件；助手消息只在终止时落库一次 |
| I10 | 计划卡展示的命令 = 实际执行的命令（仅外层捕获包装不同）；执行前复核失败即停止 |
| I11 | 终端是任务命令的唯一执行通道；禁止绕过终端用独立 exec 静默执行 |

## 6. 架构

```text
AgentPanel / AgentStore (TS)
  │ agent_chat(sessionId, content, terminalId, onEvent)
  │ agent_plan_start(sessionId, onEvent)        ← plan 模式
  ▼
commands/agent_task.rs (Tauri)
  ├─ AgentTaskManager：session→run、terminal 锁、CancelToken、plan 暂存
  ├─ 落库：agent_runs / agent_run_steps / agent_run_events
  └─ spawn 驱动任务
        ├─ klyro_agent::task::run_task
        │    ├─ 上下文探测（经 CommandRunner）
        │    ├─ 只读计划生成（Planner）
        │    ├─ 串行执行（CommandRunner::run_streaming）
        │    └─ 成功结论生成（Provider）
        └─ TerminalCommandRunner (src-tauri)
             ├─ TerminalManager：Write / tap / agent lock
             └─ marker 解析、ANSI 清理、截断
```

### 6.1 分层职责

- `klyro-agent`：只读计划、计划状态机、任务驱动、上下文预算、脱敏、结论解析；仍不依赖 Tauri、SQLite、`klyro-core`。
- `src-tauri`：`AgentTaskManager` 绑定会话与终端、锁输入、落库、发事件；`TerminalCommandRunner` 实现 `CommandRunner`，负责写 PTY、订阅 tap、解析标记、超时与取消。
- 前端：`AgentStore` 消费事件、维护实时计划与流式文本；`plan-card`/`conclusion-card` 只负责渲染；不拼 HTTP、不缓存 Key、不自行推断风险。
- **M2 边界保持**：`reply`/`clarify` 路径仍不引用 `CommandRunner`/`start_command`/`klyro_core`；只有 `task` 路径在终端在线时使用执行器。M2 的“任务意图不执行命令”断言改为“无在线终端时不执行”，并新增“有在线终端时只执行只读计划”的断言。

### 6.2 新增/变更接口

```rust
#[async_trait]
pub trait CommandRunner: Send + Sync {
    async fn run(
        &self,
        request: &CommandRequest,
        cancel: &CancelToken,
    ) -> Result<CommandOutput, AgentError>;

    /// 默认不流式；终端实现覆盖它，按节流回调输出。
    async fn run_streaming(
        &self,
        request: &CommandRequest,
        cancel: &CancelToken,
        on_chunk: &mut (dyn FnMut(&str) + Send),
    ) -> Result<CommandOutput, AgentError> {
        self.run(request, cancel).await
    }
}
```

`CommandRequest` 增加 `purpose`（展示用，可选）与 `capture_echo`（终端实现忽略回显）。不把回调放进 `CommandRequest`，避免破坏 `Clone`/`Debug`。

## 7. 终端执行器

### 7.1 输出旁路

- `TerminalManager` 增加按 `terminalId` 的 tap 订阅表：`subscribe(terminal_id) -> Receiver<Vec<u8>>`。
- `run_reader` 收到 `TerminalOutput::Data(bytes)` 后，除推前端、写会话日志、统计外，复制一份给该终端的所有 tap 订阅者。
- 订阅是短生命周期：runner 在写命令前订阅，命令结束/取消后 drop；不留常驻订阅。
- tap 只旁路原始字节，不改前端输出；终端行为与现在一致。

### 7.2 命令包装与解析

执行前：

1. 锁输入。
2. 写 `Ctrl+C`（`\x03`）+ `Ctrl+U`（`\x15`），清掉前台命令与半行输入。
3. 订阅 tap。
4. 写入一行命令并回车：

```sh
printf '__KLYRO_B_<nonce>__\n'; ( <command> ); printf '__KLYRO_E_<nonce>__:%s\n' "$?"
```

解析：

- `nonce` 每条命令随机生成，包含字母数字，避免与输出冲突。
- 清理 ANSI 转义与 `\r`，统一换行。
- 终端回显会先出现一组 BEGIN/END；取**最后一组**标记之间的内容为命令输出。
- END 后的数字为退出码；END 缺失视为未正常结束。
- 命令输出中若碰巧包含 nonce（只读白名单命令基本不可能），按最后一组标记处理，并在日志记录异常。

### 7.3 子 shell 隔离

- `<command>` 放在 `( ... )` 中执行：退出码就是命令的退出码；`cd`、变量赋值不污染用户 shell。
- 只读计划不包含 `cd`、`export` 等步骤；模型提示词要求使用绝对路径。
- 不使用 `eval`、`bash -c`；这些命令本身会被风险引擎按高风险拒绝。

### 7.4 锁输入

- 后端：`TerminalManager` 增加 agent lock；`terminal_write` 在锁定期间返回 `busy`。
- 前端：`TerminalController.write` 先查共享锁；`handleWriteError` 忽略 `busy`，不得把终端误判为断线。
- UI：终端上方显示“Agent 正在执行，终端输入已暂停”条；仍可滚动、选择、复制。
- 锁的获取与释放由 `AgentTaskManager` 统一负责；终端关闭、任务结束、停止、错误都释放。
- 锁绑定任务开始时的 `terminalId`；运行中切换标签不改变执行目标，也不解除原终端锁。
- `plan` 模式只生成计划的阶段不持锁；用户点「开始执行」后才锁输入。

### 7.5 超时、停止与输出上限

| 项 | 值 | 行为 |
| --- | --- | --- |
| 只读命令超时 | 30 s | 发送 Ctrl+C，返回 `Timeout`，步骤 failed，运行 stopped |
| 停止 | 用户触发 | 发送 Ctrl+C，返回 `Cancelled`，当前步骤 interrupted，运行 stopped |
| 终端关闭 | 事件触发 | runner 结束，当前步骤 interrupted，运行 stopped |
| 单命令输出 | 64 KiB | 持续读取但只保留头部 + 尾部，标记 `truncated` |
| 单计划步骤 | 20 | 超过要求模型收敛或拒绝生成 |
| 单次运行时长 | 15 min | 到时停止并提示（与上游设计一致） |

流式展示：runner 每 100 ms 或累计 8 KiB 回调一次；前端按 `step_output` 追加到当前步骤输出区；终端本身仍显示完整原始输出。

## 8. 计划与只读策略

### 8.1 只读计划生成

- 新增 `Planner::generate_read_only(intent, context) -> ReadOnlyOutcome`。
- 提示词要求：
  - 只读；不修改远端状态。
  - 非交互命令；禁 pager（`--no-pager`、`-n`、`--color=never`）。
  - 使用绝对路径；需要目录时在命令内 `cd`。
  - 不编造输出，不声称已执行。
- 拒绝协议：目标必须改变远端状态时，模型返回：

```json
{ "kind": "refuse", "reason": "需要重启 nginx，属于写入操作" }
```

- 正常计划 JSON 沿用现有结构：`title / scope / estimate / assumptions / steps[]`。
- JSON 非法时修复 1 次；仍非法报错，不执行。

### 8.2 本地只读校验

- `Plan::from_draft` 逐条跑风险引擎；任一 `write`/`high` 返回 `AgentError::ReadOnlyViolation`，整份计划不生成。
- 执行前对每条命令再次跑风险引擎，防止内存中的命令被改写；非 `read` 立即停止。
- 模型返回的 `risk_hint` 只作展示，最终档位由本地引擎决定。
- **敏感路径保护**：只读不等于可任意读取。以下路径即使命令是 `cat`/`head`/`tail`/`grep` 等只读命令，也按硬拒绝处理，不执行、不发送模型：
  - `/etc/shadow`、`/etc/gshadow`、`/etc/sudoers`、`/etc/ssh/ssh_host_*_key`
  - `~/.ssh/id_*`、`~/.ssh/*_rsa`、`*.pem`、`*.key`、`*.p12`、`*.pfx`
  - `/proc/*/environ`、`/proc/*/mem`
  - 常见云凭据：`~/.aws/credentials`、`~/.config/gcloud/*`、`~/.kube/config`、`~/.docker/config.json`
  - 历史与令牌文件：`~/.bash_history`、`~/.zsh_history`、`.netrc`、`.git-credentials`
- 提示词同时要求模型不要读取上述文件；本地拒绝是最终闸门。
- 计划卡展示的命令与实际执行的命令必须一致（仅外层捕获包装不同）；执行前复核失败即停止，不允许“展示一套、执行另一套”。

### 8.3 模式

| 模式 | M3 行为 |
| --- | --- |
| `auto` | 生成计划 → 立即执行只读步骤；计划卡实时更新 |
| `plan` | 生成计划 → 停在 `draft`，等待「开始执行」；点击后执行 |
| `flow` | 返回 `task_notice`：「边执行模式将在后续版本开放，请切换为自动识别或先计划后执行」；不执行 |

任务运行中锁定模式切换；`agent_set_session_mode` 在运行中返回 `busy`。

`plan` 模式的「开始执行」要求开始时绑定的终端仍在线；若终端已关闭、主机不一致或原计划已失效，返回 `task_notice`，不执行。

## 9. 事件协议

在现有 `AgentChatEvent` 上新增，保留 M2 的 `started / intent / delta / done / stopped / error`：

| 事件 | 载荷 | 说明 |
| --- | --- | --- |
| `plan` | `plan` 完整快照 | 计划生成、步骤状态变化、计划结束 |
| `step_started` | `stepId, title, command, risk, index` | 步骤开始 |
| `step_output` | `stepId, stream, chunk, truncated` | 节流输出；`stream` 固定 `stdout`（PTY 合并流） |
| `step_finished` | `stepId, status, exitCode, durationMs, truncated` | 步骤结束 |
| `task_notice` | `reason` | 无终端、主机不一致、写入拒绝、flow 未开放、重启失效 |
| `conclusion` | `conclusion` JSON | 结论卡；同时写入最终消息 payload |

事件顺序不变量：

- `intent=task` 先于 `plan`；`plan` 先于任何 `step_started`。
- 每个 `step_started` 最多一个 `step_finished`。
- 每个 run 恰好一个终止事件：`done` XOR `stopped` XOR `error`。
- `done/stopped/error` 之前落库助手消息；事件中的 message 与落库一致。

前端承载：

- `intent=task` 到达时，`AgentStore` 创建一条流式助手占位消息；`plan`/`step_*`/`conclusion` 都渲染到这条占位消息里。
- 终止事件用落库消息替换占位消息；刷新或重启后，计划卡与结论卡从消息 `payload` 恢复，事件流不再回放。
- `plan` 模式的「开始执行」继续使用同一条占位消息，不新建消息。

## 10. 前端

### 10.1 AgentStore

- `AgentStreaming` 增加 `plan: AgentPlan | null`、`conclusion: AgentConclusion | null`。
- 处理 `plan / step_started / step_output / step_finished / conclusion`，实时更新当前流式消息。
- `done/stopped/error` 时用落库消息替换流式内容；计划卡从消息 payload 恢复。
- 新增 `startPlan()`：plan 模式下调用 `agentPlanStart(sessionId, onEvent)`，沿用同一套事件处理。
- 运行期间 `status` 复用 `sending/streaming/stopping`；计划模式下生成完等待时回到 `ready`，但保留当前计划。

### 10.2 计划卡

- 放在助手消息内，结构参照原型：
  - 头部：`LIVE PLAN`、版本、状态（草稿/执行中/已完成/已停止）、`已完成/总数`。
  - 标题、host/scope/estimate、进度条。
  - 步骤：状态图标、标题、风险标签、命令、可折叠输出摘要。
  - Footer：plan 模式 `开始执行 / 重新描述`；auto 模式 `执行中`；结束 `已完成 / 已停止`。
- 输出摘要默认折叠，点击展开；超过 64 KiB 显示“已截断”。

### 10.3 结论卡

- 字段：`badge`、`title`、`summary`、`findings[]`、`recommendations[]`、`metrics[]`（label、before、after）。
- 只读任务没有远端变更时，`metrics` 可省略；模型不得编造 before/after。
- 成功才调用模型生成；失败/停止用确定性文案（例如“已停止，已完成 N 步”）。

### 10.4 终端锁提示

- 终端上方显示锁条，含当前 Agent 会话标题与「停止」按钮。
- 锁条不遮挡终端内容；终端仍可滚动、选择、复制。

## 11. 持久化

### 11.1 写入时机

| 时机 | 写入 |
| --- | --- |
| 计划生成 | `agent_runs`（draft）、`agent_run_steps`（pending）、事件 `plan_created` |
| auto 开始 / plan 点击开始 | 运行转 `running`，事件 `run_started` |
| 上下文探测 | 事件 `context_probe`（不建步骤） |
| 步骤开始/结束 | 更新步骤状态/退出码/耗时/输出摘要，事件 `step_started`/`step_finished` |
| 运行结束 | `finish_agent_run(done|stopped)`，事件 `run_finished`，`prune_agent_runs(100)` |
| 终止 | 助手消息落库，payload 含计划快照、结论、用量 |

### 11.2 消息 payload

```json
{
  "status": "done",
  "intent": "task",
  "plan": {
    "id": "plan-...",
    "version": 1,
    "status": "done",
    "title": "只读巡检",
    "host": "prod-web-01",
    "scope": "主机状态",
    "estimate": "3 步",
    "assumptions": [],
    "steps": [
      {
        "id": "s1",
        "title": "检查磁盘",
        "command": "df -h /",
        "risk": "read",
        "status": "done",
        "exitCode": 0,
        "durationMs": 120,
        "outputExcerpt": "...",
        "truncated": false
      }
    ]
  },
  "conclusion": {
    "badge": "完成",
    "title": "只读巡检完成",
    "summary": "...",
    "findings": ["..."],
    "recommendations": ["..."],
    "metrics": []
  },
  "usage": { "promptTokens": 1200, "completionTokens": 300 }
}
```

### 11.3 重启恢复

- `recover_interrupted_agent_runs` 把 running→paused、running 步骤→interrupted、awaiting→pending。
- M3 不做继续执行：UI 对 paused/draft 显示“计划已暂停/已失效，请重新描述”。
- 已落库的步骤输出摘要与结论仍可查看。

### 11.4 保留

- 每次运行结束调用 `prune_agent_runs(100)`；会话保留策略沿用 M1。
- 步骤输出只存脱敏后的截断摘要（每步 4 KiB：头 2 KiB + 尾 2 KiB），不存完整输出；完整输出只在终端与前端内存。

## 12. 上下文与脱敏

### 12.1 上下文探测

- 任务开始先执行可见探测：

```sh
printf '__KLYRO_B_<nonce>__\n'; uname -srm; pwd; printf '__KLYRO_E_<nonce>__:%s\n' "$?"
```

- 结果作为 `os` 与 `cwd` 写入本次运行上下文；终端里能看到这两行输出。
- 探测超时或失败：继续使用保存会话的 host/user/defaultPath，`os` 标“未知”，不阻断任务。
- 探测命令不进入计划步骤，不占用步骤数；以 `context_probe` 事件落库。

### 12.2 计划上下文

- host、user、os、cwd、用户意图。
- 不发送 SSH 密码、私钥、私钥口令、代理密码、known_hosts、SQLite 内容。

### 12.3 结论上下文

- 计划（标题、步骤、命令、退出码）+ 每步输出摘要。
- 每步输出先脱敏，再保留头 2 KiB + 尾 2 KiB；总预算 24k tokens，超出先丢更早步骤输出。
- 不把终端历史 scrollback 发送给模型，只发送本次运行产生的输出。

### 12.4 脱敏

- 发送模型与落库摘要前处理常见模式：`password=`、`token=`、`AWS_SECRET_ACCESS_KEY`、`BEGIN ... PRIVATE KEY`、`Authorization: Bearer`。
- 命中时用 `[已脱敏]` 替换，并在结论消息 payload 标记 `redacted: true`。
- 终端本身仍显示原始输出，不做脱敏（用户自己的终端）。
- 敏感路径在命令执行前就被拒绝（第 8.2 节），不会进入输出与模型上下文；若命令输出仍出现私钥/令牌模式，按上一条脱敏。
- 不把任何敏感文件内容写入 `agent_run_steps.output_excerpt`；若输出命中敏感模式，落库的是脱敏后的文本。

## 13. 错误处理

| 情况 | 用户可见 | 运行状态 | 是否重试 |
| --- | --- | --- | --- |
| 无在线终端 | “请先在终端打开并连接会话” | 不建运行 | 否 |
| Agent 会话已绑定主机且 ≠ 当前终端 | “当前终端与 Agent 会话主机不一致” | 不建运行 | 否 |
| Agent 会话未绑定主机 | 使用当前终端并补全上下文 | 正常 | 不适用 |
| 计划含 write/high | “当前阶段只支持只读任务：第 N 步需要写入权限” | 不建运行 | 否 |
| 计划读取敏感路径 | “当前阶段不允许读取敏感文件：<路径>” | 不建运行 | 否 |
| 模型拒绝（refuse） | 直接展示原因 | 不建运行 | 否 |
| 计划 JSON 非法 | “模型输出不符合格式” | 不建运行 | 修复 1 次 |
| 上下文探测失败 | 无中断，计划继续 | running | 否 |
| 命令非零退出 | 步骤 failed + 结论“执行失败，已停止” | stopped | 否（M5 偏差卡） |
| 命令超时 | 步骤 failed + “步骤超时” | stopped | 否 |
| 用户停止 | 当前步骤 interrupted + “已停止” | stopped | 否 |
| 终端关闭 | 当前步骤 interrupted + “终端已关闭” | stopped | 否 |
| 模型 401/403/404/429/5xx | 沿用 M2 错误分类 | 按发生阶段 | 计划生成 5xx 最多 1 次 |
| 落库失败 | 错误事件，不伪造消息 | 尽力停止 | 否 |

## 14. 测试策略

### 14.1 纯逻辑（Rust）

- marker 解析：回显重复、ANSI、`\r\n`、缺 END、nonce 冲突、截断。
- 只读计划：write/high 拒绝、refuse 协议、JSON 修复 1 次、执行前复核。
- 敏感路径：`/etc/shadow`、`~/.ssh/id_rsa`、`~/.aws/credentials`、`/proc/*/environ` 等即使只读也拒绝，且不产生执行调用。
- 计划一致性：Agent 实际下发的命令与计划卡展示的命令一致（仅捕获包装不同）。
- 任务驱动：auto 自动执行、plan 等待、停止、超时、非零退出、事件顺序、结论 JSON/回退。
- 上下文：探测结果注入、探测失败回退、预算裁剪、脱敏。

### 14.2 Tauri

- fake `TerminalIo`：写命令、tap 注入、锁/解锁、超时、取消、END 缺失。
- 内存 SQLite：run/steps/events 落库、状态迁移、payload、重启归位。
- 命令层：无终端/主机不一致/flow/写入拒绝的 `task_notice`，且不产生 SSH 写入或执行。

### 14.3 前端（vitest）

- AgentStore 处理 `plan/step_*/conclusion`；计划模式等待与开始。
- 计划卡渲染：状态、风险、命令、输出折叠、截断提示。
- 结论卡渲染；错误/停止态。
- 终端锁：运行中不发送输入，结束后恢复。

### 14.4 Live / 人工

- WSL OpenSSH 上跑「磁盘快满了」「nginx 最近有 5xx 吗」「做一次只读巡检」。
- 输出超过 64 KiB 时截断正确；停止可中断；全程无写入命令。
- 终端前台命令清场、锁输入、释放输入可观察。

### 14.5 验收映射

- 「磁盘快满了」「nginx 最近有 5xx 吗」「做一次只读巡检」三条意图在真实主机跑通。
- 输出超过 64 KiB 时正确截断；停止可中断当前命令；全程无写入命令被执行。
- 写入意图在计划阶段被拒绝并给出说明，不进入审批或执行路径。
- 单次运行 token 用量可见；计划卡、结论卡在重启后可从消息 payload 恢复。
- `auto` 自动执行、`plan` 等待「开始执行」两种模式行为符合第 8.3 节。

### 14.6 横切门禁

- `cargo fmt --check`
- `cargo clippy --workspace --all-targets -- -D warnings`
- `cargo test --workspace`
- `tsc --noEmit`
- `npm test`
- `npm run check:styles`
- 生产构建（涉及 UI）

## 15. 与上游设计的偏差

| 上游设计原文 | M3 实际 | 原因 |
| --- | --- | --- |
| §2 执行通道：独立 SSH exec，不共享人类终端 PTY | 使用当前终端 PTY | 用户要求「当前终端执行、所见即所得」 |
| §5.3 终端回显默认不注入 xterm | 命令与输出直接进入终端 | 同上 |
| §5.1 每条命令是独立进程，`cd`/`export` 不跨命令 | 同一交互 shell；子 shell 隔离 + Ctrl+C/Ctrl+U 清场 | 同一条终端连接；仍避免污染用户 shell |
| §7.2 重启后未完成任务停在 paused，可继续 | M3 只恢复展示，不继续执行 | 控制 M3 范围，继续留给 M5 |
| §4.2 `step_output` 节流推送 | 保留；终端实现合并 stdout/stderr 为 `stdout` | PTY 本身合并流 |

实施完成后需要同步更新：

- `docs/superpowers/specs/2026-12-01-v2-agent-program-design.md` 的执行模型与 §5.3。
- `docs/ARCHITECTURE.md` 的执行通道说明。
- `docs/ROADMAP.md` 的 V2-M3 状态与验收记录。

## 16. 待审阅点

请重点看：

1. 终端共享执行的清场与锁输入是否符合预期。
2. 计划卡/结论卡放在助手消息内是否合适。
3. 失败即停止（M3 不做偏差卡）是否可接受。
4. 重启后只展示、不继续执行是否可接受。
5. 是否同意把「独立 exec 通道」偏差写入上游设计文档。
6. 敏感文件只读拦截清单是否够用，是否还要加项目自定义路径。
