# Klyro 实施路线

> 规格：`docs/SPEC.md`；架构：`docs/ARCHITECTURE.md`。
> 计划按“可独立验证的竖切”拆分；M0–M3 计划已写出，后续计划在上一阶段验收后补。

## M0 · 工具链 + Tauri 骨架 + SSH 核心 CLI

**状态：** 已完成（2026-11-23）。

**目标：** 证明 Rust/Tauri 工具链可用，先把最高风险的 SSH/SFTP 核心用 CLI 跑通，不碰 UI。

**交付：**
- Rust + MSVC + Node 环境就绪
- Tauri 2 hello app 可启动
- Cargo workspace：`crates/klyro-core` + `tools/ssh-probe` + `src-tauri`
- 密码 / 公钥连接真实 OpenSSH
- known_hosts 校验
- 执行命令、列出 SFTP 目录
- 单元测试 + 可选集成测试

**计划：** `docs/superpowers/plans/2026-11-23-quickshell-ssh-core.md`

**验收：** `ssh-probe` 能连接一次性测试服务器，密码和公钥两种方式都成功；未知 host key 默认拒绝；`cargo test` 通过；Tauri hello 可启动。

---

## M1 · 会话存储 + 会话管理 UI

**状态：** 已完成（2026-11-24）。

**目标：** 用真实 SQLite + Tauri IPC 替换原型 mock 数据，完成可用的会话管理。

**交付：**
- `klyro-store`：SQLite 迁移、分组 / 会话 / 转发 / 设置仓储与单元测试
- OS 凭据库：密码与私钥口令只存 Windows Credential Manager，删除会话同步清理
- Tauri commands：分组 / 会话 CRUD 与复制、设置读写、真实连接测试
- 会话管理首屏：分组树、搜索、收藏 / 最近 / 全部筛选、网格 / 列表、拖拽移动
- 会话编辑器：基础 / 网络 / 转发 / 终端四个标签，含密码与公钥认证
- 未知主机指纹确认弹框；信任后写入 known_hosts，主机密钥变更硬失败
- 设置弹框：深色 / 浅色 / 跟随系统、5 种强调色、两档密度、终端参数、只读快捷键表、关于页
- 空状态、错误态、toast、表单校验；样式统一走语义 token

**未做（按设计留在后续里程碑）：**
- 真实终端、xterm.js、多标签（M2）
- SFTP 文件树与上传下载（M3）
- 代理 / 跳板机 / 端口转发的实际连接（M5）；M1 只保存配置并明确返回“暂不支持”
- 快捷键自定义、命令面板、日志导出（M4）
- macOS Keychain 实测与安装包（M6）

**计划：** `docs/superpowers/plans/2026-11-24-m1-session-management.md`

**验收：** 新建密码 / 公钥会话，重启 App 后分组与会话仍在；密码 / 口令不出现在
SQLite 或 app-data 文件的字节扫描中（M1 尚无文件日志；启动失败只输出不含秘密的通用
错误）；连接测试覆盖成功、认证失败、未知主机信任、主机密钥不匹配与代理 / 跳板机
“暂不支持”；主题与密度切换完整。性能量级见 `docs/PERF_NOTES.md`。

---

## M2 · 真实终端

**状态：** 已完成（2026-11-24）。

**目标：** 打开会话就是可用的真实 SSH 终端。

**交付：**
- `klyro-core` PTY：`TerminalSession`、reader/writer、`TerminalOutput`、
  resize/close、远端退出码与 EOF 宽限；真实 sshd 的 ignored live 测试
- Tauri `TerminalManager`：按 `terminalId` 持有 `SshClient`（M3 可复用）、
  二进制 `Channel<InvokeResponseBody::Raw>` 输出、8 ms / 16 KB 批处理、
  输入 / resize / 幂等断开、关闭原因分类（user / remote_exit / network / unknown）
- 前端 xterm.js 6：WebGL（失败回退 canvas）、Fit、Search、Unicode11；
  深/浅语义主题、强调色只影响光标/选区/链接、字体/字号/行高/滚动缓冲保存后即时同步
- 工作区：固定“会话管理”+ 多终端标签、状态栏、切换不重建 xterm、
  关闭标签确认、关闭窗口确认（仅在仍有活动终端时）
