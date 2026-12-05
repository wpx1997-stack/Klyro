# Klyro 2.0 Agent 开发设计

> 状态：已确认（2026-12-01）
> 范围：Klyro 2.0（Agent 终端）整体设计 + M0–M6 里程碑拆分
> 配套：`docs/SPEC.md`（v1 产品规格）、`docs/ARCHITECTURE.md`（v1 技术基线）、`docs/ROADMAP.md`（路线图）
> UI 参照：`prototype/v2/`（只作视觉与交互参照，不参与构建）

## 1. 背景与目标

Klyro 1.0.x 是稳定版，只做缺陷修复。2.0 把 Agent 做进终端：用户在已连接的 SSH 会话里用自然语言描述目标，Agent 生成可见计划，按步骤执行命令，根据结果判断下一步；写入与高风险操作必须确认；失败时暂停并给出偏差说明；全过程可中断、可回放。

**成功标准（用户视角）：**

1. 描述目标后能看懂「准备做什么、为什么、影响什么」。
2. 只读步骤自动执行；写入步骤在命令真正发出前停下来等确认。
3. 失败时能看到预期、实际与原因，并选择重试、跳过或终止。
4. 任务结束后会话不关闭，可以继续下一件事。
5. 任何一次运行都能在历史里只读回放，不需要重新执行命令。

**非目标（2.0 不做）：**

- 跨会话、跨主机的批量编排。
- 本地模型 / Ollama 专用适配（只允许通过 OpenAI 兼容地址接入，不做安装、下载与性能适配）。
- SFTP 文件读写工具、文件内容上传给模型。
- 常驻 Agent shell、交互式命令（`vim`、`top`、需要输入密码的 `sudo`）。
- 后台自主运行、定时任务、团队策略中心、云端审计与遥测。

## 2. 已确认决策

| 决策 | 选择 | 影响 |
| --- | --- | --- |
| 模型接入 | 云端 API + BYOK（OpenAI 兼容） | 无自建后端；Key 只存本机凭据库；上下文会发往用户选择的模型服务 |
| 执行边界 | 当前会话、单主机 | 复用现有 SSH 连接；不做跨主机调度 |
| 默认自主度 | 只读自动，写入确认 | 只读白名单命令自动执行；写入与高风险逐步审批 |
| 运行时 | 现有 Rust + Tauri，单安装包 | 不引入 Python / Node sidecar，不加本地服务 |
| 执行通道 | 独立 SSH exec 通道 | 不共享人类终端 PTY；结果可判定、可超时、可取消 |
| 终端回显 | 默认不注入 xterm | Agent 命令与输出显示在 Agent 面板与回放；不伪造 shell 历史 |
| 危险命令 | 硬拒绝，不提供「确认后执行」 | `rm -rf /`、`mkfs`、`dd of=/dev/*`、关机/重启等直接拦截 |
| 首版 Provider | DeepSeek + OpenAI 兼容自定义地址 | 通义 / Moonshot / Ollama 走兼容地址；不做专用 SDK |

## 3. 技术栈

### 3.1 方案对比

| 方案 | 做法 | 结论 |
| --- | --- | --- |
| **A. Rust Agent 核心** | 新 crate 负责模型请求、计划状态机、风险判定、工具循环；TS 只渲染 | **采用** |
| B. TypeScript 编排 | 前端调模型 API，Tauri 只执行命令 | 不采用：Key 进前端、CORS/证书不可控、风险策略可绕过、无法 CLI 验证 |
| C. Rust 传输 + TS 循环 | Rust 只做 HTTP 代理，计划和工具循环在前端 | 不采用：每个 token/工具结果跨 IPC，取消、重试、状态出现双份事实源 |

选 A 的依据：

- **安全边界**：API Key、命令风险判定、审批令牌必须在前端改不动的位置；Rust 是唯一选择。
- **协议可达性**：WebView 直连多数模型厂商会被 CORS 拦截；Rust 的 HTTP 客户端没有这个问题。
- **可验证性**：计划状态机、风险分类、SSE 解析都是纯逻辑，可在 CLI 与单测中验证，不需要 UI；这与 v1 用 `ssh-probe` 先跑通 SSH 是同一逻辑。
- **交付形态**：继续单 exe、无额外进程，符合「轻快、本地优先」的定位。

### 3.2 选型表

