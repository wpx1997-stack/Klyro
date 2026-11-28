//! Transfer events, queue ordering and plan execution.
//!
//! The queue is deliberately independent from the network: one task runs per
//! terminal, later tasks wait in FIFO order and a queued task can be removed
//! before it starts. Execution streams one file at a time through a dedicated
//! SFTP channel and reports throttled progress events.

use std::collections::{HashMap, VecDeque};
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
    FileCancelled {
        task_id: String,
        file_id: String,
        name: String,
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

/// Per-file cancellation state for one running or queued task.
///
/// Tokens are created lazily: `cancel_file` and the worker both go through
/// [`FileCancellation::token`], so a file cancelled before it starts shares the
/// same token the worker will check later. `active` is informational and lets
/// callers tell an active file from a queued one.
#[derive(Debug, Default)]
pub struct FileCancellation {
    tokens: HashMap<String, TransferCancel>,
    active: Option<String>,
}

impl FileCancellation {
    pub fn new() -> Self {
        Self::default()
    }

    /// Returns the shared token for `file_id`, creating it on first use.
    pub fn token(&mut self, file_id: &str) -> TransferCancel {
        self.tokens.entry(file_id.to_owned()).or_default().clone()
    }

    /// Marks one file cancelled. Safe whether the file is queued or active.
    pub fn cancel(&mut self, file_id: &str) {
        self.token(file_id).cancel();
    }

    pub fn is_cancelled(&self, file_id: &str) -> bool {
        self.tokens
            .get(file_id)
            .is_some_and(TransferCancel::is_cancelled)
    }

    pub fn activate(&mut self, file_id: &str) {
        self.active = Some(file_id.to_owned());
    }

    pub fn clear_active(&mut self, file_id: &str) {
        if self.active.as_deref() == Some(file_id) {
            self.active = None;
        }
    }

    pub fn active(&self) -> Option<&str> {
        self.active.as_deref()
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
    files: &Arc<Mutex<FileCancellation>>,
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
            run_upload_files(client, plan, task_id, cancel, files, events, &blocked_dirs).await
        }
        PlanKind::Download {
            local_dirs,
            overwrite,
            ..
        } => {
            let blocked_dirs = create_local_dirs(local_dirs.clone()).await?;
            run_download_files(
                client,
                plan,
                task_id,
                cancel,
                files,
                events,
                DownloadTargets {
                    overwrite: *overwrite,
                    blocked_dirs: &blocked_dirs,
                },
            )
            .await
        }
    }
}

async fn run_upload_files(
    client: &SftpClient,
    plan: &TransferPlan,
    task_id: &str,
    cancel: &TransferCancel,
    files: &Arc<Mutex<FileCancellation>>,
    events: &EventSink,
    blocked_dirs: &[String],
) -> Result<TaskOutcome, CommandError> {
    let mut completed = 0u64;
    let mut skipped = 0u64;
    let mut failed = 0u64;

    for file in &plan.files {
        if cancel.is_cancelled() {
            return Ok(TaskOutcome::Cancelled);
        }

        if file_cancel_requested(files, &file.file_id) {
            skipped += 1;
            emit_file_cancelled(task_id, file, events);
            continue;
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

        let file_cancel = begin_file(files, &file.file_id);
        let combined = TransferCancel::any_of([cancel.clone(), file_cancel.clone()]);
        if combined.is_cancelled() {
            clear_file(files, &file.file_id);
            if cancel.is_cancelled() {
                return Ok(TaskOutcome::Cancelled);
            }
            skipped += 1;
            emit_file_cancelled(task_id, file, events);
            continue;
        }

        file_started(task_id, file, TransferDirection::Upload, events);
        let progress = progress_callback(task_id, &file.file_id, events);
        let result = client
            .upload_file(&file.local_path, &file.remote_path, &combined, progress)
            .await;
        clear_file(files, &file.file_id);

        match result {
            Ok(()) => {
                completed += 1;
                emit(
                    events,
                    TransferEvent::FileDone {
                        task_id: task_id.to_owned(),
                        file_id: file.file_id.clone(),
                    },
                );
            }
            Err(quickshell_core::CoreError::SftpCancelled) => {
                if cancel.is_cancelled() {
                    return Ok(TaskOutcome::Cancelled);
                }
                if file_cancel.is_cancelled() {
                    skipped += 1;
                    emit_file_cancelled(task_id, file, events);
                    continue;
                }
                return Ok(TaskOutcome::Cancelled);
            }
            Err(error) => {
                failed += 1;
                let message = CommandError::from(error).message;
                log::warn!(
                    "sftp file failed: task={task_id} reason={}",
                    crate::logging::sanitize_log_field(&message, 512)
                );
                emit(
                    events,
                    TransferEvent::FileFailed {
                        task_id: task_id.to_owned(),
                        file_id: file.file_id.clone(),
                        name: file.name.clone(),
                        message,
                    },
                );
            }
        }
    }

    Ok(TaskOutcome::Done {
        files: completed,
        skipped,
        failed,
    })
}

struct DownloadTargets<'a> {
    overwrite: bool,
    blocked_dirs: &'a [std::path::PathBuf],
}

