# 内置快捷命令 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在快捷命令浮层中加入只读的内置命令目录、内置/我的双页签、分类筛选和“复制为我的命令”。

**Architecture:** 内置命令是前端静态目录（`BUILTIN_SNIPPETS`），不写数据库。新增 `QuickCommand` 视图模型统一内置与用户片段，发送层根据 `source` 决定是否记录使用。浮层增加页签、独立搜索/分类状态和复制弹框；用户片段仍由现有 `SnippetStore` 持久化。

**Tech Stack:** TypeScript、原生 DOM、CSS（语义 token）、Vitest、jsdom；不改 Rust/SQLite。

**Spec:** `docs/superpowers/specs/2026-11-26-builtin-quick-commands-design.md`

## Global Constraints

- 中文 UI 文案；样式只用语义 token；不得修改 `prototype/`。
- 内置命令只读：只有填入、执行、复制；不得出现编辑/删除。
- 内置命令不写数据库、不调用 `mark_snippet_used`；复制后生成普通用户片段。
- 命令必须单行；`requiresInput === command.includes("<")`。
- 内置分类顺序固定为 Docker、日志、系统、网络。
- 现有用户片段行为（增删改、搜索、分类、键盘激活、图标、浮层开关）不得回归。
- 不新增数据库迁移；前端基线为 484 项通过 + 1 项性能基准跳过。

## Review Focus

- 占位符命令：`requiresInput` 的内置命令“执行”按钮必须禁用，鼠标和键盘都不能运行；普通内置命令仍可执行。
- 复制：取消不产生数据；保存只创建一条用户片段，预填值准确；内置命令本身不变；可重复复制。
- 页签状态：内置/我的搜索词、分类筛选互相独立；数量、chips、空状态随页签切换正确更新。
- 使用记录：内置命令填入/执行不调用 `onUsed`；用户命令和复制后的副本仍记录最后使用时间。
- 既有流程：用户命令的填入/执行/编辑/删除、键盘动作路由、图标解析、Escape/外部点击关闭保持正常。

---

### Task 1: 内置命令目录

**Files:**
- Create: `src/snippets/builtin-snippets.ts`
- Test: `src/snippets/builtin-snippets.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface BuiltinSnippet {
    id: string;
    name: string;
    command: string;
    category: string;
    description: string;
    requiresInput: boolean;
  }
  export const BUILTIN_SNIPPETS: readonly BuiltinSnippet[];
  ```

- [ ] **Step 1: Write the failing catalog tests**

Create `src/snippets/builtin-snippets.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { BUILTIN_SNIPPETS } from "./builtin-snippets";

describe("BUILTIN_SNIPPETS", () => {
  it("has unique stable ids and non-empty single-line fields", () => {
    const ids = new Set<string>();
    for (const snippet of BUILTIN_SNIPPETS) {
      expect(ids.has(snippet.id)).toBe(false);
      ids.add(snippet.id);
      expect(snippet.id.startsWith("builtin-")).toBe(true);
      expect(snippet.name.trim()).not.toBe("");
      expect(snippet.command.trim()).not.toBe("");
      expect(snippet.category.trim()).not.toBe("");
      expect(snippet.description.trim()).not.toBe("");
      expect(snippet.command).not.toMatch(/[\r\n]/);
    }
  });

  it("marks exactly the commands with placeholders as requiring input", () => {
    for (const snippet of BUILTIN_SNIPPETS) {
      expect(snippet.requiresInput).toBe(snippet.command.includes("<"));
    }
    expect(BUILTIN_SNIPPETS.filter((snippet) => snippet.requiresInput)).toHaveLength(5);
  });

  it("keeps the declared category order and count", () => {
    expect([...new Set(BUILTIN_SNIPPETS.map((snippet) => snippet.category))]).toEqual([
      "Docker",
      "日志",
      "系统",
      "网络",
    ]);
    expect(BUILTIN_SNIPPETS).toHaveLength(13);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run src/snippets/builtin-snippets.test.ts`
Expected: FAIL — cannot resolve `./builtin-snippets`.

- [ ] **Step 3: Implement the catalog**

Create `src/snippets/builtin-snippets.ts` with these 13 entries in order:

