import { describe, expect, it } from "vitest";
import type { AppSettings } from "../ipc/types";
import { DEFAULT_SETTINGS } from "../lib/settings-draft";
import {
  needsTerminalSettingsUpdate,
  terminalSettingsEqual,
} from "./settings-sync";

function settings(overrides: Partial<AppSettings> = {}): AppSettings {
  return { ...DEFAULT_SETTINGS, ...overrides };
}

describe("terminalSettingsEqual", () => {
  it("ignores appearance-only changes", () => {
    const next = settings({ theme: "light", accent: "purple", density: "comfortable" });
    expect(terminalSettingsEqual(DEFAULT_SETTINGS, next)).toBe(true);
  });

  it("detects every terminal option change", () => {
    const changes: Array<Partial<AppSettings>> = [
      { terminalFont: "Other Mono, monospace" },
      { terminalFontSize: 18 },
      { terminalLineHeight: 1.6 },
      { terminalCursor: "bar" },
      { terminalCursorBlink: false },
      { scrollback: 20000 },
      { confirmRiskyPaste: false },
    ];

    for (const change of changes) {
      expect(
        terminalSettingsEqual(DEFAULT_SETTINGS, settings(change)),
      ).toBe(false);
    }
  });

  it("treats equal values and missing snapshots correctly", () => {
    expect(terminalSettingsEqual(DEFAULT_SETTINGS, settings())).toBe(true);
    expect(terminalSettingsEqual(null, null)).toBe(true);
    expect(terminalSettingsEqual(null, settings())).toBe(false);
    expect(terminalSettingsEqual(settings(), undefined)).toBe(false);
  });

  it("detects shortcut overrides without treating unknown fields as changes", () => {
    expect(
      terminalSettingsEqual(
        DEFAULT_SETTINGS,
        settings({ shortcuts: { palette: "Mod+Shift+P" } }),
      ),
    ).toBe(false);
    expect(
      terminalSettingsEqual(
        settings({ shortcuts: { palette: "Mod+Shift+P" } }),
        settings({ shortcuts: { palette: "Mod+Shift+P" } }),
      ),
    ).toBe(true);
    expect(
      terminalSettingsEqual(DEFAULT_SETTINGS, settings({ shortcuts: {} })),
    ).toBe(true);
  });
});

describe("needsTerminalSettingsUpdate", () => {
  it("only requests an update for a real terminal change", () => {
    expect(needsTerminalSettingsUpdate(DEFAULT_SETTINGS, settings())).toBe(false);
    expect(
      needsTerminalSettingsUpdate(DEFAULT_SETTINGS, settings({ theme: "light" })),
    ).toBe(false);
    expect(
      needsTerminalSettingsUpdate(DEFAULT_SETTINGS, settings({ scrollback: 1 })),
    ).toBe(true);
  });

  it("waits for a loaded settings snapshot", () => {
    expect(needsTerminalSettingsUpdate(null, null)).toBe(false);
    expect(needsTerminalSettingsUpdate(null, DEFAULT_SETTINGS)).toBe(true);
  });
});
