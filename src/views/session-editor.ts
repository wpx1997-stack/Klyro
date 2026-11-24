/**
 * Session editor dialog.
 *
 * M1 ships the shell and the fully functional basic tab; network, forwarding
 * and terminal tabs are placeholders that keep their state until Task 11.
 * Secrets stay in memory only: blank passwords/passphrases are omitted from the
 * DTO so the backend keeps whatever is in the OS credential store.
 */

import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import { openDialog } from "../components/dialog";
import { createField, type FieldHandle } from "../components/field";
import { el, icon, showToast } from "../lib/dom";
import { toIpcError } from "../ipc/errors";
import type { Session } from "../ipc/types";
import { resolveTabNavigation } from "../lib/tab-navigation";
import {
  createFormDefaults,
  formStateFromSession,
  toSessionFormDto,
  validateSessionForm,
  type FormErrors,
  type SessionFormField,
  type SessionFormState,
  type SessionFormTab,
} from "../lib/session-form";
import type { AppStore } from "../store/app-store";

export type OpenSessionEditorOptions =
  | {
      mode: "create";
      prefill?: Partial<SessionFormState>;
      /** When false, prefill secrets are discarded instead of carried in. */
      carrySecret?: boolean;
      /** Invoker restored when the dialog closes and no new card exists yet. */
      returnFocus?: HTMLElement;
    }
  | {
      mode: "edit";
      session: Session;
      /** Invoker captured before a menu is removed; restored as a fallback. */
      returnFocus?: HTMLElement;
    };

/**
 * The editor is a plain function (as required by the interfaces), so it needs
 * the app store from the view that owns it.
 */
let boundStore: AppStore | null = null;

/** Binds the store used by `openSessionEditor`; call once at view creation. */
export function bindSessionEditorStore(store: AppStore): void {
  boundStore = store;
}

const TAB_DEFS: ReadonlyArray<{ id: SessionFormTab; label: string }> = [
  { id: "basic", label: "基础" },
  { id: "network", label: "网络" },
  { id: "forwarding", label: "转发" },
  { id: "terminal", label: "终端" },
];

const TAB_IDS: readonly SessionFormTab[] = TAB_DEFS.map((tab) => tab.id);

const REQUIRED_ORDER: SessionFormField[] = ["name", "host", "port", "user", "password", "keyPath"];

const COLORS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "blue", label: "蓝色" },
  { value: "purple", label: "紫色" },
  { value: "green", label: "绿色" },
  { value: "amber", label: "琥珀色" },
  { value: "cyan", label: "青色" },
  { value: "gray", label: "灰色" },
];

function textInput(
  id: string,
  value: string,
  placeholder: string,
  type: "text" | "password" | "number" = "text",
): HTMLInputElement {
  const input = document.createElement("input");
  input.id = id;
  input.className = "qs-input";
  input.type = type;
  input.value = value;
  input.placeholder = placeholder;
  return input;
}

function formSection(title: string, children: Node[]): HTMLElement {
  return el("div", "qs-form-section", [
    el("div", "qs-form-section-title", [title]),
    ...children,
  ]);
}

function inlineNote(iconId: string, text: string): HTMLElement {
  return el("div", "qs-inline-note", [icon(iconId), el("span", undefined, [text])]);
}

function placeholderPanel(title: string, desc: string): HTMLElement {
  return el("div", "qs-editor-placeholder", [
    el("div", "qs-editor-placeholder__icon", [icon("i-sliders")]),
    el("div", "qs-editor-placeholder__title", [title]),
    el("div", "qs-editor-placeholder__desc", [desc]),
  ]);
}