```ts
export interface BuiltinSnippet {
  id: string;
  name: string;
  command: string;
  category: string;
  description: string;
  requiresInput: boolean;
}

export const BUILTIN_SNIPPETS: readonly BuiltinSnippet[] = [
  {
    id: "builtin-docker-logs",
    name: "Docker 日志",
    command: "docker logs -t -f --tail 10 <容器名>",
    category: "Docker",
    description: "跟踪容器最后 10 行日志；先替换 <容器名>",
    requiresInput: true,
  },
  {
    id: "builtin-docker-ps",
    name: "容器状态",
    command: 'docker ps --format "table {{.Names}}\\t{{.Status}}\\t{{.Ports}}"',
    category: "Docker",
    description: "查看运行中的容器、状态和端口",
    requiresInput: false,
  },
  {
    id: "builtin-docker-compose-logs",
    name: "Compose 日志",
    command: "docker compose logs -t -f --tail 100",
    category: "Docker",
    description: "跟踪当前目录 Compose 服务的日志",
    requiresInput: false,
  },
  {
    id: "builtin-docker-stats",
    name: "资源占用",
    command: "docker stats --no-stream",
    category: "Docker",
    description: "快照查看容器 CPU / 内存占用",
    requiresInput: false,
  },
  {
    id: "builtin-tail-file",
    name: "跟踪文件",
    command: "tail -f -n 100 <文件路径>",
    category: "日志",
    description: "实时查看文件最后 100 行；先替换 <文件路径>",
    requiresInput: true,
  },
  {
    id: "builtin-journalctl-service",
    name: "systemd 服务",
    command: "journalctl -u <服务名> -f -n 100",
    category: "日志",
    description: "跟踪 systemd 服务日志；先替换 <服务名>",
    requiresInput: true,
  },
  {
    id: "builtin-grep-log",
    name: "搜索关键字",
    command: 'grep -n --color=auto "<关键字>" <文件路径>',
    category: "日志",
    description: "在文件中查找关键字并显示行号；先替换占位符",
    requiresInput: true,
  },
  {
    id: "builtin-df",
    name: "磁盘占用",
    command: "df -h",
    category: "系统",
    description: "查看各分区磁盘使用率",
    requiresInput: false,
  },
  {
    id: "builtin-du-sort",
    name: "目录大小",
    command: "du -sh * | sort -h",
    category: "系统",
    description: "按大小排序当前目录内容",
    requiresInput: false,
  },
  {
    id: "builtin-free",
    name: "内存",
    command: "free -h",
    category: "系统",
    description: "查看内存和 Swap 使用情况",
    requiresInput: false,
  },
  {
    id: "builtin-ps-cpu",
    name: "CPU 进程",
    command: "ps aux --sort=-%cpu | head -15",
    category: "系统",
    description: "列出 CPU 占用最高的进程",
    requiresInput: false,
  },
  {
    id: "builtin-listen-ports",
    name: "监听端口",
    command: "ss -tulnp",
    category: "网络",
    description: "查看 TCP / UDP 监听端口",
    requiresInput: false,
  },
  {
    id: "builtin-ping",
    name: "连通性",
    command: "ping -c 4 <主机>",
    category: "网络",
    description: "发送 4 个 ICMP 包；先替换 <主机>",
    requiresInput: true,
  },
];
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run src/snippets/builtin-snippets.test.ts`
Expected: PASS — 3 tests.

- [ ] **Step 5: Commit**

```bash
git add src/snippets/builtin-snippets.ts src/snippets/builtin-snippets.test.ts
git commit -m "feat(ui): add the built-in command catalog"
```

---

### Task 2: 统一命令来源与发送行为

**Files:**
- Create: `src/snippets/quick-command.ts`
- Test: `src/snippets/quick-command.test.ts`
- Modify: `src/snippets/send-snippet.ts`
- Modify: `src/snippets/send-snippet.test.ts`
- Modify: `src/snippets/snippet-popover.ts`
- Modify: `src/snippets/snippet-popover.test.ts`
- Modify: `src/main.ts`

**Interfaces:**
- Consumes: `BuiltinSnippet`, `BUILTIN_SNIPPETS` from Task 1; `Snippet` from `src/ipc/types.ts`.
- Produces:
  ```ts
  export type QuickCommandSource = "builtin" | "user";
  export interface QuickCommand {
    id: string;
    name: string;
    command: string;
    category: string;
    description: string;
    source: QuickCommandSource;
    requiresInput: boolean;
  }
  export function fromUserSnippet(snippet: Snippet): QuickCommand;
  export function fromBuiltinSnippet(snippet: BuiltinSnippet): QuickCommand;
  ```
