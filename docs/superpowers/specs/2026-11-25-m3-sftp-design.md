# QuickShell M3 · SFTP 文件工作区设计

> 状态：已实现（2026-11-25）
> 日期：2026-11-25
> 上位规格：`docs/SPEC.md`、`docs/ARCHITECTURE.md`
> 前置：M2 真实终端已完成（`master` `ae7daa5`）

## 1. 目标

工作区左侧变成真实的远端 SFTP 文件区，右侧保持 M2 终端；文件浏览、上传、下载、编辑、权限和跟随终端目录全部打通。

M3 完成后，用户可以不离开 QuickShell：

- 双击本地文件/文件夹拖进远端目录上传；
- 浏览远端目录并递归下载；
- 直接编辑远端 UTF-8/GBK 文本并保存；
- 新建、重命名、删除、修改权限；
- 在传输队列查看进度、速度和取消。

## 2. 范围与非目标

### 范围

- 左侧 1/4 SFTP 文件区，可拖宽（18%–40%）、可折叠。
- 面包屑、上一级、刷新、当前目录过滤。
- 跟随终端 cwd（best effort，OSC 7）。
- 上传：单文件、多文件、文件夹递归、保留目录结构。
- 下载：单文件、文件夹递归、保留目录结构。
- 传输面板：进度、已传/总大小、速度、取消；空闲时隐藏。
- 编辑远端文本：UTF-8/GBK，≤2MB，Ctrl+S 保存，关闭确认。
- 权限：读/写/执行复选框（所有者/组/其他），文件夹可递归。
- 新建文件/文件夹、重命名、删除。
- 5000 项目录不卡顿。

### 非目标（M3 不做）

- 文件树 Ctrl/Shift 多选、批量下载多个独立节点。
- 从远端拖出到 Windows 资源管理器。
- 远端目录之间拖动移动。
- 断点续传、自动重试、并行多文件传输。
- 递归搜索、文件内容搜索。
- setuid/setgid/sticky 特殊权限。
- 非 UTF-8 文件名；底层库会替换为 U+FFFD，M3 用启发式识别并隐藏这些条目、显示警告，不做协议级改造。
- SFTP 独立 SSH 连接、代理/跳板机。
- 远端文件监听/自动刷新。

## 3. 已确认交互

### 3.1 打开与布局

- 打开服务器后，文件树初始路径：会话 `defaultPath`，否则远端 home。
- 文件树默认 25%，可拖动 18%–40%；工具栏按钮折叠/展开，折叠后终端占满。
- 文件树只显示当前目录，不展开嵌套树；双击目录进入。
- 单击选中；双击文本文件打开编辑器；双击目录进入。
- 页面顶部不再有快速连接；会话卡片双击打开终端（M2 已改）。
- 终端和文件树共用同一条 SSH 连接。

### 3.2 拖拽上传

- Windows 资源管理器拖入工作区。
- 落点规则：
  - 目录行 → 上传进该目录；
  - 文件行 → 上传到该文件所在目录；
  - 文件树空白区 → 上传到当前目录；
  - 右侧终端区域不接受文件拖放。
- 支持单文件、多文件、文件夹递归，保留本地相对目录结构。
- 同名文件夹合并；同名文件全部跳过。
- 开始上传前统一检查冲突，只弹一次汇总框列出所有冲突文件；确认后跳过这些文件，继续上传其余文件。
- 上传没有大小/数量阈值提示。
- 工具栏提供“上传文件”“上传文件夹”入口，效果等同拖拽。

### 3.3 下载

- 单选：一个文件或一个文件夹。
- 单文件：系统“另存为”选择目标文件。用户明确选择的已有文件直接覆盖（系统对话框已确认），不再套用“同名跳过”。
- 文件夹：选择本地目录，在该目录下创建远端文件夹同名目录并保留结构。
- 本地同名文件夹合并；递归任务中的同名文件跳过。
- 开始下载前递归统计远端文件数/总大小：
  - 总大小 > 50MB 或文件数 > 100：弹框说明规模，用户确认后开始。
