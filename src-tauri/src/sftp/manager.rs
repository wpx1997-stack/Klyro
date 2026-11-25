//! Per-terminal SFTP browsing session cache.

use std::collections::HashMap;
use std::future::Future;
use std::sync::Arc;

use tokio::sync::Mutex;

use crate::error::CommandError;
use crate::terminal::TerminalManager;

/// A lazily filled map of values keyed by terminal id.
///
/// It is generic so its reuse and eviction rules can be tested with a fake
/// session type: a real `SftpClient` cannot be constructed without a server.
#[derive(Debug)]
pub struct SessionCache<T> {
    sessions: Arc<Mutex<HashMap<String, T>>>,
}

impl<T> Default for SessionCache<T> {
    fn default() -> Self {
        SessionCache {
            sessions: Arc::new(Mutex::new(HashMap::new())),
        }
    }
}

impl<T> Clone for SessionCache<T> {
    fn clone(&self) -> Self {
        SessionCache {
            sessions: Arc::clone(&self.sessions),
        }
    }
}

impl<T: Clone> SessionCache<T> {
    pub fn new() -> Self {
        Self::default()
    }

    /// Returns the cached value for `key`.
    pub async fn get(&self, key: &str) -> Option<T> {
        let sessions = self.sessions.lock().await;
        sessions.get(key).cloned()
    }

    /// Removes and returns the cached value for `key`, if any.
    pub async fn remove(&self, key: &str) -> Option<T> {
        let mut sessions = self.sessions.lock().await;
        sessions.remove(key)
    }

    /// Number of cached values.
    pub async fn len(&self) -> usize {
        self.sessions.lock().await.len()
    }

    /// Whether the cache holds nothing.
    pub async fn is_empty(&self) -> bool {
        self.sessions.lock().await.is_empty()
    }

    /// Returns the cached value for `key`, otherwise opens and caches one.
    ///
    /// The map lock is never held across `open`: a slow network handshake must
    /// not stall operations for other terminals. If two callers race for the
    /// same key, the first inserted value wins; the loser's value is passed to
    /// `discard` so it can be closed instead of leaking a channel.
    pub async fn get_or_open<F, Fut, E, D, DFut>(
        &self,
        key: &str,
        open: F,
        discard: D,
    ) -> Result<T, E>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<T, E>>,
        D: FnOnce(T) -> DFut,
        DFut: Future<Output = ()>,
    {
        if let Some(cached) = self.get(key).await {
            return Ok(cached);
        }

        let opened = open().await?;

        let cached = {
            let mut sessions = self.sessions.lock().await;
            match sessions.entry(key.to_owned()) {
                std::collections::hash_map::Entry::Vacant(slot) => {
                    slot.insert(opened.clone());
                    return Ok(opened);
                }
                std::collections::hash_map::Entry::Occupied(existing) => existing.get().clone(),
            }
        };

        // Another caller won the race while this session was opening. Hand the
        // unused session back so its channel is closed instead of leaked.
        discard(opened).await;
        Ok(cached)
    }
}

/// Owns the browsing SFTP session for every live terminal.
#[derive(Debug, Clone)]
pub struct SftpManager {
    terminals: TerminalManager,
    cache: SessionCache<quickshell_core::SftpClient>,
}

impl SftpManager {
    pub fn new(terminals: TerminalManager) -> Self {
        SftpManager {
            terminals,
            cache: SessionCache::new(),
        }
    }

    /// Returns the cached browsing session for `terminal_id`, opening one on
    /// first use.
    ///
    /// Fails with `not_found` when the terminal is gone, so a stale tab cannot
    /// keep issuing SFTP operations after its connection was released.
    pub async fn open(
        &self,
        terminal_id: &str,
    ) -> Result<quickshell_core::SftpClient, CommandError> {
        let client = self
            .terminals
            .client(terminal_id)
            .await
            .ok_or_else(|| CommandError::new("not_found", "终端不存在或已断开"))?;

        self.cache
            .get_or_open(
                terminal_id,
                || async { client.open_sftp().await.map_err(CommandError::from) },
                |session| async move {
                    let _ = session.close().await;
                },
            )
            .await
    }