| 层 | 选型 | 说明 |
| --- | --- | --- |
| Agent 核心 | 新 crate `crates/klyro-agent` | 不依赖 Tauri；Provider、计划状态机、风险引擎、上下文、工具循环 |
| 模型协议 | OpenAI 兼容 Chat Completions + SSE | 一套协议覆盖 OpenAI / DeepSeek / 通义兼容模式 / Moonshot / Ollama |
| HTTP | `reqwest`（rustls）+ `tokio` + `futures-util` | 不引厂商 SDK；自写 SSE 解析，避免额外依赖 |
| 结构化输出 | JSON Schema + 一次解析修复重试 | 计划必须可校验；模型不支持 `json_schema` 时降级为 prompt + JSON 解析 |
| 命令执行 | `klyro-core::SshClient::start_command` | 非 PTY exec 通道；现有实现已支持流式读取、退出码、`close()` 取消 |
| 风险策略 | Rust 规则引擎（权威） | 三档风险 + 硬拒绝清单；模型的风险标注只作参考；未知命令按高风险处理 |
| 状态与事件 | `AgentEvent` 事件流 | Tauri `Channel` 推前端；事件落库，回放与审计共用 |
| 存储 | SQLite（`klyro-store`） | 会话 / 消息 / 运行 / 步骤 / 事件五张表；沿用现有迁移机制 |
| 凭据 | `keyring` | `agent:<profile-id>:api-key`，与现有会话密码同一套机制 |
| 前端 | TS + Vite，不引 React | 复用现有语义 token 与组件风格；原型只作视觉参照 |
| 测试 | Rust 单测 + 本地 mock SSE + `agent-probe` live + vitest | CI 不依赖真实 API，不产生费用 |

### 3.3 新增依赖

- `crates/klyro-agent`：`reqwest`（`rustls-tls` + `json` + `stream`）、`futures-util`、`serde`、`serde_json`、`thiserror`、`tokio`、`sha2`（审批命令哈希）。
- `tools/agent-probe`：`klyro-agent`、`klyro-core`、`tokio`、`clap`（或手写参数解析，按现有 `ssh-probe` 风格）。
- `src-tauri`：`klyro-agent`（新增 workspace member 依赖）；不新增网络库。
- `klyro-store`：无新增依赖（沿用 `rusqlite`、`serde`）。
- 前端：不新增运行时依赖；回放与面板复用现有 DOM/TS 结构。

## 4. 架构

```text
┌────────────────────────────────────────────────────────────┐
│ Frontend（WebView2）                                       │
│  Agent 面板：会话 / 计划卡 / 审批 / 偏差卡 / 回放 / 设置    │
└───────────────┬────────────────────────────────────────────┘
                │ Tauri commands（agent_send / approve / stop）
                │ Channel<AgentEvent>（流式文本、计划、步骤、审批）
┌───────────────▼────────────────────────────────────────────┐
│ src-tauri                                                   │
│  AgentManager：按 terminalId 持有 AgentRuntime              │
│  commands/agent.rs：薄适配层                                │
│  vault：Agent API Key（OS 凭据库）                          │
└───────┬──────────────────────────────┬─────────────────────┘
        │ Rust API                     │ SQLite
┌───────▼──────────────────┐   ┌───────▼─────────────────────┐
│ crates/klyro-agent       │   │ crates/klyro-store          │
│  provider（OpenAI 兼容） │   │  agent_sessions / messages  │
│  plan（状态机/修订）     │   │  agent_runs / steps / events│
│  risk（分级/硬拒绝）     │   └─────────────────────────────┘
│  context（预算/脱敏）    │
│  exec（CommandRunner）   │
└───────┬──────────────────┘
        │ HTTPS（用户所选 Provider）
        │
┌───────▼──────────────────┐
│ OpenAI 兼容模型服务       │
└──────────────────────────┘

CommandRunner 实现（src-tauri）→ klyro-core::SshClient::start_command
                                      → 当前会话的 SSH 连接（独立 exec 通道）
```

### 4.1 crate 边界

- `klyro-agent` 不依赖 Tauri、不依赖 `russh`；只定义 `CommandRunner` trait，由调用方注入实现。
- `AgentRuntime` 负责一次会话内的对话、当前计划、当前运行与取消令牌；不直接读写数据库。
- `src-tauri::AgentManager` 负责绑定 `terminalId`、拿 `Arc<SshClient>`、落库、发事件。
- 计划状态机与风险引擎是纯函数/纯结构，单测覆盖，不依赖网络与 SSH。

### 4.2 核心接口（设计级）

