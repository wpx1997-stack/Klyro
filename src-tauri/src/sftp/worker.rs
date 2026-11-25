//! Transfer events, queue ordering and plan execution.
//!
//! The queue is deliberately independent from the network: one task runs per
//! terminal, later tasks wait in FIFO order and a queued task can be removed
//! before it starts. Execution streams one file at a time through a dedicated
//! SFTP channel and reports throttled progress events.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use quickshell_core::{ProgressFn, RemoteEntryKind, SftpClient, TransferCancel};
use tauri::ipc::Channel;

use crate::error::CommandError;
use crate::sftp::planner::{PlanKind, TransferDirection, TransferPlan};

use super::planner::{PlanFile, remote_path_within};

/// How often progress events may be sent for one file.
pub const PROGRESS_INTERVAL: Duration = Duration::from_millis(100);
/// Window used for the transfer speed estimate.
pub const SPEED_WINDOW: Duration = Duration::from_secs(1);

/// Receives transfer events. Cloneable and callable from the progress callback.
pub type EventSink = Arc<dyn Fn(TransferEvent) + Send + Sync>;

/// Builds an event sink that forwards every event to a Tauri IPC channel.
pub fn channel_sink(channel: Channel<TransferEvent>) -> EventSink {
    Arc::new(move |event| {
        // A closed webview is not a transfer failure: drop the event.
        let _ = channel.send(event);
    })
}

/// Serialized transfer event, tagged as `{ type, payload }`.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(
    tag = "type",
    content = "payload",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum TransferEvent {
    TaskQueued {
        task_id: String,
        direction: TransferDirection,
        total_files: u64,
        total_bytes: u64,
    },
    TaskStarted {
        task_id: String,
    },
    FileStarted {
        task_id: String,
        file_id: String,
        name: String,
        source: String,
        target: String,
        size: u64,
    },
    Progress {
        task_id: String,
        file_id: String,
        transferred: u64,
        total: u64,
        bytes_per_second: u64,
    },
    FileDone {
        task_id: String,
        file_id: String,
    },
    FileSkipped {
        task_id: String,
        file_id: String,
        name: String,
        reason: String,
    },
    FileFailed {
        task_id: String,
        file_id: String,
        name: String,
        message: String,
    },
    TaskDone {
        task_id: String,
        files: u64,
        skipped: u64,
        failed: u64,
    },
    TaskCancelled {
        task_id: String,
    },
    TaskFailed {
        task_id: String,
        message: String,
    },
}

/// Final result of one task.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TaskOutcome {
    Done {
        files: u64,
        skipped: u64,
        failed: u64,
    },
    Cancelled,
    Failed {
        message: String,
    },
}

/// FIFO queue with at most one running task.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct TaskQueue {
    running: Option<String>,
    pending: VecDeque<String>,
}

impl TaskQueue {
    /// Adds a task. Returns whether it may start immediately.
    pub fn enqueue(&mut self, task_id: String) -> bool {
        if self.running.is_none() {
            self.running = Some(task_id);
            true
        } else {
            self.pending.push_back(task_id);
            false
        }
    }

    /// Removes a still-waiting task. Running tasks are cancelled elsewhere.
    pub fn cancel_queued(&mut self, task_id: &str) -> bool {
        if let Some(index) = self.pending.iter().position(|queued| queued == task_id) {
            self.pending.remove(index);
            return true;
        }
        false
    }

    /// Marks the running task finished and returns the next task to start.
    pub fn finish(&mut self, task_id: &str) -> Option<String> {
        if self.running.as_deref() != Some(task_id) {
            return None;
        }
        self.running = self.pending.pop_front();
        self.running.clone()
    }

    /// Removes every task, returning the running task and the waiting tasks.
    pub fn drain(&mut self) -> (Option<String>, Vec<String>) {
        let running = self.running.take();
        let pending = self.pending.drain(..).collect();
        (running, pending)
    }

