//! Cancellable single-file SFTP transfers.
//!
//! Uploads and downloads are streamed in 64KB chunks. Both directions write to
//! a temporary sibling first and only rename to the final path once every chunk
//! has been transferred, so a cancelled or failed transfer never leaves a
//! partial final file behind.

use crate::sftp::{random_suffix, temp_sibling, SftpClient};
use crate::CoreError;
use russh_sftp::protocol::OpenFlags;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// Size of every transfer chunk.
pub const TRANSFER_CHUNK_SIZE: usize = 64 * 1024;

/// Progress callback: `(transferred_bytes, total_bytes)`.
///
/// Called once with `(0, total)` before the first chunk and once after every
/// written chunk.
pub type ProgressFn = Arc<dyn Fn(u64, u64) + Send + Sync>;

/// State shared by clones of one cancellation token plus any linked tokens.
#[derive(Debug, Default)]
struct CancelState {
    cancelled: AtomicBool,
    /// Cancellation propagates from any linked token (task cancel OR file
    /// cancel). Links are immutable after construction.
    sources: Vec<TransferCancel>,
}

/// A shared cancellation flag for in-flight transfers.
///
/// Clones share the same flag, so cancelling any clone stops the transfer.
/// `any_of` links several tokens: cancelling or already-cancelling any source
/// cancels the combined token, which is what the transfer worker passes to the
/// core when both task-level and file-level cancellation must stop it.
#[derive(Debug, Clone, Default)]
pub struct TransferCancel(Arc<CancelState>);

impl TransferCancel {
    pub fn new() -> Self {
        Self::default()
    }

    /// Requests cancellation. A transfer checks this flag before starting and
    /// before every chunk.
    pub fn cancel(&self) {
        self.0.cancelled.store(true, Ordering::SeqCst);
    }

    pub fn is_cancelled(&self) -> bool {
        self.0.cancelled.load(Ordering::SeqCst)
            || self.0.sources.iter().any(TransferCancel::is_cancelled)
    }

    /// Builds a token that is cancelled when any source token is cancelled.
    pub fn any_of(sources: impl IntoIterator<Item = TransferCancel>) -> Self {
        TransferCancel(Arc::new(CancelState {
            cancelled: AtomicBool::new(false),
            sources: sources.into_iter().collect(),
        }))
    }
}

impl SftpClient {
    /// Uploads a local file to the new remote path `remote`.
    ///
    /// The content is written to a temporary sibling of `remote` and renamed
    /// into place on success. `remote` must not exist yet: SFTP rename does not
    /// replace an existing file, and the service layer skips conflicting
    /// uploads during preflight. On cancel or failure the temporary file is
    /// removed and no partial target is left behind.
    pub async fn upload_file(
        &self,
        local: &Path,
        remote: &str,
        cancel: &TransferCancel,
        progress: ProgressFn,
    ) -> Result<(), CoreError> {
        if cancel.is_cancelled() {
            return Err(CoreError::SftpCancelled);
        }

        let temp = temp_sibling(remote);
        if let Err(error) = self.upload_chunks(local, &temp, cancel, progress).await {
            let _ = self.session().remove_file(&temp).await;
            return Err(error);
        }

        if cancel.is_cancelled() {
            let _ = self.session().remove_file(&temp).await;
            return Err(CoreError::SftpCancelled);
        }

        if let Err(error) = self.session().rename(&temp, remote).await {
            let _ = self.session().remove_file(&temp).await;
            return Err(error.into());
        }
        Ok(())
    }

