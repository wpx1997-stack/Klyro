# M6 打包、日志与跨平台交付 — 设计

- 日期：2026-11-27
- 状态：已确认（版本号 0.2.0），待实现
- 范围：M6 全部范围，自动更新除外
- 关联：`docs/SPEC.md` §7、§9、§10；`docs/ROADMAP.md` M6

## 1. 目标

把 M0–M5 的功能主线变成可分发、可诊断、可验收的 0.2.0：

1. **Windows 分发**：NSIS（主）、MSI（企业备用）、便携 zip；版本、发布者、图标元数据一致；在干净 Windows VM 上完成安装、启动、升级、卸载验收。
2. **Release 性能验收**：用 release 构建和真实 WebView2 测启动、10 会话内存、终端吞吐、SFTP 5000 项首屏、100+ 文件传输；数据写入 `docs/PERF_NOTES.md`，不达标时给出结论和下一步。
3. **应用日志与错误本地化**：应用级日志独立于会话日志，按大小轮转；关键路径有记录；凭据零记录；前端未捕获错误进入同一日志；用户可见错误继续统一中文文案和稳定错误码。
4. **前端 bundle 拆分**：xterm 依赖独立 chunk，消除 >500 kB 警告，不改变功能。
5. **macOS 准备**：完成配置、Keychain/字体/快捷键适配核对、构建脚本和 smoke 清单；本机不实测，状态如实标注“未实机验收”。
6. **版本与品牌统一**：三个版本文件统一为 0.2.0；徽标、关于页、退出确认不再出现 “M2”。

## 2. 非目标

- 自动更新。ROADMAP 标为后续，不阻塞 0.2.0。
- 远程错误上报、崩溃上传、遥测。`docs/SPEC.md` §8 明确禁止。
- 多语言 i18n 框架。v1 只有中文；“本地化”指文案归口和错误码稳定，不是翻译框架。
- Windows Authenticode 签名、macOS Developer ID 签名与公证。当前没有证书，0.2.0 接受 SmartScreen / Gatekeeper 提示并写入发布说明；配置和 CI 预留接入点。
- 便携模式（数据写入 exe 同目录）。0.2.0 的 portable 是“免安装”，数据仍写 app-data。
- macOS 实机运行验收。当前只有 Windows 机器，macOS 只做静态准备和构建说明。
- SSH Agent、2FA、keyboard-interactive。SPEC 明确的 v1 不做项。

## 3. 现状与约束（已核实 `823c1cc`）

- 工作区干净，`origin/master` 在 `823c1cc`。远程是 Gitee：`https://gitee.com/wangpengxiang/quick-shell.git`。
- 版本 `0.1.0` 同时存在于 `package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml`。
- 图标齐全：`src-tauri/icons/icon.ico`、`icon.icns`、多种 PNG；`bundle.targets` 为 `"all"`，没有 publisher / copyright / description / Windows 安装器选项。
- 没有任何 CI 配置（无 `.github`、无 `.workflow`）；release 产物不存在（`src-tauri/target/release` 无 exe）。
- 品牌徽标写死 `M2`（`src/app.ts:30`）；关于页写死 `M2`（`src/views/settings-dialog.ts:496`）；退出确认文案写死 `M2 不会恢复会话`（`src/lib/window-close.ts:64`）；顶栏快捷键写死 `Ctrl K`（`src/app.ts:36`）。
- 应用级日志不存在：`src-tauri` 没有 `tauri-plugin-log`、`tracing` 或 `log` 依赖；只有会话日志（`src-tauri/src/terminal/log_writer.rs`，20 MB 上限；`logs.rs` 保留 10 个文件）。
- 所有性能数据来自 debug 构建或 jsdom（`docs/PERF_NOTES.md`）；5000 项首屏、100+ 文件吞吐、非 Linux cwd 跟随仍标注“待最终桌面验收”。
- SFTP 列表**没有虚拟滚动**：`src/sftp/panel.ts` 的 `renderList` 用 `replaceChildren(...entries.map(createRow))` 一次构建全部行；jsdom 5000 行首屏 418–468 ms。SPEC §7 要求“虚拟滚动，首屏 < 150ms”。
- 跨平台基础已具备：`keyring = "4"` 已抽象 Windows/macOS 凭据库；`src/shortcuts/keymap.ts` 已区分 `Mod` 在 macOS 显示为 `⌘`；UI 字体栈含 `PingFang SC`，终端默认字体栈含 `SF Mono`、`Menlo`；`src-tauri/src/commands/window.rs` 在非 Windows 上是 no-op。
- Vite 8 + TypeScript 6；生产构建有 xterm 依赖导致的 >500 kB chunk 警告。
- 前端 630 项测试 + 1 项 opt-in 性能基准；Rust 173 + 75 + 28 通过；`tsc`、样式检查、生产构建、`cargo fmt`、`cargo clippy -D warnings` 通过。

