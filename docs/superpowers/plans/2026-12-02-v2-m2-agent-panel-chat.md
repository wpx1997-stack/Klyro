# Klyro V2-M2 Agent 面板与问答会话 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在现有工作区提供可折叠的 Agent 面板，完成「输入问题 → 意图分类 → 流式回答 / 澄清 / 任务提示 → 持久化 → 可停止」的最小闭环，并保证任务意图不触碰任何 SSH 执行通道。

**状态：** 已完成（2026-12-02）。真实 GUI 验收结果与未验证项见 Task 11 与 `docs/ROADMAP.md`。

**Architecture:** `klyro-agent` 新增纯逻辑 `chat` 模块（分类、上下文预算、驱动状态机、事件）；`src-tauri` 新增 `AgentChatManager`（按会话串行、取消注册表）与五个会话/聊天命令，命令层负责配置校验、落库和 `Channel<AgentChatEvent>`；前端新增 `src/agent/`（store + panel）并挂到工作区右侧，复用现有语义 token 与组件风格。

**Tech Stack:** Rust 2021（`src-tauri` 为 edition 2024）、`tokio`（`sync`/`time`）、Tauri 2 `Channel`、`klyro-store` 现有 Agent 仓储、TypeScript + Vite + vitest（jsdom）。

---

## 范围

**本计划只做 V2-M2：**

- 右侧可折叠 Agent 面板：会话下拉、新建、删除、模式入口、消息列表、输入框、发送、停止、错误态、空状态、建议问题、未配置引导。
- 流式回答渲染；停止在 1 s 内生效；会话与消息重启后恢复。
- 意图分类 `reply / clarify / task`；`task` 固定回复「任务执行能力将在下一阶段开放」，不发起第二次模型请求。
- 消息持久化：用户消息先落库，助手消息在完成/停止/错误时落库；流式增量不逐条落库。

**不做（留给后续里程碑或明确排除）：**

- 计划生成、命令执行、审批、偏差、回放（M3–M5）。M2 的聊天路径不得引用 `CommandRunner`、`start_command`、`klyro_core`。
- 多 Provider profile 管理 UI、模型能力探测、Markdown 渲染、消息编辑/复制、跨会话并发生成。
- 首 token 30 s 独立超时（见偏差 D2）。

## 与设计的偏差（需要用户批准）

| 编号 | 设计原文 | 本计划 | 理由 |
| --- | --- | --- | --- |
| D1 | §8 一次运行写 `agent_runs / agent_run_steps / agent_run_events` | M2 只写 `agent_messages`；`run_id` 仅存内存并在消息 `payload` 中记录 | M2 不执行命令，run/step 没有语义；提前写空运行会让 M3 的回放和状态机出现两套事实源 |
| D2 | §9.1 首 token 30 s 超时 | M2 不单独实现首 token 超时；分类整体 60 s，回答整体 120 s | 现有 `ChatProvider::stream` 是回调式接口，无法观测首个 token；M3 改流式事件协议时补 |
| D3 | §9.2 「无法判断时返回 clarify」 | 模型主动输出 `clarify` 时展示澄清问题；JSON 解析失败/未知 kind 回退 `reply` | 解析失败时再走一次分类只会放大延迟与费用；回退问答仍可回答或再澄清 |
| D4 | §4.3 `agent_send` 绑定 `terminalId` | M2 的 Agent 会话绑定保存的 `terminal_session_id`，不要求 live terminal | M2 不执行命令；绑定保存的会话即可提供主机/用户/目录上下文，终端断开也能继续问答 |
| D5 | §7.3 三种模式影响处理方式 | M2 的模式入口只持久化 `chat_mode`，行为不随模式变化 | 任务执行在 M3 才有；M2 不伪造模式差异 |

D1–D5 需要用户在批准本计划时一并确认。

## 驱动环路设计（本阶段的难点）

### 1. 分层与职责

```text
AgentPanel (TS)
  └─ AgentStore (TS) ── 只消费事件、维护 UI 状态
        │ api.agentChat(sessionId, content, onEvent) / agentChatStop(sessionId)
        ▼
commands/agent_chat.rs (Tauri)
  ├─ 校验配置与 Key、读取 Store 中的会话与历史
  ├─ AgentChatManager：session → run_id → CancelToken
  ├─ 落库（用户消息、助手消息）
  └─ spawn 驱动任务，把 DriverEvent 映射为 AgentChatEvent
        ▼
klyro_agent::chat::driver::run_turn
  ├─ intent::classify（非流式，JSON）
  ├─ context::build_*（预算裁剪）
  └─ ChatProvider::complete / stream（可取消）
```

**硬边界：**

- `klyro-agent` 不依赖 Tauri、SQLite、`klyro-core`；驱动只接受 `&dyn ChatProvider`、`CancelToken`、历史消息和回调。
- 命令层是唯一同时知道 Store、Keyring、Provider 和 Channel 的地方。
- 前端不拼 HTTP、不缓存 Key、不自行推断意图。

### 2. 一次聊天回合的状态机

```text
Idle
  │ agent_chat（校验通过、用户消息已落库、run 已注册）
  ▼
Started ──► Classifying
               ├─ cancel ─────────────────────────────► Stopped(partial="")
               ├─ 鉴权/网络/服务端错误 ────────────────► Failed(error, partial="")
               ├─ reply ─────► Replying ── cancel ────► Stopped(partial)
               │                  ├─ 流错误 ─────────► Failed(error, partial)
               │                  └─ 流结束 ─────────► Replied(content, usage)
               ├─ clarify ───► Clarified(question) ──► Done
               └─ task ──────► TaskDeferred(notice) ─► Done
                                                （无第二次模型请求）
```

**不变量（实现与测试都必须成立）：**

| 编号 | 不变量 |
| --- | --- |
| I1 | 每个回合最多调用 provider 两次：一次分类、一次回答；`clarify` / `task` 不调用第二次 |
| I2 | `intent` 事件先于任何 `delta`；`task` / `clarify` 只产生一个 `delta` |
| I3 | 每个 run 恰好一个终止事件：`done` XOR `stopped` XOR `error` |
| I4 | 所有已发出的 `delta` 拼接结果 === 落库的助手正文 === 停止时的 partial |
| I5 | 聊天路径不引用 `CommandRunner` / `start_command` / `klyro_core` |
| I6 | 取消在每次 `await` 前检查；`select!` 使用 `biased`，取消优先于同刻完成 |
| I7 | 一个会话同时最多一个运行；`agent_chat_stop` 幂等 |
| I8 | 用户消息先于 `started` 落库；助手消息只在终止事件前落库一次 |

**精确时序（从点击发送到终止）：**

1. 命令层校验输入与配置；任何失败在写库前返回，不产生事件。
2. `AgentChatManager::begin` 占位；同一会话已有运行则返回 `busy`。
3. 在同一个 `spawn_blocking` 中读取历史/上下文、构建 provider、写用户消息、首条消息自动改名；失败则释放注册并返回。
4. 发送 `started`；此时用户消息已经可被重启后的列表读到。
5. spawn 驱动任务，注册表由 `RunGuard` 持有。
6. 驱动分类：每次请求前检查取消；5xx/超时最多重试一次；格式失败回退回答。
7. 分支：
   - `reply`：发 `intent`，逐段发 `delta`，同时累计文本。
   - `clarify`：发 `intent` + 一条 `delta`（澄清问题）。
   - `task`：发 `intent` + 一条 `delta`（固定提示），不调用第二次。
8. 终止：先把助手消息落库（若有正文），再发唯一的 `done` / `stopped` / `error`；落库失败时发 `error(kind=storage)`，不伪造消息。
9. `RunGuard` 在任务结束时移除注册；迟到的旧 `finish` 不会清掉新运行。

### 3. 事件协议

驱动内部事件（`klyro-agent`，不需要序列化）：

```rust
pub enum DriverEvent {
    Intent { kind: IntentKind },
    Delta { text: String },
}

pub enum ChatOutcome {
    Replied { content: String, usage: Option<Usage> },
    Clarified { content: String },
    TaskDeferred { content: String },
    Stopped { partial: String },
    Failed { error: AgentError, partial: String },
}
```

Tauri → 前端的连线事件（每种事件都带 `runId` 与 `sessionId`，便于乱序防护）：

| type | payload | 产生者 | 持久化 |
| --- | --- | --- | --- |
| `started` | `runId, sessionId, userMessage` | 命令层 | 用户消息已落库 |
| `intent` | `runId, sessionId, kind` | 驱动 | 无 |
| `delta` | `runId, sessionId, text` | 驱动 | 无（增量不落库） |
| `done` | `runId, sessionId, message, usage` | 命令层 | 助手消息 `payload.status=done` |
| `stopped` | `runId, sessionId, message?, reason` | 命令层 | 有非空正文时 `payload.status=stopped` |
| `error` | `runId, sessionId, kind, message, message?` | 命令层 | 有非空正文时 `payload.status=error` |

Rust 定义沿用 `TerminalEvent` 的 serde 约定：

```rust
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", content = "payload", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum AgentChatEvent {
    Started { run_id: String, session_id: String, user_message: AgentMessage },
    Intent { run_id: String, session_id: String, kind: AgentIntentKind },
    Delta { run_id: String, session_id: String, text: String },
    Done { run_id: String, session_id: String, message: AgentMessage, usage: Option<AgentUsage> },
    Stopped { run_id: String, session_id: String, message: Option<AgentMessage>, reason: String },
    Error { run_id: String, session_id: String, kind: String, message: String, message_record: Option<AgentMessage> },
}
```

`Error.message_record` 用 `#[serde(rename = "partial")]` 输出为 `partial`，避免与字符串 `message` 混淆。
`AgentMessage` 直接复用 `klyro_store::AgentMessage`（字段已是 camelCase）。

**顺序保证：** `started` 在命令层、spawn 之前同步发送；驱动任务只会在此之后发送事件。前端因此不需要处理「先收到事件、后拿到 runId」的竞态。

### 4. 取消语义

`CancelToken` 当前只有 `Arc<AtomicBool>`。本阶段扩展为：

```rust
#[derive(Debug, Clone, Default)]
pub struct CancelToken {
    cancelled: Arc<AtomicBool>,
    notify: Arc<tokio::sync::Notify>,
}

impl CancelToken {
    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        self.notify.notify_waiters();
        // 保存一个许可，避免「检查后被取消、注册前通知已丢失」。
        self.notify.notify_one();
    }

    /// 单消费者语义：每个 token 只被一个驱动任务等待。
    pub async fn cancelled(&self) {
        if self.is_cancelled() { return; }
        while !self.is_cancelled() {
            self.notify.notified().await;
        }
    }
}
```

**取消三种时机：**

1. **分类请求中**：`select!` 直接 drop `complete` future；返回 `Stopped { partial: "" }`，不产生任何 `delta`。
2. **流式回答中**：drop `stream` future（reqwest 连接随之关闭）；已累计的文本作为 `partial`，发出 `delta` 的内容与落库内容一致。
3. **落库阶段**：取消不再打断落库；停止事件仍然发送。停止接口只要求「停止生成」，不要求回滚已产生的部分文本。

**1 s 内生效的保证：**

- `agent_chat_stop` 只做两件事：查注册表、调用 `cancel()`；不等待驱动任务。
- 驱动的每个 provider 调用都被 `tokio::select! { biased; _ = cancel.cancelled() => ..., res = timeout(...) => ... }` 包裹，取消分支不依赖网络返回。
- 停止事件的发送在驱动返回后立即执行；落库是 `spawn_blocking` 的本地 SQLite 写，耗时与网络无关。

### 5. 失败矩阵