async fn run_download_files(
    client: &SftpClient,
    plan: &TransferPlan,
    task_id: &str,
    cancel: &TransferCancel,
    files: &Arc<Mutex<FileCancellation>>,
    events: &EventSink,
    targets: DownloadTargets<'_>,
) -> Result<TaskOutcome, CommandError> {
    let mut completed = 0u64;
    let mut skipped = 0u64;
    let mut failed = 0u64;

    for file in &plan.files {
        if cancel.is_cancelled() {
            return Ok(TaskOutcome::Cancelled);
        }

        if targets
            .blocked_dirs
            .iter()
            .any(|blocked| file.local_path.starts_with(blocked))
        {
            skipped += 1;
            emit(
                events,
                TransferEvent::FileSkipped {
                    task_id: task_id.to_owned(),
                    file_id: file.file_id.clone(),
                    name: file.name.clone(),
                    reason: "本地目录位置已被文件占用".into(),
                },
            );
            continue;
        }

        if file_cancel_requested(files, &file.file_id) {
            skipped += 1;
            emit_file_cancelled(task_id, file, events);
            continue;
        }

        if !targets.overwrite && local_path_exists(file.local_path.clone()).await? {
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

        let file_cancel = begin_file(files, &file.file_id);
        let combined = TransferCancel::any_of([cancel.clone(), file_cancel.clone()]);
        if combined.is_cancelled() {
            clear_file(files, &file.file_id);
            if cancel.is_cancelled() {
                return Ok(TaskOutcome::Cancelled);
            }
            skipped += 1;
            emit_file_cancelled(task_id, file, events);
            continue;
        }

        file_started(task_id, file, TransferDirection::Download, events);
        let progress = progress_callback(task_id, &file.file_id, events);
        let result = client
            .download_file(
                &file.remote_path,
                &file.local_path,
                &combined,
                progress,
                targets.overwrite,
            )
            .await;
        clear_file(files, &file.file_id);

        match result {
            Ok(()) => {
                completed += 1;
                emit(
                    events,
                    TransferEvent::FileDone {
                        task_id: task_id.to_owned(),
                        file_id: file.file_id.clone(),
                    },
                );
            }
            Err(quickshell_core::CoreError::SftpCancelled) => {
                if cancel.is_cancelled() {
                    return Ok(TaskOutcome::Cancelled);
                }
                if file_cancel.is_cancelled() {
                    skipped += 1;
                    emit_file_cancelled(task_id, file, events);
                    continue;
                }
                return Ok(TaskOutcome::Cancelled);
            }
            Err(error) => {
                failed += 1;
                let message = CommandError::from(error).message;
                log::warn!(
                    "sftp file failed: task={task_id} reason={}",
                    crate::logging::sanitize_log_field(&message, 512)
                );
                emit(
                    events,
                    TransferEvent::FileFailed {
                        task_id: task_id.to_owned(),
                        file_id: file.file_id.clone(),
                        name: file.name.clone(),
                        message,
                    },
                );
            }
        }
    }

    Ok(TaskOutcome::Done {
        files: completed,
        skipped,
        failed,
    })
}

/// Creates the local directory tree for a download.
///
/// Returns paths that are blocked by an existing non-directory entry. Files
/// under those paths are skipped individually instead of letting one local
/// collision abort the whole task. A genuine create/access failure (permission,
/// read-only volume, disk error) still fails the task; reporting it as a
/// "file occupied" skip would turn a failed download into a false success.
async fn create_local_dirs(
    dirs: Vec<std::path::PathBuf>,
) -> Result<Vec<std::path::PathBuf>, CommandError> {
    tokio::task::spawn_blocking(move || {
        let mut blocked = Vec::new();
        for dir in dirs {
            match std::fs::metadata(&dir) {
                Ok(metadata) => {
                    if metadata.is_dir() {
                        continue;
                    }
                    blocked.push(dir);
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    std::fs::create_dir_all(&dir).map_err(|error| {
                        CommandError::internal(format!(
                            "无法创建本地目录 {}：{error}",
                            dir.display()
                        ))
                    })?;
                }
                Err(error) => {
                    return Err(CommandError::internal(format!(
                        "无法访问本地目录 {}：{error}",
                        dir.display()
                    )));
                }
            }
        }
        Ok(blocked)
    })
    .await
    .map_err(|error| CommandError::internal(format!("本地目录创建失败：{error}")))?
}

async fn local_path_exists(path: std::path::PathBuf) -> Result<bool, CommandError> {
    tokio::task::spawn_blocking(move || path.exists())
        .await
        .map_err(|error| CommandError::internal(format!("本地路径检查失败：{error}")))
}

fn emit(events: &EventSink, event: TransferEvent) {
    events(event);
}

fn file_cancel_requested(files: &Arc<Mutex<FileCancellation>>, file_id: &str) -> bool {
    files
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .is_cancelled(file_id)
}

fn begin_file(files: &Arc<Mutex<FileCancellation>>, file_id: &str) -> TransferCancel {
    let mut state = files
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    state.activate(file_id);
    state.token(file_id)
}

fn clear_file(files: &Arc<Mutex<FileCancellation>>, file_id: &str) {
    files
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clear_active(file_id);
}

fn emit_file_cancelled(task_id: &str, file: &PlanFile, events: &EventSink) {
    emit(
        events,
        TransferEvent::FileCancelled {
            task_id: task_id.to_owned(),
            file_id: file.file_id.clone(),
            name: file.name.clone(),
        },
    );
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
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    use super::{
        EventSink, FileCancellation, ProgressState, TaskOutcome, TaskQueue, TransferDirection,
        TransferEvent, create_local_dirs, execute_plan,
    };

    fn event_type(event: &TransferEvent) -> &'static str {
        match event {
            TransferEvent::TaskQueued { .. } => "taskQueued",
            TransferEvent::TaskStarted { .. } => "taskStarted",
            TransferEvent::FileStarted { .. } => "fileStarted",
            TransferEvent::Progress { .. } => "progress",
            TransferEvent::FileDone { .. } => "fileDone",
            TransferEvent::FileSkipped { .. } => "fileSkipped",
            TransferEvent::FileFailed { .. } => "fileFailed",
            TransferEvent::FileCancelled { .. } => "fileCancelled",
            TransferEvent::TaskDone { .. } => "taskDone",
            TransferEvent::TaskCancelled { .. } => "taskCancelled",
            TransferEvent::TaskFailed { .. } => "taskFailed",
        }
    }

    #[tokio::test]
    async fn create_local_dirs_blocks_only_existing_non_directories() {
        let root = tempfile::tempdir().unwrap();
        let existing = root.path().join("existing");
        tokio::fs::create_dir(&existing).await.unwrap();
        let blocked = root.path().join("blocked");
        tokio::fs::write(&blocked, b"file").await.unwrap();
        let missing = root.path().join("new").join("nested");

        let result = create_local_dirs(vec![existing.clone(), blocked.clone(), missing.clone()])
            .await
            .expect("an existing directory and a missing path must not fail");

        assert_eq!(result, vec![blocked]);
        assert!(missing.is_dir(), "missing directories must be created");
    }

    #[tokio::test]
    async fn create_local_dirs_fails_on_a_real_create_error() {
        let root = tempfile::tempdir().unwrap();
        let file = root.path().join("occupied");
        tokio::fs::write(&file, b"file").await.unwrap();
        let invalid = file.join("child");

        let error = create_local_dirs(vec![invalid])
            .await
            .expect_err("a create failure must fail the task, not fake a conflict");

        assert!(
            format!("{error:?}").contains("无法创建本地目录"),
            "{error:?}"
        );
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
            TransferEvent::FileCancelled {
                task_id: "task-1".into(),
                file_id: "f4".into(),
                name: "d.txt".into(),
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

    #[test]
    fn file_cancellation_is_per_file_and_idempotent() {
        let mut state = FileCancellation::new();
        state.cancel("f2");
        assert!(state.is_cancelled("f2"));
        assert!(!state.is_cancelled("f1"));
        state.cancel("f2");
        assert!(state.is_cancelled("f2"));

        state.activate("f1");
        assert_eq!(state.active(), Some("f1"));
        state.clear_active("f2");
        assert_eq!(state.active(), Some("f1"));
        state.clear_active("f1");
        assert_eq!(state.active(), None);
    }

    fn collector() -> (EventSink, Arc<Mutex<Vec<TransferEvent>>>) {
        let events = Arc::new(Mutex::new(Vec::new()));
        let sink_events = Arc::clone(&events);
        (
            Arc::new(move |event| sink_events.lock().unwrap().push(event)),
            events,
        )
    }

    fn event_count(
        events: &Arc<Mutex<Vec<TransferEvent>>>,
        predicate: impl Fn(&TransferEvent) -> bool,
    ) -> usize {
        events
            .lock()
            .unwrap()
            .iter()
            .filter(|event| predicate(event))
            .count()
    }

    async fn wait_for_progress(events: &Arc<Mutex<Vec<TransferEvent>>>, file_id: &str) {
        tokio::time::timeout(Duration::from_secs(15), async {
            loop {
                let seen = events.lock().unwrap().iter().any(|event| {
                    matches!(
                        event,
                        TransferEvent::Progress {
                            file_id: id,
                            transferred,
                            ..
                        } if id == file_id && *transferred > 0
                    )
                });
                if seen {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
        })
        .await
        .expect("the transfer must report progress before cancellation");
    }

    async fn assert_no_temp_files(client: &quickshell_core::SftpClient, dir: &str) {
        let listing = client.list_dir(dir).await.unwrap();
        assert!(
            listing
                .entries
                .iter()
                .all(|entry| !entry.name.starts_with(".quickShell-part-")),
            "cancel must remove the core temporary file: {:?}",
            listing
                .entries
                .iter()
                .map(|entry| entry.name.clone())
                .collect::<Vec<_>>()
        );
    }

    /// Live per-file cancellation:
    /// - queued file cancelled before it starts is reported and skipped;
    /// - active file cancelled mid-transfer removes its remote temp and the
    ///   next file still runs;
    /// - task cancellation still yields the task-level outcome only.
    #[tokio::test]
    #[ignore = "requires a live sshd on 127.0.0.1:2222 (qs/qs-test)"]
    async fn live_file_cancel_queued_active_and_task() {
        use quickshell_core::{
            AuthMethod, ConnectConfig, KnownHosts, SftpClient, SshClient, TransferCancel,
            join_remote,
        };
        use secrecy::SecretString;

        use crate::sftp::planner::plan_upload;

        let host = std::env::var("QS_TEST_SSH_HOST").unwrap_or_else(|_| "127.0.0.1".into());
        let port = std::env::var("QS_TEST_SSH_PORT")
            .ok()
            .and_then(|value| value.parse().ok())
            .unwrap_or(2222);
        let user = std::env::var("QS_TEST_SSH_USER").unwrap_or_else(|_| "qs".into());
        let password = std::env::var("QS_TEST_SSH_PASSWORD").unwrap_or_else(|_| "qs-test".into());

        let known_hosts = tempfile::tempdir().unwrap();
        let ssh = SshClient::connect(
            &ConnectConfig {
                host,
                port,
                user,
                auth: AuthMethod::Password {
                    password: SecretString::from(password),
                },
                proxy: None,
                keepalive: None,
            },
            KnownHosts {
                path: known_hosts.path().join("known_hosts"),
                trust_new: true,
                trusted: Vec::new(),
            },
        )
        .await
        .expect("live sshd should accept the test credentials");
        let client: SftpClient = ssh.open_sftp().await.unwrap();

        let home = client.canonicalize(".").await.unwrap();
        let base = join_remote(
            &home,
            &format!("quickshell-filecancel-{}", uuid::Uuid::new_v4()),
        )
        .unwrap();
        client.create_dir(&base).await.unwrap();

        // ---- queued file cancelled before start ----
        let target_queued = join_remote(&base, "queued").unwrap();
        client.create_dir(&target_queued).await.unwrap();
        let local_queued = tempfile::tempdir().unwrap();
        for (name, bytes) in [("a.txt", b"aaa"), ("b.txt", b"bbb"), ("c.txt", b"ccc")] {
            std::fs::write(local_queued.path().join(name), bytes).unwrap();
        }
        let paths: Vec<String> = ["a.txt", "b.txt", "c.txt"]
            .into_iter()
            .map(|name| {
                local_queued
                    .path()
                    .join(name)
                    .to_string_lossy()
                    .into_owned()
            })
            .collect();
        let plan_queued = plan_upload(&client, "t-live", &target_queued, &paths)
            .await
            .unwrap();
        let file_state = Arc::new(Mutex::new(FileCancellation::new()));
        file_state.lock().unwrap().cancel("f2");
        let (sink, events) = collector();

        let outcome = execute_plan(
            &client,
            &plan_queued,
            "task-queued",
            &TransferCancel::new(),
            &file_state,
            &sink,
        )
        .await
        .unwrap();
        assert_eq!(
            outcome,
            TaskOutcome::Done {
                files: 2,
                skipped: 1,
                failed: 0,
            }
        );
        assert_eq!(
            event_count(&events, |event| matches!(
                event,
                TransferEvent::FileCancelled { file_id, .. } if file_id == "f2"
            )),
            1
        );
        assert_eq!(
            event_count(&events, |event| matches!(
                event,
                TransferEvent::FileDone { file_id, .. } if file_id == "f1" || file_id == "f3"
            )),
            2
        );
        assert!(
            client
                .stat(&join_remote(&target_queued, "b.txt").unwrap())
                .await
                .is_err(),
            "the cancelled queued file must not be uploaded"
        );
        assert_eq!(
            client
                .stat(&join_remote(&target_queued, "c.txt").unwrap())
                .await
                .unwrap()
                .size,
            3
        );

        // ---- active file cancelled mid-transfer ----
        let target_active = join_remote(&base, "active").unwrap();
        client.create_dir(&target_active).await.unwrap();
        let local_active = tempfile::tempdir().unwrap();
        let big = local_active.path().join("big.bin");
        let big_file = std::fs::File::create(&big).unwrap();
        big_file.set_len(128 * 1024 * 1024).unwrap();
        drop(big_file);
        std::fs::write(local_active.path().join("next.txt"), b"next").unwrap();
        let active_paths = vec![
            big.to_string_lossy().into_owned(),
            local_active
                .path()
                .join("next.txt")
                .to_string_lossy()
                .into_owned(),
        ];
        let plan_active = plan_upload(&client, "t-live", &target_active, &active_paths)
            .await
            .unwrap();
        let file_state = Arc::new(Mutex::new(FileCancellation::new()));
        let task_cancel = TransferCancel::new();
        let (sink, events) = collector();

        let handle = {
            let client = client.clone();
            let plan = plan_active.clone();
            let cancel = task_cancel.clone();
            let files = Arc::clone(&file_state);
            let sink = Arc::clone(&sink);
            tokio::spawn(async move {
                execute_plan(&client, &plan, "task-active", &cancel, &files, &sink).await
            })
        };
        wait_for_progress(&events, "f1").await;
        file_state.lock().unwrap().cancel("f1");

        let outcome = handle.await.unwrap().unwrap();
        assert_eq!(
            outcome,
            TaskOutcome::Done {
                files: 1,
                skipped: 1,
                failed: 0,
            }
        );
        assert_eq!(
            event_count(&events, |event| matches!(
                event,
                TransferEvent::FileCancelled { file_id, .. } if file_id == "f1"
            )),
            1
        );
        assert_eq!(
            event_count(&events, |event| matches!(
                event,
                TransferEvent::FileFailed { .. }
            )),
            0,
            "file cancellation is not a failure"
        );
        assert!(
            client
                .stat(&join_remote(&target_active, "big.bin").unwrap())
                .await
                .is_err(),
            "the cancelled active file must not be published"
        );
        assert_no_temp_files(&client, &target_active).await;
        assert_eq!(
            client
                .stat(&join_remote(&target_active, "next.txt").unwrap())
                .await
                .unwrap()
                .size,
            4
        );

        // ---- task cancellation still wins over file cancellation ----
        let target_task = join_remote(&base, "task").unwrap();
        client.create_dir(&target_task).await.unwrap();
        let plan_task = plan_upload(&client, "t-live", &target_task, &active_paths)
            .await
            .unwrap();
        let file_state = Arc::new(Mutex::new(FileCancellation::new()));
        let task_cancel = TransferCancel::new();
        let (sink, events) = collector();

        let handle = {
            let client = client.clone();
            let plan = plan_task.clone();
            let cancel = task_cancel.clone();
            let files = Arc::clone(&file_state);
            let sink = Arc::clone(&sink);
            tokio::spawn(async move {
                execute_plan(&client, &plan, "task-cancel", &cancel, &files, &sink).await
            })
        };
        wait_for_progress(&events, "f1").await;
        task_cancel.cancel();

        let outcome = handle.await.unwrap().unwrap();
        assert_eq!(outcome, TaskOutcome::Cancelled);
        assert_eq!(
            event_count(&events, |event| matches!(
                event,
                TransferEvent::FileCancelled { .. }
            )),
            0,
            "task cancellation must emit the task-level outcome only"
        );
        assert!(
            client
                .stat(&join_remote(&target_task, "big.bin").unwrap())
                .await
                .is_err()
        );
        assert_no_temp_files(&client, &target_task).await;

        let _ = crate::commands::sftp::remove(&client, &base, true).await;
    }
}
