# 一次性 SSH 测试服务器

`ssh-probe` 和 `quickshell-core` 的 live 测试需要一个可丢弃的 SSH 服务器。
本仓库不使用 Docker，也不要求安装 Docker。Windows 上推荐使用已安装的 WSL2 Ubuntu；
如果本机没有 WSL，可以用自己的测试虚拟机或测试服务器。

> 以下配置只用于一次性本地测试。不要对公司/生产 SSH 配置做这些修改，
> 不要使用生产凭据。

## 1. 安装并启动 OpenSSH Server

在 WSL Ubuntu 中执行：

```bash
sudo apt update
sudo apt install -y openssh-server

# 本项目用 2222 端口，避免和 Windows 自带 SSH 服务冲突
sudo sed -i 's/^#\?Port .*/Port 2222/' /etc/ssh/sshd_config
sudo sed -i 's/^#\?PasswordAuthentication .*/PasswordAuthentication yes/' /etc/ssh/sshd_config

# WSL 的 systemd socket activation 会占用 22 端口，这里改为直接启动 sshd
sudo systemctl stop ssh.socket 2>/dev/null || true
sudo systemctl disable ssh.socket 2>/dev/null || true
sudo mkdir -p /run/sshd
sudo /usr/sbin/sshd
ss -lntp | grep 2222
```

WSL 停止后 sshd 也会停止；下次测试前重新执行：

```bash
sudo mkdir -p /run/sshd
sudo /usr/sbin/sshd
```

## 2. 创建一次性测试用户

```bash
sudo useradd -m -s /bin/bash qs
echo 'qs:qs-test' | sudo chpasswd
```

密码只用于本地一次性测试。

## 3. 可选：配置公钥认证

在 Windows 仓库根目录的 `.tmp/`（已被 git 忽略）生成测试密钥：

```powershell
New-Item -ItemType Directory -Force .tmp | Out-Null
ssh-keygen -t ed25519 -N '""' -f .tmp/qs_test_key -C quickshell-test
```

在 WSL 中把公钥加入测试用户：

```bash
sudo mkdir -p /home/qs/.ssh
cat /mnt/d/workspace/QuickShell/.tmp/qs_test_key.pub | sudo tee -a /home/qs/.ssh/authorized_keys
sudo chown -R qs:qs /home/qs/.ssh
sudo chmod 700 /home/qs/.ssh
sudo chmod 600 /home/qs/.ssh/authorized_keys
```

## 4. 从 Windows 验证

WSL2 默认把 `127.0.0.1` 转发到 Linux；如果不可用，用 `wsl hostname -I` 得到 IP。

```powershell
cargo run -p ssh-probe -- `
  --host 127.0.0.1 --port 2222 --user qs --password qs-test `
  --known-hosts .tmp/known_hosts --trust-new-host `
  --command "uname -a" --sftp-list /
```

第一次连接会写入 `.tmp/known_hosts`。之后再运行时不加 `--trust-new-host` 也应成功；
删除 `.tmp/known_hosts` 后不加 `--trust-new-host` 则必须报“未知主机密钥”并退出。

## 5. live 测试

```powershell
$env:QS_TEST_SSH_HOST="127.0.0.1"
$env:QS_TEST_SSH_PORT="2222"
$env:QS_TEST_SSH_USER="qs"
$env:QS_TEST_SSH_PASSWORD="qs-test"
$env:QS_TEST_SSH_KEY_PATH="$PWD\.tmp\qs_test_key"

cargo test -p quickshell-core --test live_ssh -- --ignored --test-threads=1
```

终端相关的 live 测试可单独跑：

```powershell
cargo test -p quickshell-core --test live_ssh terminal_ -- --ignored --test-threads=1
```

## 6. 终端手工验收（M2）

构建并启动 debug App：

```powershell
npm run tauri build -- --debug --no-bundle
.\target\debug\quickshell.exe
```

在 App 中新建/打开密码或公钥会话后，可在真实 PTY 中执行：

```bash
id; ls -la; pwd
vim /tmp/qs-accept.txt          # i 输入，Esc，:wq
echo tail-line > /tmp/qs-accept-tail.log
tail -f /tmp/qs-accept-tail.log # Ctrl+C 中断
stty size                       # 与状态栏 cols × rows 一致
dd if=/dev/zero bs=1M count=10 | base64
```

断线/重连：在 WSL 中 `sudo pkill -f sshd-session` 可断开现有终端；
需要测试自动重连失败时，先 `sudo pkill -x sshd` 再断开，然后重新启动：

```bash
sudo mkdir -p /run/sshd
sudo /usr/sbin/sshd
```

正常退出用 `exit`；应显示“已退出 / 重新打开”，不会自动重连。

## 7. SFTP live 测试与手工验收（M3）

### 自动 live 测试

先按上文第 1–3 节启动 sshd、创建用户并配置密钥，再运行：

```powershell
$env:QS_TEST_SSH_HOST="127.0.0.1"
$env:QS_TEST_SSH_PORT="2222"
$env:QS_TEST_SSH_USER="qs"
$env:QS_TEST_SSH_PASSWORD="qs-test"
$env:QS_TEST_SSH_KEY_PATH="$PWD\.tmp\qs_test_key"

