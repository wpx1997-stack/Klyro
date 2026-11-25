# SFTP 文件区左侧/底部布局 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 SFTP 文件区可以在左侧与底部之间切换；底部用整窗宽度显示文件名，可上下拖拽调高度、可折叠隐藏；左侧窄栏优先显示文件名。

**Architecture:** `WorkspaceView` 持有全局放置方式和两套尺寸（左侧宽度、底部高度），pane 通过 `is-sftp-bottom` 类切换 flex 方向，分隔条按方向改用横向/纵向拖拽。`SftpPanel` 增加放置方式按钮和窄栏行渲染（隐藏权限列、压缩时间）。所有状态存 localStorage，切换只改布局，不重建面板。

**Tech Stack:** TypeScript、原生 DOM、CSS（语义 token）、Vitest + jsdom、xterm（现有 ResizeObserver 自动 fit）。

**Spec:** `docs/superpowers/specs/2026-11-25-sftp-panel-placement-design.md`

## Global Constraints

- 中文 UI 文案；样式只用语义 token；不得修改 `prototype/`。
- 左侧：默认 25%，范围 18%–40%；底部：默认 35%，范围 22%–55%，`min-height: 160px`。
- 放置方式是全局设置：`quickshell.sftp.placement` = `left` | `bottom`，默认 `left`。
- 尺寸分开保存：`quickshell.sftp.width`、`quickshell.sftp.height`。
- 切换布局或折叠不得重置面板路径、选择、过滤、传输任务或行数据。
- 既有 411 项前端测试、Rust 测试、`tsc`、样式检查、生产构建保持通过。

## Review Focus

- 底部分隔条拖到边界外时仍夹在 22%–55%，松手后刷新/重启仍保持。
- 切换布局或折叠时面板实例、路径和行不重建，任务状态不丢失。
- 底部折叠后终端占满，展开恢复折叠前高度。
- 非法 placement 存储值回退到左侧。
- 左侧压缩时间跨年时只显示日期；行悬停提示仍含完整时间和权限。

---

### Task 1: Workspace 放置方式、高度与分隔条

**Files:**
- Create: `src/sftp/placement.ts`
- Modify: `src/workspace/workspace.ts`
- Test: `src/workspace/workspace.test.ts`

**Interfaces:**
- Consumes: `SftpPlacement` from `src/sftp/placement.ts`.
- Produces:
  - `WorkspaceView.sftpPlacement: SftpPlacement`（getter）
  - `WorkspaceView.sftpHeightPercent: number`（getter）
  - `WorkspaceView.setSftpPlacement(placement: SftpPlacement): SftpPlacement`
  - `WorkspaceView.setSftpHeight(percent: number): number`
  - `SftpPanelLike.setPlacement?(placement: SftpPlacement): void`
- Constants in `workspace.ts`: `SFTP_HEIGHT_STORAGE_KEY = "quickshell.sftp.height"`, `SFTP_MIN_HEIGHT = 22`, `SFTP_MAX_HEIGHT = 55`, default height 35.

- [ ] **Step 1: Write failing tests**

Add `setPlacement: vi.fn()` to `FakeSftpPanel`, then append to `describe("workspace sftp layout")`:

```ts
it("switches the file panel below the terminal and restores it left", () => {
  const { view, workspaceStore, panels } = mountWithSftp();
  workspaceStore.addTab(tab({ id: "t1", sessionId: "s1" }));
  const pane = view.element.querySelector<HTMLElement>(".qs-workspace-pane")!;
  const host = pane.querySelector<HTMLElement>(".qs-pane-sftp")!;
  const resizer = pane.querySelector<HTMLElement>(".qs-pane-resizer")!;

  expect(view.sftpPlacement).toBe("left");
  expect(pane.classList.contains("is-sftp-bottom")).toBe(false);

  expect(view.setSftpPlacement("bottom")).toBe("bottom");
  expect(pane.classList.contains("is-sftp-bottom")).toBe(true);
  expect(host.style.flexBasis).toBe("35%");
  expect(resizer.getAttribute("aria-orientation")).toBe("horizontal");
  expect(resizer.getAttribute("aria-label")).toBe("调整文件区高度");
  expect(panels[0].setPlacement).toHaveBeenLastCalledWith("bottom");

  expect(view.setSftpPlacement("left")).toBe("left");
  expect(pane.classList.contains("is-sftp-bottom")).toBe(false);
  expect(host.style.flexBasis).toBe("25%");
  expect(resizer.getAttribute("aria-orientation")).toBe("vertical");
});

it("clamps and restores the persisted bottom height", () => {
  const first = mountWithSftp();
  first.workspaceStore.addTab(tab({ id: "t1", sessionId: "s1" }));
  first.view.setSftpPlacement("bottom");
  expect(first.view.setSftpHeight(90)).toBe(55);
  expect(first.view.setSftpHeight(5)).toBe(22);
  expect(first.view.setSftpHeight(41)).toBe(41);

  const second = mountWithSftp();
  second.workspaceStore.addTab(tab({ id: "t2", sessionId: "s1" }));
  expect(second.view.sftpPlacement).toBe("bottom");
  expect(second.view.sftpHeightPercent).toBe(41);
  expect(
    second.view.element.querySelector<HTMLElement>(".qs-pane-sftp")!.style
      .flexBasis,
  ).toBe("41%");

  localStorage.setItem("quickshell.sftp.height", "90");
  const third = mountWithSftp();
  third.workspaceStore.addTab(tab({ id: "t3", sessionId: "s1" }));
  expect(third.view.sftpHeightPercent).toBe(55);

  localStorage.setItem("quickshell.sftp.placement", "right");
  const fourth = mountWithSftp();
  fourth.workspaceStore.addTab(tab({ id: "t4", sessionId: "s1" }));
  expect(fourth.view.sftpPlacement).toBe("left");
});

it("drags the bottom divider by clientY and clamps it", () => {
  const { view, workspaceStore } = mountWithSftp();
  workspaceStore.addTab(tab({ id: "t1", sessionId: "s1" }));
  const pane = view.element.querySelector<HTMLElement>(".qs-workspace-pane")!;
  const resizer = pane.querySelector<HTMLElement>(".qs-pane-resizer")!;
  view.setSftpPlacement("bottom");
  vi.spyOn(pane, "getBoundingClientRect").mockReturnValue({
    top: 0,
    bottom: 1000,
    height: 1000,
    left: 0,
    right: 1000,
    width: 1000,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  } as DOMRect);

  resizer.dispatchEvent(
    new MouseEvent("mousedown", { button: 0, clientY: 650, bubbles: true }),
  );
  window.dispatchEvent(new MouseEvent("mousemove", { clientY: 700 }));
  expect(view.sftpHeightPercent).toBe(30);
  window.dispatchEvent(new MouseEvent("mousemove", { clientY: 990 }));
  expect(view.sftpHeightPercent).toBe(22);
  window.dispatchEvent(new MouseEvent("mouseup"));
  expect(resizer.getAttribute("aria-valuenow")).toBe("22");
});

it("resizes the bottom panel with ArrowUp/ArrowDown", () => {
  const { view, workspaceStore } = mountWithSftp();
  workspaceStore.addTab(tab({ id: "t1", sessionId: "s1" }));
  const resizer = view.element.querySelector<HTMLElement>(
    ".qs-pane-resizer",
  )!;
  view.setSftpPlacement("bottom");

  resizer.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "ArrowUp",
      bubbles: true,
      cancelable: true,
    }),
  );
  expect(view.sftpHeightPercent).toBe(37);
  resizer.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "ArrowDown",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    }),
  );
  expect(view.sftpHeightPercent).toBe(32);
});

it("collapses the bottom panel to the rail and restores its height", () => {
  const { view, workspaceStore } = mountWithSftp();
  workspaceStore.addTab(tab({ id: "t1", sessionId: "s1" }));
  const pane = view.element.querySelector<HTMLElement>(".qs-workspace-pane")!;
  const host = pane.querySelector<HTMLElement>(".qs-pane-sftp")!;
  const rail = pane.querySelector<HTMLElement>(".qs-pane-sftp-expand")!;
  view.setSftpPlacement("bottom");
  view.setSftpHeight(40);

  view.setSftpCollapsed("t1", true);
  expect(host.hidden).toBe(true);
  expect(rail.hidden).toBe(false);
  expect(pane.classList.contains("is-sftp-bottom")).toBe(true);

  rail.querySelector<HTMLButtonElement>("button")!.click();
  expect(host.hidden).toBe(false);
  expect(host.style.flexBasis).toBe("40%");
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test -- --run src/workspace/workspace.test.ts`
Expected: FAIL because `sftpPlacement`, `setSftpPlacement`, `setSftpHeight` do not exist.