- 同名文件冲突在任务开始前汇总提示一次，全部跳过。
- 任务和单个文件都可取消；取消/失败删除未完成的部分文件。

### 3.4 传输面板

- 空闲时完全隐藏，不占文件树高度。
- 开始上传/下载时自动出现在文件树底部。
- 传输中可折叠、隐藏；文件树工具栏“传输”图标带进行中数量，点击恢复。
- 每个文件显示：名称、目标路径、百分比、已传/总大小、实时速度、状态。
- 顶部显示整体进度和“取消全部”；单行可取消。
- 全部完成后自动收起；失败/取消保留提示，用户可查看并清除。
- 切换标签后任务继续；关闭标签时取消该标签所有未完成传输。
- 同一标签允许多个传输任务排队；任务/文件串行执行，一次只传一个文件，保证进度和取消行为可预测。排队任务显示在面板中，可取消。

### 3.5 文本编辑器

- 独立居中大模态，不占用右侧终端。
- 无保存按钮；Ctrl+S 保存，右上角 X 关闭。
- 顶部显示远端路径、编码选择（UTF-8/GBK）、未保存标记；底部提示 `Ctrl+S 保存`。
- 打开：≤2MB；先严格 UTF-8，失败回退 GBK；含 NUL/二进制或两种编码都失败则拒绝编辑。
- 手动切换编码会重新读取文件；有未保存修改时先确认放弃。
- 保存：按当前编码写回；GBK 无法表示的字符报错，不落盘。
- 每次保存都弹确认框（有修改时）；每次关闭若有未保存修改都弹“保存 / 放弃 / 取消”。
- 关闭时选择“保存”视为已通过关闭确认，不再二次弹保存确认。
- 保存前读取服务器当前文件并比较打开时记录的 SHA-256：
  - 若已变化，弹“重新加载 / 覆盖 / 取消”；覆盖需再次确认。
- 保存成功后更新基线哈希并清除未保存状态；未修改关闭不提示。
- 文件创建：新建空文件后可直接打开编辑器。

### 3.6 新建 / 重命名 / 删除 / 权限

- 新建文件、文件夹：居中输入框；名称不能为空、不能包含 `/` 或 NUL。
- 重命名：同一目录内改名；目标已存在则拒绝。
- 删除：确认框；文件夹递归删除，明确提示不可恢复。
- 权限：
  - 复选框 3×3：所有者/组/其他 × 读/写/执行。
  - 打开时按当前 mode 回显；保存时转换为数字 mode。
  - 文件夹可勾选“递归应用到子项”，勾选后二次确认。
  - 特殊位不做。
- 所有操作完成后刷新当前目录；选中项尽量保持。

### 3.7 跟随终端目录

- 文件树工具栏有“跟随终端目录”开关，默认开启。
- 解析终端输出中的 OSC 7（`ESC ] 7 ; file://host/path BEL/ST`），只接受绝对路径。
- 收到 OSC 7 且开关开启时切换到该目录；手动导航不会关闭开关，下一次 OSC 7 仍会跟随。
- shell 不发送 OSC 7 时保持手动导航；M3 不注入 shell 钩子、不修改远端 shell 配置。
- 路径不存在或无权限时静默忽略并保留当前目录。

### 3.8 连接与重连生命周期

