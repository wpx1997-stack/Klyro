//! Remote log tail helpers.

pub mod command;
pub mod manager;

use serde::Serialize;

pub use manager::LogTailManager;

/// Events sent to the split log pane for one tail task.
#[derive(Debug, Clone, Serialize)]
#[serde(
    tag = "type",
    content = "payload",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum TailEvent {
    Lines { lines: Vec<String> },
    Error { message: String },
    Closed { reason: Option<String> },
}

#[cfg(test)]
mod tests {
    use super::TailEvent;

    #[test]
    fn event_serialization_uses_tagged_payloads() {
        let lines = serde_json::to_value(TailEvent::Lines {
            lines: vec!["a".into(), "b".into()],
        })
        .unwrap();
        assert_eq!(lines["type"], "lines");
        assert_eq!(lines["payload"]["lines"][0], "a");

        let error = serde_json::to_value(TailEvent::Error {
            message: "boom".into(),
        })
        .unwrap();
        assert_eq!(error["type"], "error");
        assert_eq!(error["payload"]["message"], "boom");

        let closed = serde_json::to_value(TailEvent::Closed {
            reason: Some("exit 1".into()),
        })
        .unwrap();
        assert_eq!(closed["type"], "closed");
        assert_eq!(closed["payload"]["reason"], "exit 1");
    }
}
