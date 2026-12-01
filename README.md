<div align="center">

<img src="assets/klyro-icon-1024.png" width="96" height="96" alt="Klyro" />

# Klyro

### 超越传统终端，开启智能执行时代。

Klyro 是一款面向下一代开发者与运维工程师打造的智能命令工作台。

它将终端执行、SSH 远程会话、远程文件管理与 AI Agent 能力深度融合，打破传统命令行工具之间的操作边界，在统一的工作空间中完成从自然语言理解、任务规划到自主执行的完整闭环。

以极致性能为基础，以智能体为核心。启动耗时低于 500ms，凭据仅存储于本地，让效率、智能与安全融为一体。

**让每一次操作更简单，让每一次执行更智能。**

![version](https://img.shields.io/badge/version-1.0.1-2563EB)
![platform](https://img.shields.io/badge/platform-Windows%2010%20%2F%2011-0F172A)
![language](https://img.shields.io/badge/UI-%E4%B8%AD%E6%96%87-0EA5E9)

[下载安装](#下载与安装) · [核心能力](#核心能力) · [快捷键](#常用快捷键) · [开发指南](docs/DEVELOPMENT.md)

</div>

![Klyro 工作区：左侧远端文件，右侧真实终端](assets/screenshots/workspace.png)

## 为什么是 Klyro

**一个窗口。** 连上服务器后不再来回切工具：左边是远端文件，右边是真终端，标签页随连接创建。目录跟着终端走，上传下载不用另开窗口。

**快在骨子里。** Rust 写的 SSH/SFTP 内核，Tauri 2 外壳，没有 Electron 运行时。1.0.1 release 本机实测冷启动到可交互 375 ms。

**本地优先。** 没有账号，没有云同步，没有遥测。会话存在本地 SQLite，密码和私钥口令进 Windows 凭据库，网络连接只由你发起。

## 核心能力

### 真实终端

基于 xterm.js 6 + WebGL 渲染的真实 SSH PTY：多标签、TrueColor、中文宽字符、滚动缓冲、Ctrl+F 搜索与 N/M 计数、复制粘贴保护。终端输出可录制为会话日志，预览后导出。支持终端 + 远程日志的分屏视图。

### 会话管理

分组树、全部 / 最近 / 收藏三种视图、搜索、卡片或列表展示、拖拽归组、复制会话。每个会话可存主机、端口、备注、标签、默认目录和启动命令。

![Klyro 会话管理](assets/screenshots/sessions.png)

### 认证与主机校验

密码和公钥两种方式，凭据写入 Windows Credential Manager，不落明文配置。known_hosts 默认严格校验：首次连接必须手动确认指纹，主机密钥变更直接拒绝连接。

### 远端文件

工作区左侧 SFTP 面板默认占 1/4，可拖宽、可折叠。支持拖拽上传、多文件与文件夹递归、传输队列与速度显示、取消；递归下载超过 50 MB 或 100 个文件先确认。双击文本文件即可编辑（UTF-8 / GBK，≤2 MB，Ctrl+S 保存并做冲突检测），新建、重命名、删除、3×3 权限一应俱全。终端 `cd` 之后文件树会自动跟随当前目录。

### 网络能力

本地 / 远程 / SOCKS5 端口转发，连接后自动启动启用的规则；多级跳板机（ProxyJump），每一跳独立主机与凭据；HTTP CONNECT 和 SOCKS5 代理；keepalive 与断线自动重连（3 次，1 / 2 / 4 秒退避，重连后恢复转发）。

### 效率与个性化

Ctrl+K 命令面板可搜索会话、标签页和常用动作；快捷命令支持变量与多行；深浅主题、强调色、密度、终端字体字号行高、快捷键全部可改。

![Klyro 会话编辑器](assets/screenshots/session-editor.png)

## 性能

| 指标 | 表现 |
| --- | --- |
| 冷启动到可交互 | 375 ms（1.0.1 release 本机实测中位数） |
| 终端持续输出 | 10 MB/s 合成输出下仍可输入、滚动，界面不冻结 |
| 终端渲染 | WebGL renderer，滚动目标 60 fps |
| 大目录 | 5000 项 SFTP 列表虚拟滚动，DOM 常驻约 35 行 |

冷启动为 release 包实测；其余为开发构建下的验收条件，实际表现随机器、网络与终端内容变化。

## 下载与安装

安装包发布在 [GitHub Releases](https://github.com/wpx1997-stack/Klyro/releases)，国内访问可用 [Gitee Releases](https://gitee.com/wangpengxiang/Klyro/releases) 镜像。Windows 10 / 11 x64；setup 与便携包为当前用户级安装，不触发 UAC。

| 包 | 适用场景 |
| --- | --- |
| `Klyro_1.0.1_x64-setup.exe` | 常规安装，当前用户级，不触发 UAC |
| `Klyro_1.0.1_x64_zh-CN.msi` / `_en-US.msi` | 需要 MSI 分发的环境 |
| `Klyro_1.0.1_portable_x64.zip` | 免安装，解压即用 |

## 快速上手

1. 启动后点 **新建会话**，填主机、端口、用户名，选择密码或公钥认证。
2. 第一次连接会显示服务器指纹，确认后写入 known_hosts；之后打开即进终端。
3. 在终端里正常操作，左侧文件面板跟随当前目录；需要传文件时直接拖进去。

## 常用快捷键

| 快捷键 | 作用 |
| --- | --- |
| `Ctrl+K` | 命令面板：搜会话、标签页、动作 |
| `Ctrl+F` | 终端内搜索，带匹配计数 |
| `Ctrl+Shift+C` / `Ctrl+Shift+V` | 复制 / 粘贴（`Ctrl+C` 仍是中断信号） |
| `Ctrl+S` | 在远端文本编辑器中保存 |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` | 切换终端标签页 |

## 版本

**1.0.x** 为稳定版，只做缺陷修复，不引入新功能。

**2.0** 将把 Agent 能力做进终端：用自然语言描述意图，由 Klyro 规划并执行多步运维操作，全程可见、可中断、可回放。当前版本不含任何 AI 功能。

## 系统要求

- Windows 10 / 11 x64
- WebView2 运行时（Windows 11 内置，Windows 10 一般随 Edge 存在）
- macOS 的构建配置已就绪，尚未实机验证，1.0.x 不声明支持

## 文档

- [产品与技术规格](docs/SPEC.md)
- [架构设计](docs/ARCHITECTURE.md)
- [实施路线](docs/ROADMAP.md)
- [开发指南](docs/DEVELOPMENT.md)：环境、构建、测试、打包
- [性能记录](docs/PERF_NOTES.md)
