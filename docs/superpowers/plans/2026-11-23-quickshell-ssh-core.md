# QuickShell M0 — 工具链、Tauri 骨架与 SSH 核心 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 建好 Windows Rust/Tauri 开发环境，建立可复用的 `quickshell-core` crate，并用 `ssh-probe` CLI 在真实 OpenSSH 上验证密码、公钥、known_hosts、命令执行和 SFTP 目录读取。

**Architecture:** Cargo workspace 中放一个 UI 无关的 `quickshell-core`（SSH/SFTP/known_hosts），一个 `tools/ssh-probe` CLI 做真实环境验收，以及一个只用于验证工具链的 Tauri 2 hello app。Tauri 命令、SQLite 和前端 UI 属于 M1/M2，不在本计划内。

**Tech Stack:** Rust stable（MSVC）、Tauri 2、Vite vanilla-ts、`russh`、`russh-sftp`、`tokio`、`secrecy`、`thiserror`、`clap`、`tracing`、`tempfile`（测试）。

**Spec:** `docs/SPEC.md`

**Architecture:** `docs/ARCHITECTURE.md`

## Global Constraints

- Windows 10/11 x64 优先；`quickshell-core` 不得引用 Windows 专用 API，macOS 后续可直接编译。
- 认证只有两种：`Password` 和 `PublicKey`；不实现 SSH Agent / keyboard-interactive / 2FA。
- known_hosts 默认严格校验；未知主机必须显式 `trust_new` 才能学习；已记录主机密钥变化必须硬失败。
- 不允许把真实密码、私钥内容、known_hosts 私密数据提交进仓库或写进日志。
- 终端/命令输出一律使用原始字节（`Vec<u8>`），不要在 core 内转成 lossy `String`。
- `quickshell-core` 不依赖 Tauri；Tauri 只做后续 DTO/命令适配。
- Rust stable + MSVC toolchain；Node 24；Tauri 2。
- 每个任务结束必须跑对应测试，并做一次独立 commit。
- 集成测试使用一次性 SSH 服务器；测试凭据只通过环境变量传入。

## Review Focus

这些输入/条件没有完整任务测试覆盖时最容易出问题，必须逐项在对应任务里补测试：

1. **错误配置/认证**：空 host、端口 0、错误密码、错误私钥口令 → 返回可区分 `CoreError`，不 panic、不无限挂起、错误信息不含秘密。
2. **主机密钥**：未知 host → 默认拒绝并显示指纹；`trust_new` 只允许显式信任一次；已知 host 密钥变化 → 拒绝；非 22 端口使用 `[host]:port`。
3. **命令输出**：大输出、无结尾换行、二进制字节（含 `\0`）→ stdout/stderr 字节不丢失，退出码正确；终端 UTF-8 跨 chunk 属于 M2。
4. **私钥文件**：缺失、不可读、格式错误、加密私钥正确/错误口令 → 明确错误，不泄露密钥内容。
5. **SFTP**：带空格/非 ASCII 路径、权限不足、不存在目录 → 返回错误而非 panic；目录项类型/大小正确。

---

## File Structure

**Create:**
- `Cargo.toml` — workspace（`src-tauri`、`crates/quickshell-core`、`tools/ssh-probe`）
- `.gitignore`
- `rust-toolchain.toml`
- `crates/quickshell-core/Cargo.toml`
- `crates/quickshell-core/src/lib.rs`
- `crates/quickshell-core/src/config.rs`
- `crates/quickshell-core/src/error.rs`
- `crates/quickshell-core/src/auth.rs`
- `crates/quickshell-core/src/known_hosts.rs`
- `crates/quickshell-core/src/ssh.rs`
- `crates/quickshell-core/src/sftp.rs`
- `crates/quickshell-core/tests/live_ssh.rs`
- `tools/ssh-probe/Cargo.toml`
- `tools/ssh-probe/src/main.rs`
- `tools/test-ssh/README.md`
- Tauri 模板生成：`index.html`、`package.json`、`tsconfig.json`、`vite.config.ts`、`src/`、`src-tauri/`

**Modify:**
- `src-tauri/tauri.conf.json` — 产品名、identifier、窗口尺寸
- `README.md` — 状态链接（可选，M0 结束更新）