    pub fn running(&self) -> Option<&str> {
        self.running.as_deref()
    }

    pub fn pending_len(&self) -> usize {
        self.pending.len()
    }
}

/// Executes one upload or download plan.
///
/// File-level failures are reported as events and counted; the task continues
/// with the next file. Cancellation stops before the next chunk and is
/// propagated from the core transfer so temporary files are removed there.
pub async fn execute_plan(
    client: &SftpClient,
    plan: &TransferPlan,
    task_id: &str,
    cancel: &TransferCancel,
    events: &EventSink,
) -> Result<TaskOutcome, CommandError> {
    if cancel.is_cancelled() {
        return Ok(TaskOutcome::Cancelled);
    }

    match &plan.kind {
        PlanKind::Upload { remote_dirs, .. } => {
            let mut blocked_dirs: Vec<String> = Vec::new();
            for dir in remote_dirs {
                if cancel.is_cancelled() {
                    return Ok(TaskOutcome::Cancelled);
                }
                // A file that appeared where a directory belongs blocks this
                // subtree only; files under it are reported as skipped and
                // the rest of the plan continues.
                if blocked_dirs
                    .iter()
                    .any(|blocked| remote_path_within(dir, blocked))
                {
                    continue;
                }
                match client.stat(dir).await {
                    Ok(entry) if entry.kind == RemoteEntryKind::Dir => {}
                    Ok(_) => blocked_dirs.push(dir.clone()),
                    Err(_) => client.create_dir(dir).await?,
                }
            }
            run_upload_files(client, plan, task_id, cancel, events, &blocked_dirs).await
        }
        PlanKind::Download {
            local_dirs,
            overwrite,
            ..
        } => {
            create_local_dirs(local_dirs.clone()).await?;
            run_download_files(client, plan, task_id, cancel, events, *overwrite).await
        }
    }
}

async fn run_upload_files(
    client: &SftpClient,
    plan: &TransferPlan,
    task_id: &str,
    cancel: &TransferCancel,
    events: &EventSink,
    blocked_dirs: &[String],
) -> Result<TaskOutcome, CommandError> {
    let mut files = 0u64;
    let mut skipped = 0u64;
    let mut failed = 0u64;

    for file in &plan.files {
        if cancel.is_cancelled() {
            return Ok(TaskOutcome::Cancelled);
        }

        if blocked_dirs
            .iter()
            .any(|blocked| remote_path_within(&file.remote_path, blocked))
        {
            skipped += 1;
            emit(
                events,
                TransferEvent::FileSkipped {
                    task_id: task_id.to_owned(),
                    file_id: file.file_id.clone(),
                    name: file.name.clone(),
                    reason: "远端目录位置已被文件占用".into(),
                },
            );
            continue;
        }

        // Revalidate at start: a file may have appeared since preflight.
        if client.stat(&file.remote_path).await.is_ok() {
            skipped += 1;
            emit(
                events,
                TransferEvent::FileSkipped {
                    task_id: task_id.to_owned(),
                    file_id: file.file_id.clone(),
                    name: file.name.clone(),
                    reason: "目标已存在".into(),
                },
            );
            continue;
        }

        file_started(task_id, file, TransferDirection::Upload, events);
        let progress = progress_callback(task_id, &file.file_id, events);
        match client
            .upload_file(&file.local_path, &file.remote_path, cancel, progress)
            .await
        {
            Ok(()) => {
                files += 1;
                emit(
                    events,
                    TransferEvent::FileDone {
                        task_id: task_id.to_owned(),
                        file_id: file.file_id.clone(),
                    },
                );
            }
            Err(quickshell_core::CoreError::SftpCancelled) => {
                return Ok(TaskOutcome::Cancelled);
            }
            Err(error) => {
                failed += 1;
                emit(
                    events,
                    TransferEvent::FileFailed {
                        task_id: task_id.to_owned(),
                        file_id: file.file_id.clone(),
                        name: file.name.clone(),
                        message: CommandError::from(error).message,
                    },
                );
            }
        }
    }

    Ok(TaskOutcome::Done {
        files,
        skipped,
        failed,
    })
}

