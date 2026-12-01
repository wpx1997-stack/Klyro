/**
 * Settings dialog: appearance, terminal, agent, shortcuts and about tabs.
 *
 * Appearance edits are previewed immediately through `applyAppearance()` but
 * are only persisted by the single "保存" action. Cancel, Escape, the close
 * button and the backdrop all revert the preview to the saved settings.
 * Terminal values apply immediately to open terminals and are persisted with
 * the same "保存" action (M2).
 */

import aboutIconUrl from "../assets/klyro-icon.png";
import { openDialog } from "../components/dialog";
import { createField } from "../components/field";
import { toIpcError } from "../ipc/errors";
import type { AppSettings, CursorStyle } from "../ipc/types";
import { el, icon, showToast } from "../lib/dom";
import { DEFAULT_SETTINGS, SettingsDraft } from "../lib/settings-draft";
import { formatChord } from "../shortcuts/keymap";
import { resolveTabNavigation } from "../lib/tab-navigation";
import { createAgentSettingsPanel } from "./agent-settings";
import {
  checkRow,
  selectInput,
  settingsNote,
  settingsSection,
  textInput,
} from "./settings-section";
import { createShortcutEditor } from "./shortcuts-section";
import {
  applyAppearance,
  watchSystemTheme,
  type Accent,
  type Density,
  type ThemeSetting,
} from "../lib/theme";
import type { AppStore } from "../store/app-store";

export type SettingsTab =
  | "appearance"
  | "terminal"
  | "agent"
  | "shortcuts"
  | "about";

export interface SettingsDialogOptions {
  /** Tab shown on open; defaults to appearance. */
  initialTab?: SettingsTab;
}

const TAB_DEFS: ReadonlyArray<{ id: SettingsTab; label: string }> = [
  { id: "appearance", label: "外观" },
  { id: "terminal", label: "终端" },
  { id: "agent", label: "Agent" },
  { id: "shortcuts", label: "快捷键" },
  { id: "about", label: "关于" },
];

const TAB_IDS: readonly SettingsTab[] = TAB_DEFS.map((tab) => tab.id);

const THEME_OPTIONS: ReadonlyArray<{
  value: ThemeSetting;
  label: string;
  description: string;
  iconId: string;
}> = [
  { value: "dark", label: "深色", description: "默认，适合长时间使用", iconId: "i-moon" },
  { value: "light", label: "浅色", description: "明亮环境下更清晰", iconId: "i-sun" },
  { value: "system", label: "跟随系统", description: "随系统外观自动切换", iconId: "i-monitor" },
];

const ACCENT_OPTIONS: ReadonlyArray<{ value: Accent; label: string }> = [
  { value: "blue", label: "电光蓝" },
  { value: "cyan", label: "青色" },
  { value: "purple", label: "紫色" },
  { value: "green", label: "绿色" },
  { value: "amber", label: "琥珀" },
];

const DENSITY_OPTIONS: ReadonlyArray<{
  value: Density;
  label: string;
  description: string;
}> = [
  { value: "compact", label: "紧凑", description: "更小的控件与行距，信息更密集" },
  { value: "comfortable", label: "舒适", description: "更大的点击区域与呼吸感" },
];

const CURSOR_OPTIONS: ReadonlyArray<{ value: CursorStyle; label: string }> = [
  { value: "block", label: "方块" },
  { value: "bar", label: "竖线" },
  { value: "underline", label: "下划线" },
];

const SHORTCUTS: ReadonlyArray<{ keys: string; action: string }> = [
  { keys: "Esc", action: "关闭当前弹框（不保存草稿）" },
  { keys: "Tab", action: "在弹框内向前移动焦点" },
  { keys: "Shift + Tab", action: "在弹框内向后移动焦点" },
  { keys: "Enter", action: "激活当前按钮或选项" },
  { keys: "Space", action: "切换当前勾选状态" },
];

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function readNumberInput(
  input: HTMLInputElement,
  min: number,
  max: number,
  fallback: number,
): number {
  const raw = input.value.trim();
  if (raw === "") {
    return fallback;
  }
  const value = Number(raw);
  return Number.isFinite(value) ? clampNumber(value, min, max) : fallback;
}

/** Reads a clamped integer for backend fields typed as Rust `i32`. */
function readIntegerInput(
  input: HTMLInputElement,
  min: number,
  max: number,
  fallback: number,
): number {
  return Math.round(readNumberInput(input, min, max, fallback));
}

