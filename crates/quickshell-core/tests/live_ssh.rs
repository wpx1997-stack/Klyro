use quickshell_core::{
    AuthMethod, ConnectConfig, CoreError, KnownHosts, RemoteEntryKind, SshClient,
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
async fn sftp_lists_root_and_reports_missing_dir() {
    let dir = tempfile::tempdir().unwrap();
    let config = password_config(&env("QS_TEST_SSH_PASSWORD"));

    let mut client = SshClient::connect(&config, known_hosts(&dir))
        .await
        .expect("password login should succeed");

    let entries = client.list_dir("/").await.expect("list / should succeed");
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

    let entries = client
        .list_dir("/tmp/quick shell")
        .await
        .expect("list should handle spaces and UTF-8");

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
