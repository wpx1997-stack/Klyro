/**
 * Agent settings tab: provider preset, base URL, model, mode, API key and a
 * one-shot connection test. Configuration edits go through the settings draft;
 * the API key is loaded for display and committed together with the rest of the
 * settings when the dialog's "保存" action runs.
 */

import { createField } from "../components/field";
import { createSelect } from "../components/select";
import { toIpcError } from "../ipc/errors";
import type {
  AgentMode,
  AgentPreset,
  AgentProfile,
  AgentSettings,
  AgentTestConnectionRequest,
  AgentTestConnectionResult,
  CredentialState,
} from "../ipc/types";
import { el, icon } from "../lib/dom";
import { checkRow, settingsSection, textInput } from "./settings-section";

export interface AgentSettingsPanelOptions {
  getAgent(): AgentSettings;
  setAgent(patch: Partial<AgentSettings>): void;
  setProfile(patch: Partial<AgentProfile>): void;
  getApiKeyState(profileId: string): Promise<CredentialState>;
  revealApiKey(profileId: string): Promise<string | null>;
  saveApiKey(profileId: string, apiKey: string): Promise<void>;
  clearApiKey(profileId: string): Promise<void>;
  testConnection(
    request: AgentTestConnectionRequest,
  ): Promise<AgentTestConnectionResult>;
}

export interface AgentSettingsPanel {
  element: HTMLElement;
  /** Re-reads the draft (after a revert or a failed save). */
  refresh(): void;
  /** Returns a user-facing error, or null when the draft may be saved. */
  validate(): string | null;
  /** Persists the pending API key change; called by the dialog's save action. */
  commitApiKey(): Promise<void>;
}

const PRESETS: ReadonlyArray<{
  value: AgentPreset;
  label: string;
  baseUrl: string;
  model: string;
}> = [
  {
    value: "openai",
    label: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
  },
  {
    value: "deepseek",
    label: "DeepSeek",
    baseUrl: "https://api.deepseek.com",
    model: "deepseek-chat",
  },
  {
    value: "dashscope",
    label: "通义 DashScope（兼容模式）",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    model: "qwen-plus",
  },
  {
    value: "moonshot",
    label: "Moonshot",
    baseUrl: "https://api.moonshot.cn/v1",
    model: "moonshot-v1-8k",
  },
  {
    value: "custom",
    label: "自定义 / Ollama",
    baseUrl: "",
    model: "",
  },
];

const MODES: ReadonlyArray<{ value: AgentMode; label: string }> = [
  { value: "auto", label: "自动识别" },
  { value: "plan", label: "先计划后执行" },
  { value: "flow", label: "边执行边观察" },
];