- Changes `SnippetActions` to `insert(command: QuickCommand)` / `run(command: QuickCommand)`.
- Changes `SnippetSendOptions.snippet` to `command: QuickCommand`; `onUsed` fires only for `source === "user"`.

- [ ] **Step 1: Write the failing mapping tests**

Create `src/snippets/quick-command.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import type { Snippet } from "../ipc/types";
import { fromBuiltinSnippet, fromUserSnippet } from "./quick-command";

const snippet: Snippet = {
  id: "s-1",
  name: "查看磁盘",
  command: "df -h",
  category: "系统",
  description: "水位",
  lastUsedAt: null,
  createdAt: "2026-11-26T00:00:00.000Z",
  updatedAt: "2026-11-26T00:00:00.000Z",
};

describe("QuickCommand mapping", () => {
  it("maps a user snippet to a user command", () => {
    expect(fromUserSnippet(snippet)).toEqual({
      id: "s-1",
      name: "查看磁盘",
      command: "df -h",
      category: "系统",
      description: "水位",
      source: "user",
      requiresInput: false,
    });
  });

  it("maps a built-in and keeps its placeholder flag", () => {
    expect(
      fromBuiltinSnippet({
        id: "builtin-1",
        name: "Docker 日志",
        command: "docker logs <容器名>",
        category: "Docker",
        description: "日志",
        requiresInput: true,
      }),
    ).toMatchObject({
      id: "builtin-1",
      source: "builtin",
      requiresInput: true,
    });
  });
});
```

- [ ] **Step 2: Run the mapping tests to verify they fail**

Run: `npx vitest run src/snippets/quick-command.test.ts`
Expected: FAIL — cannot resolve `./quick-command`.

- [ ] **Step 3: Implement `quick-command.ts`**

Create `src/snippets/quick-command.ts`:

```ts
import type { Snippet } from "../ipc/types";
import type { BuiltinSnippet } from "./builtin-snippets";

export type QuickCommandSource = "builtin" | "user";

/** Display model shared by built-in and user snippets. */
export interface QuickCommand {
  id: string;
  name: string;
  command: string;
  category: string;
  description: string;
  source: QuickCommandSource;
  requiresInput: boolean;
}

export function fromUserSnippet(snippet: Snippet): QuickCommand {
  return {
    id: snippet.id,
    name: snippet.name,
    command: snippet.command,
    category: snippet.category,
    description: snippet.description,
    source: "user",
    requiresInput: false,
  };
}

export function fromBuiltinSnippet(snippet: BuiltinSnippet): QuickCommand {
  return {
    id: snippet.id,
    name: snippet.name,
    command: snippet.command,
    category: snippet.category,
    description: snippet.description,
    source: "builtin",
    requiresInput: snippet.requiresInput,
  };
}
```

Run: `npx vitest run src/snippets/quick-command.test.ts`
Expected: PASS — 2 tests.

- [ ] **Step 4: Update send tests for source-aware usage tracking**

In `src/snippets/send-snippet.test.ts`:

- Replace the `snippet` fixture with a `command: QuickCommand` fixture containing `source: "user"` and `requiresInput: false`.
- Rename the options field from `snippet` to `command` in the `sendSnippet` call.
- Add an optional `source` to `setup()` defaulting to `"user"` and build the command with it.
- Add this test:

```ts
it("does not record a built-in command as used", () => {
  const { write, onUsed } = setup({ source: "builtin" });

  expect(write).toHaveBeenCalledWith("tab-1", "df -h");
  expect(onUsed).not.toHaveBeenCalled();
});
```

Run: `npx vitest run src/snippets/send-snippet.test.ts`
Expected: FAIL — the built-in case still calls `onUsed`, and/or the old `snippet` option is gone.

- [ ] **Step 5: Implement source-aware sending**

In `src/snippets/send-snippet.ts`:

- Import `type QuickCommand` from `./quick-command`.
- Change `SnippetSendOptions.snippet: Snippet` to `command: QuickCommand`.
- Write `options.command.command` (with `\r` when executing).
- Call `options.onUsed(options.command.id)` only when `options.command.source === "user"`.

