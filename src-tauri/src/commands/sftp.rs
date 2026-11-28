//! SFTP file commands.
//!
//! Every remote path is validated here: absolute, non-empty and free of NUL.
//! The [`SftpManager`] keeps one browsing session per terminal, so these
//! commands reuse the terminal's SSH connection instead of authenticating
//! again.

use quickshell_core::{MAX_TEXT_BYTES, RemoteEntryKind, SftpClient};
use tauri::State;
use tauri::ipc::Channel;

use crate::dto::{
    DirListingDto, RemoteEntryDto, SftpTextFileDto, SftpWriteTextRequest, TransferPlanSummary,
};
use crate::error::CommandError;
use crate::sftp::{TransferEvent, channel_sink};
use crate::state::AppState;

fn path_error(message: &str) -> CommandError {
    CommandError::new("sftp_path", message)
}

/// Rejects remote paths that are empty, contain NUL, or are not absolute.
///
/// The frontend starts from `sftp_canonicalize` output, so absolute paths are
/// the norm; accepting relative ones would silently make an operation depend
/// on the server-side working directory.
pub(crate) fn absolute_remote_path(path: &str) -> Result<&str, CommandError> {
    if path.is_empty() {
        return Err(path_error("远端路径不能为空"));
    }
    if path.contains('\0') {
        return Err(path_error("远端路径不能包含 NUL"));
    }
    if !path.starts_with('/') {
        return Err(path_error("远端路径必须是绝对路径"));
    }
    Ok(path)
}

/// `canonicalize` also resolves the home directory, so `.` is valid here.
fn resolvable_remote_path(path: &str) -> Result<&str, CommandError> {
    if path.is_empty() {
        return Err(path_error("远端路径不能为空"));
    }
    if path.contains('\0') {
        return Err(path_error("远端路径不能包含 NUL"));
    }
    Ok(path)
}

/// Resolves `.` and `..` components lexically and returns a normalized absolute
/// path.
///
/// `/..`, `/.`, `//.` and `/home/qs/../..` all normalize to `/`, so callers
/// that mutate entries must run [`ensure_not_root`] on the result. Because the
/// server never sees a `.` or `..` component, the root check cannot be bypassed
/// with a path alias.
pub(crate) fn normalize_remote_path(path: &str) -> Result<String, CommandError> {
    let path = absolute_remote_path(path)?;

    let mut components: Vec<&str> = Vec::new();
    for component in path.split('/') {
        match component {
            "" | "." => {}
            ".." => {
                components.pop();
            }
            name => components.push(name),
        }
    }

    Ok(format!("/{}", components.join("/")))
}

/// Normalizes a path and refuses the remote root for operations that mutate it.
fn validate_destructive_path(path: &str) -> Result<String, CommandError> {
    let normalized = normalize_remote_path(path)?;
    ensure_not_root(&normalized)?;
    Ok(normalized)
}

/// Refuses `/` (however many slashes) for operations that mutate entries.
fn ensure_not_root(path: &str) -> Result<(), CommandError> {
    if path.chars().all(|ch| ch == '/') {
        return Err(path_error("不能对远端根目录执行此操作"));
    }
    Ok(())
}

/// Refuses a path that resolves to `/` through a symlink.
///
/// The lexical check in [`validate_destructive_path`] covers `.` / `..`; this
/// canonicalization closes the symlink-to-root hole. A canonicalize failure
/// (missing path, permission) is ignored: the real operation reports it with a
/// precise error.
async fn ensure_resolved_path_not_root(
    client: &SftpClient,
    path: &str,
) -> Result<(), CommandError> {
    match client.canonicalize(path).await {
        Ok(canonical) if !canonical.is_empty() && canonical.chars().all(|ch| ch == '/') => {
            Err(path_error("不能对远端根目录执行此操作"))
        }
        _ => Ok(()),
    }
}

/// Removes `path`, recursing into directories when `recursive` is set.
///
/// Traversal uses an explicit stack (no async recursion) and never follows
/// symlinks: a symlink is removed as a link with `remove_file`, so its target
/// is untouched. `/`, `..` aliases of `/` and empty paths are refused before
/// anything is deleted.
pub(crate) async fn remove(
    client: &SftpClient,
    path: &str,
    recursive: bool,
) -> Result<(), CommandError> {
    let path = validate_destructive_path(path)?;
    ensure_resolved_path_not_root(client, &path).await?;

    if !recursive {
        let entry = client.stat(&path).await?;
        if entry.kind == RemoteEntryKind::Dir {
            return Err(path_error("删除目录需要递归选项"));
        }
        client.remove_file(&path).await?;
        return Ok(());
    }

    let mut stack = vec![(path, false)];
    while let Some((current, expanded)) = stack.pop() {
        if expanded {
            client.remove_dir(&current).await?;
            continue;
        }

        let entry = client.stat(&current).await?;
        if entry.kind == RemoteEntryKind::Dir {
            stack.push((current.clone(), true));
            let listing = client.list_dir(&current).await?;
            for child in listing.entries.into_iter().rev() {
                stack.push((child.path, false));
            }
        } else {
            // Files, symlinks and special entries are deleted as entries.
            client.remove_file(&current).await?;
        }
    }
    Ok(())
}

