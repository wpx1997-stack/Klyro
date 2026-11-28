//! Port-forward lifecycle and runtime state.
//!
//! Each session with at least one live terminal owns a dedicated SSH
//! connection for forwarding. Rules are started locally/remotely by this
//! module; the manager serializes state updates and tears everything down when
//! the last terminal lease disappears.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use quickshell_core::{IncomingTunnel, SshClient, read_request, write_failure, write_success};
use quickshell_store::{Forward, ForwardType};
use serde::Serialize;
use tokio::io::{AsyncRead, AsyncWrite, copy_bidirectional};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Mutex, mpsc, watch};
use tokio::task::{JoinHandle, JoinSet};

use crate::error::CommandError;
use crate::services::connection::{ConnectionPlan, connect_plan};

const MAX_CONNECTIONS: usize = 64;
const CONNECTION_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
const STOP_TIMEOUT: Duration = Duration::from_secs(1);

/// Unique across host recreations. A per-session generation counter resets to
/// zero when the last terminal closes, so stale async work could otherwise
/// install into a fresh host.
static NEXT_HOST_ID: AtomicU64 = AtomicU64::new(1);

fn next_host_id() -> u64 {
    NEXT_HOST_ID.fetch_add(1, Ordering::Relaxed)
}

/// Runtime state shown in the network popover.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ForwardState {
    Offline,
    Stopped,
    Starting,
    Running,
    Stopping,
    Error,
}

/// One rule's runtime status. Definitions stay in SQLite.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForwardRuntime {
    pub forward_id: String,
    pub state: ForwardState,
    pub message: Option<String>,
}

/// One live session and its rule states.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionRuntime {
    pub session_id: String,
    pub session_name: String,
    pub connected: bool,
    pub forwards: Vec<ForwardRuntime>,
}

#[async_trait]
pub trait ForwardTransport: Send + Sync {
    async fn direct_tcpip(
        &self,
        host: &str,
        port: u16,
    ) -> Result<Box<dyn quickshell_core::AsyncStream>, CommandError>;
    async fn tcpip_forward(&self, bind: &str, port: u16) -> Result<u32, CommandError>;
    async fn cancel_tcpip_forward(&self, bind: &str, port: u16) -> Result<(), CommandError>;
    fn take_incoming_tunnels(&self) -> Option<mpsc::UnboundedReceiver<IncomingTunnel>>;
    fn is_closed(&self) -> bool;
}

#[async_trait]
impl ForwardTransport for SshClient {
    async fn direct_tcpip(
        &self,
        host: &str,
        port: u16,
    ) -> Result<Box<dyn quickshell_core::AsyncStream>, CommandError> {
        SshClient::direct_tcpip(self, host, port)
            .await
            .map_err(CommandError::from_core)
    }

    async fn tcpip_forward(&self, bind: &str, port: u16) -> Result<u32, CommandError> {
        SshClient::tcpip_forward(self, bind, port)
            .await
            .map_err(|error| remote_forward_error(bind, port, error))
    }

    async fn cancel_tcpip_forward(&self, bind: &str, port: u16) -> Result<(), CommandError> {
        SshClient::cancel_tcpip_forward(self, bind, port)
            .await
            .map_err(|error| remote_forward_error(bind, port, error))
    }

    fn take_incoming_tunnels(&self) -> Option<mpsc::UnboundedReceiver<IncomingTunnel>> {
        SshClient::take_incoming_tunnels(self)
    }

    fn is_closed(&self) -> bool {
        SshClient::is_closed(self)
    }
}

fn network_host(host: &str) -> &str {
    host.trim().trim_start_matches('[').trim_end_matches(']')
}

fn remote_forward_error(bind: &str, port: u16, error: quickshell_core::CoreError) -> CommandError {
    CommandError::new(
        "forward",
        format!("远端端口转发失败（{bind}:{port}）：{error}"),
    )
}

struct RunningForward {
    cancel: watch::Sender<bool>,
    task: JoinHandle<()>,
    remote: Option<RemoteRunning>,
}

struct RemoteRunning {
    bind: String,
    connected_port: u16,
    transport: Arc<dyn ForwardTransport>,
    routes: Arc<std::sync::Mutex<HashMap<u16, mpsc::UnboundedSender<IncomingTunnel>>>>,
}

struct RuleRuntime {
    definition: Forward,
    state: ForwardState,
    message: Option<String>,
    running: Option<RunningForward>,
}

struct SessionForwardHost {
    host_id: u64,
    leases: HashSet<String>,
    plan: Arc<ConnectionPlan>,
    transport: Option<Arc<dyn ForwardTransport>>,
    connect_task: Option<JoinHandle<()>>,
    monitor_task: Option<JoinHandle<()>>,
    dispatcher_task: Option<JoinHandle<()>>,
    incoming_routes: Arc<std::sync::Mutex<HashMap<u16, mpsc::UnboundedSender<IncomingTunnel>>>>,
    generation: u64,
    rules: HashMap<String, RuleRuntime>,
    manually_stopped: HashSet<String>,
    pending_starts: HashSet<String>,
    client_error: Option<String>,
}

type ConnectFuture =
    Pin<Box<dyn Future<Output = Result<Arc<dyn ForwardTransport>, CommandError>> + Send>>;
type Connector = dyn Fn(Arc<ConnectionPlan>) -> ConnectFuture + Send + Sync;

/// Per-session forwarding host. Cloning is cheap; all state is shared.
#[derive(Clone)]
pub struct ForwardManager {
    inner: Arc<Mutex<HashMap<String, SessionForwardHost>>>,
    known_hosts_lock: Arc<tokio::sync::Mutex<()>>,
    /// Test seam for deterministic connect races; production leaves it empty.
    connector: Option<Arc<Connector>>,
}

impl ForwardManager {
    pub fn new(known_hosts_lock: Arc<tokio::sync::Mutex<()>>) -> Self {
        ForwardManager {
            inner: Arc::new(Mutex::new(HashMap::new())),
            known_hosts_lock,
            connector: None,
        }
    }

    #[cfg(test)]
    fn with_connector(
        known_hosts_lock: Arc<tokio::sync::Mutex<()>>,
        connector: Arc<Connector>,
    ) -> Self {
        ForwardManager {
            inner: Arc::new(Mutex::new(HashMap::new())),
            known_hosts_lock,
            connector: Some(connector),
        }
    }

    /// Registers one terminal lease and starts enabled rules for a new host.
    pub async fn acquire(
        &self,
        terminal_id: String,
        plan: Arc<ConnectionPlan>,
        forwards: Vec<Forward>,
    ) {
        let session_id = plan.session_id.clone();
        let mut to_start = Vec::new();
        let mut spawn_connect = false;
        {
            let mut hosts = self.inner.lock().await;
            let host = hosts
                .entry(session_id.clone())
                .or_insert_with(|| SessionForwardHost {
                    host_id: next_host_id(),
                    leases: HashSet::new(),
                    plan: Arc::clone(&plan),
                    transport: None,
                    connect_task: None,
                    monitor_task: None,
                    dispatcher_task: None,
                    incoming_routes: Arc::new(std::sync::Mutex::new(HashMap::new())),
                    generation: 0,
                    rules: HashMap::new(),
                    manually_stopped: HashSet::new(),
                    pending_starts: HashSet::new(),
                    client_error: None,
                });
            host.plan = Arc::clone(&plan);
            host.leases.insert(terminal_id);

            for forward in forwards {
                if let Some(rule) = host.rules.get_mut(&forward.id) {
                    rule.definition = forward;
                    continue;
                }
                let state = if forward.enabled {
                    ForwardState::Starting
                } else {
                    ForwardState::Stopped
                };
                host.rules.insert(
                    forward.id.clone(),
                    RuleRuntime {
                        definition: forward,
                        state,
                        message: None,
                        running: None,
                    },
                );
            }

            if host.transport.is_some() {
                for rule in host.rules.values_mut() {
                    if rule.state == ForwardState::Starting && rule.definition.enabled {
                        rule.state = ForwardState::Starting;
                        to_start.push(rule.definition.clone());
                    }
                }
            } else if host.connect_task.is_none()
                && host
                    .rules
                    .values()
                    .any(|rule| rule.state == ForwardState::Starting)
            {
                spawn_connect = true;
            }
        }

        if spawn_connect {
            self.spawn_connect(session_id, Arc::clone(&plan)).await;
        }
        for forward in to_start {
            let _ = self.start_rule(&plan.session_id, forward).await;
        }
    }

