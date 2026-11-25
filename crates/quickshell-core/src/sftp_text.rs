//! UTF-8/GBK text reading, encoding and conflict-safe saving for SFTP files.

use crate::sftp::{temp_sibling, RemoteEntryKind, SftpClient};
use crate::CoreError;
use encoding_rs::GBK;
use russh_sftp::client::error::Error as SftpError;
use russh_sftp::protocol::{OpenFlags, StatusCode};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// Maximum editable text size (2MB).
pub const MAX_TEXT_BYTES: u64 = 2 * 1024 * 1024;

const UTF8_BOM: &[u8] = &[0xEF, 0xBB, 0xBF];
const READ_CHUNK_SIZE: usize = 64 * 1024;

/// Encoding used to read and write a remote text file.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TextEncoding {
    Utf8,
    Gbk,
}

/// A decoded remote text file plus the baseline used to detect conflicts.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TextFile {
    pub content: String,
    pub encoding: TextEncoding,
    /// Whether the original bytes started with a UTF-8 BOM.
    pub had_bom: bool,
    /// Size of the raw file in bytes.
    pub size: u64,
    /// SHA-256 of the raw file bytes, used as the save baseline.
    pub sha256: [u8; 32],
    /// Permission bits (`0o7777`) of the file, when the server reports them.
    pub mode: Option<u32>,
}

/// Decodes raw file bytes as UTF-8 (optionally with a BOM) or, failing that,
/// as GBK/GB18030.
///
/// Files containing NUL bytes are rejected as binary. A UTF-8 BOM is only
/// recognized when the remaining bytes are valid UTF-8; otherwise the whole
/// input is retried as GBK.
///
/// Note the decoder/encoder asymmetry of the `encoding_rs` "GBK" label: it is
/// the Encoding Standard encoding, so decoding accepts GB18030 four-byte
/// sequences, and encoding may emit them for characters outside the legacy
/// GBK repertoire. Such a file stays fully readable here but may be rejected
/// by strict GBK-only tools.
pub fn decode_text(bytes: &[u8]) -> Result<(String, TextEncoding, bool), CoreError> {
    if bytes.contains(&0) {
        return Err(CoreError::SftpBinary);
    }

    if let Some(without_bom) = bytes.strip_prefix(UTF8_BOM) {
        if let Ok(text) = std::str::from_utf8(without_bom) {
            return Ok((text.to_owned(), TextEncoding::Utf8, true));
        }
    } else if let Ok(text) = std::str::from_utf8(bytes) {
        return Ok((text.to_owned(), TextEncoding::Utf8, false));
    }

    let (text, _encoding, had_errors) = GBK.decode(bytes);
    if had_errors {
        return Err(CoreError::SftpEncoding(
            "文件既不是 UTF-8 也不是 GBK".to_owned(),
        ));
    }

    Ok((text.into_owned(), TextEncoding::Gbk, false))
}

/// Encodes `content` for storage.
///
/// A UTF-8 BOM is only written when `had_bom` is set and the encoding is
/// UTF-8. Line endings are never normalized. Characters the GBK/GB18030
/// encoder cannot represent are reported as `CoreError::SftpEncoding` instead
/// of being silently replaced.
///
/// The `GBK` label in `encoding_rs` is the GB18030-compatible Encoding
/// Standard encoding: characters outside the legacy GBK repertoire are written
/// as GB18030 four-byte sequences rather than rejected. This is intentional
/// (the file remains readable) but reduces interoperability with strict GBK
/// consumers, so the UI's encoding choice matters.
pub fn encode_text(
    content: &str,
    encoding: TextEncoding,
    had_bom: bool,
) -> Result<Vec<u8>, CoreError> {
    match encoding {
        TextEncoding::Utf8 => {
            let mut bytes = Vec::with_capacity(content.len() + UTF8_BOM.len());
            if had_bom {
                bytes.extend_from_slice(UTF8_BOM);
            }
            bytes.extend_from_slice(content.as_bytes());
            Ok(bytes)
        }
        TextEncoding::Gbk => {
            let (bytes, _encoding, had_errors) = GBK.encode(content);
            if had_errors {
                return Err(CoreError::SftpEncoding(
                    "内容包含 GBK 无法表示的字符".to_owned(),
                ));
            }
            Ok(bytes.into_owned())
        }
    }
}