function numberInput(
  id: string,
  value: number,
  min: number,
  max: number,
  step: number,
): HTMLInputElement {
  const input = document.createElement("input");
  input.id = id;
  input.className = "qs-input";
  input.type = "number";
  input.min = String(min);
  input.max = String(max);
  input.step = String(step);
  input.value = String(value);
  input.inputMode = "decimal";
  return input;
}

function optionButton(
  active: boolean,
  iconId: string,
  label: string,
  description: string,
  onClick: () => void,
): HTMLButtonElement {
  const button = el(
    "button",
    active ? "qs-settings-option is-active" : "qs-settings-option",
    [
      el("span", "qs-settings-option__icon", [icon(iconId)]),
      el("span", "qs-settings-option__body", [
        el("span", "qs-settings-option__title", [label]),
        el("span", "qs-settings-option__desc", [description]),
      ]),
    ],
  );
  button.type = "button";
  button.setAttribute("aria-pressed", String(active));
  button.addEventListener("click", onClick);
  return button;
}

function shortcutTable(): HTMLTableElement {
  const table = document.createElement("table");
  table.className = "qs-settings-table";

  const head = document.createElement("thead");
  const headRow = document.createElement("tr");
  for (const label of ["快捷键", "操作"]) {
    const cell = document.createElement("th");
    cell.scope = "col";
    cell.textContent = label;
    headRow.append(cell);
  }
  head.append(headRow);

  const body = document.createElement("tbody");
  for (const shortcut of SHORTCUTS) {
    const row = document.createElement("tr");
    const keysCell = document.createElement("td");
    keysCell.append(el("span", "qs-kbd", [shortcut.keys]));
    const actionCell = document.createElement("td");
    actionCell.textContent = shortcut.action;
    row.append(keysCell, actionCell);
    body.append(row);
  }

  table.append(head, body);
  return table;
}

function aboutRow(label: string, value: Node): HTMLElement {
  return el("div", "qs-settings-about__row", [
    el("span", "qs-settings-about__label", [label]),
    value,
  ]);
}