## 4. 关键决策

### 4.1 用户已确认

1. 首个可分发版本号使用 **0.2.0**。
2. 先写 M6 设计与计划文档，再按计划执行。

### 4.2 实现决策

1. **Windows 产物组合**：NSIS（默认按用户安装，不需要管理员）、MSI（按机器安装，供企业/受管环境）、便携 zip（release exe + 说明）。
   - NSIS 为主推，因为普通用户不需要 UAC；MSI 保留给需要 MSI 部署的环境。
2. **WebView2 安装方式**：`downloadBootstrapper`（默认）。干净机验收要求 VM 能联网；离线分发需要改为 `offlineInstaller`（安装包约 +127 MB），0.2.0 不做，写入发布说明。
3. **不签名发布 0.2.0**。未签名的 NSIS/MSI 在干净机会出现 SmartScreen，macOS 会出现 Gatekeeper 提示；验收标准包含“提示可解释、可按文档继续”。证书到位后再接入签名，不改产物结构。
4. **版本单一事实源 = `src-tauri/tauri.conf.json`**；`package.json` 和 `src-tauri/Cargo.toml` 必须与它一致，由 `scripts/check-versions.mjs` 在打包前强制校验。Vite 构建时从 `tauri.conf.json` 注入 `__APP_VERSION__`，徽标显示 `v0.2.0`。
   - 不把 `package.json` 作为唯一源，因为 Tauri 安装器和 `CARGO_PKG_VERSION`（关于页）分别读另外两个文件。
5. **品牌统一**：徽标 `v0.2.0`；关于页副标题去掉里程碑；退出确认改为“退出后所有终端连接将断开，未保存的终端状态不会保留。”
6. **应用日志用 `tauri-plugin-log` 2**：`LogDir` 目标，单文件 5 MB，`RotationStrategy::KeepSome(5)`，默认 `Info`，`QS_LOG=debug` 可临时提高。记录启动、版本、平台、连接/传输/转发关键事件和错误码；不记录密码、口令、代理密码、认证报文、终端输入或文件内容。
7. **错误“本地化”= 中文文案归口 + 稳定错误码 + 本地诊断**。后端继续输出中文 `message` 和 `code`；前端未知异常不再直接展示英文 `Error.message`，统一显示“发生未知错误，请查看应用日志”，原始信息只进日志。不做远程上报。
8. **SFTP 虚拟滚动纳入 M6**。SPEC 明确要求虚拟滚动；当前实现是全量 DOM。只做“测一下”必然不达标，因此实现固定行高 23 px、overscan 8、按滚动窗口渲染，保留键盘、选中、ARIA 和过滤行为。
9. **性能测量用 release 构建 + 真实 WebView2**：
   - 启动与首屏：`WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=...` 开 CDP，读取 `performance.mark`；不引入常驻调试接口。
   - 内存：PowerShell 按 `--user-data-dir=...\com.quickshell.desktop\EBWebView` 过滤本应用 WebView2 进程，分别记录主进程和 WebView2 合计。
   - 终端吞吐：在 Rust 侧按终端累计输出字节与首/末字节时间，终端关闭时写一条 debug 日志，用日志计算端到端吞吐。
   - SFTP 5000：WSL 生成 5000 个空文件，打开目录后读取 `qs:sftp:first-render` measure。
   - 100+ 文件传输：按 `tools/test-ssh/README.md` 准备 120 个文件，走真实上传/下载，记录传输面板速度与总耗时；允许人工操作，但必须记录步骤和环境。