/// SHA-256 of raw file bytes.
fn sha256_bytes(bytes: &[u8]) -> [u8; 32] {
    let digest = Sha256::digest(bytes);
    let mut hash = [0u8; 32];
    hash.copy_from_slice(&digest);
    hash
}

/// Returns `true` when the server reported that the requested path is missing.
fn is_no_such_file(error: &SftpError) -> bool {
    matches!(error, SftpError::Status(status) if status.status_code == StatusCode::NoSuchFile)
}

/// Returns `true` only for an explicit permission denial, the single condition
/// that justifies rewriting a file in place instead of through a sibling.
fn is_permission_denied(error: &SftpError) -> bool {
    matches!(error, SftpError::Status(status) if status.status_code == StatusCode::PermissionDenied)
}

/// Rejects encoded content that `read_text` would later refuse to open.
fn ensure_size_within_limit(len: usize) -> Result<(), CoreError> {
    if len as u64 > MAX_TEXT_BYTES {
        Err(CoreError::SftpTooLarge)
    } else {
        Ok(())
    }
}

impl SftpClient {
    /// Reads and decodes a remote text file, rejecting files larger than
    /// `max_bytes`.
    pub async fn read_text(&self, path: &str, max_bytes: u64) -> Result<TextFile, CoreError> {
        let metadata = self.stat(path).await?;
        if metadata.size > max_bytes {
            return Err(CoreError::SftpTooLarge);
        }

        let bytes = self.read_raw(path, max_bytes).await?;
        let size = bytes.len() as u64;
        let sha256 = sha256_bytes(&bytes);
        let (content, encoding, had_bom) = decode_text(&bytes)?;

        Ok(TextFile {
            content,
            encoding,
            had_bom,
            size,
            sha256,
            mode: metadata.mode,
        })
    }

    /// Saves `content` to `path`, refusing to overwrite a file whose SHA-256 no
    /// longer matches `expected_sha256` unless `force` is set.
    ///
    /// The new bytes are written to a temporary sibling, given the original
    /// permission bits, and installed with a rename. OpenSSH's SFTP v3 rename
    /// refuses to replace an existing target, so when that happens the old file
    /// is renamed aside first and restored if installing the new file fails. If
    /// restoring it also fails, the returned
    /// [`CoreError::SftpRestoreFailed`] carries the backup path so the user can
    /// recover the original bytes.
    ///
    /// The baseline is checked once before the temporary file is written and
    /// again immediately before it is installed. SFTP v3 has no atomic
    /// compare-and-swap, so a change made between that final check and the
    /// rename can still be overwritten; minimizing that window is the most the
    /// protocol allows.
    ///
    /// Only when the directory refuses to create the temporary file with
    /// `PermissionDenied` does saving fall back to truncating the target in
    /// place (which keeps its inode and therefore its mode). All other
    /// temporary-file failures are returned without touching the target.
    pub async fn write_text(
        &self,
        path: &str,
        content: &str,
        encoding: TextEncoding,
        had_bom: bool,
        expected_sha256: &[u8; 32],
        force: bool,
    ) -> Result<(), CoreError> {
        let bytes = encode_text(content, encoding, had_bom)?;
        ensure_size_within_limit(bytes.len())?;

        // A missing file is legitimate (the UI may create an empty file and
        // save it right away), but any other stat failure must not be mistaken
        // for "no mode to preserve".
        let mode = match self.stat(path).await {
            Ok(entry) => entry.mode,
            Err(CoreError::Sftp(error)) if is_no_such_file(&error) => None,
            Err(error) => return Err(error),
        };

        self.ensure_baseline(path, expected_sha256, force).await?;
        self.write_bytes_atomic(path, &bytes, mode, expected_sha256, force)
            .await
    }