**Do not touch:** `prototype/`；它是归档，不参与构建。

---

## Task 1: 工具链与仓库基线

**Files:**
- Create: `.gitignore`
- Create: `rust-toolchain.toml`
- Modify: git repository（初始化）

**Interfaces:**
- Consumes: nothing
- Produces: 可用的 `cargo`/`rustc`/`npm`，后续所有任务依赖

- [ ] **Step 1: 安装 Rust 工具链（本机没有 winget，使用官方 rustup-init）**

Windows PowerShell：

```powershell
Invoke-WebRequest -Uri https://static.rust-lang.org/rustup/dist/x86_64-pc-windows-msvc/rustup-init.exe -OutFile "$env:TEMP\rustup-init.exe"
& "$env:TEMP\rustup-init.exe" -y --default-toolchain stable-x86_64-pc-windows-msvc --profile default
```

安装后重开终端，然后：

```powershell
rustup component add rustfmt clippy
rustup show active-toolchain
```

Expected: `rustc --version`、`cargo --version` 正常输出；`rustup show active-toolchain` 为 `stable-x86_64-pc-windows-msvc`。

- [ ] **Step 2: 安装 Visual Studio Build Tools（需要管理员）**

本机没有 winget，使用微软官方 Build Tools 引导器：

```powershell
Invoke-WebRequest -Uri https://aka.ms/vs/17/release/vs_BuildTools.exe -OutFile "$env:TEMP\vs_BuildTools.exe"
Start-Process -FilePath "$env:TEMP\vs_BuildTools.exe" `
  -ArgumentList '--wait','--passive','--add','Microsoft.VisualStudio.Workload.VCTools','--includeRecommended' `
  -Verb RunAs -Wait
```

Expected: 提权安装完成；Visual Studio Installer 显示 “使用 C++ 的桌面开发”已安装。可能需要重启终端或机器。WebView2 已存在，Node 24 已存在。若公司机器不允许安装 MSVC，本计划会阻塞，需要先解决环境。

- [ ] **Step 3: 创建 `.gitignore`**

```gitignore
/target
**/target
/node_modules
**/node_modules
/dist
/src-tauri/gen
/.tmp
**/.tmp
*.log
.DS_Store
Thumbs.db
.idea
.vscode
.env
.env.*
```

- [ ] **Step 4: 创建 `rust-toolchain.toml`**

```toml
[toolchain]
channel = "stable"
components = ["rustfmt", "clippy"]
```

- [ ] **Step 5: 初始化 git 并提交基线**

```powershell
git init
git add .
git commit -m "chore: initialize QuickShell repository and toolchain baseline"
```

Expected: commit 成功；`git status` clean。

---

## Task 2: Tauri 2 Hello + Cargo Workspace

**Files:**
- Create: `index.html`, `package.json`, `tsconfig.json`, `vite.config.ts`, `src/main.ts`, `src/styles.css`, `src-tauri/**`
- Create: `Cargo.toml` workspace
- Modify: `src-tauri/tauri.conf.json`
- Modify: `.gitignore` if generated one exists

**Interfaces:**
- Consumes: Task 1 toolchain
- Produces: `npm run tauri dev` 可启动的 QuickShell 窗口；根 workspace 可被后续 crate 加入

- [ ] **Step 1: 用官方模板生成 Tauri 2 + vanilla-ts 项目到一个临时目录**

```powershell
npm create tauri-app@latest _scaffold -- --template vanilla-ts --manager npm
```

若 CLI 版本不支持这些参数，按交互提示选择 `vanilla-ts` + `npm`。

- [ ] **Step 2: 把模板文件移到仓库根目录**

复制 `_scaffold/index.html`、`package.json`、`tsconfig.json`、`vite.config.ts`、`src/`、`src-tauri/`、`.gitignore` 到仓库根目录；不要覆盖根目录已有的 `README.md`、`docs/`、`prototype/`。删除 `_scaffold`。

- [ ] **Step 3: 修改 `src-tauri/tauri.conf.json`**

设置：
- `productName`: `QuickShell`
- `identifier`: `com.quickshell.app`
- 窗口 `title`: `QuickShell`
- `width`: `1200`，`height`: `800`
- `minWidth`: `1000`，`minHeight`: `700`
- 保留模板的 `devUrl` / `frontendDist`