async fn run_download_files(
    client: &SftpClient,
    plan: &TransferPlan,
    task_id: &str,
    cancel: &TransferCancel,
    events: &EventSink,
    overwrite: bool,
) -> Result<TaskOutcome, CommandError> {
    let mut files = 0u64;
    let mut skipped = 0u64;
    let mut failed = 0u64;

    for file in &plan.files {
        if cancel.is_cancelled() {
            return Ok(TaskOutcome::Cancelled);
        }

        if !overwrite && local_path_exists(file.local_path.clone()).await? {
            skipped += 1;
            emit(
                events,
                TransferEvent::FileSkipped {
                    task_id: task_id.to_owned(),
                    file_id: file.file_id.clone(),
                    name: file.name.clone(),
                    reason: "本地文件已存在".into(),
                },
            );
            continue;
        }

        file_started(task_id, file, TransferDirection::Download, events);
        let progress = progress_callback(task_id, &file.file_id, events);
        match client
            .download_file(&file.remote_path, &file.local_path, cancel, progress)
            .await
        {
            Ok(()) => {
                files += 1;
                emit(
                    events,
                    TransferEvent::FileDone {
                        task_id: task_id.to_owned(),
                        file_id: file.file_id.clone(),
                    },
                );
            }
            Err(quickshell_core::CoreError::SftpCancelled) => {
                return Ok(TaskOutcome::Cancelled);
            }
            Err(error) => {
                failed += 1;
                emit(
                    events,
                    TransferEvent::FileFailed {
                        task_id: task_id.to_owned(),
                        file_id: file.file_id.clone(),
                        name: file.name.clone(),
                        message: CommandError::from(error).message,
                    },
                );
            }
        }
    }

    Ok(TaskOutcome::Done {
        files,
        skipped,
        failed,
    })
}

async fn create_local_dirs(dirs: Vec<std::path::PathBuf>) -> Result<(), CommandError> {
    tokio::task::spawn_blocking(move || {
        for dir in dirs {
            std::fs::create_dir_all(&dir)?;
        }
        Ok::<_, std::io::Error>(())
    })
    .await
    .map_err(|error| CommandError::internal(format!("本地目录创建失败：{error}")))?
    .map_err(|error| CommandError::new("io", format!("无法创建本地目录：{error}")))
}

async fn local_path_exists(path: std::path::PathBuf) -> Result<bool, CommandError> {
    tokio::task::spawn_blocking(move || path.exists())
        .await
        .map_err(|error| CommandError::internal(format!("本地路径检查失败：{error}")))
}

fn emit(events: &EventSink, event: TransferEvent) {
    events(event);
}

#[derive(Debug)]
struct ProgressState {
    last_emit: Option<Instant>,
    samples: VecDeque<(Instant, u64)>,
}

impl ProgressState {
    fn new() -> Self {
        ProgressState {
            last_emit: None,
            samples: VecDeque::new(),
        }
    }

    /// Records a sample and returns the speed to report, or `None` when the
    /// event should be throttled away.
    fn record(&mut self, now: Instant, transferred: u64, total: u64) -> Option<u64> {
        self.samples.push_back((now, transferred));
        while self.samples.len() > 1 {
            let second = self.samples[1].0;
            if now.duration_since(second) > SPEED_WINDOW {
                self.samples.pop_front();
            } else {
                break;
            }
        }

        let due = match self.last_emit {
            None => true,
            Some(last) => now.duration_since(last) >= PROGRESS_INTERVAL || transferred >= total,
        };
        if !due {
            return None;
        }
        self.last_emit = Some(now);
        Some(self.speed())
    }