    /// Drops the cached session for `terminal_id` and closes it best-effort.
    ///
    /// Unknown ids are a no-op so tab close, reconnect and repeated calls are
    /// all safe. Returns whether a session was cached.
    pub async fn close(&self, terminal_id: &str) -> bool {
        let Some(session) = self.cache.remove(terminal_id).await else {
            return false;
        };

        // The SSH connection may already be gone; never make tab close wait on
        // a close handshake. Dropping the session also shuts its channel down.
        tokio::spawn(async move {
            let _ = session.close().await;
        });
        true
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::{SessionCache, SftpManager};
    use crate::terminal::TerminalManager;

    /// Stand-in for an `SftpClient`; identity is observable through the Arc.
    #[derive(Debug, Clone)]
    struct FakeSession(Arc<usize>);

    fn fake(id: usize) -> FakeSession {
        FakeSession(Arc::new(id))
    }

    #[tokio::test]
    async fn cache_reuses_the_session_for_the_same_terminal() {
        let cache = SessionCache::<FakeSession>::new();
        let opens = Arc::new(AtomicUsize::new(0));

        let first = {
            let opens = Arc::clone(&opens);
            cache
                .get_or_open(
                    "t1",
                    || async move {
                        opens.fetch_add(1, Ordering::SeqCst);
                        Ok::<_, &'static str>(fake(0))
                    },
                    |_| async {},
                )
                .await
                .unwrap()
        };

        let second = cache
            .get_or_open(
                "t1",
                || async { Err::<FakeSession, &'static str>("must reuse the cached session") },
                |_| async {},
            )
            .await
            .unwrap();

        assert_eq!(opens.load(Ordering::SeqCst), 1, "open ran more than once");
        assert!(
            Arc::ptr_eq(&first.0, &second.0),
            "the second call must return the cached session"
        );
        assert_eq!(cache.len().await, 1);
    }

    #[tokio::test]
    async fn cache_opens_a_new_session_after_close() {
        let cache = SessionCache::<FakeSession>::new();

        let first = cache
            .get_or_open(
                "t1",
                || async { Ok::<_, &'static str>(fake(1)) },
                |_| async {},
            )
            .await
            .unwrap();
        let removed = cache.remove("t1").await;
        assert!(removed.is_some(), "close must evict the cached session");
        assert!(cache.is_empty().await);

        let second = cache
            .get_or_open(
                "t1",
                || async { Ok::<_, &'static str>(fake(2)) },
                |_| async {},
            )
            .await
            .unwrap();

        assert!(
            !Arc::ptr_eq(&first.0, &second.0),
            "reopening after close must create a new session"
        );
        assert_eq!(*second.0, 2);
    }

    #[tokio::test]
    async fn cache_discards_a_session_that_loses_the_insert_race() {
        let cache = SessionCache::<FakeSession>::new();
        let inner = cache.clone();
        let discarded = Arc::new(AtomicUsize::new(0));
        let discarded_sink = Arc::clone(&discarded);

        // While the outer open is in flight, simulate a concurrent caller that
        // inserts its session first. The outer session must come back to the
        // caller through `discard` instead of replacing the winner.
        let winner = cache
            .get_or_open(
                "t1",
                || async {
                    let winner = fake(7);
                    let inserted = inner
                        .get_or_open(
                            "t1",
                            || async move { Ok::<_, &'static str>(winner) },
                            |_| async {},
                        )
                        .await
                        .unwrap();
                    let _ = inserted;
                    Ok::<_, &'static str>(fake(8))
                },
                move |_| async move {
                    discarded_sink.fetch_add(1, Ordering::SeqCst);
                },
            )
            .await
            .unwrap();

        assert_eq!(*winner.0, 7, "the first inserted session must win");
        assert_eq!(
            discarded.load(Ordering::SeqCst),
            1,
            "the losing session must be handed back for closing"
        );
        assert_eq!(cache.len().await, 1);
    }

    #[tokio::test]
    async fn open_rejects_an_unknown_terminal() {
        let manager = SftpManager::new(TerminalManager::default());
        let error = manager.open("missing").await.unwrap_err();
        assert_eq!(error.code, "not_found");
    }

    #[tokio::test]
    async fn close_is_idempotent() {
        let manager = SftpManager::new(TerminalManager::default());
        assert!(!manager.close("missing").await);
        assert!(
            !manager.close("missing").await,
            "closing twice must not fail"
        );
    }
}
