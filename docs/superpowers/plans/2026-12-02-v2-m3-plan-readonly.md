# Klyro V2-M3 计划与只读执行 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 实现「任务 → 只读计划 → 当前终端执行 → 结论卡」闭环，运行、步骤、事件立即落库，执行期间锁定终端输入。

**Architecture:** 计划与任务驱动留在 `klyro-agent`（无 Tauri/SQLite 依赖）；`src-tauri` 新增 `TerminalCommandRunner`，把命令写入当前终端 PTY，用唯一 marker 捕获输出与退出码；`AgentTaskManager` 负责会话与终端绑定、锁输入、落库和事件推送；前端 `AgentStore` 消费事件并渲染计划卡/结论卡。

**Tech Stack:** Rust（tokio、async-trait、serde、regex、rusqlite）、Tauri 2、TypeScript、vitest、xterm.js。

**设计依据：** `docs/superpowers/specs/2026-12-02-v2-m3-plan-readonly-design.md`（已批准）。

---

## 文件结构（先锁定边界）

**klyro-agent（纯逻辑，不依赖 Tauri/SQLite/klyro-core）**

- Modify `crates/klyro-agent/src/error.rs`：新增 `ReadOnlyViolation`。
- Modify `crates/klyro-agent/src/risk.rs`：新增 `sensitive_path`。
- Modify `crates/klyro-agent/src/plan.rs`：计划/步骤可序列化，新增输出摘要、只读校验、中断标记。
- Modify `crates/klyro-agent/src/runner.rs`：`CommandRequest` 增加 `purpose`/`capture_echo`，trait 增加 `run_streaming` 默认方法。
- Modify `crates/klyro-agent/src/runtime.rs`：新增 `StepEvent`、`ExecutionPolicy`、`execute_plan_with`、`execute_read_only`。
- Modify `crates/klyro-agent/src/prompt.rs`：只读计划提示词、refuse 解析、结论提示词。
- Modify `crates/klyro-agent/src/planner.rs`：`generate_read_only`。
- Create `crates/klyro-agent/src/redact.rs`：ANSI 清理、脱敏、头尾截断。
- Create `crates/klyro-agent/src/task.rs`：探测、计划、执行、结论。
- Modify `crates/klyro-agent/src/lib.rs`：注册 `redact`、`task`。
- Modify `crates/klyro-agent/src/chat/driver.rs`：拆出 `classify_turn` 与 `answer_turn`，保留 `run_turn`。

**klyro-store**

- Modify `crates/klyro-store/src/agent/messages.rs`：`get_agent_message`、`update_agent_message`（计划模式复用同一条助手消息）。

**src-tauri**

- Modify `src-tauri/src/terminal/manager.rs`：输出 tap、agent 输入锁、终端绑定会话 id。
- Modify `src-tauri/src/services/terminal.rs`：reader 旁路输出；`ManagedTerminal` 写 `session_id`。
- Modify `src-tauri/src/commands/terminal.rs`：锁定期 `terminal_write` 返回 `busy`。
- Create `src-tauri/src/services/agent_runner.rs`：`MarkerCapture`、`TerminalCommandRunner`。
- Create `src-tauri/src/services/agent_task.rs`：`AgentTaskManager`（plan 暂存）。
- Create `src-tauri/src/commands/agent_task.rs`：任务路由、`agent_plan_start`、落库、事件推送。
- Modify `src-tauri/src/dto.rs`：新增任务事件。
- Modify `src-tauri/src/state.rs`：`agent_task`。
- Modify `src-tauri/src/commands/mod.rs`、`src-tauri/src/lib.rs`：注册模块与命令。

**前端**

- Modify `src/ipc/types.ts`：计划、结论、任务事件类型。
- Modify `src/ipc/commands.ts`：`agentChat` 增加 `terminalId`，新增 `agentPlanStart`。
- Modify `src/agent/agent-store.ts`：计划/结论状态、步骤事件、`startPlan`、消息按 id 替换。
- Modify `src/agent/agent-panel.ts`：计划卡、结论卡、开始执行、运行锁提示回调。
- Modify `src/styles/views/agent.css`：计划卡/结论卡/锁条样式（只用语义 token）。
- Modify `src/terminal/terminal-session.ts`：锁定期不发送输入；`busy` 不误判为断线。
- Modify `src/workspace/workspace.ts`：终端上方锁条。
- Modify `src/main.ts`：传递当前 `terminalId`，接线锁条。

**文档**

- Modify `docs/ROADMAP.md`、`docs/superpowers/specs/2026-12-01-v2-agent-program-design.md`、`docs/ARCHITECTURE.md`：实施完成后回写偏差与验收记录（Task 16）。

---

## 约束与不变量（实现时逐条对照）

1. 只读：计划任一 `write`/`high` 整份拒绝；执行前再复核。
2. 敏感路径：即使命令是 `cat/grep` 也拒绝，不执行、不发送模型。
3. 终端共享：命令与输出必须在当前 PTY 可见；禁止独立 exec 静默执行。
4. 锁：运行期间后端 `terminal_write` 返回 `busy`；停止/失败/终端关闭都释放。
5. marker：每条命令唯一 nonce；只取最后一组 BEGIN..END；缺 END 按超时/中断。
6. 单命令输出 64 KiB 头尾截断；发送模型与落库前脱敏。
7. 每次运行恰好一个终止事件；助手消息只在终止时落库一次。
8. 计划卡展示命令 = 实际执行命令（仅捕获包装不同）。

---

### Task 1: klyro-agent 只读错误与敏感路径

**Files:**
- Modify: `crates/klyro-agent/src/error.rs`
- Modify: `crates/klyro-agent/src/risk.rs`
- Test: 同上文件内 `#[cfg(test)]`

- [ ] **Step 1: 写失败测试（risk.rs 末尾新增）**

```rust
#[test]
fn detects_sensitive_paths_even_for_read_only_commands() {
    for command in [
        "cat /etc/shadow",
        "sudo cat /etc/sudoers",
        "grep root /etc/ssh/ssh_host_rsa_key",
        "cat ~/.ssh/id_rsa",
        "head -n 5 ~/.aws/credentials",
        "cat /proc/1/environ",
        "tail -n 20 ~/.kube/config",
        "cp /tmp/a.pem /tmp/b",
        "cat .netrc",
        "cat ~/.bash_history",
    ] {
        assert!(
            super::sensitive_path(command).is_some(),
            "must reject: {command}"
        );
    }
}

#[test]
fn allows_benign_read_only_paths() {
    for command in [
        "df -h /",
        "cat /var/log/nginx/access.log",
        "grep error /var/log/syslog",
        "systemctl --failed --no-legend",
    ] {
        assert!(super::sensitive_path(command).is_none(), "{command}");
    }
}
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cargo test -p klyro-agent risk::tests::detects_sensitive_paths -- --nocapture`
Expected: 编译失败，`sensitive_path` 不存在。

- [ ] **Step 3: 实现**

`error.rs` 的 `AgentError` 增加：

```rust
#[error("只读阶段拒绝执行：{0}")]
ReadOnlyViolation(String),
```

`risk.rs` 增加（放在 `assess` 之后）：

```rust
/// 命令是否引用了敏感文件。只读命令也不能读取这些路径。
///
/// 返回命中的原始路径片段，用于用户提示；未命中返回 `None`。
pub fn sensitive_path(command: &str) -> Option<String> {
    let dequoted = dequote_all(command);
    for token in dequoted.split(|ch: char| {
        ch.is_whitespace()
            || matches!(
                ch,
                '\'' | '"' | ';' | '|' | '&' | '(' | ')' | '<' | '>' | ',' | '`'
            )
    }) {
        let token = token.trim_end_matches(':');
        if token.is_empty() {
            continue;
        }
        if is_sensitive_path(token) {
            return Some(token.to_string());
        }
    }
    None
}

fn is_sensitive_path(token: &str) -> bool {
    // `~/.ssh/id_rsa` 去掉 `~` 后按绝对路径比较；相对路径也做后缀匹配。
    let path = token.strip_prefix('~').unwrap_or(token);
    const EXACT: [&str; 16] = [
        "/etc/shadow",
        "/etc/gshadow",
        "/etc/sudoers",
        "/.aws/credentials",
        "/.kube/config",
        "/.docker/config.json",
        "/.bash_history",
        "/.zsh_history",
        "/.netrc",
        "/.git-credentials",
        ".netrc",
        ".git-credentials",
        ".bash_history",
        ".zsh_history",
        "/root/.ssh/id_rsa",
        "/home/deploy/.ssh/id_rsa",
    ];
    if EXACT.contains(&path) {
        return true;
    }
    if path.starts_with("/etc/ssh/ssh_host_") && path.ends_with("_key") {
        return true;
    }
    if path.starts_with("/.ssh/id_") {
        return true;
    }
    if path.starts_with("/.ssh/") && path.ends_with("_rsa") {
        return true;
    }
    if path.starts_with("/proc/")
        && (path.ends_with("/environ") || path.ends_with("/mem"))
    {
        return true;
    }
    if path.starts_with("/.config/gcloud/") {
        return true;
    }
    if path.contains('/')
        && (path.ends_with(".pem")
            || path.ends_with(".key")
            || path.ends_with(".p12")
            || path.ends_with(".pfx"))
    {
        return true;
    }
    false
}
```

- [ ] **Step 4: 运行测试确认通过**

Run: `cargo test -p klyro-agent risk::tests`
Expected: 全部 PASS。

- [ ] **Step 5: 提交**

```bash
git add crates/klyro-agent/src/error.rs crates/klyro-agent/src/risk.rs
git commit -m "feat(agent): reject sensitive paths in read-only tasks"
```

---

### Task 2: 计划序列化、只读校验与输出摘要

**Files:**
- Modify: `crates/klyro-agent/src/plan.rs`

- [ ] **Step 1: 写失败测试（plan.rs tests 模块）**

```rust
#[test]
fn read_only_plan_rejects_write_and_high_steps() {
    let mut input = draft();
    input.steps[0].command = "systemctl restart nginx".into();
    let plan = Plan::from_draft(input, "重启", "h").unwrap();
    assert!(matches!(
        plan.validate_read_only(),
        Err(AgentError::ReadOnlyViolation(_))
    ));
}

#[test]
fn read_only_plan_rejects_sensitive_reads() {
    let mut input = draft();
    input.steps[0].command = "cat /etc/shadow".into();
    let plan = Plan::from_draft(input, "看密码", "h").unwrap();
    let error = plan.validate_read_only().unwrap_err().to_string();
    assert!(error.contains("/etc/shadow"));
}

#[test]
fn step_output_is_recorded_for_the_plan_snapshot() {
    let mut plan = Plan::from_draft(draft(), "巡检", "h").unwrap();
    plan.set_step_output("s1", "Filesystem  Size", true).unwrap();
    let step = plan.step("s1").unwrap();
    assert_eq!(step.output_excerpt, "Filesystem  Size");
    assert!(step.truncated);
}

#[test]
fn plan_serializes_camel_case_for_the_frontend() {
    let plan = Plan::from_draft(draft(), "巡检", "h").unwrap();
    let value = serde_json::to_value(&plan).unwrap();
    assert_eq!(value["steps"][0]["exitCode"], serde_json::Value::Null);
    assert_eq!(value["steps"][0]["risk"], "read");
    assert_eq!(value["status"], "draft");
    assert!(value.get("exit_code").is_none());
}
```

- [ ] **Step 2: 运行确认失败**

Run: `cargo test -p klyro-agent plan::tests::read_only_plan -- --nocapture`
Expected: 编译失败（`validate_read_only` 等不存在）。

- [ ] **Step 3: 实现**

文件顶部引入：

```rust
use serde::Serialize;
```

给 `PlanStatus`、`StepStatus` 增加 `Serialize` 与 lowercase：

```rust
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PlanStatus { Draft, Running, Awaiting, Deviation, Paused, Done, Stopped }

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum StepStatus { Pending, Running, Awaiting, Done, Failed, Skipped, Interrupted }
```

给 `PlanStep`、`Plan` 增加序列化：

```rust
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanStep {
    pub id: String,
    pub title: String,
    pub command: String,
    pub risk: RiskLevel,
    pub why: String,
    pub impact: String,
    pub status: StepStatus,
    pub approved_hash: Option<String>,
    pub exit_code: Option<u32>,
    pub duration_ms: u64,
    /// 头尾截断后的输出摘要；完整输出只在终端与前端内存。
    pub output_excerpt: String,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    // 现有字段保持不变
    // ...
}
```

`from_draft` 的 `PlanStep` 初始化增加：

```rust
output_excerpt: String::new(),
truncated: false,
```

新增方法（放在 `complete` 之后）：

```rust
/// 只读阶段闸门：任一非只读步骤或敏感路径都整份拒绝。
pub fn validate_read_only(&self) -> Result<(), AgentError> {
    for (index, step) in self.steps.iter().enumerate() {
        if let Some(path) = crate::risk::sensitive_path(&step.command) {
            return Err(AgentError::ReadOnlyViolation(format!(
                "当前阶段不允许读取敏感文件：{path}"
            )));
        }
        if step.risk != RiskLevel::Read {
            return Err(AgentError::ReadOnlyViolation(format!(
                "当前阶段只支持只读任务：第 {} 步「{}」需要写入权限",
                index + 1,
                step.title
            )));
        }
    }
    Ok(())
}

pub fn set_step_output(
    &mut self,
    id: &str,
    excerpt: impl Into<String>,
    truncated: bool,
) -> Result<(), AgentError> {
    let step = self.step_mut(id)?;
    step.output_excerpt = excerpt.into();
    step.truncated = truncated;
    Ok(())
}

/// 用户停止或终端关闭时把当前步骤标记为中断。
pub fn mark_interrupted(&mut self, id: &str, duration_ms: u64) -> Result<(), AgentError> {
    let step = self.step_mut(id)?;
    step.status = StepStatus::Interrupted;
    step.duration_ms = duration_ms;
    Ok(())
}
```

- [ ] **Step 4: 运行确认通过**

Run: `cargo test -p klyro-agent plan::tests`
Expected: 全部 PASS（包括原有测试）。

- [ ] **Step 5: 提交**

```bash
git add crates/klyro-agent/src/plan.rs
git commit -m "feat(agent): add read-only plan validation and snapshots"
```

---

### Task 3: 流式执行接口与只读执行策略

**Files:**
- Modify: `crates/klyro-agent/src/runner.rs`
- Modify: `crates/klyro-agent/src/runtime.rs`

- [ ] **Step 1: 写失败测试（runtime.rs tests）**

```rust
#[tokio::test]
async fn read_only_policy_rejects_mutated_write_step() {
    let mut plan = Plan::from_draft(draft(&[("磁盘", "df -h /")]), "巡检", "h").unwrap();
    plan.steps[0].command = "systemctl restart nginx".into();
    let runner = FakeRunner::new(vec![]);
    let mut events = Vec::new();
    let report = execute_read_only(&mut plan, &runner, &CancelToken::new(), &mut |event| {
        events.push(event)
    })
    .await
    .unwrap();
    assert_eq!(report.status, RunStatus::Failed);
    assert!(report.message.contains("只读"));
    assert!(runner.calls().is_empty());
    assert!(events.is_empty());
}

#[tokio::test]
async fn streaming_observes_started_output_and_finished() {
    let mut plan = Plan::from_draft(draft(&[("磁盘", "df -h /")]), "巡检", "h").unwrap();
    let runner = StreamingFakeRunner::new("disk ok\n");
    let mut events = Vec::new();
    let report = execute_plan_with(
        &mut plan,
        &runner,
        &CancelToken::new(),
        ExecutionPolicy::ReadOnly,
        &mut |event| events.push(event),
    )
    .await
    .unwrap();
    assert_eq!(report.status, RunStatus::Completed);
    assert!(matches!(events[0], StepEvent::Started { .. }));
    assert!(events.iter().any(|event| matches!(
        event,
        StepEvent::Output { chunk, .. } if chunk.contains("disk ok")
    )));
    assert!(matches!(
        events.last().unwrap(),
        StepEvent::Finished { status: StepStatus::Done, .. }
    ));
}
```

`runtime.rs` tests 中增加一个流式 fake：

```rust
struct StreamingFakeRunner {
    output: String,
}

impl StreamingFakeRunner {
    fn new(output: &str) -> Self {
        Self { output: output.into() }
    }
}

#[async_trait]
impl CommandRunner for StreamingFakeRunner {
    async fn run(
        &self,
        _request: &CommandRequest,
        _cancel: &CancelToken,
    ) -> Result<CommandOutput, AgentError> {
        self.run_streaming(_request, _cancel, &mut |_| {}).await
    }

    async fn run_streaming(
        &self,
        _request: &CommandRequest,
        _cancel: &CancelToken,
        on_chunk: &mut (dyn FnMut(&str) + Send),
    ) -> Result<CommandOutput, AgentError> {
        on_chunk(&self.output);
        Ok(CommandOutput {
            stdout: self.output.clone(),
            stderr: String::new(),
            exit_code: Some(0),
            truncated: false,
            duration_ms: 5,
        })
    }
}
```

- [ ] **Step 2: 运行确认失败**

Run: `cargo test -p klyro-agent runtime::tests::read_only_policy -- --nocapture`
Expected: 编译失败（`execute_read_only`、`StepEvent` 等不存在）。

- [ ] **Step 3: 实现 runner.rs**

`CommandRequest` 增加字段：

```rust
#[derive(Debug, Clone)]
pub struct CommandRequest {
    pub command: String,
    pub cwd: Option<String>,
    pub timeout: Duration,
    pub max_output_bytes: usize,
    /// 展示用用途，例如「探测系统」；终端实现可忽略。
    pub purpose: Option<String>,
    /// 是否把命令回显计入输出；PTY 永远回显，终端实现忽略此项。
    pub capture_echo: bool,
}
```

trait 增加默认方法：

```rust
#[async_trait]
pub trait CommandRunner: Send + Sync {
    async fn run(
        &self,
        request: &CommandRequest,
        cancel: &CancelToken,
    ) -> Result<CommandOutput, AgentError>;

