use serde::{Deserialize, Serialize};

/// A session group. M1 only creates top-level folders; `parent_id` reserves
/// space for a future nested tree.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Folder {
    pub id: String,
    pub name: String,
    pub parent_id: Option<String>,
    pub sort_order: i64,
    pub created_at: String,
    pub updated_at: String,
}
