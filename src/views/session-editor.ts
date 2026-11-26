/**
 * Session editor dialog.
 *
 * Ships the basic, network, forwarding and terminal tabs. Network settings
 * feed the real proxy/jump connection chain; forwarding rules auto-start on
 * connect and are controlled from the topbar network popover. Secrets stay in
 * memory only: blank passwords/passphrases are omitted from the DTO so the
 * backend keeps whatever is in the OS credential store.
 */

import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import { openDialog } from "../components/dialog";
import { createField, type FieldHandle } from "../components/field";
import { api } from "../ipc/commands";
import { toIpcError } from "../ipc/errors";
import type { ForwardType, ProxyType, Session } from "../ipc/types";
import { runConnectionTest } from "../lib/connection-flow";
import { el, icon, showToast } from "../lib/dom";
import { RequestGeneration } from "../lib/request-generation";
import { resolveTabNavigation } from "../lib/tab-navigation";
import {
  createFormDefaults,
  forwardBindWarning,
  formStateFromSession,
  toSessionFormDto,
  toTestConnectionRequest,
  validateForwardRow,
  validateSessionForm,
  validateTestConnection,
  type FormErrors,
  type ForwardFormState,
  type ForwardRowErrors,
  type SessionFormField,
  type SessionFormState,
  type SessionFormTab,
} from "../lib/session-form";
import type { AppStore } from "../store/app-store";
import { confirmUnknownHostKey } from "./host-key-dialog";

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

const TAB_ERROR_FIELDS: ReadonlyArray<{
  tab: SessionFormTab;
  fields: readonly SessionFormField[];
}> = [
  { tab: "basic", fields: ["name", "host", "port", "user", "password", "keyPath"] },
  {
    tab: "network",
    fields: [
      "proxyHost",
      "proxyPort",
      "proxyUsername",
      "jumpSessions",
      "keepalive",
      "timeout",
    ],
  },
  { tab: "forwarding", fields: ["forwards"] },
];

const FORWARD_TYPES: ReadonlyArray<{ value: ForwardType; label: string }> = [
  { value: "local", label: "本地" },
  { value: "remote", label: "远程" },
  { value: "socks5", label: "SOCKS5" },
];