```rust
#[async_trait]
pub trait CommandRunner: Send + Sync {
    async fn run(
        &self,
        request: CommandRequest,
        cancel: CancelToken,
    ) -> Result<CommandOutput, AgentError>;
}

pub struct CommandRequest {
    pub command: String,
    pub cwd: Option<String>,
    pub timeout: Duration,
    pub max_output_bytes: usize,
}

pub struct CommandOutput {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: Option<u32>,
    pub truncated: bool,
    pub duration_ms: u64,
}
```

非 UTF-8 输出用 lossy 转换供模型与展示使用，同时在 `CommandOutput` 标记编码异常；原始字节只用于截断判断，不落库。

`AgentEvent`（serde tag 区分，前端按类型渲染）：

| 事件 | 载荷 | 用途 |
| --- | --- | --- |
| `assistant_delta` | `text` | 流式回答 / 说明 |
| `assistant_done` | `message_id` | 一轮回答结束 |
| `plan_updated` | `plan` | 计划生成、版本更新、步骤状态变化 |
| `step_started` | `step_id, command, risk` | 步骤开始 |
| `step_output` | `step_id, stream, chunk` | 命令输出（节流后推送） |
| `step_finished` | `step_id, status, exit_code, duration_ms, truncated` | 步骤结束 |
| `approval_required` | `step_id, command, risk, impact` | 等待用户确认 |
| `deviation` | `step_id, expected, actual, cause, options` | 结果与预期不一致 |
| `plan_revised` | `version, changes` | 计划修订 |
| `run_finished` | `status, summary` | 运行结束 |
| `usage` | `prompt_tokens, completion_tokens` | 成本可见 |
| `error` | `code, message` | 可分类错误 |

### 4.3 Tauri 命令

| 命令 | 说明 |
| --- | --- |
| `agent_get_settings` / `agent_update_settings` | 读取/保存 Provider 配置（不含 Key） |
| `agent_set_api_key` / `agent_clear_api_key` | 写入/清除 OS 凭据库 |
| `agent_test_connection` | 用当前配置发一次最小请求，区分鉴权、模型、网络错误 |
| `agent_send` | 发送用户意图，绑定 `terminalId` |
| `agent_stop` | 取消当前运行（关闭 exec 通道 + 取消模型请求） |
| `agent_approve` / `agent_skip_step` | 批准/跳过当前高风险步骤，可带编辑后的命令 |
| `agent_new_session` / `agent_list_sessions` / `agent_open_session` / `agent_delete_session` | 会话管理 |
| `agent_get_run` | 读取一次运行的步骤、事件与摘要（回放） |

## 5. 执行模型

### 5.1 独立 exec 通道

- 每个命令通过 `SshClient::start_command` 在当前 SSH 连接上开独立 exec 通道，不经过人类终端 PTY。
- 命令以 `cd <cwd> && <command>` 包装；`cwd` 由 Agent 工具参数传入，默认使用会话 `defaultPath` 或 `~`。
- 每条命令是独立进程：`export`、alias、`cd` 不跨命令持久。系统提示要求模型使用绝对路径，或显式传 `cwd`。
- 不分配 PTY：需要交互输入的命令（`sudo` 密码、`vim`、`top`、`read`）会失败或行为异常；Agent 必须把失败原因告诉用户并建议手动执行。
- 命令串行执行；同一终端同一时间只允许一个 Agent 运行。

### 5.2 命令生命周期

1. 模型提出命令与 `cwd`。
2. 风险引擎分类（不信任模型的风险标注）。
3. `read` 直接执行；`write` / `high` 进入审批，审批通过后执行；硬拒绝命令不执行。
4. `start_command` 打开通道，按块读取 stdout/stderr，累计输出并节流推送前端。
5. 超时、用户停止、终端关闭都会 `close()` 通道；读取结束记录退出码与耗时。
6. 结果回填步骤，交给模型判断下一步或生成结论。

### 5.3 与人类终端的关系

- 人类终端保持纯净：Agent 不写入 xterm，避免伪造 shell 历史、`Ctrl+C`/`↑` 行为不一致。
- Agent 面板展示命令、输出摘要、审批与结论；回放展示完整事件时间线。
- 用户可以在 Agent 运行时继续使用终端；Agent 的 exec 通道与 PTY 互不影响。若同一远端状态被双方同时修改，以审批与审计记录为准，2.0 不做锁。

### 5.4 超时、取消与上限

| 项 | 默认值 | 说明 |
| --- | --- | --- |
| 只读命令超时 | 30 s | 超时即关闭通道，标记失败 |
| 写入命令超时 | 120 s | 可在设置中调整上限 |
| 单命令输出 | 64 KiB / 流 | 超出保留头部 + 尾部并标记截断 |
| 单计划步骤 | 20 步 | 超过要求模型收敛或拒绝生成 |
| 单次运行时长 | 15 min | 到时暂停并提示 |
| 计划修订 | 最多 3 次 | 防止无限修复循环 |
| 上下文预算 | 24k tokens（估算） | 超出先丢旧工具输出，再丢旧对话 |

