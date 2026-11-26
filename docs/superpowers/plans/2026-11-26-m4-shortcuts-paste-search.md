# M4 收尾 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 补齐 M4 的搜索计数、风险粘贴确认、可持久化且可恢复默认的自定义快捷键。

**Architecture:** 终端内的搜索/复制/粘贴继续由 `xterm-view` 捕获处理，应用/工作区快捷键由一个 document 级 `ShortcutManager` 处理；两者共享 `src/shortcuts` 的键位定义、解析和校验。粘贴先用纯函数分析风险，再由对话框确认；快捷键覆盖项存入 `AppSettings`，运行时与默认值合并。

**Tech Stack:** TypeScript、原生 DOM、xterm.js 6 + SearchAddon、Vitest、Rust/Tauri、serde、CSS 语义 token。

**Spec:** `docs/superpowers/specs/2026-11-26-m4-shortcuts-paste-search-design.md`

## Global Constraints

- 中文 UI 文案；样式只用语义 token；不得修改 `prototype/`。
- `Mod` = Windows Ctrl / macOS Cmd；只支持 `Mod + 可选 Shift + 单键`，不支持 Alt、裸键、多段组合。
- `Mod+C`、`Mod+D`、`Mod+Z` 永远保留给终端。
- 粘贴风险确认不得改写、过滤或截断实际粘贴内容。
- 快捷键修改进入设置草稿，点“保存”才持久化；取消/关闭必须回滚。
- 旧设置 JSON 缺少新字段时必须保留原字段并补默认值。
- 保持既有前端 560 项测试、Rust 145/62/22 通过，以及 `tsc`、样式检查、构建、`cargo fmt/clippy` 通过。

## Review Focus

- 快捷键捕获/分发绝不能拦截 `Ctrl+C`、`Ctrl+D`、`Ctrl+Z`，也不能让终端输入被全局动作吞掉。
- 弹框、命令面板、菜单、终端搜索框打开时不能误触工作区快捷键。
- 自定义键保存后立即作用于已打开终端；取消设置必须回到原键位；保存失败时设置表也要回滚。
- 粘贴确认取消时不能发送任何字节；确认后内容必须与原剪贴板完全一致；连续粘贴只能有一次确认/一次发送。
- 搜索计数与高亮更新不能改变 PTY 尺寸；高亮背景必须是 xterm 接受的 opaque `#rrggbb`，不能抛渲染错误。
- 旧设置缺少 `shortcuts`/`confirmRiskyPaste` 时不能重置其他设置。

---

### Task 1: 设置模型与兼容

**Files:**
- Modify: `crates/quickshell-store/src/models.rs`
- Modify: `crates/quickshell-store/src/settings.rs`
- Modify: `src/ipc/types.ts`
- Modify: `src/lib/settings-draft.ts`
- Modify: `src/lib/settings-draft.test.ts`
- Modify: `src/store/app-store.test.ts`
- Modify: `src/views/settings-dialog.test.ts`

**Interfaces:**
- Produces:
  ```rust
  pub struct AppSettings {
      // existing fields…
      pub shortcuts: std::collections::BTreeMap<String, String>,
      pub confirm_risky_paste: bool,
  }
  ```
  ```ts
  interface AppSettings {
    // existing fields…
    confirmRiskyPaste: boolean;
    shortcuts: Record<string, string>;
  }
  ```

- [ ] **Step 1: Write failing Rust settings tests**

In `settings.rs` tests add:

