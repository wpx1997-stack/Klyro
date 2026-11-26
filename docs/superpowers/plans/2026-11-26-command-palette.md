# 命令面板 Implementation Plan

> **更新（2026-11-26）：** 快速连接功能已按要求整体移除；本计划中涉及“快速连接”的命令、回调与测试不再适用。

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 用 `Ctrl+K` / 顶部入口打开居中命令面板，搜索会话、标签页和动作，键盘可完整操作。

**Architecture:** 新增通用 `CommandPalette` 组件（DOM、过滤、分组、键盘、焦点、错误提示）和纯函数 `buildAppCommands`（把当前会话/标签页/回调映射成命令列表）。`main.ts` 注入动作，`renderShell` 把顶部搜索入口接到面板；`TransferPopover` 增加公开 `open()` 供命令调用。

**Tech Stack:** TypeScript、原生 DOM、CSS（语义 token）、Vitest + jsdom。

**Spec:** `docs/superpowers/specs/2026-11-26-command-palette-design.md`

## Global Constraints

- 中文 UI 文案；样式只用语义 token；不得修改 `prototype/`。
- `Ctrl+K` 打开/关闭；`Esc`、点击遮罩关闭；关闭后焦点回到打开前元素。
- 已有 `.qs-dialog-layer` 时不打开；输入法组合期间 Enter 不执行。
- 搜索按空格拆词、全部命中（AND），匹配标题/副标题/关键词，忽略大小写。
- 会话已在标签页打开时聚焦现有标签页，否则新建连接。
- 面板宽度 `min(600px, calc(100vw - 40px))`，距顶部 12vh，结果区最大 46vh。
- 不改变会话、终端、SFTP 的既有行为；终端 Ctrl+F 搜索保持独立。
- 既有前端 441 项测试、`tsc`、样式检查、构建、Rust 测试保持通过。

## Review Focus

- Ctrl+K 在终端/输入框内都能打开，且不会重复注册监听器或把按键送进 PTY。
- 打开时已有模态对话框则不叠层；关闭后焦点回到原元素（包括终端输入区）。
- 多词搜索、中文/英文关键词、空结果、分组顺序正确。
- ↑/↓ 边界、Enter、鼠标点击、Tab 不离开输入框、IME Enter 不执行。
- 会话已打开时聚焦而非重复连接；标签页/会话列表映射正确。
- 关闭当前标签页仍走既有确认；文件树/布局切换和传输面板打开正常。
- 命令执行抛错时有 toast，不产生未处理 Promise。

---

### Task 1: CommandPalette 组件、样式与键盘交互

**Files:**
- Create: `src/commands/command-palette.ts`
- Create: `src/commands/command-palette.test.ts`
- Create: `src/styles/views/palette.css`
- Modify: `src/styles/index.css`
- Modify: `src/styles/tokens.css`

**Interfaces:**
- Produces:
  - `PaletteCommand { id: string; group: string; title: string; subtitle?: string; keywords?: string; iconId?: string; shortcut?: string; run: () => void | Promise<void>; }`
  - `CommandPaletteOptions { getCommands: () => PaletteCommand[]; onError?: (message: string) => void; }`
  - `class CommandPalette { constructor(options); open(): void; close(): void; toggle(): void; dispose(): void; readonly isOpen: boolean; }`
  - `filterPaletteCommands(commands, query): PaletteCommand[]`
- DOM contract: `.qs-palette-layer`, `.qs-palette-backdrop`, `.qs-palette`, `.qs-palette-input`, `.qs-palette-results`, `.qs-palette-item`, `.qs-palette-group`, `.qs-palette-empty`, `.qs-palette-foot`; active item class `is-active`; item ids `${idBase}-item-${index}`.

- [ ] **Step 1: Write the failing palette tests**

Create `src/commands/command-palette.test.ts` with a fake command list:

```ts
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CommandPalette,
  filterPaletteCommands,
  type PaletteCommand,
} from "./command-palette";

function command(
  id: string,
  group: string,
  title: string,
  run = vi.fn(),
  extra: Partial<PaletteCommand> = {},
): PaletteCommand {
  return { id, group, title, run, iconId: "i-zap", ...extra };
}

function mount(commands: PaletteCommand[], onError = vi.fn()) {
  const palette = new CommandPalette({
    getCommands: () => commands,
    onError,
  });
  palettes.push(palette);
  return { palette, onError };
}

function keydown(
  target: EventTarget,
  key: string,
  init: KeyboardEventInit = {},
): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  target.dispatchEvent(event);
  return event;
}

const palettes: CommandPalette[] = [];

afterEach(() => {
  for (const palette of palettes) {
    palette.dispose();
  }
  palettes.length = 0;
  document.body.replaceChildren();
});
```

Tests:

```ts
it("opens, groups commands and filters by all query terms", () => {
  const commands = [
    command("new", "操作", "新建会话", vi.fn(), {
      subtitle: "配置 SSH",
      keywords: "new session 新建",
    }),
    command("settings", "操作", "打开设置", vi.fn(), {
      subtitle: "外观与终端",
      keywords: "settings 设置",
    }),
    command("prod", "会话", "生产服务器", vi.fn(), {
      subtitle: "root@10.0.0.8",
      keywords: "prod 生产",
    }),
  ];
  const { palette } = mount(commands);
  palette.open();

  expect(document.querySelector(".qs-palette")).not.toBeNull();
  expect(
    Array.from(document.querySelectorAll(".qs-palette-group")).map(
      (node) => node.textContent,
    ),
  ).toEqual(["操作", "会话"]);

  const input = document.querySelector<HTMLInputElement>(".qs-palette-input")!;
  input.value = "new 新建";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  expect(document.querySelectorAll(".qs-palette-item")).toHaveLength(1);
  expect(document.querySelector(".qs-palette-item")?.textContent).toContain(
    "新建会话",
  );
  palette.close();
});

it("navigates with arrows, runs on Enter and restores focus", () => {
  const first = vi.fn();
  const second = vi.fn();
  const { palette } = mount([
    command("a", "操作", "第一条", first),
    command("b", "操作", "第二条", second),
  ]);
  const trigger = document.createElement("button");
  document.body.append(trigger);
  trigger.focus();

  palette.open();
  const input = document.querySelector<HTMLInputElement>(".qs-palette-input")!;
  expect(document.activeElement).toBe(input);

  keydown(input, "ArrowDown");
  expect(document.querySelector(".qs-palette-item.is-active")?.textContent).toContain(
    "第二条",
  );
  keydown(input, "Enter");
  expect(second).toHaveBeenCalledTimes(1);
  expect(first).not.toHaveBeenCalled();
  expect(document.querySelector(".qs-palette")).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

it("closes on Escape, backdrop and Ctrl+K toggles", () => {
  const { palette } = mount([command("a", "操作", "第一条")]);

  palette.open();
  keydown(document, "Escape");
  expect(document.querySelector(".qs-palette")).toBeNull();

  palette.open();
  document.querySelector<HTMLElement>(".qs-palette-backdrop")!.click();
  expect(document.querySelector(".qs-palette")).toBeNull();

  keydown(document, "k", { ctrlKey: true });
  expect(document.querySelector(".qs-palette")).not.toBeNull();
  keydown(document, "k", { ctrlKey: true });
  expect(document.querySelector(".qs-palette")).toBeNull();
  palette.dispose();
});

it("does not open when a modal dialog is open", () => {
  const dialog = document.createElement("div");
  dialog.className = "qs-dialog-layer";
  document.body.append(dialog);
  const { palette } = mount([command("a", "操作", "第一条")]);
  palette.open();
  expect(document.querySelector(".qs-palette")).toBeNull();
  palette.dispose();
});

it("keeps Tab in the input, ignores composing Enter and shows an empty state", () => {
  const run = vi.fn();
  const { palette } = mount([command("a", "操作", "第一条", run)]);
  palette.open();
  const input = document.querySelector<HTMLInputElement>(".qs-palette-input")!;

  const tab = keydown(input, "Tab");
  expect(tab.defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(input);

  const composing = keydown(input, "Enter", { isComposing: true });
  expect(composing.defaultPrevented).toBe(false);
  expect(run).not.toHaveBeenCalled();

  input.value = "zzz";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  expect(document.querySelector(".qs-palette-empty")?.textContent).toContain(
    "没有匹配的命令",
  );
  palette.close();
});

it("executes clicked commands and reports async errors", async () => {
  const onError = vi.fn();
  const fail = vi.fn(async () => {
    throw new Error("boom");
  });
  const { palette } = mount(
    [command("bad", "操作", "会失败", fail)],
    onError,
  );
  palette.open();
  document.querySelector<HTMLElement>(".qs-palette-item")!.click();
  await Promise.resolve();
  expect(fail).toHaveBeenCalledTimes(1);
  expect(onError).toHaveBeenCalledWith("boom");
});

it("filters commands with every term across title, subtitle and keywords", () => {
  const commands = [
    command("a", "会话", "生产服务器", vi.fn(), {
      subtitle: "root@10.0.0.8",
      keywords: "prod 生产",
    }),
    command("b", "会话", "测试服务器", vi.fn(), {
      subtitle: "deploy@10.0.0.9",
      keywords: "test 测试",
    }),
  ];
  expect(filterPaletteCommands(commands, "10.0.0.8 生产")).toHaveLength(1);
  expect(filterPaletteCommands(commands, "deploy 测试")).toHaveLength(1);
  expect(filterPaletteCommands(commands, "不存在")).toHaveLength(0);
});
```