10. **bundle 拆分只做 vendor 拆分**，不把 xterm 改成按需动态加载。Vite 8 若走 Rolldown，优先 `output.advancedChunks`；否则用 `manualChunks`。以构建产物和警告消失为准。
11. **CI 以本地脚本为事实源**：`scripts/package-windows.ps1` 做门禁 + 打包 + 便携 zip + 校验和。Gitee Go 流水线跑前端门禁；Windows 打包任务使用自托管 Windows 主机组，未配置时保持手动本地发布。不添加 GitHub Actions，因为远程不在 GitHub。
12. **macOS 0.2.0 只出 Apple Silicon（aarch64）配置**，Intel 构建后续按需。使用 `tauri.macos.conf.json` 设置 `app` + `dmg`、最低系统版本 12.0；不启用 App Sandbox，不添加 entitlements；签名/公证留空并写入手动步骤。
13. **卸载数据行为以实测为准**：不预设 Tauri 安装器是否删除 app-data；验收时记录，发布说明如实写。若卸载删除数据且不可接受，再通过安装器 hook 调整。

### 4.3 验收后决定

- **10 会话内存目标**：SPEC 写 ≤ 250 MB。WebView2 多进程本身有固定开销，debug 空载已达约 391–397 MB（含 6 个 WebView2 进程）。M6 先如实测总量和增量；若 release 总量超 250 MB，给出进程拆分和可优化项，再由产品决定“修订 SPEC 目标”还是“投入优化”。不在 M6 用 `--single-process` 这类不稳定手段凑数字。
- **macOS 签名/公证**：等 Apple Developer 证书到位后按本文档预留步骤接入。
- **Windows 代码签名**：等证书到位后接入；产物结构不变。

## 5. Windows 分发

### 5.1 产物

| 产物 | 用途 | 安装范围 | 备注 |
| --- | --- | --- | --- |
| `QuickShell_0.2.0_x64-setup.exe`（NSIS） | 主推 | 当前用户 | 不触发 UAC；开始菜单/桌面快捷方式 |
| `QuickShell_0.2.0_x64_<lang>.msi`（MSI） | 企业/受管 | 按机器 | 需要管理员；便于组策略分发；文件名的语言后缀以实际构建为准 |
| `QuickShell_0.2.0_portable_x64.zip` | 免安装 | 无 | 解压运行；仍依赖系统 WebView2；数据仍写 app-data |

所有产物输出到 `dist/0.2.0/`（已被 `.gitignore` 的 `dist` 覆盖），同时生成 `SHA256SUMS.txt`。

### 5.2 配置

`src-tauri/tauri.conf.json` 补充共享元数据：

```json
{
  "bundle": {
    "active": true,
    "targets": "all",
    "publisher": "QuickShell",
    "copyright": "Copyright © 2026 QuickShell",
    "category": "DeveloperTool",
    "shortDescription": "Fast, modern SSH and SFTP desktop client",
    "longDescription": "QuickShell is a local-first SSH/SFTP desktop client with a real terminal, SFTP workspace, port forwarding and jump hosts.",
    "icon": ["icons/32x32.png", "icons/128x128.png", "icons/128x128@2x.png", "icons/icon.icns", "icons/icon.ico"]
  }
}
```

`src-tauri/tauri.windows.conf.json`：

