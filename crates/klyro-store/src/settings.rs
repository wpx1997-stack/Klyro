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
    use crate::models::{
        Accent, AgentMode, AgentPreset, AgentProfile, AgentSettings, AppSettings, ThemeSetting,
    };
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

    #[test]
    fn legacy_settings_get_agent_defaults() {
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
        assert!(settings.agent.enabled);
        assert_eq!(settings.agent.active_profile_id, "default");
        assert_eq!(settings.agent.profiles.len(), 1);
        assert_eq!(settings.agent.profiles[0].preset, AgentPreset::DeepSeek);
        assert_eq!(settings.agent.default_mode, AgentMode::Auto);
        assert_eq!(settings.agent.max_steps, 20);
        assert_eq!(settings.agent.read_timeout_seconds, 30);
        assert_eq!(settings.agent.write_timeout_seconds, 120);
        assert_eq!(settings.agent.max_output_kb, 64);
    }

    #[test]
    fn agent_settings_roundtrip_and_clamp() {
        let mut store = Store::open_in_memory().unwrap();
        let mut settings = store.get_settings().unwrap();
        settings.agent.enabled = false;
        settings.agent.default_mode = AgentMode::Flow;
        settings.agent.max_steps = 999;
        settings.agent.read_timeout_seconds = 1;
        settings.agent.write_timeout_seconds = 9999;
        settings.agent.max_output_kb = 1;
        settings.agent.profiles[0].base_url = " https://example.com/v1/ ".into();
        settings.agent.profiles[0].model = " custom-model ".into();

        let saved = store.update_settings(&settings).unwrap();
        assert!(!saved.agent.enabled);
        assert_eq!(saved.agent.default_mode, AgentMode::Flow);
        assert_eq!(saved.agent.max_steps, 20);
        assert_eq!(saved.agent.read_timeout_seconds, 5);
        assert_eq!(saved.agent.write_timeout_seconds, 600);
        assert_eq!(saved.agent.max_output_kb, 8);
        assert_eq!(saved.agent.profiles[0].base_url, "https://example.com/v1");
        assert_eq!(saved.agent.profiles[0].model, "custom-model");

        let reread = store.get_settings().unwrap();
        assert_eq!(reread.agent, saved.agent);
    }

    #[test]
    fn agent_profiles_are_cleaned_and_active_id_is_repaired() {
        let settings = AgentSettings {
            profiles: vec![
                AgentProfile {
                    id: "  ".into(),
                    name: "空 id".into(),
                    preset: AgentPreset::Custom,
                    base_url: "".into(),
                    model: "".into(),
                },
                AgentProfile {
                    id: " p-1 ".into(),
                    name: "".into(),
                    preset: AgentPreset::OpenAi,
                    base_url: "".into(),
                    model: " gpt-4o-mini ".into(),
                },
                AgentProfile {
                    id: "p-1".into(),
                    name: "重复".into(),
                    preset: AgentPreset::DeepSeek,
                    base_url: "https://api.deepseek.com".into(),
                    model: "deepseek-chat".into(),
                },
            ],
            active_profile_id: "missing".into(),
            ..AgentSettings::default()
        };

        let cleaned = settings.sanitized();
        assert_eq!(cleaned.profiles.len(), 1);
        assert_eq!(cleaned.profiles[0].id, "p-1");
        assert_eq!(cleaned.profiles[0].name, "p-1");
        assert_eq!(cleaned.profiles[0].base_url, "https://api.openai.com/v1");
        assert_eq!(cleaned.profiles[0].model, "gpt-4o-mini");
        assert_eq!(cleaned.active_profile_id, "p-1");
    }

    #[test]
    fn empty_agent_profiles_fall_back_to_the_default_profile() {
        let mut settings = AgentSettings::default();
        settings.profiles.clear();

        let cleaned = settings.sanitized();
        assert_eq!(cleaned.profiles.len(), 1);
        assert_eq!(cleaned.profiles[0].id, "default");
        assert_eq!(cleaned.active_profile_id, "default");
    }
}