- [ ] **Step 3: Implement the placement model**

1. Create `src/sftp/placement.ts`:

```ts
/** Where the workspace mounts the SFTP file panel. */
export type SftpPlacement = "left" | "bottom";
```

2. In `src/workspace/workspace.ts`, import `type { SftpPlacement }` from `../sftp/placement`, then add storage/read/clamp helpers mirroring the width helpers:
   - `SFTP_HEIGHT_STORAGE_KEY`, `SFTP_MIN_HEIGHT = 22`, `SFTP_MAX_HEIGHT = 55`.
   - `clampSftpHeight(percent)` defaults to 35.
   - `readStoredSftpHeight()`, `storeSftpHeight(percent)`.
   - `readStoredSftpPlacement()` returns `"bottom"` only for that stored value, else `"left"`.
   - `storeSftpPlacement(placement)`.
3. Add fields `private placement: SftpPlacement = readStoredSftpPlacement();` and `private heightPercent = readStoredSftpHeight();`.
4. Add getters `sftpPlacement` and `sftpHeightPercent`.
5. Add `setSftpPlacement(placement)`:
   - Normalize to `"left"`/`"bottom"`, store it, update every pane:
     - toggle `is-sftp-bottom` on the pane;
     - call `panel.setPlacement?.(placement)`;
     - apply the matching size (`applySftpSize(pane)` helper) and resizer ARIA.
   - Return the placement.
6. Add `setSftpHeight(percent)`:
   - Clamp, store, update bottom panes' `host.style.flexBasis` and bottom resizer ARIA; return clamped.
7. Refactor `setSftpWidth` to update hosts/resizers only when placement is `left`; add a private `applySftpSize` used by pane creation and placement changes.
8. In `createPane`:
   - set `pane.classList.toggle("is-sftp-bottom", this.placement === "bottom")`;
   - set `host.style.flexBasis` to the active size;
   - configure the resizer with the active orientation/label/ARIA (horizontal + “调整文件区高度” in bottom mode, vertical + “调整文件树宽度” in left mode);
   - call `panel.setPlacement?.(this.placement)` after creating the panel.
9. `startResize` branches on placement: bottom uses `((rect.bottom - moveEvent.clientY) / rect.height) * 100` and `setSftpHeight`; left keeps `clientX`.
10. `handleResizeKeydown` branches: bottom handles `ArrowUp` (increase) / `ArrowDown` (decrease); left keeps left/right. Keep the Shift multiplier and `preventDefault` only for handled keys.
11. Add `setPlacement?(placement: SftpPlacement): void;` to `SftpPanelLike`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test -- --run src/workspace/workspace.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/workspace/workspace.ts src/workspace/workspace.test.ts
git commit -m "feat(ui): add bottom sftp panel placement"
```

---

### Task 2: Panel 切换按钮与窄栏行渲染

**Files:**
- Modify: `src/sftp/panel.ts`
- Test: `src/sftp/panel.test.ts`

**Interfaces:**
- Consumes: `SftpPlacement` from `src/sftp/placement.ts` (Task 1).
- Produces:
  - `SftpPanelOptions.onTogglePlacement?: () => void`
  - `SftpPanel.setPlacement(placement: SftpPlacement): void`
  - `formatModified(modified: number | null, compact?: boolean): string`
  - Panel root classes `is-placement-left` / `is-placement-bottom`; button class `qs-sftp-placement`.

- [ ] **Step 1: Write failing tests**

Append to `src/sftp/panel.test.ts`:

```ts
it("formats compact dates by current year", () => {
  const now = new Date();
  const sameYear = new Date(now.getFullYear(), 4, 6, 7, 8).getTime() / 1000;
  expect(formatModified(sameYear, true)).toBe("05-06");
  const otherYear = new Date(2001, 0, 2, 3, 4).getTime() / 1000;
  expect(formatModified(otherYear, true)).toBe("01-01-02");
});