- [ ] **Step 4: 创建根 Cargo workspace**

```toml
[workspace]
resolver = "2"
members = ["src-tauri"]
```

后续 Task 3/8 加入 `crates/quickshell-core` 和 `tools/ssh-probe`。如果模板生成了 `src-tauri/Cargo.lock`，删除它，让 workspace 根产生唯一 `Cargo.lock`。

- [ ] **Step 5: 安装依赖并验证**

```powershell
npm install
cargo check --manifest-path src-tauri/Cargo.toml
npm run build
```

Expected: `cargo check` 成功；`npm run build` 产出 `dist/`。

- [ ] **Step 6: 手动验证窗口**

```powershell
npm run tauri dev
```

Expected: 打开 QuickShell 窗口，标题栏显示 QuickShell，窗口约 1200×800；可以关闭。若当前执行环境无法显示 GUI，记录为用户手动验证项。

- [ ] **Step 7: Commit**

```powershell
git add .
git commit -m "chore: scaffold Tauri 2 hello app and workspace"
```

---

## Task 3: Core crate、配置与错误类型

**Files:**
- Create: `crates/quickshell-core/Cargo.toml`
- Create: `crates/quickshell-core/src/lib.rs`
- Create: `crates/quickshell-core/src/config.rs`
- Create: `crates/quickshell-core/src/error.rs`
- Modify: `Cargo.toml`

**Interfaces:**
- Consumes: workspace
- Produces:
  - `pub struct ConnectConfig { host: String, port: u16, user: String, auth: AuthMethod }`
  - `pub enum AuthMethod { Password { password: SecretString }, PublicKey { key_path: PathBuf, passphrase: Option<SecretString> } }`
  - `pub enum CoreError`
  - `ConnectConfig::validate(&self) -> Result<(), CoreError>`

- [ ] **Step 1: 创建 crate 与 workspace 成员**

`crates/quickshell-core/Cargo.toml`：

```toml
[package]
name = "quickshell-core"
version = "0.1.0"
edition = "2021"

[dependencies]
secrecy = "0.10"
serde = { version = "1", features = ["derive"] }
thiserror = "2"
russh = "0.5"
russh-sftp = "2"
tokio = { version = "1", features = ["rt-multi-thread", "macros", "net", "sync", "time", "io-util"] }
tracing = "0.1"

[dev-dependencies]
tempfile = "3"
ssh-key = { version = "0.6", features = ["ed25519", "encryption", "rand_core"] }
rand = "0.8"
```

根 `Cargo.toml` 的 members 加入 `"crates/quickshell-core"`。若 `russh = "0.5"` / `ssh-key = "0.6"` 在实现时不是当前可用版本，改用 `cargo search` 对应的稳定版本并锁定到 `Cargo.lock`，API 以实际 crate 文档为准。

- [ ] **Step 2: 写配置校验失败测试**

`crates/quickshell-core/src/config.rs`：

```rust
#[cfg(test)]
mod tests {
    use super::*;
    use secrecy::SecretString;

    fn valid() -> ConnectConfig {
        ConnectConfig {
            host: "127.0.0.1".into(),
            port: 22,
            user: "root".into(),
            auth: AuthMethod::Password {
                password: SecretString::from("test".to_owned()),
            },
        }
    }

    #[test]
    fn accepts_valid_password_config() {
        assert!(valid().validate().is_ok());
    }

    #[test]
    fn rejects_empty_host() {
        let mut cfg = valid();
        cfg.host = "   ".into();
        assert!(matches!(cfg.validate(), Err(CoreError::InvalidConfig(_))));
    }

    #[test]
    fn rejects_zero_port() {
        let mut cfg = valid();
        cfg.port = 0;
        assert!(matches!(cfg.validate(), Err(CoreError::InvalidConfig(_))));
    }

    #[test]
    fn rejects_empty_user() {
        let mut cfg = valid();
        cfg.user = "".into();
        assert!(matches!(cfg.validate(), Err(CoreError::InvalidConfig(_))));
    }

    #[test]
    fn rejects_empty_password() {
        let cfg = ConnectConfig {
            auth: AuthMethod::Password {
                password: SecretString::from(String::new()),
            },
            ..valid()
        };
        assert!(matches!(cfg.validate(), Err(CoreError::InvalidConfig(_))));
    }

    #[test]
    fn rejects_empty_key_path() {
        let cfg = ConnectConfig {
            auth: AuthMethod::PublicKey {
                key_path: PathBuf::new(),
                passphrase: None,
            },
            ..valid()
        };
        assert!(matches!(cfg.validate(), Err(CoreError::InvalidConfig(_))));
    }

    #[test]
    fn debug_output_does_not_leak_password() {
        let cfg = valid();
        let rendered = format!("{cfg:?}");
        assert!(!rendered.contains("test"), "secret leaked in Debug: {rendered}");
    }
}
```

