/**
 * Agent settings tab: provider preset, base URL, model, mode, API key and a
 * one-shot connection test. Configuration edits go through the settings draft;
 * the API key is written to the OS credential store immediately.
 */

import { createField } from "../components/field";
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
import { el, icon, showToast } from "../lib/dom";
import {
  checkRow,
  selectInput,
  settingsNote,
  settingsSection,
  textInput,
} from "./settings-section";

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
    "关闭后不在终端里显示 Agent 入口，也不会发起模型请求",
  );
  enabledCheck.input.addEventListener("change", () => {
    options.setAgent({ enabled: enabledCheck.input.checked });
  });

  const presetSelect = selectInput("qs-settings-agent-preset");
  for (const preset of PRESETS) {
    const node = document.createElement("option");
    node.value = preset.value;
    node.textContent = preset.label;
    presetSelect.append(node);
  }
  presetSelect.addEventListener("change", () => {
    const preset = PRESETS.find((item) => item.value === presetSelect.value);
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

  const modeSelect = selectInput("qs-settings-agent-mode");
  for (const mode of MODES) {
    const node = document.createElement("option");
    node.value = mode.value;
    node.textContent = mode.label;
    modeSelect.append(node);
  }
  modeSelect.addEventListener("change", () => {
    options.setAgent({ defaultMode: modeSelect.value as AgentMode });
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

  const keyStateLabel = el("span", "qs-agent-key-state", ["读取中…"]);
  keyStateLabel.setAttribute("role", "status");
  keyStateLabel.setAttribute("aria-live", "polite");
  const saveKeyButton = el("button", "qs-btn qs-btn-secondary", ["保存 Key"]);
  saveKeyButton.type = "button";
  const clearKeyButton = el("button", "qs-btn qs-btn-secondary", ["清除 Key"]);
  clearKeyButton.type = "button";

  const testButton = el("button", "qs-btn qs-btn-secondary", [
    icon("i-plug"),
    "测试连接",
  ]);
  testButton.type = "button";
  const testStatus = el("div", "qs-agent-test-result", ["尚未测试"]);
  testStatus.setAttribute("role", "status");
  testStatus.setAttribute("aria-live", "polite");

  function syncProfileInputs(): void {
    const profile = currentProfile();
    presetSelect.value = profile.preset;
    baseUrlInput.value = profile.baseUrl;
    modelInput.value = profile.model;
  }

  function refresh(): void {
    enabledCheck.input.checked = currentAgent().enabled;
    modeSelect.value = currentAgent().defaultMode;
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
    keyStateLabel.textContent =
      state === "present"
        ? "已保存"
        : state === "missing"
          ? "未保存"
          : "凭据库不可用";
    if (state === "present") {
      try {
        const saved = await options.revealApiKey(profileId);
        keyInput.value = saved ?? "";
      } catch {
        // 读取失败时保留输入框现状，避免覆盖用户正在输入的新 Key。
      }
    } else {
      keyInput.value = "";
    }
  }

  async function saveKey(): Promise<void> {
    const key = keyInput.value.trim();
    if (!key) {
      showToast("error", "请输入 API Key");
      return;
    }
    saveKeyButton.disabled = true;
    try {
      await options.saveApiKey(currentProfile().id, key);
      await refreshKeyState();
      showToast("success", "API Key 已保存", "凭据只保存在本机系统凭据库");
    } catch (error) {
      showToast("error", "保存 API Key 失败", toIpcError(error).message);
    } finally {
      saveKeyButton.disabled = false;
    }
  }

  async function clearKey(): Promise<void> {
    clearKeyButton.disabled = true;
    try {
      await options.clearApiKey(currentProfile().id);
      await refreshKeyState();
      showToast("success", "API Key 已清除");
    } catch (error) {
      showToast("error", "清除 API Key 失败", toIpcError(error).message);
    } finally {
      clearKeyButton.disabled = false;
    }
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
    const testControls = [presetSelect, baseUrlInput, modelInput, keyInput];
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

  saveKeyButton.addEventListener("click", () => {
    void saveKey();
  });
  clearKeyButton.addEventListener("click", () => {
    void clearKey();
  });
  testButton.addEventListener("click", () => {
    void testConnection();
  });

  const configGrid = el("div", "qs-settings-grid", [
    createField({
      label: "Provider 预设",
      control: presetSelect,
      controlId: presetSelect.id,
    }).root,
    createField({
      label: "Base URL",
      control: baseUrlInput,
      controlId: baseUrlInput.id,
      hint: "OpenAI 兼容地址，末尾不需要 /chat/completions。",
      full: true,
    }).root,
    createField({
      label: "模型",
      control: modelInput,
      controlId: modelInput.id,
      hint: "使用该服务实际提供的模型名。",
    }).root,
    createField({
      label: "默认模式",
      control: modeSelect,
      controlId: modeSelect.id,
    }).root,
  ]);

  const keyRow = el("div", "qs-agent-key-row", [
    keyInput,
    toggleKeyButton,
    saveKeyButton,
    clearKeyButton,
    keyStateLabel,
  ]);
  const testRow = el("div", "qs-agent-test-row", [testButton, testStatus]);

  const element = el("div", "qs-settings__panel", [
    settingsSection("Agent 配置", [enabledCheck.root, configGrid]),
    settingsSection("API Key", [
      keyRow,
      settingsNote(
        "i-shield-check",
        "Key 只写入系统凭据库，不进入 SQLite；已保存的 Key 会回填并默认隐藏，可点眼睛查看。",
      ),
    ]),
    settingsSection("连接测试", [testRow]),
  ]);
  element.id = "qs-settings-panel-agent";

  refresh();
  void refreshKeyState();

  return {
    element,
    refresh,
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
