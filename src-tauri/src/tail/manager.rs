//! Per-tail task registry and lifecycle.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use quickshell_core::{CommandOutput, CommandReader, SshClient};
use tauri::ipc::Channel;
use tokio::sync::oneshot;

use super::TailEvent;
use super::command::{LineAssembler, tail_command};
use crate::error::CommandError;

const FLUSH_INTERVAL: Duration = Duration::from_millis(100);
const CLOSE_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_BATCH_LINES: usize = 200;

struct Entry {
    terminal_id: String,
    /// Signals the task to close its channel; dropping the sender also stops it.
    cancel: Option<oneshot::Sender<()>>,
}

impl Entry {
    fn cancel(self) {
        if let Some(cancel) = self.cancel {
            let _ = cancel.send(());
        }
    }
}

type Registry = Arc<Mutex<HashMap<String, Entry>>>;

/// Removes the registry entry when its tail task ends, however it ends.
struct TailCleanup {
    tail_id: String,
    registry: Registry,
}

impl Drop for TailCleanup {
    fn drop(&mut self) {
        if let Ok(mut entries) = self.registry.lock() {
            entries.remove(&self.tail_id);
        }
    }
}

#[derive(Clone, Default)]
pub struct LogTailManager {
    inner: Registry,
}

impl LogTailManager {
    pub async fn start(
        &self,
        terminal_id: &str,
        client: Arc<SshClient>,
        path: String,
        on_event: Channel<TailEvent>,
    ) -> Result<String, CommandError> {
        let command =
            tail_command(&path).map_err(|message| CommandError::new("invalid_input", message))?;
        let reader = client
            .start_command(&command)
            .await
            .map_err(CommandError::from)?;
        let tail_id = uuid::Uuid::new_v4().to_string();
        let (cancel, cancel_rx) = oneshot::channel();
        // Register under the same lock the cleanup guard takes. A task that
        // finishes immediately cannot remove nothing and leave a stale entry:
        // it either sees the inserted entry or the insertion happens after the
        // guard has already run.
        let mut registry = self.inner.lock().unwrap();
        let tail_id_for_task = tail_id.clone();
        let registry_for_task = Arc::clone(&self.inner);
        tokio::spawn(run_tail(
            tail_id_for_task,
            registry_for_task,
            cancel_rx,
            reader,
            on_event,
        ));
        registry.insert(
            tail_id.clone(),
            Entry {
                terminal_id: terminal_id.to_string(),
                cancel: Some(cancel),
            },
        );
        drop(registry);
        Ok(tail_id)
    }

    pub fn stop(&self, tail_id: &str) {
        let entry = { self.inner.lock().unwrap().remove(tail_id) };
        if let Some(entry) = entry {
            entry.cancel();
        }
    }

    /// Stops every tail owned by one terminal.
    pub fn stop_terminal(&self, terminal_id: &str) {
        let removed: Vec<Entry> = {
            let mut entries = self.inner.lock().unwrap();
            let ids: Vec<String> = entries
                .iter()
                .filter(|(_, entry)| entry.terminal_id == terminal_id)
                .map(|(id, _)| id.clone())
                .collect();
            ids.into_iter()
                .filter_map(|id| entries.remove(&id))
                .collect()
        };
        for entry in removed {
            entry.cancel();
        }
    }

    pub fn stop_all(&self) {
        let entries: Vec<Entry> = {
            let mut map = self.inner.lock().unwrap();
            map.drain().map(|(_, entry)| entry).collect()
        };
        for entry in entries {
            entry.cancel();
        }
    }

    #[cfg(test)]
    fn insert_for_test(&self, tail_id: &str, terminal_id: &str) {
        self.insert_with_cancel_for_test(tail_id, terminal_id, None);
    }

    #[cfg(test)]
    fn insert_with_cancel_for_test(
        &self,
        tail_id: &str,
        terminal_id: &str,
        cancel: Option<oneshot::Sender<()>>,
    ) {
        self.inner.lock().unwrap().insert(
            tail_id.to_string(),
            Entry {
                terminal_id: terminal_id.to_string(),
                cancel,
            },
        );
    }

    #[cfg(test)]
    fn active_ids_for_test(&self) -> Vec<String> {
        let mut ids: Vec<String> = self.inner.lock().unwrap().keys().cloned().collect();
        ids.sort();
        ids
    }
}

