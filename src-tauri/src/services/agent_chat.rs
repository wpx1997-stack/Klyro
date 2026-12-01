use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use klyro_agent::runner::CancelToken;

use crate::error::CommandError;

#[derive(Debug, Clone)]
pub struct RunHandle {
    pub run_id: String,
    pub cancel: CancelToken,
}

/// Tracks the single active chat run per Agent session.
#[derive(Debug, Clone, Default)]
pub struct AgentChatManager {
    inner: Arc<Mutex<Registry>>,
}

#[derive(Default, Debug)]
struct Registry {
    runs: HashMap<String, RunEntry>,
    by_session: HashMap<String, String>,
}

#[derive(Debug)]
struct RunEntry {
    cancel: CancelToken,
}

impl AgentChatManager {
    pub fn begin(&self, session_id: &str, run_id: &str) -> Result<RunHandle, CommandError> {
        let mut registry = self
            .inner
            .lock()
            .map_err(|_| CommandError::internal("Agent 运行锁不可用"))?;
        if registry.by_session.contains_key(session_id) {
            return Err(CommandError::new("busy", "当前会话正在生成回答"));
        }
        let cancel = CancelToken::new();
        registry
            .by_session
            .insert(session_id.to_string(), run_id.to_string());
        registry.runs.insert(
            run_id.to_string(),
            RunEntry {
                cancel: cancel.clone(),
            },
        );
        Ok(RunHandle {
            run_id: run_id.to_string(),
            cancel,
        })
    }

    pub fn stop(&self, session_id: &str) -> bool {
        let Ok(registry) = self.inner.lock() else {
            return false;
        };
        let Some(run_id) = registry.by_session.get(session_id) else {
            return false;
        };
        let Some(entry) = registry.runs.get(run_id) else {
            return false;
        };
        entry.cancel.cancel();
        true
    }

    pub fn finish(&self, session_id: &str, run_id: &str) {
        let Ok(mut registry) = self.inner.lock() else {
            return;
        };
        if registry.by_session.get(session_id).map(String::as_str) != Some(run_id) {
            return;
        }
        registry.by_session.remove(session_id);
        registry.runs.remove(run_id);
    }

    pub fn is_running(&self, session_id: &str) -> bool {
        self.inner
            .lock()
            .map(|registry| registry.by_session.contains_key(session_id))
            .unwrap_or(false)
    }
}

/// Releases the registry entry on every exit, including panic.
pub struct RunGuard {
    manager: AgentChatManager,
    session_id: String,
    run_id: String,
}

impl RunGuard {
    pub fn new(manager: AgentChatManager, session_id: String, run_id: String) -> Self {
        Self {
            manager,
            session_id,
            run_id,
        }
    }
}

impl Drop for RunGuard {
    fn drop(&mut self) {
        self.manager.finish(&self.session_id, &self.run_id);
    }
}

#[cfg(test)]
mod tests {
    use super::AgentChatManager;

    #[test]
    fn second_run_on_the_same_session_is_busy() {
        let manager = AgentChatManager::default();
        let first = manager.begin("s-1", "r-1").unwrap();
        assert!(manager.begin("s-1", "r-2").is_err());
        manager.finish("s-1", &first.run_id);
        assert!(manager.begin("s-1", "r-2").is_ok());
    }

    #[test]
    fn stop_is_idempotent_and_cancels_the_token() {
        let manager = AgentChatManager::default();
        let handle = manager.begin("s-1", "r-1").unwrap();
        assert!(manager.stop("s-1"));
        assert!(handle.cancel.is_cancelled());
        assert!(manager.stop("s-1"));
        manager.finish("s-1", "r-1");
        assert!(!manager.stop("s-1"));
    }

    #[test]
    fn finish_of_a_stale_run_does_not_clear_the_new_run() {
        let manager = AgentChatManager::default();
        let first = manager.begin("s-1", "r-1").unwrap();
        manager.finish("s-1", "r-1");
        let second = manager.begin("s-1", "r-2").unwrap();
        manager.finish("s-1", &first.run_id);
        assert!(manager.is_running("s-1"));
        manager.finish("s-1", &second.run_id);
        assert!(!manager.is_running("s-1"));
    }
}