```rust
#[test]
fn legacy_settings_add_defaults_without_resetting_fields() {
    let store = Store::open_in_memory().unwrap();
    store.set_setting_raw_for_test(
        "app",
        r#"{"theme":"light","accent":"blue","density":"compact",
        "terminalFont":"monospace","terminalFontSize":16,"terminalLineHeight":1.5,
        "terminalCursor":"bar","terminalCursorBlink":false,"scrollback":20000,
        "confirmClose":false}"#,
    ).unwrap();
    let settings = store.get_settings().unwrap();
    assert_eq!(settings.theme, ThemeSetting::Light);
    assert_eq!(settings.terminal_font_size, 16);
    assert!(settings.confirm_risky_paste);
    assert!(settings.shortcuts.is_empty());
}

#[test]
fn shortcut_overrides_are_trimmed_capped_and_roundtrip() {
    let mut store = Store::open_in_memory().unwrap();
    let mut settings = store.get_settings().unwrap();
    settings.confirm_risky_paste = false;
    for index in 0..80 {
        settings.shortcuts.insert(
            format!("action-{index}"),
            format!("Mod+Shift+{}", (b'A' + (index % 26) as u8) as char),
        );
    }
    settings.shortcuts.insert("  palette  ".into(), " Mod+K ".into());
    settings.shortcuts.insert("".into(), "Mod+X".into());
    let saved = store.update_settings(&settings).unwrap();
    assert!(!saved.confirm_risky_paste);
    assert_eq!(saved.shortcuts.len(), 64);
    assert_eq!(saved.shortcuts.get("palette").map(String::as_str), Some("Mod+K"));
}
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cargo test -p quickshell-store settings::tests`
Expected: FAIL — fields missing.

- [ ] **Step 3: Implement model + sanitization**

- Add `use std::collections::BTreeMap;`.
- Add fields with `#[serde(default)]` / `#[serde(default = "default_true")]` and a private `default_true()`.
- Default: empty map, `true`.
- `sanitized`: trim key/value; drop empty; key/value max 64 chars; keep at most 64 entries; rebuild a `BTreeMap`.
- Do not validate action IDs in Rust; frontend ignores unknown IDs.

- [ ] **Step 4: Update TypeScript model/defaults/draft**

- `AppSettings` add `confirmRiskyPaste: boolean; shortcuts: Record<string, string>;`.
- `DEFAULT_SETTINGS` add `confirmRiskyPaste: true, shortcuts: {}`.
- `cloneSettings` creates `{ ...settings, shortcuts: { ...settings.shortcuts } }`.
- `settingsEqual` compares `confirmRiskyPaste` and shortcut maps key-by-key.
- Update the two full settings fixtures (`app-store.test.ts`, `settings-dialog.test.ts`).
- Add draft tests: mutating `draft.shortcuts` does not mutate `base`; shortcut-only change makes `isDirty()` true; revert restores.

- [ ] **Step 5: Run focused tests**

Run: `cargo test -p quickshell-store settings::tests` and `npx vitest run src/lib/settings-draft.test.ts src/views/settings-dialog.test.ts src/store/app-store.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add crates/quickshell-store/src/models.rs crates/quickshell-store/src/settings.rs src/ipc/types.ts src/lib/settings-draft.ts src/lib/settings-draft.test.ts src/store/app-store.test.ts src/views/settings-dialog.test.ts
git commit -m "feat(settings): add shortcut overrides and paste guard flag"
```

---

### Task 2: 搜索匹配计数

**Files:**
- Modify: `src/terminal/search.ts`
- Modify: `src/terminal/search.test.ts`
- Modify: `src/styles/views/workspace.css`

**Interfaces:**
- Extends:
  ```ts
  interface SearchDecorationOptions {
    matchBackground?: string;
    matchBorder?: string;
    matchOverviewRuler?: string;
    activeMatchBackground?: string;
    activeMatchBorder?: string;
    activeMatchColorOverviewRuler?: string;
  }
  interface SearchOptions {
    decorations?: SearchDecorationOptions;
  }
  interface SearchAddonLike {
    findNext(term: string, options?: SearchOptions): boolean;
    findPrevious(term: string, options?: SearchOptions): boolean;
    onDidChangeResults?(
      listener: (event: { resultIndex: number; resultCount: number }) => void,
    ): { dispose(): void };
  }
  ```
- UI: `.qs-terminal-search-count` text node inside the search bar.

- [ ] **Step 1: Write failing search count tests**

Add a fake addon emitter to `search.test.ts`:

```ts
it("shows N/M, no-result, and hides the count when empty", () => {
  let emit!: (event: { resultIndex: number; resultCount: number }) => void;
  const addon = {
    findNext: vi.fn(() => true),
    findPrevious: vi.fn(() => true),
    clearDecorations: vi.fn(),
    onDidChangeResults: (listener: typeof emit) => {
      emit = listener;
      return { dispose: vi.fn() };
    },
  };
  const search = createTerminalSearch({ host: document.body, addon });
  const count = document.querySelector<HTMLElement>(".qs-terminal-search-count")!;
  search.open();
  search.input.value = "foo";
  search.input.dispatchEvent(new Event("input"));
  expect(addon.findNext).toHaveBeenCalledWith(
    "foo",
    expect.objectContaining({ decorations: expect.any(Object) }),
  );
  expect(count.hidden).toBe(false);
  emit({ resultIndex: 0, resultCount: 3 });
  expect(count.textContent).toBe("1/3");
  emit({ resultIndex: 2, resultCount: 3 });
  expect(count.textContent).toBe("3/3");
  emit({ resultIndex: 0, resultCount: 0 });
  expect(count.textContent).toBe("无结果");
  emit({ resultIndex: 0, resultCount: 1000 });
  expect(count.textContent).toBe("1/1000+");
  search.input.value = "";
  search.input.dispatchEvent(new Event("input"));
  expect(count.hidden).toBe(true);
});
```

Also test `dispose()` calls the subscription disposer and hides the count on close.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/terminal/search.test.ts`
Expected: FAIL — count missing/options unsupported.

- [ ] **Step 3: Implement count and highlights**

- Add decorations to every `findNext`/`findPrevious` call so the addon tracks results. Read `--qs-color-accent` and `--qs-term-bg` via a probe element's computed `color`; blend the accent with the terminal background and emit **opaque `#RRGGBB`** match/active backgrounds plus accent hex borders and ruler colors (`src/terminal/search-colors.ts`). xterm rejects translucent/color-mix decoration backgrounds while rendering. If a token cannot be resolved, pass `{}` so counting still works without highlights.
- Create `const count = el("span", "qs-terminal-search-count"); count.hidden = true;` between input and previous button.
- Subscribe when `onDidChangeResults` exists; store disposer.
- Update text:
  - term empty → hidden.
  - `resultCount === 0` → `无结果`.
  - `resultCount >= 1000` → `${resultIndex >= 0 ? resultIndex + 1 : ""}/1000+` (or `1000+` when no index).
  - `resultIndex >= 0` → `${resultIndex + 1}/${resultCount}`.
  - else `共 ${resultCount} 个`.
- On close hide, clear decorations and reset the last result; on open with an existing term re-run the search so the count/highlights are fresh; `dispose()` unsubscribes and removes.
- CSS: `.qs-terminal-search-count` 48px min width, centered, `var(--qs-fs-xs)`, faint; keep the search bar width.

- [ ] **Step 4: Run tests and typecheck**

Run: `npx vitest run src/terminal/search.test.ts` and `npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/terminal/search.ts src/terminal/search.test.ts src/styles/views/workspace.css
git commit -m "feat(terminal): show search match counts"
```

---

### Task 3: 粘贴风险分析与确认

**Files:**
- Create: `src/terminal/paste-guard.ts`
- Create: `src/terminal/paste-guard.test.ts`
- Create: `src/terminal/paste-dialog.ts`
- Create: `src/terminal/paste-dialog.test.ts`
- Modify: `src/terminal/clipboard.ts`
- Modify: `src/terminal/clipboard.test.ts`
- Modify: `src/terminal/xterm-view.ts`
- Modify: `src/terminal/settings-sync.ts`
- Modify: `src/terminal/settings-sync.test.ts`

**Interfaces:**
- Produces:
  ```ts
  type PasteRiskReason = "multiline" | "control" | "large";
  interface PasteRisk {
    lines: number;
    chars: number;
    reasons: PasteRiskReason[];
    preview: string;
  }
  function analyzePaste(text: string): PasteRisk | null;
  function confirmPasteRisk(risk: PasteRisk): Promise<boolean>;
  function pasteTerminalText(
    terminal: { paste(text: string): void },
    text: string,
    deps?: ClipboardDeps,
  ): Promise<boolean>;
  ```
- `ClipboardDeps` adds `guardPaste?: boolean; confirmPaste?: (risk: PasteRisk) => Promise<boolean>;`.

- [ ] **Step 1: Write failing risk tests**

