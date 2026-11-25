use quickshell_core::{
    join_remote, AuthMethod, ConnectConfig, CoreError, KnownHosts, RemoteEntryKind, SshClient,
    TerminalOutput, TerminalReader,
};
use secrecy::SecretString;
use std::path::PathBuf;
use tempfile::TempDir;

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
    }
}

fn known_hosts(dir: &TempDir) -> KnownHosts {
    KnownHosts {
        path: dir.path().join("known_hosts"),
        trust_new: true,
    }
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