Run: `npx vitest run src/snippets/send-snippet.test.ts`
Expected: PASS — all cases including built-in skip.

- [ ] **Step 6: Update the popover test expectations to prove user source**

In `src/snippets/snippet-popover.test.ts`, in the insert and run tests, change the expected object to include `source: "user"`:

```ts
expect.objectContaining({ id: "a", command: "df -h", source: "user" })
```

Run: `npx vitest run src/snippets/snippet-popover.test.ts`
Expected: FAIL — actions currently receive raw `Snippet` objects without `source`.

- [ ] **Step 7: Map user snippets before invoking actions and update main**

In `src/snippets/snippet-popover.ts`:

- Import `fromUserSnippet`, `type QuickCommand`.
- Change `SnippetActions` to:
  ```ts
  export interface SnippetActions {
    insert(command: QuickCommand): void;
    run(command: QuickCommand): void;
  }
  ```
- In `activate`, pass `fromUserSnippet(snippet)` to the action.

In `src/main.ts`:

- Import `type QuickCommand` from `./snippets/quick-command`; drop the now-unused `type Snippet` import if nothing else uses it.
- Change `send` to accept `QuickCommand`, and call `sendSnippet({ command, execute, ... })`.
- Keep `onUsed: (id) => void snippetStore.markUsed(id)`; `sendSnippet` now gates it by source.

Run: `npx vitest run src/snippets/snippet-popover.test.ts src/snippets/send-snippet.test.ts`
Expected: PASS.

Run: `npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 8: Commit**

```bash
git add src/snippets/quick-command.ts src/snippets/quick-command.test.ts src/snippets/send-snippet.ts src/snippets/send-snippet.test.ts src/snippets/snippet-popover.ts src/snippets/snippet-popover.test.ts src/main.ts
git commit -m "refactor(ui): distinguish built-in and user commands"
```

---

### Task 3: 内置/我的双页签与只读卡片

**Files:**
- Modify: `src/snippets/snippet-popover.ts`
- Modify: `src/snippets/snippet-popover.test.ts`
- Modify: `src/styles/views/snippets.css`

**Interfaces:**
- Consumes: `BUILTIN_SNIPPETS`, `fromBuiltinSnippet`, `fromUserSnippet`, `QuickCommand`.
- Produces on `SnippetPopoverOptions`:
  ```ts
  builtins?: readonly BuiltinSnippet[]; // defaults to BUILTIN_SNIPPETS
  ```

- [ ] **Step 1: Write the failing tab and built-in tests**

In `src/snippets/snippet-popover.test.ts`:

- Add a `builtin()` helper and a small test catalog:
  ```ts
  const builtins = [
    builtin("builtin-logs", "Docker 日志", {
      command: "docker logs <容器名>",
      category: "Docker",
      description: "跟踪容器日志",
      requiresInput: true,
    }),
    builtin("builtin-df", "磁盘占用", {
      command: "df -h",
      category: "系统",
      description: "查看磁盘",
    }),
    builtin("builtin-ping", "连通性", {
      command: "ping -c 4 <主机>",
      category: "网络",
      description: "测试连通性",
      requiresInput: true,
    }),
  ];
  ```
- Change `mount` to `mount(initial?: Snippet[], catalog: readonly BuiltinSnippet[] = builtins)` and pass `builtins: catalog` to `new SnippetPopover`.
- Add a helper:
  ```ts
  function openMine(popover: SnippetPopover): void {
    popover.element
      .querySelector<HTMLButtonElement>('.qs-snippet-tab[data-tab="mine"]')!
      .click();
  }
  ```
- Update every existing user-command test to call `openMine(popover)` after opening.
- Change the empty-state test to expect `"还没有自己的快捷命令"` and the hint about copying from 内置.
- Add:

```ts
it("opens on the built-in tab with read-only cards", async () => {
  const { popover } = await mount();
  popover.button.click();

  const builtinTab = popover.element.querySelector<HTMLElement>(
    '.qs-snippet-tab[data-tab="builtin"]',
  )!;
  expect(builtinTab.getAttribute("aria-selected")).toBe("true");
  expect(popover.element.querySelector(".qs-snippet-count")?.textContent).toBe("3");
  expect(popover.element.querySelectorAll(".qs-snippet-card")).toHaveLength(3);
  expect(popover.element.textContent).toContain("内置");
  expect(popover.element.querySelector(".qs-snippet-edit")).toBeNull();
  expect(popover.element.querySelector(".qs-snippet-delete")).toBeNull();
  expect(popover.element.querySelectorAll(".qs-snippet-copy")).toHaveLength(3);
});

