# M4 收尾：搜索计数、粘贴保护、快捷键自定义 — 设计

- 日期：2026-11-26
- 状态：已确认，待实现
- 范围：M4 剩余项

## 1. 目标

补齐 M4 的三项收尾能力，同时保持既有终端、工作区、设置和日志行为不回归：

1. 终端搜索显示匹配计数 `N/M` 和无结果状态。
2. 风险粘贴前确认，避免误执行多行命令、不可见控制字符或超大文本。
3. 应用快捷键可自定义、可逐项恢复默认、可全部恢复默认，并持久化。

## 2. 非目标

- 不做搜索大小写敏感、正则或整词开关。
- 不自动过滤、改写或截断粘贴内容。
- 不做剪贴板历史、右键粘贴菜单或粘贴内容审查。
- 不做系统级全局热键；快捷键只在 QuickShell 聚焦时生效。
- 不做多段组合键（如 Ctrl+K Ctrl+C）。
- 不允许自定义弹框导航键（Esc/Tab/Shift+Tab/Enter/Space）。
- 不接管 `Mod+C`、`Mod+D`、`Mod+Z` 等终端控制键。
- 不在本轮引入 macOS 专用快捷键实现；使用 `Mod` 抽象为未来保留空间。

## 3. 现状

- 终端搜索已实现：`Ctrl+F` 打开，Enter/Shift+Enter 跳转，Esc 关闭，使用 xterm `SearchAddon`；缺少计数。
- 复制/粘贴已实现：`Ctrl+Shift+C/V`，`Ctrl+C` 仍是 SIGINT，使用异步 Clipboard API 和错误 toast；没有风险确认。
- 快捷键设置页目前是只读表格，明确标注“自定义将在 M4 提供”。
- `AppSettings` 以单个 JSON 文档存储；新增字段必须兼容旧配置，否则旧字段会被整体重置。
- 终端专用快捷键在 `xterm-view` 的捕获阶段处理；命令面板自己监听 `Ctrl+K`。

## 4. 方案选择

### 4.1 快捷键分发

考虑过三种：

1. **全部集中到一个全局分发器**：统一、但需要把搜索/复制/粘贴从 xterm 视图中搬出，改动面大、回归风险高。
2. **终端内快捷键留在 xterm 视图，应用/工作区快捷键用全局分发器**（采用）：终端相关逻辑保持局部，工作区动作集中管理；两边共享同一份键位解析。
3. 只允许改现有四个快捷键：改动最小，但无法覆盖标签页、文件树、分屏等高频动作。

采用方案 2。终端视图继续在捕获阶段处理搜索/复制/粘贴；全局分发器只处理应用/工作区动作，避免重复触发。

### 4.2 粘贴保护

考虑过：

1. 静默过滤危险字符：会破坏用户复制内容，且不可预期。
2. 一律拦截多行粘贴：安全但打扰日常操作。
3. **仅在风险内容时确认，内容原样粘贴**（采用）：覆盖真实风险，普通单行粘贴无感。

### 4.3 快捷键存储

考虑过：

1. 保存完整键位表：重置、迁移和默认值升级都要处理。
2. **只保存用户覆盖项，运行时与默认值合并**（采用）：旧配置为空对象即全部默认；恢复默认只需清空覆盖；新增动作自动获得默认键。

## 5. 搜索计数

- `SearchAddonLike` 增加可选 `onDidChangeResults(listener)` 和带 `decorations` 的搜索选项；真实 xterm addon 只有传入 decorations 时才会统计并触发 `onDidChangeResults`。
- 搜索时给所有匹配加高亮：用 accent 与当前终端背景混合出的**不透明 `#RRGGBB`** 作为匹配背景（xterm decoration 只接受该格式），accent 本身作为描边和概览标尺颜色；当前匹配使用更强的混合背景。颜色从当前主题的语义 token 解析；关闭搜索时清除。
- 计数或高亮颜色解析失败时隐藏高亮但仍显示计数，不能让 xterm 渲染抛错。
- 搜索条在输入框与上一个/下一个按钮之间增加计数文本 `.qs-terminal-search-count`：
  - 输入为空：隐藏。
  - `resultCount === 0`：显示“无结果”。
  - `resultCount >= 1000` 时上限显示 `1000+`（xterm 默认 `highlightLimit`），例如 `3/1000+`。
  - `resultIndex >= 0`：显示 `${resultIndex + 1}/${resultCount}`。
  - 其他有结果情况：显示 `共 N 个`。
- 事件订阅在视图销毁时释放；关闭搜索时清空计数与高亮。
- 不改变现有搜索快捷键、Enter/Shift+Enter/Esc 行为。

## 6. 粘贴保护

### 6.1 风险分析

纯函数 `analyzePaste(text)` 返回 `PasteRisk | null`：

```ts
type PasteRiskReason = "multiline" | "control" | "large";

interface PasteRisk {
  lines: number;
  chars: number;
  reasons: PasteRiskReason[];
  preview: string;
}
```