    /// Removes a terminal lease; the last one tears the whole host down.
    pub async fn release(&self, terminal_id: &str) {
        let removed = {
            let mut hosts = self.inner.lock().await;
            let session_id = hosts
                .iter()
                .find(|(_, host)| host.leases.contains(terminal_id))
                .map(|(id, _)| id.clone());
            let Some(session_id) = session_id else {
                return;
            };
            let host = hosts.get_mut(&session_id).expect("host exists");
            host.leases.remove(terminal_id);
            if host.leases.is_empty() {
                hosts.remove(&session_id)
            } else {
                None
            }
        };
        if let Some(host) = removed {
            self.teardown(host).await;
        }
    }

    /// Starts one rule, reconnecting the forwarding host when necessary.
    pub async fn start(
        &self,
        session_id: &str,
        forward: Forward,
        plan: Arc<ConnectionPlan>,
    ) -> Result<(), CommandError> {
        let forward_id = forward.id.clone();
        let forward_type = forward.r#type;
        let mut spawn_connect = false;
        let mut direct_start = None;
        let mut stale_runnings = Vec::new();
        let mut stale_transport = None;
        {
            let mut hosts = self.inner.lock().await;
            let host = hosts
                .get_mut(session_id)
                .filter(|host| !host.leases.is_empty())
                .ok_or_else(|| CommandError::new("not_found", "会话未连接"))?;
            host.plan = Arc::clone(&plan);
            host.manually_stopped.remove(&forward_id);
            host.pending_starts.insert(forward_id.clone());

            match host.rules.get_mut(&forward_id) {
                Some(rule) => {
                    rule.definition = forward.clone();
                    if matches!(rule.state, ForwardState::Running | ForwardState::Starting) {
                        return Ok(());
                    }
                    rule.state = ForwardState::Starting;
                    rule.message = None;
                }
                None => {
                    host.rules.insert(
                        forward_id.clone(),
                        RuleRuntime {
                            definition: forward.clone(),
                            state: ForwardState::Starting,
                            message: None,
                            running: None,
                        },
                    );
                }
            }

            if host
                .transport
                .as_ref()
                .is_some_and(|client| client.is_closed())
            {
                host.generation += 1;
                if let Some(task) = host.connect_task.take() {
                    task.abort();
                }
                if let Some(task) = host.monitor_task.take() {
                    task.abort();
                }
                if let Some(task) = host.dispatcher_task.take() {
                    task.abort();
                }
                if let Ok(mut routes) = host.incoming_routes.lock() {
                    routes.clear();
                }
                stale_transport = host.transport.take();
                stale_runnings = take_runnings(host);
                for (rule_id, rule) in host.rules.iter_mut() {
                    if rule.definition.enabled && !host.manually_stopped.contains(rule_id) {
                        rule.state = ForwardState::Starting;
                        rule.message = None;
                    } else if rule.state == ForwardState::Running {
                        rule.state = ForwardState::Stopped;
                    }
                }
            }

            if host.transport.is_none() {
                if host.connect_task.is_none() {
                    spawn_connect = true;
                }
            } else {
                direct_start = Some(forward);
            }
        }

        log::info!(
            "forward {} starting: session={} type={:?}",
            forward_id,
            session_id,
            forward_type
        );
        stop_runnings(stale_runnings).await;
        drop(stale_transport);
        if spawn_connect {
            self.spawn_connect(session_id.to_owned(), plan).await;
        }
        if let Some(forward) = direct_start {
            self.start_rule(session_id, forward).await?;
        }
        Ok(())
    }

    /// Stops one rule (including a pending auto-start).
    pub async fn stop(&self, session_id: &str, forward_id: &str) {
        let (running, generation) = {
            let mut hosts = self.inner.lock().await;
            let Some(host) = hosts.get_mut(session_id) else {
                return;
            };
            host.manually_stopped.insert(forward_id.to_owned());
            host.pending_starts.remove(forward_id);
            let generation = host.generation;
            let running = host.rules.get_mut(forward_id).and_then(|rule| {
                rule.running.take().inspect(|_| {
                    rule.state = ForwardState::Stopping;
                })
            });
            if running.is_none()
                && let Some(rule) = host.rules.get_mut(forward_id)
            {
                rule.state = ForwardState::Stopped;
                rule.message = None;
            }
            (running, generation)
        };

        if let Some(running) = running {
            stop_running(running).await;
            let mut hosts = self.inner.lock().await;
            if let Some(host) = hosts.get_mut(session_id)
                && host.generation == generation
                && let Some(rule) = host.rules.get_mut(forward_id)
                && rule.state == ForwardState::Stopping
            {
                rule.state = ForwardState::Stopped;
            }
            drop(hosts);
            log::info!("forward {} stopped: session={}", forward_id, session_id);
        }
    }

    /// Stops all rules and drops the forwarding connection after a
    /// connection-relevant session edit, while keeping terminal leases.
    pub async fn reset(&self, session_id: &str) {
        let (transport, runnings) = {
            let mut hosts = self.inner.lock().await;
            let Some(host) = hosts.get_mut(session_id) else {
                return;
            };
            host.generation += 1;
            if let Some(task) = host.connect_task.take() {
                task.abort();
            }
            if let Some(task) = host.monitor_task.take() {
                task.abort();
            }
            if let Some(task) = host.dispatcher_task.take() {
                task.abort();
            }
            if let Ok(mut routes) = host.incoming_routes.lock() {
                routes.clear();
            }
            let transport = host.transport.take();
            let runnings = take_runnings(host);
            host.manually_stopped.clear();
            host.pending_starts.clear();
            host.client_error = None;
            for rule in host.rules.values_mut() {
                rule.state = ForwardState::Stopped;
                rule.message = None;
            }
            (transport, runnings)
        };
        stop_runnings(runnings).await;
        drop(transport);
    }

    /// Removes all runtime forwarding state for a deleted session.
    pub async fn remove_session(&self, session_id: &str) {
        let host = self.inner.lock().await.remove(session_id);
        if let Some(host) = host {
            self.teardown(host).await;
        }
    }

    /// Returns the current live session states.
    pub async fn runtime(&self) -> Vec<SessionRuntime> {
        let hosts = self.inner.lock().await;
        hosts
            .iter()
            .map(|(session_id, host)| SessionRuntime {
                session_id: session_id.clone(),
                session_name: host.plan.session_name.clone(),
                connected: !host.leases.is_empty(),
                forwards: host
                    .rules
                    .values()
                    .map(|rule| ForwardRuntime {
                        forward_id: rule.definition.id.clone(),
                        state: rule.state,
                        message: rule.message.clone().or_else(|| {
                            (rule.state == ForwardState::Error)
                                .then(|| host.client_error.clone())
                                .flatten()
                        }),
                    })
                    .collect(),
            })
            .collect()
    }

