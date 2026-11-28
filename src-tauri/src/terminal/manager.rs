//! Terminal registry: owns each SSH client and its control channel.

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::Mutex as StdMutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use quickshell_core::SshClient;
use tokio::sync::{Mutex, mpsc};

use crate::error::CommandError;
use crate::terminal::TerminalCommand;

/// Control channel capacity. Commands are small and the writer drains them
/// quickly; the bound only keeps a stalled writer from buffering input
/// without limit.
pub const CONTROL_QUEUE_CAPACITY: usize = 64;

/// Output volume and timing for one terminal, used for the close log line.
///
/// The window runs from the first to the last output chunk, so a terminal
/// that sat idle at a prompt reports the throughput of the burst it actually
/// produced instead of averaging over its whole lifetime.
#[derive(Debug, Default)]
pub struct OutputStats {
    bytes: u64,
    first_output: Option<Instant>,
    last_output: Option<Instant>,
}

impl OutputStats {
    /// Records one output chunk observed at `now`.
    pub fn record_at(&mut self, bytes: usize, now: Instant) {
        self.bytes = self.bytes.saturating_add(bytes as u64);
        self.first_output.get_or_insert(now);
        self.last_output = Some(now);
    }

    /// Records one output chunk at the current instant.
    pub fn record(&mut self, bytes: usize) {
        self.record_at(bytes, Instant::now());
    }

    /// Returns `(bytes, duration_ms, avg_kib_s)`.
    ///
    /// A terminal without output, or with a single chunk, reports a zero
    /// duration and zero throughput instead of dividing by zero.
    pub fn summary(&self) -> (u64, u64, u64) {
        let Some(first) = self.first_output else {
            return (0, 0, 0);
        };
        let last = self.last_output.unwrap_or(first);
        let elapsed = last.saturating_duration_since(first);
        let seconds = elapsed.as_secs_f64();
        let avg_kib_s = if seconds > 0.0 {
            (self.bytes as f64 / 1024.0 / seconds).round() as u64
        } else {
            0
        };
        (self.bytes, elapsed.as_millis() as u64, avg_kib_s)
    }
}

/// A live terminal whose SSH connection stays registered until the tab closes.
#[derive(Debug)]
pub struct ManagedTerminal {
    /// Kept alive so the PTY channel outlives the reader/writer tasks. Shared
    /// so SFTP can open sibling channels on the same SSH connection.
    pub client: Arc<SshClient>,
    pub control: TerminalControl,
}

/// Sends control commands to a terminal's writer task.
#[derive(Debug, Clone)]
pub struct TerminalControl {
    tx: mpsc::Sender<TerminalCommand>,
    user_closed: Arc<AtomicBool>,
}

impl TerminalControl {
    pub fn new(tx: mpsc::Sender<TerminalCommand>) -> Self {
        TerminalControl {
            tx,
            user_closed: Arc::new(AtomicBool::new(false)),
        }
    }

    /// Creates a control handle and the receiver owned by the writer task.
    pub fn channel() -> (Self, mpsc::Receiver<TerminalCommand>) {
        let (tx, rx) = mpsc::channel(CONTROL_QUEUE_CAPACITY);
        (TerminalControl::new(tx), rx)
    }

    /// The flag the reader and writer use to tell a user close from a remote
    /// exit or a network failure. Clone it into both tasks.
    pub fn user_closed(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.user_closed)
    }

    /// Marks the terminal as user-closed and asks the writer to close.
    ///
    /// The flag is set before anything can drop the client, so the reader
    /// classifies the end as `user` even if the close command is never
    /// processed. Returns whether the command was queued.
    pub(crate) fn request_close(&self) -> bool {
        self.user_closed.store(true, Ordering::SeqCst);
        self.tx.try_send(TerminalCommand::Close).is_ok()
    }

    /// Queues a command for the writer task.
    ///
    /// Fails with `not_found` once the writer task has ended, which means the
    /// terminal is already closed.
    pub async fn send(&self, command: TerminalCommand) -> Result<(), CommandError> {
        self.tx
            .send(command)
            .await
            .map_err(|_| CommandError::new("not_found", "终端已关闭"))
    }
}

/// What the manager keeps for one terminal id.
#[derive(Debug)]
struct Entry {
    /// Dropping the client ends the PTY channel. `None` only occurs in tests,
    /// where an `SshClient` cannot be constructed without a server.
    client: Option<Arc<SshClient>>,
    control: TerminalControl,
    /// Shared with the reader task so counters stay current without locking
    /// the registry for every output chunk.
    stats: Arc<StdMutex<OutputStats>>,
}