- shell `exit` 后 SSH 连接仍可能存活：文件树继续可用，方便下载日志；标签显示“已退出”。
- 网络断开：文件树保留路径但标记“连接已断开”，所有新 SFTP 操作报错；进行中的传输失败并清理临时文件。
- 自动/手动重连会生成新 `terminalId`：前端停止旧传输、关闭旧 SFTP 会话，用新 `terminalId` 重新打开浏览会话并重新列出当前路径；失败则回退 home。
- 编辑器打开期间重连：保留编辑内容，保存时使用当前 `terminalId`；连接不可用时保存失败并保留编辑内容。
- 关闭标签：先取消该标签所有传输，再关闭 SFTP 会话，最后断开终端。`confirmClose` 仍只控制“关闭已连接终端”的确认；确认框在存在未完成传输时补充说明会取消传输。编辑器的未保存确认始终存在，不受该设置影响。

## 4. 技术方案

### 4.1 连接与所有权

- 采用已确认方案 A：每个标签一个浏览用 SFTP 会话；每个传输任务使用独立 SFTP 通道。
- `TerminalManager` 继续拥有 `SshClient`；改为内部 `Arc<SshClient>`，对外支持按 `terminalId` 克隆句柄。终端、浏览、传输都复用同一条 SSH 连接。
- shell 退出只结束终端 reader，不强制丢弃仍存活的 SSH 连接和 SFTP 会话；标签/连接显式关闭才释放。
- `SftpManager` 按 `terminalId` 持有浏览会话；新增 `sftp_close(terminalId)`，由前端在标签关闭/重连换绑时调用；关闭时取消该 terminalId 的传输并丢弃会话。
- 传输任务从 `Arc<SshClient>` 新开 SFTP subsystem 通道；取消时关闭该通道，互不影响终端。
- 网络断开后旧 terminalId 的 SFTP 通道自然失效；重连后前端用新 terminalId 重新绑定，旧会话 best-effort 关闭。

### 4.2 核心 SFTP 层

`quickshell-core/src/sftp.rs` 扩展为可复用会话：

- `open_sftp(&self) -> SftpSession`
- `RemoteEntry` 增加 `modified: Option<u64>`、`mode: Option<u32>`。
- `SftpClient`（包装 `SftpSession`）提供：
  - `list_dir`、`canonicalize`、`stat`
  - `create_file`、`create_dir`、`rename`、`remove_file`、`remove_dir`
  - `chmod`
  - `read_file(path, max_bytes)`、`write_file_atomic(path, bytes, expected_sha256)`
  - `upload_file(local, remote, progress, cancel)`、`download_file(remote, local, progress, cancel)`
- 传输按 64KB 分块，进度回调节流到 100ms。
- 上传/下载都写临时文件，完成后 rename 到目标；取消或失败删除临时文件。
- 保存文本时先 `stat` 原文件并记录 mode；临时文件 rename 成功后重新应用该 mode，避免脚本丢失执行位。目录不可写导致无法创建临时文件时，回退到直接截断写入（仍先做 SHA-256 冲突检查）。
- 递归遍历由 Tauri service 负责；核心只做单文件/单目录操作。
- 非 UTF-8 文件名、绝对/`..` 本地路径、NUL 明确拒绝。
- 文件名启发式：名称含 U+FFFD 时视为非 UTF-8，条目从列表隐藏并在目录顶部显示“N 个非 UTF-8 文件名已隐藏”，不进行 stat/rename/remove。
- 符号链接：列表显示但不可进入、不可下载、不可 chmod；递归上传/下载跳过并汇总提示。本地符号链接/junction 一律不跟随。
- 编码：UTF-8 严格解码；失败后用 `encoding_rs` 的 GBK（实际兼容 GB18030）解码。保存时按当前选择编码严格编码，保留原换行形式。新建文件不写 BOM；已有 UTF-8 BOM 文件保存时保留 BOM，避免悄悄改变原文件字节。GB18030 可表示的字符允许保存，失去 GBK 兼容性由用户选择编码承担。

### 4.3 Tauri 层

