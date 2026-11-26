use clap::{ArgGroup, Parser};
use quickshell_core::{
    AuthMethod, ConnectConfig, CoreError, KnownHosts, RemoteEntryKind, SshClient,
};
use secrecy::SecretString;
use std::io::Write;
use std::path::PathBuf;
use std::process::ExitCode;

#[derive(Debug, Parser)]
#[command(name = "ssh-probe", about = "QuickShell SSH/SFTP 验收工具")]
#[command(group(
    ArgGroup::new("auth")
        .required(true)
        .multiple(false)
        .args(["password", "key"])
))]
struct Args {
    /// SSH 服务器地址
    #[arg(long)]
    host: String,

    /// SSH 端口
    #[arg(long, default_value_t = 22)]
    port: u16,

    /// 登录用户名
    #[arg(long)]
    user: String,

    /// 密码认证（仅用于一次性测试服务器）
    #[arg(long, value_name = "PASSWORD")]
    password: Option<String>,

    /// OpenSSH 私钥路径
    #[arg(long, value_name = "PATH")]
    key: Option<PathBuf>,

    /// 私钥口令（仅与 --key 一起使用）
    #[arg(long, requires = "key", value_name = "PASSPHRASE")]
    passphrase: Option<String>,

    /// known_hosts 路径（默认 ~/.ssh/known_hosts）
    #[arg(long, value_name = "PATH")]
    known_hosts: Option<PathBuf>,

    /// 明确信任首次看到的主机密钥并写入 known_hosts
    #[arg(long)]
    trust_new_host: bool,

    /// 登录后执行的命令
    #[arg(long, value_name = "COMMAND")]
    command: Option<String>,

    /// 登录后列出的远程目录
    #[arg(long, value_name = "PATH")]
    sftp_list: Option<String>,
}

#[tokio::main]
async fn main() -> ExitCode {
    let Args {
        host,
        port,
        user,
        password,
        key,
        passphrase,
        known_hosts,
        trust_new_host,
        command,
        sftp_list,
    } = Args::parse();

    let auth = match (password, key) {
        (Some(password), None) => AuthMethod::Password {
            password: SecretString::from(password),
        },
        (None, Some(key_path)) => AuthMethod::PublicKey {
            key_path,
            passphrase: passphrase.map(SecretString::from),
        },
        _ => {
            eprintln!("认证参数无效：必须且只能提供 --password 或 --key 之一");
            return ExitCode::from(2);
        }
    };

    let config = ConnectConfig {
        host,
        port,
        user,
        auth,
        proxy: None,
        keepalive: None,
    };
    let known_hosts = KnownHosts {
        path: known_hosts.unwrap_or_else(default_known_hosts_path),
        trust_new: trust_new_host,
        trusted: Vec::new(),
    };

    match run(config, known_hosts, command, sftp_list).await {
        Ok(exit_code) => ExitCode::from(exit_code),
        Err(err) => {
            eprintln!("{err}");
            ExitCode::from(1)
        }
    }
}

async fn run(
    config: ConnectConfig,
    known_hosts: KnownHosts,
    command: Option<String>,
    sftp_list: Option<String>,
) -> Result<u8, CoreError> {
    let mut client = SshClient::connect(&config, known_hosts).await?;

    let mut exit_code = 0;
    if let Some(command) = command {
        let output = client.exec(&command).await?;

        std::io::stdout()
            .write_all(&output.stdout)
            .map_err(CoreError::Io)?;
        std::io::stderr()
            .write_all(&output.stderr)
            .map_err(CoreError::Io)?;
        std::io::stdout().flush().map_err(CoreError::Io)?;
        std::io::stderr().flush().map_err(CoreError::Io)?;

        exit_code = output
            .exit_status
            .map(|status| status.min(u8::MAX as u32) as u8)
            .unwrap_or(1);
    }

    if let Some(path) = sftp_list {
        let listing = client.list_dir(&path).await?;
        if listing.hidden_non_utf8 > 0 {
            eprintln!("{} 个非 UTF-8 文件名已隐藏", listing.hidden_non_utf8);
        }
        for entry in listing.entries {
            let kind = match entry.kind {
                RemoteEntryKind::File => "file",
                RemoteEntryKind::Dir => "dir",
                RemoteEntryKind::Symlink => "symlink",
                RemoteEntryKind::Other => "other",
            };
            println!("{kind}\t{}\t{}", entry.size, entry.name);
        }
    }

    Ok(exit_code)
}

fn default_known_hosts_path() -> PathBuf {
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));

    home.join(".ssh").join("known_hosts")
}
