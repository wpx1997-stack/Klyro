use crate::auth::load_private_key;
use crate::config::{AuthMethod, ConnectConfig, ConnectionChain};
use crate::known_hosts::KnownHosts;
use crate::proxy::{negotiate_stream, raw_stream};
use crate::CoreError;
use russh::keys::{HashAlg, PrivateKeyWithHashAlg, PublicKeyOrCertificate};
use russh::ChannelMsg;
use secrecy::ExposeSecret;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::TcpStream;
use tokio::sync::mpsc;

/// A boxed bidirectional stream accepted by `russh::client::connect_stream`.
pub trait AsyncStream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> AsyncStream for T {}
type BoxStream = Box<dyn AsyncStream>;

/// A channel the server opened for a configured remote forwarding rule. The
/// manager routes it by the port the client asked the server to listen on.
pub struct IncomingTunnel {
    pub connected_port: u16,
    pub stream: Box<dyn AsyncStream>,
}

impl std::fmt::Debug for IncomingTunnel {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("IncomingTunnel")
            .field("connected_port", &self.connected_port)
            .finish_non_exhaustive()
    }
}

struct IncomingForward {
    channel: russh::Channel<russh::client::Msg>,
    connected_port: u16,
}

const AUTH_REJECTED: &str = "服务器拒绝了认证请求，请检查用户名、密码或密钥";

/// Bounded wait for `exit-status`/`close` after the server sends EOF.
pub(crate) const EOF_EXIT_GRACE: Duration = Duration::from_secs(2);

/// Absolute deadline for the `exit-status`/`close` that follows EOF.
///
/// This must live on the reader, not in a single `next_output()` call: callers
/// poll `next_output()` from a `select!` with a ticker, so a local would be
/// reset every time the pending future is cancelled and the grace period would
/// never expire.
#[derive(Debug, Default)]
pub(crate) struct EofGrace {
    deadline: Option<tokio::time::Instant>,
}

impl EofGrace {
    /// Starts the grace period once; repeated EOFs do not extend it.
    pub(crate) fn observe_eof(&mut self, now: tokio::time::Instant) {
        if self.deadline.is_none() {
            self.deadline = Some(now + EOF_EXIT_GRACE);
        }
    }

    pub(crate) fn deadline(&self) -> Option<tokio::time::Instant> {
        self.deadline
    }

    pub(crate) fn is_expired(&self, now: tokio::time::Instant) -> bool {
        matches!(self.deadline, Some(deadline) if now >= deadline)
    }

    pub(crate) fn clear(&mut self) {
        self.deadline = None;
    }
}

/// A connected SSH session. Dropping it closes the connection.
pub struct SshClient {
    handle: russh::client::Handle<ClientHandler>,
    /// The jump connection carrying this client's transport. It must stay
    /// alive for as long as `handle` is used.
    _upstream: Option<Box<SshClient>>,
    incoming: std::sync::Mutex<Option<mpsc::UnboundedReceiver<IncomingTunnel>>>,
}

impl std::fmt::Debug for SshClient {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SshClient").finish_non_exhaustive()
    }
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct ExecOutput {
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub exit_status: Option<u32>,
}

/// One chunk of a long-running command's output.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CommandOutput {
    Data(Vec<u8>),
    Stderr(Vec<u8>),
    ExitStatus(u32),
}

/// A streaming command channel, used for remote log tailing.
///
/// Dropping the reader closes the SSH channel as a backstop so the remote
/// command cannot outlive it, even when a task is aborted.
pub struct CommandReader {
    channel: Option<russh::Channel<russh::client::Msg>>,
    eof_grace: EofGrace,
}

impl CommandReader {
    /// Returns the next chunk, or `None` after the remote command closes.
    ///
    /// EOF alone is not terminal: OpenSSH sends `exit-status` afterwards. The
    /// stored grace deadline bounds that wait without resetting when the caller
    /// cancels a pending poll.
    pub async fn next_output(&mut self) -> Result<Option<CommandOutput>, CoreError> {
        loop {
            let now = tokio::time::Instant::now();
            if self.eof_grace.is_expired(now) {
                self.eof_grace.clear();
                return Ok(None);
            }
            let deadline = self.eof_grace.deadline();
            let channel = match self.channel.as_mut() {
                Some(channel) => channel,
                None => return Ok(None),
            };

            let message = match deadline {
                Some(deadline) => match tokio::time::timeout_at(deadline, channel.wait()).await {
                    Err(_) => {
                        self.eof_grace.clear();
                        return Ok(None);
                    }
                    Ok(message) => message,
                },
                None => channel.wait().await,
            };

            match message {
                Some(ChannelMsg::Data { data }) => {
                    return Ok(Some(CommandOutput::Data(data.to_vec())));
                }
                Some(ChannelMsg::ExtendedData { ext: 1, data }) => {
                    return Ok(Some(CommandOutput::Stderr(data.to_vec())));
                }
                Some(ChannelMsg::ExitStatus { exit_status }) => {
                    // The process is gone; bound the wait for the final close.
                    self.eof_grace.observe_eof(tokio::time::Instant::now());
                    return Ok(Some(CommandOutput::ExitStatus(exit_status)));
                }
                // OpenSSH sends EOF before `exit-status` and `close`.
                Some(ChannelMsg::Eof) => {
                    self.eof_grace.observe_eof(tokio::time::Instant::now());
                }
                Some(ChannelMsg::Close | ChannelMsg::Failure) | None => {
                    self.eof_grace.clear();
                    return Ok(None);
                }
                Some(_) => {}
            }
        }
    }

