//! Per-terminal SFTP browsing session cache.

use std::collections::hash_map::Entry;
use std::collections::{HashMap, HashSet};
#[cfg(test)]
use std::future::Future;
#[cfg(test)]
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, Instant};

use quickshell_core::{SftpClient, SshClient, TransferCancel};
use tokio::sync::Mutex;

use crate::dto::TransferPlanSummary;
use crate::error::CommandError;
use crate::sftp::planner::{TransferPlan, plan_download, plan_upload};
use crate::sftp::worker::{
    self, EventSink, FileCancellation, TaskOutcome, TaskQueue, TransferEvent,
};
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

    /// Current close generation for `key`; bumped by every [`remove`].
    pub async fn generation(&self, key: &str) -> u64 {
        self.state
            .lock()
            .await
            .generations
            .get(key)
            .copied()
            .unwrap_or(0)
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
        let generation = self.generation(key).await;
        self.get_or_open_from_generation(key, generation, open, discard)
            .await
    }

    /// [`SessionCache::get_or_open`] with a generation captured by the caller.
    ///
    /// Callers that must perform a slow lookup before opening pass the
    /// generation they observed *before* that lookup, so a close racing the
    /// lookup still invalidates the handshake.
    async fn get_or_open_from_generation<F, Fut, E, D, DFut>(
        &self,
        key: &str,
        generation: u64,
        open: F,
        discard: D,
    ) -> Result<Option<T>, E>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<T, E>>,
        D: FnOnce(T) -> DFut,
        DFut: Future<Output = ()>,
    {
        let cached = {
            let state = self.state.lock().await;
            state.entries.get(key).cloned()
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
    let generation = cache.generation(key).await;
    if let Some(cached) = cache.get(key).await {
        return Ok(Some(cached));
    }

    let Some(source) = lookup().await else {
        return Ok(None);
    };

    // The close tombstone/generation may have changed during the lookup.
    if cache.generation(key).await != generation {
        return Ok(None);
    }

    cache
        .get_or_open_from_generation(key, generation, || open(source), discard)
        .await
}

/// How long a preflight plan stays valid before it must be computed again.
pub const PLAN_TTL: Duration = Duration::from_secs(10 * 60);

/// A browsing session cached for one terminal.
#[derive(Debug, Clone)]
struct BrowsingSession {
    /// Held next to the channel so the SSH connection outlives the terminal
    /// entry after a shell exit; it is released by `sftp_close` / tab close.
    client: Arc<SshClient>,
    sftp: SftpClient,
}

/// A plan waiting for `start`, with its expiry for the TTL check.
#[derive(Debug, Clone)]
struct StoredPlan {
    plan: TransferPlan,
    expires_at: Instant,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TaskState {
    Queued,
    Running,
}

#[derive(Clone)]
struct TaskControl {
    plan: TransferPlan,
    cancel: TransferCancel,
    /// Per-file tokens, including the currently active file. Mutated by
    /// `cancel_file` and by the worker as it advances through the plan.
    file_cancel: Arc<std::sync::Mutex<FileCancellation>>,
    events: EventSink,
    state: TaskState,
}

#[cfg(test)]
type BoxedTaskFuture = Pin<Box<dyn Future<Output = Result<TaskOutcome, CommandError>> + Send>>;

/// Test seam replacing the live SFTP execution in queue/cancel tests.
#[cfg(test)]
pub(crate) trait TestRunner: Send + Sync {
    fn run(
        &self,
        task_id: String,
        plan: TransferPlan,
        cancel: TransferCancel,
        events: EventSink,
    ) -> BoxedTaskFuture;
}

struct TransferRegistry {
    /// Terminal ids explicitly closed by `sftp_close`. Terminal ids are UUIDs
    /// and are never reused, so a tombstone is permanent. `start` checks it
    /// under the same lock as queue insertion so a close cannot race a start
    /// into a fresh queue on a closed tab.
    closed: Mutex<HashSet<String>>,
    plans: Mutex<HashMap<String, StoredPlan>>,
    tasks: Mutex<HashMap<String, TaskControl>>,
    queues: Mutex<HashMap<String, TaskQueue>>,
    #[cfg(test)]
    runner: Option<Arc<dyn TestRunner>>,
}

impl std::fmt::Debug for TransferRegistry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TransferRegistry").finish_non_exhaustive()
    }
}

impl Default for TransferRegistry {
    fn default() -> Self {
        TransferRegistry {
            closed: Mutex::new(HashSet::new()),
            plans: Mutex::new(HashMap::new()),
            tasks: Mutex::new(HashMap::new()),
            queues: Mutex::new(HashMap::new()),
            #[cfg(test)]
            runner: None,
        }
    }
}

