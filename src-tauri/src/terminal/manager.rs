//! Terminal registry: owns each SSH client and its control channel.

use std::collections::HashMap;
use std::sync::Arc;

use quickshell_core::SshClient;
use tokio::sync::{Mutex, mpsc};

use crate::error::CommandError;
use crate::terminal::TerminalCommand;

/// Control channel capacity. Commands are small and the writer drains them
/// quickly; the bound only keeps a stalled writer from buffering input
/// without limit.
pub const CONTROL_QUEUE_CAPACITY: usize = 64;

/// A live terminal whose SSH connection stays registered until the tab closes.
#[derive(Debug)]
pub struct ManagedTerminal {
    /// Kept alive so the PTY channel outlives the reader/writer tasks and can
    /// be reused for SFTP in M3.
    pub client: SshClient,
    pub control: TerminalControl,
}

/// Sends control commands to a terminal's writer task.
#[derive(Debug, Clone)]
pub struct TerminalControl {
    tx: mpsc::Sender<TerminalCommand>,
}

impl TerminalControl {
    pub fn new(tx: mpsc::Sender<TerminalCommand>) -> Self {
        TerminalControl { tx }
    }

    /// Creates a control handle and the receiver owned by the writer task.
    pub fn channel() -> (Self, mpsc::Receiver<TerminalCommand>) {
        let (tx, rx) = mpsc::channel(CONTROL_QUEUE_CAPACITY);
        (TerminalControl::new(tx), rx)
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

    /// Queues a command without waiting for queue capacity.
    ///
    /// Used on shutdown paths, where waiting for a wedged writer would block
    /// the caller for an unbounded time.
    pub fn try_send(&self, command: TerminalCommand) -> Result<(), CommandError> {
        self.tx.try_send(command).map_err(|error| match error {
            mpsc::error::TrySendError::Closed(_) => CommandError::new("not_found", "终端已关闭"),
            mpsc::error::TrySendError::Full(_) => CommandError::new("terminal_busy", "终端繁忙"),
        })
    }
}

/// Registry of live terminals keyed by `terminalId`.
///
/// Every method locks the map only long enough to insert, remove, or clone a
/// control sender; no guard is held across an `.await`.
#[derive(Debug, Default, Clone)]
pub struct TerminalManager {
    terminals: Arc<Mutex<HashMap<String, ManagedTerminal>>>,
}

impl TerminalManager {
    /// Registers a terminal. A duplicate id is a caller bug in M2 (ids are
    /// UUIDs) and is rejected instead of silently replacing a live terminal.
    pub async fn insert(
        &self,
        terminal_id: String,
        terminal: ManagedTerminal,
    ) -> Result<(), CommandError> {
        let mut terminals = self.terminals.lock().await;
        if terminals.contains_key(&terminal_id) {
            return Err(CommandError::new("invalid_input", "终端标识已存在"));
        }
        terminals.insert(terminal_id, terminal);
        Ok(())
    }

    /// Removes and returns a terminal, if present. Idempotent.
    ///
    /// Dropping the returned value releases its [`SshClient`], which ends the
    /// terminal channel.
    pub async fn remove(&self, terminal_id: &str) -> Option<ManagedTerminal> {
        let mut terminals = self.terminals.lock().await;
        terminals.remove(terminal_id)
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
                .map(|terminal| terminal.control.clone())
        };
        let control = control.ok_or_else(|| CommandError::new("not_found", "终端不存在"))?;
        control.send(command).await
    }

    /// Closes a terminal and forgets it.
    ///
    /// The `Close` command is best effort; releasing the [`SshClient`] ends the
    /// PTY channel even if the writer task already stopped. Missing ids are
    /// ignored so repeated disconnects succeed.
    pub async fn disconnect(&self, terminal_id: &str) -> Result<(), CommandError> {
        let terminal = {
            let mut terminals = self.terminals.lock().await;
            terminals.remove(terminal_id)
        };
        let Some(terminal) = terminal else {
            return Ok(());
        };
        let _ = terminal.control.try_send(TerminalCommand::Close);
        Ok(())
    }

    /// Number of registered terminals.
    pub async fn len(&self) -> usize {
        self.terminals.lock().await.len()
    }

    /// Whether no terminal is registered.
    pub async fn is_empty(&self) -> bool {
        self.terminals.lock().await.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::{TerminalControl, TerminalManager};
    use crate::terminal::TerminalCommand;

    #[tokio::test]
    async fn empty_manager_reports_no_terminals() {
        let manager = TerminalManager::default();
        assert_eq!(manager.len().await, 0);
        assert!(manager.is_empty().await);
    }

    #[tokio::test]
    async fn unknown_terminal_operations_are_idempotent() {
        let manager = TerminalManager::default();
        assert!(manager.remove("missing").await.is_none());
        assert!(manager.remove("missing").await.is_none());
        manager
            .disconnect("missing")
            .await
            .expect("disconnect is idempotent");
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
}
