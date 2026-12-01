import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AgentProfile,
  AgentSettings,
  AgentTestConnectionResult,
  CredentialState,
} from "../ipc/types";
import { DEFAULT_AGENT_SETTINGS } from "../lib/settings-draft";
import { createAgentSettingsPanel } from "./agent-settings";

function makeAgent(): AgentSettings {
  return {
    ...DEFAULT_AGENT_SETTINGS,
    profiles: DEFAULT_AGENT_SETTINGS.profiles.map((profile) => ({ ...profile })),
  };
}

function setup(overrides: {
  keyState?: CredentialState;
  revealKey?: string | null;
  testResult?: AgentTestConnectionResult;
} = {}) {
  let agent = makeAgent();
  let keyState: CredentialState = overrides.keyState ?? "present";
  const getApiKeyState = vi.fn(async () => keyState);
  const revealApiKey = vi.fn(async () => overrides.revealKey ?? "sk-test");
  const saveApiKey = vi.fn(async () => {
    keyState = "present";
  });
  const clearApiKey = vi.fn(async () => {
    keyState = "missing";
  });
  const testConnection = vi.fn(
    async () =>
      overrides.testResult ?? {
        ok: true,
        kind: "ok" as const,
        message: "连接成功",
        latencyMs: 8,
      },
  );
  const setProfileCalls: Array<Partial<AgentProfile>> = [];

  const panel = createAgentSettingsPanel({
    getAgent: () => agent,
    setAgent: (patch) => {
      agent = { ...agent, ...patch };
    },
    setProfile: (patch) => {
      setProfileCalls.push(patch);
      agent = {
        ...agent,
        profiles: agent.profiles.map((profile, index) =>
          index === 0 ? { ...profile, ...patch } : profile,
        ),
      };
    },
    getApiKeyState,
    revealApiKey,
    saveApiKey,
    clearApiKey,
    testConnection,
  });
  document.body.append(panel.element);

  return {
    panel,
    getAgent: () => agent,
    getApiKeyState,
    revealApiKey,
    saveApiKey,
    clearApiKey,
    testConnection,
    setProfileCalls,
  };
}

function query<T extends HTMLElement>(selector: string): T {
  const node = document.querySelector<T>(selector);
  if (!node) {
    throw new Error(`missing element ${selector}`);
  }
  return node;
}

function button(label: string): HTMLButtonElement {
  const node = Array.from(
    document.querySelectorAll<HTMLButtonElement>("button"),
  ).find((candidate) => candidate.textContent?.trim() === label);
  if (!node) {
    throw new Error(`missing button ${label}`);
  }
  return node;
}

function selectOption(trigger: HTMLElement, label: string): void {
  trigger.click();
  const item = Array.from(
    document.querySelectorAll<HTMLButtonElement>(".qs-menu__item"),
  ).find((node) => node.textContent?.trim() === label);
  if (!item) {
    throw new Error(`missing option ${label}`);
  }
  item.click();
}

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  document.body.replaceChildren();
});

