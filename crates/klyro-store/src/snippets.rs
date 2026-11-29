use rusqlite::Row;

use crate::db::now_rfc3339;
use crate::error::StoreError;
use crate::models::Snippet;
use crate::Store;

impl Store {
    /// Lists snippets ordered by last use (least recently used last), then by
    /// name, case-insensitively.
    pub fn list_snippets(&self) -> Result<Vec<Snippet>, StoreError> {
        let mut stmt = self.conn.prepare(
            "SELECT id, name, command, category, description, last_used_at, created_at, updated_at \
             FROM snippets \
             ORDER BY last_used_at IS NULL, last_used_at DESC, name COLLATE NOCASE",
        )?;
        let rows = stmt.query_map([], row_to_snippet)?;
        let mut snippets = Vec::new();
        for row in rows {
            snippets.push(row?);
        }
        Ok(snippets)
    }

    /// Creates a snippet. Name and command are trimmed and must be non-empty;
    /// the command must be a single line. An empty category becomes "其他".
    pub fn create_snippet(
        &mut self,
        id: &str,
        name: &str,
        command: &str,
        category: &str,
        description: &str,
    ) -> Result<Snippet, StoreError> {
        let (name, command, category, description) =
            validated_snippet_fields(name, command, category, description)?;
        let now = now_rfc3339();
        self.conn.execute(
            "INSERT INTO snippets \
             (id, name, command, category, description, last_used_at, created_at, updated_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, NULL, ?6, ?6)",
            rusqlite::params![id, name, command, category, description, now],
        )?;
        Ok(Snippet {
            id: id.to_string(),
            name,
            command,
            category,
            description,
            last_used_at: None,
            created_at: now.clone(),
            updated_at: now,
        })
    }

    /// Updates a snippet's editable fields. Validation matches
    /// [`Store::create_snippet`]; `last_used_at` is preserved.
    pub fn update_snippet(
        &mut self,
        id: &str,
        name: &str,
        command: &str,
        category: &str,
        description: &str,
    ) -> Result<Snippet, StoreError> {
        let (name, command, category, description) =
            validated_snippet_fields(name, command, category, description)?;
        let now = now_rfc3339();
        let affected = self.conn.execute(
            "UPDATE snippets SET name = ?1, command = ?2, category = ?3, description = ?4, \
             updated_at = ?5 WHERE id = ?6",
            rusqlite::params![name, command, category, description, now, id],
        )?;
        if affected == 0 {
            return Err(StoreError::NotFound);
        }
        Ok(self.conn.query_row(
            "SELECT id, name, command, category, description, last_used_at, created_at, updated_at \
             FROM snippets WHERE id = ?1",
            rusqlite::params![id],
            row_to_snippet,
        )?)
    }

    /// Deletes a snippet.
    pub fn delete_snippet(&mut self, id: &str) -> Result<(), StoreError> {
        let affected = self
            .conn
            .execute("DELETE FROM snippets WHERE id = ?1", rusqlite::params![id])?;
        if affected == 0 {
            return Err(StoreError::NotFound);
        }
        Ok(())
    }

    /// Marks a snippet as used now, returning the updated record.
    pub fn mark_snippet_used(&mut self, id: &str) -> Result<Snippet, StoreError> {
        let now = now_rfc3339();
        let affected = self.conn.execute(
            "UPDATE snippets SET last_used_at = ?1 WHERE id = ?2",
            rusqlite::params![now, id],
        )?;
        if affected == 0 {
            return Err(StoreError::NotFound);
        }
        Ok(self.conn.query_row(
            "SELECT id, name, command, category, description, last_used_at, created_at, updated_at \
             FROM snippets WHERE id = ?1",
            rusqlite::params![id],
            row_to_snippet,
        )?)
    }
}

/// Validates and normalizes snippet input, returning owned, trimmed fields.
fn validated_snippet_fields(
    name: &str,
    command: &str,
    category: &str,
    description: &str,
) -> Result<(String, String, String, String), StoreError> {
    let name = name.trim();
    if name.is_empty() {
        return Err(StoreError::InvalidInput("快捷命令名称不能为空".into()));
    }
    let command = command.trim();
    if command.is_empty() {
        return Err(StoreError::InvalidInput("快捷命令不能为空".into()));
    }
    if command.contains('\r') || command.contains('\n') {
        return Err(StoreError::InvalidInput("快捷命令必须是单行命令".into()));
    }
    let category = category.trim();
    let category = if category.is_empty() {
        "其他"
    } else {
        category
    };
    Ok((
        name.to_string(),
        command.to_string(),
        category.to_string(),
        description.trim().to_string(),
    ))
}

fn row_to_snippet(row: &Row<'_>) -> rusqlite::Result<Snippet> {
    Ok(Snippet {
        id: row.get(0)?,
        name: row.get(1)?,
        command: row.get(2)?,
        category: row.get(3)?,
        description: row.get(4)?,
        last_used_at: row.get(5)?,
        created_at: row.get(6)?,
        updated_at: row.get(7)?,
    })
}

#[cfg(test)]
mod tests {
    use crate::{Store, StoreError};

    #[test]
    fn snippet_crud_roundtrip() {
        let mut store = Store::open_in_memory().unwrap();
        let created = store
            .create_snippet("s1", " 查看磁盘 ", "df -h", " 系统 ", " 水位 ")
            .unwrap();
        assert_eq!(created.name, "查看磁盘");
        assert_eq!(created.category, "系统");
        assert_eq!(created.description, "水位");
        assert_eq!(store.list_snippets().unwrap().len(), 1);

        let updated = store
            .update_snippet("s1", "磁盘", "df -hT", "", "")
            .unwrap();
        assert_eq!(updated.command, "df -hT");
        assert_eq!(updated.category, "其他");

        let used = store.mark_snippet_used("s1").unwrap();
        assert!(used.last_used_at.is_some());

        store.delete_snippet("s1").unwrap();
        assert!(store.list_snippets().unwrap().is_empty());
    }

    #[test]
    fn rejects_empty_fields_and_multiline_commands() {
        let mut store = Store::open_in_memory().unwrap();
        assert!(matches!(
            store.create_snippet("s1", " ", "df -h", "", ""),
            Err(StoreError::InvalidInput(_))
        ));
        assert!(matches!(
            store.create_snippet("s2", "磁盘", " ", "", ""),
            Err(StoreError::InvalidInput(_))
        ));
        assert!(matches!(
            store.create_snippet("s3", "多行", "echo a\necho b", "", ""),
            Err(StoreError::InvalidInput(_))
        ));
    }

    #[test]
    fn lists_recently_used_first() {
        let mut store = Store::open_in_memory().unwrap();
        store
            .create_snippet("a", "Alpha", "echo a", "", "")
            .unwrap();
        store.create_snippet("b", "Beta", "echo b", "", "").unwrap();
        store.mark_snippet_used("b").unwrap();
        let ids: Vec<_> = store
            .list_snippets()
            .unwrap()
            .into_iter()
            .map(|s| s.id)
            .collect();
        assert_eq!(ids, vec!["b", "a"]);
    }

    #[test]
    fn updates_and_deletes_unknown_ids_as_not_found() {
        let mut store = Store::open_in_memory().unwrap();
        assert!(matches!(
            store.update_snippet("missing", "x", "y", "", ""),
            Err(StoreError::NotFound)
        ));
        assert!(matches!(
            store.delete_snippet("missing"),
            Err(StoreError::NotFound)
        ));
        assert!(matches!(
            store.mark_snippet_used("missing"),
            Err(StoreError::NotFound)
        ));
    }
}
