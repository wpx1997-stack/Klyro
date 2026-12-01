import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppApi } from "../ipc/commands";
import { IpcError } from "../ipc/errors";
import type { AppInfo, AppSettings } from "../ipc/types";
import { DEFAULT_AGENT_SETTINGS } from "../lib/settings-draft";
import { AppStore } from "../store/app-store";
import { openSettingsDialog } from "./settings-dialog";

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

const appInfo: AppInfo = {
  version: "1.0.0",
  appDataDir: "C:\\Users\\test\\AppData\\Roaming\\com.klyro.desktop",
  appLogDir: "C:\\Users\\test\\AppData\\Local\\com.klyro.desktop\\logs",
};

function makeApi(overrides: Partial<AppApi> = {}): AppApi {
  return {
    listFolders: vi.fn(async () => []),
    listSessions: vi.fn(async () => []),
    getSettings: vi.fn(async () => defaultSettings),
    createFolder: vi.fn(),
    renameFolder: vi.fn(),
    deleteFolder: vi.fn(),
    createSession: vi.fn(),
    updateSession: vi.fn(),
    deleteSession: vi.fn(),
    duplicateSession: vi.fn(),
    updateSettings: vi.fn(async (settings: AppSettings) => settings),
    getAppInfo: vi.fn(async () => appInfo),
    agentApiKeyState: vi.fn(async () => "present" as const),
    agentRevealApiKey: vi.fn(async () => null),
    agentSetApiKey: vi.fn(async () => undefined),
    agentClearApiKey: vi.fn(async () => undefined),
    agentTestConnection: vi.fn(),
    agentListSessions: vi.fn(async () => []),
    agentCreateSession: vi.fn(),
    agentDeleteSession: vi.fn(),
    agentSessionMessages: vi.fn(async () => []),
    agentSetSessionMode: vi.fn(),
    agentChat: vi.fn(),
    agentChatStop: vi.fn(),
    logFrontend: vi.fn(async () => undefined),
    openAppLogsFolder: vi.fn(async () => undefined),
    listSnippets: vi.fn(async () => []),
    createSnippet: vi.fn(),
    updateSnippet: vi.fn(),
    deleteSnippet: vi.fn(),
    markSnippetUsed: vi.fn(),
    listSessionLogs: vi.fn(async () => []),
    readSessionLog: vi.fn(),
    exportSessionLog: vi.fn(),
    deleteSessionLog: vi.fn(),
    startSessionLog: vi.fn(),
    pauseSessionLog: vi.fn(),
    sessionLogStatus: vi.fn(),
    stopAllSessionLogs: vi.fn(),
    openSessionLogsFolder: vi.fn(),
    startLogTail: vi.fn(async () => ""),
    stopLogTail: vi.fn(async () => undefined),
    stopAllLogTails: vi.fn(async () => undefined),
    readClipboardFiles: vi.fn(async () => []),
    listNetworkStatus: vi.fn(async () => []),
    startForward: vi.fn(async () => undefined),
    stopForward: vi.fn(async () => undefined),
    testConnection: vi.fn(),
    connectSession: vi.fn(),
    terminalWrite: vi.fn(),
    terminalResize: vi.fn(),
    disconnectTerminal: vi.fn(),
    ...overrides,
  };
}

async function makeStore(overrides: Partial<AppApi> = {}): Promise<{
  api: AppApi;
  store: AppStore;
}> {
  const api = makeApi(overrides);
  const store = new AppStore(api);
  await store.loadAll();
  return { api, store };
}

/** Lets the async save/rollback path settle after a click. */
async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function dialog(): HTMLElement {
  const node = document.querySelector<HTMLElement>(".qs-dialog");
  if (!node) {
    throw new Error("settings dialog is not open");
  }
  return node;
}

function option(label: string): HTMLButtonElement {
  const node = Array.from(
    dialog().querySelectorAll<HTMLButtonElement>(".qs-settings-option, .qs-settings-accent"),
  ).find((candidate) => candidate.textContent?.trim().startsWith(label));
  if (!node) {
    throw new Error(`option not found: ${label}`);
  }
  return node;
}

function tab(label: string): HTMLButtonElement {
  const node = Array.from(
    dialog().querySelectorAll<HTMLButtonElement>(".qs-tabs__tab"),
  ).find((candidate) => candidate.textContent?.trim() === label);
  if (!node) {
    throw new Error(`tab not found: ${label}`);
  }
  return node;
}

