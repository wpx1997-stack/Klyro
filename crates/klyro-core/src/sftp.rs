use crate::ssh::SshClient;
use crate::CoreError;
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::{FileAttributes, FileType, OpenFlags};
use serde::Serialize;
use std::sync::Arc;

/// What a remote directory entry is. Serialized as
/// `file | dir | symlink | other` for the frontend.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum RemoteEntryKind {
    File,
    Dir,
    Symlink,
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteEntry {
    pub name: String,
    pub path: String,
    pub kind: RemoteEntryKind,
    pub size: u64,
    /// Last modification time in seconds since the Unix epoch.
    pub modified: Option<u64>,
    /// Permission bits only (`mode & 0o7777`); Unix file-type bits are not included.
    pub mode: Option<u32>,
}

/// Result of listing one remote directory.
///
/// `russh-sftp` decodes filenames lossily, so names containing U+FFFD are
/// treated as non-UTF-8: they are omitted from `entries` and counted in
/// `hidden_non_utf8` so the UI can warn about them.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct DirListing {
    pub entries: Vec<RemoteEntry>,
    pub hidden_non_utf8: usize,
}

/// A reusable SFTP session opened on an existing SSH connection.
///
/// Cloning is cheap: every clone shares the same underlying session.
#[derive(Clone)]
pub struct SftpClient {
    session: Arc<SftpSession>,
}

impl std::fmt::Debug for SftpClient {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SftpClient").finish_non_exhaustive()
    }
}

/// Outcome of the U+FFFD heuristic used to detect lossily decoded names.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EntryNameClass {
    Utf8,
    NonUtf8,
}

fn classify_entry_name(name: &str) -> EntryNameClass {
    if name.contains('\u{FFFD}') {
        EntryNameClass::NonUtf8
    } else {
        EntryNameClass::Utf8
    }
}

/// Joins a directory and an entry name into an absolute or relative POSIX path.
///
/// Entry names are validated: empty names, `.`, `..`, `/` and NUL are rejected.
pub fn join_remote(parent: &str, name: &str) -> Result<String, CoreError> {
    if name.is_empty() || name == "." || name == ".." || name.contains('/') || name.contains('\0') {
        return Err(CoreError::SftpPath(format!("远端路径名称无效：{name:?}")));
    }

    Ok(entry_path(parent, name))
}

fn entry_path(parent: &str, name: &str) -> String {
    if parent.is_empty() {
        name.to_owned()
    } else if parent.ends_with('/') {
        format!("{parent}{name}")
    } else {
        format!("{parent}/{name}")
    }
}

/// Returns `true` when a remote entry name can be used as a single local file
/// name without escaping the target directory.
///
/// Rejects empty names, `.`, `..`, both path separators, NUL and drive prefixes.
pub fn is_safe_local_name(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name.chars().any(|ch| matches!(ch, '/' | '\\' | '\0' | ':'))
}

/// Builds a temporary sibling path for a remote POSIX `path`.
///
/// The result always lives in the same directory as `path`, differs from it,
/// and ends with a random suffix: `<parent>/.quickShell-part-<suffix>`. This is
/// used for atomic transfers and text saves: write the temporary file first,
/// then rename it over the target.
pub fn temp_sibling(path: &str) -> String {
    let trimmed = path.trim_end_matches('/');
    let parent = if trimmed.is_empty() {
        if path.starts_with('/') {
            "/"
        } else {
            ""
        }
    } else {
        match trimmed.rsplit_once('/') {
            Some((parent, name)) if !name.is_empty() => {
                if parent.is_empty() {
                    "/"
                } else {
                    parent
                }
            }
            _ => "",
        }
    };

    let mut candidate = entry_path(parent, &format!(".quickShell-part-{}", random_suffix()));
    if candidate == path {
        // Astronomically unlikely, but never hand back the target itself.
        candidate = entry_path(parent, &format!(".quickShell-part-{}", random_suffix()));
    }
    candidate
}

/// Returns a random hex suffix used to keep temporary file names unique.
pub(crate) fn random_suffix() -> String {
    use std::collections::hash_map::RandomState;
    use std::hash::{BuildHasher, Hasher};

    let mut hasher = RandomState::new().build_hasher();
    hasher.write_u64(u64::from(std::process::id()));
    format!("{:016x}", hasher.finish())
}

fn remote_name(path: &str) -> String {
    let trimmed = path.trim_end_matches('/');
    match trimmed.rsplit('/').next() {
        Some(name) if !name.is_empty() => name.to_owned(),
        _ => path.to_owned(),
    }
}