    /// Downloads `remote` to `local`.
    ///
    /// The content is written to a `.quickShell-part-*` sibling and installed
    /// with a rename on success. With `overwrite`, an existing local file is
    /// replaced by the completed download (single-file Save-As); without it,
    /// a file that appeared before installation is reported as
    /// [`CoreError::SftpLocalExists`] instead of being overwritten. On cancel
    /// or failure the temporary file is removed and this call never publishes
    /// a partial result at `local`.
    pub async fn download_file(
        &self,
        remote: &str,
        local: &Path,
        cancel: &TransferCancel,
        progress: ProgressFn,
        overwrite: bool,
    ) -> Result<(), CoreError> {
        if cancel.is_cancelled() {
            return Err(CoreError::SftpCancelled);
        }

        let temp = local_temp_path(local);
        if let Err(error) = self.download_chunks(remote, &temp, cancel, progress).await {
            let _ = tokio::fs::remove_file(&temp).await;
            return Err(error);
        }

        if cancel.is_cancelled() {
            let _ = tokio::fs::remove_file(&temp).await;
            return Err(CoreError::SftpCancelled);
        }

        let installed = if overwrite {
            replace_local_file(&temp, local).await
        } else {
            install_local_file_no_replace(&temp, local).await
        };
        if let Err(error) = installed {
            let _ = tokio::fs::remove_file(&temp).await;
            return Err(error);
        }
        Ok(())
    }

    async fn upload_chunks(
        &self,
        local: &Path,
        remote_temp: &str,
        cancel: &TransferCancel,
        progress: ProgressFn,
    ) -> Result<(), CoreError> {
        let mut source = tokio::fs::File::open(local).await?;
        let total = source.metadata().await?.len();
        progress(0, total);

        let mut target = self
            .session()
            .open_with_flags(
                remote_temp,
                OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE,
            )
            .await?;

        let mut buffer = vec![0u8; TRANSFER_CHUNK_SIZE];
        let mut transferred = 0u64;
        let mut cancelled = false;

        loop {
            if cancel.is_cancelled() {
                cancelled = true;
                break;
            }

            let read = source.read(&mut buffer).await?;
            if read == 0 {
                break;
            }

            target.write_all(&buffer[..read]).await?;
            transferred += read as u64;
            progress(transferred, total);
        }

        if cancelled {
            let _ = target.close().await;
            return Err(CoreError::SftpCancelled);
        }

        if let Err(error) = ensure_complete(transferred, total) {
            let _ = target.close().await;
            return Err(error);
        }

        // Waits for all pending write acknowledgements before the rename.
        target.close().await?;
        Ok(())
    }

    async fn download_chunks(
        &self,
        remote: &str,
        local_temp: &Path,
        cancel: &TransferCancel,
        progress: ProgressFn,
    ) -> Result<(), CoreError> {
        let mut source = self.session().open(remote).await?;
        let total = source.metadata().await?.len();
        progress(0, total);

        let mut target = tokio::fs::File::create(local_temp).await?;
        let mut buffer = vec![0u8; TRANSFER_CHUNK_SIZE];
        let mut transferred = 0u64;
        let mut cancelled = false;

        loop {
            if cancel.is_cancelled() {
                cancelled = true;
                break;
            }

            let read = source.read(&mut buffer).await?;
            if read == 0 {
                break;
            }

            target.write_all(&buffer[..read]).await?;
            transferred += read as u64;
            progress(transferred, total);
        }

        target.flush().await?;
        // Close the local handle before the caller removes/renames the temp
        // file: Windows cannot delete an open file.
        drop(target);

        if cancelled {
            return Err(CoreError::SftpCancelled);
        }
        ensure_complete(transferred, total)?;
        Ok(())
    }
}

/// Rejects transfers that stopped before or ran past the announced size.
///
/// A source that shrinks mid-transfer would otherwise be renamed into place as
/// a silently truncated file.
fn ensure_complete(transferred: u64, total: u64) -> Result<(), CoreError> {
    if total > 0 && transferred != total {
        return Err(CoreError::Io(std::io::Error::new(
            std::io::ErrorKind::UnexpectedEof,
            format!("传输不完整：已传 {transferred} / {total} 字节"),
        )));
    }
    Ok(())
}

