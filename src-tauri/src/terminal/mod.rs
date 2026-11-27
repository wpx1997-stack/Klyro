//! Tauri-side terminal state: connection ownership, control channels, output
//! batching, and close classification.

pub mod batch;
pub mod log_sanitize;
pub mod log_writer;
pub mod logs;
pub mod manager;

use serde::Serialize;

pub use batch::{BatchBuffer, FLUSH_INTERVAL_MS, FLUSH_THRESHOLD_BYTES};
pub use log_sanitize::sanitize_log_bytes;
pub use logs::{
    MAX_LOG_FILES, SessionLogContent, SessionLogContext, SessionLogFile, SessionLogManager,
    SessionLogState, SessionLogStatus,
};
pub use manager::{ManagedTerminal, TerminalControl, TerminalManager};

/// Why a terminal stopped producing output.
#[derive(Debug, Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TerminalCloseCause {
    /// The user closed the tab or ran `disconnect_terminal`.
    User,
    /// The remote shell exited with a status.
    RemoteExit,
    /// The connection dropped without a remote exit status.
    Network,
    /// The end could not be classified.
    Unknown,
}

/// Lifecycle event sent to the frontend on the JSON event channel.
#[derive(Debug, Serialize, Clone)]
#[serde(
    tag = "type",
    content = "payload",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum TerminalEvent {
    Connected {
        cols: u32,
        rows: u32,
    },
    Cwd {
        path: String,
    },
    Closed {
        cause: TerminalCloseCause,
        exit_status: Option<u32>,
        reason: Option<String>,
    },
    Error {
        message: String,
    },
    SessionLogWarning {
        message: String,
    },
}

/// A control message for a terminal's writer task.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TerminalCommand {
    Write(Vec<u8>),
    Resize { cols: u32, rows: u32 },
    Close,
}

/// Classifies how a terminal ended.
///
/// An explicit user close always wins; otherwise a received exit status means
/// the remote shell exited; anything else is treated as a network failure.
pub fn classify_close(user_closed: bool, exit_status: Option<u32>) -> TerminalCloseCause {
    if user_closed {
        TerminalCloseCause::User
    } else if exit_status.is_some() {
        TerminalCloseCause::RemoteExit
    } else {
        TerminalCloseCause::Network
    }
}

#[cfg(test)]
mod tests {
    use super::{TerminalCloseCause, TerminalEvent, classify_close};

    #[test]
    fn close_cause_classification() {
        assert_eq!(classify_close(true, None), TerminalCloseCause::User);
        assert_eq!(classify_close(true, Some(0)), TerminalCloseCause::User);
        assert_eq!(
            classify_close(false, Some(7)),
            TerminalCloseCause::RemoteExit
        );
        assert_eq!(classify_close(false, None), TerminalCloseCause::Network);
    }

    #[test]
    fn terminal_event_variants_serialize_tagged_payloads() {
        let connected = serde_json::to_value(TerminalEvent::Connected {
            cols: 120,
            rows: 40,
        })
        .unwrap();
        assert_eq!(connected["type"], "connected");
        assert_eq!(connected["payload"]["cols"], 120);
        assert_eq!(connected["payload"]["rows"], 40);

        let cwd = serde_json::to_value(TerminalEvent::Cwd {
            path: "/srv/app".into(),
        })
        .unwrap();
        assert_eq!(cwd["type"], "cwd");
        assert_eq!(cwd["payload"]["path"], "/srv/app");

        let closed = serde_json::to_value(TerminalEvent::Closed {
            cause: TerminalCloseCause::Network,
            exit_status: None,
            reason: Some("连接已断开".into()),
        })
        .unwrap();
        assert_eq!(closed["type"], "closed");
        assert_eq!(closed["payload"]["cause"], "network");
        assert!(closed["payload"]["exitStatus"].is_null());
        assert_eq!(closed["payload"]["reason"], "连接已断开");

        let error = serde_json::to_value(TerminalEvent::Error {
            message: "终端错误".into(),
        })
        .unwrap();
        assert_eq!(error["type"], "error");
        assert_eq!(error["payload"]["message"], "终端错误");

        let warning = serde_json::to_value(TerminalEvent::SessionLogWarning {
            message: "日志目录不可写".into(),
        })
        .unwrap();
        assert_eq!(warning["type"], "sessionLogWarning");
        assert_eq!(warning["payload"]["message"], "日志目录不可写");
    }
}