Add `role="presentation"` to each `.qs-palette-group` title in the implementation.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/commands/command-palette.test.ts`
Expected: FAIL — module and classes do not exist.

- [ ] **Step 3: Implement `CommandPalette`**

Create `src/commands/command-palette.ts` with the exported types above. Implementation requirements:

- Module-level `let paletteSequence = 0`; `idBase = qs-palette-${++paletteSequence}`.
- Constructor installs a capture-phase `document` keydown:
  ```ts
  if (event.isComposing) return;
  if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "k") {
    event.preventDefault();
    event.stopPropagation();
    this.toggle();
  }
  ```
  Store the handler so `dispose()` removes it.
- `open()`: return if already open or `document.querySelector(".qs-dialog-layer")`; snapshot `getCommands()`; save `document.activeElement` if usable; build layer; append to body; focus input.
- `close()`: return if closed; remove layer; clear references; focus the saved element if connected, not `<body>`, using `{ preventScroll: true }`.
- `filterPaletteCommands(commands, query)`: split query on whitespace, lower-case, require every term in `${title} ${subtitle ?? ""} ${keywords ?? ""}`. Empty query returns a copy of all commands.
- `renderResults()`:
  - Filter, clamp `activeIndex`.
  - Empty: `.qs-palette-empty` with icon `i-search`, “没有匹配的命令”, and a hint “试试“新建”、“设置”或“会话””。
  - Group in first-occurrence order; group title `.qs-palette-group`; item `.qs-palette-item`, `role="option"`, `aria-selected`, `data-index`, id `${idBase}-item-${flatIndex}`, icon `.qs-palette-item-icon`, title `.qs-palette-item-title`, optional subtitle `.qs-palette-item-sub`, optional `.qs-kbd qs-palette-shortcut`.
  - Active item class `is-active`; input `aria-activedescendant`; `scrollIntoView` only if the function exists.
  - Click handler on the results container reads `closest(".qs-palette-item")` and executes `data-index`; `mousemove` sets the active index when it changes.
- Keyboard handler on the layer:
  - ignore `isComposing`;
  - Escape closes;
  - ArrowDown/ArrowUp clamp `activeIndex` (0..length-1) and update active item;
  - Enter executes active;
  - Tab prevents default and refocuses the input.
- `execute(index)`: close first; call `command.run()` in try/catch; if it returns a thenable, attach `.catch(report)`; `report` calls `options.onError` or `showToast("error", "命令执行失败", message)`.
- ARIA: panel `role="dialog"`, `aria-modal="true"`, `aria-label="命令面板"`; input `role="combobox"`, `aria-expanded="true"`, `aria-controls`, `aria-autocomplete="list"`, `aria-activedescendant`; results `role="listbox"`, `aria-label="命令结果"`.
- Footer: ↑↓ 选择、↵ 执行、Esc 关闭.

- [ ] **Step 4: Add the palette CSS**

Add `--qs-z-palette: 300;` to `src/styles/tokens.css` between dialog and toast.

Create `src/styles/views/palette.css` under `@layer views`:

```css
@layer views {
  .qs-palette-layer {
    position: fixed;
    inset: 0;
    z-index: var(--qs-z-palette);
    display: flex;
    align-items: flex-start;
    justify-content: center;
    padding: 12vh 20px 20px;
  }
  .qs-palette-backdrop {
    position: absolute;
    inset: 0;
    background: var(--qs-color-backdrop);
    backdrop-filter: blur(4px);
    animation: qs-fade-in 0.14s;
  }
  .qs-palette {
    position: relative;
    width: min(600px, 100%);
    max-height: 86vh;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    background: var(--qs-color-surface);
    border: 1px solid var(--qs-color-border-strong);
    border-radius: var(--qs-radius-lg);
    box-shadow: var(--qs-shadow-3);
  }
  .qs-palette-input-row {
    flex: none;
    height: 52px;
    display: flex;
    align-items: center;
    gap: var(--qs-space-2);
    padding: 0 var(--qs-space-3);
    border-bottom: 1px solid var(--qs-color-border);
  }
  .qs-palette-input-row > .qs-icon {
    flex: none;
    width: 17px;
    height: 17px;
    color: var(--qs-color-text-faint);
  }
  .qs-palette-input {
    flex: 1;
    min-width: 0;
    height: 100%;
    border: 0;
    background: transparent;
    outline: none;
    color: var(--qs-color-text);
    font-size: var(--qs-fs-lg);
  }
  .qs-palette-input::placeholder {
    color: var(--qs-color-text-faint);
  }
  .qs-palette-esc {
    flex: none;
  }
  .qs-palette-results {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: var(--qs-space-1);
    scrollbar-width: thin;
  }
  .qs-palette-group {
    padding: 7px 9px 3px;
    color: var(--qs-color-text-faint);
    font-size: var(--qs-fs-xs);
    letter-spacing: 0.09em;
    text-transform: uppercase;
  }
  .qs-palette-item {
    display: flex;
    align-items: center;
    gap: var(--qs-space-2);
    min-height: 42px;
    padding: 4px 9px;
    border-radius: var(--qs-radius-sm);
    color: var(--qs-color-text);
    cursor: pointer;
  }
  .qs-palette-item:hover,
  .qs-palette-item.is-active {
    background: var(--qs-color-accent-soft);
  }
  .qs-palette-item-icon {
    flex: none;
    width: 28px;
    height: 28px;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: var(--qs-radius-sm);
    background: var(--qs-color-surface-2);
    color: var(--qs-color-text-faint);
  }
  .qs-palette-item.is-active .qs-palette-item-icon {
    background: var(--qs-color-accent);
    color: var(--qs-color-text-inverse);
  }
  .qs-palette-item-icon .qs-icon {
    width: 15px;
    height: 15px;
  }
  .qs-palette-item-main {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
  }
  .qs-palette-item-title,
  .qs-palette-item-sub {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .qs-palette-item-title {
    font-size: var(--qs-fs-md);
  }
  .qs-palette-item-sub {
    color: var(--qs-color-text-faint);
    font-size: var(--qs-fs-sm);
  }
  .qs-palette-shortcut {
    flex: none;
  }
  .qs-palette-empty {
    padding: var(--qs-space-6) var(--qs-space-5);
    color: var(--qs-color-text-faint);
    font-size: var(--qs-fs-md);
    text-align: center;
  }
  .qs-palette-empty .qs-icon {
    width: 28px;
    height: 28px;
    margin: 0 auto var(--qs-space-2);
    opacity: 0.5;
  }
  .qs-palette-empty-hint {
    margin-top: var(--qs-space-1);
    font-size: var(--qs-fs-sm);
  }
  .qs-palette-foot {
    flex: none;
    height: 34px;
    display: flex;
    align-items: center;
    gap: var(--qs-space-3);
    padding: 0 var(--qs-space-3);
    border-top: 1px solid var(--qs-color-border);
    color: var(--qs-color-text-faint);
    font-size: var(--qs-fs-sm);
  }
  .qs-palette-foot span {
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }
}
```

Add `@import "./views/palette.css" layer(views);` at the end of `src/styles/index.css`.

- [ ] **Step 5: Run the palette tests**

Run: `npx vitest run src/commands/command-palette.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/commands/command-palette.ts src/commands/command-palette.test.ts src/styles/views/palette.css src/styles/index.css src/styles/tokens.css
git commit -m "feat(ui): add the command palette component"
```

---

### Task 2: 应用命令列表、顶部入口与动作接线

**Files:**
- Create: `src/commands/app-commands.ts`
- Create: `src/commands/app-commands.test.ts`
- Modify: `src/app.ts`
- Modify: `src/app.test.ts`
- Modify: `src/main.ts`
- Modify: `src/sftp/transfer-popover.ts`
- Modify: `src/sftp/transfer-popover.test.ts`
- Modify: `docs/ROADMAP.md`

**Interfaces:**
- Consumes: `PaletteCommand` from Task 1.
- Produces:
  - `AppCommandInput { sessions: readonly Session[]; tabs: readonly WorkspaceTab[]; activeTabId: string; isSftpCollapsed(tabId: string): boolean; placement: SftpPlacement; tabForSession(sessionId: string): string | null; actions: AppCommandActions; }`
  - `AppCommandActions { focusTab(tabId): void; openSession(session): void; showHome(): void; createSession(): void; quickConnect(): void; openSettings(): void; reconnect(tabId): void; closeTab(tabId): void; setSftpCollapsed(tabId, collapsed): void; setSftpPlacement(placement): void; openTransfers(): void; }`
  - `buildAppCommands(input: AppCommandInput): PaletteCommand[]`
  - `ShellOptions { topbarActions?: HTMLElement[]; onOpenPalette?: () => void; }`
  - `renderShell(..., options: ShellOptions = {})`
  - `TransferPopover.open(): void`

- [ ] **Step 1: Write the failing app-command tests**

Create `src/commands/app-commands.test.ts` with helpers for sessions/tabs and spy actions. Cover:

```ts
it("builds actions, current-tab commands, tabs and sessions in group order", () => {
  const input = appInput();
  const commands = buildAppCommands(input);
  expect(commands.map((command) => command.group)).toEqual([
    "操作", "操作", "操作", "操作",
    "当前标签页", "当前标签页", "当前标签页", "当前标签页", "当前标签页",
    "标签页", "标签页",
    "会话", "会话",
  ]);
  expect(commands.map((command) => command.title)).toContain("返回会话管理");
  expect(commands.map((command) => command.title)).toContain("新建会话");
  expect(commands.map((command) => command.title)).toContain("快速连接");
  expect(commands.map((command) => command.title)).toContain("打开设置");
  expect(commands.map((command) => command.title)).toContain("重新连接");
  expect(commands.map((command) => command.title)).toContain("隐藏文件树");
  expect(commands.map((command) => command.title)).toContain("文件区移到下方");
  expect(commands.map((command) => command.title)).toContain("打开传输面板");
});

it("focuses an already-open session instead of opening a second connection", () => {
  const input = appInput();
  const focus = vi.spyOn(input.actions, "focusTab");
  const open = vi.spyOn(input.actions, "openSession");
  const sessionCommand = buildAppCommands(input).find(
    (command) => command.id === "session-s1",
  )!;
  sessionCommand.run();
  expect(focus).toHaveBeenCalledWith("t1");
  expect(open).not.toHaveBeenCalled();
});

it("labels file-tree and placement commands from current state", () => {
  const hidden = buildAppCommands(appInput({ collapsed: true, placement: "bottom" }));
  expect(hidden.find((command) => command.id === "toggle-files")?.title).toBe(
    "显示文件树",
  );
  expect(hidden.find((command) => command.id === "toggle-placement")?.title).toBe(
    "文件区移到左侧",
  );
});

it("omits current-tab commands on the home tab", () => {
  const input = appInput({ activeTabId: "home" });
  expect(
    buildAppCommands(input).some((command) => command.group === "当前标签页"),
  ).toBe(false);
});
```

`appInput` should create two sessions (`s1` open in `t1`, `s2` not open), two tabs `t1`/`t2`, activeTabId `t1`, `tabForSession` returns `t1` for `s1`, and spy actions (`vi.fn()`). Use `WorkspaceTab`/`Session` shapes from existing tests.

- [ ] **Step 2: Write failing integration tests**

In `src/app.test.ts`, update the existing `renderShell` call to use the options object:

```ts
  renderShell(
    root,
    el("div", "fake-home"),
    view,
    new AppStore(),
    new WorkspaceStore(),
    { topbarActions: [transfer] },
  );
```

Add a new test:

```ts
it("opens the command palette from the topbar search trigger", () => {
  const root = el("div", "qs-app");
  document.body.append(root);
  const onOpenPalette = vi.fn();
  const view = { element: el("div", "fake-workspace") } as unknown as WorkspaceView;

  renderShell(
    root,
    el("div", "fake-home"),
    view,
    new AppStore(),
    new WorkspaceStore(),
    { onOpenPalette },
  );

  root.querySelector<HTMLButtonElement>(".qs-command-trigger")!.click();
  expect(onOpenPalette).toHaveBeenCalledTimes(1);
});
```

In `src/sftp/transfer-popover.test.ts`, add:

```ts
it("opens through the public command-palette entry point", () => {
  const { popover, t1 } = mount();
  t1.applyEvent(queued("task-1"));
  popover.open();
  expect(popover.element.hidden).toBe(false);
});
```

- [ ] **Step 3: Run focused tests to verify they fail**

Run: `npx vitest run src/commands/app-commands.test.ts src/app.test.ts src/sftp/transfer-popover.test.ts`
Expected: FAIL — module missing, `renderShell` ignores the options object, `TransferPopover.open` missing.

- [ ] **Step 4: Implement `buildAppCommands`**

Create `src/commands/app-commands.ts`:

- Define `AppCommandActions`, `AppCommandInput`.
- Build in this group order:
  1. `操作`: 返回会话管理 (`id: "home"`, `i-layers`), 新建会话 (`id: "new-session"`, `i-plus`), 快速连接 (`id: "quick-connect"`, `i-plug`), 打开设置 (`id: "settings"`, `i-settings`).
  2. `当前标签页` (only when `activeTabId !== HOME_TAB_ID` and a matching tab exists): 重新连接 (`id: "reconnect"`, `i-refresh`), 关闭当前标签页 (`id: "close-tab"`, `i-x`), 显示/隐藏文件树 (`id: "toggle-files"`, `i-panel-left`), 文件区移到下方/左侧 (`id: "toggle-placement"`, `i-panel-bottom`/`i-panel-left`), 打开传输面板 (`id: "open-transfers"`, `i-activity`).
  3. `标签页`: each tab (`id: \`tab-${tab.id}\``), title `tab.title`, subtitle `user@host` when the session is known, keywords include `tab 标签 <title> <host>`, icon `i-terminal`, run `actions.focusTab(tab.id)`.
  4. `会话`: each session (`id: \`session-${session.id}\``), title `session.name`, subtitle `${user}@${host}:${port}` plus “· 已打开” when `tabForSession(session.id)` is non-null, keywords include `connect 连接` plus name/user/host/tags, icon `i-plug`, run:
     ```ts
     const tabId = input.tabForSession(session.id);
     if (tabId) input.actions.focusTab(tabId);
     else input.actions.openSession(session);
     ```