cargo test -p quickshell-core --test live_ssh sftp_ -- --ignored --test-threads=1
cargo test -p quickshell sftp:: -- --ignored --test-threads=1
```

第二条命令里的 Tauri live 测试读取 `QS_TEST_SSH_*`（未设置时回退到
`127.0.0.1:2222`、用户 `qs`、密码 `qs-test`）。覆盖目录列表/stat、上传下载、
递归下载计划、chmod、UTF-8/GBK 文本、保存冲突、取消清理与浏览会话生命周期。
测试会自行清理临时远端目录。

### 手工验收（debug App）

```powershell
npm run tauri build -- --debug --no-bundle
.\target\debug\quickshell.exe
```

打开一个真实 SFTP 会话后确认：

1. 左侧文件区默认 25%，可拖宽到 18%–40%，工具栏可折叠/展开；面包屑、上一级、
   刷新、过滤可用。
2. 拖入单文件/多文件/文件夹，或使用工具栏上传；目录结构保留，同名文件在开始前
   汇总提示并跳过；传输面板显示进度/速度，可取消。
3. 右键或工具栏下载单文件/文件夹；超过 50MB 或 100 个文件先弹确认；同名文件跳过；
   取消后本地临时文件清理。
4. 双击文本文件打开编辑器：UTF-8/GBK 切换、Ctrl+S 保存、关闭时未保存确认；
   在外部修改文件后保存应出现“重新加载/覆盖/取消”。
5. 新建文件/文件夹、重命名、删除；权限 3×3 复选框保存后 `stat` 结果一致，
   文件夹递归权限生效。
6. 5000 项目录与 100+ 文件传输：

   ```bash
   mkdir -p /home/qs/qs-5000
   cd /home/qs/qs-5000
   seq -w 1 5000 | sed 's/^/file-/; s/$/.txt/' | xargs touch
   mkdir -p /home/qs/qs-120
   cd /home/qs/qs-120
   seq -w 1 120 | sed 's/^/file-/; s/$/.bin/' | xargs touch
   ```

   在 App 中打开 `/home/qs/qs-5000`，确认列表可滚动/过滤；上传下载
   `/home/qs/qs-120`，确认进度持续更新、取消后 2s 内停止并清理。
7. OSC 7 跟随。默认 shell 不一定发送 OSC 7，可在终端中手动触发：

   ```bash
   printf '\033]7;file://%s%s\007' "$HOSTNAME" "$PWD"
   cd /tmp
   printf '\033]7;file://%s%s\007' "$HOSTNAME" "$PWD"
   ```

   文件树应依次切换到当前目录；点击工具栏“跟随”关闭后再次执行不应切换；
   手动进入其他目录后开关保持关闭，再次打开后下一条 OSC 7 应继续跟随。
   不存在的路径应静默忽略并保留当前目录。
8. 关闭标签/退出 App 后，在 WSL 中用 `ps -ef | grep '[s]shd'` 与
   `pgrep -af 'sftp-server'` 抽查该测试用户没有遗留的 SFTP 子进程；
   传输中的任务应先被取消并清理临时文件。

## 8. M5 网络能力 live 测试

先按第 1–2 节启动 sshd。以下命令使用同一台 sshd 作为目标与跳板机：

```powershell
$env:QS_TEST_SSH_HOST="127.0.0.1"
$env:QS_TEST_SSH_PORT="2222"
$env:QS_TEST_SSH_USER="qs"
$env:QS_TEST_SSH_PASSWORD="qs-test"

# 跳板链 + HTTP/SOCKS5 代理认证
cargo test -p quickshell-core --test live_ssh jump_chain -- --ignored --nocapture --test-threads=1
cargo test -p quickshell-core --test live_ssh proxy -- --ignored --nocapture --test-threads=1

# 转发管理器：本地/SOCKS5/远程转发
cargo test -p quickshell services::forwards::tests::live_ -- --ignored --nocapture --test-threads=1
```

代理测试会在 `127.0.0.1` 启动一次性 HTTP CONNECT / SOCKS5 代理并验证认证；远程转发测试要求 WSL localhost 转发可用（必要时改用 `wsl hostname -I`）。

## 9. 性能测试数据（M6）

release 性能验收需要固定的远端数据集，在 WSL 中执行：

```bash
# 5000 个空文件：SFTP 列表首屏与滚动
mkdir -p /tmp/qs-5000
cd /tmp/qs-5000
for i in $(seq 1 5000); do : > "file-$i.txt"; done

# 120 个文件 + 1 个 150 MB 文件：传输吞吐
mkdir -p /tmp/qs-transfer
cd /tmp/qs-transfer
for i in $(seq 1 120); do dd if=/dev/urandom of="file-$i.bin" bs=1M count=1 status=none; done
dd if=/dev/zero of="big-150mb.bin" bs=1M count=150 status=none
```

在 App 中打开 `/tmp/qs-5000` 后可用 `node tools/perf/marks.mjs` 读取
`qs:sftp:first-render`；对 `/tmp/qs-transfer` 执行 100+ 文件上传/下载。原始数据
（构建类型、机器、进程口径）记录到 `docs/PERF_NOTES.md`，jsdom/debug 数据只能作对照。