/// Renames `temp` over `target`, replacing an existing file when supported.
///
/// A direct rename is attempted first: it atomically replaces existing files on
/// POSIX and Windows. Only filesystems that refuse that fall back to removing
/// the target and renaming again, so the previous file is never deleted before
/// the direct rename is known to be impossible.
async fn replace_local_file(temp: &Path, target: &Path) -> Result<(), CoreError> {
    match tokio::fs::rename(temp, target).await {
        Ok(()) => Ok(()),
        Err(first_error) => {
            // Only filesystems that refuse to replace an existing file reach
            // this point. Removing the target is itself destructive, so only
            // do it when the source and the target are both confirmed present;
            // otherwise report the rename error with the target untouched.
            let temp_exists = tokio::fs::try_exists(temp).await.unwrap_or(false);
            let target_exists = tokio::fs::try_exists(target).await.unwrap_or(false);
            if !temp_exists || !target_exists {
                return Err(first_error.into());
            }

            match tokio::fs::remove_file(target).await {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => return Err(first_error.into()),
            }

            tokio::fs::rename(temp, target).await?;
            Ok(())
        }
    }
}

/// Installs `temp` at `target` without replacing an existing file.
///
/// A hard link is atomic and fails with `AlreadyExists` when `target` exists;
/// the temporary name is then removed. Filesystems without hard-link support
/// fall back to atomically claiming the name with `create_new` before the
/// rename, so a concurrent file is still never overwritten. The fallback also
/// covers filesystems that reject hard links with `PermissionDenied` or
/// `InvalidInput` (vfat/exFAT, some Windows volumes) rather than `Unsupported`.
async fn install_local_file_no_replace(temp: &Path, target: &Path) -> Result<(), CoreError> {
    let source = temp.to_path_buf();
    let destination = target.to_path_buf();
    let linked = tokio::task::spawn_blocking(move || std::fs::hard_link(&source, &destination))
        .await
        .map_err(|error| {
            CoreError::Io(std::io::Error::other(format!("本地文件安装失败：{error}")))
        })?;

    match linked {
        Ok(()) => {
            let _ = tokio::fs::remove_file(temp).await;
            Ok(())
        }
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            Err(CoreError::SftpLocalExists(target.to_path_buf()))
        }
        // Any other link failure (unsupported, permissions, invalid argument)
        // must not fail the file: the claimed fallback preserves no-overwrite.
        Err(_) => claim_and_replace(temp, target).await,
    }
}

/// Claims `target` with an empty file, then renames `temp` over the claim.
///
/// If the final install fails, the zero-byte claim is removed so a failed
/// download never leaves a fake empty file behind.
async fn claim_and_replace(temp: &Path, target: &Path) -> Result<(), CoreError> {
    let destination = target.to_path_buf();
    let claimed = tokio::task::spawn_blocking(move || {
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&destination)
            .map(|_| ())
    })
    .await
    .map_err(|error| CoreError::Io(std::io::Error::other(format!("本地文件创建失败：{error}"))))?;

    match claimed {
        Ok(()) => match replace_local_file(temp, target).await {
            Ok(()) => Ok(()),
            Err(error) => {
                let _ = tokio::fs::remove_file(target).await;
                Err(error)
            }
        },
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            Err(CoreError::SftpLocalExists(target.to_path_buf()))
        }
        Err(error) => Err(error.into()),
    }
}

