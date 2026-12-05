use rusqlite::{OptionalExtension, Row};

use crate::db::now_rfc3339;
use crate::error::StoreError;
use crate::models::Folder;
use crate::Store;

impl Store {
    /// Lists folders ordered by `sort_order` then name (case-insensitive).
    pub fn list_folders(&self) -> Result<Vec<Folder>, StoreError> {
        let mut stmt = self.conn.prepare(
            "SELECT id, name, parent_id, sort_order, created_at, updated_at \
             FROM folders ORDER BY sort_order, name COLLATE NOCASE",
        )?;
        let rows = stmt.query_map([], row_to_folder)?;
        let mut folders = Vec::new();
        for row in rows {
            folders.push(row?);
        }
        Ok(folders)
    }

    /// Creates a folder. The name is trimmed; an empty name is rejected, as is
    /// a name already used by another folder in the same parent scope.
    pub fn create_folder(
        &mut self,
        id: &str,
        name: &str,
        parent_id: Option<&str>,
    ) -> Result<Folder, StoreError> {
        let name = self.validate_folder_name(name, parent_id, None)?;
        let now = now_rfc3339();
        self.conn.execute(
            "INSERT INTO folders (id, name, parent_id, sort_order, created_at, updated_at) \
             VALUES (?1, ?2, ?3, 0, ?4, ?4)",
            rusqlite::params![id, name, parent_id, now],
        )?;
        Ok(Folder {
            id: id.to_string(),
            name: name.to_string(),
            parent_id: parent_id.map(str::to_string),
            sort_order: 0,
            created_at: now.clone(),
            updated_at: now,
        })
    }

    /// Renames a folder. Uses the same name validation as creation, but skips
    /// the folder itself so a no-op rename (or a case tweak) stays allowed.
    pub fn rename_folder(&mut self, id: &str, name: &str) -> Result<Folder, StoreError> {
        let parent_id: Option<String> = self
            .conn
            .query_row(
                "SELECT parent_id FROM folders WHERE id = ?1",
                rusqlite::params![id],
                |row| row.get(0),
            )
            .optional()?
            .ok_or(StoreError::NotFound)?;
        let name = self.validate_folder_name(name, parent_id.as_deref(), Some(id))?;
        let now = now_rfc3339();
        let affected = self.conn.execute(
            "UPDATE folders SET name = ?1, updated_at = ?2 WHERE id = ?3",
            rusqlite::params![name, now, id],
        )?;
        if affected == 0 {
            return Err(StoreError::NotFound);
        }
        Ok(self.conn.query_row(
            "SELECT id, name, parent_id, sort_order, created_at, updated_at \
             FROM folders WHERE id = ?1",
            rusqlite::params![id],
            row_to_folder,
        )?)
    }

    /// Deletes a folder. Child folders are cascade-deleted by the foreign key;
    /// sessions referencing it are set back to ungrouped (`ON DELETE SET NULL`).
    pub fn delete_folder(&mut self, id: &str) -> Result<(), StoreError> {
        let affected = self
            .conn
            .execute("DELETE FROM folders WHERE id = ?1", rusqlite::params![id])?;
        if affected == 0 {
            return Err(StoreError::NotFound);
        }
        Ok(())
    }

    /// Shared folder-name validation: trims, rejects empty names, and rejects
    /// duplicates within the same parent scope. `exclude_id` lets a rename
    /// ignore the folder being edited.
    fn validate_folder_name(
        &self,
        name: &str,
        parent_id: Option<&str>,
        exclude_id: Option<&str>,
    ) -> Result<String, StoreError> {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return Err(StoreError::InvalidInput("分组名称不能为空".into()));
        }
        let duplicate: bool = self.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM folders \
             WHERE name = ?1 AND parent_id IS ?2 \
             AND (?3 IS NULL OR id <> ?3))",
            rusqlite::params![trimmed, parent_id, exclude_id],
            |row| row.get(0),
        )?;
        if duplicate {
            return Err(StoreError::InvalidInput(format!(
                "分组名称「{trimmed}」已存在，请换一个名称"
            )));
        }
        Ok(trimmed.to_string())
    }
}

fn row_to_folder(row: &Row<'_>) -> rusqlite::Result<Folder> {
    Ok(Folder {
        id: row.get(0)?,
        name: row.get(1)?,
        parent_id: row.get(2)?,
        sort_order: row.get(3)?,
        created_at: row.get(4)?,
        updated_at: row.get(5)?,
    })
}

#[cfg(test)]
mod tests {
    use crate::{Store, StoreError};

    #[test]
    fn folder_crud_roundtrip() {
        let mut store = Store::open_in_memory().unwrap();
        let created = store.create_folder("f-prod", " 生产环境 ", None).unwrap();
        assert_eq!(created.name, "生产环境");
        assert_eq!(store.list_folders().unwrap().len(), 1);
        let renamed = store.rename_folder("f-prod", "生产").unwrap();
        assert_eq!(renamed.name, "生产");
        store.delete_folder("f-prod").unwrap();
        assert!(store.list_folders().unwrap().is_empty());
    }

    #[test]
    fn rejects_empty_folder_name() {
        let mut store = Store::open_in_memory().unwrap();
        assert!(matches!(
            store.create_folder("f-empty", "   ", None),
            Err(StoreError::InvalidInput(_))
        ));
    }

    #[test]
    fn rejects_duplicate_folder_name_in_same_scope() {
        let mut store = Store::open_in_memory().unwrap();
        store.create_folder("f-prod", "生产", None).unwrap();

        let error = store.create_folder("f-dup", "  生产  ", None).unwrap_err();
        match error {
            StoreError::InvalidInput(message) => {
                assert!(message.contains("已存在"), "unexpected message: {message}");
            }
            other => panic!("expected InvalidInput, got {other:?}"),
        }
        assert_eq!(store.list_folders().unwrap().len(), 1);
    }

    #[test]
    fn rejects_duplicate_folder_name_on_rename() {
        let mut store = Store::open_in_memory().unwrap();
        store.create_folder("f-prod", "生产", None).unwrap();
        store.create_folder("f-test", "测试", None).unwrap();

        let error = store.rename_folder("f-test", " 生产 ").unwrap_err();
        match error {
            StoreError::InvalidInput(message) => {
                assert!(message.contains("已存在"), "unexpected message: {message}");
            }
            other => panic!("expected InvalidInput, got {other:?}"),
        }
        let folders = store.list_folders().unwrap();
        let renamed = folders.iter().find(|folder| folder.id == "f-test").unwrap();
        assert_eq!(renamed.name, "测试");
    }

    #[test]
    fn rename_to_own_name_stays_allowed() {
        let mut store = Store::open_in_memory().unwrap();
        store.create_folder("f-prod", "生产", None).unwrap();

        let renamed = store.rename_folder("f-prod", "  生产  ").unwrap();
        assert_eq!(renamed.name, "生产");
    }

    #[test]
    fn allows_same_folder_name_in_different_parents() {
        let mut store = Store::open_in_memory().unwrap();
        store.create_folder("f-prod", "生产", None).unwrap();
        store
            .create_folder("f-web", "生产", Some("f-prod"))
            .unwrap();

        assert_eq!(store.list_folders().unwrap().len(), 2);
    }

    #[test]
    fn delete_folder_cascades_children() {
        let mut store = Store::open_in_memory().unwrap();
        store.create_folder("f-prod", "生产", None).unwrap();
        store.create_folder("f-web", "Web", Some("f-prod")).unwrap();
        store.delete_folder("f-prod").unwrap();
        assert!(store.list_folders().unwrap().is_empty());
    }
}
