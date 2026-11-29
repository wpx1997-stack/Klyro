# 性能记录

这里记录各阶段的粗测数据，作为后续里程碑的对比基线。正式性能目标见
[`docs/SPEC.md`](SPEC.md)。

## M0 · Tauri hello 骨架（2026-11-23）

**环境：** Windows 11（WSL2 开发机），debug 构建
（`npm run tauri build -- --debug --no-bundle`），Tauri 2 + WebView2，显示默认 hello 页面。

| 指标 | 数值 |
| --- | --- |
| 可执行文件大小 | 12.4 MB |
| 进程启动 → 窗口标题出现 | 约 404 ms |
| QuickShell 主进程工作集 | 约 29.5 MB |
| WebView2 子进程工作集合计（6 个进程） | 约 334 MB |
| 上述进程工作集合计 | 约 364 MB |

**说明：** 这是未优化的 debug 构建，包含 WebView2 多进程模型的开销，
不代表最终安装包或 M6 性能优化后的表现。该数据只用于确认 M0 冒烟可用，
并作为后续会话管理/真实终端阶段的对比起点。

## M1 · 会话管理（2026-11-24）

**环境：** 同一台 Windows 11 / WSL2 开发机，debug 构建
（`npm run tauri -- build --debug --no-bundle`），Tauri 2 + WebView2。
测量时会话库为空（0 个分组 / 0 个会话），外观为深色 / 电光蓝 / 紧凑。
启动时间取进程创建到 CDP 页面可执行脚本、且 `.qs-home` 等首屏节点就绪的时间；
内存取启动稳定 3 秒后的工作集。共连续测量 3 次。

| 指标 | 数值 |
| --- | --- |
| 可执行文件大小 | 26.5 MB |
| 进程启动 → 页面目标可用 | 650–677 ms |
| 进程启动 → 首屏可交互 | 744–765 ms |
| QuickShell 主进程工作集 | 32.5–32.6 MB |
| WebView2 子进程工作集合计（6 个进程） | 358.7–364.8 MB |
| 上述进程工作集合计 | 约 391–397 MB |

**说明：** M1 的启动指标是“页面目标可用 / 首屏可交互”，M0 记录的是“窗口标题出现”，
两者口径不同，不能直接比较启动毫秒数。可比的内存项：主进程与 M0 相近（约 +3 MB），
WebView2 子进程合计增加约 25–30 MB，量级仍由 WebView2 多进程模型主导。

启动时间通过 CDP 远程调试端口轮询页面就绪获取，附加的调试通道本身可能带来少量开销；
数据来自未优化的 debug 构建，只用于记录量级和后续 M2 终端阶段的对比基线，不作为
安装包指标。

## M2 · 真实 SSH 终端（2026-11-24）

**环境：** 同一台 Windows 11 / WSL2 开发机，debug 构建
（`npm run tauri build -- --debug --no-bundle`），Tauri 2 + WebView2；
一次性 WSL OpenSSH `127.0.0.1:2222`（用户 `qs`，公钥认证）。
测量窗口 1200 × 800，单个终端标签，PTY 约 145 × 29；App 为新启动、仅打开一个会话。
内存按 `msedgewebview2.exe` 命令行中的
`--user-data-dir=...\com.quickshell.desktop\EBWebView` 过滤，排除系统里其他
WebView2 应用（如 SearchHost）的进程；QuickShell 的 WebView2 共 6 个进程。

### 输出链路

- Rust reader 每 8 ms 或累计 16 KB flush 一批；通过
  `Channel<InvokeResponseBody>::Raw` 发送原始字节，前端直接写入 xterm。
- 不使用 `Channel<Vec<u8>>` / JSON 数字数组；UTF-8 字节跨 chunk 保持原样。

### 10 MB/s 合成输出

在终端执行：

```bash
dd if=/dev/zero bs=1M count=10 | base64
```

base64 后实际终端输出约 13.7 MiB（14,351,216 字节，含命令回显与提示符）。