- 打开流程：仅连接成功后创建标签；首批输出不丢；未知主机指纹确认后重试；
  主机密钥变更硬失败且不创建标签
- 重连：断线横幅 + 手动重连；`autoReconnect` 仅对 network/unknown 最多 3 次
  （1/2/4 s 退避）；正常 `exit` 显示“已退出/重新打开”且不自动重连
- 会话设置：`defaultPath` 每次连接/重连生效；`startCommand` 仅每个标签
  首次成功连接执行一次
- 终端搜索（Ctrl+F）、复制/粘贴（Ctrl+Shift+C/V，Ctrl+C 仍是 SIGINT）、
  resize 后远端 `stty size` 一致
- 清屏保留历史：`top`/`clear` 等发送 `CSI 2 J` 时先把当前屏滚入 scrollback，
  避免之前命令的输出被清掉
- 性能：10 MB/s 合成输出（约 13.7 MiB）完整送达 xterm，流式期间可输入/滚动；
  详见 `docs/PERF_NOTES.md`

**未做 / 已知限制（按设计留给后续）：**
- SFTP 文件树、上传下载、cwd 跟随（M3）
- 分屏、命令面板、快捷命令、日志导出（M4）
- 代理 / 跳板机 / 端口转发的实际连接、keepalive 应用（M5）
- SSH Agent、2FA、键盘交互认证
- 搜索不显示 N/M 计数（避免为 xterm decorations 写死颜色，遵守语义 token）
- 尚无“仅 EOF、不发送 close”的假 SSH 服务器集成测试；当前以 EOF 宽限状态机
  单测 + 真实 sshd live 测试覆盖
- macOS / WKWebView 未实测；Vite 仍有 xterm 依赖导致的 >500 kB chunk 警告
- 性能数据来自 debug 构建与一次性 WSL 环境，不代表安装包指标

**计划：** `docs/superpowers/plans/2026-11-24-m2-real-terminal.md`

**验收：** 真实 WSL sshd 上，密码（keyring）与公钥会话均打开真实 PTY；
连续命令、`vim`、`tail -f` + Ctrl+C、resize/stty、多标签、搜索/复制粘贴、
未知主机确认、主机密钥变更硬失败、断线横幅/手动重连、自动重连 3 次上限、
正常 `exit` 不重连、`defaultPath`/`startCommand`、主题预览/字体保存后更新、
删除带打开标签的会话、关闭终端/窗口确认均通过；10 MB/s 合成输出不冻结 UI。

---

## M3 · SFTP 文件树

**状态：** 已完成（2026-11-25）。

**目标：** 工作区左侧 1/4 远端文件树可用。

**交付：**
- `klyro-core`：可复用浏览会话、list/stat/canonicalize、文件操作、64KB 分块可取消
  上传下载、临时文件清理、UTF-8/GBK 文本读写、SHA-256 保存冲突检测与 mode 保留。
- Tauri `SftpManager`：按 `terminalId` 的浏览会话、preflight 计划、按标签排队且单文件串行
  的传输任务、`TransferEvent` 进度/速度/取消、关闭标签/重连的会话与传输清理。
- 前端 SFTP 面板：默认 25%（18%–40% 可拖宽、可折叠）、面包屑、上一级、刷新、当前目录过滤、
  单击选中/双击进入；拖拽、工具栏与 Ctrl+V 上传（单文件/多文件/文件夹递归、保留结构、
  冲突汇总跳过、完成后自动刷新）；
  递归下载（>50MB 或 >100 文件先确认、同名文件跳过、单文件/任务取消）；传输面板
  （顶部栏右上角弹框、仅当前标签页、每任务单进度条、文件行优先文件名与状态、
  已传/总大小/速度文字、取消、完成后收起）。
- 文本编辑器：独立模态、UTF-8/GBK、≤2MB、Ctrl+S、未保存/关闭确认、BOM/换行保留、
  外部修改冲突“重新加载/覆盖/取消”。
