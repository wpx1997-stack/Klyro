# QuickShell 实施路线

> 规格：`docs/SPEC.md`；架构：`docs/ARCHITECTURE.md`。
> 计划按“可独立验证的竖切”拆分；M0 / M1 计划已写出，后续计划在上一阶段验收后补。

## M0 · 工具链 + Tauri 骨架 + SSH 核心 CLI

**状态：** 已完成（2026-11-23）。

**目标：** 证明 Rust/Tauri 工具链可用，先把最高风险的 SSH/SFTP 核心用 CLI 跑通，不碰 UI。

**交付：**
- Rust + MSVC + Node 环境就绪
- Tauri 2 hello app 可启动
- Cargo workspace：`crates/quickshell-core` + `tools/ssh-probe` + `src-tauri`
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
- `quickshell-store`：SQLite 迁移、分组 / 会话 / 转发 / 设置仓储与单元测试
- OS 凭据库：密码与私钥口令只存 Windows Credential Manager，删除会话同步清理
- Tauri commands：分组 / 会话 CRUD 与复制、设置读写、真实连接测试
- 会话管理首屏：分组树、搜索、收藏 / 最近 / 全部筛选、网格 / 列表、拖拽移动
- 会话编辑器：基础 / 网络 / 转发 / 终端四个标签，含密码与公钥认证
- 快速连接：`user@host:port` 解析、真实测试、带入编辑器保存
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

**状态：** 下一阶段（M1 已完成）。

**目标：** 打开会话就是可用的真实 SSH 终端。

**范围：**
- xterm.js + WebGL / Fit / Search / Unicode11
- Tauri Channel 字节流（批处理、UTF-8 跨 chunk 安全）
- 输入、resize、Ctrl+C、断线重连
- 已知主机确认 / 变更拒绝
- 多标签、基础工作区状态栏
- 终端性能 spike 数据记录

**验收：** 在真实服务器上连续执行命令、`tail -f`、`vim`、resize、断开重连；10MB/s 合成输出不冻结 UI。

---

## M3 · SFTP 文件树

**状态：** 计划中（M2 完成后启动）。

**目标：** 工作区左侧 1/4 远端文件树可用。

**范围：**
- 目录树、面包屑、刷新、跟随 cwd
- 上传、下载、拖拽上传、传输队列、进度
- 新建文件 / 文件夹、重命名、删除、权限
- 文本文件预览 / 下载
- 非 UTF-8 文件名明确报错

**验收：** 浏览真实服务器目录，完成 100+ 文件上传下载；列表 5000 项不卡死。

---

## M4 · 工作区效率功能

**状态：** 计划中（M2/M3 完成后启动）。

**目标：** 达到“日常可替换 MobaXterm / FinalShell”的体验。

**范围：**
- 分屏（终端 + 实时日志）
- 快捷命令
- 命令面板
- 会话日志 / 导出
- 终端搜索、复制粘贴保护
- 主题 / 字体 / 快捷键完善
- 空状态、错误状态、toast

**验收：** 完整的日常操作流不依赖命令行手工配置。

---

## M5 · 网络能力

**状态：** 计划中（M1 只保存代理 / 跳板机 / 转发配置，实际连接在此阶段实现）。

**目标：** 专业 SSH 工具的差异化能力。

**范围：**
- 本地 / 远程 / SOCKS5 端口转发
- 多级跳板机（ProxyJump）
- HTTP / SOCKS5 代理
- keepalive、自动重连策略
- 转发状态与可视化

**验收：** 能通过跳板机连接目标机；本地转发能访问远端数据库；SOCKS5 可用。

---

## M6 · 打包、性能与 macOS

**状态：** 计划中（功能稳定后启动）。

**目标：** 可分发、可长期使用。

**范围：**
- Windows NSIS / MSI + 便携 zip
- 启动 / 内存 / 终端吞吐性能验收
- 日志轮转、错误上报本地化
- macOS 构建（WKWebView / Keychain / 字体 / 快捷键 / 安装包）
- 签名与公证（按需）
- 自动更新（后续）

**验收：** 在干净 Windows 机器上安装即用；macOS 上核心功能通过 smoke test。

---

## 横切事项

- 每个里程碑结束跑：`cargo fmt --check`、`cargo clippy -- -D warnings`、`cargo test`、`tsc --noEmit`、前端测试
- 会话配置、凭据、known_hosts 的行为在每个阶段都要覆盖
- 原型 `prototype/` 只做设计参照，不参与正式构建
- 技术决策变化必须回写 `docs/ARCHITECTURE.md`
