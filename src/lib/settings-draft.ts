/**
 * Settings draft state for the settings dialog.
 *
 * The dialog edits a copy of the saved `AppSettings`. Appearance changes are
 * previewed immediately through `applyAppearance(draft.draft)`; nothing is
 * persisted until the user saves. Cancel/close calls `revert()` and re-applies
 * `base`, so the shell returns to the saved appearance.
 */

import type { AgentSettings, AppSettings } from "../ipc/types";

/** Mirrors the backend `AgentSettings::default()` values. */
export const DEFAULT_AGENT_SETTINGS: AgentSettings = {
  enabled: true,
  activeProfileId: "default",
  profiles: [
    {
      id: "default",
      name: "DeepSeek",
      preset: "deepseek",
      baseUrl: "https://api.deepseek.com",
      model: "deepseek-chat",
    },
  ],
  defaultMode: "auto",
  maxSteps: 20,
  readTimeoutSeconds: 30,
  writeTimeoutSeconds: 120,
  maxOutputKb: 64,
};

/** Mirrors the backend `AppSettings::default()` values. */
export const DEFAULT_SETTINGS: AppSettings = {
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
  agent: cloneAgent(DEFAULT_AGENT_SETTINGS),
};

function shortcutMapsEqual(
  a: Record<string, string>,
  b: Record<string, string>,
): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  return (
    aKeys.length === bKeys.length &&
    aKeys.every((key) => a[key] === b[key])
  );
}

function cloneAgent(agent: AgentSettings): AgentSettings {
  return {
    ...agent,
    profiles: agent.profiles.map((profile) => ({ ...profile })),
  };
}

function agentEqual(a: AgentSettings, b: AgentSettings): boolean {
  return (
    a.enabled === b.enabled &&
    a.activeProfileId === b.activeProfileId &&
    a.defaultMode === b.defaultMode &&
    a.maxSteps === b.maxSteps &&
    a.readTimeoutSeconds === b.readTimeoutSeconds &&
    a.writeTimeoutSeconds === b.writeTimeoutSeconds &&
    a.maxOutputKb === b.maxOutputKb &&
    a.profiles.length === b.profiles.length &&
    a.profiles.every((profile, index) => {
      const other = b.profiles[index];
      return (
        profile.id === other.id &&
        profile.name === other.name &&
        profile.preset === other.preset &&
        profile.baseUrl === other.baseUrl &&
        profile.model === other.model
      );
    })
  );
}

function cloneSettings(settings: AppSettings): AppSettings {
  return {
    ...settings,
    shortcuts: { ...settings.shortcuts },
    agent: cloneAgent(settings.agent),
  };
}

function settingsEqual(a: AppSettings, b: AppSettings): boolean {
  return (
    a.theme === b.theme &&
    a.accent === b.accent &&
    a.density === b.density &&
    a.terminalFont === b.terminalFont &&
    a.terminalFontSize === b.terminalFontSize &&
    a.terminalLineHeight === b.terminalLineHeight &&
    a.terminalCursor === b.terminalCursor &&
    a.terminalCursorBlink === b.terminalCursorBlink &&
    a.scrollback === b.scrollback &&
    a.confirmClose === b.confirmClose &&
    a.confirmRiskyPaste === b.confirmRiskyPaste &&
    shortcutMapsEqual(a.shortcuts, b.shortcuts) &&
    agentEqual(a.agent, b.agent)
  );
}

/**
 * A saved settings snapshot plus an editable draft. `base` always holds the
 * last persisted values; `draft` is what the dialog reads and previews.
 */
export class SettingsDraft {
  readonly base: AppSettings;
  draft: AppSettings;

  constructor(saved: AppSettings) {
    this.base = cloneSettings(saved);
    this.draft = cloneSettings(saved);
  }

  /** True when the draft differs from the saved snapshot. */
  isDirty(): boolean {
    return !settingsEqual(this.base, this.draft);
  }

  /** Applies a partial update to the draft. `base` is never mutated. */
  set(patch: Partial<AppSettings>): void {
    this.draft = { ...this.draft, ...patch };
  }

  /** Discards draft edits, restoring the saved snapshot. */
  revert(): void {
    this.draft = cloneSettings(this.base);
  }
}
