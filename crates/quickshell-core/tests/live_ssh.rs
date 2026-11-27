use base64::Engine;
use quickshell_core::{
    encode_text, join_remote, AuthMethod, CommandOutput, ConnectConfig, ConnectionChain, CoreError,
    CwdParser, KnownHosts, ProgressFn, ProxyConfig, ProxyKind, RemoteEntryKind, SshClient,
    TerminalOutput, TerminalReader, TextEncoding, TransferCancel, CWD_WATCH_COMMAND,
    MAX_TEXT_BYTES,
};
use secrecy::SecretString;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tempfile::TempDir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

fn env(name: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| panic!("{name} must be set for live SSH tests"))
}

fn port() -> u16 {
    env("QS_TEST_SSH_PORT")
        .parse()
        .expect("QS_TEST_SSH_PORT must be a valid port")
}

fn password_config(password: &str) -> ConnectConfig {
    ConnectConfig {
        host: env("QS_TEST_SSH_HOST"),
        port: port(),
        user: env("QS_TEST_SSH_USER"),
        auth: AuthMethod::Password {
            password: SecretString::from(password.to_owned()),
        },
        proxy: None,
        keepalive: None,
    }
}

fn known_hosts(dir: &TempDir) -> KnownHosts {
    KnownHosts {
        path: dir.path().join("known_hosts"),
        trust_new: true,
        trusted: Vec::new(),
    }
}

async fn read_http_header(stream: &mut TcpStream) -> String {
    let mut bytes = Vec::new();
    let mut chunk = [0u8; 1024];
    while !bytes.ends_with(b"\r\n\r\n") {
        let read = stream.read(&mut chunk).await.unwrap();
        assert!(read > 0, "proxy client closed before sending headers");
        bytes.extend_from_slice(&chunk[..read]);
    }
    String::from_utf8(bytes).unwrap()
}

fn connect_authority(header: &str) -> (String, u16) {
    let line = header.lines().next().unwrap();
    let authority = line.split_whitespace().nth(1).unwrap();
    let (host, port) = authority.rsplit_once(':').unwrap();
    (
        host.trim_matches(['[', ']']).to_owned(),
        port.parse().unwrap(),
    )
}

async fn spawn_http_proxy(username: &str, password: &str) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let expected =
        base64::engine::general_purpose::STANDARD.encode(format!("{username}:{password}"));
    tokio::spawn(async move {
        let (mut client, _) = listener.accept().await.unwrap();
        let header = read_http_header(&mut client).await;
        assert!(
            header.contains(&format!("Proxy-Authorization: Basic {expected}")),
            "proxy did not receive Basic credentials: {header}"
        );
        let (host, port) = connect_authority(&header);
        let mut upstream = TcpStream::connect((host.as_str(), port)).await.unwrap();
        client
            .write_all(b"HTTP/1.1 200 Connection established\r\n\r\n")
            .await
            .unwrap();
        let _ = tokio::io::copy_bidirectional(&mut client, &mut upstream).await;
    });
    port
}

async fn spawn_socks5_proxy(username: &str, password: &str) -> u16 {
    let username = username.to_owned();
    let password = password.to_owned();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let (mut client, _) = listener.accept().await.unwrap();
        let mut greeting = [0u8; 2];
        client.read_exact(&mut greeting).await.unwrap();
        let mut methods = vec![0u8; usize::from(greeting[1])];
        client.read_exact(&mut methods).await.unwrap();
        assert!(methods.contains(&0x02));
        client.write_all(&[0x05, 0x02]).await.unwrap();

        let mut auth = [0u8; 2];
        client.read_exact(&mut auth).await.unwrap();
        let mut user = vec![0u8; usize::from(auth[1])];
        client.read_exact(&mut user).await.unwrap();
        let mut password_len = [0u8; 1];
        client.read_exact(&mut password_len).await.unwrap();
        let mut pass = vec![0u8; usize::from(password_len[0])];
        client.read_exact(&mut pass).await.unwrap();
        assert_eq!(user, username.as_bytes());
        assert_eq!(pass, password.as_bytes());
        client.write_all(&[0x01, 0x00]).await.unwrap();

        let mut head = [0u8; 4];
        client.read_exact(&mut head).await.unwrap();
        let host = match head[3] {
            0x01 => {
                let mut address = [0u8; 4];
                client.read_exact(&mut address).await.unwrap();
                std::net::Ipv4Addr::from(address).to_string()
            }
            0x03 => {
                let mut length = [0u8; 1];
                client.read_exact(&mut length).await.unwrap();
                let mut name = vec![0u8; usize::from(length[0])];
                client.read_exact(&mut name).await.unwrap();
                String::from_utf8(name).unwrap()
            }
            other => panic!("unexpected ATYP {other}"),
        };
        let mut port = [0u8; 2];
        client.read_exact(&mut port).await.unwrap();
        let port = u16::from_be_bytes(port);
        let mut upstream = TcpStream::connect((host.as_str(), port)).await.unwrap();
        client
            .write_all(&[0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
            .await
            .unwrap();
        let _ = tokio::io::copy_bidirectional(&mut client, &mut upstream).await;
    });
    port
}

async fn read_terminal_until(reader: &mut TerminalReader, needle: &[u8]) -> Vec<u8> {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
    let mut collected = Vec::new();

    loop {
        let remaining = deadline.saturating_duration_since(std::time::Instant::now());
        let next = tokio::time::timeout(remaining, reader.next_output())
            .await
            .expect("terminal output should arrive before the timeout")
            .expect("terminal read should succeed");

        match next {
            Some(TerminalOutput::Data(data)) => {
                collected.extend_from_slice(&data);
                if collected
                    .windows(needle.len())
                    .any(|window| window == needle)
                {
                    return collected;
                }
            }
            Some(TerminalOutput::ExitStatus(_)) => {}
            None => panic!(
                "terminal closed before {:?} arrived; collected {:?}",
                String::from_utf8_lossy(needle),
                String::from_utf8_lossy(&collected)
            ),
        }
    }
}

#[tokio::test]
#[ignore = "requires a disposable SSH server and QS_TEST_SSH_* env vars"]
async fn password_login_executes_command() {
    let dir = tempfile::tempdir().unwrap();
    let config = password_config(&env("QS_TEST_SSH_PASSWORD"));

    let mut client = SshClient::connect(&config, known_hosts(&dir))
        .await
        .expect("password login should succeed");

    let output = client
        .exec("printf 'quickshell-ok'")
        .await
        .expect("exec should succeed");

    assert!(
        String::from_utf8_lossy(&output.stdout).contains("quickshell-ok"),
        "unexpected stdout: {:?}",
        output.stdout
    );
    assert_eq!(output.exit_status, Some(0));
}