- `SftpManager`：浏览会话、传输任务注册表、取消令牌、进度事件。
- 命令：
  - `sftp_list(terminalId, path)`
  - `sftp_stat(terminalId, path)`
  - `sftp_mkdir`、`sftp_create_file`、`sftp_rename`、`sftp_remove`、`sftp_chmod`
  - `sftp_read_text`、`sftp_write_text`
  - `sftp_preflight_upload(terminalId, targetDir, localPaths) -> TransferPlanSummary`
  - `sftp_upload(planId, onEvent) -> taskId`
  - `sftp_preflight_download(terminalId, remotePaths, localDir) -> TransferPlanSummary`
  - `sftp_download(planId, onEvent) -> taskId`
  - `sftp_cancel_transfer(taskId)`
  - `sftp_close(terminalId)`
- preflight 在 Rust 内保存完整计划，向 IPC 只返回 `planId + totalFiles + totalBytes + conflicts + warnings`；计划在启动、取消或 10 分钟后释放。前端确认后调用 start，start 立即返回 `taskId`，不等待传输结束；计划执行前重新校验目标冲突，新增冲突按“跳过”处理并上报。
- 每个标签允许多个任务排队；`taskQueued` 事件立即出现，排队任务可取消。同一标签同一时刻只执行一个文件传输。
- 进度使用 `Channel<TransferEvent>`，每个任务独立；不使用全局事件总线或轮询。
- `TransferEvent`：
  - `taskQueued { taskId, direction, totalFiles, totalBytes }`
  - `taskStarted { taskId }`
  - `fileStarted { taskId, fileId, name, source, target, size }`
  - `progress { taskId, fileId, transferred, total, bytesPerSecond }`
  - `fileDone`、`fileSkipped { reason }`、`fileFailed { message }`
  - `taskDone { files, skipped, failed }`、`taskCancelled`、`taskFailed { message }`
- 取消排队任务直接移除；取消执行中任务停止当前文件、删除临时文件并结束任务。
- 错误码新增：`sftp`、`sftp_conflict`、`sftp_encoding`、`sftp_too_large`、`sftp_cancelled`、`sftp_permission`、`sftp_path`、`sftp_plan_expired`。

### 4.4 前端

- `SftpStore` 按 `tabId` 保存路径、条目、加载/错误、跟随开关、选中项。
- `SftpPanel` 挂到工作区左侧，负责面包屑、工具栏、列表、拖放命中和传输面板。
- `TransferStore` 按标签保存任务/文件状态；事件驱动更新，空闲自动隐藏。
- 编辑器独立模态，复用现有 dialog 组件；不使用右侧终端替换。
- 权限面板复用模态和复选框样式。
- 拖放使用 Tauri `onDragDropEvent` 获取本地路径；前端用坐标 `elementFromPoint` 判定目录行/文件行/空白。
- 文件树支持拖宽：保存宽度到设置或本地状态；提供折叠按钮。
- 当前目录过滤仅在已加载条目上做前端过滤，不发请求。
- 主题、字体、打开/关闭确认继续使用现有语义 token 和 `confirmClose` 设置。

### 4.5 跟随 cwd

- 前端在 `TerminalController` 的数据回调中扫描 OSC 7；只保留很小的尾部缓冲。
- 解析 URI 的 path，decode 后发送给 `SftpStore.navigate`；错误静默忽略。
- 不修改 shell，不依赖 `/proc`。

## 5. 安全与隐私