| 阶段 / 错误 | 分类 | 用户可见 | 是否落助手消息 | 是否重试 |
| --- | --- | --- | --- | --- |
| 未启用 / 无 profile / 无 Key / Base URL 空 | `disabled` / `config` / `missing_key` | 配置引导 | 否 | 否 |
| 同一会话已有运行 | `busy` | 「当前会话正在生成」 | 否 | 否 |
| 用户消息落库失败 | `storage` | 「无法保存消息」 | 否 | 否 |
| 分类 401/403 | `auth` | 「API Key 无效或无权限」 | 否 | 否 |
| 分类 404 | `not_found` | 「Base URL 或模型名不存在」 | 否 | 否 |
| 分类 429 | `rate_limit` | 带 `Retry-After` 的提示 | 否 | 否 |
| 分类 5xx / 超时 | `server` / `timeout` | 服务不可用 / 超时 | 否 | 最多 1 次 |
| 分类 400（不支持 `response_format`） | 自动降级 | 无感 | 否 | 用 `json_mode=false` 重试 1 次 |
| 分类 JSON 不合法 / 未知 kind | 回退 `reply` | 正常回答 | 视回答结果 | 否 |
| 回答流 401/403/404/429/5xx | 对应分类 | 对应提示 | 已有 partial 则落库 | 否 |
| 回答流中断 | `stream` | 「回答中断」 | 已有 partial 则落库 | 否 |
| 回答为空 | `stream` | 「模型返回了空回答」 | 否 | 否 |
| 用户停止 | 不走错误 | 「已停止生成」 | 有 partial 则落库 | 否 |
| 会话在生成中被删除 | `not_found` | 「会话已删除」 | 不落库 | 否 |

### 6. 上下文与预算

- 估算：CJK 字符按 1.5 字符/token，其他按 4 字符/token，向上取整。
- 回答预算 24k tokens；分类只取最近 8 条消息，每条超过 2,000 字符时截断，避免分类请求过长。
- 回答消息顺序：系统提示 → 终端上下文（主机/用户/目录）→ 最近历史（由新到旧取，直到剩余预算不足 512 tokens）→ 当前用户消息。
- 当前用户消息始终保留；单条超过 12k tokens 时截断并附「…（已截断）」。
- 历史只取 `content` 非空的消息；`payload` 快照不进入模型上下文。
- 不发送 SSH 密码、私钥、known_hosts、SQLite 内容；M2 没有命令输出，秘密面仅限用户输入与历史。

### 7. 会话与工作区的关系

- Agent 会话是全局列表，面板内切换；创建时把当前工作区标签的 **保存会话 id** 写入 `terminal_session_id`。
- 面板内容不随工作区标签切换自动切换；会话头部显示绑定的 `user@host`，避免用户误以为上下文一定跟随当前终端。
- 首页标签隐藏面板；没有活动工作区标签时仍可查看历史会话，但新建的会话没有终端上下文。
- 删除会话前先取消该会话的运行；删除后若仍收到驱动事件，前端按 `sessionId` 丢弃。

## 文件结构

```text
crates/klyro-agent/
├─ src/runner.rs                       # 修改：CancelToken 增加 Notify 与 cancelled()
├─ src/lib.rs                          # 修改：导出 chat
├─ src/chat/mod.rs                     # 新建：模块入口与常量
├─ src/chat/intent.rs                  # 新建：分类提示、JSON 解析、回退策略
├─ src/chat/context.rs                 # 新建：ChatContext、上下文与 token 预算
├─ src/chat/driver.rs                  # 新建：回合状态机、取消、超时、重试
└─ (tests 放在各文件 #[cfg(test)])

crates/klyro-store/
└─ src/agent/sessions.rs               # 修改：set_agent_session_mode

src-tauri/
├─ src/services/agent_chat.rs          # 新建：AgentChatManager、RunHandle、RunGuard
├─ src/services/mod.rs                 # 修改：导出 agent_chat
├─ src/state.rs                        # 修改：AppState.agent_chat
├─ src/dto.rs                          # 修改：Agent 会话/聊天/停止 DTO
├─ src/commands/mod.rs                 # 修改：注册 agent_chat 模块
├─ src/commands/agent_chat.rs          # 新建：会话 CRUD、聊天、停止命令与可测试辅助
└─ src/lib.rs                          # 修改：注册六个命令

src/
├─ ipc/types.ts                        # 修改：AgentChatEvent、AgentSession、AgentMessage 等
├─ ipc/commands.ts                     # 修改：六个 IPC 封装
├─ agent/agent-store.ts                # 新建：会话/消息/流式状态与事件归约
├─ agent/agent-panel.ts                # 新建：面板 DOM 与交互
├─ agent/agent-store.test.ts           # 新建：事件归约测试
├─ agent/agent-panel.test.ts           # 新建：面板交互测试
├─ workspace/workspace.ts              # 修改：工作区主体拆成主列 + 右侧 Agent 面板
├─ workspace/workspace.test.ts         # 修改：布局与折叠测试
├─ views/settings-dialog.ts            # 修改：openSettingsDialog 支持 initialTab
├─ styles/views/agent.css              # 新建：面板样式
├─ styles/views/workspace.css          # 修改：qs-workspace-body 改为横向、主列纵向
├─ styles/index.css                    # 修改：引入 agent.css
└─ main.ts                             # 修改：创建 AgentPanel 并注入工作区
```

---

## Task 1: `CancelToken` 异步取消

**Files:**
- Modify: `crates/klyro-agent/src/runner.rs`
- Test: `crates/klyro-agent/src/runner.rs`（`#[cfg(test)]`）

- [ ] **Step 1: 先写失败测试**

在 `runner.rs` 测试模块加入：

```rust
#[tokio::test]
async fn cancelled_returns_immediately_when_already_cancelled() {
    let token = CancelToken::new();
    token.cancel();
    tokio::time::timeout(Duration::from_millis(50), token.cancelled())
        .await
        .expect("already-cancelled token must not wait");
}

#[tokio::test]
async fn cancelled_wakes_a_waiter() {
    let token = CancelToken::new();
    let waiter = token.clone();
    let task = tokio::spawn(async move { waiter.cancelled().await });
    tokio::time::sleep(Duration::from_millis(20)).await;
    token.cancel();
    tokio::time::timeout(Duration::from_millis(200), task)
        .await
        .expect("waiter should wake")
        .unwrap();
}

#[tokio::test]
async fn cancellation_is_not_lost_between_checks() {
    let token = CancelToken::new();
    token.cancel();
    // cancel 之后多次检查都必须立即返回，不能依赖通知许可被消费。
    for _ in 0..3 {
        assert!(token.is_cancelled());
        tokio::time::timeout(Duration::from_millis(20), token.cancelled())
            .await
            .unwrap();
    }
}
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cargo test -p klyro-agent runner::tests`

Expected: FAIL，`CancelToken` 没有 `cancelled` 方法。

- [ ] **Step 3: 实现**

`runner.rs` 改为：

```rust
use crate::error::AgentError;
use async_trait::async_trait;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Notify;

#[derive(Debug, Clone, Default)]
pub struct CancelToken {
    cancelled: Arc<AtomicBool>,
    notify: Arc<Notify>,
}

impl CancelToken {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        self.notify.notify_waiters();
        // 保留许可，覆盖「检查后被取消、注册前通知已丢失」的窗口。
        self.notify.notify_one();
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }

    /// 单消费者语义：每个 token 只被一个驱动任务等待。
    pub async fn cancelled(&self) {
        if self.is_cancelled() {
            return;
        }
        while !self.is_cancelled() {
            self.notify.notified().await;
        }
    }
}
```

`CommandRequest` / `CommandOutput` / `CommandRunner` 保持不变。

- [ ] **Step 4: 回归**

Run: `cargo test -p klyro-agent`

Expected: PASS（含原有 runtime / risk 测试）。

- [ ] **Step 5: 提交**

```bash
git add crates/klyro-agent/src/runner.rs
git commit -m "feat(agent): add awaitable cancellation to CancelToken"
```

---

## Task 2: 意图分类与提示词

**Files:**
- Create: `crates/klyro-agent/src/chat/mod.rs`
- Create: `crates/klyro-agent/src/chat/intent.rs`
- Create: `crates/klyro-agent/src/chat/context.rs`（本任务只放 `ChatContext`，预算在 Task 3 补齐）
- Modify: `crates/klyro-agent/src/lib.rs`

- [ ] **Step 1: 写测试**

`crates/klyro-agent/src/chat/intent.rs` 测试模块：

```rust
#[test]
fn parses_each_supported_kind() {
    assert_eq!(parse_intent(r#"{"kind":"reply"}"#).unwrap(), IntentDecision::Reply);
    assert_eq!(parse_intent(r#"{"kind":"task"}"#).unwrap(), IntentDecision::Task);
    assert_eq!(
        parse_intent(r#"{"kind":"clarify","needs_more_info":"要检查哪台主机？"}"#).unwrap(),
        IntentDecision::Clarify("要检查哪台主机？".into())
    );
}

#[test]
fn strips_code_fences_and_extra_text() {
    let raw = "```json\n{\"kind\":\"reply\"}\n```";
    assert_eq!(parse_intent(raw).unwrap(), IntentDecision::Reply);
    let raw = "分类结果：{\"kind\":\"task\"} 以上";
    assert_eq!(parse_intent(raw).unwrap(), IntentDecision::Task);
}