判定：

- **multiline**：去掉最多一个末尾换行后，仍包含 `\n` 或 `\r`。
- **control**：包含除 `\n`、`\r`、`\t` 外的 C0 控制字符、`DEL`（U+007F）或 C1 控制字符（U+0080–U+009F）。
- **large**：字符数 > 100_000，或有效行数 > 500。
- `preview`：最多前 8 行、总计最多 1200 字符，仅用于展示，不写日志。

### 6.2 交互

- 设置项 `confirmRiskyPaste` 默认 `true`，位于设置 → 终端 → “粘贴风险内容前确认”。
- 关闭时不确认，直接粘贴。
- 开启且 `analyzePaste` 返回风险时，弹“确认粘贴”对话框：
  - 图标警告；标题“确认粘贴”。
  - 显示风险原因、行数、字符数。
  - `<pre>` 预览前几行，文本只通过 `textContent` 写入。
  - 按钮“取消” / “仍要粘贴”；Esc/遮罩取消。
- 用户确认后调用 `terminal.paste(text)`；取消则什么都不发。
- 保护覆盖两条粘贴路径：
  - 自定义快捷键：读取 `navigator.clipboard`。
  - xterm 原生 paste 事件（右键菜单、Shift+Insert 等）：在终端宿主捕获 `paste`，阻止默认行为，使用 `event.clipboardData` 的文本走同一套分析/确认，再调用 `terminal.paste`。
  - 搜索框内的原生粘贴保持浏览器默认行为，不拦截。
- 剪贴板读取失败/空内容保持现有行为。

### 6.3 接入

- `pasteTerminalClipboard` 增加可选守卫参数：
  - `guardPaste?: boolean`
  - `confirmPaste?: (risk: PasteRisk) => Promise<boolean>`
- 新增 `pasteTerminalText(terminal, text, deps)` 供原生 paste 路径复用；守卫只分析一次，确认后原样传给 `terminal.paste`。
- `xterm-view` 保存当前 `confirmRiskyPaste`，自定义快捷键与宿主 `paste` 事件都传入守卫和 `confirmPasteRisk`。
- 终端设置同步比较新增 `confirmRiskyPaste`，保存后立即作用于已打开终端。

## 7. 快捷键

### 7.1 动作与默认键

动作 ID 使用 camelCase；键位统一使用 `Mod` 表示 Windows 的 Ctrl / macOS 的 Cmd：