function cancelButton(): HTMLButtonElement {
  return dialog().querySelector<HTMLButtonElement>(".qs-settings-foot .qs-btn-secondary")!;
}

function saveButton(): HTMLButtonElement {
  return dialog().querySelector<HTMLButtonElement>('[data-action="save-settings"]')!;
}

function numberValue(id: string, value: string): void {
  const input = dialog().querySelector<HTMLInputElement>(`#${id}`)!;
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("settings dialog", () => {
  beforeEach(() => {
    document.body.replaceChildren();
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.removeAttribute("data-accent");
    document.documentElement.removeAttribute("data-density");
  });

  afterEach(() => {
    document.body.replaceChildren();
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.removeAttribute("data-accent");
    document.documentElement.removeAttribute("data-density");
  });

  it("previews appearance and restores it on cancel", async () => {
    const { store } = await makeStore();
    openSettingsDialog(store);

    expect(document.documentElement.dataset.theme).toBe("dark");
    option("浅色").click();
    option("紫色").click();
    option("舒适").click();
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(document.documentElement.dataset.accent).toBe("purple");
    expect(document.documentElement.dataset.density).toBe("comfortable");

    cancelButton().click();

    expect(document.querySelector(".qs-dialog")).toBeNull();
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.documentElement.dataset.accent).toBe("blue");
    expect(document.documentElement.dataset.density).toBe("compact");
  });

  it("saves once, closes, updates the store and applies appearance", async () => {
    const updateSettings = vi.fn(async (settings: AppSettings) => settings);
    const { store } = await makeStore({ updateSettings });
    openSettingsDialog(store);

    option("浅色").click();
    option("紫色").click();
    option("舒适").click();
    saveButton().click();
    await settle();

    expect(updateSettings).toHaveBeenCalledTimes(1);
    expect(updateSettings.mock.calls[0][0]).toMatchObject({
      theme: "light",
      accent: "purple",
      density: "comfortable",
    });
    expect(document.querySelector(".qs-dialog")).toBeNull();
    expect(store.snapshot().settings).toMatchObject({
      theme: "light",
      accent: "purple",
      density: "comfortable",
    });
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(document.documentElement.dataset.accent).toBe("purple");
  });

  it("keeps the dialog open and restores the saved theme when saving fails", async () => {
    const updateSettings = vi.fn(async () => {
      throw new IpcError("database", "写入失败");
    });
    const { store } = await makeStore({ updateSettings });
    openSettingsDialog(store);

    option("浅色").click();
    option("紫色").click();
    expect(document.documentElement.dataset.theme).toBe("light");

    saveButton().click();
    await settle();

    expect(updateSettings).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".qs-dialog")).not.toBeNull();
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.documentElement.dataset.accent).toBe("blue");
    expect(store.snapshot().settings?.theme).toBe("dark");

    const status = document.querySelector<HTMLElement>(".qs-settings-status")!;
    expect(status.hidden).toBe(false);
    expect(status.textContent).toBe("写入失败");
  });

  it("rounds integer terminal fields before saving", async () => {
    const updateSettings = vi.fn(async (settings: AppSettings) => settings);
    const { store } = await makeStore({ updateSettings });
    openSettingsDialog(store);

    tab("终端").click();
    numberValue("qs-settings-terminal-font-size", "14.5");
    numberValue("qs-settings-scrollback", "1500.5");
    saveButton().click();
    await settle();

    expect(updateSettings).toHaveBeenCalledTimes(1);
    const sent = updateSettings.mock.calls[0][0];
    expect(sent.terminalFontSize).toBe(15);
    expect(Number.isInteger(sent.terminalFontSize)).toBe(true);
    expect(sent.scrollback).toBe(1501);
    expect(Number.isInteger(sent.scrollback)).toBe(true);
  });

  it("saves the risky-paste toggle", async () => {
    const updateSettings = vi.fn(async (settings: AppSettings) => settings);
    const { store } = await makeStore({ updateSettings });
    openSettingsDialog(store);

    tab("终端").click();
    const toggle = dialog().querySelector<HTMLInputElement>(
      "#qs-settings-confirm-risky-paste",
    )!;
    expect(toggle.checked).toBe(true);
    toggle.click();
    saveButton().click();
    await settle();

    expect(updateSettings.mock.calls[0][0].confirmRiskyPaste).toBe(false);
  });

  it("captures a shortcut into the draft and saves it", async () => {
    const updateSettings = vi.fn(async (settings: AppSettings) => settings);
    const { store } = await makeStore({ updateSettings });
    openSettingsDialog(store);

    tab("快捷键").click();
    const key = dialog().querySelector<HTMLButtonElement>(
      '[data-shortcut-action="palette"] .qs-shortcut-key',
    )!;
    key.click();
    key.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "P",
        ctrlKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    saveButton().click();
    await settle();

    expect(updateSettings.mock.calls[0][0].shortcuts.palette).toBe(
      "Mod+Shift+P",
    );
  });

  it("reverts the shortcut table when saving fails", async () => {
    const updateSettings = vi.fn(async () => {
      throw new IpcError("database", "保存失败");
    });
    const { store } = await makeStore({ updateSettings });
    openSettingsDialog(store);

    tab("快捷键").click();
    const key = (): HTMLButtonElement =>
      dialog().querySelector<HTMLButtonElement>(
        '[data-shortcut-action="palette"] .qs-shortcut-key',
      )!;
    key().click();
    key().dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "P",
        ctrlKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(key().textContent).toBe("Ctrl+Shift+P");

    saveButton().click();
    await settle();

    expect(key().textContent).toBe("Ctrl+K");
  });

  it("shows the app log directory and opens it from the about tab", async () => {
    const { api, store } = await makeStore();
    openSettingsDialog(store);

    tab("关于").click();
    await settle();

    const path = dialog().querySelector<HTMLButtonElement>(
      ".qs-settings-about__path--action",
    )!;
    expect(path.textContent).toBe(appInfo.appLogDir);
    path.click();
    await settle();

    expect(api.openAppLogsFolder).toHaveBeenCalledOnce();
  });

  it("saves agent configuration with the shared settings action", async () => {
    const { api, store } = await makeStore();
    openSettingsDialog(store);

    tab("Agent").click();
    const model = dialog().querySelector<HTMLInputElement>(
      "#qs-settings-agent-model",
    );
    if (!model) {
      throw new Error("agent model input is missing");
    }
    model.value = "deepseek-reasoner";
    model.dispatchEvent(new Event("input"));

    dialog()
      .querySelector<HTMLButtonElement>('[data-action="save-settings"]')
      ?.click();
    await settle();

    expect(api.updateSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: expect.objectContaining({
          profiles: [expect.objectContaining({ model: "deepseek-reasoner" })],
        }),
      }),
    );
  });

  it("saves the agent api key together with settings", async () => {
    const { api, store } = await makeStore();
    openSettingsDialog(store);

    tab("Agent").click();
    const key = dialog().querySelector<HTMLInputElement>(
      "#qs-settings-agent-key",
    );
    if (!key) {
      throw new Error("agent key input is missing");
    }
    key.value = "sk-test";
    saveButton().click();
    await settle();

    expect(api.agentSetApiKey).toHaveBeenCalledWith("default", "sk-test");
    expect(api.updateSettings).toHaveBeenCalledTimes(1);
  });

  it("clears the saved agent api key when the input is emptied", async () => {
    const agentRevealApiKey = vi.fn(async () => "sk-saved");
    const { api, store } = await makeStore({ agentRevealApiKey });
    openSettingsDialog(store);

    tab("Agent").click();
    await settle();
    const key = dialog().querySelector<HTMLInputElement>(
      "#qs-settings-agent-key",
    );
    if (!key) {
      throw new Error("agent key input is missing");
    }
    expect(key.value).toBe("sk-saved");

    key.value = "";
    saveButton().click();
    await settle();

    expect(api.agentClearApiKey).toHaveBeenCalledWith("default");
    expect(api.updateSettings).toHaveBeenCalledTimes(1);
  });

  it("opens directly on the Agent tab when initialTab is agent", async () => {
    const { store } = await makeStore();
    openSettingsDialog(store, { initialTab: "agent" });
    await settle();

    const selected = document.querySelector(
      '[role="tab"][aria-selected="true"]',
    );
    expect(selected?.textContent?.trim()).toBe("Agent");
  });
});