    fn speed(&self) -> u64 {
        let (Some(first), Some(last)) = (self.samples.front(), self.samples.back()) else {
            return 0;
        };
        let elapsed = last.0.saturating_duration_since(first.0);
        if elapsed.is_zero() || last.1 <= first.1 {
            return 0;
        }
        let bytes = last.1 - first.1;
        (bytes as f64 / elapsed.as_secs_f64()) as u64
    }
}

fn progress_callback(task_id: &str, file_id: &str, events: &EventSink) -> ProgressFn {
    let task_id = task_id.to_owned();
    let file_id = file_id.to_owned();
    let events = Arc::clone(events);
    let state = Arc::new(Mutex::new(ProgressState::new()));

    Arc::new(move |transferred, total| {
        let Ok(mut state) = state.lock() else {
            return;
        };
        let Some(bytes_per_second) = state.record(Instant::now(), transferred, total) else {
            return;
        };
        emit(
            &events,
            TransferEvent::Progress {
                task_id: task_id.clone(),
                file_id: file_id.clone(),
                transferred,
                total,
                bytes_per_second,
            },
        );
    })
}

fn file_started(task_id: &str, file: &PlanFile, direction: TransferDirection, events: &EventSink) {
    let (source, target) = match direction {
        TransferDirection::Upload => (
            file.local_path.display().to_string(),
            file.remote_path.clone(),
        ),
        TransferDirection::Download => (
            file.remote_path.clone(),
            file.local_path.display().to_string(),
        ),
    };
    emit(
        events,
        TransferEvent::FileStarted {
            task_id: task_id.to_owned(),
            file_id: file.file_id.clone(),
            name: file.name.clone(),
            source,
            target,
            size: file.size,
        },
    );
}

#[cfg(test)]
mod tests {
    use std::time::{Duration, Instant};

    use super::{ProgressState, TaskQueue, TransferDirection, TransferEvent};

