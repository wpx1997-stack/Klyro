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

/// A shared cancellation flag for in-flight transfers.
///
/// Clones share the same flag, so cancelling any clone stops the transfer.
#[derive(Debug, Clone, Default)]
pub struct TransferCancel(Arc<AtomicBool>);

impl TransferCancel {
    pub fn new() -> Self {
        Self::default()
    }

    /// Requests cancellation. A transfer checks this flag before starting and
    /// before every chunk.
    pub fn cancel(&self) {
        self.0.store(true, Ordering::SeqCst);
    }

    pub fn is_cancelled(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
}

impl SftpClient {
    /// Uploads a local file to `remote`, replacing it only once complete.
    ///
    /// The content is written to a temporary sibling of `remote` and renamed
    /// into place on success. `remote` must not exist yet: the service layer
    /// skips conflicting uploads during preflight. On cancel or failure the
    /// temporary file is removed and no partial target is left behind.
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

        if let Err(error) = self.session().rename(&temp, remote).await {
            let _ = self.session().remove_file(&temp).await;
            return Err(error.into());
        }
        Ok(())
    }

    /// Downloads `remote` to `local`, replacing an existing local file only
    /// once complete.
    ///
    /// The content is written to a `.quickShell-part-*` sibling and renamed
    /// into place on success. On cancel or failure the temporary file is
    /// removed and the previous local file (if any) is left untouched.
    pub async fn download_file(
        &self,
        remote: &str,
        local: &Path,
        cancel: &TransferCancel,
        progress: ProgressFn,
    ) -> Result<(), CoreError> {
        if cancel.is_cancelled() {
            return Err(CoreError::SftpCancelled);
        }

        let temp = local_temp_path(local);
        if let Err(error) = self.download_chunks(remote, &temp, cancel, progress).await {
            let _ = tokio::fs::remove_file(&temp).await;
            return Err(error);
        }

        // A user-confirmed single-file download may overwrite an existing file;
        // remove it first because Windows refuses to rename onto an existing
        // path and POSIX would replace it silently on some filesystems.
        match tokio::fs::remove_file(local).await {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                let _ = tokio::fs::remove_file(&temp).await;
                return Err(error.into());
            }
        }

        if let Err(error) = tokio::fs::rename(&temp, local).await {
            let _ = tokio::fs::remove_file(&temp).await;
            return Err(error.into());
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
        Ok(())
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
    fn chunk_size_is_64kb() {
        assert_eq!(TRANSFER_CHUNK_SIZE, 64 * 1024);
    }
}
