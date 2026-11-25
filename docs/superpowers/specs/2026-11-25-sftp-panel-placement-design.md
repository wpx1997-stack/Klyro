# QuickShell — SFTP 文件区布局切换与窄栏可读性

- 日期：2026-11-25
- 状态：已实现（2026-11-26）
- 关联：M3 SFTP 文件工作区（`2026-11-25-m3-sftp-design.md`）

## 1. 背景与目标

当前文件区固定在工作区左侧，默认占 25%（可拖到 18%–40%）。每行有 5 列：
图标 15px、文件名（剩余）、大小 52px、权限 34px、修改时间 74px，加上间距和内边距，
固定开销约 200px。窗口 1200px 时侧栏只有约 300px，文件名实际只剩 60–80px；
时间列本身也放不下 `YYYY-MM-DD HH:mm`。用户反馈文件名是最关键的信息，却被截断。

目标：

- 支持文件区在**左侧**与**底部**之间切换，底部模式用整窗宽度显示文件名。
- 左侧模式仍然可用：窄栏下优先保证文件名，次要列让位。
- 切换和尺寸都记住，重启后保持。
- 不改变文件树语义、上传/下载、拖放、折叠、传输面板等既有行为。

非目标：

- 右侧放置、每个标签页独立布局、浮动/独立窗口。
- 改变目录树结构或增加新的文件操作。

## 2. 现状与约束

- `WorkspaceView` 的 pane 是 flex row：`[SFTP host][5px resizer][terminal slot]`。
  host 使用 `flex-basis` 百分比（18–40），resizer 监听横向鼠标和左右方向键。
- SFTP 面板内部与宽度无关：工具栏、面包屑、过滤框、列表、传输面板都是纵向排列。
- 行是 CSS grid：`15px minmax(0, 1fr) 52px 34px 74px`；时间格式
  `YYYY-MM-DD HH:mm`（`formatModified`），权限为三位八进制。
- xterm 视图自带 `ResizeObserver` 并调用 `fit()`，布局尺寸变化后终端会自动重排。
- 面板折叠是每个标签页的状态，折叠后显示 26px 展开导轨。
- 样式只能用语义 token；`prototype/` 不得修改。

## 3. 方案

### 3.1 放置方式与入口

- 全局设置（所有标签页一致），localStorage 键 `quickshell.sftp.placement`，
  取值 `left`（默认）或 `bottom`。
- 在 SFTP 工具栏“折叠文件树”按钮旁增加一个切换按钮：
  - 左侧模式：图标 `i-panel-bottom`，标题“文件区移至下方”。
  - 底部模式：图标 `i-panel-left`，标题“文件区移至左侧”。
  - 新增 SVG symbol `i-panel-bottom`（`index.html` 的 sprite；不改 `prototype/`）。
- 切换立即作用于所有已打开 pane，并同步每个面板的按钮图标、标题和行密度。

### 3.2 底部布局

- pane 增加类 `is-sftp-bottom`，改为 flex column；通过 CSS `order` 排列：
  终端在上、5px 横向分隔条、文件区在下、折叠导轨在最下。DOM 结构不移动。
- 高度使用独立持久化键 `quickshell.sftp.height`，默认 35%，范围 22%–55%，
  另加 `min-height: 160px`，避免小窗口下只剩工具栏。
- 横向分隔条：
  - 鼠标按住上下拖拽实时调整文件区高度，松手后保存；范围 22%–55%。
  - `cursor: row-resize`，ARIA `orientation="horizontal"`，标签“调整文件区高度”，
    `aria-valuemin/max/now/text` 同步百分比。
  - `ArrowUp` / `ArrowDown` 调整，Shift 加速。
- 隐藏：底部模式使用与左侧相同的折叠按钮隐藏文件区和分隔条，底部保留 22px
  横向导轨和“展开文件区”按钮；终端占满剩余空间。展开时恢复隐藏前的高度。
  隐藏只影响可见性，不销毁面板状态（路径、选择、过滤、传输任务都保留）。
  折叠状态仍按标签页保存，切换放置方式不丢失。
- 左侧宽度和底部高度分别保存；来回切换不互相覆盖。

### 3.3 行布局（窄栏列优先）

- 面板根元素增加 `is-placement-left` / `is-placement-bottom` 类。
- 底部（宽屏）：保持现有 5 列和完整时间 `YYYY-MM-DD HH:mm`。
- 左侧（窄栏）：
  - 隐藏“权限”列（权限仍可在右键/属性对话框中查看）。
  - 时间压缩：当年显示 `MM-DD`，跨年显示 `YY-MM-DD`。
  - 网格调整为 `15px minmax(0, 1fr) 52px 62px`。
  - 每行 `title` 提供完整信息：完整修改时间 + `权限 644`，长文件名可悬停确认。
- 切换放置方式时强制重建行（`renderedRowKey` 失效），让时间格式立即更新；
  目录内容、选择、过滤和滚动位置不变。

### 3.4 代码边界

- `src/workspace/workspace.ts`
  - 新增放置方式常量、读取/保存、`sftpPlacement` getter、`setSftpPlacement`、
    `setSftpHeight`、`applyPlacement`；resizer 的拖动轴和键盘方向按放置方式分支。
  - `SftpPanelLike` 增加可选 `setPlacement?`。
- `src/sftp/panel.ts`
  - 新增 `placement`、切换按钮、`onTogglePlacement` 选项和 `setPlacement`。
  - `formatModified(modified, compact)` 支持压缩格式；`createRow` 根据放置方式
    写 title/时间；工具栏按钮状态同步。
- `src/main.ts`：创建面板时注入切换回调。
- `index.html`：新增 `i-panel-bottom` symbol。
- `src/styles/views/workspace.css`、`src/styles/views/sftp.css`：两种放置方式的
  布局、分隔条、折叠导轨、窄栏列规则；全部使用语义 token。
- `docs/ROADMAP.md`：把该能力记入 M3 后续/M4 范围。

### 3.5 测试

- `workspace.test.ts`：
  - 默认左侧；切换到底部后 pane 类、resizer 方向/标签/ARIA 正确。
  - 高度拖拽和键盘夹在 22%–55%，持久化后新实例恢复。
  - 切换放置方式保留各自的宽度/高度；折叠/展开在底部模式仍工作。
- `panel.test.ts` / `upload.test.ts`：
  - 切换按钮调用回调；`setPlacement` 更新按钮标题和面板类。
  - 左侧模式时间为 `MM-DD HH:mm`，行 title 含完整时间与权限；
    底部模式为完整时间。
- 既有 411 项前端测试、Rust 测试、`tsc`、样式检查、构建全部保持通过。

## 4. 风险与取舍

- 底部模式会减少终端高度；xterm 会自动 fit，传输面板展开时进一步压缩列表，
  但传输面板本来就可折叠。
- 左侧模式仍受栏宽限制，超长文件名只能悬停查看；要完整宽度请切到底部。
- 底部模式行会很宽，名称列留白较多；v1 不额外增加列或分栏，保持信息密度稳定。
- 全局放置方式而非每标签页：实现简单、行为可预期；如果以后需要按标签页记忆，
  再把存储键扩展为按 tab 保存。

## 5. 验收

- 左侧默认 25% 时，文件名可见长度明显增加（约多 50px），时间不再被截断。
- 切换到底部后，文件区横跨整个工作区，长文件名完整显示，分隔条可调高度。
- 重启应用后放置方式、左侧宽度、底部高度都保持。
- 折叠/展开、上传下载、拖放、传输面板、编辑器、跟随目录在两种布局下均正常。