#[tokio::test]
#[ignore = "requires a disposable SSH server and QS_TEST_SSH_* env vars"]
async fn jump_chain_connects_and_runs_command() {
    let dir = tempfile::tempdir().unwrap();
    let target = password_config(&env("QS_TEST_SSH_PASSWORD"));
    let jump = password_config(&env("QS_TEST_SSH_PASSWORD"));
    let chain = ConnectionChain {
        jumps: vec![jump, password_config(&env("QS_TEST_SSH_PASSWORD"))],
        target,
    };

    let mut client = SshClient::connect_chain(&chain, known_hosts(&dir))
        .await
        .expect("jump chain should connect");
    let output = client
        .exec("printf 'chain-ok'")
        .await
        .expect("exec through the chain should succeed");
    assert_eq!(output.stdout, b"chain-ok");
    assert_eq!(output.exit_status, Some(0));
}

#[tokio::test]
#[ignore = "requires a disposable SSH server and QS_TEST_SSH_* env vars"]
async fn http_proxy_with_basic_auth_connects() {
    let dir = tempfile::tempdir().unwrap();
    let proxy_port = spawn_http_proxy("proxy-user", "proxy-pass").await;
    let mut config = password_config(&env("QS_TEST_SSH_PASSWORD"));
    config.proxy = Some(ProxyConfig {
        kind: ProxyKind::Http,
        host: "127.0.0.1".into(),
        port: proxy_port,
        username: Some("proxy-user".into()),
        password: Some(SecretString::from("proxy-pass".to_owned())),
    });

    let mut client = SshClient::connect(&config, known_hosts(&dir))
        .await
        .expect("HTTP proxy should connect");
    let output = client.exec("printf 'http-proxy-ok'").await.unwrap();
    assert_eq!(output.stdout, b"http-proxy-ok");
}

#[tokio::test]
#[ignore = "requires a disposable SSH server and QS_TEST_SSH_* env vars"]
async fn socks5_proxy_with_username_password_connects() {
    let dir = tempfile::tempdir().unwrap();
    let proxy_port = spawn_socks5_proxy("proxy-user", "proxy-pass").await;
    let mut config = password_config(&env("QS_TEST_SSH_PASSWORD"));
    config.proxy = Some(ProxyConfig {
        kind: ProxyKind::Socks5,
        host: "127.0.0.1".into(),
        port: proxy_port,
        username: Some("proxy-user".into()),
        password: Some(SecretString::from("proxy-pass".to_owned())),
    });

    let mut client = SshClient::connect(&config, known_hosts(&dir))
        .await
        .expect("SOCKS5 proxy should connect");
    let output = client.exec("printf 'socks-proxy-ok'").await.unwrap();
    assert_eq!(output.stdout, b"socks-proxy-ok");
}

#[tokio::test]
#[ignore = "requires a disposable SSH server and QS_TEST_SSH_* env vars"]
async fn bad_password_returns_auth_error() {
    let dir = tempfile::tempdir().unwrap();
    let config = password_config("definitely-not-the-right-password");

    let err = SshClient::connect(&config, known_hosts(&dir))
        .await
        .expect_err("wrong password must fail");

    assert!(
        matches!(err, CoreError::Auth(_)),
        "expected CoreError::Auth, got {err:?}"
    );
}

#[tokio::test]
#[ignore = "requires a disposable SSH server and QS_TEST_SSH_KEY_PATH"]
async fn key_login_executes_command() {
    let dir = tempfile::tempdir().unwrap();
    let key_path = PathBuf::from(env("QS_TEST_SSH_KEY_PATH"));
    let passphrase = std::env::var("QS_TEST_SSH_KEY_PASSPHRASE")
        .ok()
        .map(SecretString::from);

    let config = ConnectConfig {
        host: env("QS_TEST_SSH_HOST"),
        port: port(),
        user: env("QS_TEST_SSH_USER"),
        auth: AuthMethod::PublicKey {
            key_path,
            passphrase,
        },
        proxy: None,
        keepalive: None,
    };

    let mut client = SshClient::connect(&config, known_hosts(&dir))
        .await
        .expect("key login should succeed");

    let output = client
        .exec("printf 'quickshell-key-ok'")
        .await
        .expect("exec should succeed");

    assert!(
        String::from_utf8_lossy(&output.stdout).contains("quickshell-key-ok"),
        "unexpected stdout: {:?}",
        output.stdout
    );
    assert_eq!(output.exit_status, Some(0));
}

#[tokio::test]
#[ignore = "requires a disposable SSH server and QS_TEST_SSH_* env vars"]
async fn exec_preserves_binary_bytes_and_exit_status() {
    let dir = tempfile::tempdir().unwrap();
    let config = password_config(&env("QS_TEST_SSH_PASSWORD"));

    let mut client = SshClient::connect(&config, known_hosts(&dir))
        .await
        .expect("password login should succeed");

    let output = client
        .exec("printf 'a\\000b'; exit 7")
        .await
        .expect("exec should succeed");

    assert_eq!(output.stdout, b"a\0b");
    assert_eq!(output.exit_status, Some(7));
}

#[tokio::test]
#[ignore = "requires a disposable SSH server and QS_TEST_SSH_* env vars"]
async fn terminal_reports_remote_exit_status() {
    let dir = tempfile::tempdir().unwrap();
    let config = password_config(&env("QS_TEST_SSH_PASSWORD"));

    let client = SshClient::connect(&config, known_hosts(&dir))
        .await
        .expect("password login should succeed");
    let session = client
        .open_terminal(80, 24)
        .await
        .expect("terminal should open");
    let (mut reader, writer) = session.split();
    tokio::time::sleep(std::time::Duration::from_millis(800)).await;
    writer
        .write(b"echo READY\r".to_vec())
        .await
        .expect("terminal write should succeed");
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        let remaining = deadline.saturating_duration_since(std::time::Instant::now());
        let next = tokio::time::timeout(remaining, reader.next_output())
            .await
            .expect("output before timeout")
            .expect("terminal read");
        match next {
            Some(TerminalOutput::Data(data)) => {
                if data.windows(5).any(|window| window == b"READY") {
                    break;
                }
            }
            Some(TerminalOutput::ExitStatus(_)) => {}
            None => panic!("closed before READY"),
        }
    }
    writer
        .write(b"exit 7\r".to_vec())
        .await
        .expect("terminal write should succeed");

    let mut status = None;
    let closed = tokio::time::timeout(std::time::Duration::from_secs(15), async {
        loop {
            match reader.next_output().await.expect("terminal read") {
                Some(TerminalOutput::Data(_)) => {}
                Some(TerminalOutput::ExitStatus(value)) => status = Some(value),
                None => return,
            }
        }
    })
    .await;

    assert!(closed.is_ok(), "terminal should end after exit");
    assert_eq!(status, Some(7), "exit status should be reported");
    drop(client);
}

