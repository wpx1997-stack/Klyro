# QuickShell — 右上角传输弹框设计

- 日期：2026-11-26
- 状态：已批准（2026-11-26；范围：仅当前标签页，非模态浮层）
- 关联：`2026-11-25-m3-sftp-design.md`、`2026-11-26-transfer-panel-compact-design.md`

## 1. 背景与目标

传输列表目前挂在文件树底部：展开时挤占文件列表高度，窄栏下尤其明显。参考其他 SSH 工具后，用户希望把它移到**右上角**，用一个按钮打开浮层。

目标：

- 顶部栏右上角新增“传输”按钮，显示当前标签页进行中的任务数。
- 点击按钮打开**非模态**浮层，展示当前标签页的传输列表；可以一边看终端一边看传输。
- 切换标签页时，浮层内容和角标跟随当前标签页；关闭标签页后浮层自动关闭。
- 移除文件树内部的传输面板和工具栏传输按钮，避免两个入口。
- 传输引擎、队列、取消、preflight、事件协议保持不变。

非目标：

- 汇总所有标签页的传输（已确认只显示当前标签页）。
- 模态对话框、传输历史、速率图、跨标签页任务跳转。
- 改变传输面板内部的紧凑行设计（沿用上一轮方案）。

## 2. 方案

### 2.1 顶部栏按钮

- 位置：顶部栏右侧、设置按钮左边。
- 图标：`i-activity`；类名 `qs-topbar-transfer`。
- 角标：当前标签页 `activeCount`（排队 + 进行中）；为 0 时隐藏。角标用强调色。
- ARIA：`aria-label` 为“传输”或“传输（N 个进行中）”；`aria-haspopup="dialog"`、`aria-expanded`、`aria-controls`。
- 当前标签页没有传输存储（例如未打开会话）时按钮禁用；标签页切换后自动启用/禁用。

### 2.2 浮层

- 固定定位在顶部栏下方、右侧 12px：
  `top: calc(var(--qs-topbar-h) + 4px); right: 12px;`
  `width: min(420px, calc(100vw - 24px)); max-height: min(60vh, 520px);`
  `z-index: var(--qs-z-popover)`（新增 token，位于 workspace 之上、dialog 之下）。
- 视觉：`--qs-color-bg-elevated` 背景、1px 边框、圆角、阴影；内部纵向滚动。
- `role="dialog"`、`aria-label="文件传输"`、`aria-modal="false"`。
- 打开：按钮点击；`aria-expanded=true`；焦点移入浮层。
- 关闭：再次点击按钮、`Escape`、点击浮层外部、传输面板头部的关闭按钮；关闭后焦点回到按钮。
- 非模态：不锁背景、不拦截终端快捷键；点击终端会因“外部点击”关闭浮层。
- 打开状态不持久化；重启后默认关闭。

### 2.3 标签页绑定

- `TransferPopover` 持有 `storeForTab(tabId)` 与 `tabs`（activeTabId / titleFor / subscribe）。
- 打开时绑定当前活动标签页的 `TransferStore`；活动标签页变化时重新绑定并重渲染。
- 浮层打开时切换到一个没有传输存储的标签页（如首页）则关闭。
- 角标只反映当前活动标签页；后台标签页的传输继续运行，切到该标签页即可看到。这是已确认的范围取舍。

### 2.4 传输面板调整

- `TransferPanel` 不再自己根据 `TransferStore.visible` 隐藏；浮层外层控制显示/隐藏。
- 无任务时渲染空状态“暂无传输任务”，而不是隐藏面板。
- 新增 `title?: string` 选项：浮层传入 `传输 · <标签页标题>`，默认仍为“传输”。
- 头部“隐藏”按钮改为关闭（`i-x`，“关闭传输面板”），调用 `onClose`；折叠、取消全部、清除行为不变。
- 浮层内面板去掉 `border-top`，高度填满浮层，由面板 body 纵向滚动。

### 2.5 移除文件树内部入口