it("uses compact rows on the left and full rows below", async () => {
  const { api } = fakeApi();
  const panel = new SftpPanel({ api });
  document.body.append(panel.element);
  await panel.open("term-1", "/home/qs");

  expect(panel.element.classList.contains("is-placement-left")).toBe(true);
  const row = panel.element.querySelector<HTMLElement>(
    '.qs-sftp-row[data-path="/home/qs/README.md"]',
  )!;
  expect(row.querySelector(".qs-sftp-time")!.textContent).toBe(
    formatModified(1_700_000_000, true),
  );
  expect(row.title).toContain(formatModified(1_700_000_000, false));
  expect(row.title).toContain("权限 644");

  panel.setPlacement("bottom");
  expect(panel.element.classList.contains("is-placement-bottom")).toBe(true);
  const bottomRow = panel.element.querySelector<HTMLElement>(
    '.qs-sftp-row[data-path="/home/qs/README.md"]',
  )!;
  expect(bottomRow.querySelector(".qs-sftp-time")!.textContent).toBe(
    formatModified(1_700_000_000, false),
  );
});

it("toggles placement through the toolbar button", () => {
  const { api } = fakeApi();
  const onTogglePlacement = vi.fn();
  const panel = new SftpPanel({ api, onTogglePlacement });
  document.body.append(panel.element);

  panel.element
    .querySelector<HTMLButtonElement>(".qs-sftp-placement")!
    .click();

  expect(onTogglePlacement).toHaveBeenCalledTimes(1);
});

it("updates the placement button when set externally", () => {
  const { api } = fakeApi();
  const panel = new SftpPanel({ api });
  document.body.append(panel.element);

  panel.setPlacement("bottom");
  const button = panel.element.querySelector<HTMLButtonElement>(
    ".qs-sftp-placement",
  )!;
  expect(button.title).toBe("文件区移至左侧");
  expect(button.querySelector("use")!.getAttribute("href")).toBe(
    "#i-panel-left",
  );
});
```

Import `formatModified` from `./panel` in the test file.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test -- --run src/sftp/panel.test.ts`
Expected: FAIL because `formatModified` has no compact argument, `setPlacement` and the button do not exist.

- [ ] **Step 3: Implement**

1. In `panel.ts`:
   - Add `onTogglePlacement?: () => void` to `SftpPanelOptions`.
   - Add `private placementValue: SftpPlacement = "left";` and `private readonly placementButton: HTMLButtonElement;`.
   - In the constructor, create `this.placementButton = iconButton("i-panel-bottom", "文件区移至下方")`, add class `qs-sftp-placement`, click calls `this.options.onTogglePlacement?.()`, and insert it immediately before `collapseButton` in the toolbar.
   - Add `is-placement-left` to `this.element.classList` initially.
   - `setPlacement(placement)`:
     - set `placementValue`; toggle the two classes; update the button icon (`i-panel-bottom` when left, `i-panel-left` when bottom), title and `aria-label` (“文件区移至下方” / “文件区移至左侧”);
     - invalidate `renderedRowKey = ""` and call `render()` so time text changes;
     - return early only if the placement and class already match.
   - `formatModified(modified, compact = false)`: keep the existing full format; when compact, use `MM-DD` for the current year and `YY-MM-DD` for other years.
   - `createRow`: compute `const compact = this.placementValue === "left";`, pass it to `formatModified`, and set `row.title` to `${formatModified(modified, false)} · 权限 ${formatPermissions(mode)}` (append `· 符号链接` for symlinks). Keep the existing `title = "符号链接"` behavior by including that text.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test -- --run src/sftp/panel.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/sftp/panel.ts src/sftp/panel.test.ts
