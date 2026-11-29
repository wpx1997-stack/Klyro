# Klyro 开发指南

面向需要从源码构建、调试、测试或打包 Klyro 的开发者。产品介绍与使用说明见 [README](../README.md)。

## 环境要求

| 依赖 | 说明 |
| --- | --- |
| Windows 10 / 11 x64 | 主要开发与发布平台 |
| Rust | 版本以 `rust-toolchain.toml` 为准，工具链含 `rustfmt`、`clippy` |
| MSVC Build Tools | Rust 的 Windows 链接器（Desktop development with C++） |
| Node.js | 20.19+ 或 22.12+（Vite 8 要求），附 npm |
| WebView2 运行时 | Windows 11 内置；Windows 10 通常随 Edge 已安装 |

macOS 的构建配置与脚本已就绪（`src-tauri/tauri.macos.conf.json`、`scripts/build-macos.sh`），但尚未实机验证，1.0.x 不作为支持平台。

## 目录结构

```text
Klyro/
├─ assets/          品牌图标与 README 截图
├─ crates/          Rust 库：klyro-core（SSH/SFTP/终端）、klyro-store（SQLite）
├─ docs/            规格、架构、路线、性能记录、设计文档
├─ prototype/       纯前端高保真原型，仅作设计参考，不参与构建
├─ scripts/         打包、版本校验、产物校验、样式检查
├─ src/             前端（TypeScript + Vite + xterm.js）
├─ src-tauri/       Tauri 2 桌面壳与 IPC
├─ tools/           ssh-probe CLI、一次性测试服务器说明、性能测量脚本
└─ release/         打包产物（已被 git 忽略）
```

## 安装依赖

```powershell
npm install
```

Rust 依赖在首次构建时由 Cargo 拉取。

## 开发运行

```powershell
npm run tauri dev
```

Vite 开发服务器在 `http://localhost:1420`，Tauri 负责启动桌面窗口。只调前端样式时可单独执行 `npm run dev`，但涉及 IPC 的功能需要完整的 Tauri 环境。

## 构建

```powershell
# debug 桌面程序，产物在 target/debug/
npm run tauri build -- --debug --no-bundle

# 正式安装包（NSIS + 中英 MSI + 便携 zip + 校验文件）
powershell -ExecutionPolicy Bypass -File scripts/package-windows.ps1
```

打包脚本会校验版本一致性并输出到 `release/<version>/`。产物完整性可用 `scripts/verify-artifacts.ps1` 复核。

## 质量门禁

提交前跑完整套：

```powershell
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
npm run check:styles
npm test
npx tsc --noEmit
npm run build
cargo check --manifest-path src-tauri/Cargo.toml
```

`npm run check:styles` 会检查样式是否只使用语义 token，禁止硬编码颜色与临时尺寸。

## 版本号

三个 manifest（`package.json`、`src-tauri/Cargo.toml`、`src-tauri/tauri.conf.json`）与 lockfile 必须一致：

```powershell
node scripts/check-versions.mjs
```

## 一次性 SSH 测试服务器

live 测试需要一个可丢弃的 SSH 服务器。推荐用已安装的 WSL2 Ubuntu，完整步骤见 [tools/test-ssh/README.md](../tools/test-ssh/README.md)。核心步骤：

```bash
sudo apt install -y openssh-server
sudo sed -i 's/^#\?Port .*/Port 2222/' /etc/ssh/sshd_config
sudo sed -i 's/^#\?PasswordAuthentication .*/PasswordAuthentication yes/' /etc/ssh/sshd_config
sudo mkdir -p /run/sshd && sudo /usr/sbin/sshd
sudo useradd -m -s /bin/bash qs && echo 'qs:qs-test' | sudo chpasswd
```

密码仅用于本地一次性测试，不要对生产环境做这些修改。

## live 测试

Rust 的 SSH / SFTP / 终端集成测试默认 `ignored`，需要显式启用：

```powershell
$env:QS_TEST_SSH_HOST="127.0.0.1"
$env:QS_TEST_SSH_PORT="2222"
$env:QS_TEST_SSH_USER="qs"
$env:QS_TEST_SSH_PASSWORD="qs-test"
$env:QS_TEST_SSH_KEY_PATH="$PWD\.tmp\qs_test_key"

cargo test -p klyro-core --test live_ssh -- --ignored --test-threads=1
cargo test -p klyro sftp:: -- --ignored --test-threads=1
```

分组运行：`terminal_`、`sftp_`、`jump_chain`、`proxy`。转发管理器的 live 测试用 `cargo test -p klyro services::forwards::tests::live_ -- --ignored`。

## 性能测量

```powershell
node tools/perf/startup.mjs      # 冷启动到可交互
node tools/perf/marks.mjs        # 前端性能标记
powershell -File tools/perf/memory.ps1   # 进程内存
```

测量口径与历史数据记录在 [docs/PERF_NOTES.md](PERF_NOTES.md)。请注意构建类型（debug / release）与机器差异，不要把开发构建数据当成发布指标。

## 文档索引

- [产品与技术规格](SPEC.md)
- [架构设计](ARCHITECTURE.md)
- [实施路线](ROADMAP.md)
- [分支与发版流程](RELEASING.md)
- [性能记录](PERF_NOTES.md)
- 设计与实施计划：[docs/superpowers/](superpowers/)

## 约定

- 每个里程碑结束跑一遍完整质量门禁。
- 会话配置、凭据、known_hosts 的行为在每次改动后都要覆盖测试。
- 技术决策变化必须回写 `docs/ARCHITECTURE.md`。
- `prototype/` 只作参照，不要把原型代码并入正式前端。