/// Owns the browsing SFTP session for every live terminal, plus transfer plans
/// and the per-terminal execution queues.
#[derive(Debug, Clone)]
pub struct SftpManager {
    terminals: TerminalManager,
    cache: SessionCache<BrowsingSession>,
    transfers: Arc<TransferRegistry>,
}

impl SftpManager {
    pub fn new(terminals: TerminalManager) -> Self {
        SftpManager {
            terminals,
            cache: SessionCache::new(),
            transfers: Arc::new(TransferRegistry::default()),
        }
    }

    #[cfg(test)]
    fn with_runner(terminals: TerminalManager, runner: Arc<dyn TestRunner>) -> Self {
        let transfers = TransferRegistry {
            runner: Some(runner),
            ..TransferRegistry::default()
        };
        SftpManager {
            terminals,
            cache: SessionCache::new(),
            transfers: Arc::new(transfers),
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
        if self.is_closed(terminal_id).await {
            return Err(closed_terminal());
        }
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

        // A tab close racing the handshake may have tombstoned the terminal
        // after the generation check; never return or retain that session.
        if self.is_closed(terminal_id).await {
            if let Some(session) = self.cache.remove(terminal_id).await {
                tokio::spawn(async move {
                    let _ = session.sftp.close().await;
                });
            }
            return Err(closed_terminal());
        }

        match session {
            Some(session) => Ok(session.sftp),
            None => Err(CommandError::new("not_found", "终端不存在或已断开")),
        }
    }

    /// Returns the SSH connection for `terminal_id` without opening a second
    /// SSH session.
    ///
    /// The cached browsing session wins: after the shell exits the terminal
    /// entry may be gone while the connection is still alive for file work.
    /// Transfers use this handle to open their own dedicated SFTP channel.
    pub async fn client(&self, terminal_id: &str) -> Result<Arc<SshClient>, CommandError> {
        if self.is_closed(terminal_id).await {
            return Err(closed_terminal());
        }
        if let Some(session) = self.cache.get(terminal_id).await {
            return Ok(session.client);
        }
        let client = self
            .terminals
            .client(terminal_id)
            .await
            .ok_or_else(|| CommandError::new("not_found", "终端不存在或已断开"))?;
        if self.is_closed(terminal_id).await {
            return Err(closed_terminal());
        }
        Ok(client)
    }

    /// Whether a tab/session close already tombstoned this terminal id.
    async fn is_closed(&self, terminal_id: &str) -> bool {
        self.transfers.closed.lock().await.contains(terminal_id)
    }

    /// Scans a local upload source and stores the full plan for `start`.
    pub async fn preflight_upload(
        &self,
        terminal_id: &str,
        target_dir: &str,
        local_paths: &[String],
    ) -> Result<TransferPlanSummary, CommandError> {
        self.ensure_terminal_open(terminal_id).await?;
        let client = self.open(terminal_id).await?;
        let plan = plan_upload(&client, terminal_id, target_dir, local_paths).await?;
        self.store_plan(plan).await
    }

    /// Walks a remote download source and stores the full plan for `start`.
    pub async fn preflight_download(
        &self,
        terminal_id: &str,
        remote_path: &str,
        local_dir: &str,
    ) -> Result<TransferPlanSummary, CommandError> {
        self.ensure_terminal_open(terminal_id).await?;
        let client = self.open(terminal_id).await?;
        let plan = plan_download(&client, terminal_id, remote_path, local_dir).await?;
        self.store_plan(plan).await
    }

    /// Starts a stored plan and returns its task id immediately.
    ///
    /// `taskQueued` is emitted before this returns; execution continues in the
    /// background on the terminal's queue. The plan is released here, whether
    /// the task later succeeds, fails or is cancelled. A terminal explicitly
    /// closed by `sftp_close` is tombstoned and refuses new tasks.
    pub async fn start(&self, plan_id: &str, events: EventSink) -> Result<String, CommandError> {
        let (direction, total_files, total_bytes, task_id, start_now, terminal_id) = {
            // Keep the closed check and queue insertion under one lock so a
            // concurrent close cannot remove the queue between them.
            let closed = self.transfers.closed.lock().await;
            let mut plans = self.transfers.plans.lock().await;
            let Some(stored) = plans.remove(plan_id) else {
                return Err(expired_plan());
            };
            if Instant::now() >= stored.expires_at {
                return Err(expired_plan());
            }

            let plan = stored.plan;
            if closed.contains(&plan.terminal_id) {
                return Err(closed_terminal());
            }

            let direction = plan.direction();
            let total_files = plan.total_files;
            let total_bytes = plan.total_bytes;
            let task_id = uuid::Uuid::new_v4().to_string();
            let terminal_id = plan.terminal_id.clone();
            let task = TaskControl {
                plan,
                cancel: TransferCancel::new(),
                file_cancel: Arc::new(std::sync::Mutex::new(FileCancellation::new())),
                events: Arc::clone(&events),
                state: TaskState::Queued,
            };

            let start_now = {
                let mut tasks = self.transfers.tasks.lock().await;
                tasks.insert(task_id.clone(), task);

                let mut queues = self.transfers.queues.lock().await;
                let start_now = queues
                    .entry(terminal_id.clone())
                    .or_default()
                    .enqueue(task_id.clone());
                if start_now && let Some(control) = tasks.get_mut(&task_id) {
                    control.state = TaskState::Running;
                }
                start_now
            };

            (
                direction,
                total_files,
                total_bytes,
                task_id,
                start_now,
                terminal_id,
            )
        };

        log::info!(
            "sftp transfer queued: task={} terminal={} direction={:?} files={} bytes={}",
            task_id,
            terminal_id,
            direction,
            total_files,
            total_bytes
        );
        events(TransferEvent::TaskQueued {
            task_id: task_id.clone(),
            direction,
            total_files,
            total_bytes,
        });

        if start_now {
            self.spawn_task(task_id.clone());
        }
        Ok(task_id)
    }

    /// Releases a stored plan that the user chose not to start.
    ///
    /// Returns whether a plan was present. Repeated calls are no-ops so the
    /// frontend can discard on every dialog exit path.
    pub async fn discard_plan(&self, plan_id: &str) -> bool {
        self.transfers.plans.lock().await.remove(plan_id).is_some()
    }

    /// Cancels a queued or running task.
    ///
    /// Returns `false` when the id is unknown (already finished or cancelled).
    pub async fn cancel(&self, task_id: &str) -> bool {
        let cancelled_queued = {
            let mut tasks = self.transfers.tasks.lock().await;
            let mut queues = self.transfers.queues.lock().await;

            let Some(control) = tasks.get(task_id) else {
                return false;
            };

            match control.state {
                TaskState::Running => {
                    control.cancel.cancel();
                    log::info!("sftp transfer cancel requested: task={task_id}");
                    return true;
                }
                TaskState::Queued => {
                    let terminal_id = control.plan.terminal_id.clone();
                    let events = Arc::clone(&control.events);
                    if let Some(queue) = queues.get_mut(&terminal_id) {
                        queue.cancel_queued(task_id);
                    }
                    tasks.remove(task_id);
                    Some(events)
                }
            }
        };

        if let Some(events) = cancelled_queued {
            log::info!("sftp transfer cancelled: task={task_id}");
            events(TransferEvent::TaskCancelled {
                task_id: task_id.to_owned(),
            });
        }
        true
    }

    /// Cancels a single file inside a task without cancelling the task.
    ///
    /// A queued file is marked before it starts; an active file has its
    /// combined transfer token signalled so the core stops and removes its
    /// temporary file. The worker then emits `fileCancelled` and continues.
    /// Unknown task/file ids are no-ops for idempotent frontend cleanup.
    pub async fn cancel_file(&self, task_id: &str, file_id: &str) -> bool {
        let tasks = self.transfers.tasks.lock().await;
        let Some(control) = tasks.get(task_id) else {
            return false;
        };
        if !control
            .plan
            .files
            .iter()
            .any(|file| file.file_id == file_id)
        {
            return false;
        }

        control
            .file_cancel
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .cancel(file_id);
        true
    }

    /// Cancels every queued/running transfer for one terminal, releases its
    /// pending plans and tombstones the terminal id.
    ///
    /// Queued tasks are removed immediately; running tasks are signalled and
    /// finish asynchronously after cleaning up their temporary file.
    pub async fn cancel_terminal(&self, terminal_id: &str) {
        let cancelled_queued = {
            let mut closed = self.transfers.closed.lock().await;
            closed.insert(terminal_id.to_owned());

            let mut plans = self.transfers.plans.lock().await;
            plans.retain(|_, stored| stored.plan.terminal_id != terminal_id);

            let mut tasks = self.transfers.tasks.lock().await;
            let mut queues = self.transfers.queues.lock().await;
            queues.remove(terminal_id);

            let mut cancelled = Vec::new();
            let mut remove = Vec::new();
            for (task_id, control) in tasks.iter_mut() {
                if control.plan.terminal_id != terminal_id {
                    continue;
                }
                match control.state {
                    TaskState::Queued => {
                        cancelled.push((task_id.clone(), Arc::clone(&control.events)));
                        remove.push(task_id.clone());
                    }
                    TaskState::Running => control.cancel.cancel(),
                }
            }
            for task_id in remove {
                tasks.remove(&task_id);
            }
            cancelled
        };

        for (task_id, events) in cancelled_queued {
            events(TransferEvent::TaskCancelled { task_id });
        }
    }

    async fn ensure_terminal_open(&self, terminal_id: &str) -> Result<(), CommandError> {
        if self.is_closed(terminal_id).await {
            return Err(closed_terminal());
        }
        Ok(())
    }

    /// Drops the cached session for `terminal_id`, cancels its transfers and
    /// closes the browse channel best-effort.
    ///
    /// Unknown ids are a no-op so tab close, reconnect and repeated calls are
    /// all safe. A close that races the first open invalidates the in-flight
    /// handshake. Returns whether a session was cached.
    pub async fn close(&self, terminal_id: &str) -> bool {
        self.cancel_terminal(terminal_id).await;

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

    async fn store_plan(&self, plan: TransferPlan) -> Result<TransferPlanSummary, CommandError> {
        let plan_id = uuid::Uuid::new_v4().to_string();
        {
            let closed = self.transfers.closed.lock().await;
            if closed.contains(&plan.terminal_id) {
                return Err(closed_terminal());
            }
            let mut plans = self.transfers.plans.lock().await;
            let now = Instant::now();
            plans.retain(|_, stored| stored.expires_at > now);
            plans.insert(
                plan_id.clone(),
                StoredPlan {
                    plan: plan.clone(),
                    expires_at: now + PLAN_TTL,
                },
            );
        }

        Ok(TransferPlanSummary {
            plan_id,
            direction: plan.direction(),
            total_files: plan.total_files,
            total_bytes: plan.total_bytes,
            conflicts: plan.conflicts,
            warnings: plan.warnings,
        })
    }

    fn spawn_task(&self, task_id: String) {
        let manager = self.clone();
        tokio::spawn(async move {
            manager.run_task(task_id).await;
        });
    }

    async fn run_task(&self, task_id: String) {
        let control = {
            let tasks = self.transfers.tasks.lock().await;
            tasks.get(&task_id).cloned()
        };
        let Some(control) = control else {
            return;
        };

        let started = Instant::now();
        // A close can cancel a task after it was scheduled but before its
        // worker got polled. Do not open a network channel for it.
        if control.cancel.is_cancelled() {
            log::debug!("sftp transfer cancelled before start: task={task_id}");
            self.finish_task(&task_id, &control, TaskOutcome::Cancelled)
                .await;
            return;
        }

        (control.events)(TransferEvent::TaskStarted {
            task_id: task_id.clone(),
        });

        let outcome = self.execute_task(&task_id, &control).await;
        log::info!(
            "sftp transfer finished: task={} terminal={} direction={:?} files={} bytes={} elapsed_ms={} outcome={:?}",
            task_id,
            control.plan.terminal_id,
            control.plan.direction(),
            control.plan.total_files,
            control.plan.total_bytes,
            started.elapsed().as_millis(),
            outcome
        );
        self.finish_task(&task_id, &control, outcome).await;
    }

    async fn execute_task(&self, task_id: &str, control: &TaskControl) -> TaskOutcome {
        if control.cancel.is_cancelled() {
            return TaskOutcome::Cancelled;
        }

        #[cfg(test)]
        if let Some(runner) = self.transfers.runner.clone() {
            return match runner
                .run(
                    task_id.to_owned(),
                    control.plan.clone(),
                    control.cancel.clone(),
                    Arc::clone(&control.events),
                )
                .await
            {
                Ok(outcome) => outcome,
                Err(error) => TaskOutcome::Failed {
                    message: error.message,
                },
            };
        }

        let client = match self.client(&control.plan.terminal_id).await {
            Ok(client) => client,
            Err(error) => {
                return TaskOutcome::Failed {
                    message: error.message,
                };
            }
        };
        let sftp = match client.open_sftp().await {
            Ok(sftp) => sftp,
            Err(error) => {
                return TaskOutcome::Failed {
                    message: CommandError::from(error).message,
                };
            }
        };

        let outcome = worker::execute_plan(
            &sftp,
            &control.plan,
            task_id,
            &control.cancel,
            &control.file_cancel,
            &control.events,
        )
        .await;
        let _ = sftp.close().await;

        match outcome {
            Ok(outcome) => outcome,
            Err(error) => TaskOutcome::Failed {
                message: error.message,
            },
        }
    }

    async fn finish_task(&self, task_id: &str, control: &TaskControl, outcome: TaskOutcome) {
        let next = {
            let mut tasks = self.transfers.tasks.lock().await;
            let mut queues = self.transfers.queues.lock().await;

            tasks.remove(task_id);
            let next = queues
                .get_mut(&control.plan.terminal_id)
                .and_then(|queue| queue.finish(task_id));
            if let Some(next_id) = &next
                && let Some(next_control) = tasks.get_mut(next_id)
            {
                next_control.state = TaskState::Running;
            }
            next
        };

        match outcome {
            TaskOutcome::Done {
                files,
                skipped,
                failed,
            } => (control.events)(TransferEvent::TaskDone {
                task_id: task_id.to_owned(),
                files,
                skipped,
                failed,
            }),
            TaskOutcome::Cancelled => (control.events)(TransferEvent::TaskCancelled {
                task_id: task_id.to_owned(),
            }),
            TaskOutcome::Failed { message } => (control.events)(TransferEvent::TaskFailed {
                task_id: task_id.to_owned(),
                message,
            }),
        }

        if let Some(next) = next {
            self.spawn_task(next);
        }
    }
}

fn expired_plan() -> CommandError {
    CommandError::new("sftp_plan_expired", "传输计划已过期或已使用")
}

fn closed_terminal() -> CommandError {
    CommandError::new("not_found", "终端已关闭或已断开")
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::Mutex as StdMutex;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::{Duration, Instant};

    use tokio::sync::Notify;
    use tokio::time::timeout;

    use super::{
        BoxedTaskFuture, SessionCache, SftpManager, StoredPlan, TaskOutcome, TestRunner,
        TransferEvent, TransferPlan, open_with_cache,
    };
    use crate::sftp::worker::EventSink;
    use crate::sftp::{PlanFile, PlanKind, TransferDirection};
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
    async fn cache_discards_a_close_that_races_the_terminal_lookup() {
        let cache = SessionCache::<FakeSession>::new();
        let closer = cache.clone();
        let opened = Arc::new(AtomicUsize::new(0));
        let opened_sink = Arc::clone(&opened);

        let result = open_with_cache(
            &cache,
            "t1",
            || async move {
                // `sftp_close` arrives after the first cache lookup but before
                // the terminal lookup hands out its client.
                assert!(closer.remove("t1").await.is_none());
                Some(1)
            },
            move |_| {
                let opened = Arc::clone(&opened_sink);
                async move {
                    opened.fetch_add(1, Ordering::SeqCst);
                    Ok::<_, &'static str>(fake(9))
                }
            },
            |_| async {},
        )
        .await
        .unwrap();

        assert!(
            result.is_none(),
            "a close during the lookup must cancel the pending open"
        );
        assert_eq!(
            opened.load(Ordering::SeqCst),
            0,
            "no SFTP channel should open after the close generation changed"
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

    #[derive(Default)]
    struct BlockingRunner {
        started: Arc<Notify>,
        finish: Arc<Notify>,
    }

    impl TestRunner for BlockingRunner {
        fn run(
            &self,
            _task_id: String,
            _plan: TransferPlan,
            cancel: quickshell_core::TransferCancel,
            _events: EventSink,
        ) -> BoxedTaskFuture {
            let started = Arc::clone(&self.started);
            let finish = Arc::clone(&self.finish);
            Box::pin(async move {
                started.notify_one();
                loop {
                    if cancel.is_cancelled() {
                        return Ok(TaskOutcome::Cancelled);
                    }
                    if timeout(Duration::from_millis(5), finish.notified())
                        .await
                        .is_ok()
                    {
                        return if cancel.is_cancelled() {
                            Ok(TaskOutcome::Cancelled)
                        } else {
                            Ok(TaskOutcome::Done {
                                files: 1,
                                skipped: 0,
                                failed: 0,
                            })
                        };
                    }
                }
            })
        }
    }

    fn plan(terminal_id: &str) -> TransferPlan {
        TransferPlan {
            terminal_id: terminal_id.into(),
            direction: TransferDirection::Upload,
            kind: PlanKind::Upload {
                target_dir: "/remote".into(),
                remote_dirs: Vec::new(),
            },
            files: Vec::new(),
            total_files: 0,
            total_bytes: 0,
            conflicts: Vec::new(),
            warnings: Vec::new(),
        }
    }

    fn plan_with_files(terminal_id: &str, files: &[&str]) -> TransferPlan {
        let mut plan = plan(terminal_id);
        plan.files = files
            .iter()
            .map(|file_id| PlanFile {
                file_id: (*file_id).into(),
                name: format!("{file_id}.txt"),
                local_path: std::path::PathBuf::from(format!("C:/tmp/{file_id}.txt")),
                remote_path: format!("/remote/{file_id}.txt"),
                size: 1,
            })
            .collect();
        plan.total_files = files.len() as u64;
        plan.total_bytes = files.len() as u64;
        plan
    }

    async fn store(manager: &SftpManager, terminal_id: &str) -> String {
        manager
            .store_plan(plan(terminal_id))
            .await
            .expect("a valid plan must be stored")
            .plan_id
    }

    fn collector() -> (EventSink, Arc<StdMutex<Vec<TransferEvent>>>) {
        let events = Arc::new(StdMutex::new(Vec::new()));
        let sink = Arc::clone(&events);
        (
            Arc::new(move |event| sink.lock().unwrap().push(event)),
            events,
        )
    }

    async fn wait_for(
        events: &Arc<StdMutex<Vec<TransferEvent>>>,
        predicate: impl Fn(&TransferEvent) -> bool,
    ) -> TransferEvent {
        timeout(Duration::from_secs(2), async {
            loop {
                if let Some(event) = events
                    .lock()
                    .unwrap()
                    .iter()
                    .find(|event| predicate(event))
                    .cloned()
                {
                    return event;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("the expected transfer event must arrive")
    }

    fn event_count(
        events: &Arc<StdMutex<Vec<TransferEvent>>>,
        predicate: impl Fn(&TransferEvent) -> bool,
    ) -> usize {
        events
            .lock()
            .unwrap()
            .iter()
            .filter(|event| predicate(event))
            .count()
    }

    #[tokio::test]
    async fn expired_plan_start_is_rejected() {
        let manager = SftpManager::new(TerminalManager::default());
        let plan_id = "expired-plan".to_string();
        manager.transfers.plans.lock().await.insert(
            plan_id.clone(),
            StoredPlan {
                plan: plan("t1"),
                // No subtraction from `Instant::now`: this is expired on every
                // platform, even when the process started less than PLAN_TTL
                // after boot.
                expires_at: Instant::now(),
            },
        );

        let (sink, events) = collector();
        let error = manager.start(&plan_id, sink).await.unwrap_err();
        assert_eq!(error.code, "sftp_plan_expired");
        assert!(
            events.lock().unwrap().is_empty(),
            "an expired plan must not emit taskQueued"
        );
        assert!(manager.transfers.plans.lock().await.is_empty());
    }

    #[tokio::test]
    async fn discarded_plan_is_released_idempotently() {
        let manager = SftpManager::new(TerminalManager::default());
        let plan_id = store(&manager, "t1").await;

        assert!(manager.discard_plan(&plan_id).await);
        assert!(
            !manager.discard_plan(&plan_id).await,
            "discarding twice must be a no-op"
        );

        let (sink, events) = collector();
        let error = manager.start(&plan_id, sink).await.unwrap_err();
        assert_eq!(error.code, "sftp_plan_expired");
        assert!(events.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn start_after_close_is_rejected_even_with_a_stored_plan() {
        let manager = SftpManager::new(TerminalManager::default());
        assert!(!manager.close("t1").await, "no browse session was cached");

        // Simulate a plan that was already handed to start when close won the
        // race: it must still be refused by the tombstone. Insert directly:
        // `store_plan` would also refuse because the terminal is closed.
        let plan_id = "raced-plan".to_string();
        manager.transfers.plans.lock().await.insert(
            plan_id.clone(),
            StoredPlan {
                plan: plan("t1"),
                expires_at: Instant::now() + Duration::from_secs(60),
            },
        );
        let (sink, events) = collector();
        let error = manager.start(&plan_id, sink).await.unwrap_err();
        assert_eq!(error.code, "not_found");
        assert!(
            events.lock().unwrap().is_empty(),
            "a closed terminal must not emit taskQueued"
        );

        let other_plan = "second-raced-plan".to_string();
        manager.transfers.plans.lock().await.insert(
            other_plan.clone(),
            StoredPlan {
                plan: plan("t1"),
                expires_at: Instant::now() + Duration::from_secs(60),
            },
        );
        let (sink, events) = collector();
        let error = manager.start(&other_plan, sink).await.unwrap_err();
        assert_eq!(error.code, "not_found");
        assert!(events.lock().unwrap().is_empty());

        let error = manager.store_plan(plan("t1")).await.unwrap_err();
        assert_eq!(
            error.code, "not_found",
            "a preflight that races close must not store a new plan"
        );
    }

    #[tokio::test]
    async fn close_releases_only_the_closed_terminals_plans() {
        let manager = SftpManager::new(TerminalManager::default());
        let closed_plan = store(&manager, "t1").await;
        let kept_plan = store(&manager, "t2").await;

        manager.close("t1").await;

        let plans = manager.transfers.plans.lock().await;
        assert!(!plans.contains_key(&closed_plan));
        assert!(plans.contains_key(&kept_plan));
    }

    #[tokio::test]
    async fn queue_serializes_tasks_per_terminal_and_removes_cancelled_queued() {
        let runner = Arc::new(BlockingRunner::default());
        let manager = SftpManager::with_runner(TerminalManager::default(), runner.clone());
        let (sink, events) = collector();

        let first_plan = store(&manager, "t1").await;
        let first = manager.start(&first_plan, Arc::clone(&sink)).await.unwrap();
        wait_for(
            &events,
            |event| matches!(event, TransferEvent::TaskStarted { task_id } if task_id == &first),
        )
        .await;

        let second_plan = store(&manager, "t1").await;
        let second = manager
            .start(&second_plan, Arc::clone(&sink))
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(
            event_count(&events, |event| matches!(
                event,
                TransferEvent::TaskStarted { task_id } if task_id == &second
            )),
            0,
            "the second task must wait for the first one"
        );

        assert!(manager.cancel(&second).await);
        wait_for(
            &events,
            |event| matches!(event, TransferEvent::TaskCancelled { task_id } if task_id == &second),
        )
        .await;

        runner.finish.notify_one();
        wait_for(
            &events,
            |event| matches!(event, TransferEvent::TaskDone { task_id, .. } if task_id == &first),
        )
        .await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(
            event_count(&events, |event| matches!(
                event,
                TransferEvent::TaskStarted { task_id } if task_id == &second
            )),
            0,
            "a cancelled queued task must never start"
        );

        let queued = events
            .lock()
            .unwrap()
            .iter()
            .find_map(|event| match event {
                TransferEvent::TaskQueued {
                    task_id,
                    direction,
                    total_files,
                    total_bytes,
                } if task_id == &first => Some((*direction, *total_files, *total_bytes)),
                _ => None,
            })
            .expect("taskQueued must be emitted immediately");
        assert_eq!(queued, (TransferDirection::Upload, 0, 0));
    }

    #[tokio::test]
    async fn a_second_terminal_starts_while_the_first_is_running() {
        let runner = Arc::new(BlockingRunner::default());
        let manager = SftpManager::with_runner(TerminalManager::default(), runner);
        let (sink, events) = collector();

        let first_plan = store(&manager, "t1").await;
        let first = manager.start(&first_plan, Arc::clone(&sink)).await.unwrap();
        wait_for(
            &events,
            |event| matches!(event, TransferEvent::TaskStarted { task_id } if task_id == &first),
        )
        .await;

        let second_plan = store(&manager, "t2").await;
        let second = manager
            .start(&second_plan, Arc::clone(&sink))
            .await
            .unwrap();
        wait_for(
            &events,
            |event| matches!(event, TransferEvent::TaskQueued { task_id, .. } if task_id == &second),
        )
        .await;
        wait_for(
            &events,
            |event| matches!(event, TransferEvent::TaskStarted { task_id } if task_id == &second),
        )
        .await;
        assert_eq!(
            event_count(&events, |event| matches!(
                event,
                TransferEvent::TaskDone { .. }
            )),
            0,
            "the first terminal's task must still be running"
        );

        assert!(manager.cancel(&first).await);
        assert!(manager.cancel(&second).await);
        wait_for(
            &events,
            |event| matches!(event, TransferEvent::TaskCancelled { task_id } if task_id == &first),
        )
        .await;
        wait_for(
            &events,
            |event| matches!(event, TransferEvent::TaskCancelled { task_id } if task_id == &second),
        )
        .await;
    }

    #[tokio::test]
    async fn start_with_a_missing_terminal_reports_task_failed() {
        let manager = SftpManager::new(TerminalManager::default());
        let plan_id = store(&manager, "missing").await;
        let (sink, events) = collector();

        let task_id = manager.start(&plan_id, sink).await.unwrap();
        wait_for(
            &events,
            |event| matches!(event, TransferEvent::TaskStarted { task_id: id } if id == &task_id),
        )
        .await;
        let failed = wait_for(
            &events,
            |event| matches!(event, TransferEvent::TaskFailed { task_id: id, .. } if id == &task_id),
        )
        .await;
        match failed {
            TransferEvent::TaskFailed { message, .. } => {
                assert!(message.contains("终端"), "message: {message}");
            }
            other => panic!("unexpected event: {other:?}"),
        }
    }

    #[tokio::test]
    async fn cancel_file_is_scoped_to_one_task_and_file() {
        let runner = Arc::new(BlockingRunner::default());
        let manager = SftpManager::with_runner(TerminalManager::default(), runner);
        let (sink, events) = collector();

        let plan_id = manager
            .store_plan(plan_with_files("t1", &["f1", "f2"]))
            .await
            .unwrap()
            .plan_id;
        let task_id = manager.start(&plan_id, sink).await.unwrap();
        wait_for(
            &events,
            |event| matches!(event, TransferEvent::TaskStarted { task_id: id } if id == &task_id),
        )
        .await;

        assert!(manager.cancel_file(&task_id, "f1").await);
        assert!(
            manager.cancel_file(&task_id, "f1").await,
            "file cancellation must be idempotent"
        );
        assert!(!manager.cancel_file(&task_id, "missing").await);
        assert!(!manager.cancel_file("missing-task", "f1").await);
        assert_eq!(
            event_count(&events, |event| matches!(
                event,
                TransferEvent::TaskCancelled { .. }
            )),
            0,
            "cancelling one file must not cancel the task"
        );

        assert!(manager.cancel(&task_id).await);
        wait_for(
            &events,
            |event| matches!(event, TransferEvent::TaskCancelled { task_id: id } if id == &task_id),
        )
        .await;
    }

    #[tokio::test]
    async fn cancelling_a_running_task_emits_task_cancelled() {
        let runner = Arc::new(BlockingRunner::default());
        let manager = SftpManager::with_runner(TerminalManager::default(), runner);
        let (sink, events) = collector();

        let plan_id = store(&manager, "t1").await;
        let task_id = manager.start(&plan_id, sink).await.unwrap();
        wait_for(
            &events,
            |event| matches!(event, TransferEvent::TaskStarted { task_id: id } if id == &task_id),
        )
        .await;

        assert!(manager.cancel(&task_id).await);
        wait_for(
            &events,
            |event| matches!(event, TransferEvent::TaskCancelled { task_id: id } if id == &task_id),
        )
        .await;
        assert_eq!(
            event_count(&events, |event| matches!(
                event,
                TransferEvent::TaskDone { .. }
            )),
            0,
            "a cancelled task must not also finish successfully"
        );
        assert_eq!(
            event_count(&events, |event| matches!(
                event,
                TransferEvent::FileCancelled { .. }
            )),
            0,
            "task cancellation must not be reported as file cancellation"
        );
        assert!(!manager.cancel(&task_id).await, "cancel must be idempotent");
    }

    #[tokio::test]
    async fn closing_a_terminal_cancels_its_tasks() {
        let runner = Arc::new(BlockingRunner::default());
        let manager = SftpManager::with_runner(TerminalManager::default(), runner);
        let (sink, events) = collector();

        let plan_id = store(&manager, "t1").await;
        let task_id = manager.start(&plan_id, sink).await.unwrap();
        wait_for(
            &events,
            |event| matches!(event, TransferEvent::TaskStarted { task_id: id } if id == &task_id),
        )
        .await;

        assert!(!manager.close("t1").await, "no browse session was cached");
        wait_for(
            &events,
            |event| matches!(event, TransferEvent::TaskCancelled { task_id: id } if id == &task_id),
        )
        .await;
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
                proxy: None,
                keepalive: None,
            },
            KnownHosts {
                path: dir.path().join("known_hosts"),
                trust_new: true,
                trusted: Vec::new(),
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

        // Transfers can still get the cached connection after the shell exits.
        assert!(
            manager.client("t-live").await.is_ok(),
            "the cached SSH connection must outlive the terminal entry"
        );

        // The cached browsing session still serves the file tree.
        let cached = manager.open("t-live").await.unwrap();
        assert_eq!(cached.canonicalize(".").await.unwrap(), home);

        assert!(manager.close("t-live").await);
        assert!(!manager.close("t-live").await);
        assert_eq!(manager.open("t-live").await.unwrap_err().code, "not_found");
    }
}