    async fn spawn_connect(&self, session_id: String, plan: Arc<ConnectionPlan>) {
        let mut hosts = self.inner.lock().await;
        let Some(host) = hosts.get_mut(&session_id) else {
            return;
        };
        if host.transport.is_some() || host.connect_task.is_some() {
            return;
        }
        let generation = host.generation;
        let host_id = host.host_id;
        let manager = self.clone();
        host.connect_task = Some(tokio::spawn(async move {
            manager
                .run_connect(session_id, host_id, generation, plan)
                .await;
        }));
    }

    async fn run_connect(
        &self,
        session_id: String,
        host_id: u64,
        generation: u64,
        plan: Arc<ConnectionPlan>,
    ) {
        {
            let hosts = self.inner.lock().await;
            let Some(host) = hosts.get(&session_id) else {
                return;
            };
            if host.host_id != host_id || host.generation != generation {
                return;
            }
        }

        let result = match &self.connector {
            Some(connector) => connector(Arc::clone(&plan)).await,
            None => connect_plan(&plan, &self.known_hosts_lock)
                .await
                .map(|client| Arc::new(client) as Arc<dyn ForwardTransport>),
        };
        let mut to_start = Vec::new();
        {
            let mut hosts = self.inner.lock().await;
            let Some(host) = hosts.get_mut(&session_id) else {
                return;
            };
            if host.host_id != host_id || host.generation != generation {
                return;
            }
            match result {
                Ok(transport) => {
                    host.transport = Some(Arc::clone(&transport));
                    host.client_error = None;
                    log::info!("forward host connected: session={session_id}");
                    let manager = self.clone();
                    let watcher = Arc::clone(&transport);
                    let session = session_id.clone();
                    host.monitor_task = Some(tokio::spawn(async move {
                        manager
                            .monitor_transport(session, host_id, generation, watcher)
                            .await;
                    }));
                    for rule in host.rules.values_mut() {
                        if rule.state != ForwardState::Starting {
                            continue;
                        }
                        if host.manually_stopped.contains(&rule.definition.id) {
                            rule.state = ForwardState::Stopped;
                            continue;
                        }
                        if rule.definition.enabled
                            || host.pending_starts.contains(&rule.definition.id)
                        {
                            to_start.push(rule.definition.clone());
                        } else {
                            rule.state = ForwardState::Stopped;
                        }
                    }
                }
                Err(error) => {
                    log::warn!(
                        "forward host connect failed: session={} code={}",
                        session_id,
                        error.code
                    );
                    host.client_error = Some(error.message.clone());
                    host.connect_task = None;
                    for rule in host.rules.values_mut() {
                        if rule.state == ForwardState::Starting {
                            rule.state = ForwardState::Error;
                            rule.message = Some(error.message.clone());
                        }
                    }
                }
            }
        }

        for forward in to_start {
            let _ = self.start_rule(&session_id, forward).await;
        }

        let mut hosts = self.inner.lock().await;
        if let Some(host) = hosts.get_mut(&session_id)
            && host.host_id == host_id
            && host.generation == generation
        {
            host.connect_task = None;
        }
    }

    async fn monitor_transport(
        &self,
        session_id: String,
        host_id: u64,
        generation: u64,
        transport: Arc<dyn ForwardTransport>,
    ) {
        loop {
            tokio::time::sleep(Duration::from_secs(1)).await;
            if !transport.is_closed() {
                continue;
            }
            let runnings = {
                let mut hosts = self.inner.lock().await;
                let Some(host) = hosts.get_mut(&session_id) else {
                    return;
                };
                if host.host_id != host_id || host.generation != generation {
                    return;
                }
                host.transport = None;
                host.monitor_task = None;
                if let Some(task) = host.dispatcher_task.take() {
                    task.abort();
                }
                if let Ok(mut routes) = host.incoming_routes.lock() {
                    routes.clear();
                }
                host.client_error = Some("转发连接已断开".into());
                let runnings = take_runnings(host);
                for rule in host.rules.values_mut() {
                    if rule.state != ForwardState::Stopped
                        && !host.manually_stopped.contains(&rule.definition.id)
                    {
                        rule.state = ForwardState::Error;
                        rule.message = Some("转发连接已断开".into());
                    }
                }
                runnings
            };
            stop_runnings(runnings).await;
            return;
        }
    }