/** Opens the session editor in create or edit mode. */
export function openSessionEditor(options: OpenSessionEditorOptions): void {
  const store = boundStore;
  if (!store) {
    showToast("error", "无法打开编辑器", "应用状态尚未就绪，请重试");
    return;
  }
  const appStore: AppStore = store;

  const editing = options.mode === "edit" ? options.session : null;
  const formMode = editing ? "update" : "create";

  let state: SessionFormState;
  if (options.mode === "edit") {
    state = formStateFromSession(options.session);
  } else {
    const prefill = { ...options.prefill };
    if (options.carrySecret === false) {
      prefill.password = "";
      prefill.passphrase = "";
    }
    state = createFormDefaults({
      ...prefill,
      tab: "basic",
      credentialState: "missing",
      clearPassword: false,
      clearPassphrase: false,
    });
  }

  const storedPassword =
    formMode === "update" &&
    state.credentialState === "present" &&
    editing?.authType === "password";
  const storedPassphrase =
    formMode === "update" &&
    state.credentialState === "present" &&
    editing?.authType === "key";

  const fieldErrors = new Map<SessionFormField, FieldHandle>();

  // ---- Basic tab: connection ----
  const nameInput = textInput("s-name", state.name, "例如：prod-web-01");
  nameInput.dataset.autofocus = "true";
  const nameField = createField({
    label: "会话名称",
    control: nameInput,
    controlId: "s-name",
    required: true,
    full: true,
  });
  fieldErrors.set("name", nameField);
  nameInput.addEventListener("input", () => {
    state.name = nameInput.value;
    nameField.setError(undefined);
  });

  const folderSelect = document.createElement("select");
  folderSelect.id = "s-folder";
  folderSelect.className = "qs-select";
  appendFolderOptions(folderSelect, store, state.folderId);
  folderSelect.addEventListener("change", () => {
    state.folderId = folderSelect.value === "" ? null : folderSelect.value;
  });
  const folderField = createField({
    label: "分组",
    control: folderSelect,
    controlId: "s-folder",
  });

  const tagsInput = textInput("s-tags", state.tags.join(", "), "Nginx, Docker");
  tagsInput.addEventListener("input", () => {
    state.tags = tagsInput.value
      .split(/[,，]/)
      .map((tag) => tag.trim())
      .filter((tag) => tag !== "");
  });
  const tagsField = createField({
    label: "标签",
    control: tagsInput,
    controlId: "s-tags",
    hint: "用逗号分隔，最多展示 2 个",
  });

  const hostInput = textInput("s-host", state.host, "10.0.12.21 或 host.example.com");
  const hostField = createField({
    label: "主机",
    control: hostInput,
    controlId: "s-host",
    required: true,
  });
  fieldErrors.set("host", hostField);
  hostInput.addEventListener("input", () => {
    state.host = hostInput.value;
    hostField.setError(undefined);
  });

  const portInput = textInput("s-port", state.port, "22", "number");
  portInput.min = "1";
  portInput.max = "65535";
  portInput.inputMode = "numeric";
  const portField = createField({
    label: "端口",
    control: portInput,
    controlId: "s-port",
    required: true,
  });
  fieldErrors.set("port", portField);
  portInput.addEventListener("input", () => {
    state.port = portInput.value;
    portField.setError(undefined);
  });

  const userInput = textInput("s-user", state.user, "root");
  const userField = createField({
    label: "用户名",
    control: userInput,
    controlId: "s-user",
    required: true,
  });
  fieldErrors.set("user", userField);
  userInput.addEventListener("input", () => {
    state.user = userInput.value;
    userField.setError(undefined);
  });

  const noteInput = document.createElement("textarea");
  noteInput.id = "s-note";
  noteInput.className = "qs-textarea";
  noteInput.value = state.note;
  noteInput.placeholder = "这台机器是做什么的";
  noteInput.rows = 3;
  noteInput.addEventListener("input", () => {
    state.note = noteInput.value;
  });
  const noteField = createField({
    label: "备注",
    control: noteInput,
    controlId: "s-note",
    full: true,
  });

  const connectionGrid = el("div", "qs-form-grid", [
    nameField.root,
    folderField.root,
    tagsField.root,
    hostField.root,
    portField.root,
    userField.root,
    noteField.root,
  ]);

  // ---- Basic tab: authentication ----
  const passwordPanel = el("div", "qs-auth-panel");
  const keyPanel = el("div", "qs-auth-panel");

  const authDescription = el("div", "qs-segmented", [
    segmentedButton("password", "密码", "i-lock"),
    segmentedButton("key", "公钥", "i-key"),
  ]);

  const passwordInput = textInput("s-password", state.password, "输入密码", "password");
  passwordInput.autocomplete = "new-password";
  const passwordVisibility = iconButton("i-eye", "显示或隐藏密码");
  const passwordAffix = el("div", "qs-input-affix", [passwordInput, passwordVisibility]);
  const passwordClear = el("button", "qs-btn qs-btn-ghost qs-btn-xs", ["清除"]);
  passwordClear.type = "button";
  const passwordTools = el("div", "qs-secret-tools", [passwordClear]);
  const passwordControl = el("div", "qs-secret-control", [passwordAffix, passwordTools]);
  const passwordField = createField({
    label: "密码",
    control: passwordControl,
    controlId: "s-password",
    required: formMode === "create",
    full: true,
  });
  fieldErrors.set("password", passwordField);

  passwordVisibility.addEventListener("click", () => {
    const visible = passwordInput.type === "password";
    passwordInput.type = visible ? "text" : "password";
    passwordVisibility.replaceChildren(icon(visible ? "i-eye-off" : "i-eye"));
    passwordVisibility.setAttribute("aria-label", visible ? "隐藏密码" : "显示密码");
  });
  passwordInput.addEventListener("input", () => {
    state.password = passwordInput.value;
    if (passwordInput.value !== "") {
      state.clearPassword = false;
    }
    passwordField.setError(undefined);
    syncSecretHints();
  });
  passwordClear.addEventListener("click", () => {
    state.password = "";
    state.clearPassword = true;
    passwordInput.value = "";
    passwordField.setError(undefined);
    syncSecretHints();
  });

  function updatePasswordHint(): void {
    if (state.clearPassword) {
      passwordField.setHint("保存后将清除已保存的密码");
    } else if (storedPassword && state.password === "") {
      passwordField.setHint("已保存，留空保持不变");
    } else if (storedPassword && state.password !== "") {
      passwordField.setHint("保存后将替换已保存的密码");
    } else if (formMode === "update") {
      passwordField.setHint("当前没有已保存的密码，请输入新密码");
    } else {
      passwordField.setHint("密码仅保存在本机凭据库");
    }
  }

  passwordPanel.append(passwordField.root);

  const keyPathInput = textInput("s-key", state.keyPath, "C:\\Users\\you\\.ssh\\id_ed25519");
  const browseButton = el("button", "qs-btn qs-btn-secondary qs-btn-sm", [
    icon("i-folder-open"),
    "选择",
  ]);
  browseButton.type = "button";
  const keyRow = el("div", "qs-input-row", [keyPathInput, browseButton]);
  const keyField = createField({
    label: "私钥文件",
    control: keyRow,
    controlId: "s-key",
    required: true,
    hint: "支持 OpenSSH / PEM 格式，仅保存路径，不解析密钥。",
    full: true,
  });
  fieldErrors.set("keyPath", keyField);
  keyPathInput.addEventListener("input", () => {
    state.keyPath = keyPathInput.value;
    keyField.setError(undefined);
  });
  browseButton.addEventListener("click", async () => {
    try {
      const selected = await openFileDialog({
        multiple: false,
        directory: false,
        title: "选择私钥文件",
      });
      if (typeof selected === "string" && selected !== "") {
        state.keyPath = selected;
        keyPathInput.value = selected;
        keyField.setError(undefined);
      }
    } catch (error) {
      showToast("warning", "无法选择私钥", toIpcError(error).message);
    }
  });

  const passphraseInput = textInput("s-passphrase", state.passphrase, "如果私钥有口令", "password");
  passphraseInput.autocomplete = "new-password";
  const passphraseVisibility = iconButton("i-eye", "显示或隐藏口令");
  const passphraseAffix = el("div", "qs-input-affix", [passphraseInput, passphraseVisibility]);
  const passphraseClear = el("button", "qs-btn qs-btn-ghost qs-btn-xs", ["清除"]);
  passphraseClear.type = "button";
  const passphraseTools = el("div", "qs-secret-tools", [passphraseClear]);
  const passphraseControl = el("div", "qs-secret-control", [passphraseAffix, passphraseTools]);
  const passphraseField = createField({
    label: "私钥口令（可选）",
    control: passphraseControl,
    controlId: "s-passphrase",
    full: true,
  });

  passphraseVisibility.addEventListener("click", () => {
    const visible = passphraseInput.type === "password";
    passphraseInput.type = visible ? "text" : "password";
    passphraseVisibility.replaceChildren(icon(visible ? "i-eye-off" : "i-eye"));
    passphraseVisibility.setAttribute("aria-label", visible ? "隐藏口令" : "显示口令");
  });
  passphraseInput.addEventListener("input", () => {
    state.passphrase = passphraseInput.value;
    if (passphraseInput.value !== "") {
      state.clearPassphrase = false;
    }
    syncSecretHints();
  });
  passphraseClear.addEventListener("click", () => {
    state.passphrase = "";
    state.clearPassphrase = true;
    passphraseInput.value = "";
    syncSecretHints();
  });

  function updatePassphraseHint(): void {
    if (state.clearPassphrase) {
      passphraseField.setHint("保存后将清除已保存的口令");
    } else if (storedPassphrase && state.passphrase === "") {
      passphraseField.setHint("已保存，留空保持不变");
    } else if (storedPassphrase && state.passphrase !== "") {
      passphraseField.setHint("保存后将替换已保存的口令");
    } else {
      passphraseField.setHint("私钥没有口令时可留空");
    }
  }

  const passphraseBlock = el("div", "qs-field-block", [passphraseField.root]);
  keyPanel.append(keyField.root, passphraseBlock);

  // ---- Basic tab: appearance ----
  const colorRow = el("div", "qs-color-row");
  const colorButtons = new Map<string, HTMLButtonElement>();
  for (const color of COLORS) {
    const button = el("button", "qs-color-swatch", []);
    button.type = "button";
    button.dataset.color = color.value;
    button.title = color.label;
    button.setAttribute("aria-label", `颜色：${color.label}`);
    button.addEventListener("click", () => {
      state.color = color.value;
      syncColorButtons();
    });
    colorButtons.set(color.value, button);
    colorRow.append(button);
  }
  const colorField = createField({
    label: "颜色",
    control: colorRow,
    hint: "用于区分会话卡片图标",
  });

  const favoriteInput = document.createElement("input");
  favoriteInput.type = "checkbox";
  favoriteInput.id = "s-favorite";
  favoriteInput.checked = state.favorite;
  favoriteInput.addEventListener("change", () => {
    state.favorite = favoriteInput.checked;
  });
  const favoriteLabel = el("label", "qs-check-row", [
    favoriteInput,
    el("span", undefined, ["收藏此会话", el("small", undefined, ["固定在收藏分组中显示"])]),
  ]);
  const appearanceGrid = el("div", "qs-form-grid", [colorField.root, favoriteLabel]);

  const basicSection = formSection("连接", [connectionGrid]);
  const authSection = formSection("认证", [
    authDescription,
    passwordPanel,
    keyPanel,
    inlineNote("i-shield-check", "密码与口令只保存在本机凭据库；前端不会记录或持久化。"),
  ]);
  const appearanceSection = formSection("外观", [appearanceGrid]);

  const basicPanel = el("div", "qs-editor-panel", [
    basicSection,
    authSection,
    appearanceSection,
  ]);
  basicPanel.id = "qs-editor-panel-basic";

  // ---- Placeholder tabs (Task 11) ----
  const networkPanel = placeholderPanel(
    "网络设置将在下一步接入",
    "代理、跳板机、keepalive、超时和自动重连会保存在这里；当前保存会保留已有值。",
  );
  networkPanel.id = "qs-editor-panel-network";
  const forwardingPanel = placeholderPanel(
    "转发规则将在下一步接入",
    "本地 / 远程 / SOCKS5 转发规则会随会话保存；M1 不启动转发。",
  );
  forwardingPanel.id = "qs-editor-panel-forwarding";
  const terminalPanel = placeholderPanel(
    "终端设置将在下一步接入",
    "默认路径、登录后命令和会话日志会保存在这里；终端将在 M2 提供。",
  );
  terminalPanel.id = "qs-editor-panel-terminal";

  const panels = [basicPanel, networkPanel, forwardingPanel, terminalPanel];
  const panelIds: Record<SessionFormTab, HTMLElement> = {
    basic: basicPanel,
    network: networkPanel,
    forwarding: forwardingPanel,
    terminal: terminalPanel,
  };

  const tabBar = el("div", "qs-editor-tabs");
  tabBar.setAttribute("role", "tablist");
  tabBar.setAttribute("aria-label", "会话编辑器标签");
  tabBar.setAttribute("aria-orientation", "horizontal");
  const tabButtons = new Map<SessionFormTab, HTMLButtonElement>();
  for (const tab of TAB_DEFS) {
    const button = el("button", "qs-editor-tab", [tab.label]);
    button.type = "button";
    button.id = `qs-editor-tab-${tab.id}`;
    button.setAttribute("role", "tab");
    button.setAttribute("aria-controls", panelIds[tab.id].id);
    panelIds[tab.id].setAttribute("role", "tabpanel");
    panelIds[tab.id].setAttribute("aria-labelledby", button.id);
    button.addEventListener("click", () => selectTab(tab.id));
    tabButtons.set(tab.id, button);
    tabBar.append(button);
  }
  tabBar.addEventListener("keydown", (event) => {
    const next = resolveTabNavigation(TAB_IDS, state.tab, event.key);
    if (next === null) {
      return;
    }
    event.preventDefault();
    selectTab(next);
    tabButtons.get(next)?.focus();
  });

  const panelHost = el("div", "qs-editor-panels", panels);
  const editorRoot = el("div", "qs-session-editor", [tabBar, panelHost]);

  // ---- Footer ----
  const status = el("div", "qs-editor-status");
  status.setAttribute("role", "alert");
  status.hidden = true;

  const testButton = el("button", "qs-btn qs-btn-ghost qs-btn-sm", [
    icon("i-activity"),
    "测试连接",
  ]);
  testButton.type = "button";
  testButton.disabled = true;
  testButton.title = "测试连接将在后续任务接入";

  const cancelButton = el("button", "qs-btn qs-btn-secondary", ["取消"]);
  cancelButton.type = "button";

  const saveLabel = el("span", undefined, ["保存"]);
  const saveButton = el("button", "qs-btn qs-btn-primary", [icon("i-check"), saveLabel]);
  saveButton.type = "button";
  saveButton.dataset.action = "save-session";

  const footer = el("div", "qs-dialog-foot qs-editor-foot", [
    status,
    testButton,
    cancelButton,
    saveButton,
  ]);

  let isOpen = true;
  let saving = false;
  let createdSessionId: string | null = null;

  // Resolved after the dialog is removed so it picks up cards re-rendered by
  // the store on save. Never returns <body>: the invoker and then a stable
  // toolbar control are the fallbacks.
  const returnFocus = (): HTMLElement | null => {
    const sessionId = editing?.id ?? createdSessionId;
    if (sessionId) {
      const card = sessionElement(sessionId);
      if (card) {
        return card;
      }
    }
    if (options.returnFocus?.isConnected) {
      return options.returnFocus;
    }
    return stableEditorReturnFocus();
  };

  const dialog = openDialog({
    title: editing ? "编辑会话" : "新建会话",
    description: editing
      ? `${editing.name} · ${editing.user}@${editing.host}:${editing.port}`
      : "配置一个新的 SSH 连接",
    iconId: editing ? "i-pencil" : "i-plus",
    wide: true,
    body: editorRoot,
    footer,
    initialFocus: nameInput,
    returnFocus,
    onClose: () => {
      isOpen = false;
      // Drop secrets from memory as soon as the editor is gone.
      state.password = "";
      state.passphrase = "";
    },
  });

  cancelButton.addEventListener("click", () => dialog.close());

  function selectTab(tab: SessionFormTab): void {
    state.tab = tab;
    for (const [id, panel] of Object.entries(panelIds) as Array<[SessionFormTab, HTMLElement]>) {
      const active = id === tab;
      panel.hidden = !active;
      const button = tabButtons.get(id);
      button?.classList.toggle("is-active", active);
      button?.setAttribute("aria-selected", String(active));
      button?.setAttribute("tabindex", active ? "0" : "-1");
    }
    dialog.body.scrollTop = 0;
  }

  function syncAuthPanels(): void {
    passwordPanel.hidden = state.authType !== "password";
    keyPanel.hidden = state.authType !== "key";
    for (const button of authDescription.querySelectorAll<HTMLButtonElement>("button")) {
      const active = button.dataset.auth === state.authType;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", String(active));
    }
  }

  function syncSecretHints(): void {
    updatePasswordHint();
    updatePassphraseHint();
    passwordTools.hidden = !storedPassword;
    passphraseTools.hidden = !storedPassphrase;
    passwordClear.disabled = state.clearPassword;
    passphraseClear.disabled = state.clearPassphrase;
  }

  function syncColorButtons(): void {
    for (const [value, button] of colorButtons) {
      const active = value === state.color;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", String(active));
    }
  }

  function segmentedButton(
    auth: "password" | "key",
    label: string,
    iconId: string,
  ): HTMLButtonElement {
    const button = el("button", "qs-segmented__btn", [icon(iconId), label]);
    button.type = "button";
    button.dataset.auth = auth;
    button.addEventListener("click", () => {
      state.authType = auth;
      fieldErrors.get("password")?.setError(undefined);
      fieldErrors.get("keyPath")?.setError(undefined);
      syncAuthPanels();
      syncSecretHints();
    });
    return button;
  }

  function setStatus(message?: string): void {
    status.hidden = !message;
    status.textContent = message ?? "";
  }

  function clearFieldErrors(): void {
    for (const field of fieldErrors.values()) {
      field.setError(undefined);
    }
  }

  function showFieldErrors(errors: FormErrors): void {
    clearFieldErrors();
    for (const [field, handle] of fieldErrors) {
      handle.setError(errors[field]);
    }
    selectTab("basic");
    const first = REQUIRED_ORDER.find((field) => errors[field] !== undefined);
    if (!first) {
      return;
    }
    const handle = fieldErrors.get(first);
    const control = handle?.root.querySelector<HTMLElement>("input, select, textarea");
    handle?.root.scrollIntoView({ block: "center" });
    control?.focus();
  }

  async function save(): Promise<void> {
    if (saving) {
      return;
    }
    setStatus(undefined);
    const errors = validateSessionForm(state, formMode);
    if (Object.keys(errors).length > 0) {
      showFieldErrors(errors);
      return;
    }

    saving = true;
    saveButton.disabled = true;
    cancelButton.disabled = true;
    saveLabel.textContent = "保存中…";
    dialog.setBeforeClose(() => false);

    try {
      const dto = toSessionFormDto(state);
      if (editing) {
        await appStore.updateSession(editing.id, dto);
      } else {
        const created = await appStore.createSession(dto);
        createdSessionId = created.id;
      }
      dialog.setBeforeClose(null);
      dialog.close();
      showToast(
        "success",
        editing ? "会话已保存" : "会话已创建",
        state.name.trim(),
      );
    } catch (error) {
      setStatus(toIpcError(error).message);
    } finally {
      saving = false;
      if (isOpen) {
        saveButton.disabled = false;
        cancelButton.disabled = false;
        saveLabel.textContent = "保存";
        dialog.setBeforeClose(null);
      }
    }
  }

  saveButton.addEventListener("click", () => {
    void save();
  });

  syncAuthPanels();
  syncSecretHints();
  syncColorButtons();
  selectTab(state.tab);
}

