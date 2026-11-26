use crate::CoreError;
use russh::keys::known_hosts::{check_known_hosts_path, learn_known_hosts_path};
use russh::keys::PublicKey;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

/// A host key the user explicitly confirmed by exact SHA256 fingerprint.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TrustedHostKey {
    pub host: String,
    pub port: u16,
    pub fingerprint: String,
}

#[derive(Debug, Clone)]
pub struct KnownHosts {
    pub path: PathBuf,
    pub trust_new: bool,
    pub trusted: Vec<TrustedHostKey>,
}

impl KnownHosts {
    pub fn verify(&self, host: &str, port: u16, key: &PublicKey) -> Result<(), CoreError> {
        match check_known_hosts_path(host, port, key, &self.path) {
            Ok(true) => Ok(()),
            Ok(false) if self.trust_new => {
                learn_known_hosts_path(host, port, key, &self.path)
                    .map_err(map_known_hosts_error)?;
                Ok(())
            }
            Ok(false) => {
                let fingerprint = fingerprint(key);
                let explicitly_trusted = self.trusted.iter().any(|trusted| {
                    trusted.host == host
                        && trusted.port == port
                        && trusted.fingerprint == fingerprint
                });
                if explicitly_trusted {
                    learn_known_hosts_path(host, port, key, &self.path)
                        .map_err(map_known_hosts_error)?;
                    Ok(())
                } else {
                    Err(CoreError::UnknownHostKey {
                        host: host.to_owned(),
                        port,
                        fingerprint,
                    })
                }
            }
            Err(russh::keys::Error::KeyChanged { .. }) => Err(CoreError::HostKeyMismatch {
                host: host.to_owned(),
                port,
            }),
            Err(err) => Err(map_known_hosts_error(err)),
        }
    }
}

pub fn fingerprint(key: &PublicKey) -> String {
    key.fingerprint(russh::keys::ssh_key::HashAlg::Sha256)
        .to_string()
}

fn map_known_hosts_error(err: russh::keys::Error) -> CoreError {
    match err {
        russh::keys::Error::IO(err) => CoreError::Io(err),
        other => CoreError::Key(other.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use russh::keys::PublicKey;
    use std::path::Path;
    use tempfile::tempdir;

    fn test_public_key() -> PublicKey {
        let key = ssh_key::PrivateKey::random(&mut rand::rngs::OsRng, ssh_key::Algorithm::Ed25519)
            .expect("generate test key");
        let openssh = key.public_key().to_openssh().expect("encode public key");
        PublicKey::from_openssh(&openssh).expect("parse public key")
    }

    fn store(path: &Path, trust_new: bool) -> KnownHosts {
        KnownHosts {
            path: path.to_path_buf(),
            trust_new,
            trusted: Vec::new(),
        }
    }

    #[test]
    fn unknown_host_is_rejected() {
        let dir = tempdir().unwrap();
        let path_buf = dir.path().join("known_hosts");
        let key = test_public_key();
        let err = store(&path_buf, false)
            .verify("127.0.0.1", 22, &key)
            .unwrap_err();
        match err {
            CoreError::UnknownHostKey {
                host,
                port,
                fingerprint,
            } => {
                assert_eq!(host, "127.0.0.1");
                assert_eq!(port, 22);
                assert!(!fingerprint.is_empty());
            }
            other => panic!("expected UnknownHostKey, got {other:?}"),
        }
    }

    #[test]
    fn trust_new_learns_host_and_second_check_passes() {
        let dir = tempdir().unwrap();
        let path_buf = dir.path().join("known_hosts");
        let key = test_public_key();

        store(&path_buf, true)
            .verify("127.0.0.1", 22, &key)
            .unwrap();
        let written = std::fs::read_to_string(&path_buf).unwrap();
        assert!(written.contains("127.0.0.1"));

        store(&path_buf, false)
            .verify("127.0.0.1", 22, &key)
            .unwrap();
    }

    #[test]
    fn trusted_fingerprint_learns_only_the_matching_key() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("known_hosts");
        let key = test_public_key();
        let other = test_public_key();

        let wrong = KnownHosts {
            path: path.clone(),
            trust_new: false,
            trusted: vec![TrustedHostKey {
                host: "127.0.0.1".into(),
                port: 22,
                fingerprint: fingerprint(&other),
            }],
        };
        assert!(wrong.verify("127.0.0.1", 22, &key).is_err());

        let right = KnownHosts {
            path,
            trust_new: false,
            trusted: vec![TrustedHostKey {
                host: "127.0.0.1".into(),
                port: 22,
                fingerprint: fingerprint(&key),
            }],
        };
        right.verify("127.0.0.1", 22, &key).unwrap();
        store(dir.path().join("known_hosts").as_path(), false)
            .verify("127.0.0.1", 22, &key)
            .unwrap();
    }

    #[test]
    fn changed_key_is_rejected() {
        let dir = tempdir().unwrap();
        let path_buf = dir.path().join("known_hosts");
        let key_a = test_public_key();
        let key_b = test_public_key();

        store(&path_buf, true)
            .verify("127.0.0.1", 22, &key_a)
            .unwrap();
        let err = store(&path_buf, false)
            .verify("127.0.0.1", 22, &key_b)
            .unwrap_err();
        assert!(matches!(err, CoreError::HostKeyMismatch { .. }));
    }

    #[test]
    fn non_default_port_uses_bracket_format() {
        let dir = tempdir().unwrap();
        let path_buf = dir.path().join("known_hosts");
        let key = test_public_key();

        store(&path_buf, true)
            .verify("127.0.0.1", 2222, &key)
            .unwrap();
        let written = std::fs::read_to_string(&path_buf).unwrap();
        assert!(written.contains("[127.0.0.1]:2222"));
    }
}