    async fn start_rule(&self, session_id: &str, forward: Forward) -> Result<(), CommandError> {
        let (transport, host_id, generation) = {
            let hosts = self.inner.lock().await;
            let Some(host) = hosts.get(session_id) else {
                return Err(CommandError::new("not_found", "会话未连接"));
            };
            let transport = host
                .transport
                .as_ref()
                .filter(|transport| !transport.is_closed())
                .cloned()
                .ok_or_else(|| CommandError::new("not_found", "转发连接尚未就绪"))?;
            (transport, host.host_id, host.generation)
        };

        match forward.r#type {
            ForwardType::Local => {
                self.start_local(session_id, forward, transport, host_id, generation)
                    .await
            }
            ForwardType::Socks5 => {
                self.start_socks(session_id, forward, transport, host_id, generation)
                    .await
            }
            ForwardType::Remote => {
                self.start_remote(session_id, forward, transport, host_id, generation)
                    .await
            }
        }
    }

    async fn ensure_dispatcher(
        &self,
        session_id: &str,
        host_id: u64,
        transport: Arc<dyn ForwardTransport>,
    ) -> bool {
        let mut hosts = self.inner.lock().await;
        let Some(host) = hosts.get_mut(session_id) else {
            return false;
        };
        if host.host_id != host_id {
            return false;
        }
        if host.dispatcher_task.is_some() {
            return true;
        }
        let Some(mut incoming) = transport.take_incoming_tunnels() else {
            return false;
        };
        let routes = Arc::clone(&host.incoming_routes);
        host.dispatcher_task = Some(tokio::spawn(async move {
            while let Some(tunnel) = incoming.recv().await {
                let sender = routes
                    .lock()
                    .ok()
                    .and_then(|routes| routes.get(&tunnel.connected_port).cloned());
                if let Some(sender) = sender {
                    let _ = sender.send(tunnel);
                }
            }
        }));
        true
    }

    async fn start_remote(
        &self,
        session_id: &str,
        forward: Forward,
        transport: Arc<dyn ForwardTransport>,
        host_id: u64,
        generation: u64,
    ) -> Result<(), CommandError> {
        let bind = network_host(&forward.bind).to_owned();
        let port = u16::try_from(forward.local_port)
            .map_err(|_| CommandError::new("invalid_input", "远端监听端口无效"))?;
        let target_host = forward
            .remote_host
            .clone()
            .ok_or_else(|| CommandError::new("invalid_input", "本地目标主机不能为空"))?;
        let target_port = forward
            .remote_port
            .and_then(|port| u16::try_from(port).ok())
            .ok_or_else(|| CommandError::new("invalid_input", "本地目标端口无效"))?;

        if !self
            .ensure_dispatcher(session_id, host_id, Arc::clone(&transport))
            .await
        {
            self.set_rule_error(
                session_id,
                host_id,
                &forward.id,
                "无法注册远端转发通道".into(),
            )
            .await;
            return Err(CommandError::new("internal", "无法注册远端转发通道"));
        }

        let routes = {
            let hosts = self.inner.lock().await;
            let Some(host) = hosts.get(session_id) else {
                return Err(CommandError::new("not_found", "会话未连接"));
            };
            if host.host_id != host_id || host.generation != generation {
                return Err(CommandError::new("not_found", "会话已重置"));
            }
            Arc::clone(&host.incoming_routes)
        };
        let (route_tx, route_rx) = mpsc::unbounded_channel();
        let inserted = match routes.lock() {
            Ok(mut routes) if !routes.contains_key(&port) => {
                routes.insert(port, route_tx);
                true
            }
            _ => false,
        };
        if !inserted {
            let message = format!("远端监听端口 {port} 已被另一条转发占用");
            self.set_rule_error(session_id, host_id, &forward.id, message.clone())
                .await;
            return Err(CommandError::new("conflict", message));
        }

        let actual_port = match transport.tcpip_forward(&bind, port).await {
            Ok(actual) => actual,
            Err(error) => {
                if let Ok(mut routes) = routes.lock() {
                    routes.remove(&port);
                }
                self.set_rule_error(session_id, host_id, &forward.id, error.message.clone())
                    .await;
                return Err(error);
            }
        };
        // russh returns the chosen port only when the request used port 0; for
        // a fixed request it returns 0, so keep the requested port.
        let connected_port = if port == 0 {
            u16::try_from(actual_port).unwrap_or(0)
        } else {
            port
        };
        if connected_port != port
            && let Ok(mut routes) = routes.lock()
            && let Some(sender) = routes.remove(&port)
        {
            routes.insert(connected_port, sender);
        }

        let (cancel, cancel_rx) = watch::channel(false);
        let task = tokio::spawn(run_remote_listener(
            route_rx,
            target_host,
            target_port,
            cancel_rx,
        ));
        self.install_running(
            session_id,
            host_id,
            &forward.id,
            generation,
            RunningForward {
                cancel,
                task,
                remote: Some(RemoteRunning {
                    bind,
                    connected_port,
                    transport,
                    routes,
                }),
            },
        )
        .await
    }

    async fn start_local(
        &self,
        session_id: &str,
        forward: Forward,
        transport: Arc<dyn ForwardTransport>,
        host_id: u64,
        generation: u64,
    ) -> Result<(), CommandError> {
        let bind = network_host(&forward.bind);
        let port = u16::try_from(forward.local_port)
            .map_err(|_| CommandError::new("invalid_input", "本地端口无效"))?;
        let listener = match TcpListener::bind((bind, port)).await {
            Ok(listener) => listener,
            Err(error) => {
                self.set_rule_error(
                    session_id,
                    host_id,
                    &forward.id,
                    format!("无法监听 {bind}:{port}：{error}"),
                )
                .await;
                return Err(CommandError::new(
                    "io",
                    format!("无法监听 {bind}:{port}：{error}"),
                ));
            }
        };
        let target_host = forward
            .remote_host
            .as_deref()
            .map(network_host)
            .filter(|host| !host.is_empty())
            .map(str::to_owned)
            .ok_or_else(|| CommandError::new("invalid_input", "远端主机不能为空"))?;
        let target_port = forward
            .remote_port
            .and_then(|port| u16::try_from(port).ok())
            .ok_or_else(|| CommandError::new("invalid_input", "远端端口无效"))?;
        let (cancel, cancel_rx) = watch::channel(false);
        let task = tokio::spawn(run_local_listener(
            listener,
            transport,
            target_host,
            target_port,
            cancel_rx,
        ));
        self.install_running(
            session_id,
            host_id,
            &forward.id,
            generation,
            RunningForward {
                cancel,
                task,
                remote: None,
            },
        )
        .await
    }

    async fn start_socks(
        &self,
        session_id: &str,
        forward: Forward,
        transport: Arc<dyn ForwardTransport>,
        host_id: u64,
        generation: u64,
    ) -> Result<(), CommandError> {
        let bind = network_host(&forward.bind);
        let port = u16::try_from(forward.local_port)
            .map_err(|_| CommandError::new("invalid_input", "本地端口无效"))?;
        let listener = match TcpListener::bind((bind, port)).await {
            Ok(listener) => listener,
            Err(error) => {
                self.set_rule_error(
                    session_id,
                    host_id,
                    &forward.id,
                    format!("无法监听 {bind}:{port}：{error}"),
                )
                .await;
                return Err(CommandError::new(
                    "io",
                    format!("无法监听 {bind}:{port}：{error}"),
                ));
            }
        };
        let (cancel, cancel_rx) = watch::channel(false);
        let task = tokio::spawn(run_socks_listener(listener, transport, cancel_rx));
        self.install_running(
            session_id,
            host_id,
            &forward.id,
            generation,
            RunningForward {
                cancel,
                task,
                remote: None,
            },
        )
        .await
    }

    async fn install_running(
        &self,
        session_id: &str,
        host_id: u64,
        forward_id: &str,
        generation: u64,
        running: RunningForward,
    ) -> Result<(), CommandError> {
        let stale = {
            let mut hosts = self.inner.lock().await;
            match hosts.get_mut(session_id) {
                None => Some(running),
                Some(host) if host.host_id != host_id || host.generation != generation => {
                    Some(running)
                }
                Some(host) => match host.rules.get_mut(forward_id) {
                    Some(rule) if rule.state == ForwardState::Starting => {
                        rule.running = Some(running);
                        rule.state = ForwardState::Running;
                        rule.message = None;
                        None
                    }
                    _ => Some(running),
                },
            }
        };
        if let Some(running) = stale {
            stop_running(running).await;
            return Err(CommandError::new("not_found", "转发规则已取消"));
        }
        log::info!("forward {} running: session={}", forward_id, session_id);
        Ok(())
    }

    async fn set_rule_error(
        &self,
        session_id: &str,
        host_id: u64,
        forward_id: &str,
        message: String,
    ) {
        let mut hosts = self.inner.lock().await;
        if let Some(host) = hosts.get_mut(session_id)
            && host.host_id == host_id
            && let Some(rule) = host.rules.get_mut(forward_id)
        {
            log::warn!(
                "forward {} error: session={} reason={}",
                forward_id,
                session_id,
                crate::logging::sanitize_log_field(&message, 512)
            );
            rule.state = ForwardState::Error;
            rule.message = Some(message);
        }
    }

    async fn teardown(&self, host: SessionForwardHost) {
        let mut host = host;
        host.generation += 1;
        if let Some(task) = host.connect_task.take() {
            task.abort();
        }
        if let Some(task) = host.monitor_task.take() {
            task.abort();
        }
        if let Some(task) = host.dispatcher_task.take() {
            task.abort();
        }
        if let Ok(mut routes) = host.incoming_routes.lock() {
            routes.clear();
        }
        let transport = host.transport.take();
        let runnings = take_runnings(&mut host);
        stop_runnings(runnings).await;
        drop(transport);
    }
}

fn take_runnings(host: &mut SessionForwardHost) -> Vec<RunningForward> {
    host.rules
        .values_mut()
        .filter_map(|rule| rule.running.take())
        .collect()
}

async fn stop_runnings(runnings: Vec<RunningForward>) {
    for running in runnings {
        stop_running(running).await;
    }
}

async fn stop_running(running: RunningForward) {
    let _ = running.cancel.send(true);
    if let Some(remote) = &running.remote {
        if let Ok(mut routes) = remote.routes.lock() {
            routes.remove(&remote.connected_port);
        }
        let _ = tokio::time::timeout(
            STOP_TIMEOUT,
            remote
                .transport
                .cancel_tcpip_forward(&remote.bind, remote.connected_port),
        )
        .await;
    }
    let mut task = running.task;
    if tokio::time::timeout(STOP_TIMEOUT, &mut task).await.is_err() {
        task.abort();
        let _ = task.await;
    }
}

