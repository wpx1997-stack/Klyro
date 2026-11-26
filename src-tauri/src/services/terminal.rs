//! Terminal connection service: opens a PTY, streams raw output, and owns the
//! reader/writer tasks.
//!
//! The [`TerminalManager`] keeps the [`SshClient`] alive, so the tasks only own
//! the terminal channel halves. Nothing here logs terminal data or secrets.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use quickshell_core::{
    ConnectConfig, KnownHosts, SshClient, TerminalOutput, TerminalReader, TerminalWriter,
    normalize_terminal_size,
};
use quickshell_store::{ProxyType, Session, Store};
use tauri::ipc::{Channel, InvokeResponseBody};
use tokio::sync::mpsc;

use crate::dto::{ConnectSessionRequest, ConnectSessionResult};
use crate::error::CommandError;
use crate::services::connection::resolve_session_auth_off_thread;
use crate::state::AppPaths;
use crate::tail::LogTailManager;
use crate::terminal::{
    BatchBuffer, FLUSH_INTERVAL_MS, ManagedTerminal, SessionLogContext, SessionLogManager,
    TerminalCloseCause, TerminalCommand, TerminalControl, TerminalEvent, TerminalManager,
    classify_close,
};
use crate::vault::CredentialStore;

/// Clamps a requested terminal size to the range the PTY layer supports.
pub fn clamp_size(cols: u32, rows: u32) -> (u32, u32) {
    normalize_terminal_size(cols, rows)
}

/// Rejects session configurations M2 cannot open a terminal for.
///
/// Runs before any secret is read or the network is touched.
fn should_record(log_override: Option<bool>, session_log_enabled: bool) -> bool {
    log_override.unwrap_or(session_log_enabled)
}

fn ensure_supported(session: &Session) -> Result<(), CommandError> {
    if session.proxy_type != ProxyType::None {
        return Err(CommandError::new("unsupported", "打开终端暂不支持代理"));
    }
    if session
        .jump_host
        .as_deref()
        .is_some_and(|jump| !jump.trim().is_empty())
    {
        return Err(CommandError::new("unsupported", "打开终端暂不支持跳板机"));
    }
    Ok(())
}

/// Opens a PTY for a saved session and starts streaming its output.
///
/// The session row and its secret are read on the blocking pool. The
/// `known_hosts_lock` is held only for the connect + PTY handshake so
/// known_hosts writes stay serialized; the SQLite mutex is never held across
/// an `.await`.
///
/// Nothing is registered in `terminals` until both the connection and the PTY
/// are ready, so a failed connect leaves no manager entry and no task behind.
#[allow(clippy::too_many_arguments)]
pub async fn connect(
    store: Arc<Mutex<Store>>,
    vault: Arc<dyn CredentialStore>,
    paths: AppPaths,
    known_hosts_lock: &tokio::sync::Mutex<()>,
    terminals: TerminalManager,
    session_logs: SessionLogManager,
    tail: LogTailManager,
    request: ConnectSessionRequest,
    on_data: Channel<InvokeResponseBody>,
    on_event: Channel<TerminalEvent>,
) -> Result<ConnectSessionResult, CommandError> {
    let (cols, rows) = clamp_size(request.cols, request.rows);
    let logs_root = paths.logs.clone();
    let session = load_session(Arc::clone(&store), request.session_id.clone()).await?;
    ensure_supported(&session)?;

    let timeout_seconds = session.timeout.clamp(1, 120) as u64;
    let auth = resolve_session_auth_off_thread(session.clone(), Arc::clone(&vault)).await?;

    let config = ConnectConfig {
        host: session.host.clone(),
        port: session.port as u16,
        user: session.user.clone(),
        auth,
        proxy: None,
        keepalive: None,
    };
    let known_hosts = KnownHosts {
        path: paths.known_hosts,
        trust_new: request.trust_new_host,
        trusted: Vec::new(),
    };

    let (client, terminal) = {
        let _guard = known_hosts_lock.lock().await;
        match tokio::time::timeout(Duration::from_secs(timeout_seconds), async move {
            let client = SshClient::connect(&config, known_hosts).await?;
            let terminal = client.open_terminal(cols, rows).await?;
            Ok::<_, quickshell_core::CoreError>((client, terminal))
        })
        .await
        {
            Ok(Ok(pair)) => pair,
            Ok(Err(error)) => return Err(CommandError::from_core(error)),
            Err(_) => return Err(CommandError::new("timeout", "连接超时")),
        }
    };

    let terminal_id = uuid::Uuid::new_v4().to_string();
    let (control, command_rx) = TerminalControl::channel();
    let user_closed = control.user_closed();
    terminals
        .insert(
            terminal_id.clone(),
            ManagedTerminal {
                client: Arc::new(client),
                control,
            },
        )
        .await?;

    if should_record(request.log_override, session.log_enabled) {
        let context = SessionLogContext::from_session(&session);
        if let Err(message) = session_logs.start(&terminal_id, &context, &logs_root).await {
            let _ = on_event.send(TerminalEvent::SessionLogWarning { message });
        }
    }

    let (reader, writer) = terminal.split();
    tokio::spawn(run_reader(
        reader,
        on_data,
        on_event.clone(),
        terminals.clone(),
        session_logs,
        tail.clone(),
        terminal_id.clone(),
        Arc::clone(&user_closed),
    ));
    tokio::spawn(run_writer(writer, command_rx, user_closed));

    if on_event
        .send(TerminalEvent::Connected { cols, rows })
        .is_err()
    {
        // The webview is gone. Dropping the entry closes the connection, which
        // ends the reader task; there is nothing to return.
        tail.stop_terminal(&terminal_id);
        terminals.remove(&terminal_id).await;
        return Err(CommandError::internal("无法发送终端事件"));
    }

    Ok(ConnectSessionResult {
        terminal_id,
        session_id: request.session_id,
        title: session.name,
        cols,
        rows,
    })
}