    /// Reads at most `max_bytes` of a remote file into memory.
    async fn read_raw(&self, path: &str, max_bytes: u64) -> Result<Vec<u8>, CoreError> {
        let mut file = self.session().open(path).await?;
        let mut buffer = vec![0u8; READ_CHUNK_SIZE];
        let mut bytes = Vec::new();

        loop {
            let read = file.read(&mut buffer).await?;
            if read == 0 {
                break;
            }
            bytes.extend_from_slice(&buffer[..read]);
            if bytes.len() as u64 > max_bytes {
                return Err(CoreError::SftpTooLarge);
            }
        }

        Ok(bytes)
    }

    /// Returns `SftpConflict` when the current file no longer matches the
    /// baseline recorded when it was opened. `force` skips the check.
    async fn ensure_baseline(
        &self,
        path: &str,
        expected_sha256: &[u8; 32],
        force: bool,
    ) -> Result<(), CoreError> {
        if force {
            return Ok(());
        }

        let changed = match self.read_raw(path, MAX_TEXT_BYTES).await {
            Ok(current) => sha256_bytes(&current) != *expected_sha256,
            // A file that grew past the editable limit has certainly changed
            // since it was opened.
            Err(CoreError::SftpTooLarge) => true,
            Err(CoreError::Sftp(error)) if is_no_such_file(&error) => true,
            Err(error) => return Err(error),
        };

        if changed {
            Err(CoreError::SftpConflict)
        } else {
            Ok(())
        }
    }

    async fn write_bytes_atomic(
        &self,
        path: &str,
        bytes: &[u8],
        mode: Option<u32>,
        expected_sha256: &[u8; 32],
        force: bool,
    ) -> Result<(), CoreError> {
        let temp = temp_sibling(path);
        let mut file = match self
            .session()
            .open_with_flags(
                &temp,
                OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE,
            )
            .await
        {
            Ok(file) => file,
            // Only a permission problem justifies rewriting the target in
            // place. Failures such as ENOSPC, timeouts or a dropped channel
            // must never truncate the original file.
            Err(error) if is_permission_denied(&error) => {
                return self.write_in_place(path, bytes).await;
            }
            Err(error) => return Err(error.into()),
        };

        if let Err(error) = file.write_all(bytes).await {
            let _ = file.close().await;
            let _ = self.remove_file(&temp).await;
            return Err(error.into());
        }

        if let Err(error) = file.close().await {
            let _ = self.remove_file(&temp).await;
            return Err(error.into());
        }

        // Last-moment conflict check. Anything that changed while the
        // temporary file was written is refused before the target is touched.
        if let Err(error) = self.ensure_baseline(path, expected_sha256, force).await {
            let _ = self.remove_file(&temp).await;
            return Err(error);
        }

        // Apply the original mode to the temporary file before installing it:
        // a chmod failure then leaves the target untouched instead of
        // publishing a file with the wrong permissions.
        if let Some(mode) = mode {
            if let Err(error) = self.chmod(&temp, mode).await {
                let _ = self.remove_file(&temp).await;
                return Err(error);
            }
        }

        if let Err(error) = self.install_temp(&temp, path).await {
            let _ = self.remove_file(&temp).await;
            return Err(error);
        }

        Ok(())
    }

    /// Truncates and rewrites `path` directly. Only used when the directory
    /// refuses a temporary file with `PermissionDenied`; a failure midway can
    /// leave a partially written file. Truncating keeps the inode, so the mode
    /// is preserved without a separate chmod.
    async fn write_in_place(&self, path: &str, bytes: &[u8]) -> Result<(), CoreError> {
        // The same guard as the rename path: never truncate anything that is
        // not a regular file.
        match self.stat(path).await {
            Ok(metadata) if metadata.kind != RemoteEntryKind::File => {
                return Err(CoreError::SftpPath("目标不是普通文件".to_owned()));
            }
            Ok(_) => {}
            // A missing target may be created; other stat errors are real.
            Err(CoreError::Sftp(error)) if is_no_such_file(&error) => {}
            Err(error) => return Err(error),
        }

        let mut file = self
            .session()
            .open_with_flags(
                path,
                OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE,
            )
            .await?;

        if let Err(error) = file.write_all(bytes).await {
            let _ = file.close().await;
            return Err(error.into());
        }
        file.close().await?;

        Ok(())
    }