```ts
it("returns null for ordinary single-line text", () => {
  expect(analyzePaste("ls -la")).toBeNull();
  expect(analyzePaste("ls -la\n")).toBeNull();
});
it("flags multiline, control characters and large input", () => {
  expect(analyzePaste("ls\npwd")?.reasons).toEqual(["multiline"]);
  expect(analyzePaste("ls\n\n")?.reasons).toEqual(["multiline"]);
  expect(analyzePaste("\u001b[31mred")?.reasons).toEqual(["control"]);
  expect(analyzePaste("\tallowed")?.reasons).toBeUndefined();
  expect(analyzePaste(Array.from({ length: 501 }, (_, i) => `l${i}`).join("\n"))?.reasons).toContain("large");
  expect(analyzePaste("x".repeat(100_001))?.reasons).toContain("large");
});
it("caps the preview to 8 lines and 1200 characters", () => {
  const risk = analyzePaste(Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n"));
  expect(risk?.preview.split("\n")).toHaveLength(8);
  expect(risk!.preview.length).toBeLessThanOrEqual(1200);
});
```

Add clipboard tests:

```ts
it("asks before pasting risky content and respects cancellation", async () => {
  const confirmPaste = vi.fn(async () => false);
  const term = { paste: vi.fn() };
  const clip = clipboard({ readText: vi.fn(async () => "one\ntwo") });
  await expect(
    pasteTerminalClipboard(term, { clipboard: clip, guardPaste: true, confirmPaste }),
  ).resolves.toBe(false);
  expect(confirmPaste).toHaveBeenCalledTimes(1);
  expect(term.paste).not.toHaveBeenCalled();
});
it("pastes risky content unchanged after confirmation", async () => {
  const text = "one\ntwo";
  const term = { paste: vi.fn() };
  const clip = clipboard({ readText: vi.fn(async () => text) });
  await pasteTerminalClipboard(term, {
    clipboard: clip,
    guardPaste: true,
    confirmPaste: async () => true,
  });
  expect(term.paste).toHaveBeenCalledWith(text);
});
it("does not confirm when the guard is disabled", async () => {
  const confirmPaste = vi.fn();
  const term = { paste: vi.fn() };
  const clip = clipboard({ readText: vi.fn(async () => "one\ntwo") });
  await pasteTerminalClipboard(term, { clipboard: clip, guardPaste: false, confirmPaste });
  expect(confirmPaste).not.toHaveBeenCalled();
  expect(term.paste).toHaveBeenCalledWith("one\ntwo");
});
it("guards text supplied by a native paste event", async () => {
  const term = { paste: vi.fn() };
  const confirmPaste = vi.fn(async () => false);
  await expect(
    pasteTerminalText(term, "one\ntwo", { guardPaste: true, confirmPaste }),
  ).resolves.toBe(false);
  expect(term.paste).not.toHaveBeenCalled();
});
```