/// Reads a session on the blocking pool. The store guard never crosses an
/// `.await`.
async fn load_session(
    store: Arc<Mutex<Store>>,
    session_id: String,
) -> Result<Session, CommandError> {
    tokio::task::spawn_blocking(move || {
        let store = store
            .lock()
            .map_err(|_| CommandError::internal("存储锁不可用"))?;
        Ok::<_, CommandError>(store.get_session(&session_id)?)
    })
    .await
    .map_err(|_| CommandError::internal("读取会话失败"))?
}

/// Sends a raw output batch unless it is empty.
///
/// Returns `false` when the webview channel is gone.
fn send_raw(on_data: &Channel<InvokeResponseBody>, bytes: Vec<u8>) -> bool {
    if bytes.is_empty() {
        return true;
    }
    on_data.send(InvokeResponseBody::Raw(bytes)).is_ok()
}

/// Reads terminal output, batches it (16 KB or 8 ms), and reports the close.
#[allow(clippy::too_many_arguments)]
async fn run_reader(
    mut reader: TerminalReader,
    on_data: Channel<InvokeResponseBody>,
    on_event: Channel<TerminalEvent>,
    terminals: TerminalManager,
    session_logs: SessionLogManager,
    tail: LogTailManager,
    terminal_id: String,
    user_closed: Arc<AtomicBool>,
) {
    let mut batch = BatchBuffer::new();
    let mut ticker = tokio::time::interval(Duration::from_millis(FLUSH_INTERVAL_MS));
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut exit_status = None;
    let mut data_channel_alive = true;

    loop {
        tokio::select! {
            output = reader.next_output() => match output {
                Ok(Some(TerminalOutput::Data(bytes))) => {
                    session_logs.write(&terminal_id, &bytes);
                    if let Some(flushed) = batch.push(&bytes)
                        && !send_raw(&on_data, flushed)
                    {
                        data_channel_alive = false;
                        break;
                    }
                }
                Ok(Some(TerminalOutput::ExitStatus(status))) => {
                    exit_status = Some(status);
                    if batch.should_flush() && !send_raw(&on_data, batch.take()) {
                        data_channel_alive = false;
                        break;
                    }
                }
                // EOF, close, failure, or a channel read error all end the
                // terminal; the cause below distinguishes them from a user
                // close or a remote exit.
                Ok(None) | Err(_) => break,
            },
            _ = ticker.tick() => {
                if batch.should_flush() && !send_raw(&on_data, batch.take()) {
                    data_channel_alive = false;
                    break;
                }
            }
        }
    }

    // Flush the tail before announcing the close, unless the channel is gone.
    if data_channel_alive && batch.should_flush() {
        let _ = send_raw(&on_data, batch.take());
    }

    // Finalize the log before announcing the close so the file is immediately
    // readable/exportable from the dialog.
    session_logs.finish(&terminal_id).await;

    let cause = classify_close(user_closed.load(Ordering::SeqCst), exit_status);
    let reason = match cause {
        TerminalCloseCause::Network => Some("连接已断开".to_owned()),
        _ => None,
    };
    let _ = on_event.send(TerminalEvent::Closed {
        cause,
        exit_status,
        reason,
    });

    tail.stop_terminal(&terminal_id);
    // Dropping the entry releases the SshClient and ends the PTY channel.
    terminals.remove(&terminal_id).await;
}