- 文件操作：新建文件/文件夹、重命名、递归删除、3×3 权限复选框（文件夹可递归）。
- 跟随终端目录：OSC 7（BEL/ST）增量解析；Linux 远端额外通过同一 SSH 连接的
  `/proc/<shell>/cwd` 观察交互 shell（不写入远端 shell 或配置），默认开启、手动导航不关闭；
  路径不存在时静默保留当前目录；两种来源都不可用时不影响手动浏览。
- 非 UTF-8 文件名隐藏并提示；符号链接显示但不可进入/下载/递归。

**已知限制（不阻塞 M3）：**
- 原生 Explorer 拖拽手势与系统文件/目录对话框的最终点击仍需人工验收；自动化已覆盖
  Tauri 拖放事件之后的坐标命中、上传、冲突与取消链路。
- 5000 项目录的桌面首屏耗时尚未实测；jsdom DOM 构建数据见 `docs/PERF_NOTES.md`，
  不作为帧率或“<150 ms”桌面目标结论。
- 100+ 文件的实际桌面吞吐基准与跟随目录实机跟随待最终桌面验收；传输取消数据
  来自 Task 7 的 debug App live smoke。
- 非 Linux、无 `/proc`、受限权限或 tmux/sudo -i/docker exec 等嵌套 shell 场景仍只依赖
  shell 发送 OSC 7；后台子 shell 的 cwd 变化不会跟随。
- 非 UTF-8 文件名仍按设计隐藏；不跟随本地/远端符号链接。

**计划：** `docs/superpowers/plans/2026-11-25-m3-sftp.md`

**验收：** 前端 457 项测试通过（另有 1 项 opt-in 性能基准默认跳过）、`tsc --noEmit`、
样式检查与生产构建通过；`cargo test --workspace` 通过；WSL OpenSSH live 测试
（core 17 项、Tauri 6 项，需 `QS_TEST_SSH_KEY_PATH`）通过；5000 项目录可在 jsdom
中完整渲染并过滤，数据见 `docs/PERF_NOTES.md`。桌面原生拖拽/选择器、5000 项实机首屏、
100+ 文件吞吐与跟随目录按 `tools/test-ssh/README.md` 做最终人工验收。

---

## M4 · 工作区效率功能

**状态：** 已完成（命令面板、快捷命令、会话日志、分屏日志、搜索计数、粘贴保护、快捷键自定义已交付，2026-11-26）。

**目标：** 达到“日常可替换 MobaXterm / FinalShell”的体验。

**范围：**
- 分屏（已交付：终端 + 远程日志 tail，左右/上下切换、可拖拽、暂停缓冲、重连恢复、500 行上限）
- SFTP 文件区左侧/底部布局切换（底部整窗宽、可上下拖拽高度、可折叠；左侧窄栏优先文件名）
- 快捷命令（已交付：内置命令只读目录 + 内置/我的双页签 + 复制；用户片段 SQLite 持久化）
- 命令面板（已交付：Ctrl+K，搜索会话/标签页/当前会话动作）
- 会话日志 / 导出（已交付：终端输出录制、暂停/继续、预览/导出/删除，默认关闭，20 MB × 10 文件上限）
- 终端搜索（已交付：Ctrl+F、N/M 计数、无结果提示、匹配高亮、上一/下一个）
- 复制粘贴保护（已交付：风险粘贴确认覆盖自定义快捷键与原生 paste，多行/控制字符/超大文本，默认开启）
- 主题 / 字体 / 快捷键完善（已交付：深浅主题、字体/字号/行高、光标、滚动缓冲；快捷键可自定义、逐项/全部恢复默认）
- 空状态、错误状态、toast（已交付）

**验收：** 完整的日常操作流不依赖命令行手工配置。

**当前门禁：** 前端 614 项测试通过（另有 1 项 opt-in 性能基准默认跳过）、`tsc --noEmit`、
样式检查与生产构建通过；`cargo test --workspace` 通过。

---

## M5 · 网络能力

**状态：** 已完成（2026-11-27）。

**目标：** 专业 SSH 工具的差异化能力。

