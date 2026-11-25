//! Per-terminal SFTP browsing session cache.

use std::collections::HashMap;
use std::collections::hash_map::Entry;
use std::future::Future;
use std::sync::Arc;

use quickshell_core::{SftpClient, SshClient};
use tokio::sync::Mutex;

use crate::error::CommandError;
use crate::terminal::TerminalManager;

/// Cache contents plus the per-key generations used to detect close races.
#[derive(Debug)]
struct CacheState<T> {
    entries: HashMap<String, T>,
    /// Bumped by [`SessionCache::remove`]. An `open` that started under an
    /// older generation must not insert its result after a close.
    generations: HashMap<String, u64>,
}

/// A lazily filled map of values keyed by terminal id.
///
/// It is generic so its reuse, eviction and close-race rules can be tested with
/// a fake session type: a real `SftpClient` cannot be constructed without a
/// server.
#[derive(Debug)]
pub struct SessionCache<T> {
    state: Arc<Mutex<CacheState<T>>>,
}

impl<T> Default for SessionCache<T> {
    fn default() -> Self {
        SessionCache {
            state: Arc::new(Mutex::new(CacheState {
                entries: HashMap::new(),
                generations: HashMap::new(),
            })),
        }
    }
}

impl<T> Clone for SessionCache<T> {
    fn clone(&self) -> Self {
        SessionCache {
            state: Arc::clone(&self.state),
        }
    }
}

impl<T: Clone> SessionCache<T> {
    pub fn new() -> Self {
        Self::default()
    }

    /// Returns the cached value for `key`.
    pub async fn get(&self, key: &str) -> Option<T> {
        let state = self.state.lock().await;
        state.entries.get(key).cloned()
    }

    /// Removes and returns the cached value for `key`, if any.
    ///
    /// The key's generation is bumped even when nothing is cached, so an open
    /// handshake that is already in flight cannot install its session after
    /// this close.
    pub async fn remove(&self, key: &str) -> Option<T> {
        let mut state = self.state.lock().await;
        {
            let generation = state.generations.entry(key.to_owned()).or_insert(0);
            *generation = generation.wrapping_add(1);
        }
        state.entries.remove(key)
    }

    /// Number of cached values.
    pub async fn len(&self) -> usize {
        self.state.lock().await.entries.len()
    }

    /// Whether the cache holds nothing.
    pub async fn is_empty(&self) -> bool {
        self.state.lock().await.entries.is_empty()
    }

    /// Returns the cached value for `key`, otherwise opens and caches one.
    ///
    /// The map lock is never held across `open`: a slow network handshake must
    /// not stall operations for other terminals. If two callers race for the
    /// same key, the first inserted value wins; the loser's value is passed to
    /// `discard` so it can be closed instead of leaking a channel.
    ///
    /// Returns `Ok(None)` when [`SessionCache::remove`] ran while `open` was in
    /// flight. The freshly opened value is then discarded and never cached.
    pub async fn get_or_open<F, Fut, E, D, DFut>(
        &self,
        key: &str,
        open: F,
        discard: D,
    ) -> Result<Option<T>, E>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<T, E>>,
        D: FnOnce(T) -> DFut,
        DFut: Future<Output = ()>,
    {
        let (cached, generation) = {
            let state = self.state.lock().await;
            (
                state.entries.get(key).cloned(),
                state.generations.get(key).copied().unwrap_or(0),
            )
        };
        if let Some(cached) = cached {
            return Ok(Some(cached));
        }

        let opened = open().await?;

        let cached = {
            let mut state = self.state.lock().await;
            let current = state.generations.get(key).copied().unwrap_or(0);
            if current != generation {
                None
            } else {
                match state.entries.entry(key.to_owned()) {
                    Entry::Vacant(slot) => {
                        slot.insert(opened.clone());
                        return Ok(Some(opened));
                    }
                    Entry::Occupied(existing) => Some(existing.get().clone()),
                }
            }
        };

        // Either the key was closed mid-handshake (`None`) or another caller
        // won the insertion race (`Some`). The opened session is not used, so
        // hand it back for a best-effort close.
        discard(opened).await;
        Ok(cached)
    }
}