- [ ] **Step 3: 运行测试确认失败**

Run: `cargo test -p quickshell-core`
Expected: FAIL，`ConnectConfig` / `AuthMethod` / `CoreError` 尚未定义。

- [ ] **Step 4: 实现 `config.rs` 和 `error.rs`**

`config.rs` 提供：

```rust
use crate::CoreError;
use secrecy::SecretString;
use std::path::PathBuf;
use std::fmt;

#[derive(Debug)]
pub enum AuthMethod {
    Password { password: SecretString },
    PublicKey { key_path: PathBuf, passphrase: Option<SecretString> },
}

#[derive(Debug)]
pub struct ConnectConfig {
    pub host: String,
    pub port: u16,
    pub user: String,
    pub auth: AuthMethod,
}

impl ConnectConfig {
    pub fn validate(&self) -> Result<(), CoreError> { /* trim host/user; port 1..=65535; auth fields */ }
}
```

- `AuthMethod` 和 `ConnectConfig` 使用 `SecretString` 的 redacted `Debug`（或手写 Debug），确保密码不打印；**不要给它们 derive `Clone`**，避免秘密被无意复制。
- `error.rs` 定义 `CoreError`（见 `docs/ARCHITECTURE.md` 的规划），包括 `InvalidConfig`、`UnknownHostKey`、`HostKeyMismatch`、`Auth`、`Key`、`Ssh`、`Sftp`、`Io`。
- `lib.rs` 导出 `pub use config::{AuthMethod, ConnectConfig}; pub use error::CoreError;`。

- [ ] **Step 5: 运行测试确认通过**

Run: `cargo test -p quickshell-core`
Expected: 7 tests PASS。

- [ ] **Step 6: Commit**

```powershell
git add Cargo.toml crates/quickshell-core
git commit -m "feat(core): add connection config and error types"
```

---

## Task 4: 私钥加载与口令处理

**Files:**
- Create: `crates/quickshell-core/src/auth.rs`
- Modify: `crates/quickshell-core/src/lib.rs`
- Modify: `crates/quickshell-core/Cargo.toml`（测试依赖）

**Interfaces:**
- Consumes: `AuthMethod`, `CoreError`
- Produces: `pub(crate) fn load_private_key(key_path: &Path, passphrase: Option<&SecretString>) -> Result<russh::keys::PrivateKey, CoreError>`

- [ ] **Step 1: 写私钥加载测试**

在 `auth.rs` 内测试：

```rust
#[test]
fn loads_unencrypted_ed25519_key() { /* generate key, write openssh, load, assert success */ }

#[test]
fn loads_encrypted_key_with_correct_passphrase() { /* encrypt with "secret", load Some("secret"), success */ }

#[test]
fn rejects_encrypted_key_with_wrong_passphrase() { /* load Some("wrong") -> CoreError::Key */ }

#[test]
fn rejects_missing_key_file() { /* path in temp dir missing -> CoreError::Key */ }

#[test]
fn rejects_garbage_key_file() { /* write "not a key" -> CoreError::Key */ }
```

测试辅助函数：

```rust
fn write_test_key(dir: &tempfile::TempDir, passphrase: Option<&str>) -> PathBuf
```

使用 `ssh_key::PrivateKey::random(&mut rand::rngs::OsRng, ssh_key::Algorithm::Ed25519)`，`write_openssh_file`，必要时 `encrypt`。

- [ ] **Step 2: 运行测试确认失败**

Run: `cargo test -p quickshell-core auth`
Expected: FAIL，`load_private_key` 未定义。

- [ ] **Step 3: 实现 `load_private_key`**

