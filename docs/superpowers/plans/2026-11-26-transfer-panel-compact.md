# 传输面板紧凑化 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让传输面板每个任务只有一条进度条，文件行优先显示文件名，窄栏下不再横向滚动或隐藏名字。

**Architecture:** `TransferPanel.renderTask` 去掉重复的状态文字，只在速度 > 0 时渲染速度；`renderFile` 从 8 列网格改为「图标 + 名称/详情 + 状态 + 取消」4 列，文件进度用第二行文字表达。`sftp.css` 同步改为 4 列网格并禁止横向滚动，删除文件进度条样式。

**Tech Stack:** TypeScript、原生 DOM、CSS（语义 token）、Vitest + jsdom。

**Spec:** `docs/superpowers/specs/2026-11-26-transfer-panel-compact-design.md`

## Global Constraints

- 中文 UI 文案；样式只用语义 token；不得修改 `prototype/`。
- 不改变传输引擎、队列、取消、preflight 或事件协议。
- 每个任务只保留一条 `<progress>`（`.qs-transfer-task-progress`）；文件行不再有进度条。
- 文件行网格固定为 `12px minmax(0, 1fr) auto 18px`；传输面板 body 只允许纵向滚动。
- 取消单文件、取消任务、清除、折叠、隐藏行为保持不变。
- 既有前端 423 项测试、`tsc`、样式检查、构建、Rust 测试保持通过。

## Review Focus

- 单文件任务只出现一条进度条，不再同时显示任务条和文件条。
- 300px 与 216px 宽度下文件名可见、无横向滚动条；次要文字可省略。
- 完成/跳过/失败的文件仍能看到原因或目标路径。
- 活动文件的百分比/大小/速度随事件更新；完成后不残留速度。
- 任务状态只出现一次；取消中的文件仍显示“取消中…”。

---

### Task 1: 紧凑文件行、单任务进度与窄栏样式

**Files:**
- Modify: `src/sftp/transfer-panel.ts`
- Modify: `src/styles/views/sftp.css`
- Modify: `src/sftp/transfer-panel.test.ts`
- Modify: `docs/ROADMAP.md`

**Interfaces:**
- Consumes: `formatBytes(size: number): string`, `formatSpeed(bytesPerSecond: number): string` (private), `filePercent`, `taskPercent`, `taskTransferred`, `TransferFile`, `TransferTask` from `transfer-store.ts`.
- Produces: no new exports; DOM contract changes:
  - `.qs-transfer-file` grid: `12px minmax(0, 1fr) auto 18px`
  - `.qs-transfer-file-main` contains `.qs-transfer-file-name` and `.qs-transfer-file-detail`
  - file rows contain no `<progress>`; only `.qs-transfer-task-progress` remains
  - `.qs-transfer-task-state` is removed; `.qs-transfer-task-status` appears once per task

- [ ] **Step 1: Update the failing render tests**

In `src/sftp/transfer-panel.test.ts`, add the CSS read at the top:

```ts
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const sftpCss = readFileSync(
  resolve(process.cwd(), "src/styles/views/sftp.css"),
  "utf8",
);
```

In the first test (`stays hidden while idle and renders progress, targets and speed once events arrive`), replace the final three assertions with:

```ts
expect(row.textContent).toContain("a.txt");
expect(row.textContent).toContain("50%");
expect(row.textContent).toContain("1000 B");
expect(row.textContent).toContain("2.0 KB/s");
expect(row.title).toContain("/home/qs/a.txt");
expect(row.querySelector("progress")).toBeNull();
const taskBar = panel.element.querySelector<HTMLProgressElement>(
  ".qs-transfer-task-progress",
)!;
expect(taskBar.value).toBe(50);
```

Add a new test after it:

```ts
it("shows one task bar and a target/reason detail line for finished files", () => {
  const store = new TransferStore(transferApi());
  const panel = new TransferPanel({ store });
  document.body.append(panel.element);

  store.applyEvent(queued);
  store.applyEvent(startEvent());
  store.applyEvent(fileStarted());
  store.applyEvent({ type: "fileDone", payload: { taskId: "task-1", fileId: "f1" } });
  store.applyEvent({
    type: "taskDone",
    payload: { taskId: "task-1", files: 1, skipped: 0, failed: 0 },
  });

  const task = panel.element.querySelector<HTMLElement>(".qs-transfer-task")!;
  expect(task.querySelectorAll(".qs-transfer-task-progress")).toHaveLength(1);
  expect(task.querySelector<HTMLProgressElement>(".qs-transfer-task-progress")!.value).toBe(100);
  expect(task.querySelectorAll(".qs-transfer-task-status")).toHaveLength(1);
  expect(task.querySelector(".qs-transfer-task-state")).toBeNull();
  expect(task.querySelector(".qs-transfer-task-speed")).toBeNull();

  const row = task.querySelector<HTMLElement>(".qs-transfer-file")!;
  expect(row.querySelector("progress")).toBeNull();
  expect(row.textContent).toContain("/home/qs/a.txt");
});
```

Add the CSS regression test:

```ts
it("keeps file rows name-first without horizontal scrolling", () => {
  const fileRule = /\.qs-transfer-file\s*\{([^}]*)\}/.exec(sftpCss)?.[1] ?? "";
  expect(fileRule).toContain("12px minmax(0, 1fr) auto 18px");
  const bodyRule =
    /\.qs-sftp-transfers-body\s*\{([^}]*)\}/.exec(sftpCss)?.[1] ?? "";
  expect(bodyRule).toContain("overflow-x: hidden");
  expect(sftpCss).not.toContain(".qs-transfer-file-progress");
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/sftp/transfer-panel.test.ts`
Expected: FAIL — file rows still have a `<progress>`, `.qs-transfer-file` uses 8 columns, and the CSS regression assertions fail.

- [ ] **Step 3: Implement `renderTask` and `renderFile`**

In `renderTask`, the head ends with the cancel button only when active; remove the inactive status span:

```ts
    const head = el("div", "qs-transfer-task-head", [
      el("span", "qs-transfer-task-icon", [
        icon(task.direction === "upload" ? "i-upload" : "i-download"),
      ]),
      el("span", "qs-transfer-task-title", [
        task.direction === "upload" ? "上传" : "下载",
      ]),
      el("span", "qs-transfer-task-count", [
        `${completed}/${total} · ${percent}%`,
      ]),
      el("span", "qs-transfer-task-size", [
        `${formatBytes(taskTransferred(task))} / ${formatBytes(task.totalBytes)}`,
      ]),
      ...(active ? [cancel] : []),
    ]);
```

In the task meta, append the speed only when `taskSpeed(task) > 0`:

```ts
    const speed = taskSpeed(task);
    const meta = el("div", "qs-transfer-task-meta", [
      progressBar(percent, "qs-transfer-task-progress"),
      el("span", `qs-transfer-task-status is-${task.status}`, [
        TASK_STATUS_LABEL[task.status],
      ]),
      ...(speed > 0
        ? [el("span", "qs-transfer-task-speed", [formatSpeed(speed)])]
        : []),
    ]);
```

In `renderFile`, build a single detail line and a 4-child row:

```ts
    const detail =
      file.cancelRequested && active
        ? "取消中…"
        : active
          ? hasSize
            ? [
                `${percent}%`,
                `${formatBytes(file.transferred)} / ${formatBytes(file.size)}`,
                ...(file.bytesPerSecond > 0
                  ? [formatSpeed(file.bytesPerSecond)]
                  : []),
              ].join(" · ")
            : (file.reason ?? file.message ?? FILE_STATUS_LABEL[file.status])
          : (file.reason ??
            file.message ??
            location ??
            FILE_STATUS_LABEL[file.status]);

    const main = [
      el("span", "qs-transfer-file-name", [file.name]),
      el("span", "qs-transfer-file-detail", [detail]),
    ];

    const row = el("div", `qs-transfer-file is-${file.status}`, [
      el("span", "qs-transfer-file-icon", [icon("i-file")]),
      el("div", "qs-transfer-file-main", main),
      el("span", `qs-transfer-file-status is-${file.status}`, [
        FILE_STATUS_LABEL[file.status],
      ]),
      active ? cancel : el("span", "qs-transfer-file-action"),
    ]);
```

The status column always uses `FILE_STATUS_LABEL[file.status]`; the detail line carries the reason/path. Keep `row.title = location || file.name`.

- [ ] **Step 4: Update the CSS**

In `src/styles/views/sftp.css`:

1. `.qs-transfer-file` grid:

```css
  .qs-transfer-file {
    display: grid;
    grid-template-columns: 12px minmax(0, 1fr) auto 18px;
    align-items: center;
    gap: var(--qs-space-1);
    min-height: 20px;
    padding: 1px var(--qs-space-1);
    border-radius: var(--qs-radius-xs);
  }
```

2. Replace the `.qs-transfer-file-percent, .qs-transfer-file-size, .qs-transfer-file-speed` rule with:

```css
  .qs-transfer-file-detail {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--qs-color-text-faint);
    font-family: var(--qs-font-mono);
    font-size: var(--qs-fs-xs);
  }
```

3. Add to `.qs-transfer-file-status`:

```css
    max-width: 72px;
    justify-self: end;
```

4. Set `.qs-sftp-transfers-body` `overflow-y: auto;` and `overflow-x: hidden;` instead of `overflow: auto`.

5. Remove `.qs-transfer-file-progress` from the progress-bar selectors and delete the `.qs-transfer-file-progress.is-empty` rule. Keep `.qs-transfer-task-progress` styles.

6. Remove the now-unused `.qs-transfer-task-state` rule.

7. Add `min-width: 0; overflow: hidden; text-overflow: ellipsis;` to `.qs-transfer-task-count` so the head can shrink before the cancel button.

- [ ] **Step 5: Run the focused tests**

Run: `npx vitest run src/sftp/transfer-panel.test.ts`
Expected: PASS.

- [ ] **Step 6: Update `docs/ROADMAP.md`**

Change the M3 transfer-panel bullet to mention the single task bar and name-first rows, and update the frontend test count after the full gate run.

- [ ] **Step 7: Run all gates**

```bash
npm test -- --run
npm run build
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
```

Expected: frontend count increases from 423; all other gates unchanged and green.

- [ ] **Step 8: Commit**

```bash
git add src/sftp/transfer-panel.ts src/sftp/transfer-panel.test.ts src/styles/views/sftp.css docs/ROADMAP.md
git commit -m "fix(ui): compact the sftp transfer panel"
```
