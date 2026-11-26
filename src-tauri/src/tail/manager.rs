//! Per-tail task registry and lifecycle.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use quickshell_core::{CommandOutput, CommandReader, SshClient};
use tauri::ipc::Channel;
use tokio::task::JoinHandle;

use super::TailEvent;
use super::command::{LineAssembler, tail_command};
use crate::error::CommandError;

const FLUSH_INTERVAL: Duration = Duration::from_millis(100);
const MAX_BATCH_LINES: usize = 200;

struct Entry {
    terminal_id: String,
    task: JoinHandle<()>,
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
        let task = tokio::spawn(run_tail(
            tail_id.clone(),
            Arc::clone(&self.inner),
            reader,
            on_event,
        ));
        let finished = task.is_finished();
        self.inner.lock().unwrap().insert(
            tail_id.clone(),
            Entry {
                terminal_id: terminal_id.to_string(),
                task,
            },
        );
        if finished {
            // The task ended before it was registered; do not leak its entry.
            self.stop(&tail_id);
        }
        Ok(tail_id)
    }

    pub fn stop(&self, tail_id: &str) {
        let entry = { self.inner.lock().unwrap().remove(tail_id) };
        if let Some(entry) = entry {
            entry.task.abort();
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
            entry.task.abort();
        }
    }

    pub fn stop_all(&self) {
        let entries: Vec<Entry> = {
            let mut map = self.inner.lock().unwrap();
            map.drain().map(|(_, entry)| entry).collect()
        };
        for entry in entries {
            entry.task.abort();
        }
    }

    #[cfg(test)]
    fn insert_for_test(&self, tail_id: &str, terminal_id: &str, task: JoinHandle<()>) {
        self.inner.lock().unwrap().insert(
            tail_id.to_string(),
            Entry {
                terminal_id: terminal_id.to_string(),
                task,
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
            output = reader.next_output() => match output {
                Ok(Some(CommandOutput::Data(bytes))) => {
                    pending.extend(assembler.push(&bytes));
                    if pending.len() >= MAX_BATCH_LINES && !send_lines(&on_event, &mut pending) {
                        return;
                    }
                }
                Ok(Some(CommandOutput::Stderr(bytes))) => {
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
    if !send_lines(&on_event, &mut pending) {
        return;
    }

    let reason = match (exit_status, last_error) {
        (Some(status), Some(error)) => Some(format!("{error}（退出码 {status}）")),
        (Some(status), None) => Some(format!("tail 已退出（{status}）")),
        (None, Some(error)) => Some(error),
        (None, None) => None,
    };
    let _ = on_event.send(TailEvent::Closed { reason });
}

fn send_lines(on_event: &Channel<TailEvent>, pending: &mut Vec<String>) -> bool {
    if pending.is_empty() {
        return true;
    }
    let lines = std::mem::take(pending);
    on_event.send(TailEvent::Lines { lines }).is_ok()
}

#[cfg(test)]
mod tests {
    use tokio::task::JoinHandle;

    use super::LogTailManager;

    fn pending() -> JoinHandle<()> {
        tokio::spawn(async {
            std::future::pending::<()>().await;
        })
    }

    #[tokio::test]
    async fn stop_removes_only_the_requested_tail() {
        let manager = LogTailManager::default();
        manager.insert_for_test("t1", "term-1", pending());
        manager.insert_for_test("t2", "term-2", pending());

        manager.stop("t1");

        assert_eq!(manager.active_ids_for_test(), vec!["t2".to_string()]);
    }

    #[tokio::test]
    async fn stop_terminal_aborts_all_tails_for_that_terminal() {
        let manager = LogTailManager::default();
        manager.insert_for_test("t1", "term-1", pending());
        manager.insert_for_test("t2", "term-1", pending());
        manager.insert_for_test("t3", "term-2", pending());

        manager.stop_terminal("term-1");

        assert_eq!(manager.active_ids_for_test(), vec!["t3".to_string()]);
    }

    #[tokio::test]
    async fn stop_all_clears_every_tail() {
        let manager = LogTailManager::default();
        manager.insert_for_test("t1", "term-1", pending());
        manager.insert_for_test("t2", "term-2", pending());

        manager.stop_all();

        assert!(manager.active_ids_for_test().is_empty());
    }
}
