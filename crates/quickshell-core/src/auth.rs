use crate::CoreError;
use secrecy::{ExposeSecret, SecretString};
use std::path::Path;

pub(crate) fn load_private_key(
    key_path: &Path,
    passphrase: Option<&SecretString>,
) -> Result<russh::keys::PrivateKey, CoreError> {
    let password = passphrase.map(|passphrase| passphrase.expose_secret());
    russh::keys::load_secret_key(key_path, password)
        .map_err(|err| CoreError::Key(format!("{}: {}", key_path.display(), err)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use tempfile::{tempdir, TempDir};

    fn write_test_key(dir: &TempDir, passphrase: Option<&str>) -> PathBuf {
        let key = ssh_key::PrivateKey::random(
            &mut rand::rngs::OsRng,
            ssh_key::Algorithm::Ed25519,
        )
        .expect("generate test key");

        let key = if let Some(passphrase) = passphrase {
            key.encrypt(&mut rand::rngs::OsRng, passphrase)
                .expect("encrypt test key")
        } else {
            key
        };

        let path = dir.path().join("id_ed25519");
        key.write_openssh_file(&path, ssh_key::LineEnding::LF)
            .expect("write test key");
        path
    }

    #[test]
    fn loads_unencrypted_ed25519_key() {
        let dir = tempdir().unwrap();
        let path = write_test_key(&dir, None);
        assert!(load_private_key(&path, None).is_ok());
    }

    #[test]
    fn loads_encrypted_key_with_correct_passphrase() {
        let dir = tempdir().unwrap();
        let path = write_test_key(&dir, Some("secret"));
        let passphrase = SecretString::from("secret".to_owned());
        assert!(load_private_key(&path, Some(&passphrase)).is_ok());
    }

    #[test]
    fn rejects_encrypted_key_with_wrong_passphrase() {
        let dir = tempdir().unwrap();
        let path = write_test_key(&dir, Some("secret"));
        let passphrase = SecretString::from("wrong".to_owned());
        assert!(matches!(
            load_private_key(&path, Some(&passphrase)),
            Err(CoreError::Key(_))
        ));
    }

    #[test]
    fn rejects_missing_key_file() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("missing-key");
        assert!(matches!(
            load_private_key(&path, None),
            Err(CoreError::Key(_))
        ));
    }

    #[test]
    fn rejects_garbage_key_file() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("garbage-key");
        std::fs::write(&path, b"not a key").unwrap();
        assert!(matches!(
            load_private_key(&path, None),
            Err(CoreError::Key(_))
        ));
    }
}