describe("AgentSettingsPanel", () => {
  it("fills base url and model when a preset is chosen", () => {
    const { panel } = setup();
    const preset = query<HTMLButtonElement>("#qs-settings-agent-preset");
    expect(preset.textContent).toContain("DeepSeek");

    selectOption(preset, "OpenAI");

    expect(preset.textContent).toContain("OpenAI");
    expect(panel.validate()).toBeNull();
    expect(query<HTMLInputElement>("#qs-settings-agent-base-url").value).toBe(
      "https://api.openai.com/v1",
    );
    expect(query<HTMLInputElement>("#qs-settings-agent-model").value).toBe(
      "gpt-4o-mini",
    );
  });

  it("writes base url, model and mode edits into the draft", () => {
    const { getAgent } = setup();
    const baseUrl = query<HTMLInputElement>("#qs-settings-agent-base-url");
    baseUrl.value = "https://example.com/v1";
    baseUrl.dispatchEvent(new Event("input"));
    const model = query<HTMLInputElement>("#qs-settings-agent-model");
    model.value = "custom-model";
    model.dispatchEvent(new Event("input"));
    const mode = query<HTMLButtonElement>("#qs-settings-agent-mode");
    selectOption(mode, "先计划后执行");

    expect(getAgent().profiles[0].baseUrl).toBe("https://example.com/v1");
    expect(getAgent().profiles[0].model).toBe("custom-model");
    expect(getAgent().defaultMode).toBe("plan");
  });

  it("commits the api key only when it changed", async () => {
    const { panel, saveApiKey, clearApiKey } = setup({ keyState: "missing" });
    await settle();
    const input = query<HTMLInputElement>("#qs-settings-agent-key");

    await panel.commitApiKey();
    expect(saveApiKey).not.toHaveBeenCalled();
    expect(clearApiKey).not.toHaveBeenCalled();

    input.value = " sk-new ";
    await panel.commitApiKey();
    expect(saveApiKey).toHaveBeenCalledWith("default", "sk-new");
    expect(input.value).toBe("sk-new");

    saveApiKey.mockClear();
    input.value = "sk-new";
    await panel.commitApiKey();
    expect(saveApiKey).not.toHaveBeenCalled();

    input.value = "";
    await panel.commitApiKey();
    expect(clearApiKey).toHaveBeenCalledWith("default");
  });

  it("refills the saved key and toggles its visibility", async () => {
    setup({ revealKey: "sk-test-saved" });
    await settle();
    const input = query<HTMLInputElement>("#qs-settings-agent-key");
    const toggle = query<HTMLButtonElement>(".qs-agent-key-toggle");

    expect(input.value).toBe("sk-test-saved");
    expect(input.type).toBe("password");
    expect(toggle.getAttribute("aria-label")).toBe("显示 API Key");

    toggle.click();
    expect(input.type).toBe("text");
    expect(toggle.getAttribute("aria-label")).toBe("隐藏 API Key");

    toggle.click();
    expect(input.type).toBe("password");
    expect(toggle.getAttribute("aria-label")).toBe("显示 API Key");
  });

  it("tests the draft configuration with an unsaved key", async () => {
    const { testConnection } = setup({
      testResult: {
        ok: false,
        kind: "auth",
        message: "API Key 无效或无权限",
        latencyMs: 12,
      },
    });
    const keyInput = query<HTMLInputElement>("#qs-settings-agent-key");
    expect(keyInput.getAttribute("aria-label")).toBe("API Key");
    keyInput.value = "sk-typed";

    button("测试连接").click();
    expect(query<HTMLButtonElement>("#qs-settings-agent-preset").disabled).toBe(
      true,
    );
    expect(query<HTMLInputElement>("#qs-settings-agent-base-url").disabled).toBe(
      true,
    );
    expect(query<HTMLInputElement>("#qs-settings-agent-model").disabled).toBe(
      true,
    );
    await settle();

    expect(testConnection).toHaveBeenCalledWith({
      profileId: "default",
      baseUrl: "https://api.deepseek.com",
      model: "deepseek-chat",
      apiKey: "sk-typed",
    });
    expect(query<HTMLButtonElement>("#qs-settings-agent-preset").disabled).toBe(
      false,
    );
    expect(query<HTMLInputElement>("#qs-settings-agent-base-url").disabled).toBe(
      false,
    );
    expect(query<HTMLInputElement>("#qs-settings-agent-model").disabled).toBe(
      false,
    );
    const status = query<HTMLElement>(".qs-agent-test-result");
    expect(status.textContent).toContain("API Key 无效");
    expect(status.classList.contains("is-error")).toBe(true);
  });

  it("toggles the agent enabled flag and skips validation when disabled", () => {
    const { panel, getAgent } = setup();
    const enabled = query<HTMLInputElement>("#qs-settings-agent-enabled");
    expect(enabled.checked).toBe(true);

    enabled.checked = false;
    enabled.dispatchEvent(new Event("change"));
    expect(getAgent().enabled).toBe(false);

    const baseUrl = query<HTMLInputElement>("#qs-settings-agent-base-url");
    baseUrl.value = "api.deepseek.com";
    baseUrl.dispatchEvent(new Event("input"));
    expect(panel.validate()).toBeNull();

    enabled.checked = true;
    enabled.dispatchEvent(new Event("change"));
    expect(panel.validate()).toContain("http://");
  });

  it("rejects an invalid base url and accepts a valid configuration", () => {
    const { panel } = setup();
    const baseUrl = query<HTMLInputElement>("#qs-settings-agent-base-url");
    baseUrl.value = "api.deepseek.com";
    baseUrl.dispatchEvent(new Event("input"));

    expect(panel.validate()).toContain("http://");

    baseUrl.value = "https://api.deepseek.com";
    baseUrl.dispatchEvent(new Event("input"));
    expect(panel.validate()).toBeNull();
  });
});