#[tokio::test]
#[ignore = "requires a disposable SSH server and QS_TEST_SSH_* env vars"]
async fn sftp_lists_root_and_reports_missing_dir() {
    let dir = tempfile::tempdir().unwrap();
    let config = password_config(&env("QS_TEST_SSH_PASSWORD"));

    let mut client = SshClient::connect(&config, known_hosts(&dir))
        .await
        .expect("password login should succeed");

    let listing = client.list_dir("/").await.expect("list / should succeed");
    let entries = &listing.entries;
    assert!(!entries.is_empty(), "root listing should not be empty");
    assert!(
        entries
            .iter()
            .any(|entry| matches!(entry.kind, RemoteEntryKind::Dir)),
        "root listing should contain a directory: {entries:?}"
    );
    assert!(
        entries
            .iter()
            .all(|entry| !entry.name.is_empty() && !entry.path.is_empty()),
        "entries must have names and paths: {entries:?}"
    );

    let err = client
        .list_dir("/quickshell-does-not-exist")
        .await
        .expect_err("missing directory must fail");
    assert!(
        matches!(err, CoreError::Sftp(_)),
        "expected CoreError::Sftp, got {err:?}"
    );
}

#[tokio::test]
#[ignore = "requires a disposable SSH server and QS_TEST_SSH_* env vars"]
async fn sftp_lists_space_and_utf8_paths() {
    let dir = tempfile::tempdir().unwrap();
    let config = password_config(&env("QS_TEST_SSH_PASSWORD"));

    let mut client = SshClient::connect(&config, known_hosts(&dir))
        .await
        .expect("password login should succeed");

    client
        .exec(
            "mkdir -p '/tmp/quick shell/快速目录' && printf 'hello' > '/tmp/quick shell/note.txt'",
        )
        .await
        .expect("setup command should succeed");

    let listing = client
        .list_dir("/tmp/quick shell")
        .await
        .expect("list should handle spaces and UTF-8");
    assert_eq!(listing.hidden_non_utf8, 0);
    let entries = &listing.entries;

    let dir_entry = entries
        .iter()
        .find(|entry| entry.name == "快速目录")
        .expect("UTF-8 directory must be listed");
    assert!(matches!(dir_entry.kind, RemoteEntryKind::Dir));

    let file_entry = entries
        .iter()
        .find(|entry| entry.name == "note.txt")
        .expect("file must be listed");
    assert!(matches!(file_entry.kind, RemoteEntryKind::File));
    assert_eq!(file_entry.size, 5);
    assert_eq!(file_entry.path, "/tmp/quick shell/note.txt");

    client
        .exec("rm -rf '/tmp/quick shell'")
        .await
        .expect("cleanup should succeed");
}

#[tokio::test]
#[ignore = "requires a disposable SSH server and QS_TEST_SSH_* env vars"]
async fn sftp_stat_and_file_operations() {
    let dir = tempfile::tempdir().unwrap();
    let config = password_config(&env("QS_TEST_SSH_PASSWORD"));

    let mut client = SshClient::connect(&config, known_hosts(&dir))
        .await
        .expect("password login should succeed");
    let sftp = client.open_sftp().await.expect("sftp should open");

    let home = sftp
        .canonicalize(".")
        .await
        .expect("canonicalize . should succeed");
    let base = join_remote(
        &home,
        &format!("quickshell-sftp-ops-{}", std::process::id()),
    )
    .expect("test directory name should be valid");
    let cleanup = format!("rm -rf -- '{}'", base);

    // Make the test repeatable even if a previous run failed midway.
    client
        .exec(&cleanup)
        .await
        .expect("pre-test cleanup should succeed");

    sftp.create_dir(&base)
        .await
        .expect("create_dir should succeed");

    let file = join_remote(&base, "note.txt").expect("file path should be valid");
    sftp.create_file(&file)
        .await
        .expect("create_file should succeed");

    let meta = sftp.stat(&file).await.expect("stat should succeed");
    assert_eq!(meta.name, "note.txt");
    assert_eq!(meta.path, file);
    assert_eq!(meta.size, 0);
    assert!(matches!(meta.kind, RemoteEntryKind::File));
    assert!(meta.mode.is_some(), "stat should report a mode: {meta:?}");
    assert!(
        meta.modified.is_some(),
        "stat should report an mtime: {meta:?}"
    );

    sftp.chmod(&file, 0o640)
        .await
        .expect("chmod should succeed");
    let meta = sftp.stat(&file).await.expect("stat after chmod");
    assert_eq!(meta.mode, Some(0o640), "mode must exclude file-type bits");

    let listing = sftp.list_dir(&base).await.expect("list should succeed");
    assert_eq!(listing.hidden_non_utf8, 0);
    let listed = listing
        .entries
        .iter()
        .find(|entry| entry.name == "note.txt")
        .expect("created file should be listed");
    assert_eq!(listed.mode, Some(0o640), "listing mode must be masked");

    let renamed = join_remote(&base, "renamed.txt").expect("renamed path should be valid");
    sftp.rename(&file, &renamed)
        .await
        .expect("rename should succeed");
    assert!(
        sftp.stat(&file).await.is_err(),
        "old name must not exist after rename"
    );
    assert_eq!(
        sftp.stat(&renamed).await.expect("stat renamed").name,
        "renamed.txt"
    );

    sftp.remove_file(&renamed)
        .await
        .expect("remove_file should succeed");

    let sub = join_remote(&base, "sub").expect("sub dir path should be valid");
    sftp.create_dir(&sub)
        .await
        .expect("create sub directory should succeed");
    assert!(matches!(
        sftp.stat(&sub).await.expect("stat sub").kind,
        RemoteEntryKind::Dir
    ));
    sftp.remove_dir(&sub)
        .await
        .expect("remove_dir should succeed");

    sftp.remove_dir(&base)
        .await
        .expect("remove base directory should succeed");

    client
        .exec(&cleanup)
        .await
        .expect("post-test cleanup should succeed");
}

#[tokio::test]
#[ignore = "requires a disposable SSH server and QS_TEST_SSH_* env vars"]
async fn sftp_hides_non_utf8_names_in_listing() {
    let dir = tempfile::tempdir().unwrap();
    let config = password_config(&env("QS_TEST_SSH_PASSWORD"));

    let mut client = SshClient::connect(&config, known_hosts(&dir))
        .await
        .expect("password login should succeed");
    let sftp = client.open_sftp().await.expect("sftp should open");

    let home = sftp
        .canonicalize(".")
        .await
        .expect("canonicalize . should succeed");
    let base = join_remote(
        &home,
        &format!("quickshell-sftp-nonutf8-{}", std::process::id()),
    )
    .expect("test directory name should be valid");
    let cleanup = format!("rm -rf -- '{}'", base);

    // `\377` (0xFF) is not valid UTF-8; bash's printf emits it literally.
    let setup = format!(
        "mkdir -p '{base}' && printf 'hello' > '{base}/note.txt' && printf 'x' > \"{base}/$(printf 'bad\\377.txt')\""
    );
    client
        .exec(&cleanup)
        .await
        .expect("pre-test cleanup should succeed");
    let output = client
        .exec(&setup)
        .await
        .expect("setup command should succeed");
    assert_eq!(
        output.exit_status,
        Some(0),
        "setup must create the non-UTF-8 file: {:?}",
        String::from_utf8_lossy(&output.stderr)
    );

    let listing = sftp.list_dir(&base).await.expect("list should succeed");
    assert_eq!(
        listing.hidden_non_utf8, 1,
        "exactly one lossy name should be hidden: {listing:?}"
    );
    assert!(
        listing
            .entries
            .iter()
            .all(|entry| !entry.name.contains('\u{FFFD}')),
        "lossy names must not leak into entries: {listing:?}"
    );
    assert!(
        listing.entries.iter().any(|entry| entry.name == "note.txt"),
        "normal sibling must still be listed: {listing:?}"
    );
    assert_eq!(
        listing.entries.len(),
        1,
        "only the UTF-8 sibling should remain: {listing:?}"
    );

    let _ = client.exec(&cleanup).await;
}

