# 快捷命令 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在顶部栏增加快捷命令浮层，支持 SQLite 持久化的命令片段 CRUD、分类/搜索，点击填入终端、播放按钮执行。

**Architecture:** 后端新增 `snippets` 表、Store 仓储和 Tauri 命令；前端新增独立的 `SnippetStore` 管理片段数据，`SnippetPopover` 负责顶部浮层、搜索/分类、CRUD 弹框和发送回调；`main.ts` 把发送回调接到活动终端，并新增 `TerminalController.focus(tabId)`。

**Tech Stack:** Rust/rusqlite、Tauri commands、TypeScript、原生 DOM、CSS（语义 token）、Vitest、Cargo tests。

**Spec:** `docs/superpowers/specs/2026-11-26-quick-commands-design.md`

## Global Constraints

- 中文 UI 文案；样式只用语义 token；不得修改 `prototype/`。
- 快捷命令是全局的，不按会话/分组隔离。
- 命令必须是单行：名称/命令不能为空，命令不能包含 CR/LF。
- 点击卡片只填入当前活动终端，不自动回车；播放按钮才发送并回车。
- 只有 `connected` 的活动标签页可以发送；否则提示，不发送。
- SQLite 迁移必须兼容已有 v1 数据库；`schema_version` 从 1 升到 2。
- 既有前端 457 项测试、Rust 测试、`tsc`、样式检查、构建保持通过。

## Review Focus

- 已有 v1 数据库升级到 v2 后，原有 folders/sessions/settings 数据不变；迁移幂等。
- 单行校验同时覆盖前端和后端；命令中的空格/引号/中文不被错误 trim 掉内部内容。
- 点击卡片与播放按钮的行为严格区分：前者不发送回车，后者发送 `\r`。
- 未连接/无活动标签页时不写入终端，且给出提示。
- 浮层打开/关闭/焦点、搜索、分类、空状态、CRUD 弹框和删除确认正常。
- 编辑/删除后列表立即更新；last_used 排序稳定；后端失败不阻塞已发送命令。
- 不会与传输弹框/命令面板的全局快捷键或 z-index 冲突。

---

### Task 1: SQLite 片段表、仓储与 Tauri 命令

**Files:**
- Create: `crates/quickshell-store/migrations/002_snippets.sql`
- Create: `crates/quickshell-store/src/snippets.rs`
- Modify: `crates/quickshell-store/src/db.rs`
- Modify: `crates/quickshell-store/src/models.rs`
- Modify: `crates/quickshell-store/src/lib.rs`
- Create: `src-tauri/src/commands/snippets.rs`
- Modify: `src-tauri/src/commands/mod.rs`
- Modify: `src-tauri/src/dto.rs`
- Modify: `src-tauri/src/lib.rs`

**Interfaces:**
- `Snippet { id: String, name: String, command: String, category: String, description: String, last_used_at: Option<String>, created_at: String, updated_at: String }`
- `Store::{list_snippets, create_snippet, update_snippet, delete_snippet, mark_snippet_used}`
- `SnippetDto` (camelCase) / `SnippetFormDto` (camelCase input)
- Tauri commands: `list_snippets`, `create_snippet`, `update_snippet`, `delete_snippet`, `mark_snippet_used`

- [ ] **Step 1: Add the migration and failing store tests**

Create `crates/quickshell-store/migrations/002_snippets.sql`:

```sql
CREATE TABLE snippets (
    id           TEXT PRIMARY KEY,
    name         TEXT NOT NULL,
    command      TEXT NOT NULL,
    category     TEXT NOT NULL DEFAULT '其他',
    description  TEXT NOT NULL DEFAULT '',
    last_used_at TEXT,
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL
);
CREATE INDEX idx_snippets_last_used_at ON snippets(last_used_at DESC);
```

Update `db.rs` `MIGRATIONS` to include it, and change the existing migration test expectations from 1 to 2.

Add tests in `snippets.rs`:

```rust
#[test]
fn snippet_crud_roundtrip() {
    let mut store = Store::open_in_memory().unwrap();
    let created = store
        .create_snippet("s1", " 查看磁盘 ", "df -h", " 系统 ", " 水位 ")
        .unwrap();
    assert_eq!(created.name, "查看磁盘");
    assert_eq!(created.category, "系统");
    assert_eq!(created.description, "水位");
    assert_eq!(store.list_snippets().unwrap().len(), 1);

    let updated = store
        .update_snippet("s1", "磁盘", "df -hT", "", "")
        .unwrap();
    assert_eq!(updated.command, "df -hT");
    assert_eq!(updated.category, "其他");

    let used = store.mark_snippet_used("s1").unwrap();
    assert!(used.last_used_at.is_some());

    store.delete_snippet("s1").unwrap();
    assert!(store.list_snippets().unwrap().is_empty());
}

#[test]
fn rejects_empty_fields_and_multiline_commands() {
    let mut store = Store::open_in_memory().unwrap();
    assert!(matches!(
        store.create_snippet("s1", " ", "df -h", "", ""),
        Err(StoreError::InvalidInput(_))
    ));
    assert!(matches!(
        store.create_snippet("s2", "磁盘", " ", "", ""),
        Err(StoreError::InvalidInput(_))
    ));
    assert!(matches!(
        store.create_snippet("s3", "多行", "echo a\necho b", "", ""),
        Err(StoreError::InvalidInput(_))
    ));
}

#[test]
fn lists_recently_used_first() {
    let mut store = Store::open_in_memory().unwrap();
    store.create_snippet("a", "Alpha", "echo a", "", "").unwrap();
    store.create_snippet("b", "Beta", "echo b", "", "").unwrap();
    store.mark_snippet_used("b").unwrap();
    let ids: Vec<_> = store
        .list_snippets()
        .unwrap()
        .into_iter()
        .map(|s| s.id)
        .collect();
    assert_eq!(ids, vec!["b", "a"]);
}

#[test]
fn updates_and_deletes_unknown_ids_as_not_found() {
    let mut store = Store::open_in_memory().unwrap();
    assert!(matches!(
        store.update_snippet("missing", "x", "y", "", ""),
        Err(StoreError::NotFound)
    ));
    assert!(matches!(
        store.delete_snippet("missing"),
        Err(StoreError::NotFound)
    ));
    assert!(matches!(
        store.mark_snippet_used("missing"),
        Err(StoreError::NotFound)
    ));
}
```

- [ ] **Step 2: Run store tests to verify they fail**

Run: `cargo test -p quickshell-store snippets`
Expected: FAIL — `create_snippet` etc. do not exist and schema version is 1.

- [ ] **Step 3: Implement the model, repository and migration**

In `models.rs` add `Snippet` with serde derive. In `lib.rs` add `mod snippets;` and export `Snippet`.

In `snippets.rs` implement:

- `list_snippets`:
  ```sql
  SELECT id, name, command, category, description, last_used_at, created_at, updated_at
  FROM snippets
  ORDER BY last_used_at IS NULL, last_used_at DESC, name COLLATE NOCASE
  ```
- `create_snippet`: trim name/command/category/description; name/command nonempty; command must not contain `\r` or `\n`; category empty → "其他"; insert with `now_rfc3339()` for created/updated; return the row.
- `update_snippet`: same validation; update name/command/category/description/updated_at; affected 0 → `StoreError::NotFound`; return the row.
- `delete_snippet`: delete; affected 0 → NotFound.
- `mark_snippet_used`: set `last_used_at = now`; affected 0 → NotFound; return the row.
- Add a private `row_to_snippet` and tests above.

Update `db.rs` tests to expect schema version 2; the idempotency test opens twice and both assert 2.

- [ ] **Step 4: Add DTOs and Tauri commands**

In `src-tauri/src/dto.rs`:

```rust
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SnippetDto {
    pub id: String,
    pub name: String,
    pub command: String,
    pub category: String,
    pub description: String,
    pub last_used_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnippetFormDto {
    pub name: String,
    pub command: String,
    pub category: String,
    pub description: String,
}

impl From<Snippet> for SnippetDto { /* copy all fields */ }
```

Create `src-tauri/src/commands/snippets.rs` using `with_store` and `Uuid`:

```rust
#[tauri::command]
pub async fn list_snippets(state: State<'_, AppState>) -> Result<Vec<SnippetDto>, CommandError>;

#[tauri::command]
pub async fn create_snippet(state: State<'_, AppState>, form: SnippetFormDto) -> Result<SnippetDto, CommandError>;

#[tauri::command]
pub async fn update_snippet(state: State<'_, AppState>, id: String, form: SnippetFormDto) -> Result<SnippetDto, CommandError>;

#[tauri::command]
pub async fn delete_snippet(state: State<'_, AppState>, id: String) -> Result<(), CommandError>;

#[tauri::command]
pub async fn mark_snippet_used(state: State<'_, AppState>, id: String) -> Result<SnippetDto, CommandError>;
```

Register `pub mod snippets;` in `commands/mod.rs` and all five handlers in `lib.rs` invoke_handler.

- [ ] **Step 5: Run backend tests**

Run: `cargo test -p quickshell-store` and `cargo test -p quickshell`.
Expected: PASS; schema version 2, new snippet tests green.

- [ ] **Step 6: Commit**

```bash
git add crates/quickshell-store/migrations/002_snippets.sql crates/quickshell-store/src/db.rs crates/quickshell-store/src/models.rs crates/quickshell-store/src/lib.rs crates/quickshell-store/src/snippets.rs src-tauri/src/dto.rs src-tauri/src/commands/mod.rs src-tauri/src/commands/snippets.rs src-tauri/src/lib.rs
git commit -m "feat(store): add persistent quick commands"
```

