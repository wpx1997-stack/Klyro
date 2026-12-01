import { beforeEach, describe, expect, it } from "vitest";
import type { AppSettings } from "../ipc/types";
import { applyAppearance } from "./theme";
import { DEFAULT_AGENT_SETTINGS, SettingsDraft } from "./settings-draft";

/** Mirrors the backend `AppSettings::default()` values. */
const defaultSettings: AppSettings = {
  theme: "dark",
  accent: "blue",
  density: "compact",
  terminalFont: "Cascadia Code, SF Mono, Menlo, JetBrains Mono, monospace",
  terminalFontSize: 14,
  terminalLineHeight: 1.4,
  terminalCursor: "block",
  terminalCursorBlink: true,
  scrollback: 10000,
  confirmClose: true,
  confirmRiskyPaste: true,
  shortcuts: {},
  agent: DEFAULT_AGENT_SETTINGS,
};

describe("SettingsDraft", () => {
  beforeEach(() => {
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.removeAttribute("data-accent");
    document.documentElement.removeAttribute("data-density");
  });

  it("tracks dirty state and reverts", () => {
    const draft = new SettingsDraft(defaultSettings);
    expect(draft.isDirty()).toBe(false);
    draft.set({ theme: "light" });
    expect(draft.isDirty()).toBe(true);
    draft.revert();
    expect(draft.draft.theme).toBe("dark");
    expect(draft.isDirty()).toBe(false);
  });

  it("previews without committing", () => {
    const draft = new SettingsDraft(defaultSettings);
    applyAppearance(draft.draft);
    draft.set({ accent: "purple" });
    applyAppearance(draft.draft);
    expect(document.documentElement.dataset.accent).toBe("purple");
    draft.revert();
    applyAppearance(draft.draft);
    expect(document.documentElement.dataset.accent).toBe("blue");
  });

  it("leaves the saved base untouched by draft edits", () => {
    const draft = new SettingsDraft(defaultSettings);
    draft.set({ theme: "light", terminalFontSize: 18 });

    expect(draft.base.theme).toBe("dark");
    expect(draft.base.terminalFontSize).toBe(14);
    expect(draft.draft.theme).toBe("light");
    expect(draft.draft.terminalFontSize).toBe(18);
    expect(defaultSettings.theme).toBe("dark");
  });

  it("stays clean when a value is set to its current value", () => {
    const draft = new SettingsDraft(defaultSettings);
    draft.set({ accent: "blue", terminalFontSize: 14 });
    expect(draft.isDirty()).toBe(false);
  });

  it("merges partial updates and preserves unrelated fields", () => {
    const draft = new SettingsDraft(defaultSettings);
    draft.set({ terminalCursor: "bar" });
    draft.set({ confirmClose: false });

    expect(draft.draft.terminalCursor).toBe("bar");
    expect(draft.draft.confirmClose).toBe(false);
    expect(draft.draft.scrollback).toBe(10000);
    expect(draft.isDirty()).toBe(true);
  });

  it("deep-copies and compares shortcut overrides", () => {
    const draft = new SettingsDraft({
      ...defaultSettings,
      shortcuts: { palette: "Mod+K" },
    });

    expect(draft.isDirty()).toBe(false);
    draft.draft.shortcuts.palette = "Mod+Shift+P";
    expect(draft.base.shortcuts.palette).toBe("Mod+K");
    expect(draft.isDirty()).toBe(true);

    draft.set({ shortcuts: {} });
    expect(draft.isDirty()).toBe(true);
    draft.revert();
    expect(draft.draft.shortcuts).toEqual({ palette: "Mod+K" });
    expect(draft.isDirty()).toBe(false);
  });

  it("tracks nested agent profile edits and reverts them", () => {
    const draft = new SettingsDraft(defaultSettings);
    const profiles = draft.draft.agent.profiles.map((profile, index) =>
      index === 0 ? { ...profile, model: "custom-model" } : profile,
    );
    draft.set({ agent: { ...draft.draft.agent, profiles } });

    expect(draft.isDirty()).toBe(true);
    expect(draft.base.agent.profiles[0].model).toBe("deepseek-chat");
    expect(draft.draft.agent.profiles[0].model).toBe("custom-model");

    draft.revert();
    expect(draft.draft.agent.profiles[0].model).toBe("deepseek-chat");
    expect(draft.isDirty()).toBe(false);
  });
});