async fn run_local_listener(
    listener: TcpListener,
    transport: Arc<dyn ForwardTransport>,
    target_host: String,
    target_port: u16,
    mut cancel: watch::Receiver<bool>,
) {
    let limiter = Arc::new(tokio::sync::Semaphore::new(MAX_CONNECTIONS));
    let mut connections = JoinSet::new();
    loop {
        while connections.try_join_next().is_some() {}
        tokio::select! {
            _ = cancel.changed() => break,
            accepted = listener.accept() => {
                let Ok((stream, _)) = accepted else { break };
                let Ok(permit) = Arc::clone(&limiter).acquire_owned().await else { break };
                let transport = Arc::clone(&transport);
                let host = target_host.clone();
                let port = target_port;
                connections.spawn(async move {
                    let _permit = permit;
                    if let Ok(tunnel) = transport.direct_tcpip(&host, port).await {
                        let mut tunnel = tunnel;
                        let mut stream = stream;
                        let _ = copy_bidirectional(&mut stream, &mut tunnel).await;
                    }
                });
            }
        }
    }
    connections.abort_all();
    while connections.join_next().await.is_some() {}
}

async fn run_socks_listener(
    listener: TcpListener,
    transport: Arc<dyn ForwardTransport>,
    mut cancel: watch::Receiver<bool>,
) {
    let limiter = Arc::new(tokio::sync::Semaphore::new(MAX_CONNECTIONS));
    let mut connections = JoinSet::new();
    loop {
        while connections.try_join_next().is_some() {}
        tokio::select! {
            _ = cancel.changed() => break,
            accepted = listener.accept() => {
                let Ok((stream, _)) = accepted else { break };
                let Ok(permit) = Arc::clone(&limiter).acquire_owned().await else { break };
                let transport = Arc::clone(&transport);
                connections.spawn(async move {
                    let _permit = permit;
                    handle_socks_connection(stream, transport).await;
                });
            }
        }
    }
    connections.abort_all();
    while connections.join_next().await.is_some() {}
}

async fn handle_socks_connection(stream: TcpStream, transport: Arc<dyn ForwardTransport>) {
    handle_socks_connection_with_timeout(stream, transport, CONNECTION_HANDSHAKE_TIMEOUT).await;
}

async fn handle_socks_connection_with_timeout<S>(
    mut stream: S,
    transport: Arc<dyn ForwardTransport>,
    handshake_timeout: Duration,
) where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let Ok(target) = tokio::time::timeout(handshake_timeout, read_request(&mut stream)).await
    else {
        return;
    };
    let Ok(target) = target else {
        return;
    };
    let tunnel = match tokio::time::timeout(
        handshake_timeout,
        transport.direct_tcpip(&target.host, target.port),
    )
    .await
    {
        Ok(Ok(tunnel)) => tunnel,
        _ => {
            let _ = write_failure(&mut stream, 0x05).await;
            return;
        }
    };
    if write_success(&mut stream).await.is_err() {
        return;
    }
    let mut tunnel = tunnel;
    let _ = copy_bidirectional(&mut stream, &mut tunnel).await;
}

async fn run_remote_listener(
    mut incoming: mpsc::UnboundedReceiver<IncomingTunnel>,
    target_host: String,
    target_port: u16,
    mut cancel: watch::Receiver<bool>,
) {
    let limiter = Arc::new(tokio::sync::Semaphore::new(MAX_CONNECTIONS));
    let mut connections = JoinSet::new();
    loop {
        while connections.try_join_next().is_some() {}
        tokio::select! {
            _ = cancel.changed() => break,
            tunnel = incoming.recv() => {
                let Some(tunnel) = tunnel else { break };
                let Ok(permit) = Arc::clone(&limiter).acquire_owned().await else { break };
                let host = target_host.clone();
                connections.spawn(async move {
                    let _permit = permit;
                    let Ok(mut local) = TcpStream::connect((host.as_str(), target_port)).await else {
                        return;
                    };
                    let mut tunnel = tunnel;
                    let _ = copy_bidirectional(&mut local, &mut tunnel.stream).await;
                });
            }
        }
    }
    connections.abort_all();
    while connections.join_next().await.is_some() {}
}