```json
{
  "bundle": {
    "targets": ["nsis", "msi"],
    "windows": {
      "webviewInstallMode": { "type": "downloadBootstrapper" },
      "nsis": {
        "installMode": "currentUser",
        "languages": ["SimpChinese", "English"],
        "displayLanguageSelector": false
      },
      "wix": { "language": ["zh-CN", "en-US"] }
    }
  }
}
```

- 保持 `identifier = com.quickshell.desktop` 不变，确保升级路径稳定。
- 不启用 `createUpdaterArtifacts`；自动更新不在 M6。
- 安装器图标使用现有 `icons/icon.ico`；About、任务栏、窗口标题继续使用 `QuickShell`。
- `bundle.targets` 在共享配置里保持 `"all"`，由平台配置文件覆盖；避免在 macOS 上请求 NSIS/MSI。

### 5.3 版本与品牌

- 三个版本文件统一 `0.2.0`；`Cargo.lock`、`package-lock.json` 同步。
- `scripts/check-versions.mjs` 读取三处版本，不一致直接非零退出。
- `vite.config.ts` 读取 `tauri.conf.json` 并 `define: { __APP_VERSION__: ... }`；`src/vite-env.d.ts` 声明全局。
- 徽标显示 `v0.2.0`；关于页版本仍来自 `get_app_info`（`CARGO_PKG_VERSION`），两处必须一致。
- 清除用户可见的 `M2`：徽标、关于页副标题、退出确认。代码注释里的历史里程碑说明不影响用户，可以保留。

### 5.4 构建脚本与 CI

`scripts/package-windows.ps1`：

1. `node scripts/check-versions.mjs`
2. 前端：`npm test`、`npx tsc --noEmit`、`npm run check:styles`、`npm run build`
3. Rust：`cargo fmt --all -- --check`、`cargo clippy --workspace --all-targets -- -D warnings`、`cargo test --workspace`
4. `npm run tauri build`（生成 NSIS + MSI）
5. 复制 release exe，生成便携 zip（附 `便携版说明.txt`：WebView2 依赖、数据目录、无自动更新）
6. 调用 `scripts/verify-artifacts.ps1` 检查产物名含版本号、大小非零，并写 `SHA256SUMS.txt`
7. 输出目录 `dist/0.2.0/`

CI：

- `.workflow/ci.yml`（Gitee Go）：
  - 推送 `master` / PR：前端 stage 使用 Node 插件跑 `npm ci`、测试、`tsc`、样式检查、生产构建。
  - Windows 打包 stage：`trigger: manual`，`shell@agent` + 自托管 Windows 主机组执行 `scripts/package-windows.ps1`。主机组未配置时只能本地发布，文档写清楚。
- 首次推送后验证流水线能被 Gitee 识别并按预期触发；若插件字段与文档不符，按 Gitee 当前文档校正。

### 5.5 干净机验收

环境：干净 Windows 11 x64 VM（Hyper-V/VMware/VirtualBox 均可），未安装 QuickShell、未预装 WebView2（如 Windows 11 自带，先卸载 Evergreen Runtime），可联网。

必测：

1. NSIS 安装 → 启动 → 新建密码会话 → 关闭重开，会话和凭据仍在。
2. SmartScreen 按文档继续；记录提示样式和绕过步骤。
3. 卸载 NSIS → 记录 app-data、Credential Manager 条目是否保留。
4. 安装 0.1.0 构建（用 `tauri build --config '{"version":"0.1.0"}'` 生成）→ 建会话 → 覆盖安装 0.2.0 → 数据仍在。
5. MSI 安装/卸载同样走一遍。
6. 便携 zip 解压运行，确认无安装项、数据目录与安装版一致。
7. WebView2 缺失场景：卸载 WebView2 后安装 NSIS，确认 bootstrapper 能装上运行时。
8. 记录安装包大小、安装耗时、安装路径、快捷方式、默认协议/文件关联（应为无）。

结果写入 `docs/ROADMAP.md` M6 验收段和发布说明；失败项必须修复或明确降级。

## 6. 应用日志与错误本地化

### 6.1 日志