it("keeps each tab's search and category independent", async () => {
  const { popover } = await mount();
  popover.button.click();

  type(searchInput(popover), "docker");
  popover.element
    .querySelector<HTMLButtonElement>('.qs-snippet-chip[data-category="Docker"]')!
    .click();
  expect(popover.element.querySelectorAll(".qs-snippet-card")).toHaveLength(1);

  openMine(popover);
  expect(searchInput(popover).value).toBe("");
  expect(popover.element.querySelector(".qs-snippet-count")?.textContent).toBe("2");
  expect(
    popover.element
      .querySelector<HTMLElement>('.qs-snippet-chip[data-category="全部"]')!
      .getAttribute("aria-pressed"),
  ).toBe("true");

  type(searchInput(popover), "磁盘");
  popover.element
    .querySelector<HTMLButtonElement>('.qs-snippet-chip[data-category="系统"]')!
    .click();
  expect(popover.element.querySelectorAll(".qs-snippet-card")).toHaveLength(1);

  popover.element
    .querySelector<HTMLButtonElement>('.qs-snippet-tab[data-tab="builtin"]')!
    .click();
  expect(searchInput(popover).value).toBe("docker");
  expect(
    popover.element
      .querySelector<HTMLElement>('.qs-snippet-chip[data-category="Docker"]')!
      .getAttribute("aria-pressed"),
  ).toBe("true");
  expect(popover.element.querySelectorAll(".qs-snippet-card")).toHaveLength(1);
});

it("disables run for built-ins that need input but still inserts them", async () => {
  const { popover, actions } = await mount();
  popover.button.click();

  const logs = cardByText(popover, "Docker 日志");
  const play = logs.querySelector<HTMLButtonElement>(".qs-snippet-play")!;
  expect(play.disabled).toBe(true);
  play.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  expect(actions.run).not.toHaveBeenCalled();

  logs.click();
  expect(actions.insert).toHaveBeenCalledWith(
    expect.objectContaining({ id: "builtin-logs", source: "builtin" }),
  );
  expect(actions.run).not.toHaveBeenCalled();
  expect(popover.element.hidden).toBe(true);
});

