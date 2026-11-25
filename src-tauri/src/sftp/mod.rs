//! SFTP browsing sessions shared by the file commands.
//!
//! One reusable SFTP channel is kept per live terminal so listing, metadata,
//! editing and directory operations all share the terminal's SSH connection.

pub mod manager;

pub use manager::{SessionCache, SftpManager};