- 依赖：`tauri-plugin-log = "2"`、`log = "0.4"`。
- 目标：`TargetKind::LogDir { file_name: Some("quickshell".to_string()) }`，只写文件，不写 stdout（release 无控制台）。
- 轮转：`max_file_size(5 * 1024 * 1024)`，`RotationStrategy::KeepSome(5)`。
- 级别：默认 `Info`；`QS_LOG=debug` 时 `Debug`。`QS_LOG` 只接受 `trace|debug|info|warn|error`，非法值回退 `Info`。
- 启动时记录：版本、OS、架构、app-data 路径、日志目录、数据库 schema 版本。
- 崩溃：安装 panic hook，把 `panic` 信息写入日志后调用原 hook。
- 关闭：不额外做退出日志，避免关闭竞态；错误路径必须自带上下文。
- 位置：`AppPaths` 增加 `app_log_dir`（Tauri `app_log_dir()`），About 显示实际路径；复用现有 `open_folder` 逻辑提供“打开日志目录”。

### 6.2 埋点

只记录非秘密上下文：

- 连接：会话 id、host:port、结果、耗时、错误码；跳板机只记序号和 host，不记用户名之外的凭据。
- 终端：会话 id、终端 id、关闭原因（user/remote_exit/network/unknown）、输出字节数、首末字节时间（计算吞吐）。
- SFTP：操作类型、方向、文件数、总字节、耗时、取消/失败原因；不记文件内容。
- 转发：会话 id、规则 id、类型、状态迁移、错误码。
- 会话 CRUD：id、动作、是否涉及秘密变更（布尔），不记秘密值。

### 6.3 前端错误

- 新增 `log_frontend(level, message, context?)` 命令：级别白名单；`message` 截断 4 KiB；`context` 为 JSON 字符串，截断 2 KiB；控制字符替换；只写日志，不回传错误。
- `src/lib/app-log.ts`：`installGlobalErrorLogging()` 监听 `window.error` 和 `unhandledrejection`，写入 `log_frontend`。
- `src/ipc/errors.ts`：非 `CommandError` 的异常统一映射为 `internal` + “发生未知错误，请查看应用日志”；原始文本不作为用户文案，保留在 `details` 供诊断/日志使用，且不得包含秘密。
- toast 已展示的错误不重复写日志；只有未捕获异常和显式 `logFrontend` 调用写。

### 6.4 隐私

- 任何日志都不得包含：密码、口令、代理密码、私钥内容、认证报文、终端输入、文件内容。
- 日志目录只在本机；About 明确“不使用遥测，不会上传任何使用数据”。
- 会话日志仍是用户显式开启的独立功能，提示文案不变。

## 7. 前端 bundle 拆分

- 在 `vite.config.ts` 增加 vendor 拆分，把 `@xterm/*` 放到名为 `xterm` 的 chunk。
- Vite 8 使用 Rolldown 时用 `build.rollupOptions.output.advancedChunks`；若当前构建仍接受 `manualChunks`，用后者。以 `npm run build` 的实际输出为准。
- 验收：构建成功，不再出现 >500 kB 警告；入口 chunk 明显小于拆分前；终端功能测试全部通过。
- 不做 xterm 动态加载：M6 不改终端打开时序，避免引入首屏竞态。

## 8. 性能验收

### 8.1 测量方法

统一使用 `npm run tauri build` 的 release 产物，记录：

- 机器：CPU、内存、Windows 版本、WebView2 版本、显示缩放。
- 构建：commit、版本、是否签名。
- 测试环境：WSL OpenSSH `127.0.0.1:2222` 或独立测试机。

启动：