/** Opens the centered settings dialog for `store`. */
export function openSettingsDialog(
  store: AppStore,
  options: SettingsDialogOptions = {},
): void {
  const savedSettings = store.snapshot().settings ?? DEFAULT_SETTINGS;
  const draft = new SettingsDraft(savedSettings);
  applyAppearance(draft.draft);

  let currentTab: SettingsTab = options.initialTab ?? "appearance";
  let saving = false;
  let saved = false;
  let isOpen = true;

  // ---- Appearance controls ----
  const themeButtons = new Map<ThemeSetting, HTMLButtonElement>();
  const themeOptions = el("div", "qs-settings-options qs-settings-options--themes");
  themeOptions.setAttribute("role", "group");
  themeOptions.setAttribute("aria-label", "主题");
  for (const option of THEME_OPTIONS) {
    const button = optionButton(
      draft.draft.theme === option.value,
      option.iconId,
      option.label,
      option.description,
      () => {
        draft.set({ theme: option.value });
        applyAppearance(draft.draft);
        syncChoiceStates();
      },
    );
    themeButtons.set(option.value, button);
    themeOptions.append(button);
  }

  const accentButtons = new Map<Accent, HTMLButtonElement>();
  const accentOptions = el("div", "qs-settings-accents");
  accentOptions.setAttribute("role", "group");
  accentOptions.setAttribute("aria-label", "强调色");
  for (const option of ACCENT_OPTIONS) {
    const swatch = el("span", "qs-settings-swatch");
    swatch.dataset.accentOption = option.value;
    const button = el("button", "qs-settings-accent", [
      swatch,
      el("span", "qs-settings-accent__label", [option.label]),
    ]);
    button.type = "button";
    button.dataset.accentOption = option.value;
    button.setAttribute("aria-pressed", String(draft.draft.accent === option.value));
    button.setAttribute("aria-label", `强调色：${option.label}`);
    button.addEventListener("click", () => {
      draft.set({ accent: option.value });
      applyAppearance(draft.draft);
      syncChoiceStates();
    });
    accentButtons.set(option.value, button);
    accentOptions.append(button);
  }

  const densityButtons = new Map<Density, HTMLButtonElement>();
  const densityOptions = el("div", "qs-settings-options qs-settings-options--density");
  densityOptions.setAttribute("role", "group");
  densityOptions.setAttribute("aria-label", "密度");
  for (const option of DENSITY_OPTIONS) {
    const button = optionButton(
      draft.draft.density === option.value,
      option.value === "compact" ? "i-list" : "i-rows",
      option.label,
      option.description,
      () => {
        draft.set({ density: option.value });
        applyAppearance(draft.draft);
        syncChoiceStates();
      },
    );
    densityButtons.set(option.value, button);
    densityOptions.append(button);
  }

  const languageRow = el("div", "qs-settings-info-row", [
    el("span", "qs-settings-info-row__icon", [icon("i-globe")]),
    el("span", "qs-settings-info-row__body", [
      el("span", "qs-settings-info-row__title", ["语言"]),
      el("span", "qs-settings-info-row__desc", ["简体中文（当前仅提供中文界面）"]),
    ]),
  ]);

  const appearancePanel = el("div", "qs-settings__panel", [
    settingsSection("主题", [themeOptions]),
    settingsSection("强调色", [accentOptions]),
    settingsSection("密度", [densityOptions]),
    settingsSection("语言", [languageRow]),
    settingsNote("i-info", "外观修改会立即预览；点击“保存”后才写入本机，取消会恢复原设置。"),
  ]);
  appearancePanel.id = "qs-settings-panel-appearance";

  // ---- Terminal controls ----
  const fontInput = textInput(
    "qs-settings-terminal-font",
    draft.draft.terminalFont,
    DEFAULT_SETTINGS.terminalFont,
  );
  const fontField = createField({
    label: "字体栈",
    control: fontInput,
    controlId: fontInput.id,
    hint: "按优先级填写字体名，逗号分隔；留空则使用默认值。",
    full: true,
  });
  fontInput.addEventListener("input", () => {
    draft.set({ terminalFont: fontInput.value });
  });

  const fontSizeInput = numberInput(
    "qs-settings-terminal-font-size",
    draft.draft.terminalFontSize,
    10,
    24,
    1,
  );
  const fontSizeField = createField({
    label: "字号",
    control: fontSizeInput,
    controlId: fontSizeInput.id,
    hint: "10–24 px",
  });
  fontSizeInput.addEventListener("input", () => {
    const value = Number(fontSizeInput.value);
    if (fontSizeInput.value.trim() !== "" && Number.isFinite(value)) {
      draft.set({ terminalFontSize: Math.round(clampNumber(value, 10, 24)) });
    }
  });

  const lineHeightInput = numberInput(
    "qs-settings-terminal-line-height",
    draft.draft.terminalLineHeight,
    1,
    1.8,
    0.1,
  );
  const lineHeightField = createField({
    label: "行高",
    control: lineHeightInput,
    controlId: lineHeightInput.id,
    hint: "1.0–1.8 倍",
  });
  lineHeightInput.addEventListener("input", () => {
    const value = Number(lineHeightInput.value);
    if (lineHeightInput.value.trim() !== "" && Number.isFinite(value)) {
      draft.set({ terminalLineHeight: value });
    }
  });

  const cursorSelect = selectInput("qs-settings-terminal-cursor");
  for (const option of CURSOR_OPTIONS) {
    const node = document.createElement("option");
    node.value = option.value;
    node.textContent = option.label;
    cursorSelect.append(node);
  }
  cursorSelect.value = draft.draft.terminalCursor;
  const cursorField = createField({
    label: "光标样式",
    control: cursorSelect,
    controlId: cursorSelect.id,
  });
  cursorSelect.addEventListener("change", () => {
    draft.set({ terminalCursor: cursorSelect.value as CursorStyle });
  });

  const scrollbackInput = numberInput(
    "qs-settings-scrollback",
    draft.draft.scrollback,
    1000,
    100000,
    1000,
  );
  const scrollbackField = createField({
    label: "滚动缓冲（行）",
    control: scrollbackInput,
    controlId: scrollbackInput.id,
    hint: "1000–100000 行",
  });
  scrollbackInput.addEventListener("input", () => {
    const value = Number(scrollbackInput.value);
    if (scrollbackInput.value.trim() !== "" && Number.isFinite(value)) {
      draft.set({ scrollback: Math.round(clampNumber(value, 1000, 100000)) });
    }
  });

  const blinkCheck = checkRow(
    "qs-settings-terminal-blink",
    draft.draft.terminalCursorBlink,
    "光标闪烁",
    "关闭后光标保持常亮",
  );
  blinkCheck.input.addEventListener("change", () => {
    draft.set({ terminalCursorBlink: blinkCheck.input.checked });
  });

  const confirmCloseCheck = checkRow(
    "qs-settings-confirm-close",
    draft.draft.confirmClose,
    "关闭前确认",
    "存在活动连接时先确认再退出",
  );
  confirmCloseCheck.input.addEventListener("change", () => {
    draft.set({ confirmClose: confirmCloseCheck.input.checked });
  });

  const pasteGuardCheck = checkRow(
    "qs-settings-confirm-risky-paste",
    draft.draft.confirmRiskyPaste,
    "粘贴风险内容前确认",
    "多行、控制字符或超大文本粘贴前询问",
  );
  pasteGuardCheck.input.addEventListener("change", () => {
    draft.set({ confirmRiskyPaste: pasteGuardCheck.input.checked });
  });

  const terminalGrid = el("div", "qs-settings-grid", [
    fontField.root,
    fontSizeField.root,
    lineHeightField.root,
    cursorField.root,
    scrollbackField.root,
    blinkCheck.root,
    confirmCloseCheck.root,
    pasteGuardCheck.root,
  ]);

  const terminalPanel = el("div", "qs-settings__panel", [
    settingsSection("终端偏好", [terminalGrid]),
    settingsNote("i-terminal", "终端参数保存后立即应用到已打开的终端。"),
  ]);
  terminalPanel.id = "qs-settings-panel-terminal";

  // ---- Agent panel ----
  const agentSettingsPanel = createAgentSettingsPanel({
    getAgent: () => draft.draft.agent,
    setAgent: (patch) => {
      draft.set({ agent: { ...draft.draft.agent, ...patch } });
    },
    setProfile: (patch) => {
      const agent = draft.draft.agent;
      const profiles = agent.profiles.map((profile, index) =>
        index === 0 ? { ...profile, ...patch } : profile,
      );
      draft.set({ agent: { ...agent, profiles } });
    },
    getApiKeyState: (profileId) => store.getAgentApiKeyState(profileId),
    revealApiKey: (profileId) => store.revealAgentApiKey(profileId),
    saveApiKey: (profileId, apiKey) =>
      store.saveAgentApiKey(profileId, apiKey),
    clearApiKey: (profileId) => store.clearAgentApiKey(profileId),
    testConnection: (request) => store.testAgentConnection(request),
  });
  const agentPanel = agentSettingsPanel.element;

  // ---- Shortcuts panel ----
  const shortcutEditor = createShortcutEditor({
    getShortcuts: () => draft.draft.shortcuts,
    setShortcuts: (shortcuts) => draft.set({ shortcuts }),
  });
  const shortcutsPanel = el("div", "qs-settings__panel", [
    settingsSection("弹框通用按键", [shortcutTable()]),
    settingsSection("应用快捷键", [shortcutEditor.element]),
    settingsNote(
      "i-info",
      `点击快捷键后按下新的组合键；Esc 取消。Ctrl+C / Ctrl+D / Ctrl+Z 保留给终端，${formatChord(
        "Mod+V",
      )} 保留给文件区上传。`,
    ),
  ]);
  shortcutsPanel.id = "qs-settings-panel-shortcuts";

  // ---- About panel ----
  const versionValue = el("span", "qs-settings-about__value", ["读取中…"]);
  const pathValue = el("code", "qs-settings-about__path", ["读取中…"]);
  const appDataRow = aboutRow("数据目录", pathValue);
  const appLogPathValue = el("button", "qs-settings-about__path qs-settings-about__path--action", [
    "读取中…",
  ]);
  appLogPathValue.type = "button";
  appLogPathValue.title = "打开应用日志目录";
  appLogPathValue.addEventListener("click", () => {
    void store.openAppLogsFolder().catch((error) => {
      showToast("error", "打开日志目录失败", toIpcError(error).message);
    });
  });

  const aboutMark = el("img", "qs-settings-about__mark");
  aboutMark.src = aboutIconUrl;
  aboutMark.alt = "";
  aboutMark.setAttribute("aria-hidden", "true");
  const aboutPanel = el("div", "qs-settings__panel", [
    el("div", "qs-settings-about__brand", [
      aboutMark,
      el("div", "qs-settings-about__brand-text", [
        el("div", "qs-settings-about__name", ["Klyro"]),
        el("div", "qs-settings-about__sub", ["本地优先的 SSH 客户端"]),
      ]),
    ]),
    el("div", "qs-settings-about__rows", [
      aboutRow("版本", versionValue),
      appDataRow,
      aboutRow("应用日志", appLogPathValue),
      aboutRow(
        "遥测",
        el("span", "qs-settings-about__value", ["不使用遥测，不会上传任何使用数据。"]),
      ),
    ]),
    settingsNote(
      "i-shield-check",
      "凭据仅保存在本机凭据库，会话与设置保存在本机数据目录。",
    ),
  ]);
  aboutPanel.id = "qs-settings-panel-about";

  const panelIds: Record<SettingsTab, HTMLElement> = {
    appearance: appearancePanel,
    terminal: terminalPanel,
    agent: agentPanel,
    shortcuts: shortcutsPanel,
    about: aboutPanel,
  };

  // ---- Tabs ----
  const tabBar = el("div", "qs-tabs");
  tabBar.setAttribute("role", "tablist");
  tabBar.setAttribute("aria-label", "设置分类");
  const tabButtons = new Map<SettingsTab, HTMLButtonElement>();
  for (const tab of TAB_DEFS) {
    const button = el("button", "qs-tabs__tab", [tab.label]);
    button.type = "button";
    button.id = `qs-settings-tab-${tab.id}`;
    button.setAttribute("role", "tab");
    button.setAttribute("aria-controls", panelIds[tab.id].id);
    panelIds[tab.id].setAttribute("role", "tabpanel");
    panelIds[tab.id].setAttribute("aria-labelledby", button.id);
    button.addEventListener("click", () => selectTab(tab.id));
    tabButtons.set(tab.id, button);
    tabBar.append(button);
  }
  tabBar.addEventListener("keydown", (event) => {
    const next = resolveTabNavigation(TAB_IDS, currentTab, event.key);
    if (next === null) {
      return;
    }
    event.preventDefault();
    selectTab(next);
    tabButtons.get(next)?.focus();
  });

  const panelHost = el("div", "qs-settings__panels", [
    appearancePanel,
    terminalPanel,
    agentPanel,
    shortcutsPanel,
    aboutPanel,
  ]);
  const settingsRoot = el("div", "qs-settings", [tabBar, panelHost]);

  // ---- Footer ----
  const status = el("div", "qs-settings-status");
  status.setAttribute("role", "alert");
  status.hidden = true;

  const cancelButton = el("button", "qs-btn qs-btn-secondary", ["取消"]);
  cancelButton.type = "button";

  const saveLabel = el("span", undefined, ["保存"]);
  const saveButton = el("button", "qs-btn qs-btn-primary", [icon("i-check"), saveLabel]);
  saveButton.type = "button";
  saveButton.dataset.action = "save-settings";

  const footer = el("div", "qs-dialog-foot qs-settings-foot", [
    status,
    cancelButton,
    saveButton,
  ]);

  let stopWatchingSystem: () => void = () => {};

  const dialog = openDialog({
    title: "设置",
    description: "外观、终端与 Agent 偏好保存在本机；终端设置保存后立即生效。",
    iconId: "i-settings",
    wide: true,
    body: settingsRoot,
    footer,
    initialFocus: tabButtons.get(currentTab),
    onClose: () => {
      isOpen = false;
      stopWatchingSystem();
      if (!saved) {
        draft.revert();
        applyAppearance(draft.base);
      }
    },
  });

  // Re-apply the draft on system theme changes while the dialog is open. The
  // boot-time watcher handles persisted `system` settings outside this dialog;
  // this listener runs after it and keeps the draft preview authoritative.
  stopWatchingSystem = watchSystemTheme(
    () => "system",
    () => {
      if (!saved) {
        applyAppearance(draft.draft);
      }
    },
  );

  function selectTab(tab: SettingsTab): void {
    currentTab = tab;
    for (const [id, panel] of Object.entries(panelIds) as Array<[SettingsTab, HTMLElement]>) {
      const active = id === tab;
      panel.hidden = !active;
      const button = tabButtons.get(id);
      button?.classList.toggle("is-active", active);
      button?.setAttribute("aria-selected", String(active));
      button?.setAttribute("tabindex", active ? "0" : "-1");
    }
    panelHost.scrollTop = 0;
  }

  function syncChoiceStates(): void {
    for (const [value, button] of themeButtons) {
      const active = draft.draft.theme === value;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", String(active));
    }
    for (const [value, button] of accentButtons) {
      const active = draft.draft.accent === value;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", String(active));
    }
    for (const [value, button] of densityButtons) {
      const active = draft.draft.density === value;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", String(active));
    }
  }

  function syncTerminalControls(): void {
    fontInput.value = draft.draft.terminalFont;
    fontSizeInput.value = String(draft.draft.terminalFontSize);
    lineHeightInput.value = String(draft.draft.terminalLineHeight);
    cursorSelect.value = draft.draft.terminalCursor;
    scrollbackInput.value = String(draft.draft.scrollback);
    blinkCheck.input.checked = draft.draft.terminalCursorBlink;
    confirmCloseCheck.input.checked = draft.draft.confirmClose;
    pasteGuardCheck.input.checked = draft.draft.confirmRiskyPaste;
  }

  function setStatus(message?: string): void {
    status.hidden = !message;
    status.textContent = message ?? "";
  }

  function normalizeTerminalDraft(): void {
    const font = fontInput.value.trim();
    draft.set({
      terminalFont: font === "" ? DEFAULT_SETTINGS.terminalFont : font,
      terminalFontSize: readIntegerInput(
        fontSizeInput,
        10,
        24,
        DEFAULT_SETTINGS.terminalFontSize,
      ),
      terminalLineHeight: readNumberInput(
        lineHeightInput,
        1,
        1.8,
        DEFAULT_SETTINGS.terminalLineHeight,
      ),
      scrollback: readIntegerInput(
        scrollbackInput,
        1000,
        100000,
        DEFAULT_SETTINGS.scrollback,
      ),
    });
    syncTerminalControls();
  }

  async function loadAppInfo(): Promise<void> {
    try {
      const info = await store.getAppInfo();
      if (!isOpen) {
        return;
      }
      versionValue.textContent = info.version;
      pathValue.textContent = info.appDataDir;
      pathValue.title = info.appDataDir;
      appLogPathValue.textContent = info.appLogDir;
      appLogPathValue.title = `打开 ${info.appLogDir}`;
    } catch (error) {
      if (!isOpen) {
        return;
      }
      const message = toIpcError(error).message;
      versionValue.textContent = "不可用";
      pathValue.textContent = message;
      pathValue.title = message;
      appLogPathValue.textContent = "不可用";
      appLogPathValue.title = message;
    }
  }

  async function save(): Promise<void> {
    if (saving) {
      return;
    }
    setStatus(undefined);
    normalizeTerminalDraft();
    const agentError = agentSettingsPanel.validate();
    if (agentError) {
      setStatus(agentError);
      selectTab("agent");
      return;
    }

    saving = true;
    saveButton.disabled = true;
    cancelButton.disabled = true;
    saveLabel.textContent = "保存中…";
    dialog.setBeforeClose(() => false);

    try {
      await agentSettingsPanel.commitApiKey();
      await store.saveSettings(draft.draft);
      const applied: AppSettings = store.snapshot().settings ?? draft.draft;
      applyAppearance(applied);
      saved = true;
      dialog.setBeforeClose(null);
      dialog.close();
      showToast("success", "设置已保存", "外观、终端与 Agent 设置已更新");
    } catch (error) {
      const ipcError = toIpcError(error);
      // Roll the preview and the draft back to the persisted snapshot, keep the
      // dialog open, and surface the backend message.
      applyAppearance(draft.base);
      draft.revert();
      syncChoiceStates();
      syncTerminalControls();
      shortcutEditor.refresh();
      agentSettingsPanel.refresh();
      setStatus(ipcError.message);
      showToast("error", "保存设置失败", ipcError.message);
    } finally {
      saving = false;
      if (!saved && isOpen) {
        saveButton.disabled = false;
        cancelButton.disabled = false;
        saveLabel.textContent = "保存";
        dialog.setBeforeClose(null);
      }
    }
  }

  cancelButton.addEventListener("click", () => dialog.close());
  saveButton.addEventListener("click", () => {
    void save();
  });

  syncChoiceStates();
  syncTerminalControls();
  selectTab(currentTab);
  void loadAppInfo();
}