    /// Requests a remote close and releases the channel.
    ///
    /// The channel stays owned by `self` until the close completes, so a
    /// cancelled/timed-out close still leaves the Drop backstop something to
    /// close.
    pub async fn close(&mut self) {
        let Some(channel) = self.channel.as_ref() else {
            return;
        };
        let _ = channel.close().await;
        self.channel = None;
    }
}

impl Drop for CommandReader {
    fn drop(&mut self) {
        let Some(channel) = self.channel.take() else {
            return;
        };
        // `russh::Channel` does not close on drop. Aborted tasks still need a
        // CHANNEL_CLOSE so the server stops `tail` and frees the channel.
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                let _ = channel.close().await;
            });
        }
    }
}

struct ClientHandler {
    host: String,
    port: u16,
    known_hosts: KnownHosts,
    forwarded_tx: Option<mpsc::UnboundedSender<IncomingForward>>,
}

impl russh::client::Handler for ClientHandler {
    type Error = CoreError;

    async fn check_server_key(
        &mut self,
        server_public_key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        match server_public_key {
            PublicKeyOrCertificate::PublicKey { key, .. } => {
                self.known_hosts.verify(&self.host, self.port, key)?;
                Ok(true)
            }
            PublicKeyOrCertificate::Certificate(_) => Err(CoreError::Auth(
                "服务器使用 SSH 证书，当前版本不支持证书认证".into(),
            )),
        }
    }

    async fn server_channel_open_forwarded_tcpip(
        &mut self,
        channel: russh::Channel<russh::client::Msg>,
        _connected_address: &str,
        connected_port: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: russh::client::ChannelOpenHandle,
        _session: &mut russh::client::Session,
    ) -> Result<(), Self::Error> {
        let Some(tx) = &self.forwarded_tx else {
            reply
                .reject(russh::ChannelOpenFailure::AdministrativelyProhibited)
                .await;
            return Ok(());
        };
        reply.accept().await;
        let _ = tx.send(IncomingForward {
            channel,
            connected_port: connected_port as u16,
        });
        Ok(())
    }
}

/// Builds a russh client config with the session keepalive interval.
pub(crate) fn client_config(keepalive: Option<Duration>) -> russh::client::Config {
    russh::client::Config {
        keepalive_interval: keepalive,
        ..Default::default()
    }
}

impl SshClient {
    pub async fn connect(
        config: &ConnectConfig,
        known_hosts: KnownHosts,
    ) -> Result<Self, CoreError> {
        connect_hop(config, None, known_hosts).await
    }

    /// Connects through an ordered chain of jump hosts.
    ///
    /// Every hop validates and authenticates with its own configuration. A hop
    /// after the first is carried by a `direct-tcpip` channel on the previous
    /// hop, and its own proxy (if any) is negotiated over that channel.
    pub async fn connect_chain(
        chain: &ConnectionChain,
        known_hosts: KnownHosts,
    ) -> Result<Self, CoreError> {
        let mut previous: Option<SshClient> = None;
        for (index, hop) in chain.jumps.iter().enumerate() {
            let next = connect_hop(hop, previous, known_hosts.clone())
                .await
                .map_err(|source| CoreError::Jump {
                    index: index + 1,
                    host: hop.host.clone(),
                    source: Box::new(source),
                })?;
            previous = Some(next);
        }
        connect_hop(&chain.target, previous, known_hosts).await
    }

    /// Whether the underlying SSH connection has ended.
    pub fn is_closed(&self) -> bool {
        self.handle.is_closed()
    }

    /// Opens a TCP channel to `host:port` on the remote side.
    pub async fn direct_tcpip(
        &self,
        host: &str,
        port: u16,
    ) -> Result<Box<dyn AsyncStream>, CoreError> {
        let channel = self
            .handle
            .channel_open_direct_tcpip(host, u32::from(port), "127.0.0.1", 0)
            .await?;
        Ok(Box::new(channel.into_stream()))
    }

    /// Asks the server to listen on `bind:port` and returns the actual port.
    pub async fn tcpip_forward(&self, bind: &str, port: u16) -> Result<u32, CoreError> {
        Ok(self.handle.tcpip_forward(bind, u32::from(port)).await?)
    }

    /// Cancels a remote forwarding request previously made by this client.
    pub async fn cancel_tcpip_forward(&self, bind: &str, port: u16) -> Result<(), CoreError> {
        Ok(self
            .handle
            .cancel_tcpip_forward(bind, u32::from(port))
            .await?)
    }