---

### Task 2: 前端 SnippetStore 与 IPC

**Files:**
- Modify: `src/ipc/types.ts`
- Modify: `src/ipc/commands.ts`
- Create: `src/snippets/snippet-store.ts`
- Create: `src/snippets/snippet-store.test.ts`

**Interfaces:**
- `Snippet { id, name, command, category, description, lastUsedAt, createdAt, updatedAt }` (`lastUsedAt: string | null`)
- `SnippetForm { name, command, category, description }`
- `SnippetStoreState { snippets: Snippet[]; loading: boolean; error: IpcError | null }`
- `SnippetStore`:
  - `snapshot(): Readonly<SnippetStoreState>`
  - `subscribe(listener): () => void`
  - `load(): Promise<void>`
  - `create(form): Promise<Snippet>`
  - `update(id, form): Promise<Snippet>`
  - `remove(id): Promise<void>`
  - `markUsed(id): Promise<void>`
- `SnippetApi = Pick<AppApi, "listSnippets" | "createSnippet" | "updateSnippet" | "deleteSnippet" | "markSnippetUsed">`

- [ ] **Step 1: Add types/API and failing store tests**

In `src/ipc/types.ts` add `Snippet`/`SnippetForm`. In `src/ipc/commands.ts` extend `AppApi` and `api` with:

```ts
listSnippets: () => call<Snippet[]>("list_snippets"),
createSnippet: (form) => call<Snippet>("create_snippet", { form }),
updateSnippet: (id, form) => call<Snippet>("update_snippet", { id, form }),
deleteSnippet: (id) => call<void>("delete_snippet", { id }),
markSnippetUsed: (id) => call<Snippet>("mark_snippet_used", { id }),
```

Create `src/snippets/snippet-store.test.ts` with fakes covering:

```ts
it("loads snippets and sorts last-used first", async () => { ... });
it("creates, updates and removes snippets", async () => { ... });
it("marks a snippet used locally even if the backend update fails", async () => { ... });
it("surfaces load errors", async () => { ... });
```

Use `snippet(id, name, overrides)` helper with timestamps. Assert state and API calls.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/snippets/snippet-store.test.ts`
Expected: FAIL — module missing.

- [ ] **Step 3: Implement SnippetStore**

Create `src/snippets/snippet-store.ts`:

- Constructor takes `SnippetApi = defaultApi`; initial state `{ snippets: [], loading: false, error: null }`.
- `sortSnippets`: lastUsedAt desc (null last), then `name.localeCompare(other.name, "zh-CN")`.
- `load`: set loading, call list, set sorted snippets; catch → `toIpcError`, set error, rethrow.
- `create`: call API, insert + sort, return.
- `update`: call API, replace + sort, return.
- `remove`: call API, filter, return.
- `markUsed`: optimistically set local `lastUsedAt = new Date().toISOString()` and sort; then call API and replace with returned snippet; any failure is ignored (do not throw, do not set error).
- `snapshot/subscribe` like other stores.

- [ ] **Step 4: Run focused tests and typecheck**

Run: `npx vitest run src/snippets/snippet-store.test.ts` and `npx tsc --noEmit`.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/ipc/types.ts src/ipc/commands.ts src/snippets/snippet-store.ts src/snippets/snippet-store.test.ts
git commit -m "feat(ui): add the quick command store"
```

---

### Task 3: 顶部快捷命令浮层、CRUD 与发送接线

**Files:**
- Create: `src/snippets/snippet-popover.ts`
- Create: `src/snippets/snippet-popover.test.ts`
- Create: `src/styles/views/snippets.css`
- Modify: `src/styles/index.css`
- Modify: `src/terminal/terminal-session.ts`
- Modify: `src/terminal/terminal-session.test.ts`
- Modify: `src/main.ts`
- Modify: `docs/ROADMAP.md`

**Interfaces:**
- `SnippetActions { insert(snippet: Snippet): void; run(snippet: Snippet): void; }`
- `SnippetPopoverOptions { store: SnippetStore; actions: SnippetActions; onError?: (message: string) => void; }`
- `class SnippetPopover { readonly button: HTMLButtonElement; readonly element: HTMLElement; open(); close(); dispose(); }`
- `TerminalController.focus(tabId: string): void`

- [ ] **Step 1: Write failing controller/popover tests**

In `terminal-session.test.ts` add a test that `controller.focus(tabId)` calls the fake view's `focus()`, and unknown tabs are ignored. Use the existing bridge construction helpers in that test.

Create `src/snippets/snippet-popover.test.ts` with a real `SnippetStore` backed by a fake API:

- open/close via button, `Escape`, outside click, focus restoration.
- render cards; search filters name/command/category/description; category chips filter.
- card click calls `insert` with the snippet and closes.
- play button calls `run` with the snippet and closes.
- add/edit/delete dialogs use store methods (fake API); assert list refresh and delete confirmation.
- empty state.

Use the existing `openDialog`/jsdom patterns from `transfer-panel.test.ts`; clean up body and dispose popovers in `afterEach`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/snippets/snippet-popover.test.ts src/terminal/terminal-session.test.ts`
Expected: FAIL — module/method missing.

- [ ] **Step 3: Implement `TerminalController.focus`**

Add near `write`:

```ts
/** Focuses a live terminal without changing tab state. */
focus(tabId: string): void {
  this.bridges.get(tabId)?.view.focus();
}
```

- [ ] **Step 4: Implement SnippetPopover**

Create the class with:

- Topbar button `.qs-topbar-snippets`, `i-zap`, label/title “快捷命令”.
- Fixed popover `.qs-snippet-popover` under the topbar, right aligned, width `min(520px, calc(100vw - 24px))`, max-height `min(64vh, 560px)`, role dialog, focus handling like `TransferPopover`.
- Header: title, count, add button `i-plus`, close `i-x`.
- Search input; category chips (`全部` + unique categories); result cards; empty state.
- Card: name, command, category tag, description; card click → `actions.insert(snippet)`; play button → `actions.run(snippet)`; edit/delete actions. Both insert/run close the popover.
- CRUD dialogs via `openDialog`:
  - fields: 名称 (input, required), 分类 (input, default 其他), 命令 (textarea, required, no CR/LF), 说明 (input).
  - inline error area; save calls `store.create`/`store.update`, closes dialog on success, keeps it open with the error on failure.
  - delete: confirm dialog with snippet name; calls `store.remove`.
- Subscribes to `store`; renders on change; `onError` reports dialog/store failures.
- `dispose()` unsubscribes, closes, removes.

- [ ] **Step 5: Add CSS**

Create `src/styles/views/snippets.css` under `@layer views`:

- topbar button relative (no badge).
- popover shell, header, search, chips, cards, card actions, empty state; reuse existing input/button classes where possible.
- `z-index: var(--qs-z-popover)`; panel styles matching transfer popover (semantic tokens).
- Add `@import "./views/snippets.css" layer(views);` to `styles/index.css`.

- [ ] **Step 6: Wire in `main.ts`**

- `const snippetStore = new SnippetStore(api);`
- `void snippetStore.load().catch((error) => showToast("warning", "快捷命令加载失败", toIpcError(error).message));`
- Create `SnippetPopover` with actions:

```ts
const sendSnippet = (snippet: Snippet, execute: boolean): void => {
  const tabId = workspaceStore.snapshot().activeTabId;
  const tab = workspaceStore.tabForId(tabId);
  if (!tab || tab.status !== "connected" || !controller) {
    showToast("warning", "当前会话未连接", "连接成功后才能发送快捷命令");
    return;
  }
  controller.write(tabId, execute ? `${snippet.command}\r` : snippet.command);
  controller.focus(tabId);
  void snippetStore.markUsed(snippet.id);
};
const snippetPopover = new SnippetPopover({
  store: snippetStore,
  actions: {
    insert: (snippet) => sendSnippet(snippet, false),
    run: (snippet) => sendSnippet(snippet, true),
  },
  onError: (message) => showToast("error", "快捷命令失败", message),
});
```

- Add `snippetPopover.button` to `renderShell` topbar actions (before transfer):
  ```ts
  topbarActions: [snippetPopover.button, transferPopover.button],
  ```
- Append `snippetPopover.element` to root? The popover element is fixed; append to `document.body` or root once. Use the same pattern as transfer: `root.append(snippetPopover.element)` after renderShell; the popover hides itself.
- No extra app.ts options needed; the button is a topbar action.

- [ ] **Step 7: Run focused tests**

Run: `npx vitest run src/snippets/snippet-store.test.ts src/snippets/snippet-popover.test.ts src/terminal/terminal-session.test.ts`
Expected: PASS.

- [ ] **Step 8: Update `docs/ROADMAP.md`**

Mark M4 快捷命令 delivered and update the frontend test count after full gates.

- [ ] **Step 9: Run all gates**

```bash
npm test -- --run
npm run build
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
```

Expected: frontend count increases; all green.

- [ ] **Step 10: Commit**

```bash
git add src/snippets/snippet-popover.ts src/snippets/snippet-popover.test.ts src/styles/views/snippets.css src/styles/index.css src/terminal/terminal-session.ts src/terminal/terminal-session.test.ts src/main.ts docs/ROADMAP.md
git commit -m "feat(ui): add the quick command popover"
```