使用 `russh::keys` 的密钥加载 API（`load_secret_key` 或 `decode_secret_key`，按 pinned 版本选择）。要求：

- 文件不存在 / 无法读取 → `CoreError::Key`，错误里只包含路径和原因。
- 私钥有口令但未提供 / 口令错误 → `CoreError::Key`，明确“需要口令/口令错误”。
- 不支持的类型 → `CoreError::Key`。
- 任何分支都不得把密钥内容写入错误或日志。

- [ ] **Step 4: 运行测试确认通过**

Run: `cargo test -p quickshell-core auth`
Expected: 5 tests PASS。

- [ ] **Step 5: Commit**

```powershell
git add crates/quickshell-core
git commit -m "feat(core): load OpenSSH private keys with optional passphrase"
```

---

## Task 5: known_hosts 校验

**Files:**
- Create: `crates/quickshell-core/src/known_hosts.rs`
- Modify: `crates/quickshell-core/src/lib.rs`

**Interfaces:**
- Consumes: `CoreError`
- Produces:
  - `pub struct KnownHosts { pub path: PathBuf, pub trust_new: bool }`
  - `pub fn verify(&self, host: &str, port: u16, key: &russh::keys::PublicKey) -> Result<(), CoreError>`
  - `pub fn fingerprint(key: &russh::keys::PublicKey) -> String`

- [ ] **Step 1: 写 known_hosts 测试**

```rust
#[test]
fn unknown_host_is_rejected() { /* empty temp known_hosts -> UnknownHostKey with fingerprint */ }

#[test]
fn trust_new_learns_host_and_second_check_passes() { /* trust_new=true -> verify ok; file contains line; verify again ok */ }

#[test]
fn changed_key_is_rejected() { /* write key A; verify key B -> HostKeyMismatch */ }

#[test]
fn non_default_port_uses_bracket_format() { /* port 2222 -> file line starts with [127.0.0.1]:2222 */ }
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cargo test -p quickshell-core known_hosts`
Expected: FAIL。

- [ ] **Step 3: 实现 `KnownHosts`**

优先使用 `russh::keys::known_hosts` 的解析/校验函数；如果 pinned 版本接口不匹配，则实现最小 OpenSSH known_hosts 解析：

- 支持明文 host / `[host]:port`。
- 支持逗号分隔 host 列表。
- 未知 host：`UnknownHostKey { host, port, fingerprint }`。
- `trust_new=true`：调用 learn 写入文件后再返回 Ok。
- 已知 host 但 key 不同：`HostKeyMismatch`。
- 文件不存在时视为空文件；`trust_new=true` 时创建父目录。

- [ ] **Step 4: 运行测试确认通过**

Run: `cargo test -p quickshell-core known_hosts`
Expected: 4 tests PASS。

- [ ] **Step 5: Commit**

```powershell
git add crates/quickshell-core
git commit -m "feat(core): verify known_hosts and support explicit trust on first use"
```

---

## Task 6: SSH 连接与 exec

**Files:**
- Create: `crates/quickshell-core/src/ssh.rs`
- Create: `crates/quickshell-core/tests/live_ssh.rs`
- Modify: `crates/quickshell-core/src/lib.rs`
- Modify: `crates/quickshell-core/Cargo.toml`（dev-deps `tokio` 已有）

**Interfaces:**
- Consumes: `ConnectConfig`, `AuthMethod`, `KnownHosts`, `load_private_key`
- Produces:
  - `pub struct SshClient`
  - `pub struct ExecOutput { pub stdout: Vec<u8>, pub stderr: Vec<u8>, pub exit_status: Option<u32> }`
  - `SshClient::connect(config: &ConnectConfig, known_hosts: KnownHosts) -> Result<SshClient, CoreError>`
  - `SshClient::exec(&mut self, command: &str) -> Result<ExecOutput, CoreError>`

- [ ] **Step 1: 写 live SSH 测试（默认 ignored）**

`tests/live_ssh.rs`：

