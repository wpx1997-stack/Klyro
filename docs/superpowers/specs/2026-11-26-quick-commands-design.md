# QuickShell — 快捷命令设计

- 日期：2026-11-26
- 状态：已批准（顶部浮层；点击填入终端，播放按钮才执行）
- 关联：M4 工作区效率功能、`prototype/` 快捷命令面板

## 1. 目标

提供可保存、可复用、可分类搜索的命令片段：

- 顶部栏闪电按钮打开浮层；不改变工作区布局。
- 点击卡片把命令填入当前终端，不自动回车；播放按钮才发送并回车。
- 支持新建、编辑、删除、分类、搜索；SQLite 持久化。
- 只对当前活动标签页发送；未连接时提示。

## 2. 非目标

- 每会话/每分组独立片段、变量占位符、多行脚本、导入导出、自动执行默认开启。
- 快捷命令出现在命令面板（后续可复用同一数据源再接入）。
- 云端同步。

## 3. 数据与存储

### 3.1 SQLite 迁移

新增 `002_snippets.sql`：

```sql
CREATE TABLE snippets (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    command     TEXT NOT NULL,
    category    TEXT NOT NULL DEFAULT '其他',
    description TEXT NOT NULL DEFAULT '',
    last_used_at TEXT,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
);
CREATE INDEX idx_snippets_last_used_at ON snippets(last_used_at DESC);
```

`Store` 新增 `list_snippets` / `create_snippet` / `update_snippet` / `delete_snippet` / `mark_snippet_used`：

- 名称、命令 trim 后不能为空；命令不能包含 CR/LF（单行命令）。
- 分类 trim 后为空时用“其他”；说明 trim，可空。
- 列表按 `last_used_at DESC NULLS LAST, name COLLATE NOCASE`。
- `mark_snippet_used` 只更新 `last_used_at`，返回最新记录。
- 更新/删除不存在的 id 返回 `StoreError::NotFound`。

### 3.2 Tauri 命令

`src-tauri/src/commands/snippets.rs`，DTO `SnippetDto`（camelCase）：

- `list_snippets() -> Vec<SnippetDto>`
- `create_snippet(form: SnippetFormDto) -> SnippetDto`
- `update_snippet(id, form) -> SnippetDto`
- `delete_snippet(id) -> ()`
- `mark_snippet_used(id) -> SnippetDto`

`SnippetFormDto`：`name`、`command`、`category`、`description`。

## 4. 前端数据

新增 `src/snippets/snippet-store.ts`：

- `SnippetStore` 持有 `snippets`、`loading`、`error`；`load()`、`create()`、`update()`、`remove()`、`markUsed()`；`snapshot()` / `subscribe()`。
- `markUsed()` 本地先把 `lastUsedAt` 设为当前时间并重排，再 best-effort 调后端；失败不阻塞发送。
- `src/ipc/types.ts` 增加 `Snippet` / `SnippetForm`；`src/ipc/commands.ts` 增加 `listSnippets` 等 API。

`main.ts` 启动时 `void snippetStore.load()`，失败用 toast 提示但不阻塞应用。

## 5. 顶部浮层

新增 `src/snippets/snippet-popover.ts` + `src/styles/views/snippets.css`：

- 顶部栏按钮：图标 `i-zap`，类 `qs-topbar-snippets`，title“快捷命令”；放在传输按钮旁。
- 浮层：固定顶部栏下方右侧，宽度 `min(520px, 100vw - 24px)`，最大高度 `min(64vh, 560px)`；标题“快捷命令”+ 数量 + 新建 + 关闭。
- 搜索框：匹配名称/命令/分类/说明；分类 chips：全部 + 已有分类。
- 卡片：
  - 名称、命令（等宽、省略）、分类标签、说明。
  - 点击卡片 → `onInsert(command)`，浮层关闭。
  - 播放按钮 → `onRun(command)`，浮层关闭。
  - 编辑/删除按钮；删除走确认弹框。
- 新建/编辑弹框：名称、分类、命令（textarea，校验无 CR/LF）、说明；保存调用 store，失败保留弹框。
- 空状态：“还没有快捷命令”，引导新建。
- 打开/关闭：按钮、Escape、点击外部、关闭按钮；焦点回到按钮；输入框自动聚焦。
- 发送回调由 `main.ts` 提供：
  - 当前活动标签页必须 `connected`；否则 toast“当前会话未连接”。
  - `controller.write(tabId, command)` / `command + "\r"`；然后 `controller.focus(tabId)`。
  - `TerminalController` 新增公开 `focus(tabId)`。

## 6. 代码边界

- Create：`crates/quickshell-store/migrations/002_snippets.sql`、`crates/quickshell-store/src/snippets.rs`、`src-tauri/src/commands/snippets.rs`、`src/snippets/snippet-store.ts`、`src/snippets/snippet-popover.ts`、`src/styles/views/snippets.css`。
- Modify：store `models.rs`/`lib.rs`、`db.rs` 迁移断言；Tauri `dto.rs`/`commands/mod.rs`/`lib.rs`；前端 `ipc/types.ts`/`commands.ts`、`main.ts`、`app.ts` 顶部动作、`terminal-session.ts` focus 方法、`styles/index.css`、`docs/ROADMAP.md`。
- 测试：store CRUD/校验/排序/迁移；SnippetStore；popover 搜索/分类/打开关闭/插入/执行/CRUD；controller focus；全量门禁。

## 7. 验收

- 新建快捷命令后重启应用仍在；编辑/删除即时生效。
- 点击卡片只填入终端、不执行；播放按钮发送并回车。
- 未连接标签页发送时提示；搜索/分类正确。
- 浮层与传输弹框不冲突；Escape/外部点击关闭。
- 前端全量、`tsc`、样式检查、构建、Rust 测试通过。
