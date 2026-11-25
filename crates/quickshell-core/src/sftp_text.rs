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
    /// The new bytes are written to a temporary sibling and installed with a
    /// rename. OpenSSH's SFTP v3 rename refuses to replace an existing target,
    /// so when that happens the old file is first renamed aside and restored if
    /// installing the new file fails. The previous file is therefore never
    /// deleted before the replacement is known to be installable. Only when the
    /// directory cannot host a temporary file at all does saving fall back to
    /// truncating and rewriting the file in place.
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
        let mode = self.stat(path).await.ok().and_then(|entry| entry.mode);

        if !force {
            let changed = match self.read_raw(path, MAX_TEXT_BYTES).await {
                Ok(current) => sha256_bytes(&current) != *expected_sha256,
                // A file that grew past the editable limit has certainly
                // changed since it was opened.
                Err(CoreError::SftpTooLarge) => true,
                Err(CoreError::Sftp(error)) if is_no_such_file(&error) => true,
                Err(error) => return Err(error),
            };
            if changed {
                return Err(CoreError::SftpConflict);
            }
        }

        self.write_bytes_atomic(path, &bytes, mode).await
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

    async fn write_bytes_atomic(
        &self,
        path: &str,
        bytes: &[u8],
        mode: Option<u32>,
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
            // The directory cannot host a temporary file (read-only or no
            // write permission). Writing in place is the only way to save; the
            // caller has already verified the SHA-256 baseline.
            Err(_) => return self.write_in_place(path, bytes, mode).await,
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

        if let Err(error) = self.install_temp(&temp, path).await {
            let _ = self.remove_file(&temp).await;
            return Err(error);
        }

        if let Some(mode) = mode {
            self.chmod(path, mode).await?;
        }
        Ok(())
    }

    /// Truncates and rewrites `path` directly. Only used when a temporary file
    /// cannot be created; a failure midway can leave a partially written file.
    async fn write_in_place(
        &self,
        path: &str,
        bytes: &[u8],
        mode: Option<u32>,
    ) -> Result<(), CoreError> {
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

        if let Some(mode) = mode {
            self.chmod(path, mode).await?;
        }
        Ok(())
    }

    /// Installs `temp` at `path`, replacing an existing file.
    ///
    /// The direct rename is tried first. If the server refuses to replace the
    /// target (OpenSSH SFTP v3), the current file is renamed aside, the new
    /// file is installed, and the previous file is restored if that install
    /// fails.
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
                        let _ = self.rename(&backup, path).await;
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
}
