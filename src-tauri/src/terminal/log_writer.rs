//! Asynchronous single-file writer for one session log.
//!
//! The reader thread only calls [`SessionLogWriter::write`], which never
//! awaits. A dedicated task owns the file, flushes every 500 ms and enforces
//! the byte cap, so slow disk I/O cannot stall terminal output.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::{AsyncWriteExt, BufWriter};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

pub const MAX_LOG_BYTES: u64 = 20 * 1024 * 1024;
pub const LOG_FLUSH_INTERVAL: Duration = Duration::from_millis(500);
pub const TRUNCATION_MARKER: &str = "\n# 日志已达 20 MB 上限，后续输出未记录。\n";
pub const DROPPED_MARKER: &str = "\n# 部分输出因日志写入过慢未记录。\n";

const CHANNEL_CAPACITY: usize = 64;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct WriterResult {
    pub bytes: u64,
    pub truncated: bool,
    pub dropped: u64,
    pub failed: bool,
}

pub struct SessionLogWriter {
    tx: mpsc::Sender<Vec<u8>>,
    dropped: Arc<AtomicU64>,
    outcome: Arc<Mutex<Option<WriterResult>>>,
    finished: Arc<AtomicBool>,
    join: JoinHandle<()>,
}

impl SessionLogWriter {
    /// Creates a writer capped at [`MAX_LOG_BYTES`].
    pub async fn create(path: PathBuf, header: String) -> std::io::Result<Self> {
        Self::create_with_limit(path, header, MAX_LOG_BYTES).await
    }

    /// Creates a writer with an explicit limit (tests and future settings).
    pub async fn create_with_limit(
        path: PathBuf,
        header: String,
        max_bytes: u64,
    ) -> std::io::Result<Self> {
        let mut file = tokio::fs::File::create(&path).await?;
        let mut written = header.len() as u64;
        file.write_all(header.as_bytes()).await?;
        if !header.ends_with('\n') {
            file.write_all(b"\n").await?;
            written += 1;
        }
        file.flush().await?;

        let (tx, mut rx) = mpsc::channel::<Vec<u8>>(CHANNEL_CAPACITY);
        let dropped = Arc::new(AtomicU64::new(0));
        let dropped_task = Arc::clone(&dropped);
        let outcome = Arc::new(Mutex::new(None));
        let outcome_task = Arc::clone(&outcome);
        let finished = Arc::new(AtomicBool::new(false));
        let finished_task = Arc::clone(&finished);
        let join = tokio::spawn(async move {
            let mut file = BufWriter::new(file);
            let mut written = written;
            let mut truncated = false;
            let mut failed = false;
            let mut ticker = tokio::time::interval(LOG_FLUSH_INTERVAL);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

            loop {
                tokio::select! {
                    maybe = rx.recv() => {
                        let Some(bytes) = maybe else { break };
                        if written.saturating_add(bytes.len() as u64) > max_bytes {
                            let remaining = max_bytes.saturating_sub(written) as usize;
                            if remaining > 0 {
                                if file.write_all(&bytes[..remaining]).await.is_err() {
                                    failed = true;
                                }
                                written += remaining as u64;
                            }
                            if file.write_all(TRUNCATION_MARKER.as_bytes()).await.is_err() {
                                failed = true;
                            }
                            written += TRUNCATION_MARKER.len() as u64;
                            truncated = true;
                            break;
                        }
                        if file.write_all(&bytes).await.is_err() {
                            failed = true;
                            break;
                        }
                        written += bytes.len() as u64;
                    }
                    _ = ticker.tick() => {
                        if file.flush().await.is_err() {
                            failed = true;
                            break;
                        }
                    }
                }
            }

            let dropped = dropped_task.load(Ordering::Relaxed);
            if !truncated
                && !failed
                && dropped > 0
                && file.write_all(DROPPED_MARKER.as_bytes()).await.is_err()
            {
                failed = true;
            }
            if file.flush().await.is_err() {
                failed = true;
            }
            if let Ok(mut slot) = outcome_task.lock() {
                *slot = Some(WriterResult {
                    bytes: written,
                    truncated,
                    dropped,
                    failed,
                });
            }
            // Publish the outcome before the manager can observe `finished`.
            finished_task.store(true, Ordering::Release);
        });

        Ok(Self {
            tx,
            dropped,
            outcome,
            finished,
            join,
        })
    }

    /// Queues a chunk without blocking. A full queue drops the chunk.
    pub fn write(&self, bytes: &[u8]) {
        if bytes.is_empty() || self.finished.load(Ordering::Acquire) {
            return;
        }
        if self.tx.try_send(bytes.to_vec()).is_err() {
            self.dropped
                .fetch_add(bytes.len() as u64, Ordering::Relaxed);
        }
    }

    /// Whether the file task has stopped (cap, write error or close).
    pub fn is_finished(&self) -> bool {
        self.finished.load(Ordering::Acquire)
    }

    /// The final outcome once [`Self::is_finished`] is true.
    pub fn outcome(&self) -> Option<WriterResult> {
        self.outcome.lock().ok().and_then(|slot| *slot)
    }

    /// Closes the queue, waits for the file task and returns its outcome.
    pub async fn finish(self) -> WriterResult {
        let Self {
            tx, join, outcome, ..
        } = self;
        drop(tx);
        let _ = join.await;
        outcome
            .lock()
            .ok()
            .and_then(|slot| *slot)
            .unwrap_or_else(|| WriterResult {
                failed: true,
                ..WriterResult::default()
            })
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::SessionLogWriter;

    #[tokio::test]
    async fn writes_header_and_chunks() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("one.log");
        let writer = SessionLogWriter::create(path.clone(), "# QuickShell\n".into())
            .await
            .unwrap();

        writer.write(b"hello\n");
        let result = writer.finish().await;

        assert!(!result.failed);
        let text = tokio::fs::read_to_string(&path).await.unwrap();
        assert!(text.contains("# QuickShell"));
        assert!(text.contains("hello"));
    }

    #[tokio::test]
    async fn flush_interval_makes_output_visible_while_recording() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("flush.log");
        let writer = SessionLogWriter::create(path.clone(), "# h\n".into())
            .await
            .unwrap();

        writer.write(b"visible\n");
        tokio::time::sleep(Duration::from_millis(700)).await;

        let text = tokio::fs::read_to_string(&path).await.unwrap();
        assert!(text.contains("visible"));
        writer.finish().await;
    }

    #[tokio::test]
    async fn marks_chunks_dropped_by_a_full_queue() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("dropped.log");
        let writer = SessionLogWriter::create_with_limit(path.clone(), "# h\n".into(), 1_000_000)
            .await
            .unwrap();

        for _ in 0..100 {
            writer.write(b"x");
        }
        let result = writer.finish().await;

        assert!(result.dropped > 0);
        let text = tokio::fs::read_to_string(&path).await.unwrap();
        assert!(text.contains("部分输出因日志写入过慢未记录"));
    }

    #[tokio::test]
    async fn caps_the_file_and_appends_a_marker() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("cap.log");
        let writer = SessionLogWriter::create_with_limit(path.clone(), "# h\n".into(), 16)
            .await
            .unwrap();

        writer.write(&[b'x'; 64]);
        let result = writer.finish().await;

        assert!(result.truncated);
        let text = tokio::fs::read_to_string(&path).await.unwrap();
        assert!(text.contains("日志已达 20 MB 上限"));
    }
}