- `SftpPanel` 不再创建 `TransferPanel`，不再渲染 `.qs-sftp-transfers`。
- 移除文件树工具栏的传输按钮和角标（`qs-sftp-transfer-toggle` / `qs-sftp-transfer-count`）及 `renderTransferState`。
- `SftpPanel` 暴露 `transferStore` getter，供顶部栏浮层读取；上传/下载/取消仍使用同一个 store。
- `TransferStore` 本身不改；`visible`/`show`/`hide` 保留给现有 store 测试与未来内嵌场景，但生产 UI 不再依赖。

### 2.6 代码边界

- 新增 `src/sftp/transfer-popover.ts`：顶部栏按钮、浮层外壳、打开/关闭、标签页绑定、空状态、角标、焦点与外部点击。
- 修改 `src/sftp/transfer-panel.ts`：`title`、`onClose`、空状态、移除自隐藏逻辑；头部按钮改为关闭。
- 修改 `src/sftp/panel.ts`：移除内嵌传输面板和工具栏入口；新增 `transferStore` getter。
- 修改 `src/app.ts`：`renderShell` 接受额外的顶部栏动作按钮。
- 修改 `src/main.ts`：创建 `TransferPopover`，注入 `workspaceStore` 和 `workspaceView.sftpPanelFor(...)?.transferStore`，把按钮交给顶部栏，把浮层挂到 root。
- 修改 `src/styles/layout.css`、`src/styles/views/sftp.css`、`src/styles/tokens.css`：按钮角标、浮层、空状态、`--qs-z-popover`；删除旧的内嵌传输按钮样式。
- 修改/新增测试：
  - `src/sftp/transfer-popover.test.ts`：打开/关闭、Escape/外部点击、角标、标签页切换重绑、空状态、关闭按钮、无 store 禁用。
  - `src/sftp/transfer-panel.test.ts`：空状态、标题、关闭回调；移除依赖 `SftpPanel` 内嵌传输面板的测试。
  - `src/sftp/panel.test.ts` / `upload.test.ts`：确认文件面板不再渲染传输入口，`transferStore` 可访问。
  - `src/workspace/workspace.test.ts` 或 `src/app.test.ts`：顶部栏额外动作按钮被插入。
- `docs/ROADMAP.md`：记录右上角传输弹框。

## 3. 交互示意

```
QuickShell                          [传输 ②] [设置]
────────────────────────────────────────────────────
 标签页 …
────────────────────────────────────────────────────
 workspace / terminal
                              ┌ 传输 · 阿里云       [×] ┐
                              │ 1 个进行中  [取消全部] │
                              │ 下载 0/1 · 67%        │
                              │ [──── 67% ────] 传输中 │
                              │ 📄 big-file.tar.gz     │
                              │   67% · 7.4/11 MB · 389 KB/s │
                              └───────────────────────┘
```

## 4. 测试与验收

- 点击右上角按钮打开浮层；再次点击、Escape、外部点击、关闭按钮都能关闭。
- 角标显示当前标签页进行中数量；切换标签页后角标和列表同步。
- 浮层打开时切换标签页不会关闭（新标签页有传输存储时），内容立即切换。
- 无任务时显示“暂无传输任务”；有失败/已完成任务时仍可查看和清除。
- 文件树内部不再出现传输面板或传输按钮。
- 上传/下载/取消/冲突确认行为不变。
- 前端全量测试、`tsc`、样式检查、构建、Rust 测试保持通过。

## 5. 风险与取舍

- 只显示当前标签页：后台标签页的传输在角标中不可见；需要切过去查看。已由用户确认。
- 非模态浮层会遮挡右上角终端内容；点击外部即可关闭，尺寸限制在 60vh/420px。
- 移除内嵌入口后，文件树工具栏少一个按钮；顶部栏成为唯一入口。
- 浮层不持久化打开状态；刷新/重启后关闭。

## 6. 备选方案

- **所有标签页汇总**：信息最全，但需要聚合多个队列、任务标注标签页、跨标签页跳转；本次不选。
- **模态对话框**：实现简单，但会阻断终端操作，不适合持续监控；不选。
- **保留内嵌面板并新增浮层**：两个入口、两套可见性状态，容易混淆；不选。