| 动作 ID | 名称 | 默认键 |
|---|---|---|
| palette | 命令面板 | `Mod+K` |
| search | 终端搜索 | `Mod+F` |
| copy | 复制终端选区 | `Mod+Shift+C` |
| paste | 粘贴到终端 | `Mod+Shift+V` |
| nextTab | 下一个标签页 | `Mod+Tab` |
| previousTab | 上一个标签页 | `Mod+Shift+Tab` |
| closeTab | 关闭当前标签页 | `Mod+Shift+W` |
| toggleFiles | 显示/隐藏文件树 | `Mod+Shift+B` |
| transfers | 打开传输面板 | `Mod+Shift+J` |
| sessionLog | 打开会话日志 | `Mod+Shift+L` |
| splitRight | 向右分屏查看日志 | `Mod+Shift+\` |
| splitDown | 向下分屏查看日志 | `Mod+Shift+-` |

保留键：
- `Mod+C`、`Mod+D`、`Mod+Z` 永远透传给终端。
- `Mod+V` 保留给 SFTP 文件区的“粘贴上传”，避免被全局动作吞掉。

### 7.2 键位解析

- 只接受 `Mod`（Windows/Linux 仅 Ctrl，macOS 仅 Cmd）+ 可选 `Shift` + 单个非修饰键；另一个平台修饰键不识别。
- 不接受 Alt、裸键、单独修饰键或多段组合。
- `chordFromEvent(event)` 输出规范字符串，例如 `Mod+Shift+C`；Shift 产生的符号做反向归一化（`|`→`\`、`_`→`-`、`?`→`/` 等）。
- `formatChord` 在 Windows 显示 `Ctrl+...`，macOS 显示 `⌘...`。
- `resolveShortcuts(overrides)`：
  - 先收集合法、非保留、互不重复的覆盖项（按动作定义顺序先到先得）。
  - 没有覆盖项的动作，其默认键视为锁定；覆盖项不能占用仍被锁定的默认键。
  - 若有覆盖项因锁定默认被丢弃，相关动作重新变为“无覆盖”，其默认键也加入锁定；重复此过程直到稳定。
  - 最后为未分配动作补默认键；每个动作始终有键位。
  - UI 捕获时用同一解析函数校验冲突，因此正常操作不会产生冲突配置；手改配置中的冲突覆盖会被忽略。
  - 未知动作 ID 忽略；非法覆盖回退默认。
- 默认键本身不会冲突。

### 7.3 分发

终端视图（捕获阶段）：

- 搜索/复制/粘贴使用解析后的自定义键。
- 只在终端宿主内触发；搜索框内不重复处理。
- 仍不拦截普通 `Ctrl+C`。

全局分发器 `ShortcutManager`（document 捕获阶段）：

- 处理命令面板、标签切换/关闭、文件树、传输、会话日志、分屏。
- 以下情况不触发：已有弹框/命令面板/菜单打开、目标在终端搜索框内、事件已处理、IME 组合中。
- 命中时 `preventDefault()` + `stopPropagation()`，避免 xterm 或浏览器再处理。
- 标签切换只遍历已打开的终端标签；在首页时切到第一个终端。
- 首页没有终端时，工作区动作 no-op。
- 命令面板移除自带的硬编码 `Ctrl+K` 监听，统一由分发器打开。
- 分发器读取 AppStore 当前设置，保存后立即生效；不注册系统级热键。

### 7.4 设置界面

- 保留只读的“弹框通用按键”表（Esc/Tab/Shift+Tab/Enter/Space）。
- 新增可编辑“应用快捷键”表：操作、快捷键、恢复。
- 点击快捷键按钮进入捕获状态，显示“按下组合键…”：
  - Esc 取消捕获。
  - 合法且无冲突：写入草稿，退出捕获。
  - 保留键/冲突/不合法：行内错误，保持捕获。
  - 失焦取消捕获。
- 每行有“恢复默认”按钮，已是默认时禁用。
- 表格底部“全部恢复默认”按钮，带确认对话框；无覆盖项时禁用。
- 所有修改只进入设置草稿；点“保存”才持久化；取消/关闭整体回滚。
- 设置说明中标注 `Ctrl+C / Ctrl+D / Ctrl+Z` 保留给终端，`Ctrl+V` 保留给文件区粘贴上传。

## 8. 数据模型与兼容

`AppSettings` 新增：

```rust
#[serde(default)]
pub shortcuts: std::collections::BTreeMap<String, String>,
#[serde(default = "default_true")]
pub confirm_risky_paste: bool,
```

- 默认值：空 map、`true`。
- 旧配置缺少字段时保留其余字段，只补默认值。
- `sanitized`：裁剪键值首尾空白、丢弃空项、限制键值长度与条目数量。
- 前端 `AppSettings` 增加 `shortcuts: Record<string, string>`、`confirmRiskyPaste: boolean`。
- `SettingsDraft` 深拷贝 `shortcuts`，相等比较包含新字段。
- 终端设置同步比较新增 `confirmRiskyPaste` 和 `shortcuts`，保存后更新所有已打开终端。

## 9. 文件轮廓

新增：

- `src/shortcuts/definitions.ts`：动作、默认键、保留键、中文名称。
- `src/shortcuts/keymap.ts`：解析、格式化、校验、覆盖合并。
- `src/shortcuts/manager.ts`：全局分发器。
- 对应 `*.test.ts`。
- `src/terminal/paste-guard.ts`：风险分析。
- `src/terminal/paste-dialog.ts`：确认弹框。
- 对应测试。

修改：

- `src/terminal/search.ts` / `xterm-view.ts`：计数、自定义终端键、粘贴守卫。
- `src/terminal/clipboard.ts`：守卫参数。
- `src/terminal/settings-sync.ts`：新设置字段。
- `src/commands/command-palette.ts`：移除硬编码 `Ctrl+K`。
- `src/views/settings-dialog.ts` / `settings.css`：快捷键表、重置、粘贴设置。
- `src/ipc/types.ts`、`src/lib/settings-draft.ts`。
- `src/main.ts`：创建/销毁全局分发器，接动作。
- `crates/quickshell-store/src/models.rs` / `settings.rs` 测试。
- `docs/ROADMAP.md`、`docs/ARCHITECTURE.md`。

## 10. 测试

- 键位解析：Mod/Ctrl/Meta、Shift 符号归一化、非法键、保留键、冲突、覆盖合并、默认恢复。
- 全局分发器：命中动作、preventDefault、弹框/菜单/搜索框屏蔽、首页 no-op、标签循环。
- 设置界面：捕获按键、冲突提示、逐项恢复、全部恢复（确认）、取消回滚、保存持久化。
- 搜索：计数 `N/M`、无结果、空输入隐藏、关闭清空。
- 粘贴：多行、控制字符、超大、单行无风险、确认/取消、设置关闭。
- Rust：新字段默认、旧 JSON 兼容、sanitize。
- 全量门禁：前端测试、`tsc`、样式检查、生产构建、`cargo fmt/clippy/test`。
- 手工：终端内与 SFTP/设置中的快捷键隔离、粘贴弹框、搜索计数、恢复默认后立即生效。

## 11. 留给实现者

- 快捷键表的视觉密度和捕获态样式。
- 预览截断的具体排版。
- 冲突错误文案的措辞。
- 全局分发器内部函数拆分。