interface ForwardRowView {
  root: HTMLElement;
  setErrors(errors: ForwardRowErrors): void;
  firstInvalidControl(): HTMLElement | null;
  focusLocalPort(): void;
}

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
  // `unavailable` means the vault could not be read, not that no password is
  // saved. Distinguish it from `missing` so the hint never claims there is no
  // saved credential.
  const passwordUnavailable =
    formMode === "update" &&
    state.credentialState === "unavailable" &&
    editing?.authType === "password";
  const proxyCredentialPresent =
    formMode === "update" && state.proxyCredentialState === "present";
  const proxyCredentialMissing =
    formMode === "update" && state.proxyCredentialState === "missing";
  const proxyCredentialUnavailable =
    formMode === "update" && state.proxyCredentialState === "unavailable";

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
    } else if (passwordUnavailable && state.password === "") {
      passwordField.setHint(
        "凭据库暂不可用，无法确认已保存的密码；留空保存将由后端保留或返回凭据错误",
      );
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
        invalidateConnectionStatus();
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

  function syncProxyPasswordHint(): void {
    const usernameActive =
      state.proxyType !== "none" && state.proxyUsername.trim() !== "";
    const stored = usernameActive && proxyCredentialPresent;
    if (state.clearProxyPassword) {
      proxyPasswordField.setHint("保存后将清除已保存的代理密码");
    } else if (usernameActive && proxyCredentialUnavailable && state.proxyPassword === "") {
      proxyPasswordField.setHint("凭据库暂不可用，留空保存将保留已保存的代理密码");
    } else if (stored && state.proxyPassword === "") {
      proxyPasswordField.setHint("已保存，留空保持不变");
    } else if (stored && state.proxyPassword !== "") {
      proxyPasswordField.setHint("保存后将替换已保存的代理密码");
    } else if (usernameActive && proxyCredentialMissing && state.proxyPassword === "") {
      proxyPasswordField.setHint("尚未保存代理密码；留空将使用空密码");
    } else if (state.proxyPassword !== "") {
      proxyPasswordField.setHint("保存后将写入本机凭据库");
    } else {
      proxyPasswordField.setHint("无认证或空密码时可留空；密码仅保存在本机凭据库");
    }
    proxyUsernameField.setHint(
      state.proxyType === "socks5"
        ? "SOCKS5 使用 RFC 1929 用户名/密码；留空表示不认证。"
        : "HTTP 使用 Basic 认证；留空表示不认证。",
    );
    proxyPasswordTools.hidden = !stored;
    proxyPasswordClear.disabled = state.clearProxyPassword;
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

  // ---- Network tab ----
  const proxyTypeSelect = document.createElement("select");
  proxyTypeSelect.id = "s-proxy-type";
  proxyTypeSelect.className = "qs-select";
  for (const option of [
    { value: "none", label: "不使用代理" },
    { value: "http", label: "HTTP 代理" },
    { value: "socks5", label: "SOCKS5 代理" },
  ] as const) {
    const node = document.createElement("option");
    node.value = option.value;
    node.textContent = option.label;
    proxyTypeSelect.append(node);
  }
  proxyTypeSelect.value = state.proxyType;
  const proxyTypeField = createField({
    label: "代理类型",
    control: proxyTypeSelect,
    controlId: "s-proxy-type",
    full: true,
  });
  proxyTypeSelect.addEventListener("change", () => {
    state.proxyType = proxyTypeSelect.value as ProxyType;
    fieldErrors.get("proxyHost")?.setError(undefined);
    fieldErrors.get("proxyPort")?.setError(undefined);
    fieldErrors.get("proxyUsername")?.setError(undefined);
    syncProxyFields();
  });

  const proxyHostInput = textInput("s-proxy-host", state.proxyHost, "proxy.example.com");
  const proxyHostField = createField({
    label: "代理主机",
    control: proxyHostInput,
    controlId: "s-proxy-host",
    required: true,
  });
  fieldErrors.set("proxyHost", proxyHostField);
  proxyHostInput.addEventListener("input", () => {
    state.proxyHost = proxyHostInput.value;
    proxyHostField.setError(undefined);
  });

  const proxyPortInput = textInput("s-proxy-port", state.proxyPort, "3128", "number");
  proxyPortInput.min = "1";
  proxyPortInput.max = "65535";
  proxyPortInput.inputMode = "numeric";
  const proxyPortField = createField({
    label: "代理端口",
    control: proxyPortInput,
    controlId: "s-proxy-port",
    required: true,
  });
  fieldErrors.set("proxyPort", proxyPortField);
  proxyPortInput.addEventListener("input", () => {
    state.proxyPort = proxyPortInput.value;
    proxyPortField.setError(undefined);
  });

  const proxyUsernameInput = textInput(
    "s-proxy-username",
    state.proxyUsername,
    "留空表示不使用代理认证",
  );
  const proxyUsernameField = createField({
    label: "代理用户名（可选）",
    control: proxyUsernameInput,
    controlId: "s-proxy-username",
    hint: "HTTP 使用 Basic；SOCKS5 使用 RFC 1929。",
    full: true,
  });
  fieldErrors.set("proxyUsername", proxyUsernameField);
  proxyUsernameInput.addEventListener("input", () => {
    state.proxyUsername = proxyUsernameInput.value;
    proxyUsernameField.setError(undefined);
    syncProxyPasswordHint();
  });

  const proxyPasswordInput = textInput(
    "s-proxy-password",
    state.proxyPassword,
    "留空表示无密码或保持已保存密码",
    "password",
  );
  proxyPasswordInput.autocomplete = "new-password";
  const proxyPasswordVisibility = iconButton("i-eye", "显示或隐藏代理密码");
  const proxyPasswordAffix = el("div", "qs-input-affix", [
    proxyPasswordInput,
    proxyPasswordVisibility,
  ]);
  const proxyPasswordClear = el("button", "qs-btn qs-btn-ghost qs-btn-xs", ["清除"]);
  proxyPasswordClear.type = "button";
  const proxyPasswordTools = el("div", "qs-secret-tools", [proxyPasswordClear]);
  const proxyPasswordControl = el("div", "qs-secret-control", [
    proxyPasswordAffix,
    proxyPasswordTools,
  ]);
  const proxyPasswordField = createField({
    label: "代理密码（可选）",
    control: proxyPasswordControl,
    controlId: "s-proxy-password",
    full: true,
  });
  proxyPasswordVisibility.addEventListener("click", () => {
    const visible = proxyPasswordInput.type === "password";
    proxyPasswordInput.type = visible ? "text" : "password";
    proxyPasswordVisibility.replaceChildren(icon(visible ? "i-eye-off" : "i-eye"));
    proxyPasswordVisibility.setAttribute(
      "aria-label",
      visible ? "隐藏代理密码" : "显示代理密码",
    );
  });
  proxyPasswordInput.addEventListener("input", () => {
    state.proxyPassword = proxyPasswordInput.value;
    if (proxyPasswordInput.value !== "") {
      state.clearProxyPassword = false;
    }
    syncProxyPasswordHint();
  });
  proxyPasswordClear.addEventListener("click", () => {
    state.proxyPassword = "";
    state.clearProxyPassword = true;
    proxyPasswordInput.value = "";
    syncProxyPasswordHint();
  });

  const proxyFields = el("div", "qs-form-grid qs-proxy-fields", [
    proxyHostField.root,
    proxyPortField.root,
    proxyUsernameField.root,
    proxyPasswordField.root,
  ]);

  const jumpList = el("div", "qs-jump-list");
  const jumpField = createField({
    label: "跳板机链（可选）",
    control: jumpList,
    controlId: "s-jump-sessions",
    hint: "按顺序连接。每跳使用该会话自己的主机、用户、认证、代理与 keepalive；跳板会话自己的跳板链会被忽略。",
    full: true,
  });
  fieldErrors.set("jumpSessions", jumpField);
  let jumpRows: HTMLSelectElement[] = [];

  function createJumpRow(jumpId: string, index: number): HTMLElement {
    const rowNumber = index + 1;
    const select = document.createElement("select");
    select.className = "qs-select";
    select.setAttribute("aria-label", `跳板机 ${rowNumber}`);
    const empty = document.createElement("option");
    empty.value = "";
    empty.textContent = "选择跳板机会话";
    select.append(empty);
    for (const session of appStore.snapshot().sessions) {
      if (session.id === editing?.id) {
        continue;
      }
      const option = document.createElement("option");
      option.value = session.id;
      option.textContent = `${session.name} · ${session.user}@${session.host}:${session.port}`;
      select.append(option);
    }
    select.value = jumpId;
    select.addEventListener("change", () => {
      state.jumpSessions[index] = select.value;
      jumpField.setError(undefined);
      invalidateConnectionStatus();
    });
    jumpRows.push(select);

    const up = el("button", "qs-icon-btn", [icon("i-chevron-up")]);
    up.type = "button";
    up.title = "上移";
    up.disabled = index === 0;
    up.addEventListener("click", () => {
      if (index === 0) {
        return;
      }
      [state.jumpSessions[index - 1], state.jumpSessions[index]] = [
        state.jumpSessions[index],
        state.jumpSessions[index - 1],
      ];
      invalidateConnectionStatus();
      renderJumpRows();
      jumpRows[index - 1]?.focus();
    });

    const down = el("button", "qs-icon-btn", [icon("i-chevron-down")]);
    down.type = "button";
    down.title = "下移";
    down.disabled = index === state.jumpSessions.length - 1;
    down.addEventListener("click", () => {
      if (index >= state.jumpSessions.length - 1) {
        return;
      }
      [state.jumpSessions[index + 1], state.jumpSessions[index]] = [
        state.jumpSessions[index],
        state.jumpSessions[index + 1],
      ];
      invalidateConnectionStatus();
      renderJumpRows();
      jumpRows[index + 1]?.focus();
    });

    const remove = el("button", "qs-icon-btn qs-forward-remove", [icon("i-trash")]);
    remove.type = "button";
    remove.title = "删除";
    remove.setAttribute("aria-label", `删除跳板机 ${rowNumber}`);
    remove.addEventListener("click", () => {
      state.jumpSessions.splice(index, 1);
      jumpField.setError(undefined);
      invalidateConnectionStatus();
      renderJumpRows();
      addJumpButton.focus();
    });

    return el("div", "qs-jump-row", [
      el("span", "qs-jump-index", [String(rowNumber)]),
      select,
      up,
      down,
      remove,
    ]);
  }

  function renderJumpRows(): void {
    jumpRows = [];
    jumpList.replaceChildren();
    state.jumpSessions.forEach((jumpId, index) => {
      jumpList.append(createJumpRow(jumpId, index));
    });
    jumpList.hidden = state.jumpSessions.length === 0;
  }

  const addJumpButton = el("button", "qs-btn qs-btn-secondary qs-btn-sm", [
    icon("i-plus"),
    "添加跳板机",
  ]);
  addJumpButton.type = "button";
  addJumpButton.addEventListener("click", () => {
    state.jumpSessions.push("");
    jumpField.setError(undefined);
    invalidateConnectionStatus();
    renderJumpRows();
    jumpRows[jumpRows.length - 1]?.focus();
  });
  renderJumpRows();

  const oldJumpNote =
    editing?.jumpHost && editing.jumpHost.trim() !== ""
      ? inlineNote(
          "i-alert-triangle",
          `旧版跳板机配置：${editing.jumpHost}。当前不会使用，也不会自动转换。`,
        )
      : null;

  const proxyGrid = el("div", "qs-form-grid", [
    proxyTypeField.root,
    proxyFields,
  ]);
  const jumpGrid = el("div", "qs-form-grid", [
    jumpField.root,
    el("div", "qs-forward-actions", [addJumpButton]),
    ...(oldJumpNote ? [oldJumpNote] : []),
  ]);

  const keepaliveInput = textInput("s-keepalive", String(state.keepalive), "30", "number");
  keepaliveInput.min = "1";
  keepaliveInput.max = "3600";
  keepaliveInput.inputMode = "numeric";
  const keepaliveField = createField({
    label: "Keepalive（秒）",
    control: keepaliveInput,
    controlId: "s-keepalive",
    required: true,
  });
  fieldErrors.set("keepalive", keepaliveField);
  keepaliveInput.addEventListener("input", () => {
    state.keepalive = keepaliveInput.value === "" ? 0 : Number(keepaliveInput.value);
    keepaliveField.setError(undefined);
  });

  const timeoutInput = textInput("s-timeout", String(state.timeout), "10", "number");
  timeoutInput.min = "1";
  timeoutInput.max = "120";
  timeoutInput.inputMode = "numeric";
  const timeoutField = createField({
    label: "连接超时（秒）",
    control: timeoutInput,
    controlId: "s-timeout",
    required: true,
  });
  fieldErrors.set("timeout", timeoutField);
  timeoutInput.addEventListener("input", () => {
    state.timeout = timeoutInput.value === "" ? 0 : Number(timeoutInput.value);
    timeoutField.setError(undefined);
  });

  const autoReconnectInput = document.createElement("input");
  autoReconnectInput.type = "checkbox";
  autoReconnectInput.id = "s-auto-reconnect";
  autoReconnectInput.checked = state.autoReconnect;
  autoReconnectInput.addEventListener("change", () => {
    state.autoReconnect = autoReconnectInput.checked;
  });
  const autoReconnectRow = el("label", "qs-check-row", [
    autoReconnectInput,
    el("span", undefined, [
      "断线后自动重连",
      el("small", undefined, ["最多 3 次，1/2/4 秒退避"]),
    ]),
  ]);

  const maintenanceGrid = el("div", "qs-form-grid", [
    keepaliveField.root,
    timeoutField.root,
    autoReconnectRow,
  ]);

  const networkPanel = el("div", "qs-editor-panel", [
    formSection("代理", [proxyGrid]),
    formSection("跳板机", [jumpGrid]),
    formSection("连接保持", [maintenanceGrid]),
    inlineNote(
      "i-info",
      "测试连接和打开终端会使用这里的代理与跳板链；代理密码与主密码一样只保存在本机凭据库。",
    ),
  ]);
  networkPanel.id = "qs-editor-panel-network";

  // ---- Forwarding tab ----
  const forwardHead = el("div", "qs-forward-head");
  forwardHead.setAttribute("role", "row");
  for (const label of ["类型", "绑定地址", "本地端口", "远端主机", "远端端口", "启用", ""]) {
    const headCell = el("div", "qs-forward-head__cell", [label]);
    headCell.setAttribute("role", "columnheader");
    forwardHead.append(headCell);
  }

  const forwardBody = el("div", "qs-forward-body");
  forwardBody.setAttribute("role", "rowgroup");
  const forwardTable = el("div", "qs-forward-table", [forwardHead, forwardBody]);
  forwardTable.id = "s-forwards";
  forwardTable.setAttribute("role", "table");
  forwardTable.setAttribute("aria-label", "转发规则");

  const forwardScroll = el("div", "qs-forward-scroll", [forwardTable]);
  const forwardEmpty = el("div", "qs-forward-empty", [
    el("div", "qs-forward-empty__title", ["还没有转发规则"]),
    el(
      "div",
      "qs-forward-empty__desc",
      [
        "点击“添加规则”创建本地、远程或 SOCKS5 转发。连接成功后自动启动启用项；可在顶部网络弹层手动启停。",
      ],
    ),
  ]);
  const forwardField = createField({
    label: "转发规则",
    control: forwardScroll,
    controlId: "s-forwards",
    hint:
      "连接成功后自动启动启用项；修改后重新连接或手动启动生效。远程转发的“远端主机/端口”指本机目标。",
  });
  fieldErrors.set("forwards", forwardField);

  let forwardRows: ForwardRowView[] = [];

  function forwardCell(control: HTMLElement): {
    root: HTMLElement;
    setError(message?: string): void;
  } {
    const error = el("div", "qs-field-error qs-forward-cell__error");
    const root = el("div", "qs-forward-cell", [control, error]);
    root.setAttribute("role", "cell");

    function setError(message?: string): void {
      root.classList.toggle("is-invalid", Boolean(message));
      control.setAttribute("aria-invalid", String(Boolean(message)));
      error.textContent = message ?? "";
    }

    return { root, setError };
  }

  function createForwardRow(forward: ForwardFormState, index: number): ForwardRowView {
    const rowNumber = index + 1;

    const typeSelect = document.createElement("select");
    typeSelect.id = `s-forward-${index}-type`;
    typeSelect.className = "qs-select";
    typeSelect.setAttribute("aria-label", `规则 ${rowNumber} 类型`);
    for (const option of FORWARD_TYPES) {
      const node = document.createElement("option");
      node.value = option.value;
      node.textContent = option.label;
      typeSelect.append(node);
    }
    typeSelect.value = forward.type;
    const typeCell = forwardCell(typeSelect);

    const bindInput = textInput(`s-forward-${index}-bind`, forward.bind, "127.0.0.1");
    bindInput.setAttribute("aria-label", `规则 ${rowNumber} 绑定地址`);
    const bindCell = forwardCell(bindInput);
    const bindWarning = el("div", "qs-forward-warning");
    bindWarning.hidden = true;
    bindCell.root.insertBefore(bindWarning, bindCell.root.lastElementChild);
    bindInput.addEventListener("input", () => {
      forward.bind = bindInput.value;
      bindCell.setError(undefined);
      forwardField.setError(undefined);
      syncBindWarning();
    });
    function syncBindWarning(): void {
      const message = forwardBindWarning(forward.type, bindInput.value);
      bindWarning.textContent = message ?? "";
      bindWarning.hidden = message === null;
    }

    const localPortInput = textInput(
      `s-forward-${index}-local-port`,
      forward.localPort,
      "8080",
      "number",
    );
    localPortInput.min = "1";
    localPortInput.max = "65535";
    localPortInput.inputMode = "numeric";
    localPortInput.setAttribute("aria-label", `规则 ${rowNumber} 本地端口`);
    const localPortCell = forwardCell(localPortInput);
    localPortInput.addEventListener("input", () => {
      forward.localPort = localPortInput.value;
      localPortCell.setError(undefined);
      forwardField.setError(undefined);
    });

    const remoteHostInput = textInput(
      `s-forward-${index}-remote-host`,
      forward.remoteHost,
      "db.internal",
    );
    remoteHostInput.setAttribute("aria-label", `规则 ${rowNumber} 远端主机`);
    const remoteHostCell = forwardCell(remoteHostInput);
    remoteHostInput.addEventListener("input", () => {
      forward.remoteHost = remoteHostInput.value;
      remoteHostCell.setError(undefined);
      forwardField.setError(undefined);
    });

    const remotePortInput = textInput(
      `s-forward-${index}-remote-port`,
      forward.remotePort,
      "3306",
      "number",
    );
    remotePortInput.min = "1";
    remotePortInput.max = "65535";
    remotePortInput.inputMode = "numeric";
    remotePortInput.setAttribute("aria-label", `规则 ${rowNumber} 远端端口`);
    const remotePortCell = forwardCell(remotePortInput);
    remotePortInput.addEventListener("input", () => {
      forward.remotePort = remotePortInput.value;
      remotePortCell.setError(undefined);
      forwardField.setError(undefined);
    });

    const enabledInput = document.createElement("input");
    enabledInput.type = "checkbox";
    enabledInput.id = `s-forward-${index}-enabled`;
    enabledInput.checked = forward.enabled;
    enabledInput.setAttribute("aria-label", `规则 ${rowNumber} 启用`);
    enabledInput.addEventListener("change", () => {
      forward.enabled = enabledInput.checked;
      forwardField.setError(undefined);
    });
    const enabledCell = el("div", "qs-forward-cell qs-forward-cell--center", [enabledInput]);
    enabledCell.setAttribute("role", "cell");

    const removeButton = el("button", "qs-icon-btn qs-forward-remove", [icon("i-trash")]);
    removeButton.type = "button";
    removeButton.title = "删除规则";
    removeButton.setAttribute("aria-label", `删除规则 ${rowNumber}`);
    removeButton.addEventListener("click", () => {
      const current = state.forwards.indexOf(forward);
      if (current === -1) {
        return;
      }
      state.forwards.splice(current, 1);
      forwardField.setError(undefined);
      renderForwardRows();
      addForwardButton.focus();
    });
    const actionsCell = el("div", "qs-forward-cell qs-forward-cell--actions", [removeButton]);
    actionsCell.setAttribute("role", "cell");

    function syncRemoteFields(): void {
      const socks5 = forward.type === "socks5";
      remoteHostInput.disabled = socks5;
      remotePortInput.disabled = socks5;
      remoteHostInput.placeholder = socks5 ? "—" : "db.internal";
      remotePortInput.placeholder = socks5 ? "—" : "3306";
      if (socks5) {
        remoteHostCell.setError(undefined);
        remotePortCell.setError(undefined);
      }
      syncBindWarning();
    }
    typeSelect.addEventListener("change", () => {
      forward.type = typeSelect.value as ForwardType;
      syncRemoteFields();
      forwardField.setError(undefined);
    });
    syncRemoteFields();

    const root = el("div", "qs-forward-row", [
      typeCell.root,
      bindCell.root,
      localPortCell.root,
      remoteHostCell.root,
      remotePortCell.root,
      enabledCell,
      actionsCell,
    ]);
    root.setAttribute("role", "row");

    return {
      root,
      setErrors(errors: ForwardRowErrors): void {
        bindCell.setError(errors.bind);
        localPortCell.setError(errors.localPort);
        remoteHostCell.setError(errors.remoteHost);
        remotePortCell.setError(errors.remotePort);
      },
      firstInvalidControl(): HTMLElement | null {
        return (
          [bindInput, localPortInput, remoteHostInput, remotePortInput].find(
            (input) => input.getAttribute("aria-invalid") === "true",
          ) ?? null
        );
      },
      focusLocalPort(): void {
        localPortInput.focus();
      },
    };
  }

  const addForwardButton = el("button", "qs-btn qs-btn-secondary qs-btn-sm", [
    icon("i-plus"),
    "添加规则",
  ]);
  addForwardButton.type = "button";
  addForwardButton.addEventListener("click", () => {
    state.forwards.push({
      type: "local",
      bind: "127.0.0.1",
      localPort: "",
      remoteHost: "",
      remotePort: "",
      enabled: true,
    });
    forwardField.setError(undefined);
    renderForwardRows();
    forwardRows[forwardRows.length - 1]?.focusLocalPort();
  });

  function renderForwardRows(): void {
    forwardRows = [];
    forwardBody.replaceChildren();
    state.forwards.forEach((forward, index) => {
      const row = createForwardRow(forward, index);
      forwardRows.push(row);
      forwardBody.append(row.root);
    });
    const empty = state.forwards.length === 0;
    forwardScroll.hidden = empty;
    forwardEmpty.hidden = !empty;
    if (empty) {
      forwardField.setError(undefined);
    }
  }

  function applyForwardErrors(): HTMLElement | null {
    let first: HTMLElement | null = null;
    state.forwards.forEach((forward, index) => {
      const row = forwardRows[index];
      if (!row) {
        return;
      }
      row.setErrors(validateForwardRow(forward));
      if (!first) {
        first = row.firstInvalidControl();
      }
    });
    return first;
  }

  function clearForwardRowErrors(): void {
    for (const row of forwardRows) {
      row.setErrors({});
    }
  }

  renderForwardRows();

  const forwardingPanel = el("div", "qs-editor-panel", [
    formSection("规则", [
      forwardField.root,
      forwardEmpty,
      el("div", "qs-forward-actions", [addForwardButton]),
    ]),
  ]);
  forwardingPanel.id = "qs-editor-panel-forwarding";

  // ---- Terminal tab ----
  const defaultPathInput = textInput("s-default-path", state.defaultPath, "/home/deploy");
  const defaultPathField = createField({
    label: "默认路径",
    control: defaultPathInput,
    controlId: "s-default-path",
    hint: "留空则使用账号自身的主目录。",
    full: true,
  });
  defaultPathInput.addEventListener("input", () => {
    state.defaultPath = defaultPathInput.value;
  });

  const startCommandInput = textInput("s-start-command", state.startCommand, "tmux new -A -s main");
  const startCommandField = createField({
    label: "登录后执行命令",
    control: startCommandInput,
    controlId: "s-start-command",
    hint: "连接成功后在交互终端中执行，可留空。",
    full: true,
  });
  startCommandInput.addEventListener("input", () => {
    state.startCommand = startCommandInput.value;
  });

  const logEnabledInput = document.createElement("input");
  logEnabledInput.type = "checkbox";
  logEnabledInput.id = "s-log-enabled";
  logEnabledInput.checked = state.logEnabled;
  logEnabledInput.addEventListener("change", () => {
    state.logEnabled = logEnabledInput.checked;
  });
  const logEnabledRow = el("label", "qs-check-row", [
    logEnabledInput,
    el("span", undefined, [
      "启用会话日志",
      el("small", undefined, [
        "连接成功后自动记录终端输出；可在会话日志弹框暂停或继续",
      ]),
    ]),
  ]);

  const terminalGrid = el("div", "qs-form-grid", [
    defaultPathField.root,
    startCommandField.root,
    logEnabledRow,
  ]);

  const terminalPanel = el("div", "qs-editor-panel", [
    formSection("终端", [terminalGrid]),
    inlineNote(
      "i-terminal",
      "连接后可按会话设置自动记录终端输出；日志仅保存在本机应用数据目录。",
    ),
  ]);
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
  let testing = false;
  const testGeneration = new RequestGeneration();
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
      testGeneration.invalidate();
      // Drop secrets from memory as soon as the editor is gone.
      state.password = "";
      state.passphrase = "";
      state.proxyPassword = "";
    },
  });

  cancelButton.addEventListener("click", () => dialog.close());

  function selectTab(tab: SessionFormTab): void {
    const changed = state.tab !== tab;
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
    if (changed) {
      invalidateConnectionStatus();
    }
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

  function syncProxyFields(): void {
    proxyFields.hidden = state.proxyType === "none";
    syncProxyPasswordHint();
  }

  function syncSecretHints(): void {
    updatePasswordHint();
    updatePassphraseHint();
    syncProxyPasswordHint();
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
      invalidateConnectionStatus();
      syncAuthPanels();
      syncSecretHints();
    });
    return button;
  }

  function setStatus(message?: string, kind: "error" | "success" = "error"): void {
    status.hidden = !message;
    status.textContent = message ?? "";
    status.classList.toggle("is-success", Boolean(message) && kind === "success");
  }

  /**
   * Called whenever a connection-relevant input or tab changes. It invalidates
   * any in-flight test so its late result is ignored, and clears a previous
   * result only when no request is still running.
   */
  function invalidateConnectionStatus(): void {
    testGeneration.invalidate();
    if (!testing) {
      setStatus(undefined);
    }
  }

  function clearFieldErrors(): void {
    for (const field of fieldErrors.values()) {
      field.setError(undefined);
    }
  }

  function showFieldErrors(errors: FormErrors): void {
    clearFieldErrors();
    clearForwardRowErrors();
    for (const [field, handle] of fieldErrors) {
      handle.setError(errors[field]);
    }

    const forwardTarget = errors.forwards === undefined ? null : applyForwardErrors();
    const owner =
      TAB_ERROR_FIELDS.find(({ fields }) =>
        fields.some((field) => errors[field] !== undefined),
      ) ?? TAB_ERROR_FIELDS[0];
    selectTab(owner.tab);

    if (owner.tab === "forwarding") {
      const target = forwardTarget ?? addForwardButton;
      target.scrollIntoView({ block: "center" });
      target.focus();
      return;
    }

    const first = owner.fields.find((field) => errors[field] !== undefined);
    if (!first) {
      return;
    }
    const handle = fieldErrors.get(first);
    const control = handle?.root.querySelector<HTMLElement>("input, select, textarea");
    handle?.root.scrollIntoView({ block: "center" });
    control?.focus();
  }

  function setTesting(busy: boolean): void {
    testing = busy;
    testButton.disabled = busy || saving;
    saveButton.disabled = busy || saving;
    testButton.title = busy ? "正在测试连接" : "";
    saveButton.title = busy ? "正在测试连接，请稍候" : "";
    testButton.replaceChildren(
      icon(busy ? "i-refresh" : "i-activity"),
      busy ? "测试中…" : "测试连接",
    );
  }

  async function testConnection(): Promise<void> {
    if (testing || saving) {
      return;
    }
    setStatus(undefined);
    const errors = validateTestConnection(state, formMode);
    if (Object.keys(errors).length > 0) {
      showFieldErrors(errors);
      return;
    }

    const currentRun = testGeneration.begin();
    setTesting(true);
    try {
      const result = await runConnectionTest(
        toTestConnectionRequest(state, editing?.id),
        {
          test: (request) => api.testConnection(request),
          confirmHostKey: (info) => confirmUnknownHostKey(info, saveButton),
        },
      );
      if (!isOpen || !testGeneration.accepts(currentRun)) {
        return;
      }
      setStatus(
        `测试连接成功（${result.latencyMs} ms）。`,
        "success",
      );
      showToast(
        "success",
        `测试连接成功（${result.latencyMs} ms）`,
        "连接与认证可用",
      );
      if (editing) {
        void appStore.refreshSessions().catch(() => undefined);
      }
    } catch (error) {
      if (!isOpen || !testGeneration.accepts(currentRun)) {
        return;
      }
      setStatus(toIpcError(error).message);
    } finally {
      // Always leave the testing state once this request settles. A newer test
      // cannot have started while `testing` is true, so only stale results are
      // discarded above.
      if (isOpen) {
        setTesting(false);
      }
    }
  }

  async function save(): Promise<void> {
    if (saving || testing) {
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
    testButton.disabled = true;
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
        testButton.disabled = testing;
        saveLabel.textContent = "保存";
        dialog.setBeforeClose(null);
      }
    }
  }

  testButton.addEventListener("click", () => {
    void testConnection();
  });

  saveButton.addEventListener("click", () => {
    void save();
  });

  // Every input that feeds `TestConnectionRequest` invalidates a previous
  // result. Tab changes and auth switches are handled in their own handlers.
  for (const control of [
    hostInput,
    portInput,
    userInput,
    passwordInput,
    keyPathInput,
    passphraseInput,
    proxyHostInput,
    proxyPortInput,
    proxyUsernameInput,
    proxyPasswordInput,
    timeoutInput,
  ]) {
    control.addEventListener("input", invalidateConnectionStatus);
  }
  proxyTypeSelect.addEventListener("change", invalidateConnectionStatus);
  passwordClear.addEventListener("click", invalidateConnectionStatus);
  passphraseClear.addEventListener("click", invalidateConnectionStatus);
  proxyPasswordClear.addEventListener("click", invalidateConnectionStatus);

  syncAuthPanels();
  syncProxyFields();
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
