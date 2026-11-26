//! Per-terminal session log state and file retention.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use chrono::{DateTime, Local, SecondsFormat};
use serde::Serialize;

use super::log_writer::{MAX_LOG_BYTES, SessionLogWriter, WriterResult};

pub const MAX_LOG_FILES: usize = 10;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SessionLogState {
    #[default]
    Idle,
    Recording,
    Paused,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionLogStatus {
    pub state: SessionLogState,
    pub file_name: Option<String>,
    pub message: Option<String>,
}

impl SessionLogStatus {
    fn idle() -> Self {
        SessionLogStatus {
            state: SessionLogState::Idle,
            file_name: None,
            message: None,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionLogContent {
    pub content: String,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionLogFile {
    pub name: String,
    pub size: u64,
    pub modified_at: String,
    pub active: bool,
    pub truncated: bool,
}

#[derive(Debug, Clone)]
pub struct SessionLogContext {
    pub session_id: String,
    pub name: String,
    pub host: String,
    pub port: i64,
    pub user: String,
}

impl SessionLogContext {
    pub fn from_session(session: &quickshell_store::Session) -> Self {
        SessionLogContext {
            session_id: session.id.clone(),
            name: session.name.clone(),
            host: session.host.clone(),
            port: session.port,
            user: session.user.clone(),
        }
    }

    fn header(&self) -> String {
        format!(
            "# QuickShell 会话日志\n\
             # 会话: {}\n\
             # 主机: {}@{}:{}\n\
             # 开始: {}\n\
             # 提示: 日志可能包含敏感信息，仅保存在本机。\n",
            self.name,
            self.user,
            self.host,
            self.port,
            Local::now().to_rfc3339_opts(SecondsFormat::Secs, false),
        )
    }
}

#[derive(Default)]
struct Entry {
    state: SessionLogState,
    file_name: Option<String>,
    path: Option<PathBuf>,
    message: Option<String>,
    writer: Option<SessionLogWriter>,
}

impl Entry {
    fn status(&self) -> SessionLogStatus {
        SessionLogStatus {
            state: self.state,
            file_name: self.file_name.clone(),
            message: self.message.clone(),
        }
    }
}

#[derive(Clone, Default)]
pub struct SessionLogManager {
    inner: Arc<Mutex<HashMap<String, Entry>>>,
}

impl SessionLogManager {
    /// Starts a new log file for a terminal, pausing any previous recording.
    pub async fn start(
        &self,
        terminal_id: &str,
        context: &SessionLogContext,
        root: &Path,
    ) -> Result<SessionLogStatus, String> {
        self.start_with_limit(terminal_id, context, root, MAX_LOG_BYTES)
            .await
    }

    /// Starts a file with an explicit cap; tests use a small limit.
    pub(crate) async fn start_with_limit(
        &self,
        terminal_id: &str,
        context: &SessionLogContext,
        root: &Path,
        max_bytes: u64,
    ) -> Result<SessionLogStatus, String> {
        let _ = self.pause(terminal_id).await;

        let dir = root.join(&context.session_id);
        let created = async {
            tokio::fs::create_dir_all(&dir)
                .await
                .map_err(|error| format!("无法创建日志目录：{error}"))?;
            prune_logs(&dir, &self.active_paths(), MAX_LOG_FILES - 1).await;
            let file_name = next_file_name(&dir, terminal_id).await;
            let path = dir.join(&file_name);
            let writer =
                SessionLogWriter::create_with_limit(path.clone(), context.header(), max_bytes)
                    .await
                    .map_err(|error| format!("无法创建日志文件：{error}"))?;
            Ok::<_, String>((file_name, path, writer))
        }
        .await;

        match created {
            Ok((file_name, path, writer)) => {
                let status = SessionLogStatus {
                    state: SessionLogState::Recording,
                    file_name: Some(file_name.clone()),
                    message: None,
                };
                self.inner.lock().unwrap().insert(
                    terminal_id.to_string(),
                    Entry {
                        state: SessionLogState::Recording,
                        file_name: Some(file_name),
                        path: Some(path),
                        message: None,
                        writer: Some(writer),
                    },
                );
                Ok(status)
            }
            Err(message) => {
                self.inner.lock().unwrap().insert(
                    terminal_id.to_string(),
                    Entry {
                        state: SessionLogState::Failed,
                        file_name: None,
                        path: None,
                        message: Some(message.clone()),
                        writer: None,
                    },
                );
                Err(message)
            }
        }
    }

    /// Stops writing but keeps the entry (and last file name) for the dialog.
    pub async fn pause(&self, terminal_id: &str) -> SessionLogStatus {
        let (writer, existing) = {
            let mut entries = self.inner.lock().unwrap();
            let Some(entry) = entries.get_mut(terminal_id) else {
                return SessionLogStatus::idle();
            };
            let writer = entry.writer.take();
            if writer.is_some() {
                entry.state = SessionLogState::Paused;
            }
            (writer, entry.status())
        };

        let Some(writer) = writer else {
            return existing;
        };
        let result = writer.finish().await;

        let mut entries = self.inner.lock().unwrap();
        let Some(entry) = entries.get_mut(terminal_id) else {
            return SessionLogStatus::idle();
        };
        apply_outcome(entry, result);
        entry.status()
    }

    /// Finalizes and removes a terminal's entry when the terminal ends.
    pub async fn finish(&self, terminal_id: &str) {
        let _ = self.pause(terminal_id).await;
        self.inner.lock().unwrap().remove(terminal_id);
    }

    /// Queues output; no-op unless the terminal is recording.
    pub fn write(&self, terminal_id: &str, bytes: &[u8]) {
        let mut entries = self.inner.lock().unwrap();
        let Some(entry) = entries.get_mut(terminal_id) else {
            return;
        };
        reconcile_entry(entry);
        if entry.state == SessionLogState::Recording
            && let Some(writer) = &entry.writer
        {
            writer.write(bytes);
        }
    }

    pub fn status(&self, terminal_id: &str) -> SessionLogStatus {
        let mut entries = self.inner.lock().unwrap();
        entries
            .get_mut(terminal_id)
            .map(|entry| {
                reconcile_entry(entry);
                entry.status()
            })
            .unwrap_or_else(SessionLogStatus::idle)
    }

    pub fn active_paths(&self) -> HashSet<PathBuf> {
        let mut entries = self.inner.lock().unwrap();
        entries
            .values_mut()
            .filter_map(|entry| {
                reconcile_entry(entry);
                (entry.state == SessionLogState::Recording)
                    .then(|| entry.path.clone())
                    .flatten()
            })
            .collect()
    }

    /// Flushes every active log; used before the window is destroyed.
    pub async fn stop_all(&self) {
        let keys: Vec<String> = {
            let entries = self.inner.lock().unwrap();
            entries
                .iter()
                .filter(|(_, entry)| entry.writer.is_some())
                .map(|(key, _)| key.clone())
                .collect()
        };
        for key in keys {
            self.pause(&key).await;
        }
    }
}

/// Applies a finished writer's outcome to its entry.
fn apply_outcome(entry: &mut Entry, result: WriterResult) {
    if result.failed {
        entry.state = SessionLogState::Failed;
        entry.message = Some("写入日志失败".into());
    } else if result.truncated {
        entry.state = SessionLogState::Paused;
        entry.message = Some("日志已达 20 MB 上限".into());
    } else if result.dropped > 0 {
        entry.state = SessionLogState::Paused;
        entry.message = Some("部分输出因日志写入过慢未记录".into());
    } else {
        entry.state = SessionLogState::Paused;
        entry.message = None;
    }
    entry.writer = None;
}

/// Finalizes an entry whose writer stopped on its own (cap or disk error).
fn reconcile_entry(entry: &mut Entry) {
    if entry.state != SessionLogState::Recording {
        return;
    }
    let Some(writer) = &entry.writer else {
        return;
    };
    if !writer.is_finished() {
        return;
    }
    let result = writer.outcome().unwrap_or_default();
    apply_outcome(entry, result);
}

/// Lists `.log` files newest-first. Active files are marked by the manager.
pub async fn list_log_files(dir: &Path, active: &HashSet<PathBuf>) -> Vec<SessionLogFile> {
    let Ok(mut entries) = tokio::fs::read_dir(dir).await else {
        return Vec::new();
    };
    let mut files = Vec::new();
    while let Ok(Some(entry)) = entries.next_entry().await {
        let path = entry.path();
        if path.extension().is_none_or(|ext| ext != "log") {
            continue;
        }
        let Ok(metadata) = entry.metadata().await else {
            continue;
        };
        let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        let modified = metadata
            .modified()
            .unwrap_or(std::time::SystemTime::UNIX_EPOCH);
        let modified: DateTime<Local> = modified.into();
        files.push(SessionLogFile {
            name: name.to_string(),
            size: metadata.len(),
            modified_at: modified.to_rfc3339_opts(SecondsFormat::Secs, false),
            active: active.contains(&path),
            truncated: metadata.len() >= MAX_LOG_BYTES,
        });
    }
    files.sort_by(|left, right| right.name.cmp(&left.name));
    files
}

async fn next_file_name(dir: &Path, terminal_id: &str) -> String {
    let stamp = Local::now().format("%Y%m%d-%H%M%S");
    let short: String = terminal_id.chars().take(8).collect();
    let mut suffix = 1;
    loop {
        let name = if suffix == 1 {
            format!("{stamp}-{short}.log")
        } else {
            format!("{stamp}-{short}-{suffix}.log")
        };
        if tokio::fs::metadata(dir.join(&name)).await.is_err() {
            return name;
        }
        suffix += 1;
    }
}

async fn prune_logs(dir: &Path, active: &HashSet<PathBuf>, keep: usize) {
    let Ok(mut entries) = tokio::fs::read_dir(dir).await else {
        return;
    };
    let mut logs = Vec::new();
    while let Ok(Some(entry)) = entries.next_entry().await {
        let path = entry.path();
        if path.extension().is_some_and(|ext| ext == "log") && !active.contains(&path) {
            logs.push(path);
        }
    }
    logs.sort();
    let excess = logs.len().saturating_sub(keep);
    for path in logs.into_iter().take(excess) {
        let _ = tokio::fs::remove_file(path).await;
    }
}

#[cfg(test)]
mod tests {
    use super::{SessionLogContext, SessionLogManager, SessionLogState};

    fn context() -> SessionLogContext {
        SessionLogContext {
            session_id: "s-1".into(),
            name: "生产服务器".into(),
            host: "example.com".into(),
            port: 22,
            user: "root".into(),
        }
    }

    async fn log_count(root: &std::path::Path) -> usize {
        let dir = root.join("s-1");
        let Ok(mut entries) = tokio::fs::read_dir(dir).await else {
            return 0;
        };
        let mut count = 0;
        while let Ok(Some(entry)) = entries.next_entry().await {
            if entry.path().extension().is_some_and(|ext| ext == "log") {
                count += 1;
            }
        }
        count
    }

    #[tokio::test]
    async fn start_creates_a_file_and_reports_recording() {
        let root = tempfile::tempdir().unwrap();
        let manager = SessionLogManager::default();

        let status = manager
            .start("term-a", &context(), root.path())
            .await
            .unwrap();

        assert_eq!(status.state, SessionLogState::Recording);
        assert!(status.file_name.is_some());
        assert_eq!(log_count(root.path()).await, 1);

        let path = root.path().join("s-1").join(status.file_name.unwrap());
        let text = tokio::fs::read_to_string(path).await.unwrap();
        assert!(text.contains("生产服务器"));
        assert!(text.contains("QuickShell 会话日志"));
    }

    #[tokio::test]
    async fn stop_all_flushes_a_readable_tail() {
        let root = tempfile::tempdir().unwrap();
        let manager = SessionLogManager::default();
        let status = manager
            .start("term-a", &context(), root.path())
            .await
            .unwrap();
        manager.write("term-a", b"tail line\n");
        manager.stop_all().await;

        let path = root
            .path()
            .join("s-1")
            .join(status.file_name.expect("file name"));
        let text = tokio::fs::read_to_string(path).await.unwrap();
        assert!(text.contains("tail line"));
        assert_eq!(manager.status("term-a").state, SessionLogState::Paused);
        assert!(manager.active_paths().is_empty());
    }

    #[tokio::test]
    async fn cap_transitions_to_paused_and_clears_active() {
        let root = tempfile::tempdir().unwrap();
        let manager = SessionLogManager::default();
        manager
            .start_with_limit("term-a", &context(), root.path(), 64)
            .await
            .unwrap();
        manager.write("term-a", &[b'x'; 128]);
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;

        let status = manager.status("term-a");
        assert_eq!(status.state, SessionLogState::Paused);
        assert!(status.message.unwrap().contains("20 MB"));
        assert!(manager.active_paths().is_empty());
    }

    #[tokio::test]
    async fn pause_keeps_the_file_name_and_state() {
        let root = tempfile::tempdir().unwrap();
        let manager = SessionLogManager::default();
        let started = manager
            .start("term-a", &context(), root.path())
            .await
            .unwrap();

        let paused = manager.pause("term-a").await;

        assert_eq!(paused.state, SessionLogState::Paused);
        assert_eq!(paused.file_name, started.file_name);
        assert!(manager.active_paths().is_empty());

        let path = root
            .path()
            .join("s-1")
            .join(paused.file_name.expect("file name"));
        let text = tokio::fs::read_to_string(path).await.unwrap();
        assert!(text.contains("QuickShell 会话日志"));
    }

    #[tokio::test]
    async fn resume_creates_a_new_file() {
        let root = tempfile::tempdir().unwrap();
        let manager = SessionLogManager::default();
        manager
            .start("term-a", &context(), root.path())
            .await
            .unwrap();
        manager.pause("term-a").await;

        let resumed = manager
            .start("term-a", &context(), root.path())
            .await
            .unwrap();

        assert_eq!(resumed.state, SessionLogState::Recording);
        assert_eq!(log_count(root.path()).await, 2);
    }

    #[tokio::test]
    async fn finish_removes_the_entry() {
        let root = tempfile::tempdir().unwrap();
        let manager = SessionLogManager::default();
        manager
            .start("term-a", &context(), root.path())
            .await
            .unwrap();

        manager.finish("term-a").await;

        assert_eq!(manager.status("term-a").state, SessionLogState::Idle);
        assert!(manager.active_paths().is_empty());
    }

    #[tokio::test]
    async fn prunes_old_files_but_skips_active() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("s-1");
        tokio::fs::create_dir_all(&dir).await.unwrap();
        for index in 0..12 {
            let name = format!("20260101-0000{index:02}-deadbeef.log");
            tokio::fs::write(dir.join(name), b"old").await.unwrap();
        }
        let manager = SessionLogManager::default();
        let first = manager
            .start("term-a", &context(), root.path())
            .await
            .unwrap();
        assert_eq!(log_count(root.path()).await, 10);

        let first_path = dir.join(first.file_name.clone().unwrap());
        for index in 0..10 {
            let name = format!("20260102-0000{index:02}-cafebabe.log");
            tokio::fs::write(dir.join(name), b"old").await.unwrap();
        }
        manager
            .start("term-b", &context(), root.path())
            .await
            .unwrap();

        assert!(first_path.exists(), "active file must not be pruned");
        assert!(log_count(root.path()).await <= 11);
    }

    #[tokio::test]
    async fn active_paths_only_contains_recording() {
        let root = tempfile::tempdir().unwrap();
        let manager = SessionLogManager::default();
        let started = manager
            .start("term-a", &context(), root.path())
            .await
            .unwrap();
        let active = manager.active_paths();
        assert_eq!(active.len(), 1);
        assert!(active.iter().any(|path| {
            path.file_name().and_then(|name| name.to_str()) == started.file_name.as_deref()
        }));

        manager.pause("term-a").await;
        assert!(manager.active_paths().is_empty());
    }

    #[tokio::test]
    async fn failed_start_reports_failed() {
        let root = tempfile::tempdir().unwrap();
        let not_a_dir = root.path().join("file");
        tokio::fs::write(&not_a_dir, b"x").await.unwrap();
        let manager = SessionLogManager::default();

        assert!(
            manager
                .start("term-a", &context(), &not_a_dir)
                .await
                .is_err()
        );
        let status = manager.status("term-a");
        assert_eq!(status.state, SessionLogState::Failed);
        assert!(status.message.is_some());
    }
}
