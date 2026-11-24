# QuickShell

一个为个人工作流设计的现代化 SSH GUI 客户端：快速、克制、中文优先，把会话、远端文件和终端放在同一个窗口里。

## 当前阶段

- M0 已完成（2026-11-23）：Rust/MSVC 工具链、Tauri 2 桌面壳、`quickshell-core`
  （密码/公钥认证、known_hosts、命令执行、SFTP 目录读取）和 `ssh-probe` CLI。
- M1 已完成（2026-11-24）：SQLite 会话/分组/设置存储、Windows Credential Manager
  凭据、会话管理首屏与分组树、会话编辑器、快速连接、真实连接测试与主机指纹确认、
  转发规则配置保存（实际转发执行在 M5）、主题/密度/强调色设置，以及空状态、错误态和 toast。
- M2 已完成（2026-11-24）：真实 SSH PTY 终端、xterm.js 6（WebGL / Fit / Search /
  Unicode11）、多标签工作区、状态栏、断线横幅与手动/有限自动重连、未知主机确认与
  主机密钥变更硬失败、`defaultPath` / `startCommand`、搜索、复制粘贴、resize、
  主题预览与保存后的字体/字号同步，以及关闭终端/退出窗口确认。10 MB/s 合成输出验收通过。
- 下一步进入 M3：SFTP 文件树。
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
cargo test -p quickshell-core --test live_ssh -- --ignored --test-threads=1
```

## 目录结构

```text
QuickShell/
├─ prototype/    纯前端原型（不参与正式构建）
├─ docs/         规格、架构、路线、实施计划
├─ crates/       Rust 库（quickshell-core + quickshell-store）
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

## 下一步（M3）

1. 工作区左侧 1/4 远端文件树，复用 M2 保留的 SSH 连接
2. 上传、下载、拖拽、传输队列与进度
3. 目录刷新、跟随 cwd、新建/重命名/删除与权限
4. 文本文件预览 / 下载，非 UTF-8 文件名明确报错

完整阶段见 [实施路线](docs/ROADMAP.md)。