    /// Installs `temp` at `path`, replacing an existing file.
    ///
    /// The direct rename is tried first. If the server refuses to replace the
    /// target (OpenSSH SFTP v3), the current file is renamed aside, the new
    /// file is installed, and the previous file is restored if that install
    /// fails. A failed restore reports the backup path instead of losing it.
    async fn install_temp(&self, temp: &str, path: &str) -> Result<(), CoreError> {
        match self.rename(temp, path).await {
            Ok(()) => Ok(()),
            Err(direct_error) => {
                // Only a regular file may be moved aside. A path that became a
                // directory or a symlink is reported as-is instead of being
                // replaced.
                match self.stat(path).await {
                    Ok(metadata) if metadata.kind == RemoteEntryKind::File => {}
                    _ => return Err(direct_error),
                }

                let backup = temp_sibling(path);
                self.rename(path, &backup).await?;

                match self.rename(temp, path).await {
                    Ok(()) => {
                        let _ = self.remove_file(&backup).await;
                        Ok(())
                    }
                    Err(error) => {
                        if self.rename(&backup, path).await.is_err() {
                            return Err(CoreError::SftpRestoreFailed { backup });
                        }
                        Err(error)
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decode_text_accepts_plain_utf8() {
        let (text, encoding, had_bom) = decode_text("hello 世界\n".as_bytes()).unwrap();
        assert_eq!(text, "hello 世界\n");
        assert_eq!(encoding, TextEncoding::Utf8);
        assert!(!had_bom);
    }

    #[test]
    fn decode_text_strips_and_records_utf8_bom() {
        let bytes = b"\xEF\xBB\xBFhello\n";
        let (text, encoding, had_bom) = decode_text(bytes).unwrap();
        assert_eq!(text, "hello\n");
        assert_eq!(encoding, TextEncoding::Utf8);
        assert!(had_bom);

        let (empty, encoding, had_bom) = decode_text(b"\xEF\xBB\xBF").unwrap();
        assert_eq!(empty, "");
        assert_eq!(encoding, TextEncoding::Utf8);
        assert!(had_bom);
    }

    #[test]
    fn decode_text_falls_back_to_gbk() {
        // "中文" in GBK; not valid UTF-8.
        let (text, encoding, had_bom) = decode_text(&[0xD6, 0xD0, 0xCE, 0xC4]).unwrap();
        assert_eq!(text, "中文");
        assert_eq!(encoding, TextEncoding::Gbk);
        assert!(!had_bom);
    }

    #[test]
    fn decode_text_rejects_nul_bytes() {
        let error = decode_text(b"hello\0world").expect_err("NUL bytes mean binary");
        assert!(matches!(error, CoreError::SftpBinary), "{error:?}");
    }

    #[test]
    fn decode_text_rejects_bytes_that_are_neither_utf8_nor_gbk() {
        // Lone 0xFF and 0xFE are invalid in both decoders.
        let error = decode_text(&[0xFF, 0xFE, 0xFF]).expect_err("undecodable bytes");
        assert!(matches!(error, CoreError::SftpEncoding(_)), "{error:?}");
    }

    #[test]
    fn encode_text_omits_bom_for_new_content() {
        assert_eq!(
            encode_text("hello\n", TextEncoding::Utf8, false).unwrap(),
            b"hello\n"
        );
    }

    #[test]
    fn encode_text_preserves_existing_bom() {
        assert_eq!(
            encode_text("hello\n", TextEncoding::Utf8, true).unwrap(),
            b"\xEF\xBB\xBFhello\n"
        );
    }

    #[test]
    fn encode_text_preserves_crlf_without_normalizing() {
        let bytes = encode_text("a\r\nb\r\n", TextEncoding::Utf8, false).unwrap();
        assert_eq!(bytes, b"a\r\nb\r\n");

        let bytes = encode_text("a\r\nb\r\n", TextEncoding::Gbk, false).unwrap();
        assert_eq!(bytes, b"a\r\nb\r\n");
    }

    #[test]
    fn gbk_encode_decode_roundtrip() {
        let original = "中文测试\r\n第二行 123\n";
        let bytes = encode_text(original, TextEncoding::Gbk, false).unwrap();
        let (text, encoding, had_bom) = decode_text(&bytes).unwrap();
        assert_eq!(text, original);
        assert_eq!(encoding, TextEncoding::Gbk);
        assert!(!had_bom);
    }

    #[test]
    fn encode_text_reports_unrepresentable_characters() {
        // U+E5E5 is deliberately unmappable in the GB18030 encoder.
        let error = encode_text("\u{E5E5}", TextEncoding::Gbk, false)
            .expect_err("GBK cannot represent U+E5E5");
        assert!(matches!(error, CoreError::SftpEncoding(_)), "{error:?}");
    }

    #[test]
    fn gbk_encoding_never_writes_a_bom() {
        let bytes = encode_text("中文", TextEncoding::Gbk, true).unwrap();
        assert_eq!(
            bytes,
            encode_text("中文", TextEncoding::Gbk, false).unwrap()
        );
        assert!(!bytes.starts_with(b"\xEF\xBB\xBF"));
    }

    #[test]
    fn text_types_serialize_with_lowercase_encoding() {
        assert_eq!(
            serde_json::to_string(&TextEncoding::Utf8).unwrap(),
            "\"utf8\""
        );
        assert_eq!(
            serde_json::to_string(&TextEncoding::Gbk).unwrap(),
            "\"gbk\""
        );
    }

    #[test]
    fn decode_text_accepts_an_empty_file() {
        let (text, encoding, had_bom) = decode_text(b"").unwrap();
        assert_eq!(text, "");
        assert_eq!(encoding, TextEncoding::Utf8);
        assert!(!had_bom);
    }

    #[test]
    fn save_size_limit_matches_the_read_limit() {
        assert!(ensure_size_within_limit(0).is_ok());
        assert!(ensure_size_within_limit(MAX_TEXT_BYTES as usize).is_ok());

        let error = ensure_size_within_limit(MAX_TEXT_BYTES as usize + 1)
            .expect_err("content over the limit must be refused");
        assert!(matches!(error, CoreError::SftpTooLarge), "{error:?}");
    }

    fn status_error(code: StatusCode) -> SftpError {
        SftpError::Status(russh_sftp::protocol::Status {
            id: 1,
            status_code: code,
            error_message: String::new(),
            language_tag: String::new(),
        })
    }

    #[test]
    fn in_place_fallback_is_limited_to_permission_denied() {
        assert!(is_permission_denied(&status_error(
            StatusCode::PermissionDenied
        )));

        for code in [
            StatusCode::Failure,
            StatusCode::NoSuchFile,
            StatusCode::NoConnection,
            StatusCode::ConnectionLost,
        ] {
            assert!(
                !is_permission_denied(&status_error(code)),
                "{code:?} must not trigger an in-place rewrite"
            );
        }
        assert!(!is_permission_denied(&SftpError::Timeout));
    }

    #[test]
    fn restore_failure_names_the_backup_path() {
        let error = CoreError::SftpRestoreFailed {
            backup: "/home/qs/.quickShell-part-abc".to_owned(),
        };
        let message = error.to_string();
        assert!(
            message.contains("/home/qs/.quickShell-part-abc"),
            "the recovery path must be actionable: {message}"
        );
    }
}