| 指标 | 结果 |
| --- | --- |
| 终端字节送达 / xterm 处理 | 14,351,216 / 14,351,216 字节，无丢包、无断线 |
| 首字节到达 | 约 93 ms |
| 最后一批处理完成 | 约 1.5 s（命令开始后） |
| 端到端（含最终稳定等待） | 约 3.3 s |
| 流式期间 CDP 往返延迟 | 中位 2 ms，最大 93 ms（8 次采样） |
| 流式期间输入 | 在约 0.8 s 注入 `touch /tmp/...`，命令正常执行，shell 未冻结 |
| 流式期间滚动（另一轮同参数单独测量） | 滚轮可移动 xterm 自定义滚动条（底部 y=716 → 顶部 y=98）；输出早期自动滚动可能抢占滚轮，但 UI 不冻结 |
| QuickShell 主进程工作集 | 37.6–46.2 MB |
| QuickShell WebView2 子进程合计（6 个） | 约 419.7–522.3 MB，均值约 501 MB |
| 空闲 / 输出期间内存 | 空闲快照约 428 MB；输出采样 419.7–522.3 MB；相对采样最小值峰值增量约 103 MB（相对空闲快照约 +94 MB，差异来自采样波动） |

**说明：** 这是 debug 构建 + 一次性 WSL 环境的数据，包含 WebView2 多进程与
开发期未优化开销，不代表 M6 安装包目标。13.7 MiB 在约 1.5 s 内送达并处理，
对应约 9 MB/s 的端到端 UI 处理速度，达到“10 MB/s 量级输出时 UI 仍可操作”的
M2 验收目标；不宣称稳定达到 10 MB/s 的持续吞吐上限。

## M3 · SFTP 文件工作区（2026-11-25）

**环境：** 同一台 Windows 11 / WSL2 开发机。前端数据来自 Node v24.14.1、
Vitest 5.1.1 + jsdom 31.0.1（jsdom 无真实排版/绘制，只反映 DOM 构建与脚本耗时）；
live 数据来自 debug 构建的 Tauri App + WSL OpenSSH `127.0.0.1:2222`。

### 5000 项目录渲染（jsdom，非桌面帧率）

测量方法（可复现）：

```powershell
$env:QS_PERF="1"
npx vitest run src/sftp/perf-5000.test.ts --reporter=verbose
```

基准在 jsdom 中挂载真实的 `SftpPanel`，构造 5000 个 `RemoteEntry`（其中 500 个
目录），用 `performance.now()` 包围以下同步路径。默认 `npm test` 会跳过该基准；
连跑 3 个独立 Node 进程，记录每次结果：

| 操作 | 3 次测量（ms） |
| --- | --- |
| 初始加载 + 首次渲染 5000 行 | 418 / 431 / 468 |
| 选中项更新（行复用，仅改选中态） | 89 / 91 / 112 |
| 过滤到 1 项 | 27 / 29 / 49 |
| 清空过滤并重建 5000 行 | 380 / 396 / 412 |
| 条目整体变化并重建 5000 行 | 396 / 399 / 414 |
| 同目录重新加载（条目未变，仅选中态） | 165 / 167 / 169 |

**说明：** 上表是 jsdom 的 DOM 构建开销，不是桌面 WebView2 的首屏耗时，不能用它
判定“5000 项首屏 <150 ms”的桌面目标；该目标仍需在运行中的 debug App 里手工/脚本
实测，本轮记为待最终桌面验收。可确认的是：5000 行能完整构建（`rows=5000`），
过滤只处理已加载数据且只重建可见行，选中/同目录刷新的行复用路径明显快于整表重建。

### 传输（live smoke，Task 7 记录）

- debug App + WSL 上传：传输面板实时速度显示约 **1.2 MB/s**；“取消全部”后约
  **3 s** 内停止，已完成文件保留、未完成临时文件在远端清理。
- 150 MB 大文件单文件取消（同一 live smoke）：任务继续执行后续小文件，取消行
  显示“已取消”，远端只保留已完成文件。
- 本轮没有重新做 100+ 文件桌面吞吐基准；M3 的 100+ 文件上传/下载与最终速度数据
  待最终桌面验收时补齐。

