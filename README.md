# QuickShell

一个为个人工作流设计的现代化 SSH GUI 客户端：快速、克制、中文优先，把会话、远端文件和终端放在同一个窗口里。

## 当前阶段

- M0 已完成（2026-11-23）：Rust/MSVC 工具链、Tauri 2 桌面壳、`quickshell-core`
  （密码/公钥认证、known_hosts、命令执行、SFTP 目录读取）和 `ssh-probe` CLI。
- 下一步进入 M1：SQLite 会话存储 + 会话管理 UI。
- UI/UX 高保真原型已完成并归档到 [`prototype/`](prototype/)，仅作设计参考。

## 文档

- [产品与技术规格](docs/SPEC.md)
- [架构设计](docs/ARCHITECTURE.md)
- [实施路线](docs/ROADMAP.md)
- [M0 实施计划](docs/superpowers/plans/2026-11-23-quickshell-ssh-core.md)

## 目录结构

```text
QuickShell/
├─ prototype/    纯前端原型（不参与正式构建）
├─ docs/         规格、架构、路线、实施计划
├─ crates/       Rust 核心（quickshell-core）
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

## 下一步（M1）

1. 设计 SQLite schema（文件夹 / 会话 / 设置）
2. 用 Windows Credential Manager 保存密码和私钥口令
3. 实现 Tauri commands：会话与分组 CRUD、设置
4. 用正式前端替换 hello 页面，完成会话管理、会话编辑器弹框和快速连接

完整阶段见 [实施路线](docs/ROADMAP.md)。