## 6. 安全与风险策略

### 6.1 三档风险

| 档位 | 执行策略 | 示例 |
| --- | --- | --- |
| `read` | 白名单内自动执行 | `ls`、`cat`、`head`、`tail`、`grep`、`find`（无删除/执行）、`df`、`du`、`free`、`uptime`、`ps`、`systemctl status`、`journalctl`、`ss`、`ip`、`uname`、`whoami`、`date`、`docker ps` |
| `write` | 逐步审批 | `systemctl restart/reload`、`mkdir`、`touch`、`cp`、`mv`、`chmod`、`chown`、`sed -i`、输出重定向 `>`、`tee` |
| `high` | 逐步审批 + 影响说明 | `rm`、`rmdir`、`kill`、`pkill`、`truncate`、`dd`（非设备）、`iptables`、`ufw`、`useradd/userdel`、`passwd`、`crontab`、`systemctl disable/mask`、包管理安装/卸载、`docker rm/rmi`、`kubectl delete`、任何 `sudo` 包装 |

- 白名单之外的命令一律按 `high` 处理（fail-safe）。
- 白名单按「命令 + 关键参数」匹配；同一命令的写入型参数按写入或高风险处理，例如 `find -delete/-exec`、`journalctl --vacuum-*`、`systemctl status` 之外的 systemctl 子命令。
- 模型返回的 `risk_hint` 只用于展示解释，最终档位由规则引擎决定。
- 命令被拆分为 `&&`、`||`、`;`、`|`、换行的段，按最高档位计；`sudo` 前缀使档位提升到 `high`。
- `eval`、`bash -c`、`sh -c`、命令替换（`$(...)`、反引号）无法可靠分类，按 `high` 处理并展示原始命令。

### 6.2 硬拒绝清单

以下模式直接拒绝，不进入审批，也不发送到远端：

- `rm -rf /`、`rm -rf /*`、`rm -rf ~`、`rm -rf /home`、`rm -rf /etc` 及其等价写法。
- `mkfs`、`wipefs`、`fdisk`、`parted`、`dd of=/dev/*`。
- `shutdown`、`reboot`、`poweroff`、`halt`、`init 0`、`init 6`。
- fork bomb（`:(){` 形态）、`chmod -R 777 /`、`chown -R ... /`、`> /dev/sd*`。
- `curl ... | sh`、`wget ... | sh`、`eval "$(curl ...)"`。

硬拒绝给用户明确原因，并建议手动执行或改写命令。

### 6.3 审批

- 审批绑定 `run_id + step_id + command_sha256`，一次性有效。
- 用户编辑命令后，哈希变化，必须重新分类并重新审批。
- 批准接口只能由 UI 命令触发，模型没有任何「自我批准」工具。
- 审批、跳过、停止、执行失败全部写入运行事件，供回放与审计。
- `flow` 模式不能绕过审批；任何写入/高风险命令都必须等待同一个审批通道。

### 6.4 上下文与隐私

- 发送给模型的内容：用户意图、当前计划、命令与截断后的输出、主机/用户/系统/工作目录等会话元数据。
- **不发送**：SSH 密码、私钥、私钥口令、代理密码、known_hosts、SQLite 内容、未打开的文件内容。
- 输出中的常见秘密模式（`password=`、`token=`、`AWS_SECRET_ACCESS_KEY`、`BEGIN ... PRIVATE KEY`）做尽力脱敏，并在运行记录中标记「已脱敏」。
- 首次使用展示一次隐私说明：上下文会发往所选模型服务，除该服务外无遥测。
- 不做静默上传、不做云端存储；所有会话与运行记录只在本机 SQLite。

### 6.5 资源与成本

- 每次运行显示 token 用量；不内置价格表，避免给出过时的费用结论。
- 模型请求失败的安全重试仅限「生成计划/分类」这类无副作用调用，最多 1 次；命令执行不自动重试。
- 429 读取 `Retry-After`，提示用户稍后重试；401/403 引导检查 Key；404 引导检查 Base URL 与模型名。

## 7. 计划状态机与三种模式

### 7.1 状态

计划状态：`draft`、`running`、`awaiting`、`deviation`、`paused`、`done`、`stopped`；主要迁移见下表。