/// Applies `mode & 0o777` to `path`.
///
/// With `recursive`, directories are walked iteratively; symlinks and special
/// files inside the tree are skipped instead of being followed or chmodded.
/// A symlink given as the target itself is refused consistently.
pub(crate) async fn chmod(
    client: &SftpClient,
    path: &str,
    mode: u32,
    recursive: bool,
) -> Result<(), CommandError> {
    let path = validate_destructive_path(path)?;
    ensure_resolved_path_not_root(client, &path).await?;
    let mode = mode & 0o777;

    let root = client.stat(&path).await?;
    if root.kind == RemoteEntryKind::Symlink {
        return Err(path_error("不能修改符号链接的权限"));
    }

    if !recursive {
        client.chmod(&path, mode).await?;
        return Ok(());
    }

    let mut stack = vec![(path, false)];
    while let Some((current, expanded)) = stack.pop() {
        if expanded {
            client.chmod(&current, mode).await?;
            continue;
        }

        let entry = client.stat(&current).await?;
        match entry.kind {
            RemoteEntryKind::Dir => {
                // Children are visited before their directory, so a mode such
                // as 0o000 cannot block the traversal itself.
                stack.push((current.clone(), true));
                let listing = client.list_dir(&current).await?;
                for child in listing.entries.into_iter().rev() {
                    if child.kind != RemoteEntryKind::Symlink {
                        stack.push((child.path, false));
                    }
                }
            }
            RemoteEntryKind::File => client.chmod(&current, mode).await?,
            RemoteEntryKind::Symlink | RemoteEntryKind::Other => {}
        }
    }
    Ok(())
}

fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// Parses the 64-character hex baseline returned by `sftp_read_text`.
fn parse_sha256_hex(value: &str) -> Result<[u8; 32], CommandError> {
    let bytes = value.as_bytes();
    if bytes.len() != 64 {
        return Err(CommandError::new(
            "invalid_input",
            "SHA-256 必须是 64 位十六进制",
        ));
    }

    let mut hash = [0u8; 32];
    let (pairs, _rest) = bytes.as_chunks::<2>();
    for (index, pair) in pairs.iter().enumerate() {
        let high = hex_nibble(pair[0])
            .ok_or_else(|| CommandError::new("invalid_input", "SHA-256 格式无效"))?;
        let low = hex_nibble(pair[1])
            .ok_or_else(|| CommandError::new("invalid_input", "SHA-256 格式无效"))?;
        hash[index] = (high << 4) | low;
    }
    Ok(hash)
}

pub(crate) async fn list(
    state: &AppState,
    terminal_id: &str,
    path: &str,
) -> Result<DirListingDto, CommandError> {
    let path = absolute_remote_path(path)?;
    let client = state.sftp.open(terminal_id).await?;
    Ok(client.list_dir(path).await?.into())
}

pub(crate) async fn stat(
    state: &AppState,
    terminal_id: &str,
    path: &str,
) -> Result<RemoteEntryDto, CommandError> {
    let path = absolute_remote_path(path)?;
    let client = state.sftp.open(terminal_id).await?;
    Ok(client.stat(path).await?.into())
}

pub(crate) async fn canonicalize(
    state: &AppState,
    terminal_id: &str,
    path: &str,
) -> Result<String, CommandError> {
    let path = resolvable_remote_path(path)?;
    let client = state.sftp.open(terminal_id).await?;
    Ok(client.canonicalize(path).await?)
}

pub(crate) async fn read_text(
    state: &AppState,
    terminal_id: &str,
    path: &str,
) -> Result<SftpTextFileDto, CommandError> {
    let path = absolute_remote_path(path)?;
    let client = state.sftp.open(terminal_id).await?;
    Ok(client.read_text(path, MAX_TEXT_BYTES).await?.into())
}

pub(crate) async fn write_text(
    state: &AppState,
    request: &SftpWriteTextRequest,
) -> Result<(), CommandError> {
    let path = absolute_remote_path(&request.path)?;
    let expected = parse_sha256_hex(&request.expected_sha256)?;
    let client = state.sftp.open(&request.terminal_id).await?;
    client
        .write_text(
            path,
            &request.content,
            request.encoding,
            request.had_bom,
            &expected,
            request.force,
        )
        .await?;
    Ok(())
}

/// Lists one remote directory.
#[tauri::command]
pub async fn sftp_list(
    state: State<'_, AppState>,
    terminal_id: String,
    path: String,
) -> Result<DirListingDto, CommandError> {
    list(state.inner(), &terminal_id, &path).await
}

