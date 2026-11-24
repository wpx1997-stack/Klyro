use crate::ssh::SshClient;
use crate::CoreError;
use russh::client::Msg;
use russh::{ChannelMsg, ChannelReadHalf, ChannelWriteHalf};
use std::collections::VecDeque;
use std::fmt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tokio::sync::watch;

const MIN_TERMINAL_SIZE: u32 = 2;
const MAX_TERMINAL_SIZE: u32 = 500;
const TERMINAL_NAME: &str = "xterm-256color";
const TERMINAL_HANDSHAKE_REPLIES: u32 = 2;
const TERMINAL_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
/// Bounded wait for `exit-status`/`close` after the server sends EOF.
const EOF_EXIT_GRACE: Duration = Duration::from_secs(2);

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
    pending: VecDeque<TerminalOutput>,
}

impl fmt::Debug for TerminalSession {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TerminalSession").finish_non_exhaustive()
    }
}

impl TerminalSession {
    /// Splits the session into a reader and a writer so both can be used
    /// concurrently.
    pub fn split(self) -> (TerminalReader, TerminalWriter) {
        let (close_tx, close_rx) = watch::channel(false);
        (
            TerminalReader {
                read: self.read,
                pending: self.pending,
                close_rx,
                eof_grace: EofGrace::default(),
            },
            TerminalWriter {
                write: self.write,
                closed: AtomicBool::new(false),
                close_tx,
            },
        )
    }
}

/// The reading half of a terminal session.
pub struct TerminalReader {
    read: ChannelReadHalf,
    pending: VecDeque<TerminalOutput>,
    close_rx: watch::Receiver<bool>,
    eof_grace: EofGrace,
}

/// Absolute deadline for the `exit-status`/`close` that follows EOF.
///
/// This must live on the reader, not in a single `next_output()` call: the
/// production reader polls `next_output()` from a `select!` with an 8 ms
/// ticker, so a local would be reset every time the pending future is
/// cancelled and the grace period would never expire.
#[derive(Debug, Default)]
struct EofGrace {
    deadline: Option<tokio::time::Instant>,
}

impl EofGrace {
    /// Starts the grace period once; repeated EOFs do not extend it.
    fn observe_eof(&mut self, now: tokio::time::Instant) {
        if self.deadline.is_none() {
            self.deadline = Some(now + EOF_EXIT_GRACE);
        }
    }

    fn deadline(&self) -> Option<tokio::time::Instant> {
        self.deadline
    }

    fn is_expired(&self, now: tokio::time::Instant) -> bool {
        matches!(self.deadline, Some(deadline) if now >= deadline)
    }

    fn clear(&mut self) {
        self.deadline = None;
    }
}

impl fmt::Debug for TerminalReader {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TerminalReader").finish_non_exhaustive()
    }
}

impl TerminalReader {
    /// Waits for the next terminal output.
    ///
    /// Returns `Ok(None)` once the remote side closes the channel (close,
    /// failure, or a dropped sender), after the writer closed the terminal
    /// locally, or when an exit status is unavailable after EOF. EOF alone is
    /// not terminal: OpenSSH sends `exit-status` afterwards.
    pub async fn next_output(&mut self) -> Result<Option<TerminalOutput>, CoreError> {
        loop {
            if let Some(output) = self.pending.pop_front() {
                return Ok(Some(output));
            }

            if *self.close_rx.borrow() {
                return Ok(None);
            }

            let now = tokio::time::Instant::now();
            if self.eof_grace.is_expired(now) {
                self.eof_grace.clear();
                return Ok(None);
            }
            let deadline = self.eof_grace.deadline();

            tokio::select! {
                msg = async {
                    match deadline {
                        Some(deadline) => {
                            // Absolute deadline: a cancelled poll (the
                            // production 8 ms ticker) cannot extend it.
                            tokio::time::timeout_at(deadline, self.read.wait()).await
                        }
                        None => Ok(self.read.wait().await),
                    }
                } => {
                    match msg {
                        Err(_) => {
                            self.eof_grace.clear();
                            return Ok(None);
                        }
                        Ok(Some(ChannelMsg::Data { data })) => {
                            return Ok(Some(TerminalOutput::Data(data.to_vec())));
                        }
                        Ok(Some(ChannelMsg::ExtendedData { data, .. })) => {
                            return Ok(Some(TerminalOutput::Data(data.to_vec())));
                        }
                        Ok(Some(ChannelMsg::ExitStatus { exit_status })) => {
                            return Ok(Some(TerminalOutput::ExitStatus(exit_status)));
                        }
                        // OpenSSH sends EOF before `exit-status` and `close`.
                        // Keep reading so a normal shell exit is classified as
                        // `remote_exit` instead of `network`.
                        Ok(Some(ChannelMsg::Eof)) => {
                            self.eof_grace.observe_eof(tokio::time::Instant::now());
                        }
                        Ok(Some(ChannelMsg::Close | ChannelMsg::Failure)) | Ok(None) => {
                            self.eof_grace.clear();
                            return Ok(None);
                        }
                        Ok(Some(_)) => {}
                    }
                }
                _ = self.close_rx.changed() => {
                    // A local close ends the reader even though russh keeps the
                    // channel's sender alive after we send CHANNEL_CLOSE.
                    self.eof_grace.clear();
                    return Ok(None);
                }
            }
        }
    }
}