```rust
#[tokio::test]
#[ignore = "requires a disposable SSH server and QS_TEST_SSH_* env vars"]
async fn password_login_executes_command() {
    // read QS_TEST_SSH_HOST / PORT / USER / PASSWORD
    // temp known_hosts, trust_new=true
    // exec: printf 'quickshell-ok'
    // assert stdout contains quickshell-ok, exit_status == Some(0)
}

#[tokio::test]
#[ignore = "requires a disposable SSH server and QS_TEST_SSH_* env vars"]
async fn bad_password_returns_auth_error() {
    // correct host/user, wrong password
    // assert matches!(err, CoreError::Auth(_))
}

#[tokio::test]
#[ignore = "requires a disposable SSH server and QS_TEST_SSH_KEY_PATH"]
async fn key_login_executes_command() { /* load key; exec; assert */ }

#[tokio::test]
#[ignore = "requires a disposable SSH server and QS_TEST_SSH_* env vars"]
async fn exec_preserves_binary_bytes_and_exit_status() {
    // exec: printf 'a\0b'; exit 7
    // assert stdout == b"a\0b", exit_status == Some(7)
}
```

- [ ] **Step 2: 运行测试确认 ignored**

Run: `cargo test -p quickshell-core --test live_ssh`
Expected: 4 tests ignored。

- [ ] **Step 3: 实现 `SshClient::connect`**

实现 `russh::client::Handler`：

```rust
#[derive(Clone)]
struct ClientHandler {
    host: String,
    port: u16,
    known_hosts: KnownHosts,
}

impl russh::client::Handler for ClientHandler {
    type Error = CoreError;

    async fn check_server_key(
        &mut self,
        server_public_key: &russh::keys::PublicKey,
    ) -> Result<bool, Self::Error> {
        self.known_hosts.verify(&self.host, self.port, server_public_key)?;
        Ok(true)
    }
}
```

`connect`：

1. `config.validate()`
2. `russh::client::connect(Arc::new(russh::client::Config::default()), (host, port), handler).await`
3. 按 `AuthMethod`：
   - Password：`authenticate_password(user, password.expose_secret())`
   - PublicKey：`load_private_key` → `authenticate_publickey(...)` / `PrivateKeyWithHashAlg`
4. 检查 `AuthResult::success()`，失败返回 `CoreError::Auth`。
5. 成功返回 `SshClient`（包住 handle）。

- [ ] **Step 4: 实现 `exec`**

通过 `channel_open_session` + `channel.exec(true, command)`，循环 `channel.wait()`：

- `ChannelMsg::Data` → stdout 字节
- `ChannelMsg::ExtendedData { ext: 1 }` → stderr 字节
- `ChannelMsg::ExitStatus` → exit_status
- `ChannelMsg::Eof` / `Close` → 结束

不要使用 `String::from_utf8_lossy`。

- [ ] **Step 5: 运行手工集成测试**

在一次性测试服务器上（见 Task 8 的 WSL / 测试机说明）：

```powershell
$env:QS_TEST_SSH_HOST="127.0.0.1"
$env:QS_TEST_SSH_PORT="2222"
$env:QS_TEST_SSH_USER="qs"
$env:QS_TEST_SSH_PASSWORD="qs-test"
cargo test -p quickshell-core --test live_ssh password_login_executes_command -- --ignored --nocapture
cargo test -p quickshell-core --test live_ssh bad_password_returns_auth_error -- --ignored --nocapture
cargo test -p quickshell-core --test live_ssh exec_preserves_binary_bytes_and_exit_status -- --ignored --nocapture
```

Expected: 三个测试 PASS；bad password 返回 `Auth`。公钥测试在有 `QS_TEST_SSH_KEY_PATH` 时单独运行。

- [ ] **Step 6: Commit**

```powershell
git add crates/quickshell-core
git commit -m "feat(core): connect over SSH with password or public key and exec commands"
```

---

## Task 7: SFTP 目录读取

**Files:**
- Create: `crates/quickshell-core/src/sftp.rs`
- Modify: `crates/quickshell-core/src/lib.rs`
- Modify: `crates/quickshell-core/tests/live_ssh.rs`

**Interfaces:**
- Consumes: `SshClient`
- Produces:
  - `pub struct RemoteEntry { pub name: String, pub path: String, pub kind: RemoteEntryKind, pub size: u64 }`
  - `pub enum RemoteEntryKind { File, Dir, Symlink, Other }`
  - `SshClient::list_dir(&mut self, path: &str) -> Result<Vec<RemoteEntry>, CoreError>`