/// Resolves a value with cache-first ordering.
///
/// `lookup` is only consulted on a cache miss, so a session cached for a
/// terminal keeps working after the terminal entry itself is gone (the shell
/// exited but the SSH connection is still alive). `None` means the source is
/// gone; the caller maps that to its own `not_found` error.
async fn open_with_cache<T, S, L, LFut, F, FFut, E, D, DFut>(
    cache: &SessionCache<T>,
    key: &str,
    lookup: L,
    open: F,
    discard: D,
) -> Result<Option<T>, E>
where
    T: Clone,
    L: FnOnce() -> LFut,
    LFut: Future<Output = Option<S>>,
    F: FnOnce(S) -> FFut,
    FFut: Future<Output = Result<T, E>>,
    D: FnOnce(T) -> DFut,
    DFut: Future<Output = ()>,
{
    if let Some(cached) = cache.get(key).await {
        return Ok(Some(cached));
    }

    let Some(source) = lookup().await else {
        return Ok(None);
    };

    cache.get_or_open(key, || open(source), discard).await
}

/// A browsing session cached for one terminal.
#[derive(Debug, Clone)]
struct BrowsingSession {
    /// Held next to the channel so the SSH connection outlives the terminal
    /// entry after a shell exit; it is released by `sftp_close` / tab close.
    #[allow(dead_code)] // only kept alive; never read
    client: Arc<SshClient>,
    sftp: SftpClient,
}

/// Owns the browsing SFTP session for every live terminal.
#[derive(Debug, Clone)]
pub struct SftpManager {
    terminals: TerminalManager,
    cache: SessionCache<BrowsingSession>,
}

impl SftpManager {
    pub fn new(terminals: TerminalManager) -> Self {
        SftpManager {
            terminals,
            cache: SessionCache::new(),
        }
    }

    /// Returns the browsing session for `terminal_id`, opening one on first
    /// use.
    ///
    /// The cache is consulted first: the terminal reader removes the entry when
    /// the shell exits, but the file tree keeps working on the SSH connection
    /// held by the cached session until the tab calls `sftp_close`. Only a
    /// cache miss falls back to the terminal registry; if both are gone, the
    /// error is `not_found`.
    pub async fn open(&self, terminal_id: &str) -> Result<SftpClient, CommandError> {
        let session = open_with_cache(
            &self.cache,
            terminal_id,
            || self.terminals.client(terminal_id),
            move |client| async move {
                let sftp = client.open_sftp().await.map_err(CommandError::from)?;
                Ok::<_, CommandError>(BrowsingSession { client, sftp })
            },
            |session| async move {
                let _ = session.sftp.close().await;
            },
        )
        .await?;

        match session {
            Some(session) => Ok(session.sftp),
            None => Err(CommandError::new("not_found", "终端不存在或已断开")),
        }
    }

    /// Drops the cached session for `terminal_id` and closes it best-effort.
    ///
    /// Unknown ids are a no-op so tab close, reconnect and repeated calls are
    /// all safe. A close that races the first open invalidates the in-flight
    /// handshake. Returns whether a session was cached.
    pub async fn close(&self, terminal_id: &str) -> bool {
        let Some(session) = self.cache.remove(terminal_id).await else {
            return false;
        };

        // The SSH connection may already be gone; never make tab close wait on
        // a close handshake. Dropping the session also shuts its channel down.
        tokio::spawn(async move {
            let _ = session.sftp.close().await;
        });
        true
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::{SessionCache, SftpManager, open_with_cache};
    use crate::terminal::TerminalManager;

    /// Stand-in for a browsing session; identity is observable through the Arc.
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
                .expect("the first open must cache a session")
        };

        let second = cache
            .get_or_open(
                "t1",
                || async { Err::<FakeSession, &'static str>("must reuse the cached session") },
                |_| async {},
            )
            .await
            .unwrap()
            .expect("the cached session must be returned");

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
            .unwrap()
            .expect("the first open must cache a session");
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
            .unwrap()
            .expect("reopening after close must cache a new session");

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
            .unwrap()
            .expect("the winner must be returned");

        assert_eq!(*winner.0, 7, "the first inserted session must win");
        assert_eq!(
            discarded.load(Ordering::SeqCst),
            1,
            "the losing session must be handed back for closing"
        );
        assert_eq!(cache.len().await, 1);
    }

    #[tokio::test]
    async fn cache_discards_an_open_that_finishes_after_close() {
        let cache = SessionCache::<FakeSession>::new();
        let closer = cache.clone();
        let discarded = Arc::new(AtomicUsize::new(0));
        let discarded_sink = Arc::clone(&discarded);

        let result = cache
            .get_or_open(
                "t1",
                || async {
                    // `sftp_close` arrives while the handshake is in flight.
                    assert!(closer.remove("t1").await.is_none());
                    Ok::<_, &'static str>(fake(9))
                },
                move |_| async move {
                    discarded_sink.fetch_add(1, Ordering::SeqCst);
                },
            )
            .await
            .unwrap();

        assert!(
            result.is_none(),
            "a session opened before a close must never be installed"
        );
        assert_eq!(
            discarded.load(Ordering::SeqCst),
            1,
            "the late session must be handed back for closing"
        );
        assert!(
            cache.get("t1").await.is_none(),
            "the cache must stay empty after the close"
        );
    }