- Current-tab command runs pass `activeTab.id`.
- Placement title: `placement === "left" ? "文件区移到下方" : "文件区移到左侧"`.
- File-tree title: `isSftpCollapsed(activeTab.id) ? "显示文件树" : "隐藏文件树"`.

- [ ] **Step 5: Refactor `renderShell` and wire the topbar trigger**

In `src/app.ts`:

- Add `export interface ShellOptions { topbarActions?: HTMLElement[]; onOpenPalette?: () => void; }`.
- `buildTopbar(store, options: ShellOptions = {})` uses `options.topbarActions ?? []`.
- Search trigger click:
  ```ts
  commandTrigger.addEventListener("click", () => {
    if (options.onOpenPalette) {
      options.onOpenPalette();
      return;
    }
    showToast("info", "命令面板", "将在 M4 接入");
  });
  ```
- Update the label to “搜索会话、命令…”.
- `renderShell(..., options: ShellOptions = {})` passes options to `buildTopbar`.

- [ ] **Step 6: Wire the palette in `main.ts`**

- Import `buildAppCommands`, `CommandPalette`, `openQuickConnect`, `openSessionEditor`, `openSettingsDialog`.
- After `transferPopover` creation, create:
  ```ts
  const commandPalette = new CommandPalette({
    getCommands: () => {
      const app = store.snapshot();
      const ws = workspaceStore.snapshot();
      return buildAppCommands({
        sessions: app.sessions,
        tabs: ws.tabs,
        activeTabId: ws.activeTabId,
        isSftpCollapsed: (tabId) => workspaceView.isSftpCollapsed(tabId),
        placement: workspaceView.sftpPlacement,
        tabForSession: (sessionId) =>
          ws.tabs.find((tab) => tab.sessionId === sessionId)?.id ?? null,
        actions: {
          focusTab: (tabId) => workspaceView.showTab(tabId),
          openSession: (session) => void controller?.openSession(session),
          showHome: () => workspaceView.showHome(),
          createSession: () => openSessionEditor({ mode: "create" }),
          quickConnect: () => openQuickConnect(),
          openSettings: () => openSettingsDialog(store),
          reconnect: (tabId) => void controller?.reconnect(tabId),
          closeTab: (tabId) => void controller?.closeTab(tabId),
          setSftpCollapsed: (tabId, collapsed) =>
            workspaceView.setSftpCollapsed(tabId, collapsed),
          setSftpPlacement: (placement) =>
            workspaceView.setSftpPlacement(placement),
          openTransfers: () => transferPopover.open(),
        },
      });
    },
    onError: (message) => showToast("error", "命令执行失败", message),
  });
  ```
- Replace the `renderShell` call:
  ```ts
  renderShell(root, home, workspaceView, store, workspaceStore, {
    topbarActions: [transferPopover.button],
    onOpenPalette: () => commandPalette.open(),
  });
  ```
- Add `TransferPopover.open()`:
  ```ts
  /** Opens the popover from the command palette. */
  open(): void {
    this.show();
  }
  ```

- [ ] **Step 7: Run focused tests**

Run: `npx vitest run src/commands/command-palette.test.ts src/commands/app-commands.test.ts src/app.test.ts src/sftp/transfer-popover.test.ts`
Expected: PASS.

- [ ] **Step 8: Update `docs/ROADMAP.md`**

Mark the M4 command palette item as delivered and update the frontend test count after the full gates.

- [ ] **Step 9: Run all gates**

```bash
npm test -- --run
npm run build
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
```

Expected: frontend count increases from 441; all other gates green.

- [ ] **Step 10: Commit**

```bash
git add src/commands/app-commands.ts src/commands/app-commands.test.ts src/app.ts src/app.test.ts src/main.ts src/sftp/transfer-popover.ts src/sftp/transfer-popover.test.ts docs/ROADMAP.md
git commit -m "feat(ui): wire the command palette to app actions"
```