#[tokio::test]
#[ignore = "requires a disposable SSH server and QS_TEST_SSH_* env vars"]
async fn sftp_upload_download_roundtrip() {
    let dir = tempfile::tempdir().unwrap();
    let config = password_config(&env("QS_TEST_SSH_PASSWORD"));

    let mut client = SshClient::connect(&config, known_hosts(&dir))
        .await
        .expect("password login should succeed");
    let sftp = client.open_sftp().await.expect("sftp should open");

    let home = sftp
        .canonicalize(".")
        .await
        .expect("canonicalize . should succeed");
    let base = join_remote(
        &home,
        &format!("quickshell-sftp-transfer-{}", std::process::id()),
    )
    .expect("test directory name should be valid");
    let cleanup = format!("rm -rf -- '{}'", base);

    // Make the test repeatable even if a previous run failed midway.
    client
        .exec(&cleanup)
        .await
        .expect("pre-test cleanup should succeed");
    sftp.create_dir(&base)
        .await
        .expect("create_dir should succeed");

    let payload = "hello 世界\n".as_bytes().to_vec();
    let local_source = dir.path().join("hello 世界.txt");
    tokio::fs::write(&local_source, &payload)
        .await
        .expect("local fixture should be written");
    let remote = join_remote(&base, "hello world.txt").expect("remote path should be valid");

    let upload_progress: Arc<Mutex<Vec<(u64, u64)>>> = Arc::new(Mutex::new(Vec::new()));
    let recorder = Arc::clone(&upload_progress);
    let progress: ProgressFn = Arc::new(move |transferred, total| {
        recorder.lock().unwrap().push((transferred, total));
    });
    sftp.upload_file(&local_source, &remote, &TransferCancel::new(), progress)
        .await
        .expect("upload should succeed");

    let size = payload.len() as u64;
    let updates = upload_progress.lock().unwrap().clone();
    assert_eq!(
        updates.first(),
        Some(&(0, size)),
        "progress must start at zero: {updates:?}"
    );
    assert_eq!(
        updates.last(),
        Some(&(size, size)),
        "progress must reach the total: {updates:?}"
    );

    let listing = sftp
        .list_dir(&base)
        .await
        .expect("listing after upload should succeed");
    assert_eq!(
        listing
            .entries
            .iter()
            .map(|entry| entry.name.as_str())
            .collect::<Vec<_>>(),
        vec!["hello world.txt"],
        "upload must rename the temporary file into place"
    );
    assert_eq!(
        sftp.stat(&remote)
            .await
            .expect("uploaded file must exist")
            .size,
        size
    );

    let local_target = dir.path().join("downloaded.txt");
    tokio::fs::write(&local_target, b"stale")
        .await
        .expect("existing target should be written");
    sftp.download_file(
        &remote,
        &local_target,
        &TransferCancel::new(),
        Arc::new(|_, _| {}),
        true,
    )
    .await
    .expect("download should succeed");

    assert_eq!(
        tokio::fs::read(&local_target)
            .await
            .expect("downloaded file should be readable"),
        payload,
        "downloaded bytes must match the source"
    );
    assert!(
        !has_partial_file(dir.path()),
        "download must not leave temporary files behind"
    );

    let _ = client.exec(&cleanup).await;
}

#[tokio::test]
#[ignore = "requires a disposable SSH server and QS_TEST_SSH_* env vars"]
async fn sftp_transfer_cancel_cleans_temp() {
    let dir = tempfile::tempdir().unwrap();
    let config = password_config(&env("QS_TEST_SSH_PASSWORD"));

    let mut client = SshClient::connect(&config, known_hosts(&dir))
        .await
        .expect("password login should succeed");
    let sftp = client.open_sftp().await.expect("sftp should open");

    let home = sftp
        .canonicalize(".")
        .await
        .expect("canonicalize . should succeed");
    let base = join_remote(
        &home,
        &format!("quickshell-sftp-cancel-{}", std::process::id()),
    )
    .expect("test directory name should be valid");
    let cleanup = format!("rm -rf -- '{}'", base);

    client
        .exec(&cleanup)
        .await
        .expect("pre-test cleanup should succeed");
    sftp.create_dir(&base)
        .await
        .expect("create_dir should succeed");

    let payload: Vec<u8> = (0..2 * 1024 * 1024)
        .map(|index| (index % 251) as u8)
        .collect();
    let local_source = dir.path().join("big.bin");
    tokio::fs::write(&local_source, &payload)
        .await
        .expect("local fixture should be written");
    let remote = join_remote(&base, "big.bin").expect("remote path should be valid");

    // Cancel deterministically from inside the progress callback: the next
    // chunk boundary must observe the flag and abort.
    let cancel = TransferCancel::new();
    let cancel_from_progress = cancel.clone();
    let progress: ProgressFn = Arc::new(move |transferred, _total| {
        if transferred >= 128 * 1024 {
            cancel_from_progress.cancel();
        }
    });
    let error = sftp
        .upload_file(&local_source, &remote, &cancel, progress)
        .await
        .expect_err("upload must be cancelled");
    assert!(
        matches!(error, CoreError::SftpCancelled),
        "expected CoreError::SftpCancelled, got {error:?}"
    );
    assert!(
        sftp.stat(&remote).await.is_err(),
        "cancelled upload must not leave the final file"
    );
    assert_eq!(
        sftp.list_dir(&base)
            .await
            .expect("listing after cancelled upload should succeed")
            .entries
            .len(),
        0,
        "cancelled upload must delete its remote temporary file"
    );

    // Create the remote fixture for the download half without cancelling.
    sftp.upload_file(
        &local_source,
        &remote,
        &TransferCancel::new(),
        Arc::new(|_, _| {}),
    )
    .await
    .expect("fixture upload should succeed");

    let local_target = dir.path().join("big-download.bin");
    tokio::fs::write(&local_target, b"existing download")
        .await
        .expect("existing target should be written");
    let cancel = TransferCancel::new();
    let cancel_from_progress = cancel.clone();
    let progress: ProgressFn = Arc::new(move |transferred, _total| {
        if transferred >= 128 * 1024 {
            cancel_from_progress.cancel();
        }
    });
    let error = sftp
        .download_file(&remote, &local_target, &cancel, progress, true)
        .await
        .expect_err("download must be cancelled");
    assert!(
        matches!(error, CoreError::SftpCancelled),
        "expected CoreError::SftpCancelled, got {error:?}"
    );
    assert_eq!(
        tokio::fs::read(&local_target)
            .await
            .expect("the pre-existing target must still be readable"),
        b"existing download",
        "a cancelled download must leave the previous local file untouched"
    );
    assert!(
        !has_partial_file(dir.path()),
        "cancelled download must delete its local temporary file"
    );

    let _ = client.exec(&cleanup).await;
}