/// Registry of live terminals keyed by `terminalId`.
///
/// Every method locks the map only long enough to insert, remove, or clone a
/// control sender; no guard is held across an `.await`.
#[derive(Debug, Default, Clone)]
pub struct TerminalManager {
    terminals: Arc<Mutex<HashMap<String, Entry>>>,
}

impl TerminalManager {
    /// Registers a terminal. A duplicate id is a caller bug in M2 (ids are
    /// UUIDs) and is rejected instead of silently replacing a live terminal.
    pub async fn insert(
        &self,
        terminal_id: String,
        terminal: ManagedTerminal,
    ) -> Result<(), CommandError> {
        let ManagedTerminal { client, control } = terminal;
        let mut terminals = self.terminals.lock().await;
        if terminals.contains_key(&terminal_id) {
            return Err(CommandError::new("invalid_input", "终端标识已存在"));
        }
        terminals.insert(
            terminal_id,
            Entry {
                client: Some(client),
                control,
                stats: Arc::new(StdMutex::new(OutputStats::default())),
            },
        );
        Ok(())
    }

    /// Removes a terminal, if present, and returns whether it was registered.
    ///
    /// Called by the reader task when the terminal ends. Dropping the removed
    /// entry releases its [`SshClient`], which ends the terminal channel.
    pub async fn remove(&self, terminal_id: &str) -> bool {
        let entry = {
            let mut terminals = self.terminals.lock().await;
            terminals.remove(terminal_id)
        };
        let removed = entry.is_some();
        drop(entry);
        removed
    }

    /// Sends a control command to a live terminal.
    pub async fn send(
        &self,
        terminal_id: &str,
        command: TerminalCommand,
    ) -> Result<(), CommandError> {
        let control = {
            let terminals = self.terminals.lock().await;
            terminals
                .get(terminal_id)
                .map(|entry| entry.control.clone())
        };
        let control = control.ok_or_else(|| CommandError::new("not_found", "终端不存在"))?;
        control.send(command).await
    }

    /// Clones the SSH connection for `terminal_id`, if the terminal is live.
    ///
    /// SFTP uses this to open a subsystem channel on the terminal's existing
    /// connection instead of authenticating again. Returns `None` once the
    /// terminal has been removed or was registered without a client in tests.
    pub async fn client(&self, terminal_id: &str) -> Option<Arc<SshClient>> {
        let terminals = self.terminals.lock().await;
        terminals
            .get(terminal_id)
            .and_then(|entry| entry.client.as_ref())
            .cloned()
    }

    /// Returns the shared output counters for a live terminal.
    ///
    /// The reader task keeps the handle for the terminal's lifetime, so the
    /// counters survive the terminal's removal and can be logged on close.
    pub async fn output_stats(&self, terminal_id: &str) -> Option<Arc<StdMutex<OutputStats>>> {
        let terminals = self.terminals.lock().await;
        terminals
            .get(terminal_id)
            .map(|entry| Arc::clone(&entry.stats))
    }

    /// Asks a terminal to close as a user-initiated action.
    ///
    /// The user-close flag is set first, then `Close` is queued for the writer.
    /// The entry is left in place so the reader can observe the end, classify
    /// it as `user`, and remove the terminal itself. If the writer is already
    /// gone, the entry is dropped here; the flag is still set, so any reader
    /// that observes the resulting EOF also classifies it as `user`.
    ///
    /// Missing ids are ignored, so repeated disconnects are no-ops.
    pub async fn disconnect(&self, terminal_id: &str) {
        let control = {
            let terminals = self.terminals.lock().await;
            terminals
                .get(terminal_id)
                .map(|entry| entry.control.clone())
        };
        let Some(control) = control else {
            return;
        };
        if control.request_close() {
            return;
        }

        // The writer queue is gone (or wedged). Releasing the connection ends
        // the PTY; the reader still sees the user-close flag.
        let entry = {
            let mut terminals = self.terminals.lock().await;
            terminals.remove(terminal_id)
        };
        drop(entry);
    }

    /// Number of registered terminals.
    pub async fn len(&self) -> usize {
        self.terminals.lock().await.len()
    }

