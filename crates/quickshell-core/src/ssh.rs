use crate::auth::load_private_key;
use crate::config::{AuthMethod, ConnectConfig};
use crate::known_hosts::KnownHosts;
use crate::CoreError;
use russh::keys::{HashAlg, PrivateKeyWithHashAlg, PublicKeyOrCertificate};
use russh::ChannelMsg;
use secrecy::ExposeSecret;
use std::sync::Arc;
use std::time::Duration;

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
}

impl SshClient {
    pub async fn connect(
        config: &ConnectConfig,
        known_hosts: KnownHosts,
    ) -> Result<Self, CoreError> {
        config.validate()?;

        let handler = ClientHandler {
            host: config.host.clone(),
            port: config.port,
            known_hosts,
        };

        let mut handle = russh::client::connect(
            Arc::new(russh::client::Config::default()),
            (config.host.as_str(), config.port),
            handler,
        )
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

        Ok(Self { handle })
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