fn has_partial_file(dir: &Path) -> bool {
    std::fs::read_dir(dir)
        .expect("test directory should be readable")
        .filter_map(Result::ok)
        .any(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .starts_with(".quickShell-part-")
        })
}

#[tokio::test]
#[ignore = "requires a disposable SSH server and QS_TEST_SSH_* env vars"]
async fn sftp_transfer_multichunk_reports_progress() {
    let dir = tempfile::tempdir().unwrap();
    let config = password_config(&env("QS_TEST_SSH_PASSWORD"));

    let mut client = SshClient::connect(&config, known_hosts(&dir))
        .await
        .expect("password login should succeed");
    let sftp = client.open_sftp().await.expect("sftp should open");

    let home = sftp
        .canonicalize(".")
        .await
        .expect("canonicalize . should succeed");
    let base = join_remote(
        &home,
        &format!("quickshell-sftp-multichunk-{}", std::process::id()),
    )
    .expect("test directory name should be valid");
    let cleanup = format!("rm -rf -- '{}'", base);

    client
        .exec(&cleanup)
        .await
        .expect("pre-test cleanup should succeed");
    sftp.create_dir(&base)
        .await
        .expect("create_dir should succeed");

    // 300KB is more than four 64KB chunks.
    let payload: Vec<u8> = (0..300 * 1024).map(|index| (index % 241) as u8).collect();
    let total = payload.len() as u64;
    let local_source = dir.path().join("multichunk.bin");
    tokio::fs::write(&local_source, &payload)
        .await
        .expect("local fixture should be written");
    let remote = join_remote(&base, "multichunk.bin").expect("remote path should be valid");

    let upload_progress: Arc<Mutex<Vec<(u64, u64)>>> = Arc::new(Mutex::new(Vec::new()));
    let recorder = Arc::clone(&upload_progress);
    let progress: ProgressFn = Arc::new(move |transferred, total_seen| {
        recorder.lock().unwrap().push((transferred, total_seen));
    });
    sftp.upload_file(&local_source, &remote, &TransferCancel::new(), progress)
        .await
        .expect("upload should succeed");

    assert_multichunk_progress(&upload_progress, total);

    let local_target = dir.path().join("multichunk-download.bin");
    let download_progress: Arc<Mutex<Vec<(u64, u64)>>> = Arc::new(Mutex::new(Vec::new()));
    let recorder = Arc::clone(&download_progress);
    let progress: ProgressFn = Arc::new(move |transferred, total_seen| {
        recorder.lock().unwrap().push((transferred, total_seen));
    });
    sftp.download_file(
        &remote,
        &local_target,
        &TransferCancel::new(),
        progress,
        true,
    )
    .await
    .expect("download should succeed");

    assert_eq!(
        tokio::fs::read(&local_target)
            .await
            .expect("downloaded file should be readable"),
        payload,
        "multi-chunk roundtrip must preserve bytes"
    );
    assert_multichunk_progress(&download_progress, total);
    assert!(
        !has_partial_file(dir.path()),
        "multi-chunk download must not leave temporary files behind"
    );

    let _ = client.exec(&cleanup).await;
}

fn assert_multichunk_progress(progress: &Arc<Mutex<Vec<(u64, u64)>>>, total: u64) {
    let updates = progress.lock().unwrap().clone();
    assert!(
        updates.len() >= 5,
        "a 300KB transfer must report at least five updates: {updates:?}"
    );
    assert_eq!(
        updates.first(),
        Some(&(0, total)),
        "progress must start at zero: {updates:?}"
    );
    assert_eq!(
        updates.last(),
        Some(&(total, total)),
        "progress must reach the total: {updates:?}"
    );
    assert!(
        updates.iter().all(|&(_, seen)| seen == total),
        "total must stay constant: {updates:?}"
    );
    assert!(
        updates.windows(2).all(|pair| {
            let (earlier, later) = (pair[0].0, pair[1].0);
            later >= earlier && later - earlier <= 64 * 1024
        }),
        "transferred must grow monotonically by at most 64KB per update: {updates:?}"
    );
}

#[tokio::test]
#[ignore = "requires a disposable SSH server and QS_TEST_SSH_* env vars"]
async fn sftp_transfer_late_cancel_after_final_chunk() {
    let dir = tempfile::tempdir().unwrap();
    let config = password_config(&env("QS_TEST_SSH_PASSWORD"));

    let mut client = SshClient::connect(&config, known_hosts(&dir))
        .await
        .expect("password login should succeed");
    let sftp = client.open_sftp().await.expect("sftp should open");

    let home = sftp
        .canonicalize(".")
        .await
        .expect("canonicalize . should succeed");
    let base = join_remote(
        &home,
        &format!("quickshell-sftp-late-cancel-{}", std::process::id()),
    )
    .expect("test directory name should be valid");
    let cleanup = format!("rm -rf -- '{}'", base);

    client
        .exec(&cleanup)
        .await
        .expect("pre-test cleanup should succeed");
    sftp.create_dir(&base)
        .await
        .expect("create_dir should succeed");

    let payload: Vec<u8> = (0..192 * 1024).map(|index| (index % 239) as u8).collect();
    let local_source = dir.path().join("late-cancel.bin");
    tokio::fs::write(&local_source, &payload)
        .await
        .expect("local fixture should be written");
    let remote = join_remote(&base, "late-cancel.bin").expect("remote path should be valid");

    // Cancel exactly on the final progress update: the chunk loop reports
    // (total, total) after the last write, so the transfer must still abort.
    let cancel = TransferCancel::new();
    let cancel_from_progress = cancel.clone();
    let progress: ProgressFn = Arc::new(move |transferred, total_seen| {
        if total_seen > 0 && transferred == total_seen {
            cancel_from_progress.cancel();
        }
    });
    let error = sftp
        .upload_file(&local_source, &remote, &cancel, progress)
        .await
        .expect_err("a late cancel must not report success");
    assert!(
        matches!(error, CoreError::SftpCancelled),
        "expected CoreError::SftpCancelled, got {error:?}"
    );
    assert!(
        sftp.stat(&remote).await.is_err(),
        "a late-cancelled upload must not publish the final file"
    );
    assert_eq!(
        sftp.list_dir(&base)
            .await
            .expect("listing after late cancel should succeed")
            .entries
            .len(),
        0,
        "a late-cancelled upload must delete its remote temporary file"
    );

    // Download half: create the remote fixture, then cancel on its final chunk.
    sftp.upload_file(
        &local_source,
        &remote,
        &TransferCancel::new(),
        Arc::new(|_, _| {}),
    )
    .await
    .expect("fixture upload should succeed");

    let local_target = dir.path().join("late-cancel-download.bin");
    tokio::fs::write(&local_target, b"keep me")
        .await
        .expect("existing target should be written");
    let cancel = TransferCancel::new();
    let cancel_from_progress = cancel.clone();
    let progress: ProgressFn = Arc::new(move |transferred, total_seen| {
        if total_seen > 0 && transferred == total_seen {
            cancel_from_progress.cancel();
        }
    });
    let error = sftp
        .download_file(&remote, &local_target, &cancel, progress, true)
        .await
        .expect_err("a late cancel must not report success");
    assert!(
        matches!(error, CoreError::SftpCancelled),
        "expected CoreError::SftpCancelled, got {error:?}"
    );
    assert_eq!(
        tokio::fs::read(&local_target)
            .await
            .expect("the pre-existing target must still be readable"),
        b"keep me",
        "a late-cancelled download must leave the previous local file untouched"
    );
    assert!(
        !has_partial_file(dir.path()),
        "a late-cancelled download must delete its local temporary file"
    );

    let _ = client.exec(&cleanup).await;
}

