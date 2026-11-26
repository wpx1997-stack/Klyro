# QuickShell — 命令面板设计

- 日期：2026-11-26
- 状态：已批准（2026-11-26；范围：导航 + 当前会话动作，Ctrl+K 居中面板）
- 关联：`prototype/` 的命令面板视觉、M4 工作区效率功能

## 1. 背景与目标

顶部栏已有“搜索会话…”入口和 `Ctrl+K` 提示，但点击只弹“将在 M4 接入”。M4 需要一个统一的命令入口，把会话、标签页和当前会话动作集中到一个可搜索、可键盘操作的面板里。

目标：

- `Ctrl+K` 或点击顶部入口打开居中命令面板。
- 搜索会话、标签页和动作；键盘 ↑/↓/Enter/Esc 完整可用。
- 选中已保存会话时，如果该会话已在标签页打开，切换到现有标签页；否则新建连接。
- 为后续快捷命令/快捷键复用同一套命令注册与面板组件。
- 不改变会话、终端、SFTP 的既有行为。

非目标（本次不做）：

- 终端搜索（已有 Ctrl+F）、主题切换、分屏、日志、快捷命令。
- 模糊拼音搜索、最近使用排序、命令参数输入、多级子命令。
- 右键菜单/工具栏的全面命令化。

## 2. 交互

### 2.1 触发与关闭

- 全局 `Ctrl+K`：打开；已打开时再次按下关闭。
- 点击顶部“搜索会话、命令…”入口：打开。
- `Esc`、点击遮罩：关闭。
- 关闭后焦点回到打开前的元素（如果仍存在）。
- 已有模态对话框（`.qs-dialog-layer`）时不打开，避免叠层。
- 输入法组合期间按 Enter 不执行命令。

### 2.2 面板

- 居中，宽度 `min(600px, calc(100vw - 40px))`，距顶部 12vh。
- 顶部搜索框（自动聚焦），右侧 `Esc` 提示。
- 结果区最大高度 46vh，分组显示。
- 底部快捷键提示：↑↓ 选择、↵ 执行、Esc 关闭。
- 视觉沿用原型：surface 背景、1px 强边框、14px 圆角、`--qs-shadow-3`、backdrop 模糊。

### 2.3 搜索与分组

- 查询按空格拆分，所有词都命中才保留（AND）。
- 匹配字段：标题、副标题、关键词；忽略大小写。
- 空查询显示全部命令；分组顺序按命令数组首次出现顺序。
- 会话关键词包含名称、`user@host`、端口、标签；命令关键词包含中英文别名。
- 无结果时显示“没有匹配的命令”和示例提示。
- 键盘活动项滚动到可视区域；鼠标悬停/点击也可选择。

### 2.4 键盘与 ARIA

- `role="dialog"`、`aria-modal="true"`、`aria-label="命令面板"`。
- 搜索框 `role="combobox"`、`aria-controls` 指向结果列表、`aria-activedescendant` 指向活动项。
- 结果 `role="listbox"`，条目 `role="option"`、`aria-selected`。
- Tab 留在搜索框（面板内只有搜索框可聚焦），焦点不外逃。
- 条目 id 使用递增序号，避免与页面其他 id 冲突。

## 3. 命令集（v1）

### 3.1 操作

- 返回会话管理 — `workspaceView.showHome()`，图标 `i-layers`。
- 新建会话 — `openSessionEditor({ mode: "create" })`，图标 `i-plus`。
- 快速连接 — `openQuickConnect()`，图标 `i-plug`。
- 打开设置 — `openSettingsDialog(store)`，图标 `i-settings`。

### 3.2 当前标签页（仅当活动标签页是终端时）