- [ ] **Step 1: 写 SFTP live 测试**

在 `tests/live_ssh.rs` 增加：

```rust
#[tokio::test]
#[ignore = "requires a disposable SSH server and QS_TEST_SSH_* env vars"]
async fn sftp_lists_root_and_reports_missing_dir() {
    // list "/" -> non-empty, entries have names/kinds
    // list "/quickshell-does-not-exist" -> Err(CoreError::Sftp(_))
}

#[tokio::test]
#[ignore = "requires a disposable SSH server and QS_TEST_SSH_* env vars"]
async fn sftp_lists_space_and_utf8_paths() {
    // exec: mkdir -p '/tmp/quick shell/快速目录'
    // list "/tmp/quick shell" -> contains "快速目录" as Dir
    // cleanup: rm -rf '/tmp/quick shell'
}
```

- [ ] **Step 2: 运行测试确认 ignored**

Run: `cargo test -p quickshell-core --test live_ssh -- --ignored`
Expected: 未配置环境时失败/跳过；配置后 SFTP 测试执行。

- [ ] **Step 3: 实现 `list_dir`**

1. `channel_open_session`
2. `request_subsystem(true, "sftp")`
3. `SftpSession::new(channel.into_stream())`
4. `read_dir(path)`，映射条目：文件/目录/符号链接/其他，路径使用 `path.join(name)`。
5. 所有错误映射 `CoreError::Sftp`；不 panic。

- [ ] **Step 4: 运行 live SFTP 测试**

```powershell
cargo test -p quickshell-core --test live_ssh sftp_lists_root_and_reports_missing_dir -- --ignored --nocapture
```

Expected: PASS。

- [ ] **Step 5: Commit**

```powershell
git add crates/quickshell-core
git commit -m "feat(core): list remote directories over SFTP"
```

---

## Task 8: `ssh-probe` CLI 验收工具

**Files:**
- Create: `tools/ssh-probe/Cargo.toml`
- Create: `tools/ssh-probe/src/main.rs`
- Create: `tools/test-ssh/README.md`
- Modify: `Cargo.toml` workspace members

**Interfaces:**
- Consumes: `ConnectConfig`, `AuthMethod`, `KnownHosts`, `SshClient`
- Produces: 可运行 CLI `ssh-probe`，用于 M0 验收和后续调试

- [ ] **Step 1: 创建 CLI 参数**

`clap` derive：

```text
ssh-probe --host <HOST> [--port 22] --user <USER>
          (--password <PASSWORD> | --key <PATH> [--passphrase <PASSPHRASE>])
          [--known-hosts <PATH>] [--trust-new-host]
          [--command <COMMAND>] [--sftp-list <PATH>]
```

Requirement: 同时给 `--password` 和 `--key` 时报参数错误；都不给时报错。

- [ ] **Step 2: 实现 probe 流程**

1. 解析 args → `ConnectConfig`
2. `KnownHosts { path, trust_new }`
3. `SshClient::connect`
4. 如果 `--command` 有值：`exec`，stdout/stderr 原样写标准输出/错误，exit status 作为进程退出码
5. 如果 `--sftp-list` 有值：`list_dir`，每行打印 `file|dir|symlink|other<TAB>size<TAB>name`
6. 错误：打印 `CoreError` 的 Display，退出码 1；不得打印密码/密钥内容

- [ ] **Step 3: 写一次性测试服务器说明**

不需要 Docker，也不要为这个项目安装 Docker。WSL2 Ubuntu 已安装，直接用 WSL 作为一次性 SSH 服务器；如果 WSL 不可用，再用你的测试 VM / 测试服务器。

`tools/test-ssh/README.md`：

```bash
# 在 WSL Ubuntu 中执行
sudo apt update
sudo apt install -y openssh-server
sudo sed -i 's/^#\?Port .*/Port 2222/' /etc/ssh/sshd_config
sudo sed -i 's/^#\?PasswordAuthentication .*/PasswordAuthentication yes/' /etc/ssh/sshd_config
sudo service ssh restart
ss -lntp | grep 2222

# 一次性测试用户（密码只用于本地测试）
sudo useradd -m -s /bin/bash qs
echo 'qs:qs-test' | sudo chpasswd
sudo mkdir -p /home/qs/.ssh
sudo chown -R qs:qs /home/qs/.ssh
chmod 700 /home/qs/.ssh

# 可选的公钥测试：在 Windows 生成 .tmp/qs_test_key，
# 再把 .pub 内容追加到 /home/qs/.ssh/authorized_keys
```