| 状态 | 含义 | 允许动作 |
| --- | --- | --- |
| `draft` | 计划已生成未开始 | 开始、重新描述 |
| `running` | 正在执行 | 停止 |
| `awaiting` | 等待高风险审批 | 批准、跳过此步、停止 |
| `deviation` | 结果与预期不一致 | 重试（可能改命令）、跳过、终止 |
| `paused` | 应用重启后恢复的未完成任务 | 继续、结束 |
| `done` | 完成 | 回放、继续新任务 |
| `stopped` | 用户停止或跳过核心步骤 | 回放、继续新任务 |

步骤状态：`pending / running / awaiting / done / failed / skipped / interrupted`。

### 7.2 恢复与修订

- 应用重启后：`running → paused`，`running` 步骤 → `interrupted`，`awaiting` 步骤 → `pending`；继续前绝不自动执行命令。
- 失败恢复只允许由用户选择触发；修订会提升计划版本（v1 → v2），保留历史版本。
- 修订可以修改当前步骤命令、追加验证步骤；新增的写入步骤仍需审批。
- 偏差卡必须展示：预期、实际、原因、可选动作；原因由模型生成但不得编造命令输出。

### 7.3 三种模式

| 模式 | 行为 | 写入策略 |
| --- | --- | --- |
| `auto` 自动识别 | 先分类：问答直接回答；任务生成计划并自动开始 | 只读自动；写入/高风险审批 |
| `plan` 先计划后执行 | 只生成计划，用户点「开始执行」后才运行 | 计划级确认 + 高风险二次确认 |
| `flow` 边执行边观察 | 不预先出完整计划；一次一条命令，按结果决定下一条 | 只读自动；写入/高风险审批 |

- 模式只影响本轮处理方式，不改变会话、历史与已生成计划。
- 任务运行中锁定模式切换；结束后恢复可选。
- `flow` 模式仍记录步骤与事件，结论卡可回放。

## 8. 数据模型

### 8.1 SQLite（迁移 `005_agent.sql`）

```sql
agent_sessions(
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  chat_mode TEXT NOT NULL DEFAULT 'auto',
  terminal_session_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)

agent_messages(
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  role TEXT NOT NULL,              -- user | assistant | system
  content TEXT NOT NULL,           -- 展示文本
  payload TEXT,                    -- plan / deviation / conclusion JSON
  created_at TEXT NOT NULL
)

agent_runs(
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  intent TEXT NOT NULL,
  host TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  summary TEXT
)

agent_run_steps(
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  title TEXT NOT NULL,
  command TEXT NOT NULL,
  risk TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at TEXT,
  ended_at TEXT,
  exit_code INTEGER,
  output_excerpt TEXT,
  approval_at TEXT
)

agent_run_events(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  at TEXT NOT NULL,
  type TEXT NOT NULL,
  payload TEXT NOT NULL
)
```

索引：`agent_sessions(updated_at)`、`agent_messages(session_id, seq)`、`agent_runs(session_id, started_at)`、`agent_run_steps(run_id, seq)`、`agent_run_events(run_id, seq)`。

`agent_messages.payload` 存会话恢复所需的计划快照；`agent_run_events` 存运行审计与回放所需的事件流。两者用途不同，允许少量冗余。

### 8.2 设置与凭据

- `AppSettings` 增加 `agent` 字段：启用开关、当前 profile id、profile 列表（name、preset、base_url、model）、默认模式、步骤/超时/输出上限。
- **API Key 不进 SQLite**：`keyring` service `klyro`，account `agent:<profile-id>:api-key`。
- 删除 profile 时同步删除对应 Key；切换 profile 不复制 Key。

### 8.3 保留策略

- 最多保留 50 个会话、100 次运行；超出按 `updated_at` 最旧删除并级联。
- 单次运行的事件与输出摘要设上限；完整终端输出不落库，只存截断摘要。
- 会话删除是物理删除；UI 提供单条删除，不做「回收站」。

## 9. 模型交互

### 9.1 Provider

- 统一 `POST {base_url}/chat/completions`，`Authorization: Bearer <key>`；流式仅用于问答回答与 `flow` 模式的文本说明，分类与计划生成使用非流式。
- 预设：OpenAI、DeepSeek、通义（DashScope 兼容模式）、Moonshot、自定义（任意 OpenAI 兼容地址，含 Ollama `/v1`）。
- 能力探测：首次测试连接时验证模型存在、是否支持流式与工具调用；不支持工具调用时，`flow` 模式降级为 JSON 动作协议或提示用户换模型。
- 超时：连接 10 s、首 token 30 s、整体 120 s；可取消。