/// The writing half of a terminal session.
pub struct TerminalWriter {
    write: ChannelWriteHalf<Msg>,
    closed: AtomicBool,
    close_tx: watch::Sender<bool>,
}

impl fmt::Debug for TerminalWriter {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TerminalWriter").finish_non_exhaustive()
    }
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
    ///
    /// EOF is best effort: the close is always attempted so the channel is
    /// released even if the EOF message cannot be sent.
    pub async fn close(&self) -> Result<(), CoreError> {
        if self.closed.load(Ordering::SeqCst) {
            return Ok(());
        }

        let _ = self.write.eof().await;
        self.write.close().await?;

        self.closed.store(true, Ordering::SeqCst);
        let _ = self.close_tx.send(true);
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
        let mut channel = self.open_session().await?;
        channel
            .request_pty(true, TERMINAL_NAME, cols, rows, 0, 0, &[])
            .await?;
        channel.request_shell(true).await?;

        let pending = tokio::time::timeout(TERMINAL_HANDSHAKE_TIMEOUT, async {
            let mut replies = 0;
            let mut pending = VecDeque::new();

            while replies < TERMINAL_HANDSHAKE_REPLIES {
                match channel.wait().await {
                    Some(ChannelMsg::Success) => replies += 1,
                    Some(ChannelMsg::Failure) => {
                        let request = if replies == 0 { "伪终端" } else { "shell" };
                        return Err(CoreError::Terminal(format!("服务器拒绝了{request}请求")));
                    }
                    Some(ChannelMsg::Data { data }) => {
                        pending.push_back(TerminalOutput::Data(data.to_vec()));
                    }
                    Some(ChannelMsg::ExtendedData { data, .. }) => {
                        pending.push_back(TerminalOutput::Data(data.to_vec()));
                    }
                    Some(ChannelMsg::ExitStatus { exit_status }) => {
                        pending.push_back(TerminalOutput::ExitStatus(exit_status));
                    }
                    Some(ChannelMsg::Eof | ChannelMsg::Close) | None => {
                        return Err(CoreError::Terminal("终端在握手完成前关闭".into()));
                    }
                    Some(_) => {}
                }
            }

            Ok(pending)
        })
        .await
        .map_err(|_| CoreError::Terminal("等待终端握手超时".into()))??;

        let (read, write) = channel.split();
        Ok(TerminalSession {
            read,
            write,
            pending,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::{normalize_terminal_size, EofGrace, EOF_EXIT_GRACE};
    use std::time::Duration;

    #[test]
    fn terminal_size_is_clamped() {
        assert_eq!(normalize_terminal_size(0, 0), (2, 2));
        assert_eq!(normalize_terminal_size(80, 24), (80, 24));
        assert_eq!(normalize_terminal_size(999, 999), (500, 500));
    }

    #[test]
    fn eof_grace_deadline_is_stable_across_cancelled_reads() {
        let start = tokio::time::Instant::now();
        let mut grace = EofGrace::default();
        grace.observe_eof(start);
        let deadline = grace.deadline().expect("EOF must start the grace period");
        assert_eq!(deadline, start + EOF_EXIT_GRACE);

        // The production reader polls in 8 ms slices and drops the pending
        // future each tick. Reading the stored deadline repeatedly models
        // those cancellations: the deadline must not move.
        for _ in 0..1000 {
            assert_eq!(grace.deadline(), Some(deadline));
        }

        // A duplicate EOF must not extend the original grace period either.
        grace.observe_eof(start + Duration::from_millis(500));
        assert_eq!(grace.deadline(), Some(deadline));

        assert!(!grace.is_expired(deadline - Duration::from_millis(1)));
        assert!(grace.is_expired(deadline));

        grace.clear();
        assert_eq!(grace.deadline(), None);
        assert!(!grace.is_expired(start));
    }
}
