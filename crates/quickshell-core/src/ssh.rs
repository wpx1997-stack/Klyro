use crate::auth::load_private_key;
use crate::config::{AuthMethod, ConnectConfig};
use crate::known_hosts::KnownHosts;
use crate::CoreError;
use russh::keys::{HashAlg, PrivateKeyWithHashAlg, PublicKeyOrCertificate};
use russh::ChannelMsg;
use secrecy::ExposeSecret;
use std::sync::Arc;

const AUTH_REJECTED: &str = "服务器拒绝了认证请求，请检查用户名、密码或密钥";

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