#[test]
fn malformed_or_unknown_kind_is_a_classification_failure() {
    assert!(parse_intent("不是 JSON").is_err());
    assert!(parse_intent(r#"{"kind":"execute"}"#).is_err());
    assert!(parse_intent(r#"{"kind":"clarify"}"#).is_err()); // 缺 needs_more_info
}

#[test]
fn classify_prompt_contains_state_and_recent_messages() {
    let messages = classify_messages(
        &[ChatMessage::user("上一轮问题")],
        "帮我看看磁盘",
        Some(&ChatContext { host: "web-01".into(), user: "deploy".into(), cwd: "/srv".into() }),
    );
    let text = messages.iter().map(|m| m.content.as_str()).collect::<Vec<_>>().join("\n");
    assert!(text.contains("web-01"));
    assert!(text.contains("上一轮问题"));
    assert!(text.contains("帮我看看磁盘"));
    assert!(text.contains("reply"));
    assert!(text.contains("clarify"));
    assert!(text.contains("task"));
}
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cargo test -p klyro-agent chat::intent`

Expected: FAIL，模块不存在。

- [ ] **Step 3: 实现**

`chat/mod.rs`（Task 2 先不导出 driver；Task 4 再补）：

```rust
pub mod context;
pub mod intent;

pub use context::ChatContext;
pub use intent::{IntentDecision, IntentKind};
```

`crates/klyro-agent/src/lib.rs` 增加 `pub mod chat;`。

`chat/context.rs`（本任务最小结构）：

```rust
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatContext {
    pub host: String,
    pub user: String,
    pub cwd: String,
}
```

`chat/intent.rs` 核心：

```rust
use crate::chat::context::ChatContext;
use crate::error::AgentError;
use crate::provider::ChatMessage;
use serde_json::Value;

pub const CLASSIFY_SYSTEM_PROMPT: &str = r#"你是 Klyro 运维助手的意图分类器。只输出一个 JSON 对象，不要输出 Markdown。
判断用户最后一条消息的意图：
- "reply"：解释、查询知识、闲聊、询问用法、询问当前状态等可以直接用文字回答的内容。
- "task"：要求你在远端主机上执行操作或改变状态（重启服务、清理文件、安装软件等）。
- "clarify"：信息不足，无法判断用户要做什么；在 needs_more_info 中提出一个具体问题。
分类不执行任何命令，也不要假设命令已经执行。
输出：{"kind":"reply|task|clarify","needs_more_info":"仅 clarify 时填写"}"#;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IntentKind { Reply, Task, Clarify }

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IntentDecision {
    Reply,
    Task,
    Clarify(String),
}

fn compact(text: &str) -> String {
    if text.chars().count() <= 2_000 {
        return text.to_string();
    }
    text.chars().take(2_000).collect::<String>() + "…（已截断）"
}

fn compact_message(message: &ChatMessage) -> ChatMessage {
    ChatMessage {
        role: message.role.clone(),
        content: compact(&message.content),
    }
}

pub fn classify_messages(
    history: &[ChatMessage],
    user_input: &str,
    context: Option<&ChatContext>,
) -> Vec<ChatMessage> {
    let mut out = vec![ChatMessage::system(CLASSIFY_SYSTEM_PROMPT)];
    if let Some(context) = context {
        out.push(ChatMessage::system(format!(
            "当前 SSH 会话：{}@{}，目录 {}。这只是元数据，不代表命令已执行。",
            context.user, context.host, context.cwd
        )));
    }
    out.extend(history.iter().rev().take(8).rev().map(compact_message));
    out.push(ChatMessage::user(compact(user_input)));
    out
}

/// 分类失败只覆盖「格式类」错误；网络/鉴权等由调用方决定直接失败。
pub fn parse_intent(raw: &str) -> Result<IntentDecision, AgentError> {
    let trimmed = raw.trim();
    let body = trimmed
        .strip_prefix("```json").or_else(|| trimmed.strip_prefix("```"))
        .unwrap_or(trimmed);
    let body = body.strip_suffix("```").unwrap_or(body).trim();
    let start = body.find('{').ok_or_else(|| AgentError::Json("分类结果缺少 JSON".into()))?;
    let end = body.rfind('}').ok_or_else(|| AgentError::Json("分类结果 JSON 不完整".into()))?;
    let value: Value = serde_json::from_str(&body[start..=end])
        .map_err(|e| AgentError::Json(format!("分类 JSON 解析失败：{e}")))?;
    match value.get("kind").and_then(Value::as_str) {
        Some("reply") => Ok(IntentDecision::Reply),
        Some("task") => Ok(IntentDecision::Task),
        Some("clarify") => {
            let question = value
                .get("needs_more_info")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|q| !q.is_empty())
                .ok_or_else(|| AgentError::Json("clarify 缺少 needs_more_info".into()))?;
            Ok(IntentDecision::Clarify(question.to_string()))
        }
        _ => Err(AgentError::Json("未知的意图 kind".into())),
    }
}
```

同时给 `ChatContext`（Task 3）预留导入；Task 2 可以先实现 `ChatContext` 的最小结构在 `context.rs`，Task 3 再补预算函数。

- [ ] **Step 4: 运行测试**

Run: `cargo test -p klyro-agent chat::intent`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add crates/klyro-agent/src/chat crates/klyro-agent/src/lib.rs
git commit -m "feat(agent): add chat intent classification"
```

---

## Task 3: 上下文构建与 token 预算

**Files:**
- Modify: `crates/klyro-agent/src/chat/context.rs`
- Test: `crates/klyro-agent/src/chat/context.rs`

- [ ] **Step 1: 写测试**

测试模块顶部补 `use crate::chat::intent::classify_messages;`（最后一个测试跨模块调用）。

```rust
#[test]
fn estimates_cjk_and_ascii_differently() {
    assert_eq!(estimate_tokens("abcd"), 1);
    assert_eq!(estimate_tokens("你好"), 2);       // 2 / 1.5 向上取整
    assert_eq!(estimate_tokens("a你"), 1);        // 1/4 + 1/1.5 ≈ 0.92，向上取整
}

#[test]
fn reply_messages_keep_system_current_and_newest_history() {
    let history = vec![
        ChatMessage::user("旧问题"),
        ChatMessage::assistant("旧回答"),
        ChatMessage::user("新问题"),
        ChatMessage::assistant("新回答"),
    ];
    let messages = reply_messages(
        &history,
        "当前问题",
        Some(&ChatContext { host: "h".into(), user: "u".into(), cwd: "/".into() }),
        24_000,
    );
    let text = messages.iter().map(|m| m.content.as_str()).collect::<Vec<_>>().join("\n");
    assert!(text.contains("当前问题"));
    assert!(text.contains("新回答"));
    assert!(text.contains("旧问题"));
    assert_eq!(messages.last().unwrap().role, "user");
    assert_eq!(messages[0].role, "system");
}

#[test]
fn budget_drops_oldest_messages_first() {
    let long = "x".repeat(4_000); // 约 1000 tokens
    let history = vec![
        ChatMessage::user(&long),
        ChatMessage::assistant(&long),
        ChatMessage::user(&long),
        ChatMessage::assistant(&long),
    ];
    let messages = reply_messages(&history, "当前", None, 1_500);
    let text = messages.iter().map(|m| m.content.as_str()).collect::<Vec<_>>().join("\n");
    assert!(text.contains("当前"));
    assert!(!messages.iter().any(|m| m.content == long));
}

#[test]
fn oversized_current_message_is_truncated_not_dropped() {
    let huge = "你".repeat(30_000);
    let messages = reply_messages(&[], &huge, None, 1_000);
    let last = messages.last().unwrap();
    assert!(last.content.ends_with("…（已截断）"));
    assert!(last.content.chars().count() < 30_000);
}

#[test]
fn classify_view_is_capped_to_recent_history() {
    let history = (0..20)
        .map(|i| ChatMessage::user(format!("m{i}")))
        .collect::<Vec<_>>();
    let messages = classify_messages(&history, "现在", None);
    assert!(!messages.iter().any(|m| m.content == "m0"));
    assert!(messages.iter().any(|m| m.content == "m19"));
}
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cargo test -p klyro-agent chat::context`

Expected: FAIL。

- [ ] **Step 3: 实现**

`chat/context.rs`：

```rust
use crate::provider::ChatMessage;

pub const REPLY_BUDGET: usize = 24_000;
const MIN_HISTORY_BUDGET: usize = 512;

pub const REPLY_SYSTEM_PROMPT: &str = r#"你是 Klyro 的 SSH 运维助手。你只能提供解释、排查建议和操作建议，当前版本不能执行命令。
规则：
1. 不声称已经执行、查看或修改了远端状态；没有命令输出就不要编造输出。
2. 需要远端数据时，说明用户可以在终端手动运行什么命令，以及如何解读结果。
3. 回答简洁，先给结论，再给依据或步骤；使用用户提问的语言。
4. 不索取密码、私钥或与问题无关的敏感信息。"#;

pub fn estimate_tokens(text: &str) -> usize {
    let mut cjk = 0usize;
    let mut other = 0usize;
    for ch in text.chars() {
        if is_cjk(ch) { cjk += 1 } else { other += 1 }
    }
    (cjk as f64 / 1.5 + other as f64 / 4.0).ceil() as usize
}

fn is_cjk(ch: char) -> bool {
    matches!(ch as u32, 0x4E00..=0x9FFF | 0x3400..=0x4DBF | 0x3000..=0x303F | 0xFF00..=0xFFEF)
}

fn context_message(context: Option<&ChatContext>) -> Option<ChatMessage> {
    context.map(|c| ChatMessage::system(format!(
        "当前 SSH 会话：{}@{}，目录 {}。元数据仅供理解问题，不代表命令已执行。",
        c.user, c.host, c.cwd
    )))
}

pub fn reply_messages(
    history: &[ChatMessage],
    user_input: &str,
    context: Option<&ChatContext>,
    budget: usize,
) -> Vec<ChatMessage> {
    let mut out = vec![ChatMessage::system(REPLY_SYSTEM_PROMPT)];
    let mut used = estimate_tokens(REPLY_SYSTEM_PROMPT);
    if let Some(message) = context_message(context) {
        used += estimate_tokens(&message.content);
        out.push(message);
    }

    let current = truncate_to_budget(user_input, budget.saturating_sub(used));
    used += estimate_tokens(&current);

    let mut picked = Vec::new();
    for message in history.iter().rev() {
        if message.content.trim().is_empty() {
            continue;
        }
        let cost = estimate_tokens(&message.content);
        if used + cost + MIN_HISTORY_BUDGET > budget {
            break;
        }
        used += cost;
        picked.push(message.clone());
    }
    picked.reverse();
    out.extend(picked);
    out.push(ChatMessage::user(current));
    out
}

fn truncate_to_budget(text: &str, max_tokens: usize) -> String {
    let max_tokens = max_tokens.max(256);
    if estimate_tokens(text) <= max_tokens {
        return text.to_string();
    }
    let max_chars = (max_tokens as f64 * 1.2) as usize;
    let mut truncated = text.chars().take(max_chars).collect::<String>();
    truncated.push_str("…（已截断）");
    truncated
}
```

`classify_messages` 留在 `intent.rs`（Task 2），并复用 `estimate_tokens` 仅做断言；分类视图固定最近 8 条，无需再按预算裁剪。

- [ ] **Step 4: 运行测试**

Run: `cargo test -p klyro-agent chat::context`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add crates/klyro-agent/src/chat/context.rs
git commit -m "feat(agent): build chat context within token budget"
```

---

## Task 4: 驱动状态机

**Files:**
- Create: `crates/klyro-agent/src/chat/driver.rs`
- Test: `crates/klyro-agent/src/chat/driver.rs`（FakeProvider）

这是本阶段的核心。实现必须逐条满足驱动设计 §2 的不变量。

- [ ] **Step 1: 先定义 FakeProvider 与测试**

测试用 provider 支持：
- 记录 `complete` / `stream` 调用次数与请求；
- 按脚本返回 `Ok` / `Err(AgentError)`；
- 流式回调逐段发送并按需 `sleep`；
- 在流中检查取消（模拟真实网络读取）。

至少覆盖：

```rust
#[tokio::test]
async fn reply_streams_then_finishes_with_usage() { /* 断言 I1/I2/I3/I4 */ }

#[tokio::test]
async fn clarify_uses_one_delta_and_no_reply_call() { /* complete=1, stream=0 */ }

#[tokio::test]
async fn task_returns_fixed_notice_without_second_request() { /* complete=1, stream=0 */ }

#[tokio::test]
async fn classification_json_failure_falls_back_to_reply() { /* complete 返回垃圾 -> stream 正常 */ }

#[tokio::test]
async fn classification_auth_error_fails_without_fallback() { /* complete 401 -> Failed，stream=0 */ }

#[tokio::test]
async fn server_error_is_retried_once() { /* 第 1 次 500，第 2 次正常 */ }

#[tokio::test]
async fn rate_limit_is_not_retried() { /* complete=1 */ }

#[tokio::test]
async fn json_mode_400_falls_back_to_prompt_mode() { /* 第 1 次 400，第 2 次 json_mode=false 并成功 */ }

#[tokio::test]
async fn cancel_during_classification_stops_without_delta() { /* partial="" */ }

#[tokio::test]
async fn cancel_during_streaming_stops_with_exact_partial() { /* partial == 已发 delta */ }

#[tokio::test]
async fn stream_error_keeps_partial_text() { /* Failed.partial == 已发 delta */ }

#[tokio::test]
async fn empty_reply_is_a_stream_error() { /* Failed, partial="" */ }

#[tokio::test]
async fn stop_wins_the_race_with_a_finished_stream() { /* biased; 先 cancel 再完成 */ }
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cargo test -p klyro-agent chat::driver`

Expected: FAIL。

- [ ] **Step 3: 实现**

先把 `chat/mod.rs` 补成：

```rust
pub mod context;
pub mod driver;
pub mod intent;

pub use context::{estimate_tokens, ChatContext};
pub use driver::{run_turn, ChatOutcome, DriverEvent};
pub use intent::{IntentDecision, IntentKind};
```

`chat/driver.rs`：

```rust
use crate::chat::context::{reply_messages, ChatContext, REPLY_BUDGET};
use crate::chat::intent::{classify_messages, parse_intent, IntentDecision, IntentKind};
use crate::error::AgentError;
use crate::provider::{ChatProvider, ChatRequest, Usage};
use crate::runner::CancelToken;
use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::time::timeout;

pub const CLASSIFY_TIMEOUT: Duration = Duration::from_secs(60);
pub const REPLY_TIMEOUT: Duration = Duration::from_secs(120);
pub const CLASSIFY_MAX_TOKENS: u32 = 256;
pub const REPLY_MAX_TOKENS: u32 = 3_000;
pub const TASK_NOTICE: &str =
    "任务执行能力将在下一阶段开放。当前版本只支持问答与澄清，不会在远端执行命令。";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DriverEvent {
    Intent { kind: IntentKind },
    Delta { text: String },
}

#[derive(Debug)]
pub enum ChatOutcome {
    Replied { content: String, usage: Option<Usage> },
    Clarified { content: String },
    TaskDeferred { content: String },
    Stopped { partial: String },
    Failed { error: AgentError, partial: String },
}

enum Step<T> { Done(T), Cancelled }

async fn guarded<T, F>(cancel: &CancelToken, limit: Duration, future: F) -> Result<Step<T>, AgentError>
where
    F: Future<Output = Result<T, AgentError>>,
{
    tokio::select! {
        biased;
        _ = cancel.cancelled() => Ok(Step::Cancelled),
        result = timeout(limit, future) => match result {
            Err(_) => Err(AgentError::Timeout),
            Ok(inner) => Ok(Step::Done(inner?)),
        },
    }
}

pub async fn run_turn<F>(
    provider: &dyn ChatProvider,
    cancel: &CancelToken,
    history: &[crate::provider::ChatMessage],
    user_input: &str,
    context: Option<&ChatContext>,
    mut emit: F,
) -> ChatOutcome
where
    F: FnMut(DriverEvent) + Send,
{
    // 1. 分类：5xx/超时最多重试一次；400 且启用了 JSON mode 时降级重试一次。
    let mut request = ChatRequest {
        messages: classify_messages(history, user_input, context),
        temperature: 0.0,
        max_tokens: Some(CLASSIFY_MAX_TOKENS),
        json_mode: true,
    };
    let mut decision = None;
    let mut classification_attempts = 0;
    while classification_attempts < 2 {
        classification_attempts += 1;
        match guarded(cancel, CLASSIFY_TIMEOUT, provider.complete(&request)).await {
            Ok(Step::Cancelled) => return ChatOutcome::Stopped { partial: String::new() },
            Ok(Step::Done(completion)) => {
                decision = Some(match parse_intent(&completion.content) {
                    Ok(value) => value,
                    Err(_) => IntentDecision::Reply, // D3：格式失败回退问答
                });
                break;
            }
            Err(AgentError::Server { .. } | AgentError::Timeout)
                if classification_attempts == 1 => continue,
            Err(AgentError::Http { status: 400, .. })
                if classification_attempts == 1 && request.json_mode =>
            {
                // 部分兼容服务不支持 response_format；降级为 prompt + JSON 解析。
                request.json_mode = false;
                continue;
            }
            Err(AgentError::Json(_)) => {
                decision = Some(IntentDecision::Reply);
                break;
            }
            Err(error) => return ChatOutcome::Failed { error, partial: String::new() },
        }
    }

    match decision.unwrap_or(IntentDecision::Reply) {
        IntentDecision::Task => {
            emit(DriverEvent::Intent { kind: IntentKind::Task });
            emit(DriverEvent::Delta { text: TASK_NOTICE.into() });
            ChatOutcome::TaskDeferred { content: TASK_NOTICE.into() }
        }
        IntentDecision::Clarify(question) => {
            emit(DriverEvent::Intent { kind: IntentKind::Clarify });
            emit(DriverEvent::Delta { text: question.clone() });
            ChatOutcome::Clarified { content: question }
        }
        IntentDecision::Reply => {
            emit(DriverEvent::Intent { kind: IntentKind::Reply });
            let request = ChatRequest {
                messages: reply_messages(history, user_input, context, REPLY_BUDGET),
                temperature: 0.7,
                max_tokens: Some(REPLY_MAX_TOKENS),
                json_mode: false,
            };
            let collected = Arc::new(Mutex::new(String::new()));
            let sink = Arc::clone(&collected);
            let mut on_delta = move |text: &str| {
                if text.is_empty() { return; }
                if let Ok(mut buffer) = sink.lock() {
                    buffer.push_str(text);
                    emit(DriverEvent::Delta { text: text.to_string() });
                }
            };
            let result = guarded(cancel, REPLY_TIMEOUT, provider.stream(&request, &mut on_delta)).await;
            let partial = collected.lock().map(|b| b.clone()).unwrap_or_default();
            match result {
                Ok(Step::Cancelled) => ChatOutcome::Stopped { partial },
                Ok(Step::Done(_)) if partial.trim().is_empty() => ChatOutcome::Failed {
                    error: AgentError::Stream("模型返回了空回答".into()),
                    partial,
                },
                Ok(Step::Done(usage)) => ChatOutcome::Replied { content: partial, usage },
                Err(error) => ChatOutcome::Failed { error, partial },
            }
        }
    }
}
```

**注意闭包借用：** 累计文本放在 `Arc<Mutex<String>>`，避免 `select!` 的取消分支与 `on_delta` 的可变借用冲突；回调内不持有锁跨越 `await`。

- [ ] **Step 4: 运行测试**

Run: `cargo test -p klyro-agent chat::driver`

Expected: PASS；逐个核对 I1–I4。

- [ ] **Step 5: 提交**

```bash
git add crates/klyro-agent/src/chat/driver.rs
git commit -m "feat(agent): add cancellable chat turn driver"
```

---

## Task 5: `AgentChatManager` 运行注册表

**Files:**
- Create: `src-tauri/src/services/agent_chat.rs`
- Modify: `src-tauri/src/services/mod.rs`
- Modify: `src-tauri/src/state.rs`
- Test: `src-tauri/src/services/agent_chat.rs`

- [ ] **Step 1: 写测试**

```rust
#[test]
fn second_run_on_the_same_session_is_busy() {
    let manager = AgentChatManager::default();
    let first = manager.begin("s-1", "r-1").unwrap();
    assert!(manager.begin("s-1", "r-2").is_err());
    manager.finish("s-1", &first.run_id);
    assert!(manager.begin("s-1", "r-2").is_ok());
}

#[test]
fn stop_is_idempotent_and_cancels_the_token() {
    let manager = AgentChatManager::default();
    let handle = manager.begin("s-1", "r-1").unwrap();
    assert!(manager.stop("s-1"));
    assert!(handle.cancel.is_cancelled());
    assert!(manager.stop("s-1")); // 运行尚未 finish，再次 stop 仍为 true
    manager.finish("s-1", "r-1");
    assert!(!manager.stop("s-1"));
}

#[test]
fn finish_of_a_stale_run_does_not_clear_the_new_run() {
    let manager = AgentChatManager::default();
    let first = manager.begin("s-1", "r-1").unwrap();
    manager.finish("s-1", "r-1");
    let second = manager.begin("s-1", "r-2").unwrap();
    manager.finish("s-1", &first.run_id); // 迟到的旧 run 清理
    assert!(manager.is_running("s-1"));
    manager.finish("s-1", &second.run_id);
    assert!(!manager.is_running("s-1"));
}
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cargo test --manifest-path src-tauri/Cargo.toml services::agent_chat`

Expected: FAIL，模块不存在。

- [ ] **Step 3: 实现**

```rust
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use crate::error::CommandError;
use klyro_agent::runner::CancelToken;

#[derive(Debug, Clone)]
pub struct RunHandle {
    pub run_id: String,
    pub cancel: CancelToken,
}

#[derive(Debug, Clone, Default)]
pub struct AgentChatManager {
    inner: Arc<Mutex<Registry>>,
}

#[derive(Default, Debug)]
struct Registry {
    runs: HashMap<String, RunEntry>,
    by_session: HashMap<String, String>,
}

#[derive(Debug)]
struct RunEntry {
    session_id: String,
    cancel: CancelToken,
}

impl AgentChatManager {
    pub fn begin(&self, session_id: &str, run_id: &str) -> Result<RunHandle, CommandError> {
        let mut registry = self.inner.lock().map_err(|_| CommandError::internal("Agent 运行锁不可用"))?;
        if registry.by_session.contains_key(session_id) {
            return Err(CommandError::new("busy", "当前会话正在生成回答"));
        }
        let cancel = CancelToken::new();
        registry.by_session.insert(session_id.to_string(), run_id.to_string());
        registry.runs.insert(run_id.to_string(), RunEntry {
            session_id: session_id.to_string(),
            cancel: cancel.clone(),
        });
        Ok(RunHandle { run_id: run_id.to_string(), cancel })
    }

    pub fn stop(&self, session_id: &str) -> bool {
        let Ok(registry) = self.inner.lock() else { return false };
        let Some(run_id) = registry.by_session.get(session_id) else { return false };
        let Some(entry) = registry.runs.get(run_id) else { return false };
        entry.cancel.cancel();
        true
    }

    pub fn finish(&self, session_id: &str, run_id: &str) {
        let Ok(mut registry) = self.inner.lock() else { return };
        if registry.by_session.get(session_id).map(String::as_str) != Some(run_id) {
            return; // 迟到的旧 run 不得清掉新 run
        }
        registry.by_session.remove(session_id);
        registry.runs.remove(run_id);
    }

    pub fn is_running(&self, session_id: &str) -> bool {
        self.inner
            .lock()
            .map(|registry| registry.by_session.contains_key(session_id))
            .unwrap_or(false)
    }
}

/// Drop 时释放注册；即使任务 panic，也会走这里。
pub struct RunGuard {
    manager: AgentChatManager,
    session_id: String,
    run_id: String,
}

impl RunGuard {
    pub fn new(manager: AgentChatManager, session_id: String, run_id: String) -> Self {
        Self { manager, session_id, run_id }
    }
}

impl Drop for RunGuard {
    fn drop(&mut self) {
        self.manager.finish(&self.session_id, &self.run_id);
    }
}
```

`state.rs` 增加字段：

```rust
use crate::services::agent_chat::AgentChatManager;

pub agent_chat: AgentChatManager,
```

`AppState::new` 中初始化 `agent_chat: AgentChatManager::default()`。

`services/mod.rs` 增加 `pub mod agent_chat;`。

- [ ] **Step 4: 运行测试**

Run: `cargo test --manifest-path src-tauri/Cargo.toml services::agent_chat`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src-tauri/src/services/agent_chat.rs src-tauri/src/services/mod.rs src-tauri/src/state.rs
git commit -m "feat(agent): add per-session chat run registry"
```

---

## Task 6: 会话 CRUD 命令与 DTO

**Files:**
- Modify: `src-tauri/src/dto.rs`
- Create: `src-tauri/src/commands/agent_chat.rs`
- Modify: `src-tauri/src/commands/mod.rs`
- Modify: `src-tauri/src/lib.rs`
- Test: `src-tauri/src/commands/agent_chat.rs`

- [ ] **Step 1: 写测试**

测试直接使用 `Store::open_in_memory()`，不经过 Tauri：

```rust
#[test]
fn create_uses_settings_mode_and_default_title() {
    let mut store = Store::open_in_memory().unwrap();
    let session = create_session(&mut store, AgentCreateSessionRequest {
        terminal_session_id: Some("saved-1".into()),
        title: None,
    }).unwrap();
    assert_eq!(session.title, "新对话");
    assert_eq!(session.chat_mode, AgentMode::Auto);
    assert_eq!(session.terminal_session_id.as_deref(), Some("saved-1"));
}

#[test]
fn create_links_only_existing_saved_sessions() {
    let mut store = Store::open_in_memory().unwrap();
    let error = create_session(&mut store, AgentCreateSessionRequest {
        terminal_session_id: Some("missing".into()),
        title: None,
    }).unwrap_err();
    assert_eq!(error.code, "invalid_input");
}

#[test]
fn list_returns_sessions_and_messages_roundtrip() {
    let mut store = Store::open_in_memory().unwrap();
    let a = create_session(&mut store, AgentCreateSessionRequest { terminal_session_id: None, title: Some("A".into()) }).unwrap();
    let b = create_session(&mut store, AgentCreateSessionRequest { terminal_session_id: None, title: Some("B".into()) }).unwrap();
    let all = list_sessions(&store).unwrap();
    assert_eq!(all.len(), 2);
    assert!(all.iter().any(|s| s.id == a.id));
    assert!(all.iter().any(|s| s.id == b.id));
    store.append_agent_message("m-1", &a.id, AgentRole::User, "hi", None).unwrap();
    assert_eq!(messages(&store, &a.id).unwrap().len(), 1);
}

#[test]
fn set_mode_is_persisted_and_validated() {
    let mut store = Store::open_in_memory().unwrap();
    let session = create_session(&mut store, AgentCreateSessionRequest { terminal_session_id: None, title: None }).unwrap();
    assert_eq!(set_mode(&mut store, &session.id, AgentMode::Flow).unwrap().chat_mode, AgentMode::Flow);
    assert_eq!(set_mode(&mut store, "missing", AgentMode::Plan).unwrap_err().code, "not_found");
}

#[test]
fn delete_cancels_a_running_chat_first() {
    let mut store = Store::open_in_memory().unwrap();
    let session = create_session(&mut store, AgentCreateSessionRequest { terminal_session_id: None, title: None }).unwrap();
    let manager = AgentChatManager::default();
    let handle = manager.begin(&session.id, "r-1").unwrap();
    delete_session(&mut store, &manager, &session.id).unwrap();
    assert!(handle.cancel.is_cancelled());
    assert!(store.get_agent_session(&session.id).is_err());
}
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cargo test --manifest-path src-tauri/Cargo.toml commands::agent_chat`

Expected: FAIL。

- [ ] **Step 3: DTO**

`dto.rs` 追加：

```rust
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentCreateSessionRequest {
    pub terminal_session_id: Option<String>,
    pub title: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentChatAccepted {
    pub run_id: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentChatStopResult {
    pub stopped: bool,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum AgentIntentKind {
    Reply,
    Task,
    Clarify,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentUsage {
    pub prompt_tokens: u32,
    pub completion_tokens: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", content = "payload", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum AgentChatEvent {
    Started { run_id: String, session_id: String, user_message: AgentMessage },
    Intent { run_id: String, session_id: String, kind: AgentIntentKind },
    Delta { run_id: String, session_id: String, text: String },
    Done { run_id: String, session_id: String, message: AgentMessage, usage: Option<AgentUsage> },
    Stopped { run_id: String, session_id: String, message: Option<AgentMessage>, reason: String },
    Error {
        run_id: String,
        session_id: String,
        kind: String,
        message: String,
        #[serde(rename = "partial")]
        message_record: Option<AgentMessage>,
    },
}
```

引入 `use klyro_store::agent::AgentMessage;`（`AgentRole` / `AgentSession` 同模块）。

- [ ] **Step 4: 命令实现**

`commands/agent_chat.rs` 顶部（Task 6 只引入 CRUD 所需；聊天导入在 Task 7 补）：

```rust
//! Agent 会话 CRUD、聊天与停止命令。
//!
//! 聊天路径只使用模型与 SQLite；不引用 CommandRunner 或 SSH 执行通道。

use klyro_store::agent::{AgentMessage, AgentSession};
use klyro_store::models::AgentMode;
use klyro_store::Store;
use tauri::State;
use uuid::Uuid;

use crate::commands::with_store;
use crate::dto::AgentCreateSessionRequest;
use crate::error::CommandError;
use crate::services::agent_chat::AgentChatManager;
use crate::state::AppState;

pub const DEFAULT_TITLE: &str = "新对话";
```

测试模块自行引入 `AgentRole`。

fn create_session(store: &mut Store, request: AgentCreateSessionRequest) -> Result<AgentSession, CommandError> {
    if let Some(id) = request.terminal_session_id.as_deref() {
        store
            .get_session(id)
            .map_err(|_| CommandError::new("invalid_input", "绑定的 SSH 会话不存在"))?;
    }
    let mode = store.get_settings()?.agent.default_mode;
    let title = request.title.as_deref().map(str::trim).filter(|t| !t.is_empty()).unwrap_or(DEFAULT_TITLE);
    Ok(store.create_agent_session(&Uuid::new_v4().to_string(), title, mode, request.terminal_session_id.as_deref())?)
}

fn list_sessions(store: &Store) -> Result<Vec<AgentSession>, CommandError> {
    Ok(store.list_agent_sessions()?)
}

fn messages(store: &Store, session_id: &str) -> Result<Vec<AgentMessage>, CommandError> {
    store.get_agent_session(session_id)?;
    Ok(store.list_agent_messages(session_id)?)
}

fn set_mode(store: &mut Store, session_id: &str, mode: AgentMode) -> Result<AgentSession, CommandError> {
    store.get_agent_session(session_id)?;
    store.set_agent_session_mode(session_id, mode)?;
    Ok(store.get_agent_session(session_id)?)
}

fn delete_session(store: &mut Store, manager: &AgentChatManager, session_id: &str) -> Result<(), CommandError> {
    store.get_agent_session(session_id)?;
    manager.stop(session_id); // 先取消；驱动任务稍后自行退出
    store.delete_agent_session(session_id)?;
    Ok(())
}
```

**仓储缺口：** `crates/klyro-store/src/agent/sessions.rs` 目前没有 `set_agent_session_mode`。先加：

```rust
pub fn set_agent_session_mode(&mut self, id: &str, mode: AgentMode) -> Result<(), StoreError> {
    let now = now_rfc3339();
    let affected = self.conn.execute(
        "UPDATE agent_sessions SET chat_mode = ?1, updated_at = ?2 WHERE id = ?3",
        params![mode.as_str(), now, id],
    )?;
    if affected == 0 { return Err(StoreError::NotFound); }
    Ok(())
}
```

并在 `sessions.rs` 测试模块补一条模式更新断言。

四个 Tauri 命令：

```rust
#[tauri::command]
pub async fn agent_list_sessions(state: State<'_, AppState>) -> Result<Vec<AgentSession>, CommandError> {
    with_store(state.inner(), |store| list_sessions(store)).await
}

#[tauri::command]
pub async fn agent_create_session(
    state: State<'_, AppState>,
    request: AgentCreateSessionRequest,
) -> Result<AgentSession, CommandError> {
    with_store(state.inner(), move |store| create_session(store, request)).await
}

#[tauri::command]
pub async fn agent_delete_session(
    state: State<'_, AppState>,
    id: String,
) -> Result<(), CommandError> {
    let manager = state.agent_chat.clone();
    with_store(state.inner(), move |store| delete_session(store, &manager, &id)).await
}

#[tauri::command]
pub async fn agent_session_messages(
    state: State<'_, AppState>,
    id: String,
) -> Result<Vec<AgentMessage>, CommandError> {
    with_store(state.inner(), move |store| messages(store, &id)).await
}

#[tauri::command]
pub async fn agent_set_session_mode(
    state: State<'_, AppState>,
    id: String,
    mode: AgentMode,
) -> Result<AgentSession, CommandError> {
    with_store(state.inner(), move |store| set_mode(store, &id, mode)).await
}
```

`commands/mod.rs` 增加 `pub mod agent_chat;`；`lib.rs` 的 `generate_handler!` 注册这五个命令。

- [ ] **Step 5: 运行测试**

Run: `cargo test --manifest-path src-tauri/Cargo.toml commands::agent_chat`

Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add crates/klyro-store/src/agent/sessions.rs src-tauri/src/dto.rs src-tauri/src/commands/agent_chat.rs src-tauri/src/commands/mod.rs src-tauri/src/lib.rs
git commit -m "feat(agent): add chat session commands"
```

---

## Task 7: 聊天与停止命令（落库、事件、spawn）

**Files:**
- Modify: `src-tauri/src/commands/mod.rs`（新增 `with_store_arc`）
- Modify: `src-tauri/src/commands/agent_chat.rs`
- Modify: `src-tauri/src/lib.rs`
- Test: `src-tauri/src/commands/agent_chat.rs`

- [ ] **Step 1: 写测试**

用一个 `FakeProvider`（实现 `ChatProvider`）覆盖：

```rust
#[tokio::test]
async fn reply_turn_persists_user_and_assistant_messages() {
    // prepare -> started；run_chat_task -> done
    // 断言：2 条消息、roles、payload.status=done、事件顺序 started/intent/delta*/done
}

#[tokio::test]
async fn task_turn_never_calls_stream_and_persists_notice() {
    // 分类返回 {"kind":"task"}；断言 stream 调用 0 次、助手正文等于 TASK_NOTICE
}

#[tokio::test]
async fn stop_persists_partial_and_emits_stopped() {
    // FakeProvider 流式发送 "半句" 后等待；cancel；断言助手消息 status=stopped、正文 "半句"
}

#[tokio::test]
async fn provider_error_emits_error_and_keeps_partial() { /* status=error */ }

#[tokio::test]
async fn empty_partial_is_not_persisted() {
    // 分类阶段取消：只有用户消息，没有助手消息；事件为 stopped
}

#[tokio::test]
async fn busy_session_rejects_a_second_chat_before_writing() {
    // 已有 run；第二次 prepare 返回 busy；用户消息数量不变
}

#[tokio::test]
async fn deleted_session_during_run_reports_not_found_without_panicking() { /* ... */ }
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cargo test --manifest-path src-tauri/Cargo.toml commands::agent_chat`

Expected: FAIL。

- [ ] **Step 3: 增加 `with_store_arc`**

`commands/mod.rs`：

```rust
pub(crate) async fn with_store_arc<T, F>(
    store: std::sync::Arc<std::sync::Mutex<Store>>,
    f: F,
) -> Result<T, CommandError>
where
    T: Send + 'static,
    F: FnOnce(&mut Store) -> Result<T, CommandError> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = store.lock().map_err(|_| CommandError::internal("存储锁不可用"))?;
        f(&mut guard)
    })
    .await
    .map_err(|e| CommandError::internal(e.to_string()))?
}
```

- [ ] **Step 4: 实现准备阶段**

先补充聊天所需导入（替换 Task 6 的导入块）：

```rust
use std::sync::Arc;

use klyro_agent::chat::{ChatContext, ChatOutcome, DriverEvent, IntentKind};
use klyro_agent::error::AgentError;
use klyro_agent::provider::{ChatMessage, ChatProvider, OpenAiProvider, Usage};
use klyro_agent::runner::CancelToken;
use klyro_store::agent::{AgentMessage, AgentRole, AgentSession};
use klyro_store::models::AgentMode;
use klyro_store::{Store, StoreError};
use secrecy::ExposeSecret;
use tauri::ipc::Channel;
use tauri::State;
use uuid::Uuid;

use crate::commands::{with_store, with_store_arc};
use crate::dto::{
    AgentChatAccepted, AgentChatEvent, AgentChatStopResult, AgentCreateSessionRequest,
    AgentIntentKind, AgentUsage,
};
use crate::error::CommandError;
use crate::services::agent_chat::{AgentChatManager, RunGuard};
use crate::state::AppState;
use crate::vault::{agent_api_key_account, CredentialStore};
```

```rust
const MAX_INPUT_CHARS: usize = 8_000;

fn validate_input(content: &str) -> Result<String, CommandError> {
    let text = content.trim();
    if text.is_empty() {
        return Err(CommandError::new("invalid_input", "消息不能为空"));
    }
    if text.chars().count() > MAX_INPUT_CHARS {
        return Err(CommandError::new("invalid_input", "消息过长"));
    }
    Ok(text.to_string())
}

struct Prepared {
    history: Vec<ChatMessage>,
    context: Option<ChatContext>,
    provider: Arc<dyn ChatProvider>,
    user_message: AgentMessage,
}

/// 一次完成：校验配置、读取 Key、构建 provider、写用户消息。
/// 任何校验失败都在写消息之前返回，避免留下孤立的用户消息。
fn prepare_in_store(
    store: &mut Store,
    vault: &dyn CredentialStore,
    session_id: &str,
    text: &str,
) -> Result<Prepared, CommandError> {
    let session = store.get_agent_session(session_id)?;
    let settings = store.get_settings()?;
    if !settings.agent.enabled {
        return Err(CommandError::new("disabled", "Agent 未启用，请先在设置中启用"));
    }
    let profile = settings
        .agent
        .profiles
        .iter()
        .find(|p| p.id == settings.agent.active_profile_id)
        .ok_or_else(|| CommandError::new("config", "Agent 配置不存在"))?;
    if profile.base_url.trim().is_empty() || profile.model.trim().is_empty() {
        return Err(CommandError::new("config", "请先填写 Base URL 与模型名"));
    }
    let key = vault
        .get(&agent_api_key_account(&profile.id))?
        .ok_or_else(|| CommandError::new("missing_key", "尚未保存 API Key"))?;
    let provider: Arc<dyn ChatProvider> = Arc::new(
        OpenAiProvider::new(&profile.base_url, key.expose_secret(), &profile.model)
            .map_err(|error| CommandError::new("config", error.to_string()))?,
    );

    let context = session.terminal_session_id.as_deref().and_then(|saved_id| {
        store.get_session(saved_id).ok().map(|saved| ChatContext {
            host: saved.host,
            user: saved.user,
            cwd: saved.default_path.unwrap_or_else(|| "~".into()),
        })
    });
    let history = store
        .list_agent_messages(session_id)?
        .into_iter()
        .filter(|m| !m.content.trim().is_empty())
        .map(|m| match m.role {
            AgentRole::User => ChatMessage::user(m.content),
            AgentRole::Assistant => ChatMessage::assistant(m.content),
            AgentRole::System => ChatMessage::system(m.content),
        })
        .collect();

    let user_message = store.append_agent_message(
        &Uuid::new_v4().to_string(),
        session_id,
        AgentRole::User,
        text,
        None,
    )?;
    if store.get_agent_session(session_id)?.title == DEFAULT_TITLE {
        let title = text.lines().next().unwrap_or("").chars().take(30).collect::<String>();
        let _ = store.rename_agent_session(session_id, &title);
    }
    Ok(Prepared { history, context, provider, user_message })
}
```

准备阶段：

```rust
async fn prepare_chat(
    store: Arc<Mutex<Store>>,
    vault: Arc<dyn CredentialStore>,
    manager: &AgentChatManager,
    session_id: String,
    content: String,
    emit: &Channel<AgentChatEvent>,
) -> Result<ChatSetup, CommandError> {
    let text = validate_input(&content)?;
    let run_id = Uuid::new_v4().to_string();
    let handle = manager.begin(&session_id, &run_id)?;

    let prepared = {
        let session = session_id.clone();
        with_store_arc(store, move |store| {
            prepare_in_store(store, vault.as_ref(), &session, &text)
        })
        .await
    };
    let prepared = match prepared {
        Ok(value) => value,
        Err(error) => {
            manager.finish(&session_id, &run_id); // 准备失败必须释放注册
            return Err(error);
        }
    };

    emit.send(AgentChatEvent::Started {
        run_id: run_id.clone(),
        session_id: session_id.clone(),
        user_message: prepared.user_message.clone(),
    })
    .map_err(|error| {
        manager.finish(&session_id, &run_id);
        CommandError::new("ipc", format!("无法推送事件：{error}"))
    })?;

    Ok(ChatSetup {
        session_id,
        run_id,
        cancel: handle.cancel,
        history: prepared.history,
        context: prepared.context,
        provider: prepared.provider,
        user_message: prepared.user_message,
    })
}
```

`ChatSetup` 最终字段：

```rust
struct ChatSetup {
    session_id: String,
    run_id: String,
    cancel: CancelToken,
    history: Vec<ChatMessage>,
    context: Option<ChatContext>,
    provider: Arc<dyn ChatProvider>,
    user_message: AgentMessage,
}
```

- [ ] **Step 5: 执行阶段**

```rust
async fn run_chat_task<F>(
    store: Arc<Mutex<Store>>,
    manager: AgentChatManager,
    setup: ChatSetup,
    mut emit: F,
) where
    F: FnMut(AgentChatEvent) + Send + 'static,
{
    let _guard = RunGuard::new(manager, setup.session_id.clone(), setup.run_id.clone());
    let run_id = setup.run_id.clone();
    let session_id = setup.session_id.clone();

    let mut driver_emit = |event: DriverEvent| {
        let payload = match event {
            DriverEvent::Intent { kind } => AgentChatEvent::Intent {
                run_id: run_id.clone(), session_id: session_id.clone(),
                kind: map_intent(kind),
            },
            DriverEvent::Delta { text } => AgentChatEvent::Delta {
                run_id: run_id.clone(), session_id: session_id.clone(), text,
            },
        };
        emit(payload);
    };

    let outcome = klyro_agent::chat::run_turn(
        setup.provider.as_ref(), &setup.cancel, &setup.history,
        &setup.user_message.content, setup.context.as_ref(), &mut emit,
    ).await;

    let plan = terminal_plan(outcome); // 纯函数，见 Step 6
    let terminal = apply_terminal(Arc::clone(&store), &run_id, &session_id, plan).await;
    emit(terminal);
}
```

- [ ] **Step 6: 终止事件与落库（纯函数 + 异步应用）**

```rust
enum TerminalPlan {
    Done { content: String, payload: String, usage: Option<Usage> },
    Stopped { content: String, payload: String },
    Error { kind: String, message: String, partial: Option<(String, String)> },
}

fn terminal_plan(outcome: ChatOutcome) -> TerminalPlan {
    match outcome {
        ChatOutcome::Replied { content, usage } => TerminalPlan::Done {
            payload: serde_json::json!({"status":"done","intent":"reply","usage":usage.as_ref().map(|u| serde_json::json!({
                "promptTokens": u.prompt_tokens, "completionTokens": u.completion_tokens
            }))}).to_string(),
            content, usage,
        },
        ChatOutcome::Clarified { content } => TerminalPlan::Done {
            payload: serde_json::json!({"status":"done","intent":"clarify"}).to_string(),
            content, usage: None,
        },
        ChatOutcome::TaskDeferred { content } => TerminalPlan::Done {
            payload: serde_json::json!({"status":"done","intent":"task"}).to_string(),
            content, usage: None,
        },
        ChatOutcome::Stopped { partial } => TerminalPlan::Stopped {
            payload: serde_json::json!({"status":"stopped"}).to_string(),
            content: partial,
        },
        ChatOutcome::Failed { error, partial } => {
            let kind = error_kind(&error).to_string();
            let message = error.to_string();
            let partial_record = if partial.trim().is_empty() {
                None
            } else {
                let payload = serde_json::json!({"status":"error","kind": &kind}).to_string();
                Some((partial, payload))
            };
            TerminalPlan::Error { kind, message, partial: partial_record }
        }
    }
}

fn map_intent(kind: IntentKind) -> AgentIntentKind {
    match kind {
        IntentKind::Reply => AgentIntentKind::Reply,
        IntentKind::Task => AgentIntentKind::Task,
        IntentKind::Clarify => AgentIntentKind::Clarify,
    }
}

fn error_kind(error: &AgentError) -> &'static str {
    match error {
        AgentError::Auth => "auth",
        AgentError::NotFound => "not_found",
        AgentError::RateLimit { .. } => "rate_limit",
        AgentError::Server { .. } => "server",
        AgentError::Http { .. } => "http",
        AgentError::Network(_) => "network",
        AgentError::Timeout => "timeout",
        AgentError::Stream(_) => "stream",
        AgentError::Json(_) => "json",
        AgentError::Config(_) => "config",
        AgentError::Cancelled => "cancelled",
        AgentError::Denied(_) | AgentError::Command(_) | AgentError::Io(_) => "other",
    }
}
```

`apply_terminal(store: Arc<Mutex<Store>>, run_id: &str, session_id: &str, plan: TerminalPlan) -> AgentChatEvent`：

- `Done`：`append_agent_message`（assistant，payload）；成功则 `Done { message, usage }`；`StoreError::NotFound` 映射为 `Error { kind:"not_found", message:"会话已删除", partial:None }`；其他存储错误映射为 `Error { kind:"storage", ... }`。
- `Stopped`：content 为空 → 不落库，`Stopped { message: None }`；否则落库并返回消息。
- `Error`：partial 为空 → `Error { kind, message, message_record: None }`；否则尽力落库；落库失败仍返回 `Error`，`message_record=None`。

**payload 字段名：** `usage.promptTokens` 直接写入 JSON，与前端 `AgentUsage` 一致；读取历史时前端只解析 `status` / `intent`，不依赖 usage。

- [ ] **Step 7: 命令与停止**

```rust
#[tauri::command]
pub async fn agent_chat(
    state: State<'_, AppState>,
    session_id: String,
    content: String,
    on_event: Channel<AgentChatEvent>,
) -> Result<AgentChatAccepted, CommandError> {
    let setup = prepare_chat(
        Arc::clone(&state.store),
        Arc::clone(&state.vault),
        &state.agent_chat,
        session_id,
        content,
        &on_event,
    ).await?;

    let run_id = setup.run_id.clone();
    let channel = on_event.clone();
    let task = run_chat_task(
        Arc::clone(&state.store),
        state.agent_chat.clone(),
        setup,
        move |event| {
            let _ = channel.send(event);
        },
    );
    tauri::async_runtime::spawn(task);

    Ok(AgentChatAccepted { run_id })
}

#[tauri::command]
pub async fn agent_chat_stop(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<AgentChatStopResult, CommandError> {
    Ok(AgentChatStopResult { stopped: state.agent_chat.stop(&session_id) })
}
```

**为什么 spawn 而不是在命令里 await：** 会话切换/窗口路由变化不会取消命令 future，避免「前端走了、后端还在写」或「前端没走、任务被丢弃」两种不确定状态；停止只依赖注册表，不依赖命令 future 是否存活。

- [ ] **Step 8: 运行测试**

Run: `cargo test --manifest-path src-tauri/Cargo.toml commands::agent_chat`

Expected: PASS。逐项核对：用户消息先落库、终止事件唯一、partial 与 delta 一致、busy 不写消息。

- [ ] **Step 9: 提交**

```bash
git add src-tauri/src/commands/mod.rs src-tauri/src/commands/agent_chat.rs src-tauri/src/lib.rs
git commit -m "feat(agent): stream chat replies with persistence and stop"
```

---

## Task 8: 前端类型、IPC 与 AgentStore

**Files:**
- Modify: `src/ipc/types.ts`
- Modify: `src/ipc/commands.ts`
- Create: `src/agent/agent-store.ts`
- Create: `src/agent/agent-store.test.ts`

- [ ] **Step 1: 类型**

`src/ipc/types.ts` 追加：

```ts
export type AgentRole = "user" | "assistant" | "system";

export interface AgentSession {
  id: string;
  title: string;
  chatMode: AgentMode;
  terminalSessionId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AgentMessage {
  id: string;
  sessionId: string;
  seq: number;
  role: AgentRole;
  content: string;
  /** plan / status / usage JSON；普通用户消息为 null。 */
  payload: string | null;
  createdAt: string;
}

export interface AgentChatAccepted {
  runId: string;
}

export interface AgentChatStopResult {
  stopped: boolean;
}

export interface AgentUsage {
  promptTokens: number;
  completionTokens: number;
}

export type AgentIntentKind = "reply" | "task" | "clarify";

export type AgentChatEvent =
  | { type: "started"; payload: { runId: string; sessionId: string; userMessage: AgentMessage } }
  | { type: "intent"; payload: { runId: string; sessionId: string; kind: AgentIntentKind } }
  | { type: "delta"; payload: { runId: string; sessionId: string; text: string } }
  | {
      type: "done";
      payload: { runId: string; sessionId: string; message: AgentMessage; usage?: AgentUsage | null };
    }
  | {
      type: "stopped";
      payload: { runId: string; sessionId: string; message?: AgentMessage | null; reason: string };
    }
  | {
      type: "error";
      payload: {
        runId: string;
        sessionId: string;
        kind: string;
        message: string;
        partial?: AgentMessage | null;
      };
    };
```

- [ ] **Step 2: IPC 封装**

`src/ipc/commands.ts` 的 `AppApi` 增加：

```ts
agentListSessions(): Promise<AgentSession[]>;
agentCreateSession(request: {
  terminalSessionId?: string | null;
  title?: string | null;
}): Promise<AgentSession>;
agentDeleteSession(id: string): Promise<void>;
agentSessionMessages(id: string): Promise<AgentMessage[]>;
agentSetSessionMode(id: string, mode: AgentMode): Promise<AgentSession>;
/** 立即返回 runId；流式内容通过 Channel 推送。 */
agentChat(
  sessionId: string,
  content: string,
  onEvent: (event: AgentChatEvent) => void,
): Promise<AgentChatAccepted>;
/** 幂等；没有运行时返回 stopped=false。 */
agentChatStop(sessionId: string): Promise<AgentChatStopResult>;
```

实现：

```ts
agentListSessions: () => call<AgentSession[]>("agent_list_sessions"),
agentCreateSession: (request) => call<AgentSession>("agent_create_session", { request }),
agentDeleteSession: (id) => call<void>("agent_delete_session", { id }),
agentSessionMessages: (id) => call<AgentMessage[]>("agent_session_messages", { id }),
agentSetSessionMode: (id, mode) => call<AgentSession>("agent_set_session_mode", { id, mode }),
agentChat: (sessionId, content, onEvent) => {
  const eventChannel = new Channel<AgentChatEvent>();
  eventChannel.onmessage = onEvent;
  return call<AgentChatAccepted>("agent_chat", { sessionId, content, onEvent: eventChannel });
},
agentChatStop: (sessionId) => call<AgentChatStopResult>("agent_chat_stop", { sessionId }),
```

同步补 import 类型。

- [ ] **Step 3: Store 测试**

```ts
it("applies a reply stream in order", () => {
  const store = new AgentStore(fakeApi);
  store.applyEvent(started("s-1", "u-1"));
  store.applyEvent(intent("reply"));
  store.applyEvent(delta("你"));
  store.applyEvent(delta("好"));
  store.applyEvent(done("a-1", "你好"));
  expect(store.snapshot().messages.map((m) => m.id)).toEqual(["u-1", "a-1"]);
  expect(store.snapshot().streaming).toBeNull();
  expect(store.snapshot().status).toBe("ready");
});

it("keeps the stopped partial message", () => { /* stopped 携带 message */ });
it("shows an error without inventing an assistant message", () => { /* error 无 partial */ });
it("ignores events for another session", () => { /* active s-1，事件 s-2 */ });
it("does not append a duplicate started message", () => { /* 已有 u-1 再 started */ });
it("rejects a second send while streaming", async () => { /* api.agentChat 只调用一次 */ });
it("stop calls the backend and waits for the terminal event", async () => { /* status stopping */ });
it("delete stops the run before removing the session", async () => { /* 调用顺序 */ });
```

- [ ] **Step 4: 实现 Store**

```ts
export interface AgentState {
  sessions: AgentSession[];
  activeId: string | null;
  messages: AgentMessage[];
  status: "idle" | "loading" | "ready" | "sending" | "streaming" | "stopping";
  streaming: { runId: string | null; intent: AgentIntentKind | null; text: string } | null;
  error: { kind: string; message: string } | null;
}

export class AgentStore {
  constructor(private readonly api: AgentChatApi) { /* initial state */ }
  snapshot(): Readonly<AgentState>;
  subscribe(listener: () => void): () => void;

  async loadSessions(): Promise<void>;
  async selectSession(id: string): Promise<void>;
  async createSession(terminalSessionId: string | null): Promise<AgentSession>;
  async deleteSession(id: string): Promise<void>;
  async setMode(mode: AgentMode): Promise<void>;
  async send(content: string): Promise<boolean>;
  async stop(): Promise<void>;
  applyEvent(event: AgentChatEvent): void;
}
```

关键规则：

- `selectSession`：生成中直接返回，避免界面与后台流错位。
- `send`：没有 active 会话时返回 `false`，由面板先按当前工作区会话创建；状态 `sending` → 收到 `started` 后转 `streaming`；invoke reject 时 `status="ready"` 并写 `error`。`agentChat` 的 resolve 只记录 runId，不得覆盖事件已经设置的 `streaming` 状态（事件可能先于 promise 到达）。
- `stop()`：调用 `agentChatStop(activeId)`；若返回 `stopped=false`，说明终止事件已在路上，不强行改状态。若 2 s 内仍处于 `streaming`，重新拉取该会话消息并清空流式缓冲（防止事件丢失导致永久卡住）。
- `applyEvent` 先校验 `payload.sessionId === state.activeId`；`started` 按 id 去重后追加用户消息；`done/stopped/error.partial` 按 id 去重后追加；终止事件清空 `streaming`、`status="ready"`；`error` 保留错误。
- `delta` 只拼接到 `streaming.text`，不写入 `messages`；`done/stopped` 后以落库消息为唯一正文，避免渲染两份。
- 终止后调用一次 `loadSessions()` 刷新标题排序（首次消息会自动改名），失败忽略。
- `createSession` 标题固定 `"新对话"`，由后端在首条消息后自动改名。
- `deleteSession`：若 `id === activeId`，先把 `activeId=null`、`messages=[]`，再 `await api.agentChatStop(id)`，最后删除；这样停止事件到达时会被「非活动会话」规则丢弃。删除后选列表下一条或 `null`。

- [ ] **Step 5: 运行测试**

Run: `npx vitest run src/agent/agent-store.test.ts`

Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add src/ipc/types.ts src/ipc/commands.ts src/agent/agent-store.ts src/agent/agent-store.test.ts
git commit -m "feat(agent): add chat IPC and frontend store"
```

---

## Task 9: Agent 面板与样式

**Files:**
- Create: `src/agent/agent-panel.ts`
- Create: `src/agent/agent-panel.test.ts`
- Create: `src/styles/views/agent.css`
- Modify: `src/styles/index.css`

- [ ] **Step 1: 写测试**

```ts
it("shows the empty state and suggestion chips", () => { /* .qs-agent-empty 可见，3 个建议 */ });

it("clicking a suggestion fills the composer without sending", () => { /* textarea.value */ });

it("sends with Enter and sends Shift+Enter as a newline", async () => {
  // Enter -> api.agentChat("s-1", "你好", fn)
  // Shift+Enter -> 不调用，textarea 保留换行
});

it("shows the stop button only while streaming", () => {
  // started 后 stop.hidden=false；done 后隐藏
});

it("stop calls agentChatStop once", async () => { /* 点击停止 */ });

it("renders the missing-key banner and opens the Agent settings tab", async () => {
  // agentApiKeyState -> "missing"；点击 CTA -> openSettings()
});

it("re-checks configuration after the user returns from settings", async () => {
  // 第一次 missing；点击「重新检查」；第二次 present；banner 消失
});

it("renders a stopped message with a status chip and a failed message with an error chip", () => {
  // payload {"status":"stopped"} / {"status":"error","kind":"network"}
});

it("collapses to a rail and restores the saved width", () => {
  // localStorage: klyro.agent.collapsed=1, klyro.agent.width=360
});

it("clamps a dragged width and hides the resizer when collapsed", () => {
  // PointerDown/Move/Up -> 280/480 边界；collapsed -> resizer 不可见
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run src/agent/agent-panel.test.ts`

Expected: FAIL，模块不存在。

- [ ] **Step 3: 组件接口**

```ts
export interface AgentPanelContext {
  sessionId: string;
  title: string;
}

export interface AgentPanelOptions {
  api: AgentChatApi;
  /** 当前工作区标签对应的保存会话；首页/无标签时为 null。 */
  currentSession: () => AgentPanelContext | null;
  getSettings: () => AppSettings | null;
  openSettings: () => void;
}

export interface AgentPanelView {
  readonly element: HTMLElement;
  /** 首页隐藏；不销毁 DOM。 */
  setVisible(visible: boolean): void;
  dispose(): void;
}

export function createAgentPanel(options: AgentPanelOptions): AgentPanelView;
```

`AgentChatApi` 由 `commands.ts` 导出：

```ts
export type AgentChatApi = Pick<
  AppApi,
  | "agentListSessions"
  | "agentCreateSession"
  | "agentDeleteSession"
  | "agentSessionMessages"
  | "agentSetSessionMode"
  | "agentChat"
  | "agentChatStop"
  | "agentApiKeyState"
>;
```

- [ ] **Step 4: DOM 结构**

```html
<aside class="qs-agent-panel" aria-label="Agent 对话">
  <div class="qs-agent-resizer" role="separator" aria-orientation="vertical"
       aria-label="调整 Agent 面板宽度" tabindex="0"></div>
  <div class="qs-agent-rail" hidden>
    <button class="qs-icon-btn" aria-label="展开 Agent 面板" title="展开 Agent">…</button>
  </div>
  <div class="qs-agent-body">
    <header class="qs-agent-head">
      <select class="qs-agent-session" aria-label="选择 Agent 会话"></select>
      <button class="qs-icon-btn" data-action="new" aria-label="新建会话" title="新建会话">…</button>
      <button class="qs-icon-btn" data-action="delete" aria-label="删除会话" title="删除会话">…</button>
      <button class="qs-icon-btn" data-action="collapse" aria-label="折叠 Agent 面板" title="折叠">…</button>
    </header>
    <div class="qs-agent-context">
      <span class="qs-agent-status">空闲</span>
      <span class="qs-agent-binding">user@host · 绑定会话标题</span>
    </div>
    <div class="qs-agent-mode">
      <label>模式</label>
      <select class="qs-agent-mode-select">auto / plan / flow</select>
      <span class="qs-agent-mode-note">模式将在任务执行阶段生效</span>
    </div>
    <div class="qs-agent-banner" hidden></div>
    <div class="qs-agent-messages" role="log" aria-live="polite"></div>
    <div class="qs-agent-empty">
      <div class="qs-agent-empty__title">从一个问题开始</div>
      <div class="qs-agent-suggestions">…</div>
    </div>
    <form class="qs-agent-composer">
      <textarea aria-label="Agent 输入" placeholder="问点什么…（Enter 发送，Shift+Enter 换行）"></textarea>
      <div class="qs-agent-composer__actions">
        <button type="submit" class="qs-btn qs-btn-primary">发送</button>
        <button type="button" class="qs-btn qs-btn-secondary" data-action="stop" hidden>停止</button>
      </div>
    </form>
    <footer class="qs-agent-footnote">对话内容会发送到设置中选择的模型服务。</footer>
  </div>
</aside>
```

建议问题（点击仅填入输入框）：

- 「怎么查看当前磁盘占用？」
- 「如何排查 nginx 的 502？」
- 「解释 systemctl status 的输出」

- [ ] **Step 5: 交互规则**

- 首次挂载：`agentStore.loadSessions()`；有会话则选中最近一条并加载消息，否则显示空状态。
- 新建：`agentStore.createSession(currentSession()?.sessionId ?? null)`；创建后聚焦输入框。
- 删除：`window.confirm("删除该会话及其消息？")`；确认后调用 store。
- 发送：去掉首尾空白；空内容不发送；`Enter` 且非 `isComposing` 时发送，`Shift+Enter` 换行。
- 生成中：禁用会话切换、新建、删除、模式选择；显示停止按钮；输入框仍可编辑但不发送（发送按钮禁用）。状态文字显示「生成中」；终止后若最后一条助手消息 `payload.status=stopped` 显示「已停止」，若有 `error` 显示「出错」，否则「空闲」。
- 配置检查：挂载时与每次「重新检查」时执行：
  ```ts
  const settings = options.getSettings();
  const profile = settings?.agent.profiles.find(
    (item) => item.id === settings.agent.activeProfileId,
  );
  if (!settings?.agent.enabled) => banner "Agent 未启用" + CTA
  else if (!profile) => banner "Agent 配置不存在" + CTA
  else const state = await api.agentApiKeyState(profile.id);
       if (state === "unavailable") => banner "系统凭据库不可用" + CTA
       else if (state !== "present") => banner "尚未保存 API Key" + CTA
  ```
  CTA 调用 `options.openSettings()`（main.ts 已绑定到 Agent 标签）；旁边提供「重新检查」。
- 发送返回 `missing_key` / `config` / `disabled` / `auth` 时，显示同一个 banner 或错误条，并提供 CTA。
- 渲染消息：
  - 用户：纯文本，保留换行。
  - 助手：流式期间用 `streaming.text`；终止后以 `message.content` 为准。
  - `payload.status=stopped` 显示「已停止」chip；`error` 显示「出错」chip 并展示错误条；`done` 且有 usage 时显示 `prompt + completion` token 数。
- 自动滚动：仅当用户已在底部 40px 内时跟随；用户上滚后不抢滚动。
- 折叠：`klyro.agent.collapsed=1`；宽度 `klyro.agent.width`（280–480，默认 360）；折叠时保留 40px rail，`aria-expanded=false`。
- 宽度拖拽：在面板左边缘的 `.qs-agent-resizer` 上拖动，实时写入 `--qs-agent-width` 并持久化；键盘左右方向键每次 8px，`Shift` 加速到 24px。折叠时 resizer 隐藏。
- 主题/密度全部使用现有 CSS 变量，不写死颜色。

- [ ] **Step 6: CSS 要点**

```css
@layer views {
  .qs-agent-panel {
    flex: 0 0 auto;
    display: flex;
    min-height: 0;
    background: var(--qs-color-bg-elevated);
    border-left: 1px solid var(--qs-color-border);
  }
  .qs-agent-panel.is-collapsed { width: 40px; }
  .qs-agent-panel.is-collapsed .qs-agent-body,
  .qs-agent-panel.is-collapsed .qs-agent-resizer { display: none; }
  .qs-agent-panel:not(.is-collapsed) .qs-agent-rail { display: none; }
  .qs-agent-resizer {
    flex: none;
    width: 5px;
    cursor: col-resize;
    background: transparent;
    border-left: 1px solid var(--qs-color-border);
  }
  .qs-agent-resizer:hover,
  .qs-agent-resizer:focus-visible { background: var(--qs-color-accent-soft); }
  .qs-agent-body { width: var(--qs-agent-width, 360px); display: flex; flex-direction: column; min-height: 0; }
  .qs-agent-messages { flex: 1; min-height: 0; overflow-y: auto; padding: var(--qs-space-3); display: flex; flex-direction: column; gap: var(--qs-space-3); }
  .qs-agent-msg { max-width: 92%; white-space: pre-wrap; word-break: break-word; padding: var(--qs-space-2) var(--qs-space-3); border-radius: var(--qs-radius-md); }
  .qs-agent-msg.is-user { align-self: flex-end; background: var(--qs-color-accent-soft); }
  .qs-agent-msg.is-assistant { align-self: flex-start; background: var(--qs-color-bg); border: 1px solid var(--qs-color-border); }
  .qs-agent-msg.is-error { border-color: var(--qs-color-danger); }
  .qs-agent-chip { font-size: var(--qs-fs-xs); color: var(--qs-color-text-muted); }
  .qs-agent-banner { border-bottom: 1px solid var(--qs-color-border); padding: var(--qs-space-2) var(--qs-space-3); }
  .qs-agent-composer { border-top: 1px solid var(--qs-color-border); padding: var(--qs-space-2); }
  .qs-agent-composer textarea { resize: none; min-height: 64px; max-height: 160px; }
}
```

`index.css` 增加 `@import "./views/agent.css" layer(views);`。

- [ ] **Step 7: 运行测试**

Run: `npx vitest run src/agent/agent-panel.test.ts`

Expected: PASS。

- [ ] **Step 8: 提交**

```bash
git add src/agent/agent-panel.ts src/agent/agent-panel.test.ts src/styles/views/agent.css src/styles/index.css
git commit -m "feat(agent): add collapsible chat panel"
```

---

## Task 10: 工作区布局接入与设置初始标签

**Files:**
- Modify: `src/workspace/workspace.ts`
- Modify: `src/styles/views/workspace.css`
- Modify: `src/views/settings-dialog.ts`
- Modify: `src/main.ts`
- Test: `src/workspace/workspace.test.ts`
- Test: `src/views/settings-dialog.test.ts`

- [ ] **Step 1: 写测试**

```ts
// workspace.test.ts
it("mounts the agent panel beside the workspace main column", () => { /* body 子节点顺序 */ });
it("hides the agent panel on the home tab", () => { /* setVisible(false) */ });
it("keeps the status bar inside the main column", () => { /* statusbar.parentElement */ });

// settings-dialog.test.ts
it("opens directly on the Agent tab when initialTab is agent", () => { /* aria-selected */ });
```

- [ ] **Step 2: 工作区布局**

`WorkspaceViewOptions` 增加：

```ts
export interface AgentPanelLike {
  readonly element: HTMLElement;
  setVisible(visible: boolean): void;
}

export interface WorkspaceViewOptions {
  // ...
  agentPanel?: AgentPanelLike;
}
```

构造函数改为：

```ts
this.workspace = el("div", "qs-workspace");
this.statusbar = el("footer", "qs-statusbar");
this.empty = createEmptyState();

const main = el("div", "qs-workspace-main", [this.workspace, this.statusbar]);
const body = el("div", "qs-workspace-body", [main]);
if (this.options.agentPanel) {
  body.append(this.options.agentPanel.element);
}
this.element = el("div", "qs-workspace-view", [tabbar, body]);
```

`render()` 末尾：

```ts
const isHome = activeTabId === HOME_TAB_ID;
this.element.classList.toggle("is-home", isHome);
this.options.agentPanel?.setVisible(!isHome);
```

`dispose()` 不销毁外部注入的面板；由 `main.ts` 持有生命周期。

CSS：

```css
.qs-workspace-body {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: row; /* 原 column */
}
.qs-workspace-main {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
```

`.qs-workspace-view.is-home .qs-workspace-body { display: none; }` 保持不动，首页仍整体隐藏。

- [ ] **Step 3: 设置弹框初始标签**

把 `type SettingsTab` 改为 `export type SettingsTab`，并增加：

```ts
export interface SettingsDialogOptions {
  initialTab?: SettingsTab;
}

export function openSettingsDialog(store: AppStore, options: SettingsDialogOptions = {}): void {
  // ...
  let currentTab: SettingsTab = options.initialTab ?? "appearance";
```

`openDialog` 的 `initialFocus` 改为 `tabButtons.get(currentTab)`；`selectTab(currentTab)` 保持在构造尾部。测试用 `document.querySelector('[role="tab"][aria-selected="true"]')` 断言。

- [ ] **Step 4: `main.ts` 接线**

顶部补 `import { createAgentPanel } from "./agent/agent-panel";`，然后在 `workspaceStore` 创建之后、`createWorkspaceView` 之前：

```ts
const agentPanel = createAgentPanel({
  api,
  currentSession: () => {
    const { tabs, activeTabId } = workspaceStore.snapshot();
    const tab = tabs.find((item) => item.id === activeTabId);
    return tab ? { sessionId: tab.sessionId, title: tab.title } : null;
  },
  getSettings: () => store.snapshot().settings,
  openSettings: () => openSettingsDialog(store, { initialTab: "agent" }),
});

const workspaceView = createWorkspaceView(workspaceStore, store, {
  // ...现有选项
  agentPanel,
});
```

注意 `workspaceStore` 必须在面板创建前定义；`dispose` 由页面卸载路径统一调用（与现有视图一致）。

- [ ] **Step 5: 运行测试**

Run: `npx vitest run src/workspace/workspace.test.ts src/views/settings-dialog.test.ts`

Expected: PASS；现有工作区测试按新 DOM 更新。

- [ ] **Step 6: 提交**

```bash
git add src/workspace/workspace.ts src/styles/views/workspace.css src/views/settings-dialog.ts src/main.ts src/workspace/workspace.test.ts src/views/settings-dialog.test.ts
git commit -m "feat(agent): mount chat panel in workspace"
```

---

## Task 11: 全量门禁、真实验收与路线图

**Files:**
- Modify: `docs/ROADMAP.md`
- Test: 全量命令 + 手工验收

- [x] **Step 1: 自动化门禁**

```bash
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
npx tsc --noEmit
npx vitest run
npm run check:styles
npm run build
```

Expected: 全部通过。任何失败先修复，不得跳过。

- [x] **Step 2: 静态确认不存在执行路径**

```bash
rg -n "start_command|CommandRunner|klyro_core" src-tauri/src/commands/agent_chat.rs crates/klyro-agent/src/chat
```

Expected: 无输出。若 `klyro-core` 因 Cargo 依赖出现在构建产物中不算违规；此检查只针对聊天源码引用。

- [x] **Step 3: 手工验收**

启动 `npm run dev:2.0`，逐项记录结果：

1. 打开一个已连接会话，右侧面板可见；首页标签下面板隐藏。
2. 问「怎么查看当前磁盘占用？」：出现意图 `reply`，文本逐段出现，结束后消息落库。
3. 生成中点击「停止」：1 s 内停止，已生成文本保留并显示「已停止」。
4. 问「帮我重启 nginx」：只出现固定任务提示；终端输出没有任何变化；再问一个普通问题仍可回答。
5. 退出应用并重启：会话列表、消息、停止/错误状态恢复；进行中的生成不恢复（按 `idle` 处理）。
6. 在设置中清除 API Key 后发消息：出现「尚未保存 API Key」引导；点击 CTA 直达 Agent 标签；保存 Key 后点「重新检查」恢复。
7. 折叠面板、重启应用：折叠状态与宽度保留；主题切换、紧凑密度下无布局溢出。
8. 断网或填错 Base URL：错误提示可区分网络/地址/鉴权，且不会写助手消息（无 partial 时）。

> **验收记录（2026-12-02）：** 第 1–5、7 项通过；第 6、8 项未验证；第 7 项中面板宽度拖拽未通过自动化验证（代码路径正常）。整体验收标准（流式可停止、重启恢复、任务路径无 SSH）全部满足。

- [x] **Step 4: 回写 ROADMAP**

`docs/ROADMAP.md` 的 `## V2-M2 · Agent 面板与问答会话` 改为：

```markdown
**状态：** 已完成（YYYY-MM-DD）。**计划：** [2026-12-02-v2-m2-agent-panel-chat.md](superpowers/plans/2026-12-02-v2-m2-agent-panel-chat.md)。

**实测：** 全量门禁：`cargo test --workspace`、`cargo clippy --workspace --all-targets -- -D warnings`、`cargo fmt --check`、前端测试、`tsc --noEmit`、`npm run check:styles` 与 `npm run build` 全部通过。真实 GUI：问答流式返回；停止按钮在 1 s 内生效并保留部分文本；重启后会话与消息恢复；任务意图固定提示且 `rg` 确认聊天源码不引用 `start_command`；未配置引导可直达 Agent 设置标签。

**目标：** 建立 Agent 交互容器与最小价值：问答、流式输出、会话历史。

**交付：** 右侧可折叠面板、流式回答、停止生成、会话新建/切换/删除、消息持久化、意图分类（问答/澄清）；未配置引导。

**验收：** 问答流式返回且可停止；重启后会话恢复；任务执行路径断言不产生任何 SSH 命令。
```

日期与实际结果必须按真实情况填写；未通过项写「未通过/未验证」，不得写成「通过」。

- [x] **Step 5: 提交**

```bash
git add docs/ROADMAP.md
git commit -m "docs(roadmap): record v2-m2 acceptance"
```

---

## 计划自检

### 1. 规格覆盖

| 设计 / 路线图要求 | 对应任务 |
| --- | --- |
| 右侧可折叠 Agent 面板 | Task 9、Task 10 |
| 流式回答渲染 | Task 4、Task 7、Task 9 |
| 停止生成 1 s 内生效 | Task 1、Task 4、Task 5、Task 7、Task 11 |
| 会话新建/切换/删除/历史列表 | Task 6、Task 8、Task 9 |
| 消息持久化、重启恢复 | Task 6、Task 7、Task 8、Task 11 |
| 意图分类 reply/clarify/task | Task 2、Task 4、Task 7 |
| task 提示下一阶段开放 | Task 4（`TASK_NOTICE`） |
| 未配置引导 | Task 9（banner + `openSettings` initialTab） |
| 任务执行路径不产生 SSH 命令 | Task 4 模块边界 + Task 11 Step 2 静态检查 |
| 面板主题/密度一致 | Task 9 CSS 变量 + Task 11 Step 3 手工验收 |
| 上下文预算 24k | Task 3 |
| 停止幂等 | Task 5、Task 7 |

### 2. 不变量覆盖

| 不变量 | 验证位置 |
| --- | --- |
| I1 最多两次 provider 调用 | Task 4 `clarify_uses_one_delta_and_no_reply_call`、`task_returns_fixed_notice_without_second_request` |
| I2 intent 先于 delta | Task 4 事件顺序测试 |
| I3 唯一终止事件 | Task 7 全量回合测试 |
| I4 delta 拼接 === partial === 落库正文 | Task 4 停止测试 + Task 7 落库测试 |
| I5 无执行路径引用 | Task 11 Step 2 |
| I6 取消优先 | Task 4 `stop_wins_the_race_with_a_finished_stream` |
| I7 会话单运行、停止幂等 | Task 5 测试 |
| I8 用户消息先落库 | Task 7 `busy_session_rejects_a_second_chat_before_writing` + Task 6 |

### 3. 占位符检查

本计划没有 TBD/TODO。前端组件与 CSS 给出了结构与关键规则，未逐行复制完整实现；Rust 核心接口、状态机、事件、落库映射给出了可直接实现的代码。所有测试都写了可观察断言。

### 4. 类型一致性

- `ChatOutcome` / `DriverEvent` / `IntentKind` 仅在 `klyro-agent::chat` 定义；Tauri DTO 不重复定义同名枚举，只做映射。
- `AgentChatEvent` 的 serde 规则与 `TerminalEvent` 一致：`type` + `payload` + camelCase 字段。
- 前端 `AgentChatEvent` 的 `payload.partial` 对应 Rust `#[serde(rename = "partial")] message_record`。
- 会话 CRUD 的 IPC 名称与 `lib.rs` 注册、`commands.ts` 封装完全一致：`agent_list_sessions`、`agent_create_session`、`agent_delete_session`、`agent_session_messages`、`agent_set_session_mode`、`agent_chat`、`agent_chat_stop`。
- `AgentMode` 在前端已存在，直接复用，不新增同义类型。

### 5. 已知边界

- M2 不回放运行；`agent_runs` 等表保持空，M3 接入。
- 进行中的生成不跨重启恢复；崩溃时最多留下用户消息，不会留下半条助手消息（助手消息只在终止时写）。
- 面板同一时间只允许一个会话生成；不同会话也不能并发生成（全局 UI 串行），但后端注册表允许按会话扩展。
- 首 token 30 s 未单独实现（D2）；若用户对弱网首 token 敏感，应在 M2 验收前提出，M3 前补。
- 上下文不含真实命令输出（M2 不执行命令），因此回答只能给建议，不能声称已查看远端状态。

