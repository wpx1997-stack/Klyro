/// Metadata about the SSH session an Agent conversation is bound to.
///
/// This is context only: M2 never executes commands, so the model must not
/// treat it as evidence that anything has run on the host.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatContext {
    pub host: String,
    pub user: String,
    pub cwd: String,
}