#[tokio::test]
#[ignore = "requires a disposable SSH server and QS_TEST_SSH_* env vars"]
async fn sftp_text_utf8_and_gbk_roundtrip() {
    let dir = tempfile::tempdir().unwrap();
    let config = password_config(&env("QS_TEST_SSH_PASSWORD"));

    let mut client = SshClient::connect(&config, known_hosts(&dir))
        .await
        .expect("password login should succeed");
    let sftp = client.open_sftp().await.expect("sftp should open");

    let home = sftp
        .canonicalize(".")
        .await
        .expect("canonicalize . should succeed");
    let base = join_remote(
        &home,
        &format!("quickshell-sftp-text-{}", std::process::id()),
    )
    .expect("test directory name should be valid");
    let cleanup = format!("rm -rf -- '{}'", base);

    client
        .exec(&cleanup)
        .await
        .expect("pre-test cleanup should succeed");

    // UTF-8 with BOM and mode 0640; GBK "中文\r\n" without a BOM.
    let setup = format!(
        "mkdir -p '{base}' && printf '\\357\\273\\277hello\\n' > '{base}/utf8.txt' && \
         printf '\\326\\320\\316\\304\\r\\n' > '{base}/gbk.txt' && chmod 0640 '{base}/utf8.txt'"
    );
    let output = client.exec(&setup).await.expect("setup should succeed");
    assert_eq!(
        output.exit_status,
        Some(0),
        "setup must create the fixtures: {:?}",
        String::from_utf8_lossy(&output.stderr)
    );

    let utf8_path = join_remote(&base, "utf8.txt").expect("utf8 path");
    let gbk_path = join_remote(&base, "gbk.txt").expect("gbk path");

    let utf8 = sftp
        .read_text(&utf8_path, MAX_TEXT_BYTES)
        .await
        .expect("utf8 file should be readable");
    assert_eq!(utf8.content, "hello\n");
    assert_eq!(utf8.encoding, TextEncoding::Utf8);
    assert!(utf8.had_bom, "the UTF-8 BOM must be recorded");
    assert_eq!(utf8.size, 9, "size must include the BOM bytes");
    assert_eq!(utf8.sha256, sha256(b"\xEF\xBB\xBFhello\n"));
    assert_eq!(utf8.mode, Some(0o640));

    let gbk = sftp
        .read_text(&gbk_path, MAX_TEXT_BYTES)
        .await
        .expect("gbk file should be readable");
    assert_eq!(gbk.content, "中文\r\n", "CRLF must be preserved verbatim");
    assert_eq!(gbk.encoding, TextEncoding::Gbk);
    assert!(!gbk.had_bom);
    assert_eq!(gbk.size, 6);
    assert_eq!(gbk.sha256, sha256(&[0xD6, 0xD0, 0xCE, 0xC4, b'\r', b'\n']));

    // Saving UTF-8 keeps the original BOM and mode.
    let new_utf8 = "hello 世界!\r\nsecond line\n";
    sftp.write_text(
        &utf8_path,
        new_utf8,
        TextEncoding::Utf8,
        utf8.had_bom,
        &utf8.sha256,
        false,
    )
    .await
    .expect("utf8 save should succeed");
    let saved = sftp
        .read_text(&utf8_path, MAX_TEXT_BYTES)
        .await
        .expect("saved utf8 file should be readable");
    assert_eq!(saved.content, new_utf8);
    assert!(saved.had_bom, "an existing BOM must be preserved");
    assert_eq!(
        saved.size,
        encode_text(new_utf8, TextEncoding::Utf8, true)
            .expect("utf8 encoding")
            .len() as u64
    );
    assert_eq!(saved.mode, Some(0o640), "save must preserve the mode");

    // Saving GBK round-trips the same text with CRLF intact.
    let new_gbk = "中文 test\r\n第二行 123\n";
    sftp.write_text(
        &gbk_path,
        new_gbk,
        TextEncoding::Gbk,
        gbk.had_bom,
        &gbk.sha256,
        false,
    )
    .await
    .expect("gbk save should succeed");
    let saved = sftp
        .read_text(&gbk_path, MAX_TEXT_BYTES)
        .await
        .expect("saved gbk file should be readable");
    assert_eq!(saved.content, new_gbk);
    assert_eq!(saved.encoding, TextEncoding::Gbk);
    assert_eq!(
        saved.size,
        encode_text(new_gbk, TextEncoding::Gbk, false)
            .expect("gbk encoding")
            .len() as u64
    );

    let error = sftp
        .read_text(&utf8_path, 4)
        .await
        .expect_err("a file over the limit must be rejected");
    assert!(matches!(error, CoreError::SftpTooLarge), "{error:?}");

    let listing = sftp.list_dir(&base).await.expect("listing should succeed");
    assert!(
        listing
            .entries
            .iter()
            .all(|entry| !entry.name.starts_with(".quickShell-")),
        "text saves must not leave temporary files behind: {listing:?}"
    );

    let _ = client.exec(&cleanup).await;
}