Dialog test: render `confirmPasteRisk({ lines: 2, chars: 7, reasons: ["multiline"], preview: "one\ntwo" })`; assert reason text/line count/preview; cancel resolves false; confirm resolves true.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/terminal/paste-guard.test.ts src/terminal/paste-dialog.test.ts src/terminal/clipboard.test.ts`
Expected: FAIL — modules/functions missing.

- [ ] **Step 3: Implement pure analysis and dialog**

- `paste-guard.ts`: constants `PASTE_MAX_CHARS = 100_000`, `PASTE_MAX_LINES = 500`; strip exactly one trailing `\n` or `\r\n` for multiline detection; count lines with `/\r\n|\r|\n/`; scan control characters as spec; build preview with `text.split(/\r\n|\r|\n/).slice(0, 8)` joined by `\n`, each line truncated so total ≤ 1200 chars.
- `paste-dialog.ts`: use `openDialog` and `el`; message lists reasons in Chinese; `<pre>` preview; footer cancel/confirm; resolve boolean exactly once via `onClose`.

- [ ] **Step 4: Wire clipboard and terminal view**

- Extend `pasteTerminalClipboard`; extract `pasteTerminalText(terminal, text, deps)` that analyzes/confirms and calls `terminal.paste(text)` only on success. `pasteTerminalClipboard` reads the clipboard then delegates. If `guardPaste` and risk, call `confirmPaste`; if missing or false, return false without pasting.
- In `xterm-view.ts`, keep current settings in a local variable; custom paste calls pass:
  ```ts
  {
    guardPaste: currentSettings.confirmRiskyPaste,
    confirmPaste: confirmPasteRisk,
  }
  ```
- Add a capture-phase `paste` listener on the terminal host: if the target is inside `.qs-terminal-search` or not inside the xterm element, return; read `event.clipboardData?.getData("text")`; if empty return; `preventDefault()` and call `pasteTerminalText` with the same guard. This covers native context-menu/Shift+Insert paste.
- Add `confirmRiskyPaste` to `TerminalSettings` and comparison in `settings-sync.ts`; update its tests so a change triggers an update and a shortcuts change does not (shortcuts handled in Task 5).
- Keep single-line paste behavior and error toasts unchanged.

- [ ] **Step 5: Run tests and typecheck**

Run: `npx vitest run src/terminal/paste-guard.test.ts src/terminal/paste-dialog.test.ts src/terminal/clipboard.test.ts src/terminal/settings-sync.test.ts` and `npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/terminal/paste-guard.ts src/terminal/paste-guard.test.ts src/terminal/paste-dialog.ts src/terminal/paste-dialog.test.ts src/terminal/clipboard.ts src/terminal/clipboard.test.ts src/terminal/xterm-view.ts src/terminal/settings-sync.ts src/terminal/settings-sync.test.ts
git commit -m "feat(terminal): confirm risky pastes"
```

---

### Task 4: 键位定义、解析与校验

**Files:**
- Create: `src/shortcuts/definitions.ts`
- Create: `src/shortcuts/keymap.ts`
- Create: `src/shortcuts/keymap.test.ts`
- Create: `src/shortcuts/tab-cycle.ts`
- Create: `src/shortcuts/tab-cycle.test.ts`

**Interfaces:**
- Produces:
  ```ts
  type ShortcutActionId =
    | "palette" | "search" | "copy" | "paste"
    | "nextTab" | "previousTab" | "closeTab"
    | "toggleFiles" | "transfers" | "sessionLog"
    | "splitRight" | "splitDown";
  interface ShortcutDefinition {
    id: ShortcutActionId;
    label: string;
    group: "终端" | "工作区" | "应用";
    defaultChord: string;
  }
  const SHORTCUT_ACTIONS: readonly ShortcutDefinition[];
  const DEFAULT_SHORTCUTS: Record<ShortcutActionId, string>;
  const RESERVED_CHORDS: Readonly<Record<string, string>>;
  function chordFromEvent(event: KeyboardEvent): string | null;
  function formatChord(chord: string, mac?: boolean): string;
  function validateShortcut(
    chord: string,
    actionId: ShortcutActionId,
    overrides: Record<string, string>,
  ): string | null;
  function resolveShortcuts(
    overrides: Record<string, string> | null | undefined,
  ): Partial<Record<ShortcutActionId, string>>;
  function nextTerminalTabId(
    tabs: readonly { id: string }[],
    activeTabId: string,
    direction: 1 | -1,
  ): string | null;
  ```

- [ ] **Step 1: Write failing keymap tests**

Cover:
- `chordFromEvent` normalizes Ctrl/Meta to `Mod`, Shift, and shifted punctuation (`|`→`\`, `_`→`-`, `?`→`/`).
- Rejects Alt, no Mod, modifier-only, Space/Enter/Escape.
- `formatChord("Mod+Shift+C")` → `Ctrl+Shift+C` and `⌘+Shift+C` on mac.
- Reserved chords `Mod+C/D/Z/V` are rejected, with `Mod+V` reporting the file-area reason.
- Duplicate override is rejected with the conflicting action label.
- `resolveShortcuts` returns all defaults for `{}`/undefined/unknown IDs; applies valid overrides; ignores invalid/reserved overrides; applies overrides before defaults so a freed default can be reassigned; an override cannot displace a default that is not freed by that action's own override.
- `nextTerminalTabId` cycles forward/back, wraps, starts at first/last from home, returns null with no tabs.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/shortcuts/keymap.test.ts src/shortcuts/tab-cycle.test.ts`
Expected: FAIL — modules missing.

- [ ] **Step 3: Implement definitions and keymap**

- Definitions exactly match the spec table and labels. Reserved map:
  ```ts
  {
    "Mod+C": "该快捷键保留给终端",
    "Mod+D": "该快捷键保留给终端",
    "Mod+Z": "该快捷键保留给终端",
    "Mod+V": "该快捷键保留给文件区粘贴上传",
  }
  ```