/// Applies input, resize, and close commands until the writer dies or closes.
async fn run_writer(
    writer: TerminalWriter,
    mut commands: mpsc::Receiver<TerminalCommand>,
    user_closed: Arc<AtomicBool>,
) {
    while let Some(command) = commands.recv().await {
        match command {
            TerminalCommand::Write(data) => {
                if writer.write(data).await.is_err() {
                    break;
                }
            }
            TerminalCommand::Resize { cols, rows } => {
                if writer.resize(cols, rows).await.is_err() {
                    break;
                }
            }
            TerminalCommand::Close => {
                // A Close routed through `manager.send` (not `disconnect`) still
                // has to win the classification.
                user_closed.store(true, Ordering::SeqCst);
                let _ = writer.close().await;
                break;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use quickshell_core::CoreError;
    use quickshell_store::{AuthType, ProxyType, Session, SessionInput, Store};
    use secrecy::SecretString;
    use tauri::ipc::{Channel, InvokeResponseBody};

    use super::{clamp_size, connect, ensure_supported, should_record};
    use crate::dto::ConnectSessionRequest;
    use crate::error::CommandError;
    use crate::state::AppPaths;
    use crate::terminal::{TerminalCommand, TerminalEvent, TerminalManager};
    use crate::vault::{CredentialStore, MemoryCredentialStore, password_account};

    fn sample_session() -> Session {
        Session {
            id: "s-1".into(),
            name: "web".into(),
            folder_id: None,
            host: "127.0.0.1".into(),
            port: 2222,
            user: "qs".into(),
            auth_type: AuthType::Password,
            key_path: None,
            proxy_type: ProxyType::None,
            proxy_host: None,
            proxy_port: None,
            proxy_username: None,
            jump_host: None,
            jump_sessions: vec![],
            keepalive: 30,
            timeout: 10,
            auto_reconnect: true,
            default_path: None,
            start_command: None,
            log_enabled: false,
            tags: vec![],
            note: None,
            color: "blue".into(),
            favorite: false,
            last_connected_at: None,
            created_at: "t".into(),
            updated_at: "t".into(),
            forwards: vec![],
        }
    }

    #[test]
    fn terminal_size_clamps_command() {
        assert_eq!(clamp_size(0, 0), (2, 2));
        assert_eq!(clamp_size(120, 40), (120, 40));
        assert_eq!(clamp_size(999, 999), (500, 500));
        assert_eq!(clamp_size(1, 501), (2, 500));
    }

    #[test]
    fn log_override_wins_over_session_default() {
        assert!(should_record(None, true));
        assert!(!should_record(None, false));
        assert!(should_record(Some(true), false));
        assert!(!should_record(Some(false), true));
    }

    #[test]
    fn terminal_request_rejects_proxy_and_jump_host_as_unsupported() {
        let mut session = sample_session();
        session.proxy_type = ProxyType::Http;
        assert_eq!(ensure_supported(&session).unwrap_err().code, "unsupported");

        let mut session = sample_session();
        session.jump_host = Some("ops@10.0.0.5".into());
        assert_eq!(ensure_supported(&session).unwrap_err().code, "unsupported");

        let mut session = sample_session();
        session.jump_host = Some("   ".into());
        assert!(ensure_supported(&session).is_ok());
    }

    #[test]
    fn terminal_connect_maps_unknown_host_to_structured_error() {
        let err = CommandError::from_core(CoreError::UnknownHostKey {
            host: "127.0.0.1".into(),
            port: 2222,
            fingerprint: "SHA256:abc".into(),
        });
        assert_eq!(err.code, "unknown_host_key");
        assert_eq!(err.details.unwrap()["fingerprint"], "SHA256:abc");
    }

    fn live_input(host: String, port: i64, user: String) -> SessionInput {
        SessionInput {
            name: "live".into(),
            folder_id: None,
            host,
            port,
            user,
            auth_type: AuthType::Password,
            key_path: None,
            proxy_type: ProxyType::None,
            proxy_host: None,
            proxy_port: None,
            proxy_username: None,
            jump_host: None,
            jump_sessions: vec![],
            keepalive: 30,
            timeout: 10,
            auto_reconnect: false,
            default_path: None,
            start_command: None,
            log_enabled: false,
            tags: vec![],
            note: None,
            color: "blue".into(),
            favorite: false,
            forwards: vec![],
        }
    }

    async fn wait_until(mut condition: impl FnMut() -> bool, timeout: Duration, what: &str) {
        let deadline = tokio::time::Instant::now() + timeout;
        while !condition() {
            assert!(
                tokio::time::Instant::now() < deadline,
                "timed out waiting for {what}"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    /// Live smoke test against the WSL sshd from `tools/test-ssh/README.md`.
    ///
    /// Ignored by default. Override with `QS_TEST_SSH_HOST`, `QS_TEST_SSH_PORT`,
    /// `QS_TEST_SSH_USER`, and `QS_TEST_SSH_PASSWORD`.
    #[tokio::test]
    #[ignore = "requires a live sshd on 127.0.0.1:2222 (qs/qs-test)"]
    async fn live_connect_streams_bytes_and_disconnects() {
        let host = std::env::var("QS_TEST_SSH_HOST").unwrap_or_else(|_| "127.0.0.1".into());
        let port = std::env::var("QS_TEST_SSH_PORT")
            .ok()
            .and_then(|value| value.parse().ok())
            .unwrap_or(2222);
        let user = std::env::var("QS_TEST_SSH_USER").unwrap_or_else(|_| "qs".into());
        let password = std::env::var("QS_TEST_SSH_PASSWORD").unwrap_or_else(|_| "qs-test".into());

        let mut store = Store::open_in_memory().unwrap();
        let session = store
            .create_session("live-1", &live_input(host, port, user))
            .unwrap();
        let store = Arc::new(Mutex::new(store));

        let vault = Arc::new(MemoryCredentialStore::default());
        vault
            .set(
                &password_account(&session.id),
                &SecretString::from(password),
            )
            .unwrap();
        let vault: Arc<dyn CredentialStore> = vault;

        let dir = tempfile::tempdir().unwrap();
        let paths = AppPaths {
            db: dir.path().join("quickshell.db"),
            known_hosts: dir.path().join("known_hosts"),
            app_data: dir.path().to_path_buf(),
            logs: dir.path().join("logs"),
        };

        let data = Arc::new(Mutex::new(Vec::<u8>::new()));
        let data_sink = Arc::clone(&data);
        let on_data: Channel<InvokeResponseBody> = Channel::new(move |body| {
            if let InvokeResponseBody::Raw(bytes) = body {
                data_sink.lock().unwrap().extend_from_slice(&bytes);
            }
            Ok(())
        });

        let events = Arc::new(Mutex::new(Vec::<serde_json::Value>::new()));
        let events_sink = Arc::clone(&events);
        let on_event: Channel<TerminalEvent> = Channel::new(move |body| {
            if let InvokeResponseBody::Json(json) = body
                && let Ok(value) = serde_json::from_str(&json)
            {
                events_sink.lock().unwrap().push(value);
            }
            Ok(())
        });

        let terminals = TerminalManager::default();
        let result = connect(
            store,
            vault,
            paths,
            &tokio::sync::Mutex::new(()),
            terminals.clone(),
            crate::terminal::SessionLogManager::default(),
            crate::tail::LogTailManager::default(),
            ConnectSessionRequest {
                session_id: session.id.clone(),
                cols: 0,
                rows: 999,
                trust_new_host: true,
                log_override: None,
            },
            on_data,
            on_event,
        )
        .await
        .expect("connect should succeed against the live sshd");

        assert_eq!((result.cols, result.rows), (2, 500));
        assert_eq!(result.session_id, session.id);
        assert_eq!(result.title, "live");
        assert!(!result.terminal_id.is_empty());
        assert_eq!(terminals.len().await, 1);

        wait_until(
            || !data.lock().unwrap().is_empty(),
            Duration::from_secs(10),
            "first terminal output",
        )
        .await;

        terminals
            .send(
                &result.terminal_id,
                TerminalCommand::Write(b"echo terminal-ok\r".to_vec()),
            )
            .await
            .unwrap();
        wait_until(
            || String::from_utf8_lossy(&data.lock().unwrap()).contains("terminal-ok"),
            Duration::from_secs(10),
            "echo output",
        )
        .await;

        terminals
            .send(
                &result.terminal_id,
                TerminalCommand::Resize {
                    cols: 120,
                    rows: 40,
                },
            )
            .await
            .unwrap();

        terminals.disconnect(&result.terminal_id).await;
        tokio::time::timeout(Duration::from_secs(10), async {
            while terminals.len().await != 0 {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("disconnect should remove the terminal");

        let events = events.lock().unwrap();
        assert!(
            events.iter().any(|event| event["type"] == "connected"),
            "expected a connected event: {events:?}"
        );
        let closed = events
            .iter()
            .find(|event| event["type"] == "closed")
            .expect("expected a closed event");
        assert_eq!(closed["payload"]["cause"], "user");
    }
}