### 9.2 意图分类与回答

分两次调用，职责清晰：

1. **分类调用**（非流式，`max_tokens` 很小）只判断意图，输出 JSON：

```json
{
  "kind": "reply | task | clarify",
  "title": "任务标题（kind=task 时）",
  "needs_more_info": "还缺什么（kind=clarify 时）"
}
```

2. `kind=reply` 时再发起**回答调用**（流式），回答内容不塞进 JSON，直接按 token 推送；`kind=task` 进入计划生成；`kind=clarify` 直接把澄清问题返回给用户。

- 分类与问答不执行命令。
- 无法判断时返回 `clarify`，给出 2–3 个可选目标，不猜测执行。
- 分类调用失败时按 `reply` 处理并提示用户重试，不进入执行路径。

### 9.3 计划生成

非流式结构化输出，Schema 校验：

```json
{
  "title": "清理 /var/log 旧日志并验证 nginx",
  "scope": "/var/log · 保留 7 天",
  "estimate": "5 步",
  "assumptions": ["只删除 7 天前的 *.gz", "删除前确认"],
  "steps": [
    {
      "title": "检查磁盘与日志占用",
      "command": "df -h / && du -sh /var/log",
      "risk_hint": "read",
      "why": "先量化空间缺口",
      "impact": ""
    }
  ]
}
```

- 步骤数 1–20；命令非空、长度 ≤ 4096；标题非空。
- 解析失败时把错误信息回给模型，要求只输出合法 JSON，最多修复 1 次；仍失败则向用户报错，不执行任何命令。
- 计划生成后再由风险引擎逐条标注最终档位，覆盖 `risk_hint`。

### 9.4 边执行（flow）

- 工具集最小化：`run_command { command, cwd?, purpose? }`，以及内部 `finish { summary }`。
- 模型一次只能提出一个工具调用；执行结果回填后模型再决定下一步。
- 审批在工具调用真正执行前插入；等待期间暂停循环。
- 迭代上限 20 次；达到上限要求模型总结并结束，不无限循环。

### 9.5 上下文预算

- 估算 token：ASCII 约 4 字符/token，中文约 1.5 字符/token，取保守值。
- 优先级：系统提示 > 当前计划 > 最近 6 轮对话 > 最近 10 条工具结果 > 更早历史。
- 工具输出先保留头 2 KiB + 尾 2 KiB，中间标注截断与总行数；仍超预算时整条丢弃更早结果。
- 不把完整终端 scrollback 发送给模型；只发送本次运行产生的输出。

### 9.6 错误映射

| 情况 | 用户可见提示 | 是否重试 |
| --- | --- | --- |
| 401/403 | API Key 无效或无权限 | 否 |
| 404 | Base URL 或模型名不存在 | 否 |
| 429 | 触发限流，附等待时间 | 否（用户手动） |
| 5xx | 模型服务暂时不可用 | 计划生成最多 1 次 |
| 超时/断流 | 请求中断，可重试 | 计划生成最多 1 次；命令不重试 |
| JSON 解析失败 | 模型输出不符合格式 | 修复 1 次 |
| 命令非零退出 | 偏差卡 | 由用户选择 |

## 10. 里程碑

每个里程碑都是可独立验证的竖切；详细实施计划在上一阶段验收后编写，不一次性写七份。

### M0 · Agent 核心 CLI 探针

**目标：** 不碰 UI，先验证最高风险链路：模型 → 结构化计划 → 风险策略 → SSH 执行 → 结果判断。

**交付：**

- `crates/klyro-agent`：OpenAI 兼容流式客户端、SSE 解析、计划 Schema、状态机、风险引擎、`CommandRunner` trait。
- `tools/agent-probe`：输入意图，打印计划；只读步骤自动执行；写入需 `--approve <hash>`；`--dry-run` 只生成计划。
- 本地 mock SSE 服务器：正常流、401/429/5xx、断流、畸形 JSON、工具调用。
- 风险引擎表驱动测试：白名单、写入、高风险、硬拒绝、sudo 提升、命令分段。

**验收：**

- 对 WSL sshd 执行「做一次只读巡检」，生成合法计划并完成只读步骤，退出码与摘要正确。
- `rm -rf /` 硬拒绝；`systemctl restart nginx` 无审批不执行；审批哈希与命令绑定。
- 401/429/超时/断流错误可区分；`cargo fmt/clippy/test` 通过。

### M1 · 配置、凭据与数据层

**目标：** 模型可配置、Key 安全落库、运行数据可持久化。