fn kind_of(file_type: FileType) -> RemoteEntryKind {
    match file_type {
        FileType::File => RemoteEntryKind::File,
        FileType::Dir => RemoteEntryKind::Dir,
        FileType::Symlink => RemoteEntryKind::Symlink,
        FileType::Other => RemoteEntryKind::Other,
    }
}

fn entry_from_metadata(name: String, path: String, metadata: &FileAttributes) -> RemoteEntry {
    RemoteEntry {
        name,
        path,
        kind: kind_of(metadata.file_type()),
        size: metadata.len(),
        modified: metadata.mtime.map(u64::from),
        mode: metadata.permissions.map(|permissions| permissions & 0o7777),
    }
}

fn sort_entries(entries: &mut [RemoteEntry]) {
    entries.sort_by(|left, right| left.name.cmp(&right.name));
}

impl SftpClient {
    pub(crate) fn new(session: SftpSession) -> Self {
        Self {
            session: Arc::new(session),
        }
    }

    /// Exposes the raw session for transfer helpers.
    pub fn session(&self) -> &SftpSession {
        &self.session
    }

    /// Closes the underlying SFTP channel.
    pub async fn close(&self) -> Result<(), CoreError> {
        self.session.close().await?;
        Ok(())
    }

    pub async fn list_dir(&self, path: &str) -> Result<DirListing, CoreError> {
        let read_dir = self.session.read_dir(path).await?;

        let mut listing = DirListing::default();
        for entry in read_dir {
            let name = entry.file_name();
            if classify_entry_name(&name) == EntryNameClass::NonUtf8 {
                listing.hidden_non_utf8 += 1;
                continue;
            }

            let metadata = entry.metadata();
            let entry_path = entry_path(path, &name);
            listing
                .entries
                .push(entry_from_metadata(name, entry_path, &metadata));
        }

        sort_entries(&mut listing.entries);
        Ok(listing)
    }

    pub async fn stat(&self, path: &str) -> Result<RemoteEntry, CoreError> {
        let metadata = self.session.symlink_metadata(path).await?;
        Ok(entry_from_metadata(
            remote_name(path),
            path.to_owned(),
            &metadata,
        ))
    }

    /// Resolves `path` (including relative paths such as `.`) to an absolute path.
    pub async fn canonicalize(&self, path: &str) -> Result<String, CoreError> {
        Ok(self.session.canonicalize(path).await?)
    }

    pub async fn create_dir(&self, path: &str) -> Result<(), CoreError> {
        self.session.create_dir(path).await?;
        Ok(())
    }

    /// Creates an empty file, failing if the path already exists.
    pub async fn create_file(&self, path: &str) -> Result<(), CoreError> {
        let file = self
            .session
            .open_with_flags(
                path,
                OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE,
            )
            .await?;
        file.close().await?;
        Ok(())
    }

    pub async fn rename(&self, from: &str, to: &str) -> Result<(), CoreError> {
        self.session.rename(from, to).await?;
        Ok(())
    }

    pub async fn remove_file(&self, path: &str) -> Result<(), CoreError> {
        self.session.remove_file(path).await?;
        Ok(())
    }

    pub async fn remove_dir(&self, path: &str) -> Result<(), CoreError> {
        self.session.remove_dir(path).await?;
        Ok(())
    }

    /// Changes Unix permission bits (`0o755`, ...) without touching the file type.
    pub async fn chmod(&self, path: &str, mode: u32) -> Result<(), CoreError> {
        let attributes = FileAttributes {
            permissions: Some(mode & 0o7777),
            ..FileAttributes::default()
        };
        self.session.set_metadata(path, attributes).await?;
        Ok(())
    }
}

impl SshClient {
    /// Opens a reusable SFTP session on this connection.
    pub async fn open_sftp(&self) -> Result<SftpClient, CoreError> {
        let channel = self.open_session().await?;
        channel.request_subsystem(true, "sftp").await?;
        let session = SftpSession::new(channel.into_stream()).await?;
        Ok(SftpClient::new(session))
    }

