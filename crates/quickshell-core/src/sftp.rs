use crate::ssh::SshClient;
use crate::CoreError;
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::FileType;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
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
}

impl SshClient {
    pub async fn list_dir(&mut self, path: &str) -> Result<Vec<RemoteEntry>, CoreError> {
        let channel = self.open_session().await?;
        channel.request_subsystem(true, "sftp").await?;
        let sftp = SftpSession::new(channel.into_stream()).await?;

        let read_dir = sftp.read_dir(path).await?;
        let mut entries: Vec<RemoteEntry> = read_dir
            .map(|entry| {
                let kind = match entry.file_type() {
                    FileType::File => RemoteEntryKind::File,
                    FileType::Dir => RemoteEntryKind::Dir,
                    FileType::Symlink => RemoteEntryKind::Symlink,
                    FileType::Other => RemoteEntryKind::Other,
                };

                RemoteEntry {
                    name: entry.file_name(),
                    path: entry.path(),
                    kind,
                    size: entry.metadata().len(),
                }
            })
            .collect();

        entries.sort_by(|left, right| left.name.cmp(&right.name));
        sftp.close().await?;

        Ok(entries)
    }
}