function appendFolderOptions(
  select: HTMLSelectElement,
  store: AppStore,
  selectedId: string | null,
): void {
  const none = document.createElement("option");
  none.value = "";
  none.textContent = "未分组";
  none.selected = !selectedId;
  select.append(none);

  const folders = store.snapshot().folders;

  function walk(parentId: string | null, depth: number): void {
    for (const folder of folders.filter((item) => item.parentId === parentId)) {
      const option = document.createElement("option");
      option.value = folder.id;
      option.textContent = `${"　".repeat(depth)}${folder.name}`;
      option.selected = folder.id === selectedId;
      select.append(option);
      walk(folder.id, depth + 1);
    }
  }

  walk(null, 0);
}

function iconButton(iconId: string, label: string): HTMLButtonElement {
  const button = el("button", "qs-icon-btn qs-input-affix__btn", [icon(iconId)]);
  button.type = "button";
  button.setAttribute("aria-label", label);
  return button;
}

/** Finds the current card/row for a session after a store re-render. */
function sessionElement(sessionId: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-session-id="${sessionId}"]`);
}

/** Stable toolbar fallback used when the triggering card no longer exists. */
function stableEditorReturnFocus(): HTMLElement | null {
  return (
    document.querySelector<HTMLElement>(".qs-main-actions .qs-btn-primary") ??
    document.querySelector<HTMLElement>(".qs-tree-item.is-active") ??
    document.querySelector<HTMLElement>(".qs-tab-home") ??
    null
  );
}
