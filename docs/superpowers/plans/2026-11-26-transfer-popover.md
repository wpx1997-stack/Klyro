# 右上角传输弹框 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把传输列表从文件树底部移到顶部栏右上角的非模态弹框，只显示当前标签页的传输。

**Architecture:** 新增 `TransferPopover` 管理顶部栏按钮、浮层、当前标签页绑定、角标和焦点；`TransferPanel` 去掉自隐藏逻辑，增加标题、关闭回调和空状态；`SftpPanel` 删除内嵌传输面板和工具栏入口，只暴露 `transferStore`。顶部栏通过 `renderShell` 的额外动作参数插入按钮，`main.ts` 负责用 `workspaceView.sftpPanelFor(tabId)?.transferStore` 注入数据。

**Tech Stack:** TypeScript、原生 DOM、CSS（语义 token）、Vitest + jsdom。

**Spec:** `docs/superpowers/specs/2026-11-26-transfer-popover-design.md`

## Global Constraints

- 中文 UI 文案；样式只用语义 token；不得修改 `prototype/`。
- 浮层只显示**当前标签页**的传输；切换标签页时内容和角标同步。
- 非模态：不锁背景、不拦截终端快捷键；`Escape`、外部点击、按钮、面板 `×` 都可关闭。
- 浮层宽度 `min(420px, calc(100vw - 24px))`，最大高度 `min(60vh, 520px)`；`z-index: var(--qs-z-popover)`。
- 传输引擎、队列、取消、preflight、事件协议不变；上传/下载/冲突确认行为不变。
- 文件树内部不再渲染传输面板或传输按钮。
- 既有 425 项前端测试、`tsc`、样式检查、构建、Rust 测试保持通过。

## Review Focus

- 点击按钮打开/关闭；再次点击、`Escape`、外部点击、面板 `×` 都能关闭；焦点回到按钮。
- 切换标签页时浮层保持打开（新标签页有 store）并立即切换内容；切到无 store 的标签页则关闭并禁用按钮。
- 角标只统计当前标签页排队 + 进行中任务；任务完成后隐藏，切换标签页后更新。
- 文件树内部彻底没有 `.qs-sftp-transfers` / `.qs-sftp-transfer-toggle` / `.qs-sftp-transfer-count`。
- 无任务时显示“暂无传输任务”，不是空白；折叠、取消全部、清除仍正常。
- 浮层不遮挡或破坏终端输入；关闭后焦点不丢失。
- 传输面板不再根据 `visible` 自行隐藏；`×` 调用 `onClose`。

---

### Task 1: 顶部栏传输按钮、浮层与内嵌入口移除

**Files:**
- Create: `src/sftp/transfer-popover.ts`
- Create: `src/sftp/transfer-popover.test.ts`
- Create: `src/app.test.ts`
- Modify: `src/sftp/transfer-panel.ts`
- Modify: `src/sftp/transfer-panel.test.ts`
- Modify: `src/sftp/panel.ts`
- Modify: `src/sftp/panel.test.ts`
- Modify: `src/workspace/workspace.ts`
- Modify: `src/app.ts`
- Modify: `src/main.ts`
- Modify: `src/styles/tokens.css`
- Modify: `src/styles/layout.css`
- Modify: `src/styles/views/sftp.css`
- Modify: `docs/ROADMAP.md`

**Interfaces:**
- Produces:
  - `TransferPopoverTabs { activeTabId(): string | null; titleFor(tabId: string): string; subscribe(listener: () => void): () => void; }`
  - `TransferPopoverOptions { storeForTab: (tabId: string) => TransferStore | null; tabs: TransferPopoverTabs; }`
  - `class TransferPopover { readonly button: HTMLButtonElement; readonly element: HTMLElement; constructor(options: TransferPopoverOptions); dispose(): void; }`
  - `TransferPanelOptions.title?: string; TransferPanelOptions.onClose?: () => void`
  - `SftpPanel.transferStore: TransferStore | null` (getter)
  - `SftpPanelLike.transferStore?: TransferStore | null`
  - `renderShell(..., topbarActions: HTMLElement[] = [])`
- DOM/ARIA contract:
  - topbar button: `.qs-topbar-transfer`, badge `.qs-transfer-badge`, `aria-haspopup="dialog"`, `aria-expanded`, `aria-controls`
  - popover: `.qs-transfer-popover` with `role="dialog"`, `aria-modal="false"`, `aria-label="文件传输"`, hidden by default
  - panel close button: `.qs-transfer-close`; panel title `.qs-sftp-transfers-title`; empty state `.qs-transfer-empty`
  - panel no longer sets its own `hidden`/`aria-hidden`