- 不上传/下载文件内容写日志、localStorage、SQLite。
- 本地路径只来自 Tauri 拖放或系统对话框；后端再次验证存在且为普通文件/目录。
- 远端文件名转本地路径时拒绝 `/`、`\`、`..`、NUL、绝对路径。
- 递归遍历不跟随符号链接，防止环路和越界。
- 编辑保存使用 SHA-256 基线检测远端变化。
- 所有临时文件在取消/失败时清理；无法清理时提示用户。
- 仅使用已认证 SSH 连接，不新建第二套凭据。

## 6. 性能与验收

- 5000 项目录：首屏 <150ms（debug 构建记录）；滚动/筛选可操作。
- 100+ 文件上传下载：进度持续更新，取消后 2s 内停止并清理。
- 大文件下载阈值提示：>50MB 或 >100 文件。
- 上传递归文件夹：结构正确、空目录保留、同名文件跳过。
- 文本编辑器：UTF-8、GBK 往返内容一致；>2MB/二进制拒绝。
- 保存冲突：外部修改后保存触发“重新加载/覆盖/取消”。
- 权限复选框保存后 `stat` 结果一致；递归权限生效。
- 跟随目录：OSC 7 shell 可跟随，不发送时不影响手动浏览。
- 关闭标签/退出 App：传输取消、SFTP 会话释放、manager 清空。

## 7. 测试策略

- 核心单元：路径拼接/清理、编码检测、mode 转换、临时文件命名、取消状态。
- Live SFTP（`#[ignore]`）：list/stat、上传下载单文件/递归、冲突跳过、取消、chmod、UTF-8/GBK 读写、保存冲突。
- Tauri 单元：preflight 计划、任务队列、事件序列、标签关闭取消。
- 前端单元：SftpStore、TransferStore、OSC 7 解析、编辑器 dirty/确认状态、权限换算、拖放落点判定。
- Live App：真实 WSL sshd 拖拽单文件/多文件/文件夹、进度/速度/取消、下载阈值、编辑器、权限、跟随 cwd。

## 8. 构建顺序（给计划阶段）

1. 核心 SFTP 会话、元数据、编码、单文件传输、取消、临时文件。
2. Tauri SftpManager、命令、preflight、TransferEvent Channel。
3. 前端 SftpStore/SftpPanel、面包屑、列表、刷新、布局/折叠。
4. 上传：拖放、文件/文件夹选择、冲突汇总、队列、进度、取消。
5. 下载：另存为/目录选择、递归、阈值提示、冲突跳过、取消。
6. 编辑器：读取/编码切换/保存/关闭/冲突/权限模态。
7. 跟随 cwd、性能、live 验收、文档。

## 9. 已确认决策摘要

- 上传支持单文件/多文件/文件夹递归，保留结构；上传不设大小/数量阈值。
- 上传/下载同名文件全部跳过，开始前汇总提示一次；同名目录合并。
- 拖放落点：目录行 → 该目录；文件行 → 文件所在目录；空白 → 当前目录；终端不接受。
- 下载支持文件夹递归、保留结构、单文件/任务取消；>50MB 或 >100 文件先提示。
- 传输面板按标签独立，自动出现，可折叠/隐藏，工具栏恢复，空闲隐藏。
- 编辑器：独立模态、无保存按钮、Ctrl+S、X 关闭、UTF-8/GBK、≤2MB、每次有修改的保存/关闭都确认；无修改关闭不提示。
- 权限用 3×3 复选框，文件夹可递归，特殊位不做。
- 文件树 25%（18%–40%）、可折叠；当前目录过滤；单选。
- 连接复用：每标签浏览会话 + 每任务独立 SFTP 通道；进度用 Channel；编码/冲突在后端。
- 跟随 cwd 为 OSC 7 best effort，不修改 shell。
- shell 退出后文件树可继续使用；网络断开标记不可用；重连后按新 terminalId 重新绑定，传输失败清理。
- 传输 start 立即返回 taskId；preflight 用 planId 保存计划；每标签多任务排队、单文件串行。
- 单文件下载到用户确认的已有路径直接覆盖；跳过规则只用于递归文件夹任务。
- 非 UTF-8 文件名隐藏并警告；符号链接递归跳过。
- 编辑器保存保留原 mode；目录不可写时回退直接写入。
- 编辑器未保存确认不受 `confirmClose` 影响；关闭标签取消传输时会补充提示。
- GBK 使用 `encoding_rs` 的 GBK/GB18030 兼容解码；保留换行；新建文件无 BOM，已有 UTF-8 BOM 原样保留。