Windows 侧连接 `qs@127.0.0.1:2222`（WSL2 默认有 localhost 转发）。若 localhost 转发不可用，用 `wsl hostname -I` 得到 WSL IP，并确认 Windows 防火墙放行。

约束：只用于一次性测试，不修改公司/生产 SSH 配置，不使用生产凭据；不需要 Docker。

- [ ] **Step 4: 运行 CLI 手工验收**

```powershell
cargo run -p ssh-probe -- `
  --host 127.0.0.1 --port 2222 --user qs --password qs-test `
  --known-hosts .tmp/known_hosts --trust-new-host `
  --command "uname -a" --sftp-list /
```

Expected:
- 输出包含 Linux 信息
- 输出包含 `/` 下的目录项
- `.tmp/known_hosts` 被创建并包含记录
- 再次运行不带 `--trust-new-host` 仍能连接

- [ ] **Step 5: 验证未知主机默认拒绝**

删除 `.tmp/known_hosts`，运行不带 `--trust-new-host`：

Expected: 退出码 1，错误包含 `未知主机密钥` 和指纹；不得连接成功。

- [ ] **Step 6: 公钥验收**

```powershell
cargo run -p ssh-probe -- `
  --host 127.0.0.1 --port 2222 --user qs --key .tmp/qs_test_key `
  --known-hosts .tmp/known_hosts --command "id" --sftp-list /
```

Expected: 成功；没有密码参数也完成认证。

- [ ] **Step 7: Commit**

```powershell
git add Cargo.toml tools
git commit -m "feat(tools): add ssh-probe CLI for SSH/SFTP acceptance"
```

---

## Task 9: M0 总验收

**Files:**
- Modify: `docs/ROADMAP.md`（标记 M0 完成，如适用）
- Modify: `README.md`（可选，记录当前状态）

- [ ] **Step 1: 跑完整检查**

```powershell
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
npm run build
cargo check --manifest-path src-tauri/Cargo.toml
```

Expected: 全部通过；没有 clippy warning。

- [ ] **Step 2: 体积/启动粗测**

- 记录 `npm run tauri dev` 冷启动到窗口出现的时间（手工秒表即可）
- 用任务管理器看 QuickShell/WebView2 进程内存在空会话时的量级
- 记录到 `docs/ROADMAP.md` 或单独 `docs/PERF_NOTES.md`（如果数字重要）

- [ ] **Step 3: 最终 Commit**

```powershell
git add .
git commit -m "chore: complete M0 SSH core acceptance"
```

---

## M0 验收清单

- [ ] `cargo test --workspace` 通过
- [ ] Tauri 2 hello 窗口可启动
- [ ] `ssh-probe` 密码认证成功
- [ ] `ssh-probe` 公钥认证成功
- [ ] 未知 host key 默认拒绝并显示指纹
- [ ] `--trust-new-host` 后写入 known_hosts，第二次可连
- [ ] host key 变化会拒绝（单测覆盖）
- [ ] 命令 stdout/stderr/exit status 正确
- [ ] SFTP 目录列表返回文件/目录/大小
- [ ] 仓库无真实凭据、无私钥、无 known_hosts 私密数据
- [ ] `cargo fmt` / `cargo clippy` / 前端 build 通过

## Self-Review

- 计划覆盖了 `docs/SPEC.md` 的 M0 目标：工具链、Tauri 骨架、SSH、SFTP、known_hosts、密码/公钥。
- 类型名在任务间保持一致：`ConnectConfig`、`AuthMethod`、`CoreError`、`KnownHosts`、`SshClient`、`ExecOutput`、`RemoteEntry`。
- Review Focus 的五类风险分别在 Task 3/4/5/6/7 有测试或集成验收。
- 没有把 UI、SQLite、Tauri IPC 混进 M0；它们属于 M1/M2。
- 外部 crate API 版本会随实现变化；计划锁的是我们自己的接口和测试行为，russh 调用按实际 crate 文档适配。