- `chordFromEvent`: reject `isComposing`, Alt, and the wrong platform modifier (Ctrl on Windows/Linux, Meta on macOS); normalize key; allow `Tab`, arrows, Home/End, PageUp/PageDown, F1–F12, and printable single characters; reject Escape/Enter/Space/Backspace/Delete.
- `validateShortcut`: returns the reserved message, `"已被「<label>」使用"`, or `"快捷键需要 Ctrl/Cmd + 一个非修饰键"`; `null` when valid. Validate by resolving the candidate overrides and checking the action keeps the candidate chord.
- `resolveShortcuts`: collect valid overrides (format/reserved/duplicate checked), cascade-drop overrides that would occupy a locked default (a dropped action locks its own default), then fill every unassigned action with its default. All actions always resolve.
- `nextTerminalTabId`: pure modulo cycle; empty → null.

- [ ] **Step 4: Run tests and typecheck**

Run: `npx vitest run src/shortcuts/keymap.test.ts src/shortcuts/tab-cycle.test.ts` and `npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/shortcuts/definitions.ts src/shortcuts/keymap.ts src/shortcuts/keymap.test.ts src/shortcuts/tab-cycle.ts src/shortcuts/tab-cycle.test.ts
git commit -m "feat(shortcuts): add keymap definitions and validation"
```

---

### Task 5: 终端内自定义快捷键

**Files:**
- Modify: `src/terminal/xterm-view.ts`
- Modify: `src/terminal/search.ts`
- Modify: `src/terminal/search.test.ts`
- Modify: `src/terminal/settings-sync.ts`
- Modify: `src/terminal/settings-sync.test.ts`

**Interfaces:**
- Consumes `resolveShortcuts`/`chordFromEvent` from Task 4.
- `TerminalSettings` adds `shortcuts` and `confirmRiskyPaste`.

- [ ] **Step 1: Write failing settings-sync tests**

Add:
```ts
it("detects shortcut and paste-guard changes", () => {
  const base = { ...settings(), shortcuts: {}, confirmRiskyPaste: true };
  expect(needsTerminalSettingsUpdate(base, {
    ...base,
    shortcuts: { palette: "Mod+Shift+P" },
  })).toBe(true);
  expect(needsTerminalSettingsUpdate(base, {
    ...base,
    confirmRiskyPaste: false,
  })).toBe(true);
  expect(needsTerminalSettingsUpdate(base, { ...base, shortcuts: {} })).toBe(false);
});
```

Add a search test that a custom search chord is recognized through `chordFromEvent`/`resolveShortcuts` (the xterm keydown itself is not unit-tested; keymap tests own the matching).

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/terminal/settings-sync.test.ts`
Expected: FAIL — new fields not compared.

- [ ] **Step 3: Implement terminal keymap**

- In `xterm-view.ts`, maintain `let shortcuts = resolveShortcuts(settings.shortcuts)` and `let confirmRiskyPaste = settings.confirmRiskyPaste`.
- On keydown (outside the search overlay):
  ```ts
  const chord = chordFromEvent(event);
  if (chord === shortcuts.search) { …open search… }
  else if (chord === shortcuts.copy) { …copy… }
  else if (chord === shortcuts.paste) { …paste with guard… }
  ```
- Remove `isSearchShortcut`/`isCopyShortcut`/`isPasteShortcut` imports and delete the predicates/tests from `search.ts`.
- `setSettings` updates shortcuts, guard, then existing xterm options; `applySettings` already propagates saved settings.
- Update `TerminalSettings`/equality with `confirmRiskyPaste` and shortcut map comparison.

- [ ] **Step 4: Run focused tests and typecheck**

Run: `npx vitest run src/terminal/search.test.ts src/terminal/settings-sync.test.ts` and `npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/terminal/xterm-view.ts src/terminal/search.ts src/terminal/search.test.ts src/terminal/settings-sync.ts src/terminal/settings-sync.test.ts
git commit -m "feat(terminal): honor custom terminal shortcuts"
```

---

### Task 6: 全局快捷键分发器与接线

**Files:**
- Create: `src/shortcuts/manager.ts`
- Create: `src/shortcuts/manager.test.ts`
- Modify: `src/commands/command-palette.ts`
- Modify: `src/commands/command-palette.test.ts`
- Modify: `src/main.ts`

**Interfaces:**
- Produces:
  ```ts
  interface ShortcutActionHandlers {
    palette(): void;
    nextTab(): void;
    previousTab(): void;
    closeTab(): void;
    toggleFiles(): void;
    transfers(): void;
    sessionLog(): void;
    splitRight(): void;
    splitDown(): void;
  }
  interface ShortcutManagerOptions {
    getSettings(): AppSettings | null | undefined;
    actions: ShortcutActionHandlers;
    isBlocked?(): boolean;
  }
  class ShortcutManager {
    install(): () => void;
    dispose(): void;
  }
  ```

- [ ] **Step 1: Write failing manager tests**

Cover:
- Default `Mod+K` calls `palette` once and prevents default/stop propagation.
- Custom override (`palette: "Mod+Shift+P"`) fires new chord, not old.
- `Ctrl+C` never fires any app action.
- Blocked when `.qs-dialog-layer`, `.qs-palette-layer` or `.qs-menu` exists.
- `target` inside `.qs-terminal-search` is ignored.
- `Ctrl+Tab` cycles via the supplied action (manager only dispatches, main computes cycle).
- Unmatched chords do nothing.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/shortcuts/manager.test.ts`
Expected: FAIL — manager missing.