- `Start-Process` 前记录墙钟；设置 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9223`。
- 页面加载后读取 `performance.getEntriesByName("qs:boot:interactive")[0]`，用 `timeOrigin + startTime` 换算到墙钟。
- 连续 5 次，取中位数和范围。

内存：

- 10 个已连接会话，空闲 60 秒后采样；过滤本应用 `msedgewebview2.exe`（按 `--user-data-dir=...\com.quickshell.desktop\EBWebView`）和 `QuickShell.exe`。
- 记录主进程、WebView2 合计、总计；再记录空载基线，给出增量。

终端吞吐：

- 单个终端执行 `dd if=/dev/zero bs=1M count=10 | base64`（约 13.7 MiB）。
- 等待提示符返回后关闭标签，读取日志中的输出字节数和首末字节时间，计算 MB/s；同时记录流式期间输入是否可用。
- 3 次取中位数。

SFTP 5000：

- WSL 创建 `/tmp/qs-5000` 下 5000 个空文件（500 个目录）。
- 打开会话 → 进入目录，读取 `qs:sftp:first-render` measure（从发起导航到首批行渲染完成）。
- 记录 DOM 行数（应远小于 5000）、滚动是否流畅。

100+ 文件传输：

- 准备 120 个小文件（合计约 50 MB）和 1 个 150 MB 大文件。
- 通过真实 UI 上传/下载；记录传输面板速度、总耗时、取消行为。
- 3 次取中位数；允许人工操作，但命令、目录和结果必须可复现。

### 8.2 SFTP 虚拟滚动

- 固定行高 `ROW_HEIGHT = 23`，`OVERSCAN = 8`。
- `renderList` 计算 `start = max(0, floor(scrollTop / 23) - 8)`、`end = min(count, ceil((scrollTop + viewport) / 23) + 8)`，只创建 `[start, end)` 的行。
- 用 `padding-top = start * 23`、`padding-bottom = (count - end) * 23` 维持总滚动高度；行本身设固定高度。
- `viewport` 取 `list.clientHeight`；jsdom 中为 0 时回退 600 px，保证测试可运行。
- 滚动事件用 `requestAnimationFrame` 合并；窗口范围不变时不重建 DOM。
- 键盘上下/Home/End/PageUp/PageDown 先移动选中索引，再确保对应窗口被渲染并 `scrollIntoView({ block: "nearest" })`。
- 过滤、刷新、目录切换时 `scrollTop = 0`，重新计算窗口。
- 选中态只更新已渲染行；`aria-activedescendant` 指向当前渲染的选中行；每行补 `aria-setsize` / `aria-posinset`。
- 现有“行未变则复用”的 `renderedRowKey` 改为“窗口键 + 行键”；同窗口内选中变化不重建。
- 更新 `src/sftp/perf-5000.test.ts`：断言 DOM 行数小于 100，首屏耗时不高于当前全量构建，记录新数据。

### 8.3 目标与判定

| 指标 | SPEC 目标 | 判定 |
| --- | --- | --- |
| 冷启动到可交互 | ≤ 1 s | release + 本机实测中位数 |
| 10 会话内存 | ≤ 250 MB | 记录总量与空载增量；超出则给出拆分和建议 |
| 终端持续输出 | 10 MB/s 时 UI 可操作 | 13.7 MiB 完整送达且可输入/滚动 |
| SFTP 5000 首屏 | < 150 ms（虚拟滚动） | release 实测 measure |
| 100+ 文件传输 | 无量化目标 | 记录实际 MB/s 和总耗时，作为 0.2.0 基线 |

不达标处理：

- 有明确、低风险原因（如虚拟滚动、chunk 拆分）→ 在 M6 内修。
- 原因是 WebView2 基线或平台限制 → 不硬凑；在 `PERF_NOTES.md` 写清进程拆分、对比和结论，并提出修订 SPEC 或后续优化项。
- 任何情况下不删除/隐藏测量数据。

## 9. macOS 准备

### 9.1 配置

`src-tauri/tauri.macos.conf.json`：

```json
{
  "bundle": {
    "targets": ["app", "dmg"],
    "macOS": {
      "minimumSystemVersion": "12.0"
    }
  }
}
```

- 0.2.0 只构建 `aarch64-apple-darwin`；Intel 后续按需。
- 不启用 App Sandbox；不添加 entitlements。若公证或运行时发现 WKWebView 需要例外，再按最小权限补。
- 签名/公证：配置留空；文档给出证书到位后的环境变量（`APPLE_CERTIFICATE`、`APPLE_CERTIFICATE_PASSWORD`、`APPLE_SIGNING_IDENTITY`、`APPLE_ID`、`APPLE_PASSWORD`、`APPLE_TEAM_ID`）和命令，不在仓库保存任何证书。

### 9.2 代码适配核对

- 凭据：`keyring = "4"` 已跨平台；确认默认特性包含 macOS Keychain，必要时显式启用 `apple-native`，Windows 构建不受影响。
- 字体：UI 栈已有 `PingFang SC`；终端默认栈已有 `SF Mono`、`Menlo`。在 `tokens.css` 的 mono 栈补 `Menlo`、`Monaco` 作为兜底。
- 快捷键：
  - `formatChord` 已把 `Mod` 显示为 `⌘`；
  - 清除用户可见的硬编码：顶栏 `Ctrl K`、SFTP 编辑器 `Ctrl+S 保存`、设置页快捷键说明中的 `Ctrl+V`；
  - 终端控制键 `Ctrl+C / Ctrl+D / Ctrl+Z` 在 macOS 仍是 Ctrl，保持字面量并单独说明。
- 窗口：`set_window_chrome_color` 在 macOS 是 no-op，标题栏保持系统默认；不引入自定义 decorations。
- WebView：WKWebView 下 xterm WebGL、剪贴板、文件对话框、拖拽需要实机 smoke；代码不做 Windows 专属分支。

### 9.3 macOS smoke 清单（待 Mac 实机）

1. `npm run tauri build -- --target aarch64-apple-darwin` 成功，产出 `.app` 和 `.dmg`。
2. 安装 dmg，首次启动通过 Gatekeeper（未签名路径按文档）。
3. 新建密码/公钥会话，Keychain 写入和读取正常；删除会话清理 Keychain。
4. 终端：WebGL 渲染生效、字体回退正常、`⌘` 快捷键、复制粘贴、搜索。
5. SFTP：浏览、上传、下载、编辑器 `⌘S`、拖拽、文件对话框。
6. 端口转发/跳板机连接、断线重连。
7. 关闭窗口确认、设置持久化、日志目录可打开。

结果写入 ROADMAP，未实测前不得标“macOS 已支持”。

## 10. 测试与验收

- 前端：全量测试；新增虚拟滚动、错误兜底、日志调用的测试；`tsc --noEmit`；样式检查；生产构建无 >500 kB 警告。
- Rust：`cargo test --workspace`；日志脱敏与级别解析单测；虚拟滚动不涉及 Rust；`cargo fmt`、`cargo clippy -D warnings`。
- 打包：`scripts/check-versions.mjs` 失败用例；产物名/校验和检查；NSIS/MSI/zip 均能产出。
- 干净机：§5.5 全部通过，或明确记录未通过项和原因。
- 性能：§8.1 数据齐全，写入 `PERF_NOTES.md`。
- 日志：手动制造连接失败、SFTP 失败、前端未捕获异常，确认日志有记录且无秘密；用字节扫描确认 SQLite/WAL 无密码（沿用 M1/M5 方法）。

## 11. 交付顺序

1. 版本校验 + 0.2.0 + 品牌/关于/退出文案。
2. 应用日志基础设施 + 关键路径埋点 + 前端错误捕获。
3. bundle 拆分。
4. SFTP 虚拟滚动。
5. 性能标记 + 测量脚本。
6. Windows 打包配置与脚本，产出 NSIS/MSI/zip。
7. 干净机安装、升级、卸载验收。
8. release 性能验收并写 `PERF_NOTES.md`。
9. macOS 配置、快捷键文案、smoke 清单。
10. CI、ROADMAP/ARCHITECTURE 回写、全量门禁、独立审查。