**交付：**

- 设置页「Agent」标签：Provider 预设、Base URL、模型、API Key、测试连接、默认模式。
- keyring 读写与删除；`AppSettings.agent`。
- `klyro-store` 迁移 `005_agent.sql`、五个仓储与单元测试。
- Tauri 配置命令与测试连接命令。

**验收：**

- 重启应用后配置仍在；数据库与 app-data 字节扫描不到 API Key。
- 测试连接可区分鉴权失败、模型不存在、网络不可达。
- 从 1.0.1 数据库升级后原有会话、设置、known_hosts 不受影响。

### M2 · Agent 面板与问答会话

**目标：** 建立 Agent 的交互容器与最小价值：问答、流式输出、会话历史。

**交付：**

- 右侧可折叠 Agent 面板、输入框、模式入口、状态指示、停止生成。
- 流式回答渲染、错误态、空状态、建议问题。
- 会话新建/切换/删除/历史列表；消息持久化。
- 意图分类：问答/澄清；任务意图在本阶段提示「任务执行能力将在下一阶段开放」。

**验收：**

- 问答可流式返回，停止按钮 1 s 内生效。
- 重启后会话与消息恢复；任务执行路径断言不产生任何 `start_command` 调用。
- 面板折叠、主题、密度与现有工作区一致。

### M3 · 计划与只读执行

**目标：** 完成「任务 → 计划 → 只读执行 → 结论」的价值闭环。

**交付：**

- 计划生成与实时计划卡（步骤、风险、理由、进度）。
- 只读白名单命令自动执行；步骤输出节流展示；退出码与耗时记录。
- 任务状态栏、停止、结论卡（前后指标、变更、建议）。
- 上下文构建：主机/用户/系统/工作目录/最近输出。
- 本阶段计划生成被约束为只读；需要写入的意图明确回复「当前阶段只支持只读任务」，不生成不可执行的写入计划。

**验收：**

- 「磁盘快满了」「nginx 最近有 5xx 吗」「只读巡检」三条意图在真实主机跑通。
- 输出超过 64 KiB 时正确截断；停止可中断当前命令；全程无写入命令被执行。
- 写入意图在计划阶段被拒绝并给出说明，不进入审批或执行路径。
- 单次运行 token 用量可见。

**实施记录（2026-12-02）：** M3 最终采用「当前终端共享执行」，取代本文原先设想的独立 SSH exec 通道：命令写入当前活动终端的 PTY，输出经终端 tap 旁路并用唯一 marker 捕获退出码；计划卡展示干净命令，终端里可见捕获包装。计划任一写入/高风险步骤整份拒绝；敏感路径即使只读也拒绝。auto 模式生成后立即执行，plan 模式停在草稿并复用同一条助手消息等待「开始执行」；flow 在 M3 明确提示未开放。运行期间后端 `terminal_write` 返回 `busy`，前端同时停止发送输入并显示锁条。运行、步骤、事件立即落库；单命令输出 64 KiB 头尾截断，发送模型与落库前脱敏。详细实施计划见 `docs/superpowers/plans/2026-12-02-v2-m3-plan-readonly.md`。

### M4 · 写入审批与安全策略

**目标：** 让 Agent 能安全地改变远端状态。

**交付：**

- 写入/高风险审批卡：命令可编辑、影响说明、批准/跳过/停止。
- 审批令牌（run + step + command hash，一次性）；编辑后重新分类、重新审批。
- 硬拒绝清单落地，前端不可绕过；审批/跳过/停止写入运行事件。
- 写入命令超时、输出上限、串行执行。

**验收：**

- 写入命令在批准前不发送；编辑为另一条写入命令后必须再次批准。
- 硬拒绝命令永不发送，并给出可理解原因。
- 同一终端同时只允许一个 Agent 运行；终端关闭时运行被取消并标记。

### M5 · 偏差处理、计划修订与回放

**目标：** 失败可恢复，过程可审计。

**交付：**

- 偏差检测：非零退出、超时、输出错误模式；偏差卡（预期/实际/原因/选项）。
- 重试（可改命令，写入需重新审批）、跳过、终止。
- 计划版本 v1 → v2 修订、新增验证步骤、历史版本保留。
- 运行历史与只读回放：时间线、事件、终端回放、播放/暂停/倍速/跳转。

**验收：**

- 构造失败场景（权限不足/命令不存在）时暂停并给出偏差卡，不继续执行后续步骤。
- 重试成功后计划变为 v2，新增验证步骤并记录变更。
- 回放与运行事件一致，回放过程不产生任何 SSH 命令。