git commit -m "feat(ui): add sftp panel placement control"
```

---

### Task 3: 两种布局的样式、图标、接线与验收

**Files:**
- Modify: `index.html`
- Modify: `src/styles/views/workspace.css`
- Modify: `src/styles/views/sftp.css`
- Modify: `src/main.ts`
- Modify: `src/workspace/workspace.test.ts`
- Modify: `docs/ROADMAP.md`
- Modify: `docs/superpowers/specs/2026-11-25-sftp-panel-placement-design.md`

**Interfaces:**
- Consumes: Task 1 `SftpPlacement`/`setSftpPlacement`; Task 2 `onTogglePlacement`/`setPlacement`.
- Produces: working left/bottom layouts and a real-panel integration test.

- [ ] **Step 1: Add the icon and CSS**

1. Add to the sprite in `index.html` next to `i-panel-left`:

```html
<symbol id="i-panel-bottom" viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 15h18"/></symbol>
```

2. In `workspace.css` add:

```css
.qs-workspace-pane.is-sftp-bottom {
  flex-direction: column;
}
.qs-workspace-pane.is-sftp-bottom .qs-workspace-terminal { order: 0; }
.qs-workspace-pane.is-sftp-bottom .qs-pane-resizer { order: 1; }
.qs-workspace-pane.is-sftp-bottom .qs-pane-sftp {
  order: 2;
  min-height: 160px;
}
.qs-workspace-pane.is-sftp-bottom .qs-pane-sftp-expand { order: 3; }
.qs-workspace-pane.is-sftp-bottom .qs-pane-resizer {
  width: auto;
  height: 5px;
  cursor: row-resize;
  border-left: 0;
  border-right: 0;
  border-top: 1px solid var(--qs-color-border);
  border-bottom: 1px solid var(--qs-color-border);
}
.qs-workspace-pane.is-sftp-bottom .qs-pane-sftp-expand {
  width: auto;
  height: 22px;
  flex-direction: row;
  align-items: center;
  padding-top: 0;
  border-right: 0;
  border-top: 1px solid var(--qs-color-border);
}
```

3. In `sftp.css` add:

```css
.qs-workspace-pane.is-sftp-bottom .qs-sftp {
  border-right: 0;
  border-top: 1px solid var(--qs-color-border);
}
.qs-sftp.is-placement-left .qs-sftp-row {
  grid-template-columns: 15px minmax(0, 1fr) 52px 62px;
}
.qs-sftp.is-placement-left .qs-sftp-mode {
  display: none;
}
```

- [ ] **Step 2: Wire the toggle in `main.ts`**

Inside `createSftpPanel`, add:

```ts
onTogglePlacement: () =>
  workspaceView.setSftpPlacement(
    workspaceView.sftpPlacement === "left" ? "bottom" : "left",
  ),
```

- [ ] **Step 3: Write the integration test**

Append to `src/workspace/workspace.test.ts`:

```ts
it("keeps the panel state when switching placement through the real toolbar", async () => {
  const api = {
    sftpList: vi.fn(async () => ({
      entries: [
        {
          name: "a.txt",
          path: "/home/qs/a.txt",
          kind: "file" as const,
          size: 1,
          modified: null,
          mode: 0o644,
        },
      ],
      hiddenNonUtf8: 0,
    })),
    sftpCanonicalize: vi.fn(async () => "/home/qs"),
    sftpClose: vi.fn(async () => undefined),
  };
  const panels: SftpPanel[] = [];
  let mounted: ReturnType<typeof mount>;
  mounted = mount({
    createSftpPanel: () => {
      const panel = new SftpPanel({
        api,
        onTogglePlacement: () =>
          mounted.view.setSftpPlacement(
            mounted.view.sftpPlacement === "left" ? "bottom" : "left",
          ),
      });
      panels.push(panel);
      return panel;
    },
  });
  mounted.workspaceStore.addTab(tab({ id: "t1", sessionId: "s1" }));
  await panels[0].open("term-1", "/home/qs");

  panels[0].element
    .querySelector<HTMLButtonElement>(".qs-sftp-placement")!
    .click();

  expect(mounted.view.sftpPlacement).toBe("bottom");
  expect(panels[0].element.classList.contains("is-placement-bottom")).toBe(
    true,
  );
  expect(panels[0].store.snapshot().path).toBe("/home/qs");
  expect(panels[0].element.querySelectorAll(".qs-sftp-row")).toHaveLength(1);
});
```

- [ ] **Step 4: Update docs**

- `docs/ROADMAP.md`: add “SFTP 文件区左侧/底部布局切换（可拖拽/折叠）” to M4 scope.
- Design doc: 确认窄栏时间格式为 `MM-DD` / `YY-MM-DD`、文件名约多 50px，并把状态改为“已实现”。
- Record the final test counts in the ROADMAP acceptance line after the gates run.

- [ ] **Step 5: Run all gates**

Run:

```bash
npm test
npx tsc --noEmit
npm run check:styles
npm run build
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
```

Expected: all pass; frontend count increases from 411; Rust unchanged (106 + 62 + 16 + live ignored).

- [ ] **Step 6: Commit**

```bash
git add index.html src/styles/views/workspace.css src/styles/views/sftp.css src/main.ts src/workspace/workspace.test.ts docs/ROADMAP.md docs/superpowers/specs/2026-11-25-sftp-panel-placement-design.md
git commit -m "feat(ui): style and wire bottom sftp layout"
```
