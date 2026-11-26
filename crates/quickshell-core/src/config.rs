use crate::CoreError;
use secrecy::{ExposeSecret, SecretString};
use std::path::PathBuf;

#[derive(Debug)]
pub enum AuthMethod {
    Password {
        password: SecretString,
    },
    PublicKey {
        key_path: PathBuf,
        passphrase: Option<SecretString>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProxyKind {
    Http,
    Socks5,
}

pub struct ProxyConfig {
    pub kind: ProxyKind,
    pub host: String,
    pub port: u16,
    pub username: Option<String>,
    pub password: Option<SecretString>,
}

impl std::fmt::Debug for ProxyConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProxyConfig")
            .field("kind", &self.kind)
            .field("host", &self.host)
            .field("port", &self.port)
            .field("username", &self.username)
            .field("password", &self.password.as_ref().map(|_| "<redacted>"))
            .finish()
    }
}

#[derive(Debug)]
pub struct ConnectConfig {
    pub host: String,
    pub port: u16,
    pub user: String,
    pub auth: AuthMethod,
}

impl ConnectConfig {
    pub fn validate(&self) -> Result<(), CoreError> {
        if self.host.trim().is_empty() {
            return Err(CoreError::InvalidConfig("host is required".into()));
        }
        if self.port == 0 {
            return Err(CoreError::InvalidConfig(
                "port must be between 1 and 65535".into(),
            ));
        }
        if self.user.trim().is_empty() {
            return Err(CoreError::InvalidConfig("user is required".into()));
        }

        match &self.auth {
            AuthMethod::Password { password } if password.expose_secret().is_empty() => {
                Err(CoreError::InvalidConfig("password is required".into()))
            }
            AuthMethod::PublicKey { key_path, .. } if key_path.as_os_str().is_empty() => {
                Err(CoreError::InvalidConfig("key path is required".into()))
            }
            _ => Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn valid() -> ConnectConfig {
        ConnectConfig {
            host: "127.0.0.1".into(),
            port: 22,
            user: "root".into(),
            auth: AuthMethod::Password {
                password: SecretString::from("test".to_owned()),
            },
        }
    }

    #[test]
    fn accepts_valid_password_config() {
        assert!(valid().validate().is_ok());
    }

    #[test]
    fn rejects_empty_host() {
        let mut cfg = valid();
        cfg.host = "   ".into();
        assert!(matches!(cfg.validate(), Err(CoreError::InvalidConfig(_))));
    }

    #[test]
    fn rejects_zero_port() {
        let mut cfg = valid();
        cfg.port = 0;
        assert!(matches!(cfg.validate(), Err(CoreError::InvalidConfig(_))));
    }

    #[test]
    fn rejects_empty_user() {
        let mut cfg = valid();
        cfg.user = "".into();
        assert!(matches!(cfg.validate(), Err(CoreError::InvalidConfig(_))));
    }

    #[test]
    fn rejects_empty_password() {
        let cfg = ConnectConfig {
            auth: AuthMethod::Password {
                password: SecretString::from(String::new()),
            },
            ..valid()
        };
        assert!(matches!(cfg.validate(), Err(CoreError::InvalidConfig(_))));
    }

    #[test]
    fn rejects_empty_key_path() {
        let cfg = ConnectConfig {
            auth: AuthMethod::PublicKey {
                key_path: PathBuf::new(),
                passphrase: None,
            },
            ..valid()
        };
        assert!(matches!(cfg.validate(), Err(CoreError::InvalidConfig(_))));
    }

    #[test]
    fn debug_output_does_not_leak_password() {
        let cfg = valid();
        let rendered = format!("{cfg:?}");
        assert!(
            !rendered.contains("test"),
            "secret leaked in Debug: {rendered}"
        );
    }
}