**已交付：**
- 本地 / 远程 / SOCKS5 端口转发；连接后自动启动 `enabled` 规则，断开/重连时清理并恢复。
- 多级跳板机：有序引用已保存会话，每跳独立主机/用户/凭据/代理/keepalive。
- HTTP CONNECT（Basic）与 SOCKS5（用户名密码）代理；代理密码存 OS 凭据库。
- keepalive 生效；自动重连保持 3 次、1/2/4 秒退避，并在重连后恢复转发。
- 顶部“网络”弹层展示运行状态、错误与手动启停。
- 多跳未知主机密钥按用户确认的精确 SHA256 指纹逐台信任。
- 旧 `jumpHost` 保留只读提示，不自动转换。

**验收：** 已通过 WSL2 sshd live 测试：跳板链（含两跳）、HTTP/SOCKS5 代理认证、连接测试、本地/远程/SOCKS5 转发与重连恢复。全量门禁：前端 630 通过 + 1 跳过；Rust 173 + 75 + 28 通过（另有 8 + 21 项 live/opt-in 测试跳过）；`tsc`、样式检查、生产构建、`cargo fmt`、`cargo clippy -D warnings` 通过。

**计划：** `docs/superpowers/plans/2026-11-27-m5-network.md`

---

## M6 · 打包、性能与 macOS

**状态：** 实现完成，**Klyro 1.0.1（logo 修订版）**已生成（2026-11-29）；干净机安装、live 性能与 macOS 实机验收按产品决定不做；内存目标未达标，相关限制保持记录。

**1.0.x 边界：** 不做代码签名、不含自动更新、不声明 macOS 实机支持；设计与计划文档写于 QuickShell/0.2.0 时期，作为历史保留。

**已交付：**
- 品牌切换：产品名 Klyro、identifier `com.klyro.desktop`、Klyro 图标与新版 logo；首次启动从旧 QuickShell 数据目录迁移会话与 known_hosts（密码需重输）。
- 版本统一为 1.0.1（三个 manifest + lockfile 校验脚本），移除用户可见的 M2 标识；1.0.1 按用户新设计替换 logo，功能不变。
- 应用日志 5 MB × 5 轮转；前端未捕获错误写入同一日志；连接/终端/转发/SFTP 关键路径埋点与终端输出吞吐日志。
- 前端 bundle 拆分（xterm 独立 chunk），构建不再有 >500 kB 警告。
- SFTP 5000 项固定行高虚拟滚动（DOM 约 35 行），保留键盘导航、ARIA 与过滤。
- Windows 分发：NSIS（currentUser，不触发 UAC）+ 中英 MSI + 便携 zip + `SHA256SUMS.txt`；
  元数据、图标与版本齐全，产物在 `release/1.0.1/`（已被 git 忽略）。
- 性能测量脚本：`tools/perf/startup.mjs`、`marks.mjs`、`memory.ps1`；release 启动中位数 375.3 ms。
- macOS 平台配置、字体回退、平台化快捷键文案与构建脚本已准备（未实机验证）。

**按产品决定不验收（2026-11-28，不得写成“通过”）：**
- 干净 Windows 11 VM 上的 NSIS/MSI/便携 zip 安装、0.1.0→1.0.1 升级、卸载与 SmartScreen 行为。
- 终端 10 MB/s 吞吐、SFTP 5000 项 release 首屏、100+ 文件传输吞吐、10 会话内存：本轮无可用 SSH 环境，不做 live 验收。
- macOS：`tauri.macos.conf.json`、`scripts/build-macos.sh`、字体回退与 `⌘` 文案已就绪；WKWebView、Keychain、拖拽/文件对话框、dmg 安装、签名与公证不做实机验证（清单见设计 §9.3）。

**未达标：** SPEC 的“10 个已连接会话 ≤ 250 MB”目标保留；空载基线已达 386.5 MB（主进程 29.6 MB + WebView2 356.8 MB，6 进程），差距主要来自 WebView2 固定多进程开销，优化另行规划。

**数据：** `docs/PERF_NOTES.md` 的 M6 段。**设计：** `docs/superpowers/specs/2026-11-27-m6-packaging-design.md`；**计划：** `docs/superpowers/plans/2026-11-27-m6-packaging.md`。

**验收：** 在干净 Windows 机器上安装即用；release 性能数据写入 `docs/PERF_NOTES.md`；macOS 配置与代码准备完成、实机 smoke 结果如实标注。