it("runs built-ins without placeholders", async () => {
  const { popover, actions } = await mount();
  popover.button.click();

  cardByText(popover, "磁盘占用")
    .querySelector<HTMLButtonElement>(".qs-snippet-play")!
    .click();
  expect(actions.run).toHaveBeenCalledWith(
    expect.objectContaining({ id: "builtin-df", source: "builtin" }),
  );
  expect(actions.insert).not.toHaveBeenCalled();
});
```

Run: `npx vitest run src/snippets/snippet-popover.test.ts`
Expected: FAIL — no tabs, no built-in cards, old empty text.

- [ ] **Step 2: Implement tabs, filters and read-only cards**

In `src/snippets/snippet-popover.ts`:

- Add `builtins` to options, defaulting to `BUILTIN_SNIPPETS`.
- State:
  ```ts
  type SnippetTab = "builtin" | "mine";
  private tab: SnippetTab = "builtin";
  private readonly searches = { builtin: "", mine: "" };
  private readonly categories = { builtin: ALL_CATEGORIES, mine: ALL_CATEGORIES };
  ```
- Build a static `.qs-snippet-tabs` container between the header and search:
  - `role="tablist"`, `aria-label="快捷命令来源"`.
  - Two buttons `.qs-snippet-tab` with `data-tab="builtin" | "mine"`, `role="tab"`, text `内置` / `我的`.
  - Keep references in `tabButtons`.
  - Click selects the tab; ArrowLeft/ArrowRight toggles and focuses the other tab.
- `selectTab(tab)` sets `this.tab` and calls `render()`.
- `render()`:
  - Count = `commandsFor(activeTab).length`.
  - Update tab classes, `aria-selected`, `tabIndex`.
  - Set `searchInput.value = searches[tab]`; set placeholder `搜索内置命令…` / `搜索我的命令…`.
  - Render chips and list for the active tab only.
- `commandsFor(tab)`:
  - builtin: `this.builtins.map(fromBuiltinSnippet)`
  - mine: `store.snapshot().snippets.map(fromUserSnippet)`
- `renderChips()` uses `commandsFor(tab)` categories; reset only the active tab's category when it disappears.
- `visibleCommands()` filters `commandsFor(tab)` by active tab's category and search across name/command/category/description.
- `renderList()`:
  - built-in tab, empty result: `没有匹配的内置命令`
  - mine tab, no snippets: title `还没有自己的快捷命令`, hint `从“内置”复制一条，或点击右上角 + 新建。`
  - mine tab, filtered empty: `没有匹配的快捷命令`
- Card title row: name, then for `source === "builtin"` a `.qs-snippet-source` span `内置`, then category.
- Actions:
  - always insert + play; play is `disabled` when `requiresInput`, title `先填入并替换占位符后再执行`.
  - `bindAction` must ignore disabled buttons so a dispatched click cannot run them.
  - builtin: add `.qs-snippet-copy` with `i-copy`; no edit/delete.
  - user: edit/delete as today.
- Empty state helper supports an optional hint:
  ```ts
  private empty(message: string, hint?: string): HTMLElement
  ```
  with `.qs-snippet-empty-title` and `.qs-snippet-empty-hint`.
- Update the class doc comment to mention the two tabs.

- [ ] **Step 3: Add styles**

In `src/styles/views/snippets.css`, add under `@layer views`:

```css
.qs-snippet-tabs {
  flex: none;
  display: flex;
  gap: 2px;
  padding: 0 var(--qs-space-3) var(--qs-space-2);
}
.qs-snippet-tab {
  height: 26px;
  padding: 0 12px;
  border: 1px solid transparent;
  border-radius: var(--qs-radius-sm);
  background: transparent;
  color: var(--qs-color-text-muted);
  font-size: var(--qs-fs-md);
  cursor: pointer;
  transition: color var(--qs-t-fast), background var(--qs-t-fast),
    border-color var(--qs-t-fast);
}
.qs-snippet-tab:hover {
  background: var(--qs-color-surface-hover);
  color: var(--qs-color-text);
}
.qs-snippet-tab.is-active {
  background: var(--qs-color-accent-soft);
  border-color: var(--qs-color-accent-border);
  color: var(--qs-color-accent);
}
.qs-snippet-source {
  flex: none;
  padding: 1px 6px;
  border: 1px solid var(--qs-color-border);
  border-radius: 999px;
  background: var(--qs-color-surface-2);
  color: var(--qs-color-text-faint);
  font-size: var(--qs-fs-xs);
}
.qs-snippet-empty-title {
  color: var(--qs-color-text-muted);
}
.qs-snippet-empty-hint {
  margin-top: var(--qs-space-1);
  font-size: var(--qs-fs-sm);
}
.qs-snippet-play:disabled {
  pointer-events: auto;
}
```

- [ ] **Step 4: Run focused tests and typecheck**

Run: `npx vitest run src/snippets/snippet-popover.test.ts src/snippets/quick-command.test.ts src/snippets/send-snippet.test.ts`
Expected: PASS.

Run: `npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 5: Run the full frontend suite**

Run: `npm test -- --run`
Expected: PASS, with the new tests added to the baseline count.

- [ ] **Step 6: Commit**

```bash
git add src/snippets/snippet-popover.ts src/snippets/snippet-popover.test.ts src/styles/views/snippets.css
git commit -m "feat(ui): add built-in and mine quick command tabs"
```

---

### Task 4: 复制内置命令到“我的”

**Files:**
- Modify: `src/snippets/snippet-popover.ts`
- Modify: `src/snippets/snippet-popover.test.ts`
- Modify: `docs/ROADMAP.md`

**Interfaces:**
- Consumes: `QuickCommand`, `SnippetStore.create`, existing `openForm`.
- Produces: `.qs-snippet-copy` action; `openForm(existing: Snippet | null, seed?: QuickCommand)`.

- [ ] **Step 1: Write the failing copy tests**

Add to `src/snippets/snippet-popover.test.ts`:

```ts
it("copies a built-in into my commands with a prefilled dialog", async () => {
  const { popover, createSnippet } = await mount();
  popover.button.click();

  cardByText(popover, "Docker 日志")
    .querySelector<HTMLButtonElement>(".qs-snippet-copy")!
    .click();
  const dialog = document.querySelector<HTMLElement>(".qs-dialog")!;
  expect(dialog.textContent).toContain("复制为我的快捷命令");
  expect(dialog.querySelector<HTMLInputElement>("#snippet-name")!.value).toBe(
    "Docker 日志（副本）",
  );
  expect(dialog.querySelector<HTMLInputElement>("#snippet-category")!.value).toBe(
    "Docker",
  );
  expect(dialog.querySelector<HTMLTextAreaElement>("#snippet-command")!.value).toBe(
    "docker logs <容器名>",
  );
  expect(
    dialog.querySelector<HTMLInputElement>("#snippet-description")!.value,
  ).toBe("跟踪容器日志");

  dialog.querySelector<HTMLButtonElement>(".qs-snippet-save")!.click();
  await flush();

  expect(createSnippet).toHaveBeenCalledWith({
    name: "Docker 日志（副本）",
    category: "Docker",
    command: "docker logs <容器名>",
    description: "跟踪容器日志",
  });
  expect(
    popover.element
      .querySelector<HTMLElement>('.qs-snippet-tab[data-tab="mine"]')!
      .getAttribute("aria-selected"),
  ).toBe("true");
  expect(popover.element.textContent).toContain("Docker 日志（副本）");

  popover.element
    .querySelector<HTMLButtonElement>('.qs-snippet-tab[data-tab="builtin"]')!
    .click();
  expect(popover.element.textContent).toContain("Docker 日志");
  expect(popover.element.querySelector(".qs-snippet-edit")).toBeNull();
});

it("does not create anything when the copy dialog is cancelled", async () => {
  const { popover, createSnippet } = await mount();
  popover.button.click();

  cardByText(popover, "Docker 日志")
    .querySelector<HTMLButtonElement>(".qs-snippet-copy")!
    .click();
  document.querySelector<HTMLButtonElement>(".qs-snippet-cancel")!.click();
  await flush(2);

  expect(createSnippet).not.toHaveBeenCalled();
  expect(
    popover.element
      .querySelector<HTMLElement>('.qs-snippet-tab[data-tab="builtin"]')!
      .getAttribute("aria-selected"),
  ).toBe("true");
});
```

Run: `npx vitest run src/snippets/snippet-popover.test.ts`
Expected: FAIL — `.qs-snippet-copy` does not exist.

- [ ] **Step 2: Implement copy**

In `src/snippets/snippet-popover.ts`:

- Add a copy action for built-in cards:
  - `.qs-snippet-copy`, icon `i-copy`, label `复制 ${name}`.
  - `bindAction(copy, () => this.openForm(null, command))`.
- Extend `openForm(existing: Snippet | null, seed?: QuickCommand)`:
  - Title: `编辑快捷命令` / `复制为我的快捷命令` / `新建快捷命令`.
  - Values: `existing` first, otherwise `seed` with `name: `${seed.name}（副本）``.
  - After a successful create or copy:
    - Set `this.tab = "mine"`.
    - Reset `this.searches.mine = ""` and `this.categories.mine = ALL_CATEGORIES`.
    - Call `this.render()`.
    - Then `dialog.close()` (focus returns to the search input).
  - After update or a plain new snippet, keep the current tab but still switch to mine for `existing === null`.
- Keep the existing validation and error behavior unchanged.

- [ ] **Step 3: Run focused tests**

Run: `npx vitest run src/snippets/snippet-popover.test.ts src/snippets/builtin-snippets.test.ts src/snippets/quick-command.test.ts src/snippets/send-snippet.test.ts`
Expected: PASS.

- [ ] **Step 4: Update the roadmap**

In `docs/ROADMAP.md`, under M4:

- Mark 快捷命令 as including built-in commands:
  `- 快捷命令（已交付：内置命令只读目录 + 内置/我的双页签 + 复制；用户片段 SQLite 持久化）`
- Update the current frontend test count after the full run.

- [ ] **Step 5: Run all gates**

```bash
npm test -- --run
npm run build
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
```

Expected: frontend count increases by the new tests; all green; no Rust changes beyond the existing suite.

- [ ] **Step 6: Commit**

```bash
git add src/snippets/snippet-popover.ts src/snippets/snippet-popover.test.ts docs/ROADMAP.md
git commit -m "feat(ui): copy built-in quick commands"
```