#[tokio::test]
#[ignore = "requires a disposable SSH server and QS_TEST_SSH_* env vars"]
async fn sftp_edit_preserves_mode_and_detects_conflict() {
    let dir = tempfile::tempdir().unwrap();
    let config = password_config(&env("QS_TEST_SSH_PASSWORD"));

    let mut client = SshClient::connect(&config, known_hosts(&dir))
        .await
        .expect("password login should succeed");
    let sftp = client.open_sftp().await.expect("sftp should open");

    let home = sftp
        .canonicalize(".")
        .await
        .expect("canonicalize . should succeed");
    let base = join_remote(
        &home,
        &format!("quickshell-sftp-edit-{}", std::process::id()),
    )
    .expect("test directory name should be valid");
    let cleanup = format!("rm -rf -- '{}'", base);

    client
        .exec(&cleanup)
        .await
        .expect("pre-test cleanup should succeed");
    sftp.create_dir(&base)
        .await
        .expect("create base should succeed");

    // Saving over an existing file must keep its permission bits. 0600 is a
    // restrictive mode and 0755 is executable: both must survive replacing the
    // inode, because the temporary file is created with the server's default
    // mode and only then given the original bits.
    for (name, mode) in [("secret.sh", 0o600), ("script.sh", 0o755)] {
        let path = join_remote(&base, name).expect("file path");
        sftp.create_file(&path).await.expect("create file");
        sftp.chmod(&path, mode).await.expect("chmod file");

        // Seed the file through the editor itself. It was just created empty,
        // so the baseline is the SHA-256 of zero bytes.
        let mut baseline = [0u8; 32];
        baseline.copy_from_slice(&sha256(b""));
        sftp.write_text(
            &path,
            "before\n",
            TextEncoding::Utf8,
            false,
            &baseline,
            false,
        )
        .await
        .expect("initial save should succeed");

        let opened = sftp
            .read_text(&path, MAX_TEXT_BYTES)
            .await
            .expect("open saved file");
        sftp.write_text(
            &path,
            "#!/bin/sh\necho saved\n",
            TextEncoding::Utf8,
            opened.had_bom,
            &opened.sha256,
            false,
        )
        .await
        .expect("save should succeed");

        let meta = sftp.stat(&path).await.expect("stat after save");
        assert_eq!(
            meta.mode,
            Some(mode),
            "{name} must keep its permission bits"
        );
        let reread = sftp
            .read_text(&path, MAX_TEXT_BYTES)
            .await
            .expect("reread saved file");
        assert_eq!(reread.content, "#!/bin/sh\necho saved\n");
    }

    // External modification must be detected before any bytes are written.
    let conflict_path = join_remote(&base, "conflict.txt").expect("conflict path");
    sftp.create_file(&conflict_path)
        .await
        .expect("create conflict file");
    sftp.write_text(
        &conflict_path,
        "original\n",
        TextEncoding::Utf8,
        false,
        &sha256(b""),
        false,
    )
    .await
    .expect("seed conflict file");

    let baseline = sftp
        .read_text(&conflict_path, MAX_TEXT_BYTES)
        .await
        .expect("open conflict file");

    let external = format!("printf 'external\\n' > '{}'", conflict_path);
    client
        .exec(&external)
        .await
        .expect("external modification should succeed");

    let error = sftp
        .write_text(
            &conflict_path,
            "mine\n",
            TextEncoding::Utf8,
            false,
            &baseline.sha256,
            false,
        )
        .await
        .expect_err("a changed file must be refused without force");
    assert!(
        matches!(error, CoreError::SftpConflict),
        "expected CoreError::SftpConflict, got {error:?}"
    );
    assert_eq!(
        sftp.read_text(&conflict_path, MAX_TEXT_BYTES)
            .await
            .expect("conflict file should survive")
            .content,
        "external\n",
        "a refused save must not touch the current file"
    );

    sftp.write_text(
        &conflict_path,
        "forced\n",
        TextEncoding::Utf8,
        false,
        &baseline.sha256,
        true,
    )
    .await
    .expect("force must overwrite after the frontend confirmed");
    assert_eq!(
        sftp.read_text(&conflict_path, MAX_TEXT_BYTES)
            .await
            .expect("forced file should be readable")
            .content,
        "forced\n"
    );

    // A file deleted while it was open is also a conflict; force recreates it.
    let removed_path = join_remote(&base, "removed.txt").expect("removed path");
    sftp.create_file(&removed_path)
        .await
        .expect("create file to remove");
    sftp.write_text(
        &removed_path,
        "here\n",
        TextEncoding::Utf8,
        false,
        &sha256(b""),
        false,
    )
    .await
    .expect("seed removable file");
    let removed_baseline = sftp
        .read_text(&removed_path, MAX_TEXT_BYTES)
        .await
        .expect("open removable file");
    let remove = format!("rm -f -- '{}'", removed_path);
    client.exec(&remove).await.expect("external delete");

    let error = sftp
        .write_text(
            &removed_path,
            "recreated\n",
            TextEncoding::Utf8,
            false,
            &removed_baseline.sha256,
            false,
        )
        .await
        .expect_err("a deleted file must be a conflict");
    assert!(matches!(error, CoreError::SftpConflict), "{error:?}");

    sftp.write_text(
        &removed_path,
        "recreated\n",
        TextEncoding::Utf8,
        false,
        &removed_baseline.sha256,
        true,
    )
    .await
    .expect("force must recreate a deleted file");
    assert_eq!(
        sftp.read_text(&removed_path, MAX_TEXT_BYTES)
            .await
            .expect("recreated file should be readable")
            .content,
        "recreated\n"
    );

    // A path that became a directory must never be replaced by a file.
    let dir_target = join_remote(&base, "became-dir").expect("directory path");
    let setup_dir = format!("mkdir -p '{dir_target}' && printf 'keep' > '{dir_target}/keep.txt'");
    client
        .exec(&setup_dir)
        .await
        .expect("directory fixture should be created");
    let error = sftp
        .write_text(
            &dir_target,
            "not a directory\n",
            TextEncoding::Utf8,
            false,
            &sha256(b""),
            true,
        )
        .await
        .expect_err("a directory must not be replaced");
    assert!(matches!(error, CoreError::Sftp(_)), "{error:?}");
    assert!(
        matches!(
            sftp.stat(&dir_target)
                .await
                .expect("directory must survive")
                .kind,
            RemoteEntryKind::Dir
        ),
        "the directory must still be a directory"
    );
    assert_eq!(
        sftp.read_text(
            &join_remote(&dir_target, "keep.txt").expect("kept file path"),
            MAX_TEXT_BYTES
        )
        .await
        .expect("directory content must survive")
        .content,
        "keep"
    );

    let listing = sftp
        .list_dir(&base)
        .await
        .expect("final listing should succeed");
    assert!(
        listing
            .entries
            .iter()
            .all(|entry| !entry.name.starts_with(".quickShell-")),
        "saves must clean up temporary and backup files: {listing:?}"
    );

    let _ = client.exec(&cleanup).await;
}