async fn run_tail(
    tail_id: String,
    registry: Registry,
    mut cancel: oneshot::Receiver<()>,
    mut reader: CommandReader,
    on_event: Channel<TailEvent>,
) {
    let _cleanup = TailCleanup { tail_id, registry };
    let mut assembler = LineAssembler::default();
    let mut pending = Vec::new();
    let mut last_error: Option<String> = None;
    let mut exit_status = None;
    let mut ticker = tokio::time::interval(FLUSH_INTERVAL);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

    loop {
        tokio::select! {
            _ = &mut cancel => {
                // Stop from the frontend, a disconnect, or app shutdown: send
                // CHANNEL_CLOSE so the remote tail exits and the channel is
                // released on the shared connection. The timeout keeps a dead
                // session from pinning the task forever; Drop retries in the
                // background if this close does not complete.
                let _ = tokio::time::timeout(CLOSE_TIMEOUT, reader.close()).await;
                return;
            }
            output = reader.next_output() => match output {
                Ok(Some(CommandOutput::Data(bytes))) => {
                    pending.extend(assembler.push(&bytes));
                    while pending.len() >= MAX_BATCH_LINES {
                        if !send_lines(&on_event, &mut pending) {
                            return;
                        }
                    }
                }
                Ok(Some(CommandOutput::Stderr(bytes))) => {
                    // Keep stdout/stderr ordering: complete lines first.
                    if !send_lines(&on_event, &mut pending) {
                        return;
                    }
                    let message = String::from_utf8_lossy(&bytes)
                        .replace('\r', "")
                        .trim()
                        .to_string();
                    if !message.is_empty() {
                        last_error = Some(message.clone());
                        if on_event.send(TailEvent::Error { message }).is_err() {
                            return;
                        }
                    }
                }
                Ok(Some(CommandOutput::ExitStatus(status))) => exit_status = Some(status),
                Ok(None) => break,
                Err(error) => {
                    if !send_lines(&on_event, &mut pending) {
                        return;
                    }
                    let message = error.to_string();
                    last_error = Some(message.clone());
                    let _ = on_event.send(TailEvent::Error { message });
                    break;
                }
            },
            _ = ticker.tick() => {
                if !send_lines(&on_event, &mut pending) {
                    return;
                }
            }
        }
    }

    if let Some(line) = assembler.finish() {
        pending.push(line);
    }
    while !pending.is_empty() {
        if !send_lines(&on_event, &mut pending) {
            return;
        }
    }

    let reason = match (exit_status, last_error) {
        (Some(status), Some(error)) => Some(format!("{error}（退出码 {status}）")),
        (Some(status), None) => Some(format!("tail 已退出（{status}）")),
        (None, Some(error)) => Some(error),
        (None, None) => None,
    };
    let _ = on_event.send(TailEvent::Closed { reason });
}

/// Takes at most one batch without draining the rest of the backlog.
fn take_batch(pending: &mut Vec<String>) -> Vec<String> {
    let count = pending.len().min(MAX_BATCH_LINES);
    pending.drain(..count).collect()
}

fn send_lines(on_event: &Channel<TailEvent>, pending: &mut Vec<String>) -> bool {
    if pending.is_empty() {
        return true;
    }
    let lines = take_batch(pending);
    on_event.send(TailEvent::Lines { lines }).is_ok()
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use tokio::sync::oneshot;

    use super::{LogTailManager, TailCleanup, take_batch};

    #[test]
    fn stop_removes_only_the_requested_tail() {
        let manager = LogTailManager::default();
        manager.insert_for_test("t1", "term-1");
        manager.insert_for_test("t2", "term-2");

        manager.stop("t1");

        assert_eq!(manager.active_ids_for_test(), vec!["t2".to_string()]);
    }

    #[test]
    fn stop_terminal_stops_all_tails_for_that_terminal() {
        let manager = LogTailManager::default();
        manager.insert_for_test("t1", "term-1");
        manager.insert_for_test("t2", "term-1");
        manager.insert_for_test("t3", "term-2");

        manager.stop_terminal("term-1");

        assert_eq!(manager.active_ids_for_test(), vec!["t3".to_string()]);
    }

    #[test]
    fn stop_all_clears_every_tail() {
        let manager = LogTailManager::default();
        manager.insert_for_test("t1", "term-1");
        manager.insert_for_test("t2", "term-2");

        manager.stop_all();

        assert!(manager.active_ids_for_test().is_empty());
    }

    #[tokio::test]
    async fn stop_signals_the_tail_task_to_close_its_channel() {
        let manager = LogTailManager::default();
        let (cancel, receiver) = oneshot::channel();
        manager.insert_with_cancel_for_test("t1", "term-1", Some(cancel));

        manager.stop("t1");

        assert!(receiver.await.is_ok());
        assert!(manager.active_ids_for_test().is_empty());
    }

    #[test]
    fn cleanup_guard_removes_the_finished_tail_only() {
        let manager = LogTailManager::default();
        manager.insert_for_test("t1", "term-1");
        manager.insert_for_test("t2", "term-2");

        let cleanup = TailCleanup {
            tail_id: "t1".to_string(),
            registry: Arc::clone(&manager.inner),
        };
        drop(cleanup);

        assert_eq!(manager.active_ids_for_test(), vec!["t2".to_string()]);
    }

    #[test]
    fn take_batch_caps_at_200_lines_and_preserves_the_backlog() {
        let mut pending: Vec<String> = (0..250).map(|index| index.to_string()).collect();

        let batch = take_batch(&mut pending);

        assert_eq!(batch.len(), 200);
        assert_eq!(batch[0], "0");
        assert_eq!(pending.len(), 50);
        assert_eq!(pending[0], "200");
        assert!(take_batch(&mut Vec::new()).is_empty());
    }
}
