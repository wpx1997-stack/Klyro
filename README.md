# QuickShell

一个为个人工作流设计的现代化 SSH GUI 客户端：快速、克制、中文优先，把会话、远端文件和终端放在同一个窗口里。

## 当前阶段

- UI/UX 高保真原型已完成并归档到 [`prototype/`](prototype/)
- 技术方案与实施计划已定稿，准备进入 M0：工具链 + Tauri 骨架 + SSH 核心
- 当前机器还缺 Rust/MSVC 工具链，安装后开始写正式代码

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
├─ crates/       Rust 核心（规划：quickshell-core）
├─ tools/        ssh-probe 等开发工具
├─ src/          正式前端（TypeScript / Vite）
└─ src-tauri/    Tauri 2 桌面壳（待创建）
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

## 下一步（M0）

1. 安装 Rust + MSVC Build Tools
2. 搭 Tauri 2 骨架与 Cargo workspace
3. 用 `ssh-probe` 跑通密码/公钥、known_hosts、exec、SFTP
4. 通过后再进入会话管理和真实终端

完整步骤见 [M0 实施计划](docs/superpowers/plans/2026-11-23-quickshell-ssh-core.md)。
