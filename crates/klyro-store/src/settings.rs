use rusqlite::{params, OptionalExtension};

use crate::error::StoreError;
use crate::models::AppSettings;
use crate::Store;

const SETTINGS_KEY: &str = "app";

impl Store {
    /// Reads the application settings, returning sanitized defaults when the
    /// row is missing or its JSON is unreadable.
    pub fn get_settings(&self) -> Result<AppSettings, StoreError> {
        let raw: Option<String> = self
            .conn
            .query_row(
                "SELECT value FROM settings WHERE key = ?1",
                params![SETTINGS_KEY],
                |row| row.get(0),
            )
            .optional()?;
        let settings = match raw {
            None => AppSettings::default(),
            Some(json) => serde_json::from_str::<AppSettings>(&json).unwrap_or_default(),
        };
        Ok(settings.sanitized())
    }

    /// Persists the application settings (sanitized) as a single JSON document.
    pub fn update_settings(&mut self, settings: &AppSettings) -> Result<AppSettings, StoreError> {
        let settings = settings.clone().sanitized();
        let json = serde_json::to_string(&settings)?;
        self.conn.execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2) \
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![SETTINGS_KEY, json],
        )?;
        Ok(settings)
    }
}

#[cfg(test)]
impl Store {
    pub(crate) fn set_setting_raw_for_test(
        &self,
        key: &str,
        value: &str,
    ) -> Result<(), StoreError> {
        self.conn.execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2) \
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use crate::models::{Accent, AppSettings, ThemeSetting};
    use crate::Store;

    #[test]
    fn settings_defaults_roundtrip_and_fallback() {
        let mut store = Store::open_in_memory().unwrap();
        let defaults = store.get_settings().unwrap();
        assert_eq!(defaults.theme, ThemeSetting::Dark);
        assert_eq!(defaults.terminal_font_size, 14);
        let mut changed = defaults.clone();
        changed.theme = ThemeSetting::Light;
        store.update_settings(&changed).unwrap();
        assert_eq!(store.get_settings().unwrap().theme, ThemeSetting::Light);
        store.set_setting_raw_for_test("app", "{bad json").unwrap();
        assert_eq!(store.get_settings().unwrap().theme, ThemeSetting::Dark);
    }

    #[test]
    fn settings_are_clamped() {
        let s = AppSettings {
            terminal_font_size: 99,
            terminal_line_height: 9.0,
            scrollback: 1,
            ..AppSettings::default()
        }
        .sanitized();
        assert_eq!(s.terminal_font_size, 24);
        assert_eq!(s.terminal_line_height, 1.8);
        assert_eq!(s.scrollback, 1000);
    }

    #[test]
    fn legacy_settings_add_defaults_without_resetting_fields() {
        let store = Store::open_in_memory().unwrap();
        store
            .set_setting_raw_for_test(
                "app",
                r#"{"theme":"light","accent":"blue","density":"compact",
                "terminalFont":"monospace","terminalFontSize":16,"terminalLineHeight":1.5,
                "terminalCursor":"bar","terminalCursorBlink":false,"scrollback":20000,
                "confirmClose":false}"#,
            )
            .unwrap();

        let settings = store.get_settings().unwrap();
        assert_eq!(settings.theme, ThemeSetting::Light);
        assert_eq!(settings.terminal_font_size, 16);
        assert!(settings.confirm_risky_paste);
        assert!(settings.shortcuts.is_empty());
    }

    #[test]
    fn shortcut_overrides_are_trimmed_capped_and_roundtrip() {
        let mut store = Store::open_in_memory().unwrap();
        let mut settings = store.get_settings().unwrap();
        settings.confirm_risky_paste = false;
        for index in 0..80 {
            settings.shortcuts.insert(
                format!("action-{index}"),
                format!("Mod+Shift+{}", (b'A' + (index % 26) as u8) as char),
            );
        }
        settings
            .shortcuts
            .insert("  palette  ".into(), " Mod+K ".into());
        settings.shortcuts.insert("".into(), "Mod+X".into());

        let saved = store.update_settings(&settings).unwrap();
        assert!(!saved.confirm_risky_paste);
        assert_eq!(saved.shortcuts.len(), 64);
        assert_eq!(
            saved.shortcuts.get("palette").map(String::as_str),
            Some("Mod+K")
        );
    }

    #[test]
    fn unknown_accent_falls_back_to_default() {
        let store = Store::open_in_memory().unwrap();
        let json = r#"{"theme":"light","accent":"neon","density":"compact","terminalFont":"monospace","terminalFontSize":14,"terminalLineHeight":1.4,"terminalCursor":"block","terminalCursorBlink":true,"scrollback":10000,"confirmClose":true}"#;
        store.set_setting_raw_for_test("app", json).unwrap();
        assert_eq!(store.get_settings().unwrap().accent, Accent::Blue);
    }

    #[test]
    fn unknown_accent_preserves_other_fields() {
        let store = Store::open_in_memory().unwrap();
        let json = serde_json::json!({
            "theme": "light",
            "accent": "neon",
            "density": "comfortable",
            "terminalFont": "monospace",
            "terminalFontSize": 16,
            "terminalLineHeight": 1.5,
            "terminalCursor": "bar",
            "terminalCursorBlink": false,
            "scrollback": 20000,
            "confirmClose": false,
        })
        .to_string();
        store.set_setting_raw_for_test("app", &json).unwrap();
        let settings = store.get_settings().unwrap();
        assert_eq!(settings.theme, ThemeSetting::Light);
        assert_eq!(settings.accent, Accent::Blue);
        assert_eq!(settings.terminal_font_size, 16);
        assert_eq!(settings.terminal_font, "monospace");
    }

    #[test]
    fn unknown_theme_resets_only_theme() {
        let store = Store::open_in_memory().unwrap();
        let json = serde_json::json!({
            "theme": "neon",
            "accent": "purple",
            "density": "compact",
            "terminalFont": "monospace",
            "terminalFontSize": 14,
            "terminalLineHeight": 1.4,
            "terminalCursor": "block",
            "terminalCursorBlink": true,
            "scrollback": 10000,
            "confirmClose": true,
        })
        .to_string();
        store.set_setting_raw_for_test("app", &json).unwrap();
        let settings = store.get_settings().unwrap();
        assert_eq!(settings.theme, ThemeSetting::Dark);
        assert_eq!(settings.accent, Accent::Purple);
    }
}