## M6 · 打包与 release 性能（2026-11-28，部分）

**环境：** Intel Core i7-1360P / 31.6 GB RAM；Windows 11 家庭版 build 26300
（开发机，非干净 VM）；WebView2 Runtime 158.0.4370.45；release 构建（1.0.0 RC）。
启动测量直接运行 `target/release/quickshell.exe`（未安装），通过 CDP 读取
`qs:boot:interactive`；安装包由 `scripts/package-windows.ps1` 生成。

### 启动（5 次）

| 指标 | 结果 |
| --- | --- |
| 进程创建 → 首屏可交互（秒表 + `qs:boot:interactive`） | 363.0 / 364.0 / 370.6 / 407.0 / 430.3 ms |
| 中位数 | **370.6 ms**（SPEC 目标 ≤ 1 s，达标） |
| 范围 | 363.0–430.3 ms |

复现命令：`node tools/perf/startup.mjs target/release/quickshell.exe --runs 5`。
数据来自最终 1.0.0 RC release 产物（含独立审查修复与图标替换）。

### 安装包（1.0.0 RC）

| 产物 | 大小 |
| --- | --- |
| `QuickShell_1.0.0_x64-setup.exe`（NSIS，currentUser） | 4.0 MB（4,215,053 B） |
| `QuickShell_1.0.0_x64_zh-CN.msi` | 5.6 MB（5,828,608 B） |
| `QuickShell_1.0.0_x64_en-US.msi` | 5.6 MB（5,832,704 B） |
| `QuickShell_1.0.0_portable_x64.zip` | 5.3 MB（5,525,830 B） |

静态核对：生成的 `installer.nsi` 中 `INSTALLMODE "currentUser"` 对应
`RequestExecutionLevel user`（不触发 UAC），版本资源为 `1.0.0`；便携 zip 内含
`QuickShell.exe` 与 `便携版说明.txt`；同目录 `SHA256SUMS.txt` 由
`scripts/verify-artifacts.ps1` 生成。

### 内存（空载基线，非验收）

启动后空闲 10 秒、未建立任何会话：

| 指标 | 结果 |
| --- | --- |
| QuickShell 主进程工作集 | 29.2 MB |
| WebView2 子进程合计（6 个） | 354.0 MB |
| 总计 | **383.3 MB** |

**结论：** 产品决定保留 SPEC 的 250 MB 目标，并明确记录为**未达标**；10 会话内存
本轮不做 live 验收。空载基线已达 383.3 MB，其中 WebView2 固定多进程开销占 354.0 MB，
与 M1/M2 的 debug 空载量级一致（约 391–397 MB）。按设计 §4.3，不使用
`--single-process` 凑数字；优化另行规划。

**日志核对：** 修复 `tauri-plugin-log` 默认目标与自定义 `LogDir` 目标在 Windows
上写同一文件的问题后，最终构建连续启动 5 次，每条启动日志只出现一次；本机历史
文件名为 `QuickShell.log`（修复前创建），全新机器的文件名为 `quickshell.log`。

### 按产品决定不验收（2026-11-28）

| 项目 | 状态 | 原因 |
| --- | --- | --- |
| 10 会话内存 | 不验收 | 需要可用 SSH 服务器与 10 个真实会话；产品决定本轮不做 live 验收 |
| 终端 10 MB/s 吞吐 | 不验收 | 同上；M2 的 debug + WSL 数据（约 9 MB/s 端到端）仅作对照 |
| SFTP 5000 项 release 首屏 | 不验收 | 同上；jsdom 对照：虚拟滚动后首屏 86–105 ms、DOM 行数 35（命令 `$env:QS_PERF="1"; npx vitest run src/sftp/perf-5000.test.ts --reporter=verbose`，仅供量级对照） |
| 100+ 文件传输吞吐 | 不验收 | 同上；M3 的 debug 数据仅作对照 |
| 干净机安装 / 升级 / 卸载 | 不验收 | 产品决定不做干净机验收；SmartScreen、bootstrapper、数据保留均无实测数据 |

以上项目不得在发布说明中写成“通过”；250 MB 内存目标明确为未达标。