    /// Takes the server-opened channels for remote forwarding. Can be called
    /// once per connection; later calls return `None`.
    pub fn take_incoming_tunnels(&self) -> Option<mpsc::UnboundedReceiver<IncomingTunnel>> {
        self.incoming
            .lock()
            .ok()
            .and_then(|mut incoming| incoming.take())
    }

    pub(crate) async fn open_session(
        &self,
    ) -> Result<russh::Channel<russh::client::Msg>, CoreError> {
        Ok(self.handle.channel_open_session().await?)
    }

    /// Opens a long-running command channel; output is read with
    /// [`CommandReader::next_output`].
    pub async fn start_command(&self, command: &str) -> Result<CommandReader, CoreError> {
        let channel = self.open_session().await?;
        if let Err(error) = channel.exec(true, command).await {
            // Do not leave an open exec channel behind when the request fails.
            let _ = channel.close().await;
            return Err(error.into());
        }
        Ok(CommandReader {
            channel: Some(channel),
            eof_grace: EofGrace::default(),
        })
    }

    pub async fn exec(&mut self, command: &str) -> Result<ExecOutput, CoreError> {
        let mut channel = self.handle.channel_open_session().await?;
        channel.exec(true, command).await?;

        let mut output = ExecOutput::default();
        while let Some(msg) = channel.wait().await {
            match msg {
                ChannelMsg::Data { data } => output.stdout.extend_from_slice(&data),
                ChannelMsg::ExtendedData { ext: 1, data } => {
                    output.stderr.extend_from_slice(&data);
                }
                ChannelMsg::ExitStatus { exit_status } => {
                    output.exit_status = Some(exit_status);
                }
                ChannelMsg::Close => break,
                _ => {}
            }
        }

        Ok(output)
    }
}

async fn connect_hop(
    config: &ConnectConfig,
    previous: Option<SshClient>,
    known_hosts: KnownHosts,
) -> Result<SshClient, CoreError> {
    config.validate()?;

    let destination_host = config
        .proxy
        .as_ref()
        .map(|proxy| proxy.host.as_str())
        .unwrap_or(config.host.as_str());
    let destination_port = config
        .proxy
        .as_ref()
        .map(|proxy| proxy.port)
        .unwrap_or(config.port);
    let network_host = destination_host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']');

    let stream: BoxStream = match &previous {
        Some(previous) => Box::new(
            previous
                .handle
                .channel_open_direct_tcpip(
                    network_host,
                    u32::from(destination_port),
                    "127.0.0.1",
                    0,
                )
                .await?
                .into_stream(),
        ),
        None => Box::new(TcpStream::connect((network_host, destination_port)).await?),
    };
    let stream = match &config.proxy {
        Some(proxy) => negotiate_stream(stream, proxy, &config.host, config.port).await?,
        None => raw_stream(stream),
    };

    let (forwarded_tx, mut forwarded_rx) = mpsc::unbounded_channel::<IncomingForward>();
    let (tunnel_tx, tunnel_rx) = mpsc::unbounded_channel::<IncomingTunnel>();
    tokio::spawn(async move {
        while let Some(forward) = forwarded_rx.recv().await {
            let tunnel = IncomingTunnel {
                connected_port: forward.connected_port,
                stream: Box::new(forward.channel.into_stream()),
            };
            if tunnel_tx.send(tunnel).is_err() {
                break;
            }
        }
    });

    let handler = ClientHandler {
        host: config
            .host
            .trim()
            .trim_start_matches('[')
            .trim_end_matches(']')
            .to_owned(),
        port: config.port,
        known_hosts,
        forwarded_tx: Some(forwarded_tx),
    };
    let mut handle =
        russh::client::connect_stream(Arc::new(client_config(config.keepalive)), stream, handler)
            .await?;

    let auth = match &config.auth {
        AuthMethod::Password { password } => {
            handle
                .authenticate_password(&config.user, password.expose_secret())
                .await?
        }
        AuthMethod::PublicKey {
            key_path,
            passphrase,
        } => {
            let key = load_private_key(key_path, passphrase.as_ref())?;
            let key = PrivateKeyWithHashAlg::new(Arc::new(key), Some(HashAlg::Sha256));
            handle.authenticate_publickey(&config.user, key).await?
        }
    };

    if !auth.success() {
        return Err(CoreError::Auth(AUTH_REJECTED.into()));
    }

    Ok(SshClient {
        handle,
        _upstream: previous.map(Box::new),
        incoming: std::sync::Mutex::new(Some(tunnel_rx)),
    })
}

#[cfg(test)]
mod tests {
    use super::client_config;
    use std::time::Duration;

    #[test]
    fn keepalive_is_applied_to_russh_config() {
        let config = client_config(Some(Duration::from_secs(30)));
        assert_eq!(config.keepalive_interval, Some(Duration::from_secs(30)));
        assert_eq!(config.keepalive_max, 3);

        let config = client_config(None);
        assert_eq!(config.keepalive_interval, None);
    }
}