/// Returns metadata for one remote path.
#[tauri::command]
pub async fn sftp_stat(
    state: State<'_, AppState>,
    terminal_id: String,
    path: String,
) -> Result<RemoteEntryDto, CommandError> {
    stat(state.inner(), &terminal_id, &path).await
}

/// Resolves a remote path (including `.`) against the server's home directory.
#[tauri::command]
pub async fn sftp_canonicalize(
    state: State<'_, AppState>,
    terminal_id: String,
    path: String,
) -> Result<String, CommandError> {
    canonicalize(state.inner(), &terminal_id, &path).await
}

/// Creates one remote directory. An existing path is rejected by the server.
#[tauri::command]
pub async fn sftp_mkdir(
    state: State<'_, AppState>,
    terminal_id: String,
    path: String,
) -> Result<(), CommandError> {
    let path = validate_destructive_path(&path)?;
    let client = state.sftp.open(&terminal_id).await?;
    client.create_dir(&path).await?;
    Ok(())
}

/// Creates an empty remote file. An existing path is rejected by the server.
#[tauri::command]
pub async fn sftp_create_file(
    state: State<'_, AppState>,
    terminal_id: String,
    path: String,
) -> Result<(), CommandError> {
    let path = validate_destructive_path(&path)?;
    let client = state.sftp.open(&terminal_id).await?;
    client.create_file(&path).await?;
    Ok(())
}

/// Renames a remote entry inside its directory. An existing target is refused.
#[tauri::command]
pub async fn sftp_rename(
    state: State<'_, AppState>,
    terminal_id: String,
    from: String,
    to: String,
) -> Result<(), CommandError> {
    let from = validate_destructive_path(&from)?;
    let to = validate_destructive_path(&to)?;

    let client = state.sftp.open(&terminal_id).await?;
    // Match the UI rule "target exists → refuse" even on servers whose rename
    // would overwrite. A stat failure other than not-found is left for the
    // rename itself to report.
    if client.stat(&to).await.is_ok() {
        return Err(CommandError::new("sftp_conflict", "目标名称已存在"));
    }
    client.rename(&from, &to).await?;
    Ok(())
}

/// Deletes one remote file or, with `recursive`, a whole directory tree.
#[tauri::command]
pub async fn sftp_remove(
    state: State<'_, AppState>,
    terminal_id: String,
    path: String,
    recursive: bool,
) -> Result<(), CommandError> {
    // Validate before opening a session so bad paths report `sftp_path` even
    // when the terminal is already gone.
    validate_destructive_path(&path)?;
    let client = state.sftp.open(&terminal_id).await?;
    remove(&client, &path, recursive).await
}

/// Changes permission bits (`0o7777` caller value, masked to `0o777`).
#[tauri::command]
pub async fn sftp_chmod(
    state: State<'_, AppState>,
    terminal_id: String,
    path: String,
    mode: u32,
    recursive: bool,
) -> Result<(), CommandError> {
    // See `sftp_remove`: path errors must not depend on a live session.
    validate_destructive_path(&path)?;
    let client = state.sftp.open(&terminal_id).await?;
    chmod(&client, &path, mode, recursive).await
}

/// Reads an editable remote text file (≤2MB) and its save baseline.
#[tauri::command]
pub async fn sftp_read_text(
    state: State<'_, AppState>,
    terminal_id: String,
    path: String,
) -> Result<SftpTextFileDto, CommandError> {
    read_text(state.inner(), &terminal_id, &path).await
}

/// Saves an editable remote text file, checking the SHA-256 baseline first.
#[tauri::command]
pub async fn sftp_write_text(
    state: State<'_, AppState>,
    request: SftpWriteTextRequest,
) -> Result<(), CommandError> {
    write_text(state.inner(), &request).await
}

/// Scans local paths and returns an upload plan summary.
#[tauri::command]
pub async fn sftp_preflight_upload(
    state: State<'_, AppState>,
    terminal_id: String,
    target_dir: String,
    local_paths: Vec<String>,
) -> Result<TransferPlanSummary, CommandError> {
    state
        .sftp
        .preflight_upload(&terminal_id, &target_dir, &local_paths)
        .await
}

/// Starts an upload plan and streams events through `on_event`.
#[tauri::command]
pub async fn sftp_upload(
    state: State<'_, AppState>,
    plan_id: String,
    on_event: Channel<TransferEvent>,
) -> Result<String, CommandError> {
    state.sftp.start(&plan_id, channel_sink(on_event)).await
}

/// Walks a remote path and returns a download plan summary.
#[tauri::command]
pub async fn sftp_preflight_download(
    state: State<'_, AppState>,
    terminal_id: String,
    remote_path: String,
    local_dir: String,
) -> Result<TransferPlanSummary, CommandError> {
    state
        .sftp
        .preflight_download(&terminal_id, &remote_path, &local_dir)
        .await
}