#[cfg(test)]
mod tests {
    use super::{ForwardManager, ForwardState, ForwardTransport, SessionRuntime};
    use crate::error::CommandError;
    use crate::services::connection::ConnectionPlan;
    use async_trait::async_trait;
    use quickshell_core::{
        AsyncStream, AuthMethod, ConnectConfig, ConnectionChain, CoreError, IncomingTunnel,
        KnownHosts,
    };
    use quickshell_store::{Forward, ForwardType};
    use secrecy::SecretString;
    use std::collections::{HashMap, HashSet};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex as StdMutex};
    use std::time::Duration;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};
    use tokio::sync::Mutex;

    struct FakeTransport {
        closed: Arc<AtomicBool>,
        dropped: Arc<AtomicBool>,
        cancelled: Arc<AtomicBool>,
        fail_direct: Arc<AtomicBool>,
        incoming: StdMutex<Option<tokio::sync::mpsc::UnboundedReceiver<IncomingTunnel>>>,
    }

    impl Drop for FakeTransport {
        fn drop(&mut self) {
            self.dropped.store(true, Ordering::SeqCst);
        }
    }

    impl FakeTransport {
        fn set_incoming(&self, incoming: tokio::sync::mpsc::UnboundedReceiver<IncomingTunnel>) {
            *self.incoming.lock().unwrap() = Some(incoming);
        }

        fn mark_closed(&self) {
            self.closed.store(true, Ordering::SeqCst);
        }

        fn fail_direct_tunnels(&self) {
            self.fail_direct.store(true, Ordering::SeqCst);
        }

        fn new() -> Arc<Self> {
            Arc::new(FakeTransport {
                closed: Arc::new(AtomicBool::new(false)),
                dropped: Arc::new(AtomicBool::new(false)),
                cancelled: Arc::new(AtomicBool::new(false)),
                fail_direct: Arc::new(AtomicBool::new(false)),
                incoming: StdMutex::new(None),
            })
        }
    }

    #[async_trait]
    impl ForwardTransport for FakeTransport {
        async fn direct_tcpip(
            &self,
            _host: &str,
            _port: u16,
        ) -> Result<Box<dyn AsyncStream>, CommandError> {
            if self.fail_direct.load(Ordering::SeqCst) {
                return Err(CommandError::new("io", "forced tunnel failure"));
            }
            let (client, mut server) = tokio::io::duplex(64 * 1024);
            tokio::spawn(async move {
                let mut buffer = vec![0u8; 8192];
                while let Ok(read) = server.read(&mut buffer).await {
                    if read == 0 {
                        break;
                    }
                    if server.write_all(&buffer[..read]).await.is_err() {
                        break;
                    }
                }
            });
            Ok(Box::new(client))
        }

        async fn tcpip_forward(&self, _bind: &str, port: u16) -> Result<u32, CommandError> {
            Ok(u32::from(port))
        }

        async fn cancel_tcpip_forward(&self, _bind: &str, _port: u16) -> Result<(), CommandError> {
            self.cancelled.store(true, Ordering::SeqCst);
            Ok(())
        }

        fn take_incoming_tunnels(
            &self,
        ) -> Option<tokio::sync::mpsc::UnboundedReceiver<IncomingTunnel>> {
            self.incoming.lock().unwrap().take()
        }

        fn is_closed(&self) -> bool {
            self.closed.load(Ordering::SeqCst)
        }
    }

    fn plan(session_id: &str) -> Arc<ConnectionPlan> {
        let path = std::env::temp_dir().join(format!(
            "qs-forward-test-{}.known_hosts",
            uuid::Uuid::new_v4()
        ));
        Arc::new(ConnectionPlan {
            session_id: session_id.into(),
            session_name: "test".into(),
            forwards: vec![],
            chain: ConnectionChain {
                jumps: vec![],
                target: ConnectConfig {
                    host: "127.0.0.1".into(),
                    port: 1,
                    user: "qs".into(),
                    auth: AuthMethod::Password {
                        password: SecretString::from("pw"),
                    },
                    proxy: None,
                    keepalive: None,
                },
            },
            timeout_seconds: 5,
            known_hosts: KnownHosts {
                path,
                trust_new: false,
                trusted: vec![],
            },
        })
    }

    fn rule(id: &str, kind: ForwardType, port: i64) -> Forward {
        Forward {
            id: id.into(),
            session_id: "s-1".into(),
            r#type: kind,
            bind: "127.0.0.1".into(),
            local_port: port,
            remote_host: if kind == ForwardType::Socks5 {
                None
            } else {
                Some("echo.invalid".into())
            },
            remote_port: if kind == ForwardType::Socks5 {
                None
            } else {
                Some(22)
            },
            enabled: true,
        }
    }

    fn free_port() -> u16 {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.local_addr().unwrap().port()
    }

    async fn insert_host(manager: &ForwardManager, transport: Arc<FakeTransport>) {
        let mut hosts = manager.inner.lock().await;
        hosts.insert(
            "s-1".into(),
            super::SessionForwardHost {
                host_id: super::next_host_id(),
                leases: HashSet::new(),
                plan: plan("s-1"),
                transport: Some(transport),
                connect_task: None,
                monitor_task: None,
                dispatcher_task: None,
                incoming_routes: Arc::new(StdMutex::new(HashMap::new())),
                generation: 0,
                rules: Default::default(),
                manually_stopped: HashSet::new(),
                pending_starts: HashSet::new(),
                client_error: None,
            },
        );
    }

    async fn wait_state(
        manager: &ForwardManager,
        forward_id: &str,
        state: ForwardState,
    ) -> SessionRuntime {
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let runtime = manager.runtime().await;
                if let Some(session) = runtime.first()
                    && let Some(rule) = session
                        .forwards
                        .iter()
                        .find(|rule| rule.forward_id == forward_id)
                    && rule.state == state
                {
                    return session.clone();
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("timed out waiting for {forward_id} to become {state:?}"))
    }

    #[tokio::test]
    async fn local_forward_echoes_and_release_frees_the_port() {
        let manager = ForwardManager::new(Arc::new(Mutex::new(())));
        let transport = FakeTransport::new();
        insert_host(&manager, Arc::clone(&transport)).await;
        let dropped = Arc::clone(&transport.dropped);
        let port = free_port();
        let forward = rule("f-1", ForwardType::Local, i64::from(port));

        manager
            .acquire("t-1".into(), plan("s-1"), vec![forward])
            .await;
        wait_state(&manager, "f-1", ForwardState::Running).await;

        let mut client = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        client.write_all(b"ping").await.unwrap();
        let mut buffer = [0u8; 4];
        client.read_exact(&mut buffer).await.unwrap();
        assert_eq!(&buffer, b"ping");
        drop(client);

        manager.release("t-1").await;
        assert!(manager.runtime().await.is_empty());
        drop(transport);
        tokio::time::timeout(Duration::from_secs(2), async {
            while !dropped.load(Ordering::SeqCst) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("forward host must drop");

        TcpListener::bind(("127.0.0.1", port)).await.unwrap();
    }

    #[tokio::test]
    async fn socks5_forward_negotiates_and_echoes() {
        let manager = ForwardManager::new(Arc::new(Mutex::new(())));
        let transport = FakeTransport::new();
        insert_host(&manager, transport).await;
        let port = free_port();
        let forward = rule("f-1", ForwardType::Socks5, i64::from(port));

        manager
            .acquire("t-1".into(), plan("s-1"), vec![forward])
            .await;
        wait_state(&manager, "f-1", ForwardState::Running).await;

        let mut client = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        client.write_all(&[5, 1, 0]).await.unwrap();
        let mut method = [0u8; 2];
        client.read_exact(&mut method).await.unwrap();
        assert_eq!(method, [5, 0]);

        client.write_all(&[5, 1, 0, 3, 12]).await.unwrap();
        client.write_all(b"echo.invalid").await.unwrap();
        client.write_all(&22u16.to_be_bytes()).await.unwrap();
        let mut reply = [0u8; 10];
        client.read_exact(&mut reply).await.unwrap();
        assert_eq!(reply[1], 0);

        client.write_all(b"ping").await.unwrap();
        let mut buffer = [0u8; 4];
        client.read_exact(&mut buffer).await.unwrap();
        assert_eq!(&buffer, b"ping");
    }

    #[tokio::test]
    async fn socks_reports_failure_when_the_ssh_channel_cannot_open() {
        let transport = FakeTransport::new();
        transport.fail_direct_tunnels();
        let (mut peer, server) = tokio::io::duplex(64 * 1024);
        tokio::spawn(super::handle_socks_connection_with_timeout(
            server,
            transport,
            Duration::from_millis(100),
        ));

        peer.write_all(&[5, 1, 0]).await.unwrap();
        let mut method = [0u8; 2];
        peer.read_exact(&mut method).await.unwrap();
        assert_eq!(method, [5, 0]);
        peer.write_all(&[5, 1, 0, 3, 12]).await.unwrap();
        peer.write_all(b"echo.invalid").await.unwrap();
        peer.write_all(&22u16.to_be_bytes()).await.unwrap();
        let mut reply = [0u8; 10];
        peer.read_exact(&mut reply).await.unwrap();
        assert_eq!(reply[1], 0x05);
    }

    #[tokio::test]
    async fn socks_handshake_timeout_does_not_close_an_active_tunnel() {
        let transport = FakeTransport::new();
        let (mut peer, server) = tokio::io::duplex(64 * 1024);
        let task = tokio::spawn(super::handle_socks_connection_with_timeout(
            server,
            transport,
            Duration::from_millis(30),
        ));

        peer.write_all(&[5, 1, 0]).await.unwrap();
        let mut method = [0u8; 2];
        peer.read_exact(&mut method).await.unwrap();
        assert_eq!(method, [5, 0]);
        peer.write_all(&[5, 1, 0, 3, 12]).await.unwrap();
        peer.write_all(b"echo.invalid").await.unwrap();
        peer.write_all(&22u16.to_be_bytes()).await.unwrap();
        let mut reply = [0u8; 10];
        peer.read_exact(&mut reply).await.unwrap();
        assert_eq!(reply[1], 0);

        tokio::time::sleep(Duration::from_millis(100)).await;
        peer.write_all(b"ping").await.unwrap();
        let mut buffer = [0u8; 4];
        peer.read_exact(&mut buffer).await.unwrap();
        assert_eq!(&buffer, b"ping");
        drop(peer);
        let _ = task.await;
    }

    fn delayed_connector(
        calls: Arc<std::sync::atomic::AtomicUsize>,
        gate: Arc<tokio::sync::Notify>,
        transport: Arc<FakeTransport>,
    ) -> Arc<super::Connector> {
        Arc::new(move |_plan| {
            let calls = Arc::clone(&calls);
            let gate = Arc::clone(&gate);
            let transport = Arc::clone(&transport);
            Box::pin(async move {
                if calls.fetch_add(1, Ordering::SeqCst) == 0 {
                    gate.notified().await;
                }
                Ok(transport as Arc<dyn ForwardTransport>)
            })
        })
    }

    #[tokio::test]
    async fn start_during_connect_shares_one_connection_and_starts_pending_rule() {
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let gate = Arc::new(tokio::sync::Notify::new());
        let transport = FakeTransport::new();
        let manager = ForwardManager::with_connector(
            Arc::new(Mutex::new(())),
            delayed_connector(Arc::clone(&calls), Arc::clone(&gate), transport),
        );
        let first_port = free_port();
        let second_port = free_port();
        let first = rule("f-1", ForwardType::Local, i64::from(first_port));
        let mut second = rule("f-2", ForwardType::Local, i64::from(second_port));
        second.enabled = false;

        manager
            .acquire("t-1".into(), plan("s-1"), vec![first])
            .await;
        tokio::time::timeout(Duration::from_secs(2), async {
            while calls.load(Ordering::SeqCst) == 0 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("connect should start");

        manager.start("s-1", second, plan("s-1")).await.unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        gate.notify_one();

        wait_state(&manager, "f-1", ForwardState::Running).await;
        wait_state(&manager, "f-2", ForwardState::Running).await;
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        manager.remove_session("s-1").await;
    }

    #[tokio::test]
    async fn last_close_during_connect_rebuilds_a_fresh_host() {
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let gate = Arc::new(tokio::sync::Notify::new());
        let transport = FakeTransport::new();
        let manager = ForwardManager::with_connector(
            Arc::new(Mutex::new(())),
            delayed_connector(Arc::clone(&calls), Arc::clone(&gate), transport),
        );
        let port = free_port();
        manager
            .acquire(
                "t-1".into(),
                plan("s-1"),
                vec![rule("f-1", ForwardType::Local, i64::from(port))],
            )
            .await;
        tokio::time::timeout(Duration::from_secs(2), async {
            while calls.load(Ordering::SeqCst) == 0 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("connect should start");

        manager.release("t-1").await;
        assert!(manager.runtime().await.is_empty());

        manager
            .acquire(
                "t-2".into(),
                plan("s-1"),
                vec![rule("f-1", ForwardType::Local, i64::from(port))],
            )
            .await;
        wait_state(&manager, "f-1", ForwardState::Running).await;
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        manager.remove_session("s-1").await;
    }

    #[tokio::test]
    async fn second_lease_keeps_forwards_running_and_stop_releases_port() {
        let manager = ForwardManager::new(Arc::new(Mutex::new(())));
        let transport = FakeTransport::new();
        insert_host(&manager, transport).await;
        let port = free_port();
        let forward = rule("f-1", ForwardType::Local, i64::from(port));

        manager
            .acquire("t-1".into(), plan("s-1"), vec![forward.clone()])
            .await;
        wait_state(&manager, "f-1", ForwardState::Running).await;
        manager
            .acquire("t-2".into(), plan("s-1"), vec![forward])
            .await;
        manager.release("t-1").await;
        wait_state(&manager, "f-1", ForwardState::Running).await;

        manager.stop("s-1", "f-1").await;
        assert_eq!(
            manager.runtime().await[0].forwards[0].state,
            ForwardState::Stopped
        );
        TcpListener::bind(("127.0.0.1", port)).await.unwrap();
    }

    #[tokio::test]
    async fn reset_stops_rules_but_keeps_the_lease() {
        let manager = ForwardManager::new(Arc::new(Mutex::new(())));
        let transport = FakeTransport::new();
        insert_host(&manager, transport).await;
        let port = free_port();
        manager
            .acquire(
                "t-1".into(),
                plan("s-1"),
                vec![rule("f-1", ForwardType::Local, i64::from(port))],
            )
            .await;
        wait_state(&manager, "f-1", ForwardState::Running).await;

        manager.reset("s-1").await;
        let runtime = manager.runtime().await;
        assert_eq!(runtime.len(), 1);
        assert!(runtime[0].connected);
        assert_eq!(runtime[0].forwards[0].state, ForwardState::Stopped);
        TcpListener::bind(("127.0.0.1", port)).await.unwrap();
    }

    #[tokio::test]
    async fn manual_stop_during_connect_prevents_a_late_auto_start() {
        let manager = ForwardManager::new(Arc::new(Mutex::new(())));
        let forward = rule("f-1", ForwardType::Local, i64::from(free_port()));
        manager
            .acquire("t-1".into(), plan("s-1"), vec![forward])
            .await;
        manager.stop("s-1", "f-1").await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(
            manager.runtime().await[0].forwards[0].state,
            ForwardState::Stopped
        );
    }

    #[tokio::test]
    async fn connect_failure_marks_enabled_rules_error() {
        let manager = ForwardManager::new(Arc::new(Mutex::new(())));
        let forward = rule("f-1", ForwardType::Local, i64::from(free_port()));
        manager
            .acquire("t-1".into(), plan("s-1"), vec![forward])
            .await;
        wait_state(&manager, "f-1", ForwardState::Error).await;
    }

    async fn local_echo() -> (u16, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let task = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buffer = vec![0u8; 8192];
            while let Ok(read) = stream.read(&mut buffer).await {
                if read == 0 {
                    break;
                }
                if stream.write_all(&buffer[..read]).await.is_err() {
                    break;
                }
            }
        });
        (port, task)
    }

    #[tokio::test]
    async fn duplicate_remote_listen_port_does_not_break_the_running_rule() {
        let manager = ForwardManager::new(Arc::new(Mutex::new(())));
        let transport = FakeTransport::new();
        let (_incoming_tx, incoming_rx) = tokio::sync::mpsc::unbounded_channel();
        transport.set_incoming(incoming_rx);
        insert_host(&manager, Arc::clone(&transport)).await;
        let port = free_port();
        let mut first = rule("f-1", ForwardType::Remote, i64::from(port));
        first.remote_host = Some("127.0.0.1".into());
        first.remote_port = Some(22);
        manager
            .acquire("t-1".into(), plan("s-1"), vec![first])
            .await;
        wait_state(&manager, "f-1", ForwardState::Running).await;

        let mut second = rule("f-2", ForwardType::Remote, i64::from(port));
        second.remote_host = Some("127.0.0.1".into());
        second.remote_port = Some(22);
        let error = manager.start("s-1", second, plan("s-1")).await.unwrap_err();
        assert_eq!(error.code, "conflict");
        assert_eq!(
            manager.runtime().await[0]
                .forwards
                .iter()
                .find(|rule| rule.forward_id == "f-1")
                .unwrap()
                .state,
            ForwardState::Running
        );
        assert!(!transport.cancelled.load(Ordering::SeqCst));
        manager.remove_session("s-1").await;
    }

    #[tokio::test]
    async fn remote_forward_routes_incoming_channel_to_local_target() {
        let manager = ForwardManager::new(Arc::new(Mutex::new(())));
        let transport = FakeTransport::new();
        let (echo_port, _echo) = local_echo().await;
        let (manager_side, mut peer) = tokio::io::duplex(64 * 1024);
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        transport.set_incoming(rx);
        insert_host(&manager, Arc::clone(&transport)).await;

        let port = free_port();
        let mut forward = rule("f-1", ForwardType::Remote, i64::from(port));
        forward.remote_host = Some("127.0.0.1".into());
        forward.remote_port = Some(i64::from(echo_port));
        manager
            .acquire("t-1".into(), plan("s-1"), vec![forward])
            .await;
        wait_state(&manager, "f-1", ForwardState::Running).await;

        tx.send(IncomingTunnel {
            connected_port: port,
            stream: Box::new(manager_side),
        })
        .unwrap();
        peer.write_all(b"ping").await.unwrap();
        let mut buffer = [0u8; 4];
        peer.read_exact(&mut buffer).await.unwrap();
        assert_eq!(&buffer, b"ping");

        manager.stop("s-1", "f-1").await;
        assert!(transport.cancelled.load(Ordering::SeqCst));
    }

    fn live_plan() -> Arc<ConnectionPlan> {
        let host = std::env::var("QS_TEST_SSH_HOST").unwrap_or_else(|_| "127.0.0.1".into());
        let port = std::env::var("QS_TEST_SSH_PORT")
            .ok()
            .and_then(|value| value.parse().ok())
            .unwrap_or(2222);
        let user = std::env::var("QS_TEST_SSH_USER").unwrap_or_else(|_| "qs".into());
        let password = std::env::var("QS_TEST_SSH_PASSWORD").unwrap_or_else(|_| "qs-test".into());
        Arc::new(ConnectionPlan {
            session_id: "live".into(),
            session_name: "live".into(),
            forwards: vec![],
            chain: ConnectionChain {
                jumps: vec![],
                target: ConnectConfig {
                    host,
                    port,
                    user,
                    auth: AuthMethod::Password {
                        password: SecretString::from(password),
                    },
                    proxy: None,
                    keepalive: Some(Duration::from_secs(30)),
                },
            },
            timeout_seconds: 10,
            known_hosts: KnownHosts {
                path: std::env::temp_dir()
                    .join(format!("qs-m5-live-known-hosts-{}", uuid::Uuid::new_v4())),
                trust_new: true,
                trusted: vec![],
            },
        })
    }

    async fn read_ssh_banner(stream: &mut TcpStream) {
        let mut banner = Vec::new();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            let mut chunk = [0u8; 128];
            let read = tokio::time::timeout_at(deadline, stream.read(&mut chunk))
                .await
                .expect("SSH banner should arrive")
                .unwrap();
            if read == 0 {
                break;
            }
            banner.extend_from_slice(&chunk[..read]);
            if String::from_utf8_lossy(&banner).contains("SSH-2.0-") {
                return;
            }
        }
        panic!(
            "expected an SSH banner, got {:?}",
            String::from_utf8_lossy(&banner)
        );
    }

    #[tokio::test]
    #[ignore = "requires a live sshd on QS_TEST_SSH_*"]
    async fn live_local_and_socks_forward_to_sshd() {
        let manager = ForwardManager::new(Arc::new(Mutex::new(())));
        let plan = live_plan();
        let ssh_host = plan.chain.target.host.clone();
        let ssh_port = plan.chain.target.port;
        let local_port = free_port();
        let mut local = rule("f-local", ForwardType::Local, i64::from(local_port));
        local.remote_host = Some(ssh_host);
        local.remote_port = Some(i64::from(ssh_port));
        manager
            .acquire("t-live".into(), Arc::clone(&plan), vec![local.clone()])
            .await;
        wait_state(&manager, "f-local", ForwardState::Running).await;

        let mut stream = TcpStream::connect(("127.0.0.1", local_port)).await.unwrap();
        read_ssh_banner(&mut stream).await;
        drop(stream);

        manager.stop("live", "f-local").await;
        TcpListener::bind(("127.0.0.1", local_port)).await.unwrap();
        manager.release("t-live").await;

        // Reconnecting restores the enabled rule.
        manager
            .acquire("t-live".into(), Arc::clone(&plan), vec![local])
            .await;
        wait_state(&manager, "f-local", ForwardState::Running).await;

        let socks_port = free_port();
        manager
            .acquire(
                "t-live".into(),
                Arc::clone(&plan),
                vec![rule("f-socks", ForwardType::Socks5, i64::from(socks_port))],
            )
            .await;
        wait_state(&manager, "f-socks", ForwardState::Running).await;

        let mut socks = TcpStream::connect(("127.0.0.1", socks_port)).await.unwrap();
        socks.write_all(&[5, 1, 0]).await.unwrap();
        let mut method = [0u8; 2];
        socks.read_exact(&mut method).await.unwrap();
        assert_eq!(method, [5, 0]);
        socks.write_all(&[5, 1, 0, 3, 9]).await.unwrap();
        socks.write_all(b"127.0.0.1").await.unwrap();
        socks.write_all(&ssh_port.to_be_bytes()).await.unwrap();
        let mut reply = [0u8; 10];
        socks.read_exact(&mut reply).await.unwrap();
        assert_eq!(reply[1], 0);
        read_ssh_banner(&mut socks).await;

        manager.remove_session("live").await;
    }

    #[tokio::test]
    #[ignore = "requires a live sshd on QS_TEST_SSH_*"]
    async fn live_remote_forward_reaches_local_echo() {
        let manager = ForwardManager::new(Arc::new(Mutex::new(())));
        let (echo_port, _echo) = local_echo().await;
        let remote_port = free_port();
        let mut remote = rule("f-remote", ForwardType::Remote, i64::from(remote_port));
        remote.bind = "0.0.0.0".into();
        remote.remote_host = Some("127.0.0.1".into());
        remote.remote_port = Some(i64::from(echo_port));

        manager
            .acquire("t-live".into(), live_plan(), vec![remote])
            .await;
        wait_state(&manager, "f-remote", ForwardState::Running).await;

        let mut client = tokio::time::timeout(
            Duration::from_secs(5),
            TcpStream::connect(("127.0.0.1", remote_port)),
        )
        .await
        .expect("remote forwarded port should accept")
        .unwrap();
        client.write_all(b"ping").await.unwrap();
        let mut buffer = [0u8; 4];
        tokio::time::timeout(Duration::from_secs(5), client.read_exact(&mut buffer))
            .await
            .expect("echo should return")
            .unwrap();
        assert_eq!(&buffer, b"ping");

        manager.remove_session("live").await;
    }

    #[tokio::test]
    async fn transport_loss_does_not_mark_disabled_rules_error() {
        let manager = ForwardManager::new(Arc::new(Mutex::new(())));
        let transport = FakeTransport::new();
        insert_host(&manager, Arc::clone(&transport)).await;
        let mut forward = rule("f-1", ForwardType::Local, i64::from(free_port()));
        forward.enabled = false;
        manager
            .acquire("t-1".into(), plan("s-1"), vec![forward])
            .await;
        transport.mark_closed();
        tokio::time::sleep(Duration::from_millis(1200)).await;
        assert_eq!(
            manager.runtime().await[0].forwards[0].state,
            ForwardState::Stopped
        );
    }

    #[test]
    fn remote_forward_errors_keep_the_bind_and_reason() {
        let error = super::remote_forward_error(
            "127.0.0.1",
            8080,
            CoreError::Io(std::io::Error::other("request denied")),
        );
        assert_eq!(error.code, "forward");
        assert!(error.message.contains("127.0.0.1:8080"));
        assert!(error.message.contains("request denied"));
    }

    #[tokio::test]
    async fn disabled_rules_stay_stopped() {
        let manager = ForwardManager::new(Arc::new(Mutex::new(())));
        let transport = FakeTransport::new();
        insert_host(&manager, transport).await;
        let mut forward = rule("f-1", ForwardType::Local, i64::from(free_port()));
        forward.enabled = false;
        manager
            .acquire("t-1".into(), plan("s-1"), vec![forward])
            .await;
        assert_eq!(
            manager.runtime().await[0].forwards[0].state,
            ForwardState::Stopped
        );
    }
}