    #[tokio::test]
    async fn cache_first_skips_the_terminal_lookup_once_cached() {
        let cache = SessionCache::<FakeSession>::new();
        let lookups = Arc::new(AtomicUsize::new(0));

        let first = {
            let lookups = Arc::clone(&lookups);
            open_with_cache(
                &cache,
                "t1",
                || async move {
                    lookups.fetch_add(1, Ordering::SeqCst);
                    Some(())
                },
                |_| async { Ok::<_, &'static str>(fake(1)) },
                |_| async {},
            )
            .await
            .unwrap()
            .expect("the first lookup must open a session")
        };

        // The terminal has left the registry: a cache-first lookup must never
        // consult `lookup` and must keep serving the cached session.
        let second = {
            let lookups = Arc::clone(&lookups);
            open_with_cache(
                &cache,
                "t1",
                || async move {
                    lookups.fetch_add(1, Ordering::SeqCst);
                    None::<()>
                },
                |_: ()| async { Err::<FakeSession, &'static str>("must not reopen") },
                |_| async {},
            )
            .await
            .unwrap()
            .expect("the cached session must outlive the terminal")
        };

        assert_eq!(
            lookups.load(Ordering::SeqCst),
            1,
            "a cached session must not be looked up again"
        );
        assert!(
            Arc::ptr_eq(&first.0, &second.0),
            "the same session must keep serving after terminal removal"
        );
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

    /// Live lifecycle test: a cached session must survive removal of the
    /// terminal entry (shell exit) and be dropped by `sftp_close`.
    ///
    /// Ignored by default. Override with `QS_TEST_SSH_HOST`, `QS_TEST_SSH_PORT`,
    /// `QS_TEST_SSH_USER`, and `QS_TEST_SSH_PASSWORD`.
    #[tokio::test]
    #[ignore = "requires a live sshd on 127.0.0.1:2222 (qs/qs-test)"]
    async fn live_cached_session_survives_terminal_removal_and_closes() {
        use quickshell_core::{AuthMethod, ConnectConfig, KnownHosts, SshClient};
        use secrecy::SecretString;

        use crate::terminal::{ManagedTerminal, TerminalControl};

        let host = std::env::var("QS_TEST_SSH_HOST").unwrap_or_else(|_| "127.0.0.1".into());
        let port = std::env::var("QS_TEST_SSH_PORT")
            .ok()
            .and_then(|value| value.parse().ok())
            .unwrap_or(2222);
        let user = std::env::var("QS_TEST_SSH_USER").unwrap_or_else(|_| "qs".into());
        let password = std::env::var("QS_TEST_SSH_PASSWORD").unwrap_or_else(|_| "qs-test".into());

        let dir = tempfile::tempdir().unwrap();
        let client = SshClient::connect(
            &ConnectConfig {
                host,
                port,
                user,
                auth: AuthMethod::Password {
                    password: SecretString::from(password),
                },
            },
            KnownHosts {
                path: dir.path().join("known_hosts"),
                trust_new: true,
            },
        )
        .await
        .expect("live sshd should accept the test credentials");

        let terminals = TerminalManager::default();
        let (control, _commands) = TerminalControl::channel();
        terminals
            .insert(
                "t-live".into(),
                ManagedTerminal {
                    client: Arc::new(client),
                    control,
                },
            )
            .await
            .unwrap();

        let manager = SftpManager::new(terminals.clone());
        let sftp = manager.open("t-live").await.unwrap();
        let home = sftp.canonicalize(".").await.unwrap();
        assert!(home.starts_with('/'));

        // The shell exited: the reader removed the terminal entry.
        assert!(terminals.remove("t-live").await);
        assert!(terminals.client("t-live").await.is_none());

        // The cached browsing session still serves the file tree.
        let cached = manager.open("t-live").await.unwrap();
        assert_eq!(cached.canonicalize(".").await.unwrap(), home);

        assert!(manager.close("t-live").await);
        assert!(!manager.close("t-live").await);
        assert_eq!(manager.open("t-live").await.unwrap_err().code, "not_found");
    }
}