export function createAgentSettingsPanel(
  options: AgentSettingsPanelOptions,
): AgentSettingsPanel {
  const currentAgent = () => options.getAgent();
  const currentProfile = (): AgentProfile => {
    const agent = currentAgent();
    return (
      agent.profiles[0] ?? {
        id: agent.activeProfileId,
        name: "",
        preset: "custom",
        baseUrl: "",
        model: "",
      }
    );
  };

  const enabledCheck = checkRow(
    "qs-settings-agent-enabled",
    currentAgent().enabled,
    "启用 Agent",
    "",
  );
  enabledCheck.input.addEventListener("change", () => {
    options.setAgent({ enabled: enabledCheck.input.checked });
  });

  const presetSelect = createSelect({
    id: "qs-settings-agent-preset",
    options: PRESETS.map((preset) => ({
      value: preset.value,
      label: preset.label,
    })),
    value: currentProfile().preset,
    ariaLabel: "Provider 预设",
    onChange: (value) => {
      const preset = PRESETS.find((item) => item.value === value);
      if (!preset) {
        return;
      }
      options.setProfile({
        preset: preset.value,
        ...(preset.value === "custom"
          ? {}
          : { baseUrl: preset.baseUrl, model: preset.model }),
      });
      syncProfileInputs();
    },
  });

  const baseUrlInput = textInput(
    "qs-settings-agent-base-url",
    "",
    "https://api.deepseek.com",
  );
  baseUrlInput.addEventListener("input", () => {
    options.setProfile({ baseUrl: baseUrlInput.value });
  });

  const modelInput = textInput(
    "qs-settings-agent-model",
    "",
    "deepseek-chat",
  );
  modelInput.addEventListener("input", () => {
    options.setProfile({ model: modelInput.value });
  });

  const modeSelect = createSelect({
    id: "qs-settings-agent-mode",
    options: MODES.map((mode) => ({
      value: mode.value,
      label: mode.label,
    })),
    value: currentAgent().defaultMode,
    ariaLabel: "默认模式",
    onChange: (value) => {
      options.setAgent({ defaultMode: value as AgentMode });
    },
  });

  const keyInput = textInput("qs-settings-agent-key", "", "输入新的 API Key");
  keyInput.type = "password";
  keyInput.autocomplete = "off";
  keyInput.setAttribute("aria-label", "API Key");

  const toggleKeyButton = el("button", "qs-btn qs-btn-secondary qs-agent-key-toggle", [
    icon("i-eye"),
  ]);
  toggleKeyButton.type = "button";
  toggleKeyButton.setAttribute("aria-label", "显示 API Key");
  toggleKeyButton.setAttribute("aria-pressed", "false");
  let keyVisible = false;
  toggleKeyButton.addEventListener("click", () => {
    keyVisible = !keyVisible;
    keyInput.type = keyVisible ? "text" : "password";
    toggleKeyButton.replaceChildren(icon(keyVisible ? "i-eye-off" : "i-eye"));
    toggleKeyButton.setAttribute(
      "aria-label",
      keyVisible ? "隐藏 API Key" : "显示 API Key",
    );
    toggleKeyButton.setAttribute("aria-pressed", String(keyVisible));
  });

  const testButton = el("button", "qs-btn qs-btn-secondary", [
    icon("i-plug"),
    "测试连接",
  ]);
  testButton.type = "button";
  const testStatus = el("div", "qs-agent-test-result", ["尚未测试"]);
  testStatus.setAttribute("role", "status");
  testStatus.setAttribute("aria-live", "polite");

  /** Last value known to be stored in the credential store. */
  let savedKey = "";
  /** Whether `savedKey` reflects the credential store (not a failed read). */
  let keyLoaded = false;

  function syncProfileInputs(): void {
    const profile = currentProfile();
    presetSelect.setValue(profile.preset);
    baseUrlInput.value = profile.baseUrl;
    modelInput.value = profile.model;
  }

  function refresh(): void {
    enabledCheck.input.checked = currentAgent().enabled;
    modeSelect.setValue(currentAgent().defaultMode);
    syncProfileInputs();
    setTestStatus("idle", "尚未测试");
  }

  async function refreshKeyState(): Promise<void> {
    const profileId = currentProfile().id;
    let state: CredentialState = "unavailable";
    try {
      state = await options.getApiKeyState(profileId);
    } catch {
      state = "unavailable";
    }
    if (state === "present") {
      try {
        const saved = await options.revealApiKey(profileId);
        const canFill =
          keyInput.value === "" || keyInput.value === savedKey;
        savedKey = saved ?? "";
        keyLoaded = true;
        if (canFill) {
          keyInput.value = savedKey;
        }
      } catch {
        // 读取失败时不能确认已保存的值，提交时避免误删。
        keyLoaded = false;
      }
      return;
    }
    if (state === "missing") {
      const canFill = keyInput.value === "" || keyInput.value === savedKey;
      savedKey = "";
      keyLoaded = true;
      if (canFill) {
        keyInput.value = "";
      }
      return;
    }
    keyLoaded = false;
  }

  async function commitApiKey(): Promise<void> {
    const profileId = currentProfile().id;
    const key = keyInput.value.trim();
    if (key === savedKey) {
      return;
    }
    if (key === "") {
      if (!keyLoaded) {
        return;
      }
      await options.clearApiKey(profileId);
      savedKey = "";
      keyLoaded = true;
      return;
    }
    await options.saveApiKey(profileId, key);
    savedKey = key;
    keyLoaded = true;
    keyInput.value = key;
  }

  function setTestStatus(
    state: "idle" | "pending" | "ok" | "error",
    message: string,
  ): void {
    testStatus.textContent = message;
    testStatus.classList.toggle("is-ok", state === "ok");
    testStatus.classList.toggle("is-error", state === "error");
    testStatus.classList.toggle("is-pending", state === "pending");
  }

  async function testConnection(): Promise<void> {
    const profile = currentProfile();
    if (!/^https?:\/\//i.test(profile.baseUrl.trim())) {
      setTestStatus("error", "Base URL 需以 http:// 或 https:// 开头");
      return;
    }
    if (!profile.model.trim()) {
      setTestStatus("error", "请先填写模型名");
      return;
    }

    const apiKey = keyInput.value.trim();
    const testControls = [
      presetSelect.root,
      baseUrlInput,
      modelInput,
      keyInput,
    ];
    testButton.disabled = true;
    for (const control of testControls) {
      control.disabled = true;
    }
    setTestStatus("pending", "正在测试…");
    try {
      const result = await options.testConnection({
        profileId: profile.id,
        baseUrl: profile.baseUrl.trim(),
        model: profile.model.trim(),
        apiKey: apiKey || undefined,
      });
      setTestStatus(
        result.ok ? "ok" : "error",
        result.ok ? `${result.message} · ${result.latencyMs} ms` : result.message,
      );
    } catch (error) {
      setTestStatus("error", toIpcError(error).message);
    } finally {
      testButton.disabled = false;
      for (const control of testControls) {
        control.disabled = false;
      }
    }
  }

  testButton.addEventListener("click", () => {
    void testConnection();
  });

  const configGrid = el("div", "qs-settings-grid", [
    createField({
      label: "Provider 预设",
      control: presetSelect.root,
      controlId: presetSelect.root.id,
    }).root,
    createField({
      label: "Base URL",
      control: baseUrlInput,
      controlId: baseUrlInput.id,
      full: true,
    }).root,
    createField({
      label: "模型",
      control: modelInput,
      controlId: modelInput.id,
    }).root,
    createField({
      label: "默认模式",
      control: modeSelect.root,
      controlId: modeSelect.root.id,
    }).root,
  ]);

  const keyRow = el("div", "qs-agent-key-row", [
    keyInput,
    toggleKeyButton,
  ]);
  const keyField = createField({
    label: "API Key",
    control: keyRow,
    controlId: keyInput.id,
  });
  const testRow = el("div", "qs-agent-test-row", [testButton, testStatus]);

  const element = el("div", "qs-settings__panel", [
    settingsSection("模型服务", [
      enabledCheck.root,
      configGrid,
      keyField.root,
      testRow,
    ]),
  ]);
  element.id = "qs-settings-panel-agent";

  refresh();
  void refreshKeyState();

  return {
    element,
    refresh,
    commitApiKey,
    validate() {
      const agent = currentAgent();
      if (!agent.enabled) {
        return null;
      }
      const profile = currentProfile();
      if (!/^https?:\/\//i.test(profile.baseUrl.trim())) {
        return "Base URL 需以 http:// 或 https:// 开头";
      }
      if (!profile.model.trim()) {
        return "模型名不能为空";
      }
      return null;
    },
  };
}