---

## 横切事项（1.0 线）

- 每个里程碑结束跑：`cargo fmt --check`、`cargo clippy -- -D warnings`、`cargo test`、`tsc --noEmit`、前端测试
- 会话配置、凭据、known_hosts 的行为在每个阶段都要覆盖
- 原型 `prototype/` 只做设计参照，不参与正式构建
- 技术决策变化必须回写 `docs/ARCHITECTURE.md`

---

# V2（2.0）· Agent 终端

> 设计：`docs/superpowers/specs/2026-12-01-v2-agent-program-design.md`。
> 逻辑延续 v1：风险前置、可独立验证的竖切；每个里程碑验收后补下一份详细计划。
> 分支：`master` 为 2.0 开发线，`release/1.0` 只做 1.0.x 缺陷修复；开发数据继续用 `dev:2.0` 的独立 identifier。
> 已确认决策：云端 API + BYOK、当前会话单主机、只读自动/写入确认、只用现有 Rust + Tauri 栈。

## V2-M0 · Agent 核心 CLI 探针

**状态：** 已完成；离线 mock、真实模型与真实 WSL SSH 链路验收均通过。**计划：** [2026-12-01-v2-m0-agent-cli.md](superpowers/plans/2026-12-01-v2-m0-agent-cli.md)。
**实测：** 离线 mock：只读巡检退出码 0；写入步骤返回审批 3；硬拒绝返回 4。真实链路（deepseek-flash + WSL SSH qs@127.0.0.1:2222）：模型生成 8 步只读巡检并在远端全部执行，退出码 0；写入意图下模型先做只读前置检查，因 nginx 未安装而失败即停（退出码 1），未执行任何写入；写入审批拦截另以 mock 模型 + 真实 SSH 验证（退出码 3，nginx 状态前后未变化）。

**目标：** 不碰 UI，用 CLI 验证最高风险链路：模型 → 结构化计划 → 风险策略 → SSH 执行 → 结果判断。

**交付：** `crates/klyro-agent`（OpenAI 兼容流式客户端、SSE、计划 Schema、状态机、风险引擎、`CommandRunner`）；`tools/agent-probe`；本地 mock HTTP/SSE 测试（wiremock）；风险表驱动测试。

**验收：** 对 WSL sshd 跑通只读巡检；`rm -rf /` 硬拒绝；写入无审批不执行；401/429/超时/断流可区分；`cargo fmt/clippy/test` 通过。

## V2-M1 · 配置、凭据与数据层

**状态：** 已完成；自动化门禁与真实 GUI 验收均通过。**计划：** [2026-12-01-v2-m1-config-credentials-data.md](superpowers/plans/2026-12-01-v2-m1-config-credentials-data.md)。
**实测：** 全量门禁：`cargo test --workspace`、`cargo clippy --workspace --all-targets -- -D warnings`、`cargo fmt --check`、前端 660 项测试、`tsc --noEmit`、样式检查与 `npm run build` 全部通过。真实 GUI（dev 2.0）：保存后重启，Provider / Base URL / 模型 / 模式与 Key 状态均保留；正确配置连接成功，模型不存在、网络不可达、错误 Key 三类分别返回对应提示；app-data 字节扫描未发现 Key。1.0.1 数据库（schema 4）副本升级至 5：五张 `agent_*` 表创建成功，原有会话、分组与主题设置保留，`known_hosts` 哈希前后一致；GUI 连接已知主机未重复执行。界面按用户反馈精简：Key 随设置保存、输入框回填并支持眼睛查看，默认启用 Agent。

**目标：** 模型可配置、Key 安全落库、运行数据可持久化。

**交付：** 设置页 Agent 标签（Provider / Base URL / 模型 / Key / 测试连接）；keyring；`005_agent.sql` 与五个仓储；Tauri 配置命令；`klyro-agent` 连接探针。

**验收：** 重启后配置仍在；字节扫描不到 Key；测试连接区分鉴权/模型/网络错误；1.0.1 数据库升级不受影响。

## V2-M2 · Agent 面板与问答会话