    /// Whether no terminal is registered.
    pub async fn is_empty(&self) -> bool {
        self.terminals.lock().await.is_empty()
    }

    /// Registers a terminal without an SSH client so close behaviour can be
    /// tested without a live server.
    #[cfg(test)]
    async fn insert_detached(&self, terminal_id: &str, control: TerminalControl) {
        self.terminals.lock().await.insert(
            terminal_id.to_owned(),
            Entry {
                client: None,
                control,
                stats: Arc::new(StdMutex::new(OutputStats::default())),
            },
        );
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::Ordering;
    use std::time::{Duration, Instant};

    use super::{OutputStats, TerminalControl, TerminalManager};
    use crate::terminal::TerminalCommand;

    #[test]
    fn output_stats_track_first_and_last_chunk() {
        let mut stats = OutputStats::default();
        assert_eq!(stats.summary(), (0, 0, 0), "no output reports zeros");

        let start = Instant::now();
        stats.record_at(1024, start);
        assert_eq!(stats.summary(), (1024, 0, 0), "one chunk has no window");

        stats.record_at(1024 * 1023, start + Duration::from_secs(1));
        assert_eq!(stats.summary(), (1024 * 1024, 1000, 1024));
    }

    #[tokio::test]
    async fn empty_manager_reports_no_terminals() {
        let manager = TerminalManager::default();
        assert_eq!(manager.len().await, 0);
        assert!(manager.is_empty().await);
    }

    #[tokio::test]
    async fn unknown_terminal_operations_are_idempotent() {
        let manager = TerminalManager::default();
        assert!(!manager.remove("missing").await);
        assert!(!manager.remove("missing").await);
        manager.disconnect("missing").await;
        assert_eq!(manager.len().await, 0);
    }

    #[tokio::test]
    async fn sending_to_unknown_terminal_is_not_found() {
        let manager = TerminalManager::default();
        let error = manager
            .send("missing", TerminalCommand::Close)
            .await
            .unwrap_err();
        assert_eq!(error.code, "not_found");
    }

    #[tokio::test]
    async fn client_is_none_for_unknown_or_detached_terminals() {
        let manager = TerminalManager::default();
        assert!(
            manager.client("missing").await.is_none(),
            "an unknown terminal has no SSH connection"
        );

        let (control, _rx) = TerminalControl::channel();
        manager.insert_detached("t1", control).await;
        assert!(
            manager.client("t1").await.is_none(),
            "a detached test terminal has no SSH connection"
        );
    }

    #[tokio::test]
    async fn control_delivers_commands_in_order() {
        let (control, mut rx) = TerminalControl::channel();
        control
            .send(TerminalCommand::Write(b"ls\n".to_vec()))
            .await
            .unwrap();
        control
            .send(TerminalCommand::Resize {
                cols: 120,
                rows: 40,
            })
            .await
            .unwrap();
        control.send(TerminalCommand::Close).await.unwrap();
        drop(control);

        assert_eq!(
            rx.recv().await,
            Some(TerminalCommand::Write(b"ls\n".to_vec()))
        );
        assert_eq!(
            rx.recv().await,
            Some(TerminalCommand::Resize {
                cols: 120,
                rows: 40
            })
        );
        assert_eq!(rx.recv().await, Some(TerminalCommand::Close));
        assert_eq!(rx.recv().await, None);
    }

    #[tokio::test]
    async fn disconnect_marks_user_close_and_keeps_entry() {
        let manager = TerminalManager::default();
        let (control, mut rx) = TerminalControl::channel();
        let user_closed = control.user_closed();
        manager.insert_detached("t1", control).await;

        manager.disconnect("t1").await;

        assert!(
            user_closed.load(Ordering::SeqCst),
            "the user-close flag must be set before any client drop"
        );
        assert_eq!(
            manager.len().await,
            1,
            "the reader task, not disconnect, removes the entry"
        );
        assert_eq!(rx.recv().await, Some(TerminalCommand::Close));
    }

    #[tokio::test]
    async fn disconnect_reaps_entry_when_writer_is_gone() {
        let manager = TerminalManager::default();
        let (control, rx) = TerminalControl::channel();
        let user_closed = control.user_closed();
        drop(rx);
        manager.insert_detached("t1", control).await;

        manager.disconnect("t1").await;

        assert!(user_closed.load(Ordering::SeqCst));
        assert_eq!(manager.len().await, 0);
    }
}