/// Starts a download plan and streams events through `on_event`.
#[tauri::command]
pub async fn sftp_download(
    state: State<'_, AppState>,
    plan_id: String,
    on_event: Channel<TransferEvent>,
) -> Result<String, CommandError> {
    state.sftp.start(&plan_id, channel_sink(on_event)).await
}

/// Cancels one queued or running transfer. Unknown ids are ignored.
#[tauri::command]
pub async fn sftp_cancel_transfer(
    state: State<'_, AppState>,
    task_id: String,
) -> Result<(), CommandError> {
    state.sftp.cancel(&task_id).await;
    Ok(())
}

/// Cancels one file inside a task; the rest of the task continues. Idempotent.
#[tauri::command]
pub async fn sftp_cancel_file(
    state: State<'_, AppState>,
    task_id: String,
    file_id: String,
) -> Result<(), CommandError> {
    state.sftp.cancel_file(&task_id, &file_id).await;
    Ok(())
}

/// Releases a preflight plan without starting it. Idempotent.
#[tauri::command]
pub async fn sftp_discard_plan(
    state: State<'_, AppState>,
    plan_id: String,
) -> Result<(), CommandError> {
    state.sftp.discard_plan(&plan_id).await;
    Ok(())
}

/// Drops the cached browsing session. Idempotent: unknown ids are ignored.
#[tauri::command]
pub async fn sftp_close(
    state: State<'_, AppState>,
    terminal_id: String,
) -> Result<(), CommandError> {
    state.sftp.close(&terminal_id).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        absolute_remote_path, ensure_not_root, normalize_remote_path, parse_sha256_hex,
        resolvable_remote_path, validate_destructive_path,
    };

    #[test]
    fn destructive_paths_normalize_dot_and_dotdot_components() {
        assert_eq!(normalize_remote_path("/").unwrap(), "/");
        assert_eq!(normalize_remote_path("/.").unwrap(), "/");
        assert_eq!(normalize_remote_path("/..").unwrap(), "/");
        assert_eq!(normalize_remote_path("//.").unwrap(), "/");
        assert_eq!(normalize_remote_path("/home/qs/../..").unwrap(), "/");
        assert_eq!(
            normalize_remote_path("/home//qs///./a").unwrap(),
            "/home/qs/a"
        );
        assert_eq!(
            normalize_remote_path("/home/qs/a/../b").unwrap(),
            "/home/qs/b"
        );
        assert_eq!(normalize_remote_path("/../tmp/..").unwrap(), "/");
    }

    #[test]
    fn destructive_paths_reject_root_aliases() {
        for path in ["/", "/.", "/..", "//.", "/home/qs/../..", "/../tmp/.."] {
            assert_eq!(
                validate_destructive_path(path).unwrap_err().code,
                "sftp_path",
                "path {path:?} must be refused as the remote root"
            );
        }

        assert_eq!(
            validate_destructive_path("/home/qs/sub/../a").unwrap(),
            "/home/qs/a"
        );
    }

    #[test]
    fn absolute_paths_reject_empty_nul_and_relative_inputs() {
        for path in ["", "a\0b", "relative/path.txt", "../escape"] {
            let error = absolute_remote_path(path).unwrap_err();
            assert_eq!(error.code, "sftp_path", "path {path:?} must be rejected");
        }

        assert_eq!(
            absolute_remote_path("/home/qs/a.txt").unwrap(),
            "/home/qs/a.txt"
        );
        assert_eq!(absolute_remote_path("/").unwrap(), "/");
    }

    #[test]
    fn canonicalize_rejects_empty_and_nul_but_allows_relative_paths() {
        assert_eq!(resolvable_remote_path(".").unwrap(), ".");
        assert_eq!(resolvable_remote_path("logs").unwrap(), "logs");
        assert_eq!(resolvable_remote_path("/home/qs").unwrap(), "/home/qs");

        for path in ["", "a\0b"] {
            assert_eq!(
                resolvable_remote_path(path).unwrap_err().code,
                "sftp_path",
                "path {path:?} must be rejected"
            );
        }
    }

    #[test]
    fn destructive_operations_refuse_the_root() {
        for path in ["/", "///"] {
            assert_eq!(
                ensure_not_root(path).unwrap_err().code,
                "sftp_path",
                "path {path:?} is the root"
            );
        }

        assert!(ensure_not_root("/home/qs").is_ok());
        assert!(ensure_not_root("//home").is_ok());
    }

    #[test]
    fn sha256_baseline_parses_hex_in_both_cases() {
        let lower = "01".repeat(32);
        assert_eq!(parse_sha256_hex(&lower).unwrap(), [1u8; 32]);

        let upper = "AB".repeat(32);
        assert_eq!(parse_sha256_hex(&upper).unwrap(), [0xAB; 32]);
    }

    #[test]
    fn sha256_baseline_rejects_wrong_length_and_non_hex() {
        for value in ["", "ab", &"ab".repeat(31), &"g".repeat(64)] {
            assert_eq!(
                parse_sha256_hex(value).unwrap_err().code,
                "invalid_input",
                "value {value:?} must be rejected"
            );
        }
    }

    /// Live upload/download plan + queue test against the WSL sshd.
    ///
    /// Ignored by default; override with `QS_TEST_SSH_HOST`,
    /// `QS_TEST_SSH_PORT`, `QS_TEST_SSH_USER`, and `QS_TEST_SSH_PASSWORD`.
    #[tokio::test]
    #[ignore = "requires a live sshd on 127.0.0.1:2222 (qs/qs-test)"]
    async fn live_sftp_upload_download_plans_and_events() {
        use std::sync::{Arc, Mutex};
        use std::time::Duration;

        use quickshell_core::{AuthMethod, ConnectConfig, KnownHosts, SshClient, join_remote};
        use quickshell_store::Store;
        use secrecy::SecretString;
        use tauri::ipc::{Channel, InvokeResponseBody};

        use super::{canonicalize, remove, stat};
        use crate::sftp::{TransferDirection, TransferEvent, channel_sink};
        use crate::state::AppPaths;
        use crate::terminal::{ManagedTerminal, TerminalControl};
        use crate::vault::{CredentialStore, MemoryCredentialStore};

        let host = std::env::var("QS_TEST_SSH_HOST").unwrap_or_else(|_| "127.0.0.1".into());
        let port = std::env::var("QS_TEST_SSH_PORT")
            .ok()
            .and_then(|value| value.parse().ok())
            .unwrap_or(2222);
        let user = std::env::var("QS_TEST_SSH_USER").unwrap_or_else(|_| "qs".into());
        let password = std::env::var("QS_TEST_SSH_PASSWORD").unwrap_or_else(|_| "qs-test".into());

        let dir = tempfile::tempdir().unwrap();
        let state = crate::state::AppState::new(
            Store::open_in_memory().unwrap(),
            Arc::new(MemoryCredentialStore::default()) as Arc<dyn CredentialStore>,
            AppPaths {
                db: dir.path().join("quickshell.db"),
                known_hosts: dir.path().join("known_hosts"),
                app_data: dir.path().to_path_buf(),
                logs: dir.path().join("logs"),
                app_log_dir: dir.path().join("app-logs"),
            },
        );

        let client = SshClient::connect(
            &ConnectConfig {
                host,
                port,
                user,
                auth: AuthMethod::Password {
                    password: SecretString::from(password),
                },
                proxy: None,
                keepalive: None,
            },
            KnownHosts {
                path: state.paths.known_hosts.clone(),
                trust_new: true,
                trusted: Vec::new(),
            },
        )
        .await
        .expect("live sshd should accept the test credentials");
        let (control, _commands) = TerminalControl::channel();
        state
            .terminals
            .insert(
                "t-live".into(),
                ManagedTerminal {
                    client: Arc::new(client),
                    control,
                },
            )
            .await
            .unwrap();

        let home = canonicalize(&state, "t-live", ".").await.unwrap();
        let work =
            join_remote(&home, &format!("quickshell-task5-{}", uuid::Uuid::new_v4())).unwrap();
        let browsing = state.sftp.open("t-live").await.unwrap();
        let _ = remove(&browsing, &work, true).await;
        browsing.create_dir(&work).await.unwrap();

        let source_root = tempfile::tempdir().unwrap();
        let payload = source_root.path().join("payload");
        std::fs::create_dir_all(payload.join("sub")).unwrap();
        std::fs::create_dir_all(payload.join("empty")).unwrap();
        std::fs::write(payload.join("a.txt"), b"abc").unwrap();
        std::fs::write(payload.join("sub").join("b.txt"), b"hello").unwrap();

        let upload = state
            .sftp
            .preflight_upload("t-live", &work, &[payload.to_string_lossy().into_owned()])
            .await
            .unwrap();
        assert_eq!(upload.direction, TransferDirection::Upload);
        assert_eq!(upload.total_files, 2);
        assert_eq!(upload.total_bytes, 8);
        assert!(upload.conflicts.is_empty());

        let (sink, events) = collecting_channel();
        let upload_task = state.sftp.start(&upload.plan_id, sink).await.unwrap();
        let finished = wait_for_terminal_event(&events, &upload_task).await;
        assert!(
            matches!(
                finished,
                TransferEvent::TaskDone {
                    files: 2,
                    skipped: 0,
                    failed: 0,
                    ..
                }
            ),
            "unexpected upload outcome: {finished:?}"
        );

        let remote_payload = join_remote(&work, "payload").unwrap();
        let remote_file = join_remote(&remote_payload, "a.txt").unwrap();
        assert_eq!(stat(&state, "t-live", &remote_file).await.unwrap().size, 3);
        let remote_sub =
            join_remote(&join_remote(&remote_payload, "sub").unwrap(), "b.txt").unwrap();
        assert_eq!(stat(&state, "t-live", &remote_sub).await.unwrap().size, 5);
        let remote_empty = join_remote(&remote_payload, "empty").unwrap();
        assert_eq!(
            stat(&state, "t-live", &remote_empty).await.unwrap().kind,
            quickshell_core::RemoteEntryKind::Dir
        );

        let download_root = tempfile::tempdir().unwrap();
        let download = state
            .sftp
            .preflight_download(
                "t-live",
                &join_remote(&work, "payload").unwrap(),
                &download_root.path().to_string_lossy(),
            )
            .await
            .unwrap();
        assert_eq!(download.direction, TransferDirection::Download);
        assert_eq!(download.total_files, 2);
        assert_eq!(download.total_bytes, 8);
        assert!(download.conflicts.is_empty());

        let (sink, events) = collecting_channel();
        let download_task = state.sftp.start(&download.plan_id, sink).await.unwrap();
        let finished = wait_for_terminal_event(&events, &download_task).await;
        assert!(
            matches!(
                finished,
                TransferEvent::TaskDone {
                    files: 2,
                    skipped: 0,
                    failed: 0,
                    ..
                }
            ),
            "unexpected download outcome: {finished:?}"
        );

        let downloaded = download_root.path().join("payload");
        assert_eq!(std::fs::read(downloaded.join("a.txt")).unwrap(), b"abc");
        assert_eq!(
            std::fs::read(downloaded.join("sub").join("b.txt")).unwrap(),
            b"hello"
        );
        assert!(
            downloaded.join("empty").is_dir(),
            "the empty directory must be created locally"
        );

        // Re-running preflight now reports the uploaded files as conflicts.
        let again = state
            .sftp
            .preflight_upload("t-live", &work, &[payload.to_string_lossy().into_owned()])
            .await
            .unwrap();
        assert_eq!(again.conflicts.len(), 2, "conflicts: {:?}", again.conflicts);

        // --- Remote file where a local directory must merge ----------
        let collision_source = source_root.path().join("collide");
        std::fs::create_dir_all(collision_source.join("blocked")).unwrap();
        std::fs::write(collision_source.join("blocked").join("a.txt"), b"a").unwrap();
        std::fs::write(collision_source.join("ok.txt"), b"ok").unwrap();

        let remote_collide = join_remote(&work, "collide").unwrap();
        let remote_blocked = join_remote(&remote_collide, "blocked").unwrap();
        browsing.create_dir(&remote_collide).await.unwrap();
        browsing.create_file(&remote_blocked).await.unwrap();

        let collision_plan = state
            .sftp
            .preflight_upload(
                "t-live",
                &work,
                &[collision_source.to_string_lossy().into_owned()],
            )
            .await
            .unwrap();
        assert_eq!(
            collision_plan.total_files, 1,
            "the blocked subtree must be removed from the plan"
        );
        assert!(
            collision_plan
                .warnings
                .iter()
                .any(|warning| warning.contains("已被文件占用")),
            "warnings: {:?}",
            collision_plan.warnings
        );
        let (sink, events) = collecting_channel();
        let collision_task = state
            .sftp
            .start(&collision_plan.plan_id, sink)
            .await
            .unwrap();
        let finished = wait_for_terminal_event(&events, &collision_task).await;
        assert!(
            matches!(
                finished,
                TransferEvent::TaskDone {
                    files: 1,
                    skipped: 0,
                    failed: 0,
                    ..
                }
            ),
            "a directory collision must not abort the task: {finished:?}"
        );
        assert_eq!(
            stat(
                &state,
                "t-live",
                &join_remote(&remote_collide, "ok.txt").unwrap()
            )
            .await
            .unwrap()
            .size,
            2
        );

        // --- Start-time revalidation: upload ----------
        let late_source = source_root.path().join("late");
        std::fs::create_dir_all(&late_source).unwrap();
        std::fs::write(late_source.join("keep.txt"), b"keep").unwrap();
        std::fs::write(late_source.join("late.txt"), b"late").unwrap();

        let late_plan = state
            .sftp
            .preflight_upload(
                "t-live",
                &work,
                &[late_source.to_string_lossy().into_owned()],
            )
            .await
            .unwrap();
        assert!(late_plan.conflicts.is_empty());

        // The remote file appears after preflight but before start.
        let remote_late_dir = join_remote(&work, "late").unwrap();
        let remote_late_file = join_remote(&remote_late_dir, "late.txt").unwrap();
        browsing.create_dir(&remote_late_dir).await.unwrap();
        browsing.create_file(&remote_late_file).await.unwrap();

        let (sink, events) = collecting_channel();
        let late_task = state.sftp.start(&late_plan.plan_id, sink).await.unwrap();
        let finished = wait_for_terminal_event(&events, &late_task).await;
        assert!(
            matches!(
                finished,
                TransferEvent::TaskDone {
                    files: 1,
                    skipped: 1,
                    failed: 0,
                    ..
                }
            ),
            "the new remote conflict must be skipped, other files continue: {finished:?}"
        );
        assert!(
            events.lock().unwrap().iter().any(|event| matches!(
                event,
                TransferEvent::FileSkipped { name, .. } if name == "late.txt"
            )),
            "the skipped file must be reported"
        );
        assert_eq!(
            stat(
                &state,
                "t-live",
                &join_remote(&remote_late_dir, "keep.txt").unwrap()
            )
            .await
            .unwrap()
            .size,
            4
        );

        // --- Start-time revalidation: download ----------
        let late_download_root = tempfile::tempdir().unwrap();
        let late_download = state
            .sftp
            .preflight_download(
                "t-live",
                &remote_late_dir,
                &late_download_root.path().to_string_lossy(),
            )
            .await
            .unwrap();
        assert_eq!(late_download.total_files, 2);
        assert!(late_download.conflicts.is_empty());

        // A local file appears after preflight but before start.
        let local_late_root = late_download_root.path().join("late");
        std::fs::create_dir_all(&local_late_root).unwrap();
        std::fs::write(local_late_root.join("late.txt"), b"do-not-touch").unwrap();

        let (sink, events) = collecting_channel();
        let late_task = state
            .sftp
            .start(&late_download.plan_id, sink)
            .await
            .unwrap();
        let finished = wait_for_terminal_event(&events, &late_task).await;
        assert!(
            matches!(
                finished,
                TransferEvent::TaskDone {
                    files: 1,
                    skipped: 1,
                    failed: 0,
                    ..
                }
            ),
            "the new local conflict must be skipped, other files continue: {finished:?}"
        );
        assert_eq!(
            std::fs::read(local_late_root.join("late.txt")).unwrap(),
            b"do-not-touch",
            "a skipped download must not overwrite the local file"
        );
        assert_eq!(
            std::fs::read(local_late_root.join("keep.txt")).unwrap(),
            b"keep"
        );

        let _ = remove(&browsing, &work, true).await;
        assert!(state.sftp.close("t-live").await);

        fn collecting_channel() -> (crate::sftp::EventSink, Arc<Mutex<Vec<TransferEvent>>>) {
            let events = Arc::new(Mutex::new(Vec::new()));
            let sink = Arc::clone(&events);
            let channel = Channel::new(move |body: InvokeResponseBody| {
                if let InvokeResponseBody::Json(json) = body
                    && let Ok(event) = serde_json::from_str::<TransferEvent>(&json)
                {
                    sink.lock().unwrap().push(event);
                }
                Ok(())
            });
            (channel_sink(channel), events)
        }

        async fn wait_for_terminal_event(
            events: &Arc<Mutex<Vec<TransferEvent>>>,
            task_id: &str,
        ) -> TransferEvent {
            for _ in 0..400 {
                {
                    let events = events.lock().unwrap();
                    if let Some(event) = events.iter().find(|event| match event {
                        TransferEvent::TaskDone { task_id: id, .. }
                        | TransferEvent::TaskFailed { task_id: id, .. }
                        | TransferEvent::TaskCancelled { task_id: id } => id == task_id,
                        _ => false,
                    }) {
                        return event.clone();
                    }
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            panic!("transfer {task_id} did not finish in time");
        }
    }

    /// Live smoke test for the file command paths against the WSL sshd from
    /// `tools/test-ssh/README.md`.
    ///
    /// Commands themselves need a Tauri `State`, so this drives the same
    /// `pub(crate)` service functions the command wrappers call. Ignored by
    /// default; override with `QS_TEST_SSH_HOST`, `QS_TEST_SSH_PORT`,
    /// `QS_TEST_SSH_USER`, and `QS_TEST_SSH_PASSWORD`.
    #[tokio::test]
    #[ignore = "requires a live sshd on 127.0.0.1:2222 (qs/qs-test)"]
    async fn live_sftp_commands_list_stat_edit_chmod_and_remove() {
        use std::sync::Arc;

        use quickshell_core::{
            AuthMethod, ConnectConfig, KnownHosts, RemoteEntryKind, SshClient, TextEncoding,
            join_remote,
        };
        use quickshell_store::Store;
        use secrecy::SecretString;

        use super::{canonicalize, chmod, list, read_text, remove, stat, write_text};
        use crate::dto::SftpWriteTextRequest;
        use crate::state::AppPaths;
        use crate::terminal::{ManagedTerminal, TerminalControl};
        use crate::vault::{CredentialStore, MemoryCredentialStore};

        let host = std::env::var("QS_TEST_SSH_HOST").unwrap_or_else(|_| "127.0.0.1".into());
        let port = std::env::var("QS_TEST_SSH_PORT")
            .ok()
            .and_then(|value| value.parse().ok())
            .unwrap_or(2222);
        let user = std::env::var("QS_TEST_SSH_USER").unwrap_or_else(|_| "qs".into());
        let password = std::env::var("QS_TEST_SSH_PASSWORD").unwrap_or_else(|_| "qs-test".into());

        let dir = tempfile::tempdir().unwrap();
        let state = crate::state::AppState::new(
            Store::open_in_memory().unwrap(),
            Arc::new(MemoryCredentialStore::default()) as Arc<dyn CredentialStore>,
            AppPaths {
                db: dir.path().join("quickshell.db"),
                known_hosts: dir.path().join("known_hosts"),
                app_data: dir.path().to_path_buf(),
                logs: dir.path().join("logs"),
                app_log_dir: dir.path().join("app-logs"),
            },
        );

        let client = SshClient::connect(
            &ConnectConfig {
                host,
                port,
                user,
                auth: AuthMethod::Password {
                    password: SecretString::from(password),
                },
                proxy: None,
                keepalive: None,
            },
            KnownHosts {
                path: state.paths.known_hosts.clone(),
                trust_new: true,
                trusted: Vec::new(),
            },
        )
        .await
        .expect("live sshd should accept the test credentials");

        let (control, _commands) = TerminalControl::channel();
        state
            .terminals
            .insert(
                "t-live".into(),
                ManagedTerminal {
                    client: Arc::new(client),
                    control,
                },
            )
            .await
            .unwrap();

        let home = canonicalize(&state, "t-live", ".").await.unwrap();
        assert!(home.starts_with('/'), "home must be absolute: {home}");
        let work =
            join_remote(&home, &format!("quickshell-task4-{}", uuid::Uuid::new_v4())).unwrap();

        let client = state.sftp.open("t-live").await.unwrap();
        let _ = remove(&client, &work, true).await;
        client.create_dir(&work).await.unwrap();
        let sub = join_remote(&work, "sub").unwrap();
        client.create_dir(&sub).await.unwrap();
        let file = join_remote(&work, "hello.txt").unwrap();
        client.create_file(&file).await.unwrap();

        let empty = read_text(&state, "t-live", &file).await.unwrap();
        assert_eq!(empty.content, "");
        assert_eq!(empty.encoding, TextEncoding::Utf8);
        assert_eq!(empty.sha256.len(), 64);

        let request = SftpWriteTextRequest {
            terminal_id: "t-live".into(),
            path: file.clone(),
            content: "hello\n".into(),
            encoding: TextEncoding::Utf8,
            had_bom: false,
            expected_sha256: empty.sha256.clone(),
            force: false,
        };
        write_text(&state, &request).await.unwrap();

        let listing = list(&state, "t-live", &work).await.unwrap();
        let names: Vec<&str> = listing
            .entries
            .iter()
            .map(|entry| entry.name.as_str())
            .collect();
        assert!(names.contains(&"hello.txt"), "listing: {names:?}");
        assert!(names.contains(&"sub"), "listing: {names:?}");

        let metadata = stat(&state, "t-live", &file).await.unwrap();
        assert_eq!(metadata.kind, RemoteEntryKind::File);
        assert_eq!(metadata.size, 6);

        let text = read_text(&state, "t-live", &file).await.unwrap();
        assert_eq!(text.content, "hello\n");
        assert_eq!(text.size, 6);
        assert_ne!(text.sha256, empty.sha256);

        chmod(&client, &work, 0o700, true).await.unwrap();
        assert_eq!(
            stat(&state, "t-live", &sub).await.unwrap().mode,
            Some(0o700)
        );
        assert_eq!(
            stat(&state, "t-live", &file).await.unwrap().mode,
            Some(0o700)
        );

        let error = remove(&client, &work, false).await.unwrap_err();
        assert_eq!(error.code, "sftp_path");
        assert!(
            stat(&state, "t-live", &sub).await.is_ok(),
            "a refused delete must not touch the tree"
        );

        for path in ["/..", "/.", "/home/../.."] {
            assert_eq!(
                remove(&client, path, true).await.unwrap_err().code,
                "sftp_path",
                "removing {path:?} must be refused as the root"
            );
            assert_eq!(
                chmod(&client, path, 0o700, true).await.unwrap_err().code,
                "sftp_path",
                "chmodding {path:?} must be refused as the root"
            );
        }

        remove(&client, &work, true).await.unwrap();
        assert!(
            stat(&state, "t-live", &work).await.is_err(),
            "the tree should be gone"
        );

        assert!(state.sftp.close("t-live").await);
        assert!(!state.sftp.close("t-live").await);
        // Closing tombstones the terminal id; production reconnect binds a fresh
        // terminal UUID instead of resurrecting the closed one.
        let error = list(&state, "t-live", &home).await.unwrap_err();
        assert_eq!(error.code, "not_found");
    }
}