- [ ] **Step 3: Implement manager and remove palette's hardcoded Ctrl+K**

- `install()` adds `document.addEventListener("keydown", handler, true)`; `dispose()` removes it.
- Handler ignores composing/defaultPrevented/blocked/search-overlay targets.
- Resolve once per event; map only global action IDs (`palette`, tabs, close, files, transfers, logs, splits).
- Remove the Ctrl+K branch and its test from `CommandPalette`; opening stays available through `open()` and the manager.

- [ ] **Step 4: Wire main actions**

Create the manager after `controller` exists:
```ts
const shortcutManager = new ShortcutManager({
  getSettings: () => store.snapshot().settings,
  actions: {
    palette: () => commandPalette.open(),
    nextTab: () => cycleTab(1),
    previousTab: () => cycleTab(-1),
    closeTab: () => { /* active terminal -> controller.closeTab */ },
    toggleFiles: () => { /* active tab -> workspaceView.setSftpCollapsed */ },
    transfers: () => openTransfersPanel(snippetPopover, transferPopover),
    sessionLog: () => sessionLogDialog.open(),
    splitRight: () => { /* workspaceView.openSplitForTab(id, "vertical") */ },
    splitDown: () => { /* workspaceView.openSplitForTab(id, "horizontal") */ },
  },
});
shortcutManager.install();
```
- `cycleTab` uses `nextTerminalTabId(workspaceStore.snapshot().tabs, activeTabId, direction)`.
- Home/absent active tab: workspace actions no-op.
- Dispose on `beforeunload`.

- [ ] **Step 5: Run tests and typecheck**

Run: `npx vitest run src/shortcuts/manager.test.ts src/commands/command-palette.test.ts` and `npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/shortcuts/manager.ts src/shortcuts/manager.test.ts src/commands/command-palette.ts src/commands/command-palette.test.ts src/main.ts
git commit -m "feat(shortcuts): dispatch workspace shortcuts"
```

---

### Task 7: 快捷键设置界面与粘贴开关

**Files:**
- Create: `src/views/shortcuts-section.ts`
- Create: `src/views/shortcuts-section.test.ts`
- Modify: `src/views/settings-dialog.ts`
- Modify: `src/views/settings-dialog.test.ts`
- Modify: `src/styles/views/settings.css`

**Interfaces:**
- Consumes `SHORTCUT_ACTIONS`, `formatChord`, `chordFromEvent`, `validateShortcut`, `resolveShortcuts`.
- Produces:
  ```ts
  interface ShortcutEditorOptions {
    getShortcuts(): Record<string, string>;
    setShortcuts(next: Record<string, string>): void;
  }
  function createShortcutEditor(options: ShortcutEditorOptions): {
    element: HTMLElement;
    refresh(): void;
  };
  ```

- [ ] **Step 1: Write failing editor tests**