### M6 · 三模式、加固与 2.0 发布

**目标：** 达到可发布质量。

**交付：**

- `auto` / `plan` / `flow` 完整语义；任务中锁定切换；Esc 中断。
- 上下文预算、输出截断、脱敏、步数/时长/修订/频率上限。
- 建议问题、错误 UX、首次隐私说明、token 用量。
- 端到端验收脚本与 WSL sshd live 测试；性能与内存记录。
- 文档更新：`SPEC.md`、`ARCHITECTURE.md`、`ROADMAP.md`、`README.md`；2.0.0 打包。

**验收：**

- 三条真实场景（清理日志、nginx 5xx、重启 nginx）全部通过，包含一次失败恢复与一次硬拒绝。
- `cargo fmt --check`、`cargo clippy -D warnings`、`cargo test --workspace`、`tsc --noEmit`、vitest、样式检查、生产构建全部通过。
- 安装包可启动；1.0.x 维护线不受影响。

### 横切门禁（每个里程碑结束）

- `cargo fmt --check`
- `cargo clippy --workspace --all-targets -- -D warnings`
- `cargo test --workspace`
- `tsc --noEmit`
- `npm test`（vitest）
- `npm run check:styles`
- 涉及 UI 的里程碑追加生产构建

## 11. 测试策略

- **Rust 单测**：风险分级与硬拒绝（表驱动）、计划状态迁移、审批哈希、SSE 分块解析、JSON 修复、上下文裁剪、输出截断。
- **Mock Provider**：本地 HTTP/SSE 服务器，覆盖正常流、工具调用、401/403/404/429/5xx、断流、畸形 JSON；CI 默认使用，不产生费用。
- **Live 测试**：`tools/agent-probe` 对 WSL OpenSSH，`#[ignore]` + 环境变量，与 v1 live 测试同一套约定。
- **Tauri 层**：内存 SQLite + fake `CommandRunner`，验证命令、事件顺序、审批令牌、重启恢复。
- **前端**：vitest 覆盖事件 reducer、计划卡状态、审批/偏差交互、回放时间线；jsdom 无布局时按现有约定兜底。
- **人工验收**：按 `tools/test-ssh/README.md` 起测试服务器，跑三条场景与失败恢复。

## 12. 风险与缓解

| 风险 | 机制 | 缓解 |
| --- | --- | --- |
| 模型计划质量不稳定 | JSON Schema + 修复重试 + 只读先行 | M0 用真实主机验证；M4 再开放写入 |
| Provider 兼容性差异 | 只依赖 OpenAI 兼容子集；能力探测 | 首版只承诺 DeepSeek/OpenAI；其他地址明确提示 |
| 命令分类被绕过 | 未知命令按高风险；硬拒绝；sudo 提升 | 明确「不是沙箱」；审批是最后闸门；后续可加策略文件 |
| `sudo`/交互命令失败 | 无 PTY；错误可识别 | 偏差卡提示手动执行；不做密码代填 |
| 终端状态不一致 | 不注入 xterm；cwd 显式传递 | 文档写清限制；后续可评估持久 Agent shell |
| 上下文泄密 | 最小上下文 + 脱敏 + 无遥测 | 首次隐私说明；输出截断；不读文件内容 |
| 成本失控 | BYOK + token 用量 + 步数/时长上限 | 用户自控 Key；运行前可见计划规模 |
| 范围膨胀 | 非目标清单 | 多主机/本地模型/SFTP 工具全部推迟 |

## 13. 明确不做（2.0）

- 多主机、跨标签编排、批量执行。
- 本地模型专用适配、内置模型代理与订阅计费。
- SFTP 文件读取/写入工具、文件内容上传。
- 常驻 Agent shell、PTY 共享、交互式命令与密码代填。
- 后台自主运行、定时任务、触发器。
- 团队策略中心、云端审计、遥测、账号体系。
- 自动安装依赖、自动修改系统配置模板。

## 14. 验收总则

2.0 完成的判定：

1. 用户能在真实 SSH 会话里完成「描述目标 → 查看计划 → 只读自动执行 → 写入审批 → 失败恢复 → 结论 → 回放」全流程。
2. 任何写入命令在批准前都没有离开本机；硬拒绝命令永不发送。
3. 应用重启后未完成任务停在 `paused`，继续前不执行命令。
4. 运行记录、审批与偏差全部可在回放中复现，回放不重新执行命令。
5. 全部横切门禁通过；1.0.x 维护线不受影响；文档与版本号一致。