- [ ] **Step 1: Update the failing TransferPanel tests**

In `src/sftp/transfer-panel.test.ts`:

1. The first test no longer asserts `panel.element.hidden`. At the start assert the empty state:

```ts
expect(
  panel.element.querySelector(".qs-transfer-empty")?.textContent,
).toBe("暂无传输任务");
```

After the events, assert it is gone:

```ts
expect(panel.element.querySelector(".qs-transfer-empty")).toBeNull();
```

2. Add:

```ts
it("uses the supplied title, shows an empty state and closes through the header", () => {
  const store = new TransferStore(transferApi());
  const onClose = vi.fn();
  const panel = new TransferPanel({
    store,
    title: "传输 · 阿里云",
    onClose,
  });
  document.body.append(panel.element);

  expect(
    panel.element.querySelector(".qs-sftp-transfers-title")?.textContent,
  ).toBe("传输 · 阿里云");
  expect(panel.element.querySelector(".qs-transfer-empty")?.textContent).toBe(
    "暂无传输任务",
  );

  panel.element.querySelector<HTMLButtonElement>(".qs-transfer-close")!.click();
  expect(onClose).toHaveBeenCalledTimes(1);
});
```

3. Replace the `collapses and hides, then restores from the panel toolbar` test (it uses `SftpPanel`'s inline panel) with a direct `TransferPanel` test:

```ts
it("collapses the body and closes through the header", () => {
  const store = new TransferStore(transferApi());
  const onClose = vi.fn();
  const panel = new TransferPanel({ store, onClose });
  document.body.append(panel.element);

  store.applyEvent(queued);
  panel.element
    .querySelector<HTMLButtonElement>(".qs-sftp-transfers-collapse")!
    .click();
  expect(store.snapshot().collapsed).toBe(true);
  expect(
    panel.element.querySelector<HTMLElement>(".qs-sftp-transfers-body")!.hidden,
  ).toBe(true);

  panel.element
    .querySelector<HTMLButtonElement>(".qs-sftp-transfers-collapse")!
    .click();
  expect(store.snapshot().collapsed).toBe(false);
  expect(
    panel.element.querySelector<HTMLElement>(".qs-sftp-transfers-body")!.hidden,
  ).toBe(false);

  panel.element.querySelector<HTMLButtonElement>(".qs-transfer-close")!.click();
  expect(onClose).toHaveBeenCalledTimes(1);
});
```

4. In the failed-row test, replace the final `expect(panel.element.hidden).toBe(true)` with:

```ts
expect(panel.element.querySelector(".qs-transfer-empty")).not.toBeNull();
```

- [ ] **Step 2: Write the failing TransferPopover tests**

Create `src/sftp/transfer-popover.test.ts` with a fake tab source and two stores. Use this shape:

```ts
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TransferEvent } from "../ipc/types";
import { TransferPopover } from "./transfer-popover";
import { TransferStore, type TransferApi } from "./transfer-store";

function queued(taskId: string, totalFiles = 1): TransferEvent {
  return {
    type: "taskQueued",
    payload: {
      taskId,
      direction: "upload",
      totalFiles,
      totalBytes: totalFiles * 1000,
    },
  };
}

function tabSource(initial: string | null) {
  let active = initial;
  const listeners = new Set<() => void>();
  return {
    source: {
      activeTabId: () => active,
      titleFor: (id: string) =>
        id === "t1" ? "生产" : id === "t2" ? "测试" : "",
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    setActive(id: string | null) {
      active = id;
      for (const listener of listeners) {
        listener();
      }
    },
  };
}

function mount() {
  const t1 = new TransferStore({} as TransferApi);
  const t2 = new TransferStore({} as TransferApi);
  const { source, setActive } = tabSource("t1");
  const popover = new TransferPopover({
    storeForTab: (id) => (id === "t1" ? t1 : id === "t2" ? t2 : null),
    tabs: source,
  });
  document.body.append(popover.button, popover.element);
  return { popover, t1, t2, setActive };
}

afterEach(() => document.body.replaceChildren());
```

Tests:

```ts
it("opens with the active tab title and closes from the button", () => {
  const { popover, t1 } = mount();
  t1.applyEvent(queued("task-1"));

  popover.button.click();
  expect(popover.element.hidden).toBe(false);
  expect(popover.button.getAttribute("aria-expanded")).toBe("true");
  expect(popover.element.textContent).toContain("传输 · 生产");
  expect(popover.element.textContent).toContain("0/1");
  expect(document.activeElement).toBe(popover.element);

  popover.button.click();
  expect(popover.element.hidden).toBe(true);
  expect(popover.button.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(popover.button);
});

it("closes on Escape, outside pointerdown and the panel close button", () => {
  const { popover, t1 } = mount();
  t1.applyEvent(queued("task-1"));

  popover.button.click();
  document.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
  );
  expect(popover.element.hidden).toBe(true);

  popover.button.click();
  document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  expect(popover.element.hidden).toBe(true);

  popover.button.click();
  popover.element.querySelector<HTMLButtonElement>(".qs-transfer-close")!.click();
  expect(popover.element.hidden).toBe(true);
});

it("does not close on a pointerdown inside the popover", () => {
  const { popover, t1 } = mount();
  t1.applyEvent(queued("task-1"));
  popover.button.click();
  popover.element.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  expect(popover.element.hidden).toBe(false);
});

it("switches content and badge with the active tab", () => {
  const { popover, t1, t2, setActive } = mount();
  t1.applyEvent(queued("task-1", 1));
  t2.applyEvent(queued("task-2", 3));
  const badge = popover.button.querySelector<HTMLElement>(".qs-transfer-badge")!;

  expect(badge.textContent).toBe("1");
  popover.button.click();
  expect(popover.element.textContent).toContain("传输 · 生产");
  expect(popover.element.textContent).toContain("0/1");

  setActive("t2");
  expect(popover.element.hidden).toBe(false);
  expect(popover.element.textContent).toContain("传输 · 测试");
  expect(popover.element.textContent).toContain("0/3");

  t2.applyEvent({ type: "taskDone", payload: { taskId: "task-2", files: 0, skipped: 0, failed: 0 } });
  expect(badge.hidden).toBe(true);
});

it("closes and disables when the active tab has no transfer store", () => {
  const { popover, t1, setActive } = mount();
  t1.applyEvent(queued("task-1"));
  popover.button.click();
  expect(popover.element.hidden).toBe(false);

  setActive("home");
  expect(popover.element.hidden).toBe(true);
  expect(popover.button.disabled).toBe(true);

  setActive("t1");
  expect(popover.button.disabled).toBe(false);
});

it("shows an empty state when the active store has no tasks", () => {
  const { popover } = mount();
  popover.button.click();
  expect(popover.element.querySelector(".qs-transfer-empty")?.textContent).toBe(
    "暂无传输任务",
  );
});

it("styles the popover as a fixed, right-aligned, bounded panel", () => {
  const sftpCss = readFileSync(
    resolve(process.cwd(), "src/styles/views/sftp.css"),
    "utf8",
  );
  const tokensCss = readFileSync(
    resolve(process.cwd(), "src/styles/tokens.css"),
    "utf8",
  );
  const rule = /\.qs-transfer-popover\s*\{([^}]*)\}/.exec(sftpCss)?.[1] ?? "";
  expect(rule).toContain("position: fixed");
  expect(rule).toContain("width: min(420px, calc(100vw - 24px))");
  expect(rule).toContain("max-height: min(60vh, 520px)");
  expect(rule).toContain("z-index: var(--qs-z-popover)");
  expect(tokensCss).toContain("--qs-z-popover: 100;");
});
```

Add `import { readFileSync } from "node:fs";` and `import { resolve } from "node:path";` at the top of `transfer-popover.test.ts`.

- [ ] **Step 3: Write the failing SftpPanel and renderShell tests**

In `src/sftp/panel.test.ts`, import `TransferStore`/`TransferApi`, then add:

```ts
it("exposes the transfer store without embedding transfer UI", () => {
  const transfer = new TransferStore({} as TransferApi);
  const { api } = fakeApi();
  const panel = new SftpPanel({ api, transfer });
  document.body.append(panel.element);

  expect(panel.transferStore).toBe(transfer);
  expect(panel.element.querySelector(".qs-sftp-transfers")).toBeNull();
  expect(panel.element.querySelector(".qs-sftp-transfer-toggle")).toBeNull();
});
```

Create `src/app.test.ts`:

```ts
import { afterEach, describe, expect, it } from "vitest";
import { renderShell } from "./app";
import { el } from "./lib/dom";
import { AppStore } from "./store/app-store";
import { WorkspaceStore } from "./workspace/store";
import type { WorkspaceView } from "./workspace/workspace";

afterEach(() => document.body.replaceChildren());

it("inserts extra topbar actions before settings", () => {
  const root = el("div", "qs-app");
  document.body.append(root);
  const transfer = el("button", "fake-transfer");
  const view = { element: el("div", "fake-workspace") } as unknown as WorkspaceView;

  renderShell(
    root,
    el("div", "fake-home"),
    view,
    new AppStore(),
    new WorkspaceStore(),
    [transfer],
  );

  const actions = root.querySelector(".qs-topbar-actions")!;
  expect(actions.firstElementChild).toBe(transfer);
  expect(actions.querySelector("[aria-label='设置']")).not.toBeNull();
});
```

- [ ] **Step 4: Run tests to verify they fail**

Run: `npx vitest run src/sftp/transfer-panel.test.ts src/sftp/panel.test.ts src/app.test.ts`
Expected: FAIL — `TransferPanel` still self-hides and has no title/close/empty state; `TransferPopover` does not exist; `SftpPanel` still embeds the panel; `renderShell` ignores extra actions.

- [ ] **Step 5: Implement the TransferPanel changes**

In `src/sftp/transfer-panel.ts`:

- Add to `TransferPanelOptions`:

```ts
  /** Heading text; the popover passes the tab title. Defaults to "传输". */
  title?: string;
  /** Closes the hosting popover; defaults to hiding the store. */
  onClose?: () => void;
```

- Store `private readonly title: string;` and set `this.title = options.title ?? "传输";` in the constructor.
- Use `this.title` for the title span.
- Rename the hide button to `closeButton`, use `icon("i-x")`, class `qs-transfer-close`, label/title “关闭传输面板”; click:

```ts
    this.closeButton.addEventListener("click", () => {
      if (this.options.onClose) {
        this.options.onClose();
      } else {
        this.store.hide();
      }
    });
```

- Remove `element.hidden = !shown;` and `element.setAttribute("aria-hidden", ...)` from `render`. Keep `element.classList.toggle("is-collapsed", state.collapsed)` and `body.hidden = state.collapsed`.
- When `tasks.length === 0`, render the empty state instead of an empty list:

```ts
    this.taskList.replaceChildren(
      tasks.length === 0
        ? el("div", "qs-transfer-empty", ["暂无传输任务"])
        : tasks.map((task) => this.renderTask(task)),
    );
```

- `dispose` remains.

- [ ] **Step 6: Implement `TransferPopover`**

Create `src/sftp/transfer-popover.ts`:

```ts
/**
 * Topbar transfer button and non-modal popover bound to the active tab's
 * per-tab TransferStore. The popover owns open/close, focus, Escape and
 * outside-click handling; the TransferPanel owns the task list.
 */
import { el, icon } from "../lib/dom";
import { TransferPanel } from "./transfer-panel";
import type { TransferStore } from "./transfer-store";

export interface TransferPopoverTabs {
  activeTabId(): string | null;
  titleFor(tabId: string): string;
  subscribe(listener: () => void): () => void;
}

export interface TransferPopoverOptions {
  storeForTab: (tabId: string) => TransferStore | null;
  tabs: TransferPopoverTabs;
}

let sequence = 0;

export class TransferPopover {
  readonly button: HTMLButtonElement;
  readonly element: HTMLElement;

  private readonly options: TransferPopoverOptions;
  private readonly badge: HTMLElement;
  private readonly popoverId: string;
  private panel: TransferPanel | null = null;
  private store: TransferStore | null = null;
  private unsubscribeStore: (() => void) | null = null;
  private readonly unsubscribeTabs: () => void;
  private open = false;

  constructor(options: TransferPopoverOptions) {
    this.options = options;
    this.popoverId = `qs-transfer-popover-${++sequence}`;

    this.button = el("button", "qs-icon-btn qs-topbar-transfer", [
      icon("i-activity"),
    ]);
    this.button.type = "button";
    this.button.setAttribute("aria-haspopup", "dialog");
    this.button.setAttribute("aria-controls", this.popoverId);
    this.badge = el("span", "qs-transfer-badge");
    this.badge.hidden = true;
    this.button.append(this.badge);
    this.button.addEventListener("click", () => this.toggle());

    this.element = el("section", "qs-transfer-popover");
    this.element.id = this.popoverId;
    this.element.hidden = true;
    this.element.tabIndex = -1;
    this.element.setAttribute("role", "dialog");
    this.element.setAttribute("aria-modal", "false");
    this.element.setAttribute("aria-label", "文件传输");

    this.unsubscribeTabs = options.tabs.subscribe(() => this.syncStore());
    this.syncStore();
  }

  dispose(): void {
    this.unsubscribeTabs();
    this.unsubscribeStore?.();
    this.close(false);
    this.panel?.dispose();
    this.panel = null;
    this.element.remove();
    this.button.remove();
  }

  private toggle(): void {
    if (this.open) {
      this.close();
    } else {
      this.show();
    }
  }

  private show(): void {
    if (!this.store || this.open) {
      return;
    }
    this.open = true;
    this.element.hidden = false;
    this.button.setAttribute("aria-expanded", "true");
    document.addEventListener("pointerdown", this.onPointerDown, true);
    document.addEventListener("keydown", this.onKeyDown);
    this.element.focus();
  }

  private close(restoreFocus = true): void {
    if (!this.open) {
      return;
    }
    const focusInside = this.element.contains(document.activeElement);
    this.open = false;
    this.element.hidden = true;
    this.button.setAttribute("aria-expanded", "false");
    document.removeEventListener("pointerdown", this.onPointerDown, true);
    document.removeEventListener("keydown", this.onKeyDown);
    if (restoreFocus && focusInside) {
      this.button.focus();
    }
  }

  private readonly onPointerDown = (event: PointerEvent): void => {
    const target = event.target;
    if (!(target instanceof Node)) {
      return;
    }
    if (this.element.contains(target) || this.button.contains(target)) {
      return;
    }
    this.close(false);
  };

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === "Escape") {
      event.preventDefault();
      this.close();
    }
  };

  private syncStore(): void {
    const tabId = this.options.tabs.activeTabId();
    const store = tabId ? this.options.storeForTab(tabId) : null;
    if (store === this.store) {
      this.updateBadge();
      return;
    }

    this.unsubscribeStore?.();
    this.store = store;
    this.unsubscribeStore = store
      ? store.subscribe(() => this.updateBadge())
      : null;

    if (!store) {
      this.close(false);
      this.panel?.dispose();
      this.panel = null;
      this.element.replaceChildren();
      this.button.disabled = true;
      this.updateBadge();
      return;
    }

    this.button.disabled = false;
    this.panel?.dispose();
    this.panel = new TransferPanel({
      store,
      title: `传输 · ${this.options.tabs.titleFor(tabId!)}`,
      onClose: () => this.close(),
    });
    this.element.replaceChildren(this.panel.element);
    this.updateBadge();
  }

  private updateBadge(): void {
    const count = this.store?.snapshot().activeCount ?? 0;
    this.badge.textContent = String(count);
    this.badge.hidden = count === 0;
    this.button.classList.toggle("is-active", count > 0);
    const label = count > 0 ? `传输（${count} 个进行中）` : "传输";
    this.button.title = label;
    this.button.setAttribute("aria-label", label);
    this.button.setAttribute("aria-expanded", String(this.open));
  }
}
```

- [ ] **Step 7: Remove the inline transfer UI from SftpPanel and expose the store**

In `src/sftp/panel.ts`:

- Change the import to `import { confirmTransferSummary } from "./transfer-panel";`.
- Remove fields `transferPanel`, `transferButton`, `transferBadge`, `transferUnsubscribe`.
- Remove the transfer toggle button creation and `actions.append(this.transferButton)`.
- Remove `bodyChildren.push(this.transferPanel.element)` and the `new TransferPanel` block.
- Remove the `transfer.subscribe(...)` block that called `renderTransferState`.
- Remove `renderTransferState`.
- Remove `this.transferUnsubscribe?.()` and `this.transferPanel?.dispose()` from `dispose`.
- Add:

```ts
  /** Per-tab transfer queue used by the topbar transfer popover. */
  get transferStore(): TransferStore | null {
    return this.transfer;
  }
```

In `src/workspace/workspace.ts`:

- Import `type { TransferStore } from "../sftp/transfer-store";`
- Add to `SftpPanelLike`:

```ts
  readonly transferStore?: TransferStore | null;
```

- [ ] **Step 8: Wire the topbar and popover**

In `src/app.ts`:

- Change `buildTopbar(store: AppStore, actions: HTMLElement[] = [])` and build:

```ts
  const actionGroup = el("div", "qs-topbar-actions", [
    ...actions,
    settingsButton,
  ]);
```

- Change `renderShell` signature to accept `topbarActions: HTMLElement[] = []` and pass it to `buildTopbar`.

In `src/main.ts`:

- After `workspaceView` is created, create:

```ts
    const transferPopover = new TransferPopover({
      storeForTab: (tabId) =>
        workspaceView.sftpPanelFor(tabId)?.transferStore ?? null,
      tabs: {
        activeTabId: () => workspaceStore.snapshot().activeTabId,
        titleFor: (tabId) => workspaceStore.tabForId(tabId)?.title ?? "",
        subscribe: (listener) => workspaceStore.subscribe(listener),
      },
    });
```

- At the `renderShell` call, pass `[transferPopover.button]` and append the popover:

```ts
    renderShell(
      root,
      home,
      workspaceView,
      store,
      workspaceStore,
      [transferPopover.button],
    );
    root.append(transferPopover.element);
```

- Import `TransferPopover`.

- [ ] **Step 9: Add the CSS**

In `src/styles/tokens.css`, add next to the z-index tokens:

```css
    --qs-z-popover: 100;
```

In `src/styles/layout.css`, next to `.qs-topbar-actions`:

```css
  .qs-topbar-transfer {
    position: relative;
  }
  .qs-transfer-badge {
    position: absolute;
    top: 1px;
    right: 0;
    min-width: 13px;
    height: 13px;
    padding: 0 3px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: 7px;
    background: var(--qs-color-accent);
    color: var(--qs-color-text-inverse);
    font-family: var(--qs-font-mono);
    font-size: var(--qs-fs-xs);
    line-height: 1;
    pointer-events: none;
  }
  .qs-transfer-badge[hidden] {
    display: none;
  }
```

In `src/styles/views/sftp.css`:

- Change `.qs-sftp-transfers` base to `flex: 1 1 auto; max-height: none;` and remove the `.qs-sftp-transfers.is-collapsed { max-height: none; }` rule.
- Add:

```css
  .qs-transfer-popover {
    position: fixed;
    top: calc(var(--qs-topbar-h) + var(--qs-space-1));
    right: var(--qs-space-3);
    z-index: var(--qs-z-popover);
    width: min(420px, calc(100vw - 24px));
    max-height: min(60vh, 520px);
    display: flex;
    flex-direction: column;
    overflow: hidden;
    background: var(--qs-color-bg-elevated);
    border: 1px solid var(--qs-color-border-strong);
    border-radius: var(--qs-radius-md);
    box-shadow: var(--qs-shadow-1);
  }
  .qs-transfer-popover[hidden] {
    display: none;
  }
  .qs-transfer-popover .qs-sftp-transfers {
    border-top: 0;
  }
  .qs-transfer-empty {
    padding: var(--qs-space-4);
    color: var(--qs-color-text-faint);
    font-size: var(--qs-fs-xs);
    text-align: center;
  }
```

- Remove the `.qs-sftp-transfer-toggle` and `.qs-sftp-transfer-count` rules.

- [ ] **Step 10: Run the focused tests**

Run: `npx vitest run src/sftp/transfer-panel.test.ts src/sftp/transfer-popover.test.ts src/sftp/panel.test.ts src/app.test.ts`
Expected: PASS.

- [ ] **Step 11: Update `docs/ROADMAP.md`**

Add the top-right transfer popover to the M3 transfer bullet and update the frontend test count after the full gate run.

- [ ] **Step 12: Run all gates**

```bash
npm test -- --run
npm run build
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
```

Expected: frontend count increases from 425; all other gates unchanged and green.

- [ ] **Step 13: Commit**

```bash
git add src/sftp/transfer-popover.ts src/sftp/transfer-popover.test.ts src/app.test.ts src/sftp/transfer-panel.ts src/sftp/transfer-panel.test.ts src/sftp/panel.ts src/sftp/panel.test.ts src/workspace/workspace.ts src/app.ts src/main.ts src/styles/tokens.css src/styles/layout.css src/styles/views/sftp.css docs/ROADMAP.md
git commit -m "feat(ui): move sftp transfers to a topbar popover"
```
