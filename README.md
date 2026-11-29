# Klyro

一个为个人工作流设计的现代化 SSH GUI 客户端：快速、克制、中文优先，把会话、远端文件和终端放在同一个窗口里。

从 QuickShell 升级：首次启动会把旧数据目录中的会话库与 `known_hosts` 复制到 Klyro；已保存的密码不会迁移，需要重新输入。历史设计与计划文档写于 QuickShell 时期，保留原名。

## 当前阶段

- M0 已完成（2026-11-23）：Rust/MSVC 工具链、Tauri 2 桌面壳、`klyro-core`
  （密码/公钥认证、known_hosts、命令执行、SFTP 目录读取）和 `ssh-probe` CLI。
- M1 已完成（2026-11-24）：SQLite 会话/分组/设置存储、Windows Credential Manager
  凭据、会话管理首屏与分组树、会话编辑器、真实连接测试与主机指纹确认、
  转发规则配置保存（实际转发执行在 M5）、主题/密度/强调色设置，以及空状态、错误态和 toast。
- M2 已完成（2026-11-24）：真实 SSH PTY 终端、xterm.js 6（WebGL / Fit / Search /
  Unicode11）、多标签工作区、状态栏、断线横幅与手动/有限自动重连、未知主机确认与
  主机密钥变更硬失败、`defaultPath` / `startCommand`、搜索、复制粘贴、resize、
  主题预览与保存后的字体/字号同步，以及关闭终端/退出窗口确认。10 MB/s 合成输出验收通过。
- M3 已完成（2026-11-25）：工作区左侧 SFTP 文件区（默认 25%，可拖宽 18%–40%、可折叠）、
  面包屑/刷新/当前目录过滤；拖拽、工具栏与 Ctrl+V 上传（单文件/多文件/文件夹递归、冲突汇总跳过、完成后自动刷新）、
  递归下载（>50MB 或 >100 文件先确认）、按标签排队的传输面板（进度/速度/取消）；
  UTF-8/GBK 文本编辑器（≤2MB、Ctrl+S、SHA-256 冲突检测）；新建/重命名/删除/3×3 权限
  （文件夹可递归）；OSC 7 跟随终端目录；标签关闭/重连时的 SFTP 会话与传输清理。
- 下一步进入 M4：工作区效率功能。
- UI/UX 高保真原型已完成并归档到 [`prototype/`](prototype/)，仅作设计参考。

## 文档

- [产品与技术规格](docs/SPEC.md)
- [架构设计](docs/ARCHITECTURE.md)
- [实施路线](docs/ROADMAP.md)
- [M0 实施计划](docs/superpowers/plans/2026-11-23-quickshell-ssh-core.md)
- [M1 设计](docs/superpowers/specs/2026-11-23-m1-session-management-design.md)
- [M1 实施计划](docs/superpowers/plans/2026-11-24-m1-session-management.md)
- [M2 设计](docs/superpowers/specs/2026-11-24-m2-terminal-design.md)
- [M2 实施计划](docs/superpowers/plans/2026-11-24-m2-real-terminal.md)
- [M3 设计](docs/superpowers/specs/2026-11-25-m3-sftp-design.md)
- [M3 实施计划](docs/superpowers/plans/2026-11-25-m3-sftp.md)
- [性能记录](docs/PERF_NOTES.md)

## 运行与测试

开发模式（Vite + Tauri dev）：

```powershell
npm install
npm run tauri dev
```

构建 debug 桌面程序：

```powershell
npm run tauri build -- --debug
```

自动检查：

```powershell
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
npm run check:styles
npm test
npm run build
cargo check --manifest-path src-tauri/Cargo.toml
npx tsc --noEmit
```

Rust live SSH/SFTP/终端测试默认 ignored。按 [`tools/test-ssh/README.md`](tools/test-ssh/README.md)
启动一次性 WSL sshd，并设置 `QS_TEST_SSH_*` 后单独运行，例如：

```powershell
cargo test -p klyro-core --test live_ssh -- --ignored --test-threads=1
```

## 目录结构

```text
Klyro/
├─ prototype/    纯前端原型（不参与正式构建）
├─ docs/         规格、架构、路线、实施计划
├─ crates/       Rust 库（klyro-core + klyro-store）
├─ tools/        ssh-probe 等开发工具
├─ src/          正式前端（TypeScript / Vite）
└─ src-tauri/    Tauri 2 桌面壳
```

## 运行原型

```bash
cd prototype
node serve.js
```

打开 **http://127.0.0.1:4173**。

原型说明、交互清单、快捷键和截图都在 [`prototype/README.md`](prototype/README.md)。

## 已确定的技术方向

| 层 | 选型 |
| --- | --- |
| SSH / SFTP | Rust · `russh` + `russh-sftp` + `tokio` |
| 桌面壳 | Tauri 2（Windows WebView2，后续 macOS WKWebView） |
| 前端 | TypeScript + Vite + xterm.js；v1 不引入 React |
| UI ↔ Rust | Tauri IPC / Channel，不使用 REST |
| 存储 | SQLite；密码/口令交给 Windows Credential Manager / macOS Keychain |
| 认证 | 仅密码 + 公钥 |

Windows 10/11 优先，核心从一开始保持 macOS-ready；不会硬编码 Windows 路径/API。

## 下一步（M4）

1. 分屏（终端 + 实时日志）
2. 快捷命令与命令面板
3. 会话日志 / 导出、快捷键完善

完整阶段见 [实施路线](docs/ROADMAP.md)。
