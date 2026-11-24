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