    /// 默认实现不是真流式：执行完后一次性回调 stdout。
    /// 终端 runner 覆盖它以按块回调。
    async fn run_streaming(
        &self,
        request: &CommandRequest,
        cancel: &CancelToken,
        on_chunk: &mut (dyn FnMut(&str) + Send),
    ) -> Result<CommandOutput, AgentError> {
        let output = self.run(request, cancel).await?;
        if !output.stdout.is_empty() {
            on_chunk(&output.stdout);
        }
        Ok(output)
    }
}
```

`runtime.rs` 的 `CommandRequest` 构造增加：

```rust
purpose: None,
capture_echo: false,
```

- [ ] **Step 4: 实现 runtime.rs**

顶部增加事件与策略：

```rust
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StepEvent {
    Started {
        step_id: String,
        index: usize,
        title: String,
        command: String,
        risk: RiskLevel,
    },
    Output {
        step_id: String,
        chunk: String,
    },
    Finished {
        step_id: String,
        status: crate::plan::StepStatus,
        exit_code: Option<u32>,
        duration_ms: u64,
        output: String,
        truncated: bool,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExecutionPolicy {
    /// 只读：任一非 read 步骤或敏感路径立即失败。
    ReadOnly,
    /// 现有行为：写入步骤等待审批。
    Full,
}
```

把现有 `execute_plan` 改为包装，新增主体：

```rust
pub async fn execute_plan(
    plan: &mut Plan,
    runner: &dyn CommandRunner,
    cancel: &CancelToken,
) -> Result<RunReport, AgentError> {
    execute_plan_with(plan, runner, cancel, ExecutionPolicy::Full, &mut |_| {}).await
}

pub async fn execute_read_only<F>(
    plan: &mut Plan,
    runner: &dyn CommandRunner,
    cancel: &CancelToken,
    observer: &mut F,
) -> Result<RunReport, AgentError>
where
    F: FnMut(StepEvent) + Send,
{
    execute_plan_with(plan, runner, cancel, ExecutionPolicy::ReadOnly, observer).await
}

pub async fn execute_plan_with<F>(
    plan: &mut Plan,
    runner: &dyn CommandRunner,
    cancel: &CancelToken,
    policy: ExecutionPolicy,
    observer: &mut F,
) -> Result<RunReport, AgentError>
where
    F: FnMut(StepEvent) + Send,
{
    // 现有 execute_plan 主体搬到这里，插入下面几处。
}
```

在主体中：

1. 取到 `step` 后、风险判定前增加只读闸门：

```rust
if policy == ExecutionPolicy::ReadOnly {
    if let Some(path) = risk::sensitive_path(&step.command) {
        plan.mark_failed(&step_id, None, 0)?;
        return Ok(RunReport {
            status: RunStatus::Failed,
            executed,
            message: format!("只读任务不允许读取敏感文件：{path}"),
            pending_approval: None,
        });
    }
}
```

2. `let level = ...` 之后增加：

```rust
if policy == ExecutionPolicy::ReadOnly && level != RiskLevel::Read {
    plan.mark_failed(&step_id, None, 0)?;
    return Ok(RunReport {
        status: RunStatus::Failed,
        executed,
        message: format!("只读任务包含非只读步骤：{}", step.title),
        pending_approval: None,
    });
}
```

3. 审批分支只在 `Full` 下执行：

```rust
if policy == ExecutionPolicy::Full
    && level != RiskLevel::Read
    && !plan.is_approved(&step)
{
    // 原逻辑不变
}
```

4. `plan.mark_running(&step_id)?;` 之后：

```rust
let index = plan
    .steps
    .iter()
    .position(|item| item.id == step_id)
    .unwrap_or(0)
    + 1;
observer(StepEvent::Started {
    step_id: step_id.clone(),
    index,
    title: step.title.clone(),
    command: step.command.clone(),
    risk: level,
});
```

5. 把 `runner.run(&request, cancel).await` 换成：

```rust
let streamed = {
    let mut on_chunk = |chunk: &str| {
        observer(StepEvent::Output {
            step_id: step_id.clone(),
            chunk: chunk.to_string(),
        });
    };
    runner.run_streaming(&request, cancel, &mut on_chunk).await
};
match streamed {
    // 原 Ok(output) / Err(...) 分支保持不变
}
```

6. 在 `Ok(output)` 分支完成 `mark_done` / `mark_failed` 后、返回前记录摘要并发出事件：

```rust
let (excerpt, excerpt_truncated) = crate::redact::excerpt(
    &crate::redact::strip_ansi(&output.stdout),
    2 * 1024,
    2 * 1024,
);
plan.set_step_output(&step_id, excerpt.clone(), output.truncated || excerpt_truncated)?;
observer(StepEvent::Finished {
    step_id: step_id.clone(),
    status: plan.step(&step_id).map(|item| item.status).unwrap_or(StepStatus::Failed),
    exit_code: output.exit_code,
    duration_ms: output.duration_ms,
    output: excerpt,
    truncated: output.truncated || excerpt_truncated,
});
```

`Err(AgentError::Cancelled)` 分支在 `plan.stop()` 前把当前步骤标记中断：

```rust
plan.mark_interrupted(&step_id, 0)?;
plan.stop();
```

`Err(error)` 分支也发出 `Finished`：

```rust
plan.mark_failed(&step_id, None, 0)?;
observer(StepEvent::Finished {
    step_id: step_id.clone(),
    status: StepStatus::Failed,
    exit_code: None,
    duration_ms: 0,
    output: String::new(),
    truncated: false,
});
```

（`StepStatus` 已在文件顶部通过 `use crate::plan::{command_hash, Plan, PlanStatus};` 引入，需改为同时引入 `StepStatus`。）

- [ ] **Step 5: 运行测试**

Run: `cargo test -p klyro-agent`
Expected: 全部 PASS。

- [ ] **Step 6: 提交**

```bash
git add crates/klyro-agent/src/runner.rs crates/klyro-agent/src/runtime.rs
git commit -m "feat(agent): stream command execution with read-only policy"
```

---

### Task 4: 只读计划提示词、refuse 协议与结论解析

**Files:**
- Modify: `crates/klyro-agent/src/prompt.rs`
- Modify: `crates/klyro-agent/src/planner.rs`

- [ ] **Step 1: 写失败测试（prompt.rs tests）**

```rust
#[test]
fn parses_refuse_reply() {
    let reply = parse_read_only_json(r#"{"kind":"refuse","reason":"需要重启 nginx"}"#).unwrap();
    match reply {
        ReadOnlyReply::Refuse { reason } => assert_eq!(reason, "需要重启 nginx"),
        other => panic!("expected refuse, got {other:?}"),
    }
}

#[test]
fn parses_read_only_plan_with_fenced_json() {
    let raw = "```json\n{\"title\":\"巡检\",\"steps\":[{\"title\":\"磁盘\",\"command\":\"df -h /\"}]}\n```";
    match parse_read_only_json(raw).unwrap() {
        ReadOnlyReply::Plan(draft) => assert_eq!(draft.steps.len(), 1),
        other => panic!("expected plan, got {other:?}"),
    }
}

#[test]
fn read_only_prompt_mentions_sensitive_files_and_non_interactive() {
    let messages = build_read_only_messages("巡检", &SessionContext {
        host: "h".into(),
        user: "u".into(),
        os: "Linux".into(),
        cwd: "/".into(),
    });
    let text = messages.iter().map(|m| m.content.as_str()).collect::<String>();
    assert!(text.contains("refuse"));
    assert!(text.contains("/etc/shadow"));
    assert!(text.contains("非交互"));
}
```

（`ReadOnlyReply` 需要 `Debug` 才能 `{other:?}`，见实现。）

- [ ] **Step 2: 运行确认失败**

Run: `cargo test -p klyro-agent prompt::tests::parses_refuse -- --nocapture`
Expected: 编译失败。

- [ ] **Step 3: 实现 prompt.rs**

> 若现有 `parse_plan_json` 已有代码块/围栏提取逻辑，抽成 `extract_json_object` 复用，不要重复实现。

新增常量与类型：

```rust
pub const READ_ONLY_SYSTEM_PROMPT: &str = r#"你是 Klyro 的只读运维 Agent。只输出一个 JSON 对象，不要 Markdown 代码块或解释。

目标只能是只读诊断；任何会改变远端状态的请求都必须拒绝。
拒绝格式：
{"kind":"refuse","reason":"需要重启 nginx，属于写入操作"}

能执行时输出：
{
  "kind": "plan",
  "title": "任务标题",
  "scope": "范围",
  "estimate": "步骤数",
  "assumptions": ["假设"],
  "steps": [
    {
      "title": "步骤标题",
      "command": "shell 命令",
      "risk_hint": "read",
      "why": "为什么做这一步",
      "impact": ""
    }
  ]
}

硬性要求：
1. steps 数量 1 到 20；命令必须非交互、可一次执行完。
2. 全部步骤必须是只读命令；禁止 sudo、systemctl restart、rm、tee、重定向写入等。
3. 禁用分页器和颜色：cat 用 -n 且不要 less/more，grep 加 --color=never，systemctl 加 --no-pager。
4. 使用绝对路径；需要目录时在命令内 cd 到明确路径。
5. 禁止读取敏感文件：/etc/shadow、/etc/sudoers、~/.ssh/id_*、*.pem、*.key、/proc/*/environ、~/.aws/credentials、~/.kube/config、~/.bash_history 等。
6. 不要编造输出，不要声称已经执行。
7. risk_hint 只能是 "read"，最终风险由本地策略重新判定。
"#;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReadOnlyReply {
    Refuse { reason: String },
    Plan(PlanDraft),
}

pub fn build_read_only_messages(intent: &str, context: &SessionContext) -> Vec<ChatMessage> {
    let user = format!(
        "主机：{host}\n登录用户：{user}\n系统：{os}\n当前目录：{cwd}\n\n用户目标：{intent}\n\n请生成只读计划 JSON；必须写入时返回 refuse。",
        host = context.host,
        user = context.user,
        os = context.os,
        cwd = context.cwd,
        intent = intent,
    );
    vec![
        ChatMessage::system(READ_ONLY_SYSTEM_PROMPT),
        ChatMessage::user(user),
    ]
}

pub fn parse_read_only_json(raw: &str) -> Result<ReadOnlyReply, AgentError> {
    let object = extract_json_object(raw)?;
    let value: serde_json::Value = serde_json::from_str(object)
        .map_err(|error| AgentError::Json(format!("计划 JSON 解析失败：{error}")))?;
    if value.get("kind").and_then(|item| item.as_str()) == Some("refuse") {
        let reason = value
            .get("reason")
            .and_then(|item| item.as_str())
            .unwrap_or("模型拒绝执行该请求")
            .trim()
            .to_string();
        return Ok(ReadOnlyReply::Refuse { reason });
    }
    let draft: PlanDraft = serde_json::from_value(value)
        .map_err(|error| AgentError::Json(format!("计划 JSON 解析失败：{error}")))?;
    Ok(ReadOnlyReply::Plan(draft))
}

fn extract_json_object(raw: &str) -> Result<&str, AgentError> {
    let trimmed = raw.trim();
    let without_fence = trimmed
        .strip_prefix("```json")
        .or_else(|| trimmed.strip_prefix("```"))
        .unwrap_or(trimmed);
    let without_fence = without_fence
        .strip_suffix("```")
        .unwrap_or(without_fence)
        .trim();
    let start = without_fence
        .find('{')
        .ok_or_else(|| AgentError::Json("模型输出中没有 JSON 对象".into()))?;
    let end = without_fence
        .rfind('}')
        .ok_or_else(|| AgentError::Json("模型输出中没有完整 JSON 对象".into()))?;
    if end < start {
        return Err(AgentError::Json("模型输出中的 JSON 对象不完整".into()));
    }
    Ok(&without_fence[start..=end])
}
```

把现有 `parse_plan_json` 改为复用 `extract_json_object`（行为不变）：

```rust
pub fn parse_plan_json(raw: &str) -> Result<PlanDraft, AgentError> {
    let object = extract_json_object(raw)?;
    serde_json::from_str(object)
        .map_err(|error| AgentError::Json(format!("计划 JSON 解析失败：{error}")))
}
```

结论提示词：

```rust
pub const CONCLUSION_SYSTEM_PROMPT: &str = r#"你是 Klyro 的只读运维 Agent。根据已执行的只读计划生成结论，只输出 JSON：
{
  "badge": "完成|注意|失败",
  "title": "一句话结论",
  "summary": "2-4 句说明",
  "findings": ["关键发现"],
  "recommendations": ["建议动作，只读阶段只能是建议"],
  "metrics": [{"label":"名称","before":"执行前","after":"执行后"}]
}
没有真实 before/after 时 metrics 必须为空数组；不得编造数据。"#;

pub fn build_conclusion_messages(summary: &str) -> Vec<ChatMessage> {
    vec![
        ChatMessage::system(CONCLUSION_SYSTEM_PROMPT),
        ChatMessage::user(format!("只读计划与输出：\n{summary}\n\n请输出结论 JSON。")),
    ]
}
```

- [ ] **Step 4: 实现 planner.rs**

```rust
use crate::prompt::{build_plan_messages, build_read_only_messages, parse_plan_json, parse_read_only_json, ReadOnlyReply, SessionContext};

#[derive(Debug, Clone)]
pub enum ReadOnlyOutcome {
    Plan(crate::plan::Plan),
    Refused { reason: String },
}

impl<'a> Planner<'a> {
    // 现有 generate 保持不变

    /// 生成只读计划；拒绝与非法计划都不产生可执行计划。
    pub async fn generate_read_only(
        &self,
        intent: &str,
        context: &SessionContext,
    ) -> Result<ReadOnlyOutcome, AgentError> {
        let mut messages = build_read_only_messages(intent, context);
        let mut last_error = None;

        for attempt in 0..2 {
            let completion = self
                .provider
                .complete(&ChatRequest {
                    messages: messages.clone(),
                    temperature: 0.1,
                    max_tokens: Some(2048),
                    json_mode: true,
                })
                .await?;

            match parse_read_only_json(&completion.content) {
                Ok(ReadOnlyReply::Refuse { reason }) => {
                    return Ok(ReadOnlyOutcome::Refused { reason })
                }
                Ok(ReadOnlyReply::Plan(draft)) => {
                    let plan = crate::plan::Plan::from_draft(draft, intent, context.host.clone())?;
                    plan.validate_read_only()?;
                    return Ok(ReadOnlyOutcome::Plan(plan));
                }
                Err(error) => {
                    last_error = Some(error);
                    if attempt == 0 {
                        messages.push(ChatMessage::assistant(completion.content));
                        messages.push(ChatMessage::user(
                            "上面的输出不是合法只读计划 JSON。请只输出 JSON 对象，不要 Markdown 代码块或解释。",
                        ));
                    }
                }
            }
        }

        Err(last_error.unwrap_or_else(|| AgentError::Json("只读计划生成失败".into())))
    }
}
```

新增测试：

```rust
#[tokio::test]
async fn read_only_refusal_returns_reason() {
    let provider = FakeProvider::new(vec![Ok(
        r#"{"kind":"refuse","reason":"需要重启 nginx"}"#.into(),
    )]);
    let planner = Planner::new(&provider);
    match planner.generate_read_only("重启", &context()).await.unwrap() {
        ReadOnlyOutcome::Refused { reason } => assert_eq!(reason, "需要重启 nginx"),
        other => panic!("expected refused, got {other:?}"),
    }
}

#[tokio::test]
async fn read_only_rejects_write_plan_without_retry() {
    let write = r#"{"kind":"plan","title":"重启","steps":[{"title":"重启","command":"systemctl restart nginx"}]}"#;
    let provider = FakeProvider::new(vec![Ok(write.into())]);
    let planner = Planner::new(&provider);
    assert!(matches!(
        planner.generate_read_only("重启", &context()).await,
        Err(AgentError::ReadOnlyViolation(_))
    ));
    assert_eq!(provider.calls.load(Ordering::SeqCst), 1);
}
```

- [ ] **Step 5: 运行测试**

Run: `cargo test -p klyro-agent`
Expected: 全部 PASS。

- [ ] **Step 6: 提交**

```bash
git add crates/klyro-agent/src/prompt.rs crates/klyro-agent/src/planner.rs
git commit -m "feat(agent): add read-only planner with refuse protocol"
```

---
### Task 5: 脱敏、ANSI 清理与头尾截断

> 依赖说明：Task 3 的 `runtime.rs` 引用本任务的 `redact` 模块。执行顺序上先完成本任务，再回到 Task 3 跑测试。

**Files:**
- Create: `crates/klyro-agent/src/redact.rs`
- Modify: `crates/klyro-agent/src/lib.rs`

- [ ] **Step 1: 写失败测试（redact.rs 内）**

```rust
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_common_secret_patterns() {
        let (text, changed) = redact("password=hunter2 token: abc123");
        assert!(changed);
        assert!(!text.contains("hunter2"));
        assert!(!text.contains("abc123"));
        assert!(text.contains("[已脱敏]"));
    }

    #[test]
    fn redacts_private_key_blocks_and_bearer_tokens() {
        let key = "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----";
        let (text, changed) = redact(key);
        assert!(changed);
        assert!(!text.contains("abc"));

        let (text, changed) = redact("Authorization: Bearer sk-live-1");
        assert!(changed);
        assert!(!text.contains("sk-live-1"));
    }

    #[test]
    fn strips_ansi_and_carriage_returns() {
        let text = strip_ansi("\u{1b}[31mred\u{1b}[0m\r\nnext");
        assert_eq!(text, "red\nnext");
    }

    #[test]
    fn excerpt_keeps_head_and_tail_on_char_boundaries() {
        let text = "汉".repeat(4000);
        let (out, truncated) = excerpt(&text, 1024, 1024);
        assert!(truncated);
        assert!(out.contains("输出已截断"));
        assert!(out.starts_with('汉'));
        assert!(out.ends_with('汉'));
    }

    #[test]
    fn short_text_is_not_marked_truncated() {
        let (out, truncated) = excerpt("ok", 1024, 1024);
        assert_eq!(out, "ok");
        assert!(!truncated);
    }
}
```

- [ ] **Step 2: 运行确认失败**

Run: `cargo test -p klyro-agent redact -- --nocapture`
Expected: 编译失败，模块不存在。

- [ ] **Step 3: 实现**

```rust
//! 发送模型与落库前的脱敏、ANSI 清理与头尾截断。

use regex::Regex;
use std::sync::OnceLock;

struct Rule {
    pattern: Regex,
    replacement: &'static str,
}

fn rules() -> &'static Vec<Rule> {
    static RULES: OnceLock<Vec<Rule>> = OnceLock::new();
    RULES.get_or_init(|| {
        vec![
            Rule {
                pattern: Regex::new(
                    r#"(?i)\b(password|passwd|pwd|token|secret|api[_-]?key)\s*[=:]\s*["']?[^\s"']+"#,
                )
                .expect("valid password rule"),
                replacement: "${1}=[已脱敏]",
            },
            Rule {
                pattern: Regex::new(
                    r"(?s)-----BEGIN [A-Z ]*PRIVATE KEY-----.*?-----END [A-Z ]*PRIVATE KEY-----",
                )
                .expect("valid private key rule"),
                replacement: "[已脱敏私钥]",
            },
            Rule {
                pattern: Regex::new(r"(?i)Authorization:\s*Bearer\s+\S+")
                    .expect("valid bearer rule"),
                replacement: "Authorization: Bearer [已脱敏]",
            },
            Rule {
                pattern: Regex::new(r"(?i)\bAWS_SECRET_ACCESS_KEY\s*[=:]\s*\S+")
                    .expect("valid aws rule"),
                replacement: "AWS_SECRET_ACCESS_KEY=[已脱敏]",
            },
        ]
    })
}

/// 脱敏文本；返回是否命中任一规则。
pub fn redact(text: &str) -> (String, bool) {
    let mut out = text.to_string();
    let mut changed = false;
    for rule in rules() {
        if rule.pattern.is_match(&out) {
            out = rule.pattern.replace_all(&out, rule.replacement).to_string();
            changed = true;
        }
    }
    (out, changed)
}

fn ansi_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\x1b\[[0-9;?]*[ -/]*[@-~]").expect("valid ansi rule"))
}

fn osc_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)").expect("valid osc rule"))
}

/// 去掉 CSI/OSC 转义与 `\r`，用于 marker 解析和摘要。
pub fn strip_ansi(text: &str) -> String {
    let out = ansi_re().replace_all(text, "");
    let out = osc_re().replace_all(&out, "");
    out.replace('\r', "")
}

/// 保留头部与尾部，中间标记截断；按 UTF-8 字符边界切分。
pub fn excerpt(text: &str, head: usize, tail: usize) -> (String, bool) {
    if text.len() <= head + tail {
        return (text.to_string(), false);
    }
    let mut head_end = head.min(text.len());
    while !text.is_char_boundary(head_end) {
        head_end -= 1;
    }
    let mut tail_start = text.len().saturating_sub(tail);
    while !text.is_char_boundary(tail_start) {
        tail_start += 1;
    }
    (
        format!(
            "{}\n…（输出已截断）…\n{}",
            &text[..head_end],
            &text[tail_start..]
        ),
        true,
    )
}
```

`lib.rs` 增加 `pub mod redact;`。

- [ ] **Step 4: 运行测试**

Run: `cargo test -p klyro-agent redact`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add crates/klyro-agent/src/redact.rs crates/klyro-agent/src/lib.rs
git commit -m "feat(agent): add redaction and ansi cleanup"
```

---

### Task 6: 任务驱动与结论生成

**Files:**
- Create: `crates/klyro-agent/src/task.rs`
- Modify: `crates/klyro-agent/src/prompt.rs`（补 `parse_conclusion_json`）
- Modify: `crates/klyro-agent/src/lib.rs`

- [ ] **Step 1: 写失败测试（task.rs 内）**

```rust
#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider::{ChatCompletion, Usage};
    use crate::runner::{CommandOutput, CommandRunner};
    use async_trait::async_trait;
    use std::collections::VecDeque;
    use std::sync::Mutex;

    struct QueueRunner {
        outputs: Mutex<VecDeque<CommandOutput>>,
    }

    impl QueueRunner {
        fn new(outputs: Vec<CommandOutput>) -> Self {
            Self {
                outputs: Mutex::new(outputs.into()),
            }
        }
    }

    fn output(stdout: &str, exit_code: u32) -> CommandOutput {
        CommandOutput {
            stdout: stdout.into(),
            stderr: String::new(),
            exit_code: Some(exit_code),
            truncated: false,
            duration_ms: 1,
        }
    }

    #[async_trait]
    impl CommandRunner for QueueRunner {
        async fn run(
            &self,
            _request: &CommandRequest,
            _cancel: &CancelToken,
        ) -> Result<CommandOutput, AgentError> {
            self.outputs
                .lock()
                .unwrap()
                .pop_front()
                .ok_or_else(|| AgentError::Command("缺少输出脚本".into()))
        }
    }

    struct ScriptedProvider {
        replies: Mutex<VecDeque<String>>,
    }

    impl ScriptedProvider {
        fn new(replies: Vec<&str>) -> Self {
            Self {
                replies: Mutex::new(replies.into_iter().map(str::to_string).collect()),
            }
        }
    }

    #[async_trait]
    impl ChatProvider for ScriptedProvider {
        async fn complete(
            &self,
            _request: &ChatRequest,
        ) -> Result<ChatCompletion, AgentError> {
            let content = self
                .replies
                .lock()
                .unwrap()
                .pop_front()
                .ok_or_else(|| AgentError::Json("缺少模型脚本".into()))?;
            Ok(ChatCompletion {
                content,
                usage: Some(Usage {
                    prompt_tokens: 10,
                    completion_tokens: 5,
                }),
            })
        }

        async fn stream(
            &self,
            _request: &ChatRequest,
            _on_delta: &mut (dyn for<'a> FnMut(&'a str) + Send),
        ) -> Result<Option<Usage>, AgentError> {
            Ok(None)
        }
    }

    fn context() -> TaskContext {
        TaskContext {
            host: "h".into(),
            user: "u".into(),
            os: "未知".into(),
            cwd: "~".into(),
        }
    }

    #[tokio::test]
    async fn probe_fills_system_and_cwd() {
        let runner = QueueRunner::new(vec![output(
            "__KLYRO_PROBE__\nLinux 6.1 x86_64\n/srv\n",
            0,
        )]);
        let mut ctx = context();
        let ok = probe_context(&runner, &CancelToken::new(), &mut ctx).await;
        assert!(ok);
        assert_eq!(ctx.os, "Linux 6.1 x86_64");
        assert_eq!(ctx.cwd, "/srv");
    }

    #[tokio::test]
    async fn runs_read_only_task_and_emits_conclusion() {
        let runner = QueueRunner::new(vec![
            output("__KLYRO_PROBE__\nLinux\n/srv\n", 0),
            output("disk ok\n", 0),
        ]);
        let provider = ScriptedProvider::new(vec![
            r#"{"kind":"plan","title":"巡检","steps":[{"title":"磁盘","command":"df -h /"}]}"#,
            r#"{"badge":"完成","title":"正常","summary":"磁盘充足","findings":["/ 使用 10%"],"recommendations":[]}"#,
        ]);
        let mut events = Vec::new();
        let outcome = run_task(
            &provider,
            &runner,
            &CancelToken::new(),
            "巡检",
            context(),
            &mut |event| events.push(event),
        )
        .await;
        match outcome {
            TaskOutcome::Completed { conclusion, .. } => {
                assert_eq!(conclusion["title"], "正常");
            }
            other => panic!("expected completed, got {other:?}"),
        }
        assert!(events.iter().any(|event| matches!(
            event,
            TaskEvent::Probe { ok: true, .. }
        )));
        assert!(events.iter().any(|event| matches!(
            event,
            TaskEvent::Conclusion { .. }
        )));
    }

    #[tokio::test]
    async fn refusal_does_not_execute() {
        let runner = QueueRunner::new(vec![output("__KLYRO_PROBE__\nLinux\n/srv\n", 0)]);
        let provider = ScriptedProvider::new(vec![
            r#"{"kind":"refuse","reason":"需要重启 nginx"}"#,
        ]);
        let outcome = run_task(
            &provider,
            &runner,
            &CancelToken::new(),
            "重启 nginx",
            context(),
            &mut |_| {},
        )
        .await;
        match outcome {
            TaskOutcome::Refused { reason } => assert_eq!(reason, "需要重启 nginx"),
            other => panic!("expected refused, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn write_plan_is_rejected_before_execution() {
        let runner = QueueRunner::new(vec![
            output("__KLYRO_PROBE__\nLinux\n/srv\n", 0),
            output("should not run\n", 0),
        ]);
        let provider = ScriptedProvider::new(vec![
            r#"{"kind":"plan","title":"重启","steps":[{"title":"重启","command":"systemctl restart nginx"}]}"#,
        ]);
        let outcome = run_task(
            &provider,
            &runner,
            &CancelToken::new(),
            "重启",
            context(),
            &mut |_| {},
        )
        .await;
        assert!(matches!(
            outcome,
            TaskOutcome::Failed { message, .. } if message.contains("只读")
        ));
        assert_eq!(runner.outputs.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn probe_failure_keeps_planning_context() {
        let runner = QueueRunner::new(vec![output("", 1), output("disk ok\n", 0)]);
        let provider = ScriptedProvider::new(vec![
            r#"{"kind":"plan","title":"巡检","steps":[{"title":"磁盘","command":"df -h /"}]}"#,
            r#"{"badge":"完成","title":"正常","summary":"ok","findings":[],"recommendations":[]}"#,
        ]);
        let outcome = run_task(
            &provider,
            &runner,
            &CancelToken::new(),
            "巡检",
            context(),
            &mut |_| {},
        )
        .await;
        assert!(matches!(outcome, TaskOutcome::Completed { .. }));
    }
}
```

- [ ] **Step 2: 运行确认失败**

Run: `cargo test -p klyro-agent task::tests -- --nocapture`
Expected: 编译失败，模块不存在。

- [ ] **Step 3: prompt.rs 补结论解析**

```rust
pub fn parse_conclusion_json(raw: &str) -> Result<serde_json::Value, AgentError> {
    let object = extract_json_object(raw)?;
    let value: serde_json::Value = serde_json::from_str(object)
        .map_err(|error| AgentError::Json(format!("结论 JSON 解析失败：{error}")))?;
    if !value.is_object() {
        return Err(AgentError::Json("结论必须是 JSON 对象".into()));
    }
    Ok(value)
}
```

（`extract_json_object` 已在 Task 4 创建。）

- [ ] **Step 4: 实现 task.rs**

```rust
//! 任务驱动：上下文探测 → 只读计划 → 串行执行 → 结论。

use std::time::Duration;

use crate::error::AgentError;
use crate::plan::{Plan, StepStatus};
use crate::planner::{Planner, ReadOnlyOutcome};
use crate::prompt::{build_conclusion_messages, parse_conclusion_json, SessionContext};
use crate::provider::{ChatProvider, ChatRequest, Usage};
use crate::redact::{excerpt, redact, strip_ansi};
use crate::runner::{CancelToken, CommandRequest, CommandRunner};
use crate::runtime::{execute_read_only, RunStatus, StepEvent};

pub const PROBE_TIMEOUT: Duration = Duration::from_secs(10);
pub const RUN_TIMEOUT: Duration = Duration::from_secs(15 * 60);
const CONCLUSION_TIMEOUT: Duration = Duration::from_secs(60);
const PROBE_MAX_BYTES: usize = 8 * 1024;

#[derive(Debug, Clone)]
pub struct TaskContext {
    pub host: String,
    pub user: String,
    pub os: String,
    pub cwd: String,
}

#[derive(Debug, Clone)]
pub enum TaskEvent {
    Probe {
        os: String,
        cwd: String,
        ok: bool,
    },
    Plan {
        plan: Plan,
    },
    Step(StepEvent),
    Conclusion {
        conclusion: serde_json::Value,
        redacted: bool,
    },
}

#[derive(Debug)]
pub enum PlanOutcome {
    Planned { plan: Plan, context: TaskContext },
    Refused { reason: String },
    Failed { message: String },
    Stopped,
}

#[derive(Debug)]
pub enum TaskOutcome {
    Completed {
        plan: Plan,
        conclusion: serde_json::Value,
        usage: Option<Usage>,
        redacted: bool,
    },
    Stopped {
        plan: Option<Plan>,
        executed: usize,
        reason: String,
    },
    Failed {
        plan: Option<Plan>,
        executed: usize,
        message: String,
    },
    Refused {
        reason: String,
    },
}

async fn probe_context(
    runner: &dyn CommandRunner,
    cancel: &CancelToken,
    context: &mut TaskContext,
) -> bool {
    let request = CommandRequest {
        command: "printf '__KLYRO_PROBE__\\n'; uname -srm; pwd".into(),
        cwd: None,
        timeout: PROBE_TIMEOUT,
        max_output_bytes: PROBE_MAX_BYTES,
        purpose: Some("探测系统".into()),
        capture_echo: true,
    };
    let Ok(output) = runner.run(&request, cancel).await else {
        return false;
    };
    if output.exit_code != Some(0) {
        return false;
    }
    let text = strip_ansi(&output.stdout);
    let Some(position) = text.rfind("__KLYRO_PROBE__") else {
        return false;
    };
    let mut lines = text[position + "__KLYRO_PROBE__".len()..]
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty());
    let Some(os) = lines.next() else {
        return false;
    };
    let Some(cwd) = lines.next() else {
        return false;
    };
    context.os = os.to_string();
    context.cwd = cwd.to_string();
    true
}

pub async fn probe_and_plan(
    provider: &dyn ChatProvider,
    runner: &dyn CommandRunner,
    cancel: &CancelToken,
    intent: &str,
    mut context: TaskContext,
    emit: &mut dyn FnMut(TaskEvent),
) -> PlanOutcome {
    let ok = probe_context(runner, cancel, &mut context).await;
    emit(TaskEvent::Probe {
        os: context.os.clone(),
        cwd: context.cwd.clone(),
        ok,
    });
    if cancel.is_cancelled() {
        return PlanOutcome::Stopped;
    }

    let session = SessionContext {
        host: context.host.clone(),
        user: context.user.clone(),
        os: context.os.clone(),
        cwd: context.cwd.clone(),
    };
    let planner = Planner::new(provider);
    match planner.generate_read_only(intent, &session).await {
        Ok(ReadOnlyOutcome::Plan(plan)) => {
            emit(TaskEvent::Plan { plan: plan.clone() });
            PlanOutcome::Planned { plan, context }
        }
        Ok(ReadOnlyOutcome::Refused { reason }) => PlanOutcome::Refused { reason },
        Err(AgentError::Cancelled) => PlanOutcome::Stopped,
        Err(error) => PlanOutcome::Failed {
            message: error.to_string(),
        },
    }
}

pub async fn execute_planned(
    provider: &dyn ChatProvider,
    runner: &dyn CommandRunner,
    cancel: &CancelToken,
    mut plan: Plan,
    emit: &mut dyn FnMut(TaskEvent),
) -> TaskOutcome {
    let result = {
        let mut observed = |event: StepEvent| emit(TaskEvent::Step(event));
        tokio::time::timeout(
            RUN_TIMEOUT,
            execute_read_only(&mut plan, runner, cancel, &mut observed),
        )
        .await
    };

    let report = match result {
        Ok(Ok(report)) => report,
        Ok(Err(error)) => {
            plan.stop();
            emit(TaskEvent::Plan { plan: plan.clone() });
            return TaskOutcome::Failed {
                plan: Some(plan),
                executed: 0,
                message: error.to_string(),
            };
        }
        Err(_) => {
            plan.stop();
            emit(TaskEvent::Plan { plan: plan.clone() });
            let conclusion = deterministic_conclusion(
                "失败",
                "运行超时",
                "只读任务运行超过 15 分钟，已停止。",
                Vec::new(),
                vec!["拆分任务后重试".into()],
            );
            emit(TaskEvent::Conclusion {
                conclusion: conclusion.clone(),
                redacted: false,
            });
            return TaskOutcome::Stopped {
                plan: Some(plan),
                executed: 0,
                reason: "运行超时".into(),
            };
        }
    };

    let executed = plan
        .steps
        .iter()
        .filter(|step| step.status == StepStatus::Done)
        .count();

    match report.status {
        RunStatus::Completed => {
            let (conclusion, usage, redacted) = conclude(provider, cancel, &plan).await;
            emit(TaskEvent::Conclusion {
                conclusion: conclusion.clone(),
                redacted,
            });
            TaskOutcome::Completed {
                plan,
                conclusion,
                usage,
                redacted,
            }
        }
        RunStatus::Stopped => {
            let conclusion = deterministic_conclusion(
                "已停止",
                "任务已停止",
                format!("已停止，完成 {executed} / {} 步。", plan.steps.len()),
                Vec::new(),
                vec!["确认终端状态后可重新发起任务".into()],
            );
            emit(TaskEvent::Conclusion {
                conclusion: conclusion.clone(),
                redacted: false,
            });
            TaskOutcome::Stopped {
                plan: Some(plan),
                executed,
                reason: "已停止".into(),
            }
        }
        _ => {
            let conclusion = deterministic_conclusion(
                "失败",
                "只读任务失败",
                report.message.clone(),
                Vec::new(),
                vec!["查看失败步骤输出后重新发起".into()],
            );
            emit(TaskEvent::Conclusion {
                conclusion: conclusion.clone(),
                redacted: false,
            });
            TaskOutcome::Failed {
                plan: Some(plan),
                executed,
                message: report.message,
            }
        }
    }
}

pub async fn run_task(
    provider: &dyn ChatProvider,
    runner: &dyn CommandRunner,
    cancel: &CancelToken,
    intent: &str,
    context: TaskContext,
    emit: &mut dyn FnMut(TaskEvent),
) -> TaskOutcome {
    match probe_and_plan(provider, runner, cancel, intent, context, emit).await {
        PlanOutcome::Planned { plan, .. } => {
            execute_planned(provider, runner, cancel, plan, emit).await
        }
        PlanOutcome::Refused { reason } => TaskOutcome::Refused { reason },
        PlanOutcome::Failed { message } => TaskOutcome::Failed {
            plan: None,
            executed: 0,
            message,
        },
        PlanOutcome::Stopped => TaskOutcome::Stopped {
            plan: None,
            executed: 0,
            reason: "已停止".into(),
        },
    }
}

async fn conclude(
    provider: &dyn ChatProvider,
    cancel: &CancelToken,
    plan: &Plan,
) -> (serde_json::Value, Option<Usage>, bool) {
    let mut summary = String::new();
    let mut redacted = false;
    for (index, step) in plan.steps.iter().enumerate() {
        let clean = strip_ansi(&step.output_excerpt);
        let (safe, was_redacted) = redact(&clean);
        redacted |= was_redacted;
        let (trimmed, _) = excerpt(&safe, 2 * 1024, 2 * 1024);
        summary.push_str(&format!(
            "### {}. {} (exit={:?})\n{}\n",
            index + 1,
            step.title,
            step.exit_code,
            trimmed
        ));
    }

    let request = ChatRequest {
        messages: build_conclusion_messages(&summary),
        temperature: 0.2,
        max_tokens: Some(1024),
        json_mode: true,
    };
    let completion = tokio::select! {
        biased;
        _ = cancel.cancelled() => None,
        result = tokio::time::timeout(CONCLUSION_TIMEOUT, provider.complete(&request)) => {
            match result {
                Ok(Ok(value)) => Some(value),
                _ => None,
            }
        }
    };

    if let Some(completion) = completion {
        if let Ok(value) = parse_conclusion_json(&completion.content) {
            return (normalize_conclusion(value), completion.usage, redacted);
        }
    }

    (
        deterministic_conclusion(
            "完成",
            "只读任务完成",
            format!("已完成 {} 个步骤；结论生成失败，请查看步骤输出。", plan.steps.len()),
            Vec::new(),
            Vec::new(),
        ),
        None,
        redacted,
    )
}

fn normalize_conclusion(value: serde_json::Value) -> serde_json::Value {
    serde_json::json!({
        "badge": value.get("badge").and_then(|item| item.as_str()).unwrap_or("完成"),
        "title": value.get("title").and_then(|item| item.as_str()).unwrap_or("只读任务完成"),
        "summary": value.get("summary").and_then(|item| item.as_str()).unwrap_or(""),
        "findings": string_array(value.get("findings")),
        "recommendations": string_array(value.get("recommendations")),
        "metrics": value
            .get("metrics")
            .and_then(|item| item.as_array())
            .cloned()
            .unwrap_or_default(),
    })
}

fn string_array(value: Option<&serde_json::Value>) -> Vec<String> {
    value
        .and_then(|item| item.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

pub fn deterministic_conclusion(
    badge: &str,
    title: &str,
    summary: impl Into<String>,
    findings: Vec<String>,
    recommendations: Vec<String>,
) -> serde_json::Value {
    serde_json::json!({
        "badge": badge,
        "title": title,
        "summary": summary.into(),
        "findings": findings,
        "recommendations": recommendations,
        "metrics": [],
    })
}
```

`lib.rs` 增加 `pub mod task;`。

- [ ] **Step 5: 运行测试**

Run: `cargo test -p klyro-agent`
Expected: 全部 PASS。

- [ ] **Step 6: 提交**

```bash
git add crates/klyro-agent/src/task.rs crates/klyro-agent/src/prompt.rs crates/klyro-agent/src/lib.rs
git commit -m "feat(agent): drive read-only tasks and conclusions"
```

---

### Task 7: 助手消息原位更新

**Files:**
- Modify: `crates/klyro-store/src/agent/messages.rs`

- [ ] **Step 1: 写失败测试**

```rust
#[test]
fn update_replaces_content_and_payload_in_place() {
    let mut store = Store::open_in_memory().unwrap();
    session(&mut store);
    store
        .append_agent_message(
            "m-1",
            "s-1",
            AgentRole::Assistant,
            "草稿",
            Some(r#"{"status":"draft"}"#),
        )
        .unwrap();

    let updated = store
        .update_agent_message("m-1", "已完成", Some(r#"{"status":"done"}"#))
        .unwrap();

    assert_eq!(updated.id, "m-1");
    assert_eq!(updated.content, "已完成");
    assert!(updated.payload.unwrap().contains("done"));
    assert_eq!(store.list_agent_messages("s-1").unwrap().len(), 1);
    assert_eq!(store.get_agent_message("m-1").unwrap().content, "已完成");
}
```

- [ ] **Step 2: 运行确认失败**

Run: `cargo test -p klyro-store agent::messages::tests::update_replaces -- --nocapture`
Expected: 编译失败。

- [ ] **Step 3: 实现**

在 `impl Store` 内新增：

```rust
pub fn get_agent_message(&self, id: &str) -> Result<AgentMessage, StoreError> {
    self.conn
        .query_row(
            &format!("SELECT {COLUMNS} FROM agent_messages WHERE id = ?1"),
            params![id],
            row_to_message,
        )
        .optional()?
        .ok_or(StoreError::NotFound)
}

/// 原位更新助手消息，用于计划模式「开始执行」复用同一条消息。
pub fn update_agent_message(
    &mut self,
    id: &str,
    content: &str,
    payload: Option<&str>,
) -> Result<AgentMessage, StoreError> {
    if content.trim().is_empty() && payload.is_none() {
        return Err(StoreError::InvalidInput("消息内容不能为空".into()));
    }
    if let Some(payload) = payload {
        serde_json::from_str::<serde_json::Value>(payload)
            .map_err(|_| StoreError::InvalidInput("消息 payload 必须是合法 JSON".into()))?;
    }
    let now = now_rfc3339();
    let affected = self.conn.execute(
        "UPDATE agent_messages SET content = ?1, payload = ?2 WHERE id = ?3",
        params![content, payload, id],
    )?;
    if affected == 0 {
        return Err(StoreError::NotFound);
    }
    let message = self.get_agent_message(id)?;
    self.conn.execute(
        "UPDATE agent_sessions SET updated_at = ?1 WHERE id = ?2",
        params![now, message.session_id],
    )?;
    Ok(message)
}
```

- [ ] **Step 4: 运行测试**

Run: `cargo test -p klyro-store agent::messages`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add crates/klyro-store/src/agent/messages.rs
git commit -m "feat(store): update agent messages in place"
```

---

### Task 8: 终端输出旁路、Agent 输入锁与终端会话绑定

**Files:**
- Modify: `src-tauri/src/terminal/manager.rs`
- Modify: `src-tauri/src/services/terminal.rs`
- Modify: `src-tauri/src/commands/terminal.rs`

- [ ] **Step 1: 写失败测试（manager.rs tests）**

```rust
#[tokio::test]
async fn tap_receives_published_output_and_stops_after_unsubscribe() {
    let manager = TerminalManager::default();
    let (id, mut rx) = manager.subscribe("t-1");
    manager.publish("t-1", b"hello");
    assert_eq!(rx.recv().await, Some(b"hello".to_vec()));
    manager.unsubscribe("t-1", id);
    manager.publish("t-1", b"ignored");
    assert!(rx.recv().await.is_none());
}

#[tokio::test]
async fn agent_lock_is_exclusive_and_owner_scoped() {
    let manager = TerminalManager::default();
    manager.lock_agent("t-1", "s-1").unwrap();
    assert!(manager.agent_locked("t-1"));
    assert_eq!(
        manager.lock_agent("t-1", "s-2").unwrap_err().code,
        "busy"
    );
    manager.lock_agent("t-1", "s-1").unwrap();
    manager.unlock_agent("t-1", "s-2");
    assert!(manager.agent_locked("t-1"));
    manager.unlock_agent("t-1", "s-1");
    assert!(!manager.agent_locked("t-1"));
}
```

- [ ] **Step 2: 运行确认失败**

Run: `cargo test -p klyro terminal::manager::tests::tap_receives -- --nocapture`
Expected: 编译失败。

- [ ] **Step 3: 实现 manager.rs**

`ManagedTerminal` 增加字段：

```rust
pub struct ManagedTerminal {
    pub client: Arc<SshClient>,
    pub control: TerminalControl,
    /// 终端绑定的保存会话 id，用于 Agent 主机一致性校验。
    pub session_id: String,
}
```

`Entry` 增加 `session_id: String`；`insert` 改为：

```rust
let ManagedTerminal {
    client,
    control,
    session_id,
} = terminal;
// ...
Entry {
    client: Some(client),
    control,
    session_id,
    stats: Arc::new(StdMutex::new(OutputStats::default())),
}
```

`insert_detached` 的 `Entry` 增加 `session_id: "test".into()`。

文件顶部把 `use std::sync::atomic::{AtomicBool, Ordering};` 改为 `use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};`。

`TerminalManager` 增加字段：

```rust
struct TapEntry {
    id: u64,
    tx: mpsc::Sender<Vec<u8>>,
}

#[derive(Debug, Default, Clone)]
pub struct TerminalManager {
    terminals: Arc<Mutex<HashMap<String, Entry>>>,
    taps: Arc<StdMutex<HashMap<String, Vec<TapEntry>>>>,
    next_tap: Arc<AtomicU64>,
    agent_locks: Arc<StdMutex<HashMap<String, String>>>,
}
```

新增方法：

```rust
/// 订阅原始输出；返回 tap id 与接收端。调用方结束任务后必须 unsubscribe。
pub fn subscribe(&self, terminal_id: &str) -> (u64, mpsc::Receiver<Vec<u8>>) {
    let id = self.next_tap.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = mpsc::channel(256);
    self.taps
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .entry(terminal_id.to_string())
        .or_default()
        .push(TapEntry { id, tx });
    (id, rx)
}

pub fn unsubscribe(&self, terminal_id: &str, id: u64) {
    let mut taps = self
        .taps
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(entries) = taps.get_mut(terminal_id) {
        entries.retain(|entry| entry.id != id);
    }
	match taps.get(terminal_id) {
		Some(entries) if entries.is_empty() => {
			taps.remove(terminal_id);
		}
		_ => {}
	}
}

/// 同步旁路一份输出；不阻塞 reader，队列满时丢弃该 tap 的这一批。
pub fn publish(&self, terminal_id: &str, bytes: &[u8]) {
    let senders = {
        let taps = self
            .taps
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        taps.get(terminal_id)
            .map(|entries| entries.iter().map(|entry| entry.tx.clone()).collect::<Vec<_>>())
            .unwrap_or_default()
    };
    for tx in senders {
        let _ = tx.try_send(bytes.to_vec());
    }
}

pub fn lock_agent(&self, terminal_id: &str, owner: &str) -> Result<(), CommandError> {
    let mut locks = self
        .agent_locks
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    match locks.get(terminal_id) {
        Some(existing) if existing != owner => {
            Err(CommandError::new("busy", "Agent 正在执行，终端输入已暂停"))
        }
        Some(_) => Ok(()),
        None => {
            locks.insert(terminal_id.to_string(), owner.to_string());
            Ok(())
        }
    }
}

pub fn unlock_agent(&self, terminal_id: &str, owner: &str) {
    let mut locks = self
        .agent_locks
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if locks.get(terminal_id).map(String::as_str) == Some(owner) {
        locks.remove(terminal_id);
    }
}

pub fn agent_locked(&self, terminal_id: &str) -> bool {
    self.agent_locks
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .contains_key(terminal_id)
}

pub async fn session_for_terminal(&self, terminal_id: &str) -> Option<String> {
    self.terminals
        .lock()
        .await
        .get(terminal_id)
        .map(|entry| entry.session_id.clone())
}
```

`remove` 中清理：

```rust
pub async fn remove(&self, terminal_id: &str) -> bool {
    let entry = {
        let mut terminals = self.terminals.lock().await;
        terminals.remove(terminal_id)
    };
    self.taps
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remove(terminal_id);
    self.agent_locks
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remove(terminal_id);
    let removed = entry.is_some();
    drop(entry);
    removed
}
```

`insert_detached` 的 `Entry` 初始化补 `session_id: "test".into()`。

- [ ] **Step 4: 实现 services/terminal.rs**

`ManagedTerminal` 构造增加：

```rust
ManagedTerminal {
    client: Arc::new(client),
    control,
    session_id: session.id.clone(),
}
```

`run_reader` 的 `Ok(Some(TerminalOutput::Data(bytes)))` 分支，在 `session_logs.write` 之后、`batch.push` 之前增加：

```rust
terminals.publish(&terminal_id, &bytes);
```

- [ ] **Step 5: 实现 commands/terminal.rs**

`terminal_write` 开头：

```rust
if state.terminals.agent_locked(&terminal_id) {
    return Err(CommandError::new("busy", "Agent 正在执行，终端输入已暂停"));
}
```

- [ ] **Step 6: 运行测试**

Run: `cargo test -p klyro terminal::manager`
Expected: PASS。

- [ ] **Step 7: 提交**

```bash
git add src-tauri/src/terminal/manager.rs src-tauri/src/services/terminal.rs src-tauri/src/commands/terminal.rs
git commit -m "feat(terminal): add output tap and agent input lock"
```

---
### Task 9: Marker 捕获与 TerminalCommandRunner

**Files:**
- Create: `src-tauri/src/services/agent_runner.rs`
- Modify: `src-tauri/src/services/mod.rs`

- [ ] **Step 1: 写失败测试（agent_runner.rs 内）**

```rust
#[cfg(test)]
mod tests {
    use super::*;

    const NONCE: &str = "abc123def456";

    fn wrapped_echo() -> &'static str {
        "printf '__KLYRO_%s_%s__\\n' B abc123def456; ( df -h / ); printf '__KLYRO_%s_%s__:%s\\n' E abc123def456 \"$?\"\r\n"
    }

    #[test]
    fn wrapper_keeps_the_full_marker_out_of_the_echo() {
        let command = wrap("df -h /", NONCE);
        assert!(command.contains("__KLYRO_%s_%s__"));
        assert!(command.contains("B abc123def456"));
        assert!(command.contains("E abc123def456"));
        assert!(!command.contains("__KLYRO_B_abc123def456__"));
    }

    #[test]
    fn capture_skips_echo_and_reads_exit_code() {
        let mut capture = MarkerCapture::new(NONCE, 64 * 1024);
        let mut emitted = capture.push(wrapped_echo());
        emitted.push_str(&capture.push(
            "__KLYRO_B_abc123def456__\r\nFilesystem Size\r\n__KLYRO_E_abc123def456__:0\r\n",
        ));
        assert!(emitted.contains("Filesystem Size"));
        assert_eq!(capture.exit_code(), Some(0));
        assert!(capture.output().contains("Filesystem Size"));
        assert!(!capture.output().contains("KLYRO"));
    }

    #[test]
    fn capture_handles_split_chunks_and_missing_end() {
        let mut capture = MarkerCapture::new(NONCE, 64 * 1024);
        capture.push(wrapped_echo());
        capture.push("__KLYRO_B_abc123def456__\r\npartial out");
        assert_eq!(capture.exit_code(), None);
        capture.push("put\r\n__KLYRO_E_abc123def456__:3\r\n");
        assert_eq!(capture.exit_code(), Some(3));
        assert!(capture.output().contains("partial output"));
    }

    #[test]
    fn capture_truncates_large_output_with_head_and_tail() {
        let mut capture = MarkerCapture::new(NONCE, 4096);
        capture.push(wrapped_echo());
        capture.push("__KLYRO_B_abc123def456__\r\n");
        capture.push(&"a".repeat(10_000));
        capture.push("TAIL-MARK\r\n__KLYRO_E_abc123def456__:0\r\n");
        assert!(capture.truncated());
        assert!(capture.output().starts_with('a'));
        assert!(capture.output().contains("TAIL-MARK"));
        assert!(capture.output().len() <= 4096 + 64);
    }
}
```

- [ ] **Step 2: 运行确认失败**

Run: `cargo test -p klyro services::agent_runner -- --nocapture`
Expected: 编译失败，模块不存在。

- [ ] **Step 3: 实现**

```rust
//! 当前终端 PTY 的 CommandRunner：写入可见命令，用唯一 marker 捕获输出与退出码。

use std::time::{Duration, Instant};

use async_trait::async_trait;
use klyro_agent::error::AgentError;
use klyro_agent::redact::strip_ansi;
use klyro_agent::runner::{CancelToken, CommandOutput, CommandRequest, CommandRunner};

use crate::terminal::{TerminalCommand, TerminalManager};

/// 命令行包装：marker 用 printf 占位符拼接，避免完整 marker 出现在终端回显里。
pub fn wrap(command: &str, nonce: &str) -> String {
    format!(
        "printf '__KLYRO_%s_%s__\\n' B {nonce}; ( {command} ); \
         printf '__KLYRO_%s_%s__:%s\\n' E {nonce} \"$?\""
    )
}

pub struct TerminalCommandRunner {
    terminals: TerminalManager,
    terminal_id: String,
}

impl TerminalCommandRunner {
    pub fn new(terminals: TerminalManager, terminal_id: String) -> Self {
        Self {
            terminals,
            terminal_id,
        }
    }

    async fn write(&self, bytes: &[u8]) -> Result<(), AgentError> {
        self.terminals
            .send(&self.terminal_id, TerminalCommand::Write(bytes.to_vec()))
            .await
            .map_err(|error| AgentError::Command(error.message))
    }

    async fn interrupt(&self) {
        let _ = self.write(b"\x03").await;
    }

    async fn execute(
        &self,
        request: &CommandRequest,
        cancel: &CancelToken,
        on_chunk: &mut (dyn FnMut(&str) + Send),
    ) -> Result<CommandOutput, AgentError> {
        let nonce = uuid::Uuid::new_v4().simple().to_string();
        let nonce = &nonce[..12];
        let (tap_id, mut rx) = self.terminals.subscribe(&self.terminal_id);
        let _guard = TapGuard {
            terminals: self.terminals.clone(),
            terminal_id: self.terminal_id.clone(),
            tap_id,
        };

        // 清掉前台命令与半行输入，再写入包装命令。
        self.write(b"\x03\x15").await?;
        tokio::time::sleep(Duration::from_millis(50)).await;
        let line = format!("{}\r", wrap(&request.command, nonce));
        self.write(line.as_bytes()).await?;

        let started = Instant::now();
        let mut capture = MarkerCapture::new(nonce, request.max_output_bytes);
        loop {
            let remaining = request.timeout.saturating_sub(started.elapsed());
            if remaining.is_zero() {
                self.interrupt().await;
                return Err(AgentError::Timeout);
            }
            tokio::select! {
                biased;
                _ = cancel.cancelled() => {
                    self.interrupt().await;
                    return Err(AgentError::Cancelled);
                }
                chunk = rx.recv() => match chunk {
                    Some(bytes) => {
                        let text = String::from_utf8_lossy(&bytes);
                        let emitted = capture.push(&text);
                        if !emitted.is_empty() {
                            let clean = strip_ansi(&emitted);
                            if !clean.is_empty() {
                                on_chunk(&clean);
                            }
                        }
                        if let Some(exit_code) = capture.exit_code() {
                            return Ok(CommandOutput {
                                stdout: capture.output(),
                                stderr: String::new(),
                                exit_code: Some(exit_code),
                                truncated: capture.truncated(),
                                duration_ms: started.elapsed().as_millis() as u64,
                            });
                        }
                    }
                    None => {
                        self.interrupt().await;
                        return Err(AgentError::Command("终端已关闭".into()));
                    }
                },
                _ = tokio::time::sleep(remaining) => {
                    self.interrupt().await;
                    return Err(AgentError::Timeout);
                }
            }
        }
    }
}

struct TapGuard {
    terminals: TerminalManager,
    terminal_id: String,
    tap_id: u64,
}

impl Drop for TapGuard {
    fn drop(&mut self) {
        self.terminals.unsubscribe(&self.terminal_id, self.tap_id);
    }
}

#[async_trait]
impl CommandRunner for TerminalCommandRunner {
    async fn run(
        &self,
        request: &CommandRequest,
        cancel: &CancelToken,
    ) -> Result<CommandOutput, AgentError> {
        self.execute(request, cancel, &mut |_| {}).await
    }

    async fn run_streaming(
        &self,
        request: &CommandRequest,
        cancel: &CancelToken,
        on_chunk: &mut (dyn FnMut(&str) + Send),
    ) -> Result<CommandOutput, AgentError> {
        self.execute(request, cancel, on_chunk).await
    }
}

/// 从 PTY 原始输出中截取 BEGIN..END 之间的内容。
pub struct MarkerCapture {
    begin: String,
    end_prefix: String,
    started: bool,
    carry: String,
    head: String,
    tail: String,
    total: usize,
    keep_each: usize,
    exit_code: Option<u32>,
}

impl MarkerCapture {
    pub fn new(nonce: &str, max_bytes: usize) -> Self {
        Self {
            begin: format!("__KLYRO_B_{nonce}__"),
            end_prefix: format!("__KLYRO_E_{nonce}__:"),
            started: false,
            carry: String::new(),
            head: String::new(),
            tail: String::new(),
            total: 0,
            keep_each: (max_bytes / 2).max(1024),
            exit_code: None,
        }
    }

    /// 返回可以立即展示的新增输出；终止标记到达后 `exit_code` 变为 Some。
    pub fn push(&mut self, chunk: &str) -> String {
        if self.exit_code.is_some() {
            return String::new();
        }
        self.carry.push_str(chunk);
        let mut emitted = String::new();
        loop {
            if !self.started {
                let Some(position) = self.carry.find(&self.begin) else {
                    // 保留可能跨界的前缀。
                    let keep = self.begin.len().saturating_sub(1);
                    if self.carry.len() > keep {
                        let cut = self.carry.len() - keep;
                        self.carry.drain(..cut);
                    }
                    break;
                };
                self.carry = self.carry[position + self.begin.len()..].to_string();
                self.started = true;
                continue;
            }

            if let Some((position, code)) = find_end(&self.carry, &self.end_prefix) {
                let output = self.carry[..position].to_string();
                self.absorb(&output);
                emitted.push_str(&output);
                self.exit_code = Some(code);
                self.carry.clear();
                break;
            }

            // 保留尾部，防止 END 标记被切开。
            let keep = self.end_prefix.len() + 16;
            if self.carry.len() > keep {
                let cut = self.carry.len() - keep;
                let ready: String = self.carry.drain(..cut).collect();
                self.absorb(&ready);
                emitted.push_str(&ready);
            }
            break;
        }
        emitted
    }

    pub fn exit_code(&self) -> Option<u32> {
        self.exit_code
    }

    pub fn truncated(&self) -> bool {
        self.total > self.head.len() + self.tail.len()
    }

    pub fn output(&self) -> String {
        format!("{}{}", self.head, self.tail)
    }

    fn absorb(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        self.total += text.len();
        let room = self.keep_each.saturating_sub(self.head.len());
        if room == 0 {
            self.push_tail(text);
            return;
        }
        let mut take = text.len().min(room);
        while take > 0 && !text.is_char_boundary(take) {
            take -= 1;
        }
        self.head.push_str(&text[..take]);
        self.push_tail(&text[take..]);
    }

    fn push_tail(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        self.tail.push_str(text);
        if self.tail.len() > self.keep_each {
            let mut cut = self.tail.len() - self.keep_each;
            while cut < self.tail.len() && !self.tail.is_char_boundary(cut) {
                cut += 1;
            }
            self.tail.drain(..cut);
        }
    }
}

/// 找到最后一个后面紧跟数字的 END 标记，跳过回显里的 `%s`。
fn find_end(text: &str, prefix: &str) -> Option<(usize, u32)> {
    let mut search_end = text.len();
    while let Some(position) = text[..search_end].rfind(prefix) {
        let after = &text[position + prefix.len()..];
        let digits: String = after
            .chars()
            .take_while(|ch| ch.is_ascii_digit())
            .collect();
        if !digits.is_empty() {
            if let Ok(code) = digits.parse() {
                return Some((position, code));
            }
        }
        if position == 0 {
            break;
        }
        search_end = position;
    }
    None
}
```

`services/mod.rs` 增加 `pub mod agent_runner;`。

- [ ] **Step 4: 运行测试**

Run: `cargo test -p klyro services::agent_runner`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src-tauri/src/services/agent_runner.rs src-tauri/src/services/mod.rs
git commit -m "feat(agent): capture command output from the shared terminal"
```

---

### Task 10: AgentTaskManager（计划暂存）

**Files:**
- Create: `src-tauri/src/services/agent_task.rs`
- Modify: `src-tauri/src/services/mod.rs`
- Modify: `src-tauri/src/state.rs`

- [ ] **Step 1: 写失败测试（agent_task.rs 内）**

```rust
#[cfg(test)]
mod tests {
    use super::*;

    fn pending() -> PendingPlan {
        PendingPlan {
            plan: klyro_agent::plan::Plan::from_draft(
                klyro_agent::plan::PlanDraft {
                    title: "巡检".into(),
                    scope: String::new(),
                    estimate: String::new(),
                    assumptions: Vec::new(),
                    steps: vec![klyro_agent::plan::StepDraft {
                        title: "磁盘".into(),
                        command: "df -h /".into(),
                        risk_hint: None,
                        why: String::new(),
                        impact: String::new(),
                    }],
                },
                "巡检",
                "h",
            )
            .unwrap(),
            message_id: "m-1".into(),
            terminal_id: "t-1".into(),
            host: "h".into(),
            run_id: "r-1".into(),
            context: klyro_agent::task::TaskContext {
                host: "h".into(),
                user: "u".into(),
                os: "Linux".into(),
                cwd: "/".into(),
            },
        }
    }

    #[test]
    fn stash_take_and_clear_are_session_scoped() {
        let manager = AgentTaskManager::default();
        manager.stash("s-1", pending()).unwrap();
        assert!(manager.stash("s-1", pending()).is_err());
        assert!(manager.take("s-2").is_none());
        let taken = manager.take("s-1").unwrap();
        assert_eq!(taken.message_id, "m-1");
        assert!(manager.take("s-1").is_none());

        manager.stash("s-1", pending()).unwrap();
        manager.clear("s-1");
        assert!(manager.take("s-1").is_none());
    }
}
```

- [ ] **Step 2: 运行确认失败**

Run: `cargo test -p klyro services::agent_task -- --nocapture`
Expected: 编译失败。

- [ ] **Step 3: 实现**

```rust
//! 计划模式暂存：生成计划后等待「开始执行」，只保存在内存中。

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use klyro_agent::plan::Plan;
use klyro_agent::task::TaskContext;

use crate::error::CommandError;

#[derive(Debug, Clone)]
pub struct PendingPlan {
    pub plan: Plan,
    pub message_id: String,
    pub terminal_id: String,
    pub host: String,
    pub run_id: String,
    pub context: TaskContext,
}

#[derive(Debug, Clone, Default)]
pub struct AgentTaskManager {
    inner: Arc<Mutex<HashMap<String, PendingPlan>>>,
}

impl AgentTaskManager {
    pub fn stash(&self, session_id: &str, pending: PendingPlan) -> Result<(), CommandError> {
        let mut plans = self
            .inner
            .lock()
            .map_err(|_| CommandError::internal("Agent 计划锁不可用"))?;
        if plans.contains_key(session_id) {
            return Err(CommandError::new("busy", "当前会话已有待执行的计划"));
        }
        plans.insert(session_id.to_string(), pending);
        Ok(())
    }

    pub fn take(&self, session_id: &str) -> Option<PendingPlan> {
        self.inner
            .lock()
            .ok()
            .and_then(|mut plans| plans.remove(session_id))
    }

    pub fn clear(&self, session_id: &str) {
        if let Ok(mut plans) = self.inner.lock() {
            plans.remove(session_id);
        }
    }
}
```

`services/mod.rs` 增加 `pub mod agent_task;`；`state.rs` 增加：

```rust
pub agent_task: AgentTaskManager,
```

`AppState::new` 中初始化 `agent_task: AgentTaskManager::default(),`。

- [ ] **Step 4: 运行测试**

Run: `cargo test -p klyro services::agent_task`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src-tauri/src/services/agent_task.rs src-tauri/src/services/mod.rs src-tauri/src/state.rs
git commit -m "feat(agent): stash plan-mode drafts in memory"
```

---
### Task 11: 任务路由、计划启动与事件落库

**Files:**
- Modify: `crates/klyro-agent/src/chat/driver.rs`
- Modify: `crates/klyro-agent/src/chat/mod.rs`
- Modify: `src-tauri/src/dto.rs`
- Create: `src-tauri/src/commands/agent_task.rs`
- Modify: `src-tauri/src/commands/agent_chat.rs`
- Modify: `src-tauri/src/commands/mod.rs`
- Modify: `src-tauri/src/lib.rs`

- [ ] **Step 1: 拆分 chat driver（先跑 M2 测试确认未回归）**

把现有 `driver.rs` 的 `run_turn` 拆成三个公开函数，逻辑原样搬移，不改变行为：

```rust
/// 只做意图分类；取消返回 Ok(None)，模型错误返回 Err。
pub async fn classify_turn<F>(
    provider: &dyn ChatProvider,
    cancel: &CancelToken,
    history: &[ChatMessage],
    user_input: &str,
    context: Option<&ChatContext>,
    emit: &mut F,
) -> Result<Option<IntentDecision>, AgentError>
where
    F: FnMut(DriverEvent) + Send,
{
    // 原 run_turn 中：构造 messages → guarded 分类（含 JSON 修复一次）
    // → 得到 decision。取消分支返回 Ok(None)；不可恢复错误返回 Err。
}

/// 处理 reply / clarify / task 兜底（task 仍返回 TaskDeferred，供 M2 测试使用）。
pub async fn answer_turn<F>(
    provider: &dyn ChatProvider,
    cancel: &CancelToken,
    history: &[ChatMessage],
    user_input: &str,
    context: Option<&ChatContext>,
    decision: IntentDecision,
    mut emit: F,
) -> ChatOutcome
where
    F: FnMut(DriverEvent) + Send,
{
    // 原 run_turn 中 decision 之后的 match 分支原样搬入：
    // Reply → 流式回答；Clarify → 流式提问；Task → TASK_NOTICE。
}

pub async fn run_turn<F>(
    provider: &dyn ChatProvider,
    cancel: &CancelToken,
    history: &[ChatMessage],
    user_input: &str,
    context: Option<&ChatContext>,
    mut emit: F,
) -> ChatOutcome
where
    F: FnMut(DriverEvent) + Send,
{
    match classify_turn(provider, cancel, history, user_input, context, &mut emit).await {
        Ok(Some(decision)) => {
            answer_turn(provider, cancel, history, user_input, context, decision, emit).await
        }
        Ok(None) => ChatOutcome::Stopped {
            partial: String::new(),
        },
        Err(error) => ChatOutcome::Failed {
            error,
            partial: String::new(),
        },
    }
}
```

`chat/mod.rs` 导出改为：

```rust
pub use driver::{answer_turn, classify_turn, run_turn, ChatOutcome, DriverEvent};
```

Run: `cargo test -p klyro-agent`
Expected: M2 的 driver 测试全部 PASS。

- [ ] **Step 2: 扩展 DTO**

`dto.rs` 的 `AgentChatEvent` 增加变体（保持 `tag = "type"`）：

```rust
Plan {
    run_id: String,
    session_id: String,
    plan: klyro_agent::plan::Plan,
},
StepStarted {
    run_id: String,
    session_id: String,
    step_id: String,
    index: usize,
    title: String,
    command: String,
    risk: String,
},
StepOutput {
    run_id: String,
    session_id: String,
    step_id: String,
    stream: String,
    chunk: String,
    truncated: bool,
},
StepFinished {
    run_id: String,
    session_id: String,
    step_id: String,
    status: String,
    exit_code: Option<u32>,
    duration_ms: u64,
    output: String,
    truncated: bool,
},
TaskNotice {
    run_id: String,
    session_id: String,
    reason: String,
},
Conclusion {
    run_id: String,
    session_id: String,
    conclusion: serde_json::Value,
},
```

- [ ] **Step 3: 写失败测试（commands/agent_task.rs 内）**

```rust
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn task_payload_carries_plan_and_conclusion() {
        let plan = klyro_agent::plan::Plan::from_draft(
            klyro_agent::plan::PlanDraft {
                title: "巡检".into(),
                scope: String::new(),
                estimate: String::new(),
                assumptions: Vec::new(),
                steps: vec![klyro_agent::plan::StepDraft {
                    title: "磁盘".into(),
                    command: "df -h /".into(),
                    risk_hint: None,
                    why: String::new(),
                    impact: String::new(),
                }],
            },
            "巡检",
            "h",
        )
        .unwrap();
        let conclusion = serde_json::json!({"badge":"完成","title":"正常"});
        let payload: serde_json::Value =
            serde_json::from_str(&task_payload(Some(&plan), "done", Some(&conclusion), false, None))
                .unwrap();
        assert_eq!(payload["status"], "done");
        assert_eq!(payload["intent"], "task");
        assert_eq!(payload["plan"]["title"], "巡检");
        assert_eq!(payload["conclusion"]["title"], "正常");
    }

    #[test]
    fn step_status_labels_match_the_frontend_contract() {
        assert_eq!(step_status_label(klyro_agent::plan::StepStatus::Pending), "pending");
        assert_eq!(step_status_label(klyro_agent::plan::StepStatus::Done), "done");
        assert_eq!(step_status_label(klyro_agent::plan::StepStatus::Interrupted), "interrupted");
    }
}
```

- [ ] **Step 4: 实现 commands/agent_task.rs**

```rust
//! 任务路由、计划启动、事件映射与运行落库。

use std::sync::{Arc, Mutex};

use klyro_agent::plan::{Plan, RiskLevel, StepStatus};
use klyro_agent::provider::ChatProvider;
use klyro_agent::redact::{excerpt, redact, strip_ansi};
use klyro_agent::runner::CancelToken;
use klyro_agent::runtime::StepEvent;
use klyro_agent::task::{self, PlanOutcome, TaskContext, TaskEvent, TaskOutcome};
use klyro_store::agent::{AgentRisk, AgentRunStatus, AgentStepStatus};
use klyro_store::models::AgentMode;
use klyro_store::Store;
use tauri::ipc::Channel;
use tauri::State;

use crate::commands::agent_chat::{append_task_message, build_provider};
use crate::commands::with_store_arc;
use crate::dto::{AgentChatAccepted, AgentChatEvent, AgentMessage, AgentUsage};
use crate::error::CommandError;
use crate::services::agent_chat::{AgentChatManager, RunGuard};
use crate::services::agent_runner::TerminalCommandRunner;
use crate::services::agent_task::{AgentTaskManager, PendingPlan};
use crate::state::AppState;
use crate::terminal::TerminalManager;

pub(crate) const FLOW_NOTICE: &str =
    "边执行模式将在后续版本开放，请切换为自动识别或先计划后执行。";

pub(crate) struct TaskTurn {
    pub store: Arc<Mutex<Store>>,
    pub terminals: TerminalManager,
    pub tasks: AgentTaskManager,
    pub session_id: String,
    pub run_id: String,
    pub terminal_id: Option<String>,
    pub mode: AgentMode,
    pub intent: String,
    pub provider: Arc<dyn ChatProvider>,
    pub context: TaskContext,
    pub cancel: CancelToken,
}

pub(crate) async fn run_task_turn<F>(turn: TaskTurn, emit: &mut F) -> AgentChatEvent
where
    F: FnMut(AgentChatEvent) + Send,
{
    if turn.mode == AgentMode::Flow {
        return finish_notice(&turn, FLOW_NOTICE).await;
    }

    let (terminal_id, context) = match resolve_terminal(
        &turn.store,
        &turn.terminals,
        &turn.session_id,
        turn.terminal_id.clone(),
        turn.context.clone(),
    )
    .await
    {
        Ok(value) => value,
        Err(reason) => return finish_notice(&turn, &reason).await,
    };

    if let Err(error) = turn.terminals.lock_agent(&terminal_id, &turn.session_id) {
        return finish_notice(&turn, &error.message).await;
    }
    let _lock = AgentLockGuard::new(
        turn.terminals.clone(),
        terminal_id.clone(),
        turn.session_id.clone(),
    );

    if let Err(error) = create_run(&turn, &context).await {
        return finish_storage(&turn, error).await;
    }

    let runner = TerminalCommandRunner::new(turn.terminals.clone(), terminal_id.clone());

    let plan_outcome = {
        let mut task_emit = |event: TaskEvent| {
            persist_task_event(&turn.store, &turn.run_id, &event);
            if let Some(chat_event) =
                map_task_event(&turn.run_id, &turn.session_id, &event)
            {
                emit(chat_event);
            }
        };
        task::probe_and_plan(
            turn.provider.as_ref(),
            &runner,
            &turn.cancel,
            &turn.intent,
            context.clone(),
            &mut task_emit,
        )
        .await
    };

    let plan = match plan_outcome {
        PlanOutcome::Planned { plan, .. } => plan,
        PlanOutcome::Refused { reason } => return finish_notice(&turn, &reason).await,
        PlanOutcome::Failed { message } => return finish_failure(&turn, message).await,
        PlanOutcome::Stopped => return finish_stopped(&turn, "已停止").await,
    };

    if turn.mode == AgentMode::Plan {
        let content = format!(
            "已生成只读计划「{}」，共 {} 步。确认后开始执行。",
            plan.title,
            plan.steps.len()
        );
        let payload = task_payload(Some(&plan), "draft", None, false, None);
        let message = match append_task_message(
            Arc::clone(&turn.store),
            &turn.session_id,
            content,
            payload,
        )
        .await
        {
            Ok(message) => message,
            Err(error) => return finish_storage(&turn, error).await,
        };
        let pending = PendingPlan {
            plan,
            message_id: message.id.clone(),
            terminal_id,
            host: context.host.clone(),
            run_id: turn.run_id.clone(),
            context,
        };
        if let Err(error) = turn.tasks.stash(&turn.session_id, pending) {
            return finish_notice(&turn, &error.message).await;
        }
        let run_id = turn.run_id.clone();
        let _ = with_store_arc(Arc::clone(&turn.store), move |store| {
            store.set_agent_run_status(&run_id, AgentRunStatus::Draft)?;
            Ok(())
        })
        .await;
        return AgentChatEvent::Done {
            run_id: turn.run_id.clone(),
            session_id: turn.session_id.clone(),
            message,
            usage: None,
        };
    }

    let outcome = {
        let mut task_emit = |event: TaskEvent| {
            persist_task_event(&turn.store, &turn.run_id, &event);
            if let Some(chat_event) =
                map_task_event(&turn.run_id, &turn.session_id, &event)
            {
                emit(chat_event);
            }
        };
        task::execute_planned(
            turn.provider.as_ref(),
            &runner,
            &turn.cancel,
            plan,
            &mut task_emit,
        )
        .await
    };

    finish_outcome(&turn, outcome, None).await
}
```

> `task_notice` 事件：在 `run_task_turn` 的 flow、无终端、主机不一致、锁冲突、模型拒绝这些分支，返回前先调用：
>
> ```rust
> emit(AgentChatEvent::TaskNotice {
>     run_id: turn.run_id.clone(),
>     session_id: turn.session_id.clone(),
>     reason: reason.clone(),
> });
> ```
>
> 再返回 `finish_notice(&turn, &reason).await`；`finish_notice` 本身只负责落库与终止事件。

```rust
async fn resolve_terminal(
    store: &Arc<Mutex<Store>>,
    terminals: &TerminalManager,
    session_id: &str,
    terminal_id: Option<String>,
    mut context: TaskContext,
) -> Result<(String, TaskContext), String> {
    let terminal_id =
        terminal_id.ok_or_else(|| "请先在终端打开并连接会话，Agent 需要在当前终端执行命令。".to_string())?;
    let terminal_session = terminals
        .session_for_terminal(&terminal_id)
        .await
        .ok_or_else(|| "当前终端不存在或已关闭，请重新连接后再试。".to_string())?;

    let lookup = {
        let store = Arc::clone(store);
        let agent_session = session_id.to_string();
        let terminal_session = terminal_session.clone();
        with_store_arc(store, move |store| {
            let agent = store.get_agent_session(&agent_session)?;
            let saved = store.get_session(&terminal_session)?;
            Ok((agent.terminal_session_id, saved.host, saved.user, saved.default_path))
        })
        .await
    }
    .map_err(|error| error.message)?;

    let (bound, host, user, default_path) = lookup;
    if let Some(bound) = bound {
        if bound != terminal_session {
            return Err("当前终端与 Agent 会话绑定的主机不一致，已拒绝执行。".into());
        }
    }
    context.host = host;
    context.user = user;
    if let Some(path) = default_path {
        context.cwd = path;
    }
    Ok((terminal_id, context))
}

async fn create_run(turn: &TaskTurn, context: &TaskContext) -> Result<(), CommandError> {
    let title: String = turn
        .intent
        .lines()
        .next()
        .unwrap_or("只读任务")
        .chars()
        .take(30)
        .collect();
    let run_id = turn.run_id.clone();
    let session_id = turn.session_id.clone();
    let intent = turn.intent.clone();
    let host = context.host.clone();
    with_store_arc(Arc::clone(&turn.store), move |store| {
        store.create_agent_run(&run_id, &session_id, &title, &intent, &host)?;
        Ok(())
    })
    .await
}

fn persist_task_event(store: &Arc<Mutex<Store>>, run_id: &str, event: &TaskEvent) {
    let Ok(mut guard) = store.lock() else {
        return;
    };
    let store: &mut Store = &mut guard;
    let _ = persist(store, run_id, event);
}

fn persist(store: &mut Store, run_id: &str, event: &TaskEvent) -> Result<(), klyro_store::StoreError> {
    match event {
        TaskEvent::Probe { os, cwd, ok } => {
            store.append_agent_run_event(
                run_id,
                "context_probe",
                &serde_json::json!({"os": os, "cwd": cwd, "ok": ok}).to_string(),
            )?;
        }
        TaskEvent::Plan { plan } => {
            if store.list_agent_run_steps(run_id)?.is_empty() {
                for step in &plan.steps {
                    store.create_agent_step(
                        &store_step_id(run_id, &step.id),
                        run_id,
                        &step.title,
                        &step.command,
                        map_risk(step.risk),
                    )?;
                }
            }
            store.append_agent_run_event(
                run_id,
                "plan_created",
                &serde_json::json!({
                    "planId": plan.id,
                    "version": plan.version,
                    "steps": plan.steps.len(),
                })
                .to_string(),
            )?;
        }
        TaskEvent::Step(StepEvent::Started {
            step_id,
            index,
            title,
            command,
            risk,
        }) => {
            store.start_agent_step(&store_step_id(run_id, step_id))?;
            store.append_agent_run_event(
                run_id,
                "step_started",
                &serde_json::json!({
                    "stepId": step_id,
                    "index": index,
                    "title": title,
                    "command": command,
                    "risk": risk_label(*risk),
                })
                .to_string(),
            )?;
        }
        TaskEvent::Step(StepEvent::Output { .. }) => {}
        TaskEvent::Step(StepEvent::Finished {
            step_id,
            status,
            exit_code,
            output,
            truncated,
            ..
        }) => {
            let (clean, _) = redact(&strip_ansi(output));
            let (safe, cut) = excerpt(&clean, 2 * 1024, 2 * 1024);
            store.finish_agent_step(
                &store_step_id(run_id, step_id),
                map_step_status(*status),
                exit_code.map(|code| code as i64),
                Some(&safe),
            )?;
            store.append_agent_run_event(
                run_id,
                "step_finished",
                &serde_json::json!({
                    "stepId": step_id,
                    "status": step_status_label(*status),
                    "exitCode": exit_code,
                    "truncated": *truncated || cut,
                })
                .to_string(),
            )?;
        }
        TaskEvent::Conclusion { conclusion, redacted } => {
            store.append_agent_run_event(
                run_id,
                "conclusion",
                &serde_json::json!({"conclusion": conclusion, "redacted": redacted}).to_string(),
            )?;
        }
    }
    Ok(())
}

fn map_task_event(run_id: &str, session_id: &str, event: &TaskEvent) -> Option<AgentChatEvent> {
    match event {
        TaskEvent::Probe { .. } => None,
        TaskEvent::Plan { plan } => Some(AgentChatEvent::Plan {
            run_id: run_id.to_string(),
            session_id: session_id.to_string(),
            plan: plan.clone(),
        }),
        TaskEvent::Step(StepEvent::Started {
            step_id,
            index,
            title,
            command,
            risk,
        }) => Some(AgentChatEvent::StepStarted {
            run_id: run_id.to_string(),
            session_id: session_id.to_string(),
            step_id: step_id.clone(),
            index: *index,
            title: title.clone(),
            command: command.clone(),
            risk: risk_label(*risk).to_string(),
        }),
        TaskEvent::Step(StepEvent::Output { step_id, chunk }) => Some(AgentChatEvent::StepOutput {
            run_id: run_id.to_string(),
            session_id: session_id.to_string(),
            step_id: step_id.clone(),
            stream: "stdout".into(),
            chunk: chunk.clone(),
            truncated: false,
        }),
        TaskEvent::Step(StepEvent::Finished {
            step_id,
            status,
            exit_code,
            duration_ms,
            output,
            truncated,
        }) => Some(AgentChatEvent::StepFinished {
            run_id: run_id.to_string(),
            session_id: session_id.to_string(),
            step_id: step_id.clone(),
            status: step_status_label(*status).into(),
            exit_code: *exit_code,
            duration_ms: *duration_ms,
            output: output.clone(),
            truncated: *truncated,
        }),
        TaskEvent::Conclusion { conclusion, .. } => Some(AgentChatEvent::Conclusion {
            run_id: run_id.to_string(),
            session_id: session_id.to_string(),
            conclusion: conclusion.clone(),
        }),
    }
}

async fn finish_outcome(
    turn: &TaskTurn,
    outcome: TaskOutcome,
    message_id: Option<String>,
) -> AgentChatEvent {
    match outcome {
        TaskOutcome::Completed {
            plan,
            conclusion,
            usage,
            redacted,
        } => {
            let content = conclusion
                .get("summary")
                .and_then(|item| item.as_str())
                .unwrap_or("只读任务完成")
                .to_string();
            let payload = task_payload(Some(&plan), "done", Some(&conclusion), redacted, usage.as_ref());
            let message = match save_message(turn, message_id, content.clone(), payload).await {
                Ok(message) => message,
                Err(error) => return finish_storage(turn, error).await,
            };
            finalize_run(&turn.store, &turn.run_id, AgentRunStatus::Done, &content).await;
            AgentChatEvent::Done {
                run_id: turn.run_id.clone(),
                session_id: turn.session_id.clone(),
                message,
                usage: map_usage(usage),
            }
        }
        TaskOutcome::Stopped {
            plan,
            executed,
            reason,
        } => {
            let content = format!("已停止，完成 {executed} 步。{reason}");
            let payload = task_payload(plan.as_ref(), "stopped", None, false, None);
            let message = save_message(turn, message_id, content.clone(), payload)
                .await
                .ok();
            finalize_run(&turn.store, &turn.run_id, AgentRunStatus::Stopped, &content).await;
            AgentChatEvent::Stopped {
                run_id: turn.run_id.clone(),
                session_id: turn.session_id.clone(),
                message,
                reason,
            }
        }
        TaskOutcome::Failed {
            plan,
            executed,
            message,
        } => {
            let content = format!("{message}（已完成 {executed} 步）");
            let payload = task_payload(plan.as_ref(), "error", None, false, None);
            let record = save_message(turn, message_id, content.clone(), payload)
                .await
                .ok();
            finalize_run(&turn.store, &turn.run_id, AgentRunStatus::Stopped, &content).await;
            AgentChatEvent::Error {
                run_id: turn.run_id.clone(),
                session_id: turn.session_id.clone(),
                kind: "task".into(),
                message: content,
                message_record: record,
            }
        }
        TaskOutcome::Refused { reason } => finish_notice(turn, &reason).await,
    }
}

async fn finish_notice(turn: &TaskTurn, reason: &str) -> AgentChatEvent {
    let content = reason.to_string();
    let payload = serde_json::json!({
        "status": "done",
        "intent": "task",
        "kind": "notice",
    })
    .to_string();
    let message = match append_task_message(
        Arc::clone(&turn.store),
        &turn.session_id,
        content.clone(),
        payload,
    )
    .await
    {
        Ok(message) => message,
        Err(error) => return finish_storage(turn, error).await,
    };
    finalize_run(&turn.store, &turn.run_id, AgentRunStatus::Stopped, &content).await;
    AgentChatEvent::Done {
        run_id: turn.run_id.clone(),
        session_id: turn.session_id.clone(),
        message,
        usage: None,
    }
}

async fn finish_failure(turn: &TaskTurn, message: String) -> AgentChatEvent {
    let payload = serde_json::json!({"status": "error", "intent": "task"}).to_string();
    let record = append_task_message(
        Arc::clone(&turn.store),
        &turn.session_id,
        message.clone(),
        payload,
    )
    .await
    .ok();
    finalize_run(&turn.store, &turn.run_id, AgentRunStatus::Stopped, &message).await;
    AgentChatEvent::Error {
        run_id: turn.run_id.clone(),
        session_id: turn.session_id.clone(),
        kind: "task".into(),
        message,
        message_record: record,
    }
}

async fn finish_stopped(turn: &TaskTurn, reason: &str) -> AgentChatEvent {
    finalize_run(&turn.store, &turn.run_id, AgentRunStatus::Stopped, reason).await;
    AgentChatEvent::Stopped {
        run_id: turn.run_id.clone(),
        session_id: turn.session_id.clone(),
        message: None,
        reason: reason.into(),
    }
}

async fn finish_storage(turn: &TaskTurn, error: CommandError) -> AgentChatEvent {
    AgentChatEvent::Error {
        run_id: turn.run_id.clone(),
        session_id: turn.session_id.clone(),
        kind: error.code,
        message: error.message,
        message_record: None,
    }
}

async fn finalize_run(
    store: &Arc<Mutex<Store>>,
    run_id: &str,
    status: AgentRunStatus,
    summary: &str,
) {
    let id = run_id.to_string();
    let summary = summary.to_string();
    let label = run_status_label(status);
    let _ = with_store_arc(Arc::clone(store), move |store| {
        let _ = store.finish_agent_run(&id, status, Some(&summary));
        let _ = store.append_agent_run_event(
            &id,
            "run_finished",
            &serde_json::json!({"status": label, "summary": summary}).to_string(),
        );
        let _ = store.prune_agent_runs(100);
        Ok(())
    })
    .await;
}

async fn save_message(
    turn: &TaskTurn,
    message_id: Option<String>,
    content: String,
    payload: String,
) -> Result<AgentMessage, CommandError> {
    if let Some(message_id) = message_id {
        with_store_arc(Arc::clone(&turn.store), move |store| {
            Ok(store.update_agent_message(&message_id, &content, Some(&payload))?)
        })
        .await
    } else {
        append_task_message(Arc::clone(&turn.store), &turn.session_id, content, payload).await
    }
}

fn task_payload(
    plan: Option<&Plan>,
    status: &str,
    conclusion: Option<&serde_json::Value>,
    redacted: bool,
    usage: Option<&klyro_agent::provider::Usage>,
) -> String {
    serde_json::json!({
        "status": status,
        "intent": "task",
        "plan": plan,
        "conclusion": conclusion,
        "redacted": redacted,
        "usage": usage.map(|usage| serde_json::json!({
            "promptTokens": usage.prompt_tokens,
            "completionTokens": usage.completion_tokens,
        })),
    })
    .to_string()
}

fn map_usage(usage: Option<klyro_agent::provider::Usage>) -> Option<AgentUsage> {
    usage.map(|usage| AgentUsage {
        prompt_tokens: usage.prompt_tokens,
        completion_tokens: usage.completion_tokens,
    })
}

fn store_step_id(run_id: &str, step_id: &str) -> String {
    format!("{run_id}-{step_id}")
}

fn map_risk(risk: RiskLevel) -> AgentRisk {
    match risk {
        RiskLevel::Read => AgentRisk::Read,
        RiskLevel::Write => AgentRisk::Write,
        RiskLevel::High => AgentRisk::High,
    }
}

fn map_step_status(status: StepStatus) -> AgentStepStatus {
    match status {
        StepStatus::Pending => AgentStepStatus::Pending,
        StepStatus::Running => AgentStepStatus::Running,
        StepStatus::Awaiting => AgentStepStatus::Awaiting,
        StepStatus::Done => AgentStepStatus::Done,
        StepStatus::Failed => AgentStepStatus::Failed,
        StepStatus::Skipped => AgentStepStatus::Skipped,
        StepStatus::Interrupted => AgentStepStatus::Interrupted,
    }
}

fn risk_label(risk: RiskLevel) -> &'static str {
    match risk {
        RiskLevel::Read => "read",
        RiskLevel::Write => "write",
        RiskLevel::High => "high",
    }
}

pub(crate) fn step_status_label(status: StepStatus) -> &'static str {
    match status {
        StepStatus::Pending => "pending",
        StepStatus::Running => "running",
        StepStatus::Awaiting => "awaiting",
        StepStatus::Done => "done",
        StepStatus::Failed => "failed",
        StepStatus::Skipped => "skipped",
        StepStatus::Interrupted => "interrupted",
    }
}

fn run_status_label(status: AgentRunStatus) -> &'static str {
    match status {
        AgentRunStatus::Draft => "draft",
        AgentRunStatus::Running => "running",
        AgentRunStatus::Awaiting => "awaiting",
        AgentRunStatus::Deviation => "deviation",
        AgentRunStatus::Paused => "paused",
        AgentRunStatus::Done => "done",
        AgentRunStatus::Stopped => "stopped",
    }
}

struct AgentLockGuard {
    terminals: TerminalManager,
    terminal_id: String,
    owner: String,
}

impl AgentLockGuard {
    fn new(terminals: TerminalManager, terminal_id: String, owner: String) -> Self {
        Self {
            terminals,
            terminal_id,
            owner,
        }
    }
}

impl Drop for AgentLockGuard {
    fn drop(&mut self) {
        self.terminals.unlock_agent(&self.terminal_id, &self.owner);
    }
}
```

> `run_task_turn` 的 `tasks` 字段在 plan 模式使用；若编译器提示某些 import 未使用，按 `cargo clippy -D warnings` 删除。

- [ ] **Step 5: 修改 agent_chat.rs 路由**

1. `Prepared` 与 `ChatSetup` 增加 `mode: AgentMode`；`prepare_in_store` 返回时写入 `mode: session.mode`（`session` 已加载）。
2. 抽出 provider 构造，供 `agent_plan_start` 复用：

```rust
pub(crate) fn build_provider(
    store: &Store,
    vault: &dyn CredentialStore,
) -> Result<Arc<dyn ChatProvider>, CommandError> {
    let settings = store.get_settings()?;
    if !settings.agent.enabled {
        return Err(CommandError::new("disabled", "Agent 未启用，请先在设置中启用"));
    }
    let profile = settings
        .agent
        .profiles
        .iter()
        .find(|profile| profile.id == settings.agent.active_profile_id)
        .ok_or_else(|| CommandError::new("config", "Agent 配置不存在"))?;
    if profile.base_url.trim().is_empty() || profile.model.trim().is_empty() {
        return Err(CommandError::new("config", "请先填写 Base URL 与模型名"));
    }
    let key = vault
        .get(&agent_api_key_account(&profile.id))?
        .ok_or_else(|| CommandError::new("missing_key", "尚未保存 API Key"))?;
    Ok(Arc::new(
        OpenAiProvider::new(&profile.base_url, key.expose_secret(), &profile.model)
            .map_err(|error| CommandError::new("config", error.to_string()))?,
    ))
}
```

`prepare_in_store` 中删除重复逻辑，改为 `let provider = build_provider(store, vault)?;`。

3. `append_task_message` 改为 `pub(crate)`（现有 `append_assistant` 可转调它）。
4. `with_store_arc` 位于 `commands/mod.rs` 且已是 `pub(crate)`，直接使用。
5. `error_kind` 增加分支：`AgentError::ReadOnlyViolation(_) => "read_only",`，否则新增枚举会让 match 不完整。
6. 文件顶部补充：`use crate::commands::agent_task;`、`use crate::services::agent_task::AgentTaskManager;`、`use crate::terminal::TerminalManager;`、`use klyro_agent::chat::{answer_turn, classify_turn, IntentDecision};`。
7. `run_chat_task` 签名改为：

```rust
async fn run_chat_task<F>(
    store: Arc<Mutex<Store>>,
    manager: AgentChatManager,
    terminals: TerminalManager,
    tasks: AgentTaskManager,
    terminal_id: Option<String>,
    setup: ChatSetup,
    mut emit: F,
) where
    F: FnMut(AgentChatEvent) + Send + 'static,
```

8. `run_chat_task` 主体替换为：

```rust
let _guard = RunGuard::new(manager, setup.session_id.clone(), setup.run_id.clone());
let run_id = setup.run_id.clone();
let session_id = setup.session_id.clone();

let decision = {
    let mut driver_emit = make_driver_emit(&run_id, &session_id, &mut emit);
    klyro_agent::chat::classify_turn(
        setup.provider.as_ref(),
        &setup.cancel,
        &setup.history,
        &setup.user_message.content,
        setup.context.as_ref(),
        &mut driver_emit,
    )
    .await
};

let decision = match decision {
    Ok(Some(decision)) => decision,
    Ok(None) => {
        let terminal = apply_terminal(
            Arc::clone(&store),
            &run_id,
            &session_id,
            TerminalPlan::Stopped {
                content: String::new(),
                payload: serde_json::json!({"status":"stopped"}).to_string(),
            },
        )
        .await;
        emit(terminal);
        return;
    }
    Err(error) => {
        let terminal = apply_terminal(
            Arc::clone(&store),
            &run_id,
            &session_id,
            terminal_plan(ChatOutcome::Failed {
                error,
                partial: String::new(),
            }),
        )
        .await;
        emit(terminal);
        return;
    }
};

if decision == IntentDecision::Task {
    let terminal = agent_task::run_task_turn(
        agent_task::TaskTurn {
            store: Arc::clone(&store),
            terminals,
            tasks,
            session_id: session_id.clone(),
            run_id: run_id.clone(),
            terminal_id,
            mode: setup.mode,
            intent: setup.user_message.content.clone(),
            provider: Arc::clone(&setup.provider),
            context: task_context(setup.context.as_ref()),
            cancel: setup.cancel.clone(),
        },
        &mut emit,
    )
    .await;
    emit(terminal);
    return;
}

let outcome = {
    let mut driver_emit = make_driver_emit(&run_id, &session_id, &mut emit);
    klyro_agent::chat::answer_turn(
        setup.provider.as_ref(),
        &setup.cancel,
        &setup.history,
        &setup.user_message.content,
        setup.context.as_ref(),
        decision,
        &mut driver_emit,
    )
    .await
};

let terminal = apply_terminal(Arc::clone(&store), &run_id, &session_id, terminal_plan(outcome)).await;
emit(terminal);
```

辅助函数：

```rust
fn make_driver_emit<'a, F>(
    run_id: &'a str,
    session_id: &'a str,
    emit: &'a mut F,
) -> impl FnMut(DriverEvent) + Send + 'a
where
    F: FnMut(AgentChatEvent) + Send,
{
    move |event: DriverEvent| {
        let payload = match event {
            DriverEvent::Intent { kind } => AgentChatEvent::Intent {
                run_id: run_id.to_string(),
                session_id: session_id.to_string(),
                kind: map_intent(kind),
            },
            DriverEvent::Delta { text } => AgentChatEvent::Delta {
                run_id: run_id.to_string(),
                session_id: session_id.to_string(),
                text,
            },
        };
        emit(payload);
    }
}

fn task_context(context: Option<&ChatContext>) -> TaskContext {
    match context {
        Some(context) => TaskContext {
            host: context.host.clone(),
            user: context.user.clone(),
            os: "未知".into(),
            cwd: context.cwd.clone(),
        },
        None => TaskContext {
            host: "未知".into(),
            user: "未知".into(),
            os: "未知".into(),
            cwd: "~".into(),
        },
    }
}
```

9. `agent_chat` 命令签名与调用：

```rust
pub async fn agent_chat(
    state: State<'_, AppState>,
    session_id: String,
    content: String,
    terminal_id: Option<String>,
    on_event: Channel<AgentChatEvent>,
) -> Result<AgentChatAccepted, CommandError> {
    // ... prepare_chat 不变 ...
    let task = run_chat_task(
        Arc::clone(&state.store),
        state.agent_chat.clone(),
        state.terminals.clone(),
        state.agent_task.clone(),
        terminal_id,
        setup,
        move |event| {
            let _ = on_event.send(event);
        },
    );
    tauri::async_runtime::spawn(task);
    Ok(AgentChatAccepted { run_id })
}
```

10. `agent_set_session_mode` 运行中拒绝：

```rust
if state.agent_chat.is_running(&id) {
    return Err(CommandError::new("busy", "任务运行中不能切换模式"));
}
```

11. 更新 M2 测试调用：所有 `run_chat_task(...)` 增加 `TerminalManager::default(), AgentTaskManager::default(), None`；原先断言 `TaskDeferred` 的用例改为断言无终端时返回 `Done` 且内容包含「请先在终端」。
12. `task_context` 需要 `TaskContext`：在 `agent_chat.rs` 顶部增加 `use klyro_agent::task::TaskContext;`；`ChatContext` 已有导入。

- [ ] **Step 6: 新增 agent_plan_start 命令（agent_task.rs 末尾）**

```rust
#[tauri::command]
pub async fn agent_plan_start(
    state: State<'_, AppState>,
    session_id: String,
    on_event: Channel<AgentChatEvent>,
) -> Result<AgentChatAccepted, CommandError> {
    if state.agent_chat.is_running(&session_id) {
        return Err(CommandError::new("busy", "当前会话已有运行中的任务"));
    }
    let pending = state
        .agent_task
        .take(&session_id)
        .ok_or_else(|| CommandError::new("not_found", "没有待执行的计划，请重新生成"))?;
    let run_id = pending.run_id.clone();
    let handle = state.agent_chat.begin(&session_id, &run_id)?;

    let mode = with_store_arc(Arc::clone(&state.store), {
        let id = session_id.clone();
        move |store| Ok(store.get_agent_session(&id)?.mode)
    })
    .await?;
    if mode == AgentMode::Flow {
        state.agent_chat.finish(&session_id, &run_id);
        return Err(CommandError::new("busy", FLOW_NOTICE));
    }

    let provider = {
        let vault = Arc::clone(&state.vault);
        with_store_arc(Arc::clone(&state.store), move |store| {
            build_provider(store, vault.as_ref())
        })
        .await?
    };

    let store = Arc::clone(&state.store);
    let terminals = state.terminals.clone();
    let manager = state.agent_chat.clone();
    let cancel = handle.cancel;

    let task = async move {
        let _guard = RunGuard::new(manager, session_id.clone(), run_id.clone());
        let turn = TaskTurn {
            store: Arc::clone(&store),
            terminals: terminals.clone(),
            tasks: AgentTaskManager::default(),
            session_id: session_id.clone(),
            run_id: run_id.clone(),
            terminal_id: Some(pending.terminal_id.clone()),
            mode,
            intent: String::new(),
            provider: Arc::clone(&provider),
            context: pending.context.clone(),
            cancel: cancel.clone(),
        };
        let mut emit = |event| {
            let _ = on_event.send(event);
        };

        let resolved = resolve_terminal(
            &store,
            &terminals,
            &session_id,
            Some(pending.terminal_id.clone()),
            pending.context.clone(),
        )
        .await;
        let (terminal_id, _context) = match resolved {
            Ok(value) => value,
            Err(reason) => {
                emit(AgentChatEvent::TaskNotice {
                    run_id: run_id.clone(),
                    session_id: session_id.clone(),
                    reason: reason.clone(),
                });
                emit(finish_notice(&turn, &reason).await);
                return;
            }
        };

        if let Err(error) = terminals.lock_agent(&terminal_id, &session_id) {
            emit(AgentChatEvent::TaskNotice {
                run_id: run_id.clone(),
                session_id: session_id.clone(),
                reason: error.message.clone(),
            });
            emit(finish_notice(&turn, &error.message).await);
            return;
        }
        let _lock =
            AgentLockGuard::new(terminals.clone(), terminal_id.clone(), session_id.clone());
        let runner = TerminalCommandRunner::new(terminals.clone(), terminal_id);

        let _ = with_store_arc(Arc::clone(&store), {
            let id = run_id.clone();
            move |store| {
                store.set_agent_run_status(&id, AgentRunStatus::Running)?;
                Ok(())
            }
        })
        .await;

        emit(AgentChatEvent::Plan {
            run_id: run_id.clone(),
            session_id: session_id.clone(),
            plan: pending.plan.clone(),
        });

        let outcome = {
            let mut task_emit = |event: TaskEvent| {
                persist_task_event(&store, &run_id, &event);
                if let Some(chat_event) = map_task_event(&run_id, &session_id, &event) {
                    emit(chat_event);
                }
            };
            klyro_agent::task::execute_planned(
                provider.as_ref(),
                &runner,
                &cancel,
                pending.plan.clone(),
                &mut task_emit,
            )
            .await
        };

        let terminal = finish_outcome(&turn, outcome, Some(pending.message_id.clone())).await;
        emit(terminal);
    };

    tauri::async_runtime::spawn(task);
    Ok(AgentChatAccepted { run_id })
}
```

> `turn.intent` 为空仅用于元数据；`finish_*` 不读取它。

- [ ] **Step 7: 注册**

`commands/mod.rs` 增加 `pub mod agent_task;`；`lib.rs` 的 `invoke_handler` 增加 `commands::agent_task::agent_plan_start`。

- [ ] **Step 8: 编译与测试**

Run: `cargo test -p klyro -p klyro-agent`
Expected: 全部 PASS（含更新后的 M2 测试）。

- [ ] **Step 9: 提交**

```bash
git add crates/klyro-agent/src/chat src-tauri/src/dto.rs src-tauri/src/commands src-tauri/src/lib.rs
git commit -m "feat(agent): route tasks through the shared terminal"
```

---
### Task 12: 前端类型与 IPC

**Files:**
- Modify: `src/ipc/types.ts`
- Modify: `src/ipc/commands.ts`

- [ ] **Step 1: 写失败测试（`src/ipc/commands.test.ts` 或现有测试文件内）**

```ts
import { describe, expect, it, vi } from "vitest";
import { api } from "./commands";

describe("agent task IPC", () => {
  it("passes terminalId to agent_chat", async () => {
    const invoke = vi.fn().mockResolvedValue({ runId: "r-1" });
    vi.doMock("@tauri-apps/api/core", () => ({
      invoke,
      Channel: class {
        onmessage: ((event: unknown) => void) | null = null;
      },
    }));
    await api.agentChat("s-1", "巡检", "t-1", () => {});
    expect(invoke).toHaveBeenCalledWith(
      "agent_chat",
      expect.objectContaining({ sessionId: "s-1", content: "巡检", terminalId: "t-1" }),
    );
  });
});
```

（若现有测试不方便 mock Tauri，可只断言 `AgentChatApi` 的类型签名由 `tsc` 覆盖，并跳过本测试。）

- [ ] **Step 2: 更新 types.ts**

在 Agent 区域增加：

```ts
export type AgentPlanStatus =
  | "draft"
  | "running"
  | "awaiting"
  | "deviation"
  | "paused"
  | "done"
  | "stopped";

export type AgentStepStatus =
  | "pending"
  | "running"
  | "awaiting"
  | "done"
  | "failed"
  | "skipped"
  | "interrupted";

export type AgentRiskLevel = "read" | "write" | "high";

export interface AgentPlanStep {
  id: string;
  title: string;
  command: string;
  risk: AgentRiskLevel;
  why: string;
  impact: string;
  status: AgentStepStatus;
  approvedHash: string | null;
  exitCode: number | null;
  durationMs: number;
  outputExcerpt: string;
  truncated: boolean;
}

export interface AgentPlan {
  id: string;
  version: number;
  status: AgentPlanStatus;
  title: string;
  intent: string;
  host: string;
  scope: string;
  estimate: string;
  assumptions: string[];
  steps: AgentPlanStep[];
}

export interface AgentConclusionMetric {
  label: string;
  before: string;
  after: string;
}

export interface AgentConclusion {
  badge: string;
  title: string;
  summary: string;
  findings: string[];
  recommendations: string[];
  metrics: AgentConclusionMetric[];
}
```

`AgentChatEvent` 增加：

```ts
  | {
      type: "plan";
      payload: { runId: string; sessionId: string; plan: AgentPlan };
    }
  | {
      type: "stepStarted";
      payload: {
        runId: string;
        sessionId: string;
        stepId: string;
        index: number;
        title: string;
        command: string;
        risk: AgentRiskLevel;
      };
    }
  | {
      type: "stepOutput";
      payload: {
        runId: string;
        sessionId: string;
        stepId: string;
        stream: string;
        chunk: string;
        truncated: boolean;
      };
    }
  | {
      type: "stepFinished";
      payload: {
        runId: string;
        sessionId: string;
        stepId: string;
        status: AgentStepStatus;
        exitCode: number | null;
        durationMs: number;
        output: string;
        truncated: boolean;
      };
    }
  | {
      type: "taskNotice";
      payload: { runId: string; sessionId: string; reason: string };
    }
  | {
      type: "conclusion";
      payload: {
        runId: string;
        sessionId: string;
        conclusion: AgentConclusion;
      };
    };
```

- [ ] **Step 3: 更新 commands.ts**

`AgentChatApi` 的 `agentChat` 签名改为：

```ts
agentChat(
  sessionId: string,
  content: string,
  terminalId: string | null,
  onEvent: (event: AgentChatEvent) => void,
): Promise<AgentChatAccepted>;
/** plan 模式：执行已暂存的计划，沿用同一条助手消息。 */
agentPlanStart(
  sessionId: string,
  onEvent: (event: AgentChatEvent) => void,
): Promise<AgentChatAccepted>;
```

`AppApi` 同样增加 `agentPlanStart`；`AgentChatApi` 的 `Pick` 增加 `"agentPlanStart"`。

实现：

```ts
agentChat: (sessionId, content, terminalId, onEvent) => {
  const eventChannel = new Channel<AgentChatEvent>();
  eventChannel.onmessage = onEvent;
  return call<AgentChatAccepted>("agent_chat", {
    sessionId,
    content,
    terminalId,
    onEvent: eventChannel,
  });
},
agentPlanStart: (sessionId, onEvent) => {
  const eventChannel = new Channel<AgentChatEvent>();
  eventChannel.onmessage = onEvent;
  return call<AgentChatAccepted>("agent_plan_start", {
    sessionId,
    onEvent: eventChannel,
  });
},
```

- [ ] **Step 4: 运行类型检查**

Run: `npx tsc --noEmit`
Expected: 只有后续尚未实现的 store 调用错误；Task 13 完成后归零。

- [ ] **Step 5: 提交**

```bash
git add src/ipc/types.ts src/ipc/commands.ts
git commit -m "feat(agent-ui): add task plan and conclusion IPC types"
```

---

### Task 13: AgentStore 计划状态、步骤事件与开始执行

**Files:**
- Modify: `src/agent/agent-store.ts`
- Test: `src/agent/agent-store.test.ts`（若不存在则新建）

- [ ] **Step 1: 写失败测试**

```ts
import { describe, expect, it, vi } from "vitest";
import { AgentStore } from "./agent-store";
import type { AgentChatEvent, AgentChatApi } from "../ipc/types";

function event(payload: AgentChatEvent["payload"], type: AgentChatEvent["type"]): AgentChatEvent {
  return { type, payload } as AgentChatEvent;
}

it("applies plan and step events to the streaming placeholder", () => {
  const api = { agentChat: vi.fn() } as unknown as AgentChatApi;
  const store = new AgentStore(api);
  // 通过私有状态注入的最小路径：先收到 started。
  store.applyEvent(
    event(
      {
        runId: "r-1",
        sessionId: "s-1",
        userMessage: {
          id: "u-1",
          sessionId: "s-1",
          seq: 1,
          role: "user",
          content: "巡检",
          payload: null,
          createdAt: "",
        },
      },
      "started",
    ) as AgentChatEvent,
  );
  store.applyEvent(
    event(
      {
        runId: "r-1",
        sessionId: "s-1",
        plan: {
          id: "p-1",
          version: 1,
          status: "running",
          title: "巡检",
          intent: "巡检",
          host: "h",
          scope: "",
          estimate: "",
          assumptions: [],
          steps: [
            {
              id: "s1",
              title: "磁盘",
              command: "df -h /",
              risk: "read",
              why: "",
              impact: "",
              status: "pending",
              approvedHash: null,
              exitCode: null,
              durationMs: 0,
              outputExcerpt: "",
              truncated: false,
            },
          ],
        },
      },
      "plan",
    ),
  );
  store.applyEvent(
    event(
      {
        runId: "r-1",
        sessionId: "s-1",
        stepId: "s1",
        index: 1,
        title: "磁盘",
        command: "df -h /",
        risk: "read",
      },
      "stepStarted",
    ),
  );
  const streaming = store.snapshot().streaming;
  expect(streaming?.plan?.steps[0].status).toBe("running");
});
```

（`AgentState.activeId` 需要是 `s-1`；测试可先调用 `selectSession` 的私有替代：在 `AgentStore` 构造后通过 `loadSessions` 假数据设置，或把断言改成 `applyEvent` 在 `activeId===null` 时不处理的行为。若调整成本高，改为测试 `reducePlan` 导出的纯函数。）

- [ ] **Step 2: 实现**

`AgentStreaming` 改为：

```ts
export interface AgentStreaming {
  runId: string | null;
  intent: AgentIntentKind | null;
  text: string;
  terminalId: string | null;
  plan: AgentPlan | null;
  conclusion: AgentConclusion | null;
}
```

所有创建 streaming 的地方补字段；`send` 增加 `terminalId?: string | null` 参数：

```ts
async send(content: string, terminalId: string | null = null): Promise<boolean> {
  // ...
  streaming: { runId: null, intent: null, text: "", terminalId, plan: null, conclusion: null },
  // ...
  const accepted = await this.api.agentChat(sessionId, text, terminalId, (event) =>
    this.applyEvent(event),
  );
}
```

新增 `startPlan`：

```ts
async startPlan(terminalId: string | null): Promise<boolean> {
  const sessionId = this.state.activeId;
  if (!sessionId || this.isBusy()) {
    return false;
  }
  const draft = [...this.state.messages]
    .reverse()
    .find((message) => {
      if (message.role !== "assistant") return false;
      return messagePayload(message)?.status === "draft";
    });
  const plan = draft ? asPlan(messagePayload(draft)?.plan) : null;
  if (!draft || !plan) {
    this.patch({ error: { kind: "not_found", message: "没有待执行的计划" } });
    return false;
  }
  this.patch({
    status: "sending",
    streaming: {
      runId: null,
      intent: "task",
      text: "",
      terminalId,
      plan,
      conclusion: null,
    },
    error: null,
  });
  try {
    const accepted = await this.api.agentPlanStart(sessionId, (event) =>
      this.applyEvent(event),
    );
    const streaming = this.state.streaming;
    if (streaming && streaming.runId === null) {
      this.patch({ streaming: { ...streaming, runId: accepted.runId } });
    }
    return true;
  } catch (error) {
    const mapped = toIpcError(error);
    this.patch({
      status: "ready",
      streaming: null,
      error: { kind: mapped.code, message: mapped.message },
    });
    return false;
  }
}
```

> `terminalId` 在 plan 模式由 `agent_plan_start` 使用后端暂存的终端；前端无需再传。

`applyEvent` 增加分支（放在 `delta` 之后）：

```ts
case "plan": {
  const payload = event.payload;
  const streaming = this.state.streaming;
  if (!streaming || !sameRun(streaming, payload.runId)) return;
  this.patch({ streaming: { ...streaming, plan: payload.plan } });
  return;
}
case "stepStarted": {
  const payload = event.payload;
  const streaming = this.state.streaming;
  if (!streaming || !sameRun(streaming, payload.runId) || !streaming.plan) return;
  this.patch({
    streaming: {
      ...streaming,
      plan: updateStep(streaming.plan, payload.stepId, {
        status: "running",
      }),
    },
  });
  return;
}
case "stepOutput": {
  const payload = event.payload;
  const streaming = this.state.streaming;
  if (!streaming || !sameRun(streaming, payload.runId) || !streaming.plan) return;
  const step = streaming.plan.steps.find((item) => item.id === payload.stepId);
  if (!step) return;
  const next = (step.outputExcerpt + payload.chunk).slice(-64 * 1024);
  this.patch({
    streaming: {
      ...streaming,
      plan: updateStep(streaming.plan, payload.stepId, {
        outputExcerpt: next,
        truncated: step.truncated || payload.truncated,
      }),
    },
  });
  return;
}
case "stepFinished": {
  const payload = event.payload;
  const streaming = this.state.streaming;
  if (!streaming || !sameRun(streaming, payload.runId) || !streaming.plan) return;
  this.patch({
    streaming: {
      ...streaming,
      plan: updateStep(streaming.plan, payload.stepId, {
        status: payload.status,
        exitCode: payload.exitCode,
        durationMs: payload.durationMs,
        outputExcerpt: payload.output,
        truncated: payload.truncated,
      }),
    },
  });
  return;
}
case "taskNotice": {
  const payload = event.payload;
  this.patch({ error: { kind: "task_notice", message: payload.reason } });
  return;
}
case "conclusion": {
  const payload = event.payload;
  const streaming = this.state.streaming;
  if (!streaming || !sameRun(streaming, payload.runId)) return;
  this.patch({ streaming: { ...streaming, conclusion: payload.conclusion } });
  return;
}
```

辅助纯函数与类型导入：

```ts
import type {
  AgentChatEvent,
  AgentConclusion,
  AgentIntentKind,
  AgentMessage,
  AgentMode,
  AgentPlan,
  AgentPlanStep,
  AgentSession,
} from "../ipc/types";

function updateStep(
  plan: AgentPlan,
  stepId: string,
  patch: Partial<AgentPlanStep>,
): AgentPlan {
  return {
    ...plan,
    steps: plan.steps.map((step) =>
      step.id === stepId ? { ...step, ...patch } : step,
    ),
  };
}

function messagePayload(message: AgentMessage): Record<string, unknown> | null {
  if (!message.payload) return null;
  try {
    const parsed: unknown = JSON.parse(message.payload);
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function asPlan(value: unknown): AgentPlan | null {
  return typeof value === "object" && value !== null
    ? (value as AgentPlan)
    : null;
}
```

把 `appendUnique` 改为按 id 替换：

```ts
function upsertMessage(messages: AgentMessage[], message: AgentMessage): AgentMessage[] {
  const index = messages.findIndex((item) => item.id === message.id);
  if (index === -1) {
    return [...messages, message];
  }
  return messages.map((item, current) =>
    current === index ? message : item,
  );
}
```

所有 `appendUnique(...)` 调用替换为 `upsertMessage(...)`。

同时给 `done` 与 `stopped` 分支的 `patch` 增加 `error: null`，避免 `taskNotice` 的错误提示在终止事件后残留：

```ts
this.patch({
  messages: /* upsertMessage / 现有逻辑 */,
  status: "ready",
  streaming: null,
  error: null,
});
```

- [ ] **Step 3: 运行测试**

Run: `npm run test -- src/agent/agent-store.test.ts`
Expected: PASS。

- [ ] **Step 4: 提交**

```bash
git add src/agent/agent-store.ts src/agent/agent-store.test.ts
git commit -m "feat(agent-ui): track plans and steps in the store"
```

---

### Task 14: 计划卡、结论卡与样式

**Files:**
- Modify: `src/agent/agent-panel.ts`
- Modify: `src/styles/views/agent.css`

- [ ] **Step 1: 实现计划卡/结论卡**

在 `agent-panel.ts` 增加类型导入与渲染函数（放在 `markdownText` 之后）：

```ts
import type {
  AgentConclusion,
  AgentPlan,
  AgentPlanStatus,
  AgentPlanStep,
  AgentRiskLevel,
} from "../ipc/types";

const PLAN_STATUS_LABELS: Record<AgentPlanStatus, string> = {
  draft: "草稿",
  running: "执行中",
  awaiting: "等待确认",
  deviation: "偏差",
  paused: "已暂停",
  done: "已完成",
  stopped: "已停止",
};

function riskLabel(risk: AgentRiskLevel): string {
  return risk === "read" ? "只读" : risk === "write" ? "写入" : "高风险";
}

function planCard(plan: AgentPlan, busy: boolean): HTMLElement {
  const total = plan.steps.length;
  const done = plan.steps.filter((step) => step.status === "done").length;
  const card = el("div", "qs-agent-plan");
  card.append(
    el("div", "qs-agent-plan-head", [
      el("span", "qs-agent-plan-badge", ["LIVE PLAN"]),
      el("span", "qs-agent-plan-version", [`v${plan.version}`]),
      el("span", "qs-agent-plan-status", [
        PLAN_STATUS_LABELS[plan.status] ?? plan.status,
      ]),
      el("span", "qs-agent-plan-progress", [`${done}/${total}`]),
    ]),
  );
  card.append(el("h3", "qs-agent-plan-title", [plan.title]));
  const meta = [plan.host, plan.scope, plan.estimate]
    .filter((item) => item.trim().length > 0)
    .join(" · ");
  if (meta) {
    card.append(el("p", "qs-agent-plan-meta", [meta]));
  }
  const bar = el("div", "qs-agent-plan-bar", [
    el("i", "qs-agent-plan-bar-fill"),
  ]);
  (bar.firstElementChild as HTMLElement).style.width = `${
    total === 0 ? 0 : Math.round((done / total) * 100)
  }%`;
  card.append(bar);

  const list = el("ol", "qs-agent-plan-steps");
  for (const step of plan.steps) {
    list.append(planStepNode(step));
  }
  card.append(list);

  if (plan.status === "draft" && !busy) {
    const start = el("button", "qs-agent-plan-start", ["开始执行"]);
    start.type = "button";
    start.addEventListener("click", () => {
      void store.startPlan(options.currentSession()?.terminalId ?? null);
    });
    const redo = el("button", "qs-agent-plan-redo", ["重新描述"]);
    redo.type = "button";
    redo.addEventListener("click", () => {
      textarea.focus();
    });
    card.append(el("div", "qs-agent-plan-foot", [start, redo]));
  }
  return card;
}

function planStepNode(step: AgentPlanStep): HTMLElement {
  const item = el("li", `qs-agent-plan-step is-${step.status}`);
  item.append(el("span", "qs-agent-plan-step-dot"));
  const main = el("div", "qs-agent-plan-step-main", [
    el("div", "qs-agent-plan-step-title", [step.title]),
    el("code", "qs-agent-plan-cmd", [step.command]),
  ]);
  if (step.outputExcerpt) {
    const details = el("details", "qs-agent-plan-output");
    details.append(
      el("summary", "", [step.truncated ? "输出（已截断）" : "查看输出"]),
    );
    details.append(el("pre", "", [step.outputExcerpt]));
    main.append(details);
  }
  item.append(
    main,
    el("span", `qs-agent-risk is-${step.risk}`, [riskLabel(step.risk)]),
  );
  return item;
}

function conclusionCard(conclusion: AgentConclusion): HTMLElement {
  const card = el("div", "qs-agent-conclusion");
  card.append(
    el("div", "qs-agent-conclusion-head", [
      el("span", "qs-agent-conclusion-badge", [conclusion.badge]),
      el("h3", "qs-agent-conclusion-title", [conclusion.title]),
    ]),
    el("p", "qs-agent-conclusion-summary", [conclusion.summary]),
  );
  if (conclusion.findings.length > 0) {
    const list = el("ul", "qs-agent-conclusion-list");
    for (const item of conclusion.findings) {
      list.append(el("li", "", [item]));
    }
    card.append(el("h4", "", ["发现"]), list);
  }
  if (conclusion.recommendations.length > 0) {
    const list = el("ul", "qs-agent-conclusion-list");
    for (const item of conclusion.recommendations) {
      list.append(el("li", "", [item]));
    }
    card.append(el("h4", "", ["建议"]), list);
  }
  if (conclusion.metrics.length > 0) {
    const grid = el("div", "qs-agent-conclusion-metrics");
    for (const metric of conclusion.metrics) {
      grid.append(
        el("div", "qs-agent-conclusion-metric", [
          el("span", "", [metric.label]),
          el("strong", "", [`${metric.before} → ${metric.after}`]),
        ]),
      );
    }
    card.append(grid);
  }
  return card;
}
```

`messageNode` 与 `streamingNode` 改为：

```ts
function messageNode(message: AgentMessage, busy: boolean): HTMLElement {
  // 用户消息分支不变
  const payload = parsePayload(message);
  const bubble = el("div", "qs-agent-bubble", [markdownText(message.content)]);
  const plan = asPlan(payload?.plan);
  if (plan) {
    bubble.append(planCard(plan, busy));
  }
  const conclusion = asConclusion(payload?.conclusion);
  if (conclusion) {
    bubble.append(conclusionCard(conclusion));
  }
  if (meta) {
    bubble.append(el("span", `qs-agent-meta ${meta.tone}`, [meta.text]));
  }
  // ...
}

function streamingNode(streaming: AgentStreaming, busy: boolean): HTMLElement {
  const bubble = el("div", "qs-agent-bubble");
  if (streaming.text) {
    bubble.append(markdownText(streaming.text));
  } else if (!streaming.plan) {
    bubble.classList.add("is-typing");
    for (let index = 0; index < 3; index += 1) {
      bubble.append(el("span", "qs-agent-typing-dot"));
    }
  }
  if (streaming.plan) {
    bubble.append(planCard(streaming.plan, busy));
  }
  if (streaming.conclusion) {
    bubble.append(conclusionCard(streaming.conclusion));
  }
  return el("div", "qs-agent-msg is-assistant", [
    el("div", "qs-agent-avatar", [icon("i-star")]),
    bubble,
  ]);
}

function asPlan(value: unknown): AgentPlan | null {
  return typeof value === "object" && value !== null
    ? (value as AgentPlan)
    : null;
}

function asConclusion(value: unknown): AgentConclusion | null {
  return typeof value === "object" && value !== null
    ? (value as AgentConclusion)
    : null;
}
```

调用点：`thread.append(messageNode(message, busy));` 与 `thread.append(streamingNode(state.streaming, busy));`。

`renderComposer` 增加运行提示：

```ts
const taskRunning = busy && state.streaming?.intent === "task";
modeNote.textContent = taskRunning
  ? "Agent 正在执行，终端输入已暂停"
  : mode.note;
```

`AgentPanelView` 增加 `stop(): void`，实现 `stop: () => void store.stop()`（在返回对象中）。

- [ ] **Step 2: 增加样式（agent.css 末尾，`@layer views` 内）**

```css
  .qs-agent-plan,
  .qs-agent-conclusion {
    margin-top: var(--qs-space-2);
    border: 1px solid var(--qs-color-border);
    border-radius: var(--qs-radius-md);
    background: var(--qs-color-surface);
    overflow: hidden;
    font-size: var(--qs-fs-sm);
  }

  .qs-agent-plan-head,
  .qs-agent-conclusion-head {
    display: flex;
    align-items: center;
    gap: var(--qs-space-2);
    padding: var(--qs-space-2) var(--qs-space-3);
    border-bottom: 1px solid var(--qs-color-border);
    background: var(--qs-color-bg-elevated);
  }

  .qs-agent-plan-badge,
  .qs-agent-conclusion-badge {
    padding: 0 var(--qs-space-2);
    border-radius: var(--qs-radius-sm);
    background: var(--qs-color-accent-soft);
    color: var(--qs-color-accent);
    font-size: var(--qs-fs-xs);
    letter-spacing: 0.08em;
  }

  .qs-agent-plan-version,
  .qs-agent-plan-progress,
  .qs-agent-plan-status {
    color: var(--qs-color-text-faint);
    font-size: var(--qs-fs-xs);
  }

  .qs-agent-plan-progress {
    margin-left: auto;
  }

  .qs-agent-plan-title,
  .qs-agent-conclusion-title {
    margin: 0;
    padding: var(--qs-space-2) var(--qs-space-3) 0;
    font-size: var(--qs-fs-md);
  }

  .qs-agent-plan-meta,
  .qs-agent-conclusion-summary {
    margin: 0;
    padding: var(--qs-space-1) var(--qs-space-3);
    color: var(--qs-color-text-faint);
  }

  .qs-agent-plan-bar {
    height: 4px;
    margin: var(--qs-space-2) var(--qs-space-3);
    border-radius: 999px;
    background: var(--qs-color-border);
    overflow: hidden;
  }

  .qs-agent-plan-bar-fill {
    display: block;
    height: 100%;
    background: var(--qs-color-accent);
    transition: width var(--qs-t-fast);
  }

  .qs-agent-plan-steps {
    margin: 0;
    padding: 0 var(--qs-space-3) var(--qs-space-2);
    list-style: none;
  }

  .qs-agent-plan-step {
    display: flex;
    gap: var(--qs-space-2);
    align-items: flex-start;
    padding: var(--qs-space-2) 0;
    border-top: 1px solid var(--qs-color-border);
  }

  .qs-agent-plan-step-dot {
    width: 8px;
    height: 8px;
    margin-top: 6px;
    border-radius: 50%;
    background: var(--qs-color-text-faint);
    flex: 0 0 auto;
  }

  .qs-agent-plan-step.is-running .qs-agent-plan-step-dot {
    background: var(--qs-color-accent);
  }

  .qs-agent-plan-step.is-done .qs-agent-plan-step-dot {
    background: var(--qs-color-success);
  }

  .qs-agent-plan-step.is-failed .qs-agent-plan-step-dot,
  .qs-agent-plan-step.is-interrupted .qs-agent-plan-step-dot {
    background: var(--qs-color-danger);
  }

  .qs-agent-plan-step-main {
    display: grid;
    gap: var(--qs-space-1);
    min-width: 0;
    flex: 1;
  }

  .qs-agent-plan-step-title {
    color: var(--qs-color-text);
  }

  .qs-agent-plan-cmd {
    display: block;
    padding: var(--qs-space-1) var(--qs-space-2);
    border-radius: var(--qs-radius-sm);
    background: var(--qs-color-bg-elevated);
    color: var(--qs-color-text-faint);
    font-family: var(--qs-font-mono);
    font-size: var(--qs-fs-xs);
    overflow-x: auto;
    white-space: pre-wrap;
    word-break: break-all;
  }

  .qs-agent-plan-output summary {
    cursor: pointer;
    color: var(--qs-color-accent);
    font-size: var(--qs-fs-xs);
  }

  .qs-agent-plan-output pre {
    max-height: 180px;
    margin: var(--qs-space-1) 0 0;
    overflow: auto;
    white-space: pre-wrap;
    word-break: break-all;
    color: var(--qs-color-text-faint);
    font-size: var(--qs-fs-xs);
  }

  .qs-agent-risk {
    flex: 0 0 auto;
    padding: 0 var(--qs-space-2);
    border-radius: var(--qs-radius-sm);
    border: 1px solid var(--qs-color-border);
    color: var(--qs-color-text-faint);
    font-size: var(--qs-fs-xs);
  }

  .qs-agent-plan-foot {
    display: flex;
    gap: var(--qs-space-2);
    padding: var(--qs-space-2) var(--qs-space-3);
    border-top: 1px solid var(--qs-color-border);
  }

  .qs-agent-plan-start,
  .qs-agent-plan-redo {
    padding: var(--qs-space-1) var(--qs-space-3);
    border-radius: var(--qs-radius-sm);
    border: 1px solid var(--qs-color-border);
    background: transparent;
    color: var(--qs-color-text);
    cursor: pointer;
  }

  .qs-agent-plan-start {
    border-color: var(--qs-color-accent-border);
    background: var(--qs-color-accent-soft);
    color: var(--qs-color-accent);
  }

  .qs-agent-conclusion-head h3 {
    margin: 0;
    font-size: var(--qs-fs-md);
  }

  .qs-agent-conclusion-list {
    margin: var(--qs-space-1) 0 0;
    padding-left: var(--qs-space-4);
    color: var(--qs-color-text-faint);
  }

  .qs-agent-conclusion h4 {
    margin: var(--qs-space-2) var(--qs-space-3) 0;
    font-size: var(--qs-fs-xs);
    color: var(--qs-color-text-faint);
  }

  .qs-agent-conclusion-metrics {
    display: grid;
    gap: var(--qs-space-1);
    padding: var(--qs-space-2) var(--qs-space-3) var(--qs-space-3);
  }

  .qs-agent-conclusion-metric {
    display: flex;
    justify-content: space-between;
    color: var(--qs-color-text-faint);
  }
```

> 若 `--qs-font-mono`、`--qs-fs-xs`、`--qs-color-success`、`--qs-color-bg`、`--qs-color-accent-border` 在主题中不存在，改用 `agent.css` 已使用的同名 token；`npm run check:styles` 会给出未定义变量。

- [ ] **Step 3: 运行样式检查与构建**

Run: `npm run check:styles`
Run: `npx tsc --noEmit`
Expected: PASS。

- [ ] **Step 4: 提交**

```bash
git add src/agent/agent-panel.ts src/styles/views/agent.css
git commit -m "feat(agent-ui): render plan and conclusion cards"
```

---

### Task 15: 终端锁、锁条与当前 terminalId 接线

**Files:**
- Modify: `src/terminal/terminal-session.ts`
- Modify: `src/workspace/workspace.ts`
- Modify: `src/main.ts`
- Modify: `src/styles/views/agent.css`（锁条）

- [ ] **Step 1: TerminalController 忽略 busy 并支持锁**

在 `TerminalController` 增加：

```ts
private readonly agentLocked = new Set<string>();

/** Agent 运行时由外壳调用；锁定后不再向该 terminal 发送键盘输入。 */
setAgentLock(terminalId: string, locked: boolean): void {
  if (locked) {
    this.agentLocked.add(terminalId);
  } else {
    this.agentLocked.delete(terminalId);
  }
}
```

`write` 开头增加：

```ts
if (tab.terminalId && this.agentLocked.has(tab.terminalId)) {
  return;
}
```

`handleWriteError` 开头增加：

```ts
if (toIpcError(error).code === "busy") {
  return;
}
```

- [ ] **Step 2: WorkspaceView 锁条**

`WorkspaceViewOptions` 增加：

```ts
/** 用户点击锁条上的「停止」时调用。 */
onStopAgent?: () => void;
```

`WorkspaceView` 增加字段：

```ts
private readonly agentLocks = new Map<string, HTMLElement>();
```

新增公开方法：

```ts
/** 在绑定终端上方显示 Agent 锁条；其他标签隐藏。 */
setAgentLock(terminalId: string | null, locked: boolean, title: string): void {
  for (const tab of this.workspaceStore.snapshot().tabs) {
    const column = this.terminalColumns.get(tab.id);
    if (!column) {
      continue;
    }
    let bar = this.agentLocks.get(tab.id);
    if (!bar) {
      const stop = el("button", "qs-agent-lock-stop", ["停止"]);
      stop.type = "button";
      stop.addEventListener("click", () => this.options.onStopAgent?.());
      bar = el("div", "qs-agent-lock", [
        el("span", "qs-agent-lock-dot"),
        el("span", "qs-agent-lock-text"),
        stop,
      ]);
      column.prepend(bar);
      this.agentLocks.set(tab.id, bar);
    }
    const visible = locked && tab.terminalId === terminalId;
    bar.hidden = !visible;
    if (visible) {
      const text = bar.querySelector(".qs-agent-lock-text");
      if (text instanceof HTMLElement) {
        text.textContent = `Agent 正在执行「${title}」，终端输入已暂停`;
      }
    }
  }
}
```

在 `updateTabs` 的移除分支（`this.terminalColumns.delete(id)` 附近）增加 `this.agentLocks.delete(id);`。

- [ ] **Step 3: main.ts 接线**

`currentSession` 返回值增加 `terminalId`：

```ts
return tab
  ? {
      sessionId: tab.sessionId,
      title: tab.title,
      terminalId: tab.terminalId,
    }
  : null;
```

`AgentPanelContext` 增加 `terminalId: string | null`。

`AgentPanelOptions` 增加：

```ts
/** Agent 运行状态变化；用于锁定终端与显示锁条。 */
onTaskStateChange?: (state: {
  running: boolean;
  terminalId: string | null;
  title: string;
} | null) => void;
```

`agent-panel.ts` 的 `render()` 末尾增加（用 `let lastTaskLock = ""` 记录）：

```ts
const taskRunning = isBusy(state) && state.streaming?.intent === "task";
const lockKey = taskRunning
  ? `${state.streaming?.terminalId ?? ""}|${active?.title ?? ""}`
  : "";
if (lockKey !== lastTaskLock) {
  lastTaskLock = lockKey;
  options.onTaskStateChange?.(
    taskRunning
      ? {
          running: true,
          terminalId: state.streaming?.terminalId ?? null,
          title: active?.title ?? "任务",
        }
      : null,
  );
}
```

`main.ts`：

```ts
let workspaceView: ReturnType<typeof createWorkspaceView> | null = null;
const agentPanel = createAgentPanel({
  // ...
  onTaskStateChange: (lock) => {
    workspaceView?.setAgentLock(
      lock?.terminalId ?? null,
      lock?.running ?? false,
      lock?.title ?? "",
    );
    if (lock?.terminalId) {
      controller?.setAgentLock(lock.terminalId, lock.running);
    }
  },
});
workspaceView = createWorkspaceView(workspaceStore, store, {
  // ...
  onStopAgent: () => agentPanel.stop(),
});
```

> `controller` 在 `agentPanel` 创建时可能仍为 null；运行状态变化发生在用户操作之后，此时 controller 已赋值。

`submit` 调用 `store.send(text, options.currentSession()?.terminalId ?? null)`。

- [ ] **Step 4: 锁条样式**

```css
  .qs-agent-lock {
    display: flex;
    align-items: center;
    gap: var(--qs-space-2);
    padding: var(--qs-space-1) var(--qs-space-3);
    border-bottom: 1px solid var(--qs-color-warning);
    background: var(--qs-color-warning-soft);
    color: var(--qs-color-warning);
    font-size: var(--qs-fs-xs);
  }

  .qs-agent-lock[hidden] {
    display: none;
  }

  .qs-agent-lock-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--qs-color-warning);
  }

  .qs-agent-lock-text {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .qs-agent-lock-stop {
    padding: 0 var(--qs-space-2);
    border: 1px solid var(--qs-color-warning);
    border-radius: var(--qs-radius-sm);
    background: transparent;
    color: inherit;
    cursor: pointer;
  }
```

- [ ] **Step 5: 运行前端测试与类型检查**

Run: `npm run test`
Run: `npx tsc --noEmit`
Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add src/terminal/terminal-session.ts src/workspace/workspace.ts src/main.ts src/agent/agent-panel.ts src/styles/views/agent.css
git commit -m "feat(agent-ui): lock terminal input during task runs"
```

---

### Task 16: 全量门禁与文档回写

**Files:**
- Modify: `docs/ROADMAP.md`
- Modify: `docs/superpowers/specs/2026-12-01-v2-agent-program-design.md`
- Modify: `docs/ARCHITECTURE.md`

- [ ] **Step 1: 运行后端门禁**

```bash
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test -p klyro-agent
cargo test -p klyro-store
cargo test -p klyro
```

Expected: 全部通过。若 clippy 报无用 import 或未使用字段，按提示删除，不得 `#[allow]` 掩盖。

- [ ] **Step 2: 运行前端门禁**

```bash
npm run check:styles
npm run test
npx tsc --noEmit
npm run build
```

Expected: 全部通过。

- [ ] **Step 3: 手工验收（必须实际执行并记录结果）**

在真实终端中逐项验证，记录到 ROADMAP 的验收注记：

1. `auto` 模式输入「做一次只读巡检」：终端可见探测命令、计划命令、输出与提示符；计划卡实时更新；结束出现结论卡。
2. `plan` 模式：生成计划后停在草稿；终端输入未被锁；点「开始执行」后开始执行并锁输入；结束后解锁。
3. 输入「重启 nginx」：整份拒绝，终端不出现该命令。
4. 运行中点停止：终端立即收到 Ctrl+C，计划卡显示已停止，输入解锁。
5. 关闭终端后再点「开始执行」：提示终端已关闭，不执行。
6. 运行中键入终端：无字符发送，锁条显示「终端输入已暂停」。
7. `flow` 模式输入任务：提示未开放，不执行。

- [ ] **Step 4: 文档回写**

- `docs/ROADMAP.md` 的 V2-M3：标记完成，写明日期、实际交付项、以及「终端共享执行」偏差；手工验收逐项记录「实测通过」或未验证原因，不得写未实测的「通过」。
- `docs/superpowers/specs/2026-12-01-v2-agent-program-design.md`：在偏差/实施记录中补充：M3 使用当前终端 PTY、marker 包装用 printf 占位符避免回显冲突、plan 模式复用同一助手消息、运行锁由后端 `terminal_write` 返回 `busy` 强制。
- `docs/ARCHITECTURE.md`：增加 M3 数据流一行图（AgentPanel → agent_chat / agent_plan_start → AgentTaskManager → TerminalCommandRunner → TerminalManager tap → PTY）。

- [ ] **Step 5: 提交**

```bash
git add docs/ROADMAP.md docs/superpowers/specs/2026-12-01-v2-agent-program-design.md docs/ARCHITECTURE.md
git commit -m "docs: record V2-M3 implementation and deviations"
```

---

## 自检清单（写完计划后逐项核对）

- [x] 设计文档 §4 范围：auto/plan、拒绝、落库、锁、结论、截断均有任务覆盖。
- [x] 设计文档 §5 不变量：I1–I11 均在 Task 8/9/11 有实现或断言。
- [x] 设计文档 §8 敏感路径：Task 1 实现，Task 2/3 双重校验。
- [x] 设计文档 §9 事件协议：Task 11 DTO 与映射完整。
- [x] 设计文档 §10 前端：Task 12–15 覆盖类型、Store、卡片、锁条。
- [x] 设计文档 §11 落库：Task 11 `persist` 覆盖 probe/plan/step/run/conclusion。
- [ ] 未覆盖：M4 审批、M5 回放、M6 flow（明确排除）。
- [ ] 需执行时确认：`docs/ARCHITECTURE.md` 现有章节结构；若找不到合适插入点，追加「Agent 任务执行」小节。

## 执行顺序提示

1. 先做 Task 5（redact），再做 Task 3（runtime 引用它）。
2. Task 11 依赖 Task 6、7、8、9、10 全部完成。
3. Task 15 依赖 Task 13 的 `AgentStreaming.terminalId` 与 `stop()`。

## 交付判定

- 后端：只读任务能在当前终端可见执行，写入整份拒绝，事件与终态落库恰好一次。
- 前端：计划卡、结论卡、开始执行、停止、锁条可用；刷新后从消息 payload 恢复计划与结论。
- 门禁：Task 16 的所有命令通过，且手工验收 7 项有实测记录。