Cover:
- Renders one row per action with formatted defaults.
- Clicking a key button and dispatching `Mod+Shift+P` calls `setShortcuts` with `{ palette: "Mod+Shift+P" }`.
- Conflict and reserved chords show an inline error and do not call `setShortcuts`; `Mod+V` prompts the file-area reason.
- An override that would displace a default not freed by its own override is ignored (defaults remain).
- Esc cancels capture without changing overrides.
- Per-row reset removes only that override.
- “全部恢复默认” calls `confirmDialog`; cancel keeps overrides, confirm sets `{}`.
- Already-default reset buttons disabled; global reset disabled when no overrides.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/views/shortcuts-section.test.ts`
Expected: FAIL — component missing.

- [ ] **Step 3: Implement editor**

- Build the section with a table: 操作 / 快捷键 / 恢复.
- Key button shows `formatChord(resolveShortcuts(overrides)[id] ?? "")`.
- Capture state on the button; handle keydown, prevent dialog Escape/Tab handling while capturing; blur cancels.
- Per-row reset calls `setShortcuts` without the ID; refresh buttons/disabled states.
- Global reset uses `confirmDialog` with title/message; confirm sets `{}`.
- Inline error element per row; clear on successful capture/reset.
- Semantic tokens only.

- [ ] **Step 4: Integrate into settings dialog**

- Keep the read-only dialog-navigation table.
- Replace the “快捷键自定义将在 M4 提供” note with the editor:
  ```ts
  const shortcutEditor = createShortcutEditor({
    getShortcuts: () => draft.draft.shortcuts,
    setShortcuts: (shortcuts) => draft.set({ shortcuts }),
  });
  ```
- Add terminal checkbox:
  ```ts
  const pasteGuard = checkRow(
    "qs-settings-confirm-risky-paste",
    draft.draft.confirmRiskyPaste,
    "粘贴风险内容前确认",
    "多行、控制字符或超大文本粘贴前询问",
  );
  pasteGuard.input.addEventListener("change", () =>
    draft.set({ confirmRiskyPaste: pasteGuard.input.checked }),
  );
  ```
- Add it to `syncTerminalControls()`.
- Settings test: toggle the checkbox, save, assert `updateSettings` received `confirmRiskyPaste`; shortcut editor is present on the shortcuts tab; cancel reverts.

- [ ] **Step 5: Run tests and typecheck**

Run: `npx vitest run src/views/shortcuts-section.test.ts src/views/settings-dialog.test.ts` and `npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/views/shortcuts-section.ts src/views/shortcuts-section.test.ts src/views/settings-dialog.ts src/views/settings-dialog.test.ts src/styles/views/settings.css
git commit -m "feat(settings): edit and reset shortcuts"
```

---

### Task 8: 文档与完整门禁

**Files:**
- Modify: `docs/ROADMAP.md`
- Modify: `docs/ARCHITECTURE.md`
- Modify: `docs/superpowers/specs/2026-11-26-m4-shortcuts-paste-search-design.md` if implementation deviates

- [ ] **Step 1: Update docs**

- ROADMAP M4: mark search counts, paste guard, shortcut customization delivered; update frontend/Rust test counts after gates.
- ARCHITECTURE: note the split shortcut dispatch (terminal-local vs global manager) and the override-only persistence.

- [ ] **Step 2: Run all gates**

```bash
npm test -- --run
npx tsc --noEmit
npm run check:styles
npm run build
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
```
Expected: PASS; no regressions.

- [ ] **Step 3: Manual smoke**

In the running app:
- `Ctrl+F` shows counts; search still finds terminal text.
- Paste single line directly; paste multiline/ESC/oversized shows the dialog; cancel sends nothing; confirm sends exactly the clipboard.
- Change palette/search/copy keys; verify they work in the terminal, don't fire in dialogs, and `Ctrl+C` still interrupts.
- Change tab/files/transfers/log/split shortcuts; verify active-tab behavior and home no-ops.
- Per-row reset and all-reset work; cancel settings restores saved shortcuts; save applies immediately; reopen survives.
- Toggle paste guard off and verify risky paste goes straight through.

- [ ] **Step 4: Commit**

```bash
git add docs/ROADMAP.md docs/ARCHITECTURE.md docs/superpowers/specs/2026-11-26-m4-shortcuts-paste-search-design.md
git commit -m "docs: record M4 search, paste and shortcut delivery"
```
