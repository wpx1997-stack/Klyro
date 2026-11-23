//! camelCase DTOs exchanged with the frontend.

use serde::Serialize;

use quickshell_store::Folder;

/// A folder as returned to the frontend.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderDto {
    pub id: String,
    pub name: String,
    pub parent_id: Option<String>,
    pub sort_order: i64,
    pub created_at: String,
    pub updated_at: String,
}

impl From<Folder> for FolderDto {
    fn from(folder: Folder) -> Self {
        FolderDto {
            id: folder.id,
            name: folder.name,
            parent_id: folder.parent_id,
            sort_order: folder.sort_order,
            created_at: folder.created_at,
            updated_at: folder.updated_at,
        }
    }
}

/// Application settings are passed through unchanged: `AppSettings` is already
/// camelCase.
pub type AppSettingsDto = quickshell_store::AppSettings;

/// Minimal app metadata shown in the settings "About" pane.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfoDto {
    pub version: String,
    pub app_data_dir: String,
}

#[cfg(test)]
mod tests {
    use super::FolderDto;
    use quickshell_store::Folder;

    #[test]
    fn folder_dto_uses_camel_case_fields() {
        let folder = Folder {
            id: "f-1".into(),
            name: "生产".into(),
            parent_id: None,
            sort_order: 0,
            created_at: "t".into(),
            updated_at: "t".into(),
        };
        let dto: FolderDto = folder.into();
        let json = serde_json::to_string(&dto).unwrap();
        assert!(json.contains("\"parentId\":null"));
        assert!(json.contains("\"createdAt\":\"t\""));
    }
}
