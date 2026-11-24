use crate::ssh::SshClient;
use crate::CoreError;
use russh::client::Msg;
use russh::{ChannelMsg, ChannelReadHalf, ChannelWriteHalf};
use std::sync::atomic::{AtomicBool, Ordering};

const MIN_TERMINAL_SIZE: u32 = 2;
const MAX_TERMINAL_SIZE: u32 = 500;
const TERMINAL_NAME: &str = "xterm-256color";

/// Clamps a requested terminal size to the range the PTY layer supports.
pub fn normalize_terminal_size(cols: u32, rows: u32) -> (u32, u32) {
    (
        cols.clamp(MIN_TERMINAL_SIZE, MAX_TERMINAL_SIZE),
        rows.clamp(MIN_TERMINAL_SIZE, MAX_TERMINAL_SIZE),
    )
}

/// One event read from a PTY terminal channel.
///
/// Data is kept as raw bytes; callers decide how to interpret the encoding.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TerminalOutput {
    Data(Vec<u8>),
    ExitStatus(u32),
}

/// A PTY-backed SSH terminal channel.
///
/// It only owns channel halves. The caller must keep the [`SshClient`] that
/// opened it alive; dropping that client closes the terminal channel.
pub struct TerminalSession {
    read: ChannelReadHalf,
    write: ChannelWriteHalf<Msg>,
}

impl TerminalSession {
    /// Splits the session into a reader and a writer so both can be used
    /// concurrently.
    pub fn split(self) -> (TerminalReader, TerminalWriter) {
        (
            TerminalReader { read: self.read },
            TerminalWriter {
                write: self.write,
                closed: AtomicBool::new(false),
            },
        )
    }
}

/// The reading half of a terminal session.
pub struct TerminalReader {
    read: ChannelReadHalf,
}

impl TerminalReader {
    /// Waits for the next terminal output.
    ///
    /// Returns `Ok(None)` once the remote side ends the channel (EOF, close,
    /// or a channel failure).
    pub async fn next_output(&mut self) -> Result<Option<TerminalOutput>, CoreError> {
        while let Some(msg) = self.read.wait().await {
            match msg {
                ChannelMsg::Data { data } => {
                    return Ok(Some(TerminalOutput::Data(data.to_vec())));
                }
                ChannelMsg::ExtendedData { data, .. } => {
                    return Ok(Some(TerminalOutput::Data(data.to_vec())));
                }
                ChannelMsg::ExitStatus { exit_status } => {
                    return Ok(Some(TerminalOutput::ExitStatus(exit_status)));
                }
                ChannelMsg::Eof | ChannelMsg::Close | ChannelMsg::Failure => return Ok(None),
                _ => {}
            }
        }

        Ok(None)
    }
}

/// The writing half of a terminal session.
pub struct TerminalWriter {
    write: ChannelWriteHalf<Msg>,
    closed: AtomicBool,
}

impl TerminalWriter {
    /// Sends raw input bytes to the remote shell.
    pub async fn write(&self, data: Vec<u8>) -> Result<(), CoreError> {
        self.write.data_bytes(data).await?;
        Ok(())
    }

    /// Tells the remote PTY about a new size. The size is clamped to 2–500.
    pub async fn resize(&self, cols: u32, rows: u32) -> Result<(), CoreError> {
        let (cols, rows) = normalize_terminal_size(cols, rows);
        self.write.window_change(cols, rows, 0, 0).await?;
        Ok(())
    }

    /// Closes the channel, first signalling EOF. Repeated calls are no-ops.
    pub async fn close(&self) -> Result<(), CoreError> {
        if self.closed.swap(true, Ordering::SeqCst) {
            return Ok(());
        }

        self.write.eof().await?;
        self.write.close().await?;
        Ok(())
    }
}

impl SshClient {
    /// Opens an interactive PTY shell without consuming the SSH connection.
    ///
    /// The returned session only owns the channel halves, so the same
    /// connection can be reused for other channels (for example SFTP).
    pub async fn open_terminal(&self, cols: u32, rows: u32) -> Result<TerminalSession, CoreError> {
        let (cols, rows) = normalize_terminal_size(cols, rows);
        let channel = self.open_session().await?;
        channel
            .request_pty(true, TERMINAL_NAME, cols, rows, 0, 0, &[])
            .await?;
        channel.request_shell(true).await?;
        let (read, write) = channel.split();

        Ok(TerminalSession { read, write })
    }
}

#[cfg(test)]
mod tests {
    use super::normalize_terminal_size;

    #[test]
    fn terminal_size_is_clamped() {
        assert_eq!(normalize_terminal_size(0, 0), (2, 2));
        assert_eq!(normalize_terminal_size(80, 24), (80, 24));
        assert_eq!(normalize_terminal_size(999, 999), (500, 500));
    }
}