    fn event_type(event: &TransferEvent) -> &'static str {
        match event {
            TransferEvent::TaskQueued { .. } => "taskQueued",
            TransferEvent::TaskStarted { .. } => "taskStarted",
            TransferEvent::FileStarted { .. } => "fileStarted",
            TransferEvent::Progress { .. } => "progress",
            TransferEvent::FileDone { .. } => "fileDone",
            TransferEvent::FileSkipped { .. } => "fileSkipped",
            TransferEvent::FileFailed { .. } => "fileFailed",
            TransferEvent::TaskDone { .. } => "taskDone",
            TransferEvent::TaskCancelled { .. } => "taskCancelled",
            TransferEvent::TaskFailed { .. } => "taskFailed",
        }
    }

    #[test]
    fn transfer_events_serialize_tagged_camel_case_payloads() {
        let events = vec![
            TransferEvent::TaskQueued {
                task_id: "task-1".into(),
                direction: TransferDirection::Upload,
                total_files: 2,
                total_bytes: 30,
            },
            TransferEvent::TaskStarted {
                task_id: "task-1".into(),
            },
            TransferEvent::FileStarted {
                task_id: "task-1".into(),
                file_id: "f1".into(),
                name: "a.txt".into(),
                source: "C:/src/a.txt".into(),
                target: "/remote/a.txt".into(),
                size: 12,
            },
            TransferEvent::Progress {
                task_id: "task-1".into(),
                file_id: "f1".into(),
                transferred: 12,
                total: 12,
                bytes_per_second: 2048,
            },
            TransferEvent::FileDone {
                task_id: "task-1".into(),
                file_id: "f1".into(),
            },
            TransferEvent::FileSkipped {
                task_id: "task-1".into(),
                file_id: "f2".into(),
                name: "b.txt".into(),
                reason: "目标已存在".into(),
            },
            TransferEvent::FileFailed {
                task_id: "task-1".into(),
                file_id: "f3".into(),
                name: "c.txt".into(),
                message: "失败".into(),
            },
            TransferEvent::TaskDone {
                task_id: "task-1".into(),
                files: 1,
                skipped: 1,
                failed: 1,
            },
            TransferEvent::TaskCancelled {
                task_id: "task-1".into(),
            },
            TransferEvent::TaskFailed {
                task_id: "task-1".into(),
                message: "失败".into(),
            },
        ];

        for event in events {
            let value = serde_json::to_value(&event).unwrap();
            assert_eq!(value["type"], event_type(&event));
            assert!(value.get("payload").is_some());

            let json = value.to_string();
            assert!(
                !json.contains("task_id") && !json.contains("total_files"),
                "fields must be camelCase: {json}"
            );
        }

        let queued = serde_json::to_value(TransferEvent::TaskQueued {
            task_id: "task-1".into(),
            direction: TransferDirection::Download,
            total_files: 2,
            total_bytes: 30,
        })
        .unwrap();
        assert_eq!(queued["payload"]["taskId"], "task-1");
        assert_eq!(queued["payload"]["direction"], "download");
        assert_eq!(queued["payload"]["totalFiles"], 2);
        assert_eq!(queued["payload"]["totalBytes"], 30);

        let progress = serde_json::to_value(TransferEvent::Progress {
            task_id: "task-1".into(),
            file_id: "f1".into(),
            transferred: 5,
            total: 10,
            bytes_per_second: 99,
        })
        .unwrap();
        assert_eq!(progress["payload"]["fileId"], "f1");
        assert_eq!(progress["payload"]["bytesPerSecond"], 99);
    }

    #[test]
    fn queue_starts_one_task_and_keeps_the_rest_fifo() {
        let mut queue = TaskQueue::default();
        assert!(queue.enqueue("a".into()));
        assert!(!queue.enqueue("b".into()));
        assert!(!queue.enqueue("c".into()));
        assert_eq!(queue.running(), Some("a"));
        assert_eq!(queue.pending_len(), 2);

        assert_eq!(queue.finish("a"), Some("b".into()));
        assert_eq!(queue.running(), Some("b"));
        assert_eq!(queue.pending_len(), 1);
    }

    #[test]
    fn cancelled_queued_task_never_starts() {
        let mut queue = TaskQueue::default();
        assert!(queue.enqueue("a".into()));
        assert!(!queue.enqueue("b".into()));
        assert!(!queue.enqueue("c".into()));

        assert!(queue.cancel_queued("b"));
        assert!(!queue.cancel_queued("b"));
        assert_eq!(queue.finish("a"), Some("c".into()));
        assert_eq!(queue.finish("c"), None);
    }

    #[test]
    fn drain_returns_running_and_waiting_tasks() {
        let mut queue = TaskQueue::default();
        queue.enqueue("a".into());
        queue.enqueue("b".into());
        queue.enqueue("c".into());

        let (running, pending) = queue.drain();
        assert_eq!(running.as_deref(), Some("a"));
        assert_eq!(pending, vec!["b".to_string(), "c".to_string()]);
        assert_eq!(queue.running(), None);
        assert_eq!(queue.pending_len(), 0);
    }

    #[test]
    fn progress_is_throttled_and_speed_uses_a_one_second_window() {
        let base = Instant::now();
        let mut state = ProgressState::new();

        assert_eq!(state.record(base, 0, 10_000), Some(0));
        assert_eq!(
            state.record(base + Duration::from_millis(50), 5_000, 10_000),
            None,
            "events inside the throttle interval must be dropped"
        );

        let speed = state
            .record(base + Duration::from_millis(200), 10_000, 10_000)
            .expect("the final sample must be emitted");
        assert_eq!(speed, 50_000, "10 KB over 200ms is 50 KB/s");

        // The first sample is older than one second, so it is dropped from the
        // averaging window.
        let later = state
            .record(base + Duration::from_millis(1_500), 20_000, 20_000)
            .expect("a later final sample must be emitted");
        assert!(later > 0, "speed must reflect bytes inside the window");
        assert!(
            later < speed,
            "the old 50 KB/s baseline must leave the one-second window: {later} < {speed}"
        );
    }
}