    /// Lists a remote directory using a short-lived SFTP session.
    pub async fn list_dir(&mut self, path: &str) -> Result<DirListing, CoreError> {
        let sftp = self.open_sftp().await?;
        let listing = sftp.list_dir(path).await?;
        sftp.close().await?;
        Ok(listing)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn join_remote_builds_posix_paths() {
        assert_eq!(join_remote("/tmp", "a b").unwrap(), "/tmp/a b");
        assert_eq!(join_remote("/", "x").unwrap(), "/x");
        assert_eq!(join_remote("/tmp/", "x").unwrap(), "/tmp/x");
        assert_eq!(join_remote("", "x").unwrap(), "x");
    }

    #[test]
    fn join_remote_rejects_unsafe_names() {
        for name in ["", ".", "..", "/", "a/b", "bad\0name"] {
            assert!(
                join_remote("/tmp", name).is_err(),
                "name {name:?} must be rejected"
            );
        }
    }

    #[test]
    fn is_safe_local_name_accepts_plain_names() {
        assert!(is_safe_local_name("a.txt"));
        assert!(is_safe_local_name("正常 文件.txt"));
    }

    #[test]
    fn is_safe_local_name_rejects_traversal_and_separators() {
        for name in [
            "",
            ".",
            "..",
            "../x",
            "/x",
            "a/b",
            "a\\b",
            "bad\0name",
            "C:x",
        ] {
            assert!(!is_safe_local_name(name), "name {name:?} must be rejected");
        }
    }

    #[test]
    fn classify_entry_name_marks_lossy_names() {
        assert_eq!(classify_entry_name("正常.txt"), EntryNameClass::Utf8);
        assert_eq!(
            classify_entry_name("bad\u{FFFD}.txt"),
            EntryNameClass::NonUtf8
        );
    }

    #[test]
    fn remote_name_uses_last_segment() {
        assert_eq!(remote_name("/tmp/a.txt"), "a.txt");
        assert_eq!(remote_name("/tmp/dir/"), "dir");
        assert_eq!(remote_name("/"), "/");
        assert_eq!(remote_name("relative.txt"), "relative.txt");
    }

    fn attributes(permissions: u32, size: u64, mtime: u32) -> FileAttributes {
        FileAttributes {
            permissions: Some(permissions),
            size: Some(size),
            mtime: Some(mtime),
            ..FileAttributes::default()
        }
    }

    #[test]
    fn entry_from_metadata_maps_kind_size_time_and_masked_mode() {
        let file = entry_from_metadata(
            "a.txt".into(),
            "/tmp/a.txt".into(),
            &attributes(0o100_644, 12, 1_700_000_000),
        );
        assert_eq!(file.kind, RemoteEntryKind::File);
        assert_eq!(file.size, 12);
        assert_eq!(file.modified, Some(1_700_000_000));
        assert_eq!(file.mode, Some(0o644), "file-type bits must be masked");

        let dir = entry_from_metadata(
            "docs".into(),
            "/tmp/docs".into(),
            &attributes(0o040_750, 4096, 1_700_000_001),
        );
        assert_eq!(dir.kind, RemoteEntryKind::Dir);
        assert_eq!(dir.mode, Some(0o750));

        let symlink = entry_from_metadata(
            "link".into(),
            "/tmp/link".into(),
            &attributes(0o120_777, 7, 1_700_000_002),
        );
        assert_eq!(symlink.kind, RemoteEntryKind::Symlink);
        assert_eq!(symlink.mode, Some(0o777));

        let unknown = entry_from_metadata(
            "socket".into(),
            "/tmp/socket".into(),
            &FileAttributes::default(),
        );
        assert_eq!(unknown.kind, RemoteEntryKind::Other);
        assert_eq!(unknown.size, 0);
        assert_eq!(unknown.modified, None);
        assert_eq!(unknown.mode, None);
    }

    #[test]
    fn entries_sort_by_name_bytes() {
        let mut entries = ["快速.txt", "alpha.txt", "Zeta.txt", "笔记.md"]
            .into_iter()
            .map(|name| RemoteEntry {
                name: name.to_owned(),
                path: format!("/tmp/{name}"),
                kind: RemoteEntryKind::File,
                size: 0,
                modified: None,
                mode: None,
            })
            .collect::<Vec<_>>();

        sort_entries(&mut entries);

        let names: Vec<&str> = entries.iter().map(|entry| entry.name.as_str()).collect();
        assert_eq!(names, ["Zeta.txt", "alpha.txt", "快速.txt", "笔记.md"]);
    }

    #[test]
    fn dir_listing_defaults_to_empty() {
        let listing = DirListing::default();
        assert!(listing.entries.is_empty());
        assert_eq!(listing.hidden_non_utf8, 0);
    }

    #[test]
    fn remote_entry_kind_serializes_lowercase() {
        assert_eq!(
            serde_json::to_string(&RemoteEntryKind::File).unwrap(),
            "\"file\""
        );
        assert_eq!(
            serde_json::to_string(&RemoteEntryKind::Dir).unwrap(),
            "\"dir\""
        );
        assert_eq!(
            serde_json::to_string(&RemoteEntryKind::Symlink).unwrap(),
            "\"symlink\""
        );
        assert_eq!(
            serde_json::to_string(&RemoteEntryKind::Other).unwrap(),
            "\"other\""
        );
    }

    #[test]
    fn sftp_client_is_send_and_sync() {
        fn assert_send_sync<T: Send + Sync>() {}
        assert_send_sync::<SftpClient>();
    }
}