**状态：** 已完成（2026-12-02），真实 GUI 手工验收已执行。**计划：** [2026-12-02-v2-m2-agent-panel-chat.md](superpowers/plans/2026-12-02-v2-m2-agent-panel-chat.md)。

**实测：** 全量门禁：`cargo test --workspace`（lib 212 项）、`cargo check --workspace --all-targets`、`npx vitest run`（710 项通过 / 1 项按设计跳过）、`npm run check:styles` 与 `npm run build` 全部通过；`rg` 确认聊天源码（`src-tauri/src/commands/agent_chat.rs`、`crates/klyro-agent/src/chat`）不引用 `start_command` / `CommandRunner` / `klyro_core`。真实 GUI（dev 2.0）：流式问答与停止（保留「已停止」）、任务意图固定提示、历史排序与切换、新建/删除会话、模式切换持久化、面板折叠/展开、重启后会话与消息恢复、Agent 设置页正常。验收中修复 6 处缺陷：中文加粗渲染、加载/发送后不滚到最新、删除非活动会话切走当前会话、生成中切换会话无反馈、停止请求被丢弃卡在「停止中」、连接后仍显示「从未连接」。未验证项：清除 Key 后的引导闭环、错误 Base URL 的错误区分、面板宽度拖拽（代码路径正常，自动化拖拽未生效）。

**目标：** 建立 Agent 交互容器与最小价值：问答、流式输出、会话历史。

**交付：** 右侧可折叠面板、流式回答、停止生成、会话新建/切换/删除、消息持久化、意图分类（问答/澄清）；Agent 未配置时引导用户完成 Provider / 模型 / Key 设置（默认启用 Agent）。

**验收：** 问答流式返回且可停止；重启后会话恢复；任务执行路径断言不产生任何 SSH 命令。

## V2-M3 · 计划与只读执行

**状态：** 未开始。

**目标：** 完成「任务 → 计划 → 只读执行 → 结论」闭环。

**交付：** 计划生成、实时计划卡、只读白名单自动执行、步骤输出与退出码、任务进度、停止、结论卡、上下文构建。

**验收：** 磁盘、nginx 5xx、只读巡检三条意图在真实主机跑通；输出截断正确；停止可中断；全程无写入命令。

## V2-M4 · 写入审批与安全策略

**状态：** 未开始。

**目标：** 让 Agent 能安全地改变远端状态。

**交付：** 写入/高风险审批卡（命令可编辑）、一次性审批令牌、硬拒绝清单、审批与执行审计、串行执行与超时。

**验收：** 批准前不发命令；编辑后重新分类并重新审批；硬拒绝永不发送；同一终端只允许一个 Agent 运行。

## V2-M5 · 偏差处理、计划修订与回放

**状态：** 未开始。

**目标：** 失败可恢复，过程可审计。

**交付：** 偏差卡、重试/跳过/终止、计划版本修订、运行历史、只读回放（时间线/事件/终端回放/倍速）。

**验收：** 失败场景暂停并给出偏差卡；重试后计划变为 v2；回放与事件一致且不产生 SSH 命令。

## V2-M6 · 三模式、加固与 2.0 发布

**状态：** 未开始。

**目标：** 达到可发布质量。

**交付：** auto/plan/flow 完整语义、上下文预算与脱敏、步数/时长/频率上限、E2E、性能记录、文档更新、2.0.0 打包。

**验收：** 三条真实场景通过（含一次失败恢复与一次硬拒绝）；全部横切门禁通过；1.0.x 维护线不受影响。

## 横切事项（2.0 线）

- 每个里程碑结束跑：`cargo fmt --check`、`cargo clippy --workspace --all-targets -- -D warnings`、`cargo test --workspace`、`tsc --noEmit`、`npm test`、`npm run check:styles`；涉及 UI 追加生产构建。
- 安全策略、审批令牌、上下文脱敏在每个阶段都要覆盖；任何写入命令在批准前不得离开本机。
- 原型 `prototype/v2/` 只做视觉与交互参照，不参与正式构建；终端回显按设计不做等价实现。
- 技术决策变化必须回写 `docs/superpowers/specs/2026-12-01-v2-agent-program-design.md` 与 `docs/ARCHITECTURE.md`。