- 重新连接 — `controller.reconnect(tabId)`，图标 `i-refresh`。
- 关闭当前标签页 — `controller.closeTab(tabId)`（走既有确认），图标 `i-x`。
- 显示/隐藏文件树 — 根据 `workspaceView.isSftpCollapsed(tabId)` 切换，图标 `i-panel-left`。
- 文件区移到下方/左侧 — 根据 `workspaceView.sftpPlacement` 切换，图标 `i-panel-bottom` / `i-panel-left`。
- 打开传输面板 — `transferPopover.open()`（新增公开方法），图标 `i-activity`。

### 3.3 标签页

- 每个打开的标签页一条，标题为标签页标题，副标题为 `user@host`（能查到会话时）。
- 选择后 `workspaceView.showTab(tabId)`。

### 3.4 会话

- 每个已保存会话一条，标题为会话名，副标题 `user@host:port`；已打开时追加“· 已打开”。
- 选择后：若 `tabs` 中存在同 `sessionId`，聚焦该标签页；否则 `controller.openSession(session)`。

## 4. 架构与代码边界

- 新增 `src/commands/command-palette.ts`
  - `PaletteCommand`、`CommandPaletteOptions`、`CommandPalette`。
  - 负责 DOM、搜索、分组、键盘、焦点、全局 Ctrl+K、执行与错误提示。
  - `getCommands()` 在每次打开时取最新命令。
- 新增 `src/commands/app-commands.ts`
  - `buildAppCommands(input): PaletteCommand[]`，纯函数，便于测试。
  - 输入：sessions、tabs、activeTabId、isSftpCollapsed、placement、动作回调。
- 修改 `src/app.ts`
  - `renderShell(..., options: { topbarActions?: HTMLElement[]; onOpenPalette?: () => void })`。
  - 顶部搜索入口点击调用 `onOpenPalette`，文案改为“搜索会话、命令…”。
- 修改 `src/main.ts`
  - 创建 `CommandPalette`，注入 `buildAppCommands` 和动作回调。
  - 传入 `onOpenPalette`。
- 修改 `src/sftp/transfer-popover.ts`
  - 增加公开 `open(): void`（内部 `show()`）。
- 新增 `src/styles/views/palette.css`，在 `src/styles/index.css` 引入。
- `src/styles/tokens.css`：新增 `--qs-z-palette: 300`（dialog 200 与 toast 500 之间）。
- 测试：
  - `src/commands/command-palette.test.ts`
  - `src/commands/app-commands.test.ts`
  - `src/app.test.ts` 更新 `renderShell` 选项与入口点击。

## 5. 测试与验收

- Ctrl+K 打开/关闭；顶部入口打开；Esc/遮罩关闭；焦点恢复。
- 输入过滤按标题/副标题/关键词，多词 AND；分组顺序稳定；无结果空状态。
- ↑/↓ 循环边界、Enter 执行、点击执行、IME Enter 不执行、Tab 不离开输入框。
- 命令列表：全局动作、当前标签页动作、标签页、会话顺序；会话已打开时聚焦而非新建。
- 关闭当前标签页走确认；文件树/布局切换状态正确；传输面板打开。
- 既有前端 441 项测试、`tsc`、样式检查、构建、Rust 测试保持通过。

## 6. 风险与取舍

- Ctrl+K 会拦截终端里的 Ctrl+K（readline 的 kill-line）；这是命令面板入口的既有提示，用户已预期。如需保留终端 Ctrl+K，可后续改为可配置快捷键。
- 命令列表在打开时快照；面板打开期间会话/标签页变化不会实时刷新，关闭重开即可。
- 已打开会话不重复建连，避免多个 SSH 连接；需要多开仍可从会话卡片/标签页复制入口操作。
- 空查询会列出所有会话，数量很大时依赖结果区滚动；后续可加“最近使用”或默认截断。

## 7. 备选方案

- **顶部下拉面板**：不遮挡终端，但宽度/分组空间小，键盘导航不如居中面板；不选。
- **只做导航（无当前会话动作）**：实现更小，但文件树/传输面板等高频动作仍要离开键盘；不选。
- **把终端搜索/主题/分屏全部纳入**：范围过大，且部分动作还没有稳定 API；后续复用同一注册机制扩展。