/// Builds the local temporary path used by downloads.
///
/// The file lives next to `local` and is named `.quickShell-part-<suffix>`.
fn local_temp_path(local: &Path) -> PathBuf {
    let name = format!(".quickShell-part-{}", random_suffix());
    match local.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent.join(name),
        _ => PathBuf::from(name),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sftp::temp_sibling;
    use std::path::Path;

    #[test]
    fn temp_sibling_stays_in_the_same_directory() {
        let temp = temp_sibling("/tmp/notes.txt");
        assert_eq!(
            Path::new(&temp).parent(),
            Some(Path::new("/tmp")),
            "temporary sibling must live next to the target: {temp}"
        );
        assert_ne!(temp, "/tmp/notes.txt", "must not overwrite the target");

        let relative = temp_sibling("notes.txt");
        assert!(relative.starts_with(".quickShell-part-"), "{relative}");
        assert_eq!(Path::new(&relative).parent(), Some(Path::new("")));

        let root = temp_sibling("/notes.txt");
        assert!(root.starts_with("/.quickShell-part-"), "{root}");

        let root_dir = temp_sibling("/");
        assert!(
            root_dir.starts_with("/.quickShell-part-"),
            "root parent must stay absolute: {root_dir}"
        );
    }

    #[test]
    fn temp_sibling_uses_a_random_suffix() {
        let first = temp_sibling("/tmp/notes.txt");
        let second = temp_sibling("/tmp/notes.txt");
        assert_ne!(first, second, "temporary names must be unique");
        assert!(
            first.starts_with("/tmp/.quickShell-part-"),
            "temporary names must stay hidden: {first}"
        );
    }

    #[test]
    fn local_temp_path_is_same_directory_and_hidden() {
        let target = Path::new("C:/data/report.txt");
        let temp = local_temp_path(target);
        assert_eq!(temp.parent(), target.parent());
        assert_ne!(temp, target);
        let name = temp.file_name().unwrap().to_string_lossy();
        assert!(name.starts_with(".quickShell-part-"), "{name}");

        let bare = local_temp_path(Path::new("report.txt"));
        assert_eq!(bare.parent(), Some(Path::new("")));
        assert_ne!(bare, Path::new("report.txt"));
    }

    #[test]
    fn transfer_cancel_is_shared_between_clones() {
        let cancel = TransferCancel::new();
        assert!(!cancel.is_cancelled());
        let clone = cancel.clone();
        clone.cancel();
        assert!(cancel.is_cancelled());
    }

    #[test]
    fn combined_cancel_propagates_from_any_source() {
        let task = TransferCancel::new();
        let file = TransferCancel::new();
        let combined = TransferCancel::any_of([task.clone(), file.clone()]);
        assert!(!combined.is_cancelled());

        file.cancel();
        assert!(combined.is_cancelled(), "file cancellation must propagate");
        assert!(!task.is_cancelled());

        let other_task = TransferCancel::new();
        let combined = TransferCancel::any_of([other_task.clone(), TransferCancel::new()]);
        other_task.cancel();
        assert!(combined.is_cancelled(), "task cancellation must propagate");
    }

    #[test]
    fn chunk_size_is_64kb() {
        assert_eq!(TRANSFER_CHUNK_SIZE, 64 * 1024);
    }

    #[tokio::test]
    async fn replace_local_file_overwrites_an_existing_target() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("report.txt");
        let temp = dir.path().join(".quickShell-part-test");
        tokio::fs::write(&target, b"old").await.unwrap();
        tokio::fs::write(&temp, b"new").await.unwrap();

        replace_local_file(&temp, &target)
            .await
            .expect("a direct rename must replace an existing file");

        assert_eq!(tokio::fs::read(&target).await.unwrap(), b"new");
        assert!(!temp.exists(), "the temporary file must be consumed");
    }

    #[tokio::test]
    async fn replace_local_file_keeps_the_target_when_replacement_fails() {
        let dir = tempfile::tempdir().unwrap();
        // A directory at the target path makes both rename and remove_file fail,
        // which is the only deterministic way to exercise the fallback.
        let target = dir.path().join("target-dir");
        tokio::fs::create_dir(&target).await.unwrap();
        tokio::fs::write(target.join("keep.txt"), b"keep")
            .await
            .unwrap();
        let temp = dir.path().join(".quickShell-part-test");
        tokio::fs::write(&temp, b"new").await.unwrap();

        let error = replace_local_file(&temp, &target)
            .await
            .expect_err("replacing a directory must fail");
        assert!(matches!(error, CoreError::Io(_)), "{error:?}");
        assert!(target.is_dir(), "the existing target must survive");
        assert_eq!(
            tokio::fs::read(target.join("keep.txt")).await.unwrap(),
            b"keep",
            "target content must be untouched"
        );

        tokio::fs::remove_file(&temp).await.unwrap();
    }

    #[tokio::test]
    async fn install_no_replace_never_overwrites_an_existing_target() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("report.txt");
        let temp = dir.path().join(".quickShell-part-test");
        tokio::fs::write(&target, b"keep me").await.unwrap();
        tokio::fs::write(&temp, b"new").await.unwrap();

        let error = install_local_file_no_replace(&temp, &target)
            .await
            .expect_err("an existing target must not be replaced");
        assert!(
            matches!(error, CoreError::SftpLocalExists(ref path) if path == &target),
            "{error:?}"
        );
        assert_eq!(tokio::fs::read(&target).await.unwrap(), b"keep me");
        assert!(temp.exists(), "the caller still owns cleanup of the temp");

        tokio::fs::remove_file(&temp).await.unwrap();
    }

    #[tokio::test]
    async fn install_no_replace_installs_when_the_target_is_absent() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("report.txt");
        let temp = dir.path().join(".quickShell-part-test");
        tokio::fs::write(&temp, b"new").await.unwrap();

        install_local_file_no_replace(&temp, &target)
            .await
            .expect("a missing target must be installed");

        assert_eq!(tokio::fs::read(&target).await.unwrap(), b"new");
        assert!(!temp.exists(), "the temporary file must be consumed");
    }

    #[tokio::test]
    async fn claim_fallback_installs_and_consumes_the_temp() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("report.txt");
        let temp = dir.path().join(".quickShell-part-test");
        tokio::fs::write(&temp, b"new").await.unwrap();

        claim_and_replace(&temp, &target)
            .await
            .expect("the claimed fallback must install the file");

        assert_eq!(tokio::fs::read(&target).await.unwrap(), b"new");
        assert!(!temp.exists(), "the temporary file must be consumed");
    }

    #[tokio::test]
    async fn claim_fallback_never_replaces_an_existing_target() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("report.txt");
        let temp = dir.path().join(".quickShell-part-test");
        tokio::fs::write(&target, b"keep me").await.unwrap();
        tokio::fs::write(&temp, b"new").await.unwrap();

        let error = claim_and_replace(&temp, &target)
            .await
            .expect_err("an existing target must not be replaced");
        assert!(
            matches!(error, CoreError::SftpLocalExists(ref path) if path == &target),
            "{error:?}"
        );
        assert_eq!(tokio::fs::read(&target).await.unwrap(), b"keep me");
        assert!(temp.exists(), "the caller still owns cleanup of the temp");

        tokio::fs::remove_file(&temp).await.unwrap();
    }

    #[tokio::test]
    async fn claim_fallback_removes_the_empty_claim_when_install_fails() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("report.txt");
        let missing_temp = dir.path().join(".quickShell-part-missing");

        let error = claim_and_replace(&missing_temp, &target)
            .await
            .expect_err("a missing temporary file must fail");
        assert!(matches!(error, CoreError::Io(_)), "{error:?}");
        assert!(
            !target.exists(),
            "the zero-byte claim must not be left behind"
        );
    }

    #[test]
    fn ensure_complete_accepts_complete_and_empty_transfers() {
        assert!(ensure_complete(0, 0).is_ok());
        assert!(ensure_complete(64, 64).is_ok());
        assert!(ensure_complete(300 * 1024, 300 * 1024).is_ok());
    }

    #[test]
    fn ensure_complete_rejects_short_and_overlong_transfers() {
        for (transferred, total) in [(63u64, 64u64), (65, 64)] {
            let error = ensure_complete(transferred, total)
                .expect_err("a size mismatch must fail the transfer");
            assert!(matches!(error, CoreError::Io(_)), "{error:?}");
        }
    }

    #[tokio::test]
    async fn replace_local_file_never_deletes_the_target_without_a_temp() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("report.txt");
        tokio::fs::write(&target, b"old").await.unwrap();
        let missing_temp = dir.path().join(".quickShell-part-missing");

        let error = replace_local_file(&missing_temp, &target)
            .await
            .expect_err("a missing temporary file must fail");
        assert!(matches!(error, CoreError::Io(_)), "{error:?}");
        assert_eq!(
            tokio::fs::read(&target).await.unwrap(),
            b"old",
            "the target must not be deleted when the temp is missing"
        );
    }
}