#[tokio::test]
#[ignore = "requires a disposable SSH server and QS_TEST_SSH_* env vars"]
async fn sftp_text_in_place_fallback_preserves_mode() {
    let dir = tempfile::tempdir().unwrap();
    let config = password_config(&env("QS_TEST_SSH_PASSWORD"));

    let mut client = SshClient::connect(&config, known_hosts(&dir))
        .await
        .expect("password login should succeed");
    let sftp = client.open_sftp().await.expect("sftp should open");

    let home = sftp
        .canonicalize(".")
        .await
        .expect("canonicalize . should succeed");
    let base = join_remote(
        &home,
        &format!("quickshell-sftp-inplace-{}", std::process::id()),
    )
    .expect("test directory name should be valid");
    let cleanup = format!("rm -rf -- '{}'", base);

    client
        .exec(&cleanup)
        .await
        .expect("pre-test cleanup should succeed");
    sftp.create_dir(&base)
        .await
        .expect("create base should succeed");

    let path = join_remote(&base, "script.sh").expect("file path");
    sftp.create_file(&path).await.expect("create file");
    sftp.chmod(&path, 0o640).await.expect("chmod file");

    let baseline = sftp
        .read_text(&path, MAX_TEXT_BYTES)
        .await
        .expect("open empty file");
    assert_eq!(baseline.content, "");

    // A read-only directory cannot host a temporary sibling, so the save must
    // fall back to truncating the still-writable file in place.
    client
        .exec(&format!("chmod 0555 '{}'", base))
        .await
        .expect("directory should become read-only");

    // Prove the directory really refuses new siblings, otherwise the save
    // below would exercise the atomic path instead of the fallback.
    let probe = join_remote(&base, ".probe").expect("probe path");
    assert!(
        sftp.create_file(&probe).await.is_err(),
        "the read-only directory must reject a new sibling"
    );

    let save = sftp
        .write_text(
            &path,
            "#!/bin/sh\necho inplace\n",
            TextEncoding::Utf8,
            false,
            &baseline.sha256,
            false,
        )
        .await;

    // Restore directory permissions even when the save failed, otherwise the
    // cleanup below cannot remove the directory.
    client
        .exec(&format!("chmod 0755 '{}'", base))
        .await
        .expect("directory permissions should be restored");

    save.expect("in-place save should succeed for a writable file");

    let meta = sftp.stat(&path).await.expect("stat after in-place save");
    assert_eq!(
        meta.mode,
        Some(0o640),
        "truncating in place must keep the existing mode"
    );
    assert_eq!(
        sftp.read_text(&path, MAX_TEXT_BYTES)
            .await
            .expect("reread in-place save")
            .content,
        "#!/bin/sh\necho inplace\n"
    );

    let listing = sftp
        .list_dir(&base)
        .await
        .expect("final listing should succeed");
    assert!(
        listing
            .entries
            .iter()
            .all(|entry| !entry.name.starts_with(".quickShell-")),
        "the in-place fallback must not leave temporary files: {listing:?}"
    );

    let _ = client.exec(&cleanup).await;
}

fn sha256(bytes: &[u8]) -> [u8; 32] {
    use sha2::{Digest, Sha256};

    let digest = Sha256::digest(bytes);
    let mut hash = [0u8; 32];
    hash.copy_from_slice(&digest);
    hash
}

#[tokio::test]
#[ignore = "requires a disposable SSH server and QS_TEST_SSH_* env vars"]
async fn terminal_streams_and_resizes() {
    let dir = tempfile::tempdir().unwrap();
    let config = password_config(&env("QS_TEST_SSH_PASSWORD"));

    // The client stays alive for the whole test: the terminal only owns
    // channel halves, so dropping the client would close the terminal.
    let client = SshClient::connect(&config, known_hosts(&dir))
        .await
        .expect("password login should succeed");
    let session = client
        .open_terminal(80, 24)
        .await
        .expect("terminal should open");
    let (mut reader, writer) = session.split();

    // The echoed command contains `terminal-%s`, so only printf's output can
    // satisfy the `terminal-ok` needle.
    writer
        .write(b"printf 'terminal-%s\\n' ok\r".to_vec())
        .await
        .expect("terminal write should succeed");
    let output = read_terminal_until(&mut reader, b"terminal-ok").await;
    assert!(
        output
            .windows(b"terminal-ok".len())
            .any(|w| w == b"terminal-ok"),
        "unexpected terminal output: {:?}",
        String::from_utf8_lossy(&output)
    );

    writer
        .resize(100, 40)
        .await
        .expect("terminal resize should succeed");
    writer
        .write(b"stty size\r".to_vec())
        .await
        .expect("terminal write should succeed");
    let output = read_terminal_until(&mut reader, b"40 100").await;
    assert!(
        output.windows(b"40 100".len()).any(|w| w == b"40 100"),
        "resize was not applied: {:?}",
        String::from_utf8_lossy(&output)
    );

    writer.close().await.expect("terminal close should succeed");
    writer
        .close()
        .await
        .expect("repeated terminal close should be a no-op");

    let closed = tokio::time::timeout(std::time::Duration::from_secs(15), async {
        loop {
            let next = reader
                .next_output()
                .await
                .expect("terminal read should succeed");
            if next.is_none() {
                return;
            }
        }
    })
    .await;
    assert!(closed.is_ok(), "terminal should end after close");

    drop(client);
}

#[tokio::test]
#[ignore = "requires a disposable SSH server and QS_TEST_SSH_* env vars"]
async fn command_reader_streams_stdout() {
    let dir = tempfile::tempdir().unwrap();
    let config = password_config(&env("QS_TEST_SSH_PASSWORD"));
    let client = SshClient::connect(&config, known_hosts(&dir))
        .await
        .expect("password login should succeed");
    let mut reader = client
        .start_command("printf 'one\\ntwo\\n'")
        .await
        .expect("command should start");

    let mut stdout = Vec::new();
    let mut exit = None;
    while let Some(output) = reader
        .next_output()
        .await
        .expect("command output should succeed")
    {
        match output {
            CommandOutput::Data(data) => stdout.extend_from_slice(&data),
            CommandOutput::Stderr(_) => {}
            CommandOutput::ExitStatus(status) => exit = Some(status),
        }
    }

    let text = String::from_utf8_lossy(&stdout);
    assert!(text.contains("one"), "unexpected stdout: {text:?}");
    assert!(text.contains("two"), "unexpected stdout: {text:?}");
    assert_eq!(exit, Some(0));
}

async fn read_watch_path(
    watch: &mut quickshell_core::CommandReader,
    parser: &mut CwdParser,
    predicate: impl Fn(&str) -> bool,
) -> String {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        let remaining = deadline.saturating_duration_since(std::time::Instant::now());
        let next = tokio::time::timeout(remaining, watch.next_output())
            .await
            .expect("cwd watch should produce output before timeout")
            .expect("cwd watch read");
        match next {
            Some(CommandOutput::Data(chunk)) => {
                for path in parser.push(&chunk) {
                    if predicate(&path) {
                        return path;
                    }
                }
            }
            Some(CommandOutput::Stderr(_)) => {}
            Some(CommandOutput::ExitStatus(status)) => {
                panic!("cwd watch exited early: {status}");
            }
            None => panic!("cwd watch closed early"),
        }
    }
}

#[tokio::test]
#[ignore = "requires a disposable SSH server and QS_TEST_SSH_* env vars"]
async fn terminal_cwd_watch_tracks_shell_changes() {
    let dir = tempfile::tempdir().unwrap();
    let config = password_config(&env("QS_TEST_SSH_PASSWORD"));
    let client = SshClient::connect(&config, known_hosts(&dir))
        .await
        .expect("password login should succeed");
    let session = client
        .open_terminal(80, 24)
        .await
        .expect("terminal should open");
    let (_reader, writer) = session.split();
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;

    let mut watch = client
        .start_command(CWD_WATCH_COMMAND)
        .await
        .expect("cwd watch should start");
    let mut parser = CwdParser::default();
    let initial = read_watch_path(&mut watch, &mut parser, |path| path.starts_with('/')).await;
    assert!(
        initial.starts_with('/'),
        "initial cwd should be absolute: {initial:?}"
    );

    writer
        .write(b"cd /tmp\r".to_vec())
        .await
        .expect("terminal write should succeed");
    let changed = read_watch_path(&mut watch, &mut parser, |path| path == "/tmp").await;
    assert_eq!(changed, "/tmp");
}
