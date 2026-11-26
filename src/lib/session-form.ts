/**
 * Session editor form state and validation.
 *
 * Pure functions only: no DOM and no IPC. The editor keeps free-form port
 * inputs as strings while the user types, and `toSessionFormDto` parses them
 * into the `SessionForm` DTO right before saving. Secrets live only in this in-memory
 * state and are never persisted by the frontend; blank secrets are omitted so
 * the backend keeps whatever is already stored.
 */

import type {
  AuthType,
  CredentialState,
  ForwardForm,
  ForwardType,
  ProxyType,
  Session,
  SessionForm,
  TestConnectionRequest,
} from "../ipc/types";

export type SessionFormMode = "create" | "update";
export type SessionFormTab = "basic" | "network" | "forwarding" | "terminal";

/** Editable forwarding rule; ports stay strings while the user types. */
export interface ForwardFormState {
  type: ForwardType;
  bind: string;
  localPort: string;
  remoteHost: string;
  remotePort: string;
  enabled: boolean;
}

/** Per-input validation messages for one forwarding row. */
export interface ForwardRowErrors {
  bind?: string;
  localPort?: string;
  remoteHost?: string;
  remotePort?: string;
}

export interface SessionFormState {
  tab: SessionFormTab;
  name: string;
  folderId: string | null;
  tags: string[];
  host: string;
  /** Kept as a string so partially typed values stay visible. */
  port: string;
  user: string;
  note: string;
  authType: AuthType;
  /** New secret typed by the user; never logged or persisted here. */
  password: string;
  keyPath: string;
  /** New key passphrase typed by the user; never logged or persisted here. */
  passphrase: string;
  clearPassword: boolean;
  clearPassphrase: boolean;
  /** Whether the backend already holds the credential, for edit hints. */
  credentialState: CredentialState;
  /** Auth type of the session being edited; null for new sessions. */
  savedAuthType: AuthType | null;
  color: string;
  favorite: boolean;
  proxyType: ProxyType;
  proxyHost: string;
  proxyPort: string;
  jumpHost: string;
  keepalive: number;
  timeout: number;
  autoReconnect: boolean;
  defaultPath: string;
  startCommand: string;
  logEnabled: boolean;
  forwards: ForwardFormState[];
}

export type SessionFormField =
  | "name"
  | "host"
  | "port"
  | "user"
  | "password"
  | "keyPath"
  | "proxyHost"
  | "proxyPort"
  | "jumpHost"
  | "keepalive"
  | "timeout"
  | "forwards";

export type FormErrors = Partial<Record<SessionFormField, string>>;

const PORT_ERROR = "端口必须在 1–65535 之间";
const PROXY_PORT_ERROR = "代理端口必须在 1–65535 之间";
const LOCAL_PORT_ERROR = "本地端口必须在 1–65535 之间";
const REMOTE_PORT_ERROR = "远端端口必须在 1–65535 之间";
const JUMP_HOST_ERROR = "跳板机格式应为 user@host[:port]";
const KEEPALIVE_ERROR = "Keepalive 必须在 1–3600 秒之间";
const TIMEOUT_ERROR = "超时必须在 1–120 秒之间";

const DEFAULTS: SessionFormState = {
  tab: "basic",
  name: "",
  folderId: null,
  tags: [],
  host: "",
  port: "22",
  user: "",
  note: "",
  authType: "password",
  password: "",
  keyPath: "",
  passphrase: "",
  clearPassword: false,
  clearPassphrase: false,
  credentialState: "missing",
  savedAuthType: null,
  color: "blue",
  favorite: false,
  proxyType: "none",
  proxyHost: "",
  proxyPort: "",
  jumpHost: "",
  keepalive: 30,
  timeout: 10,
  autoReconnect: true,
  defaultPath: "",
  startCommand: "",
  logEnabled: false,
  forwards: [],
};

function copyForwards(forwards: readonly ForwardFormState[]): ForwardFormState[] {
  return forwards.map((forward) => ({ ...forward }));
}

/** Returns a complete form state, merged with any caller-provided defaults. */
export function createFormDefaults(partial: Partial<SessionFormState> = {}): SessionFormState {
  return {
    ...DEFAULTS,
    ...partial,
    tags: partial.tags ? [...partial.tags] : [],
    forwards: copyForwards(partial.forwards ?? []),
  };
}

/** Copies an existing session into editable state, preserving non-basic tabs. */
export function formStateFromSession(session: Session): SessionFormState {
  return createFormDefaults({
    name: session.name,
    folderId: session.folderId,
    tags: [...session.tags],
    host: session.host,
    port: String(session.port),
    user: session.user,
    note: session.note ?? "",
    authType: session.authType,
    keyPath: session.keyPath ?? "",
    credentialState: session.credentialState,
    savedAuthType: session.authType,
    color: session.color,
    favorite: session.favorite,
    proxyType: session.proxyType,
    proxyHost: session.proxyHost ?? "",
    proxyPort: session.proxyPort === null ? "" : String(session.proxyPort),
    jumpHost: session.jumpHost ?? "",
    keepalive: session.keepalive,
    timeout: session.timeout,
    autoReconnect: session.autoReconnect,
    defaultPath: session.defaultPath ?? "",
    startCommand: session.startCommand ?? "",
    logEnabled: session.logEnabled,
    forwards: session.forwards.map(({ type, bind, localPort, remoteHost, remotePort, enabled }) => ({
      type,
      bind,
      localPort: String(localPort),
      remoteHost: remoteHost ?? "",
      remotePort: remotePort === null ? "" : String(remotePort),
      enabled,
    })),
  });
}

function parsePort(value: string): number | null {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const port = Number(trimmed);
  return port >= 1 && port <= 65535 ? port : null;
}

function requiresPassword(state: SessionFormState, mode: SessionFormMode): boolean {
  if (state.authType !== "password") {
    return false;
  }
  if (mode === "create") {
    return true;
  }
  // Editing keeps the stored password unless the credential is gone or the
  // user explicitly asked to clear it. A session saved with key auth has no
  // stored password, so switching to password auth requires a new one.
  // `unavailable` means we could not read the vault, not that no password is
  // saved: allow a blank save and let the backend preserve it or report a
  // credential failure.
  const mayHaveStoredPassword =
    state.savedAuthType !== "key" &&
    (state.credentialState === "present" || state.credentialState === "unavailable");
  return !mayHaveStoredPassword || state.clearPassword;
}

const JUMP_HOST_PATTERN = /^[^@\s]+@(?:\[[0-9a-fA-F:.]+\]|[^\s:@]+)(?::(\d+))?$/;

function isValidJumpHost(value: string): boolean {
  const match = JUMP_HOST_PATTERN.exec(value.trim());
  if (!match) {
    return false;
  }
  if (match[1] === undefined) {
    return true;
  }
  const port = Number(match[1]);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/** Validates proxy, jump host and connection-maintenance settings. */
export function validateNetwork(state: SessionFormState): FormErrors {
  const errors: FormErrors = {};

  if (state.proxyType !== "none") {
    if (!state.proxyHost.trim()) {
      errors.proxyHost = "请输入代理主机";
    }
    if (state.proxyPort.trim() === "") {
      errors.proxyPort = "请输入代理端口";
    } else if (parsePort(state.proxyPort) === null) {
      errors.proxyPort = PROXY_PORT_ERROR;
    }
  }

  if (state.jumpHost.trim() !== "" && !isValidJumpHost(state.jumpHost)) {
    errors.jumpHost = JUMP_HOST_ERROR;
  }

  if (!Number.isInteger(state.keepalive) || state.keepalive < 1 || state.keepalive > 3600) {
    errors.keepalive = KEEPALIVE_ERROR;
  }
  if (!Number.isInteger(state.timeout) || state.timeout < 1 || state.timeout > 120) {
    errors.timeout = TIMEOUT_ERROR;
  }

  return errors;
}

/** Validates one forwarding row, returning messages keyed by local input. */
export function validateForwardRow(state: ForwardFormState): ForwardRowErrors {
  const errors: ForwardRowErrors = {};

  if (!state.bind.trim()) {
    errors.bind = "请输入绑定地址";
  }
  if (state.localPort.trim() === "") {
    errors.localPort = "请输入本地端口";
  } else if (parsePort(state.localPort) === null) {
    errors.localPort = LOCAL_PORT_ERROR;
  }

  if (state.type !== "socks5") {
    if (!state.remoteHost.trim()) {
      errors.remoteHost = "请输入远端主机";
    }
    if (state.remotePort.trim() === "") {
      errors.remotePort = "请输入远端端口";
    } else if (parsePort(state.remotePort) === null) {
      errors.remotePort = REMOTE_PORT_ERROR;
    }
  }

  return errors;
}

function firstForwardError(errors: ForwardRowErrors): string | undefined {
  return errors.bind ?? errors.localPort ?? errors.remoteHost ?? errors.remotePort;
}

/** Validates every forwarding rule and returns one aggregate message. */
export function validateForwards(state: SessionFormState): FormErrors {
  for (const [index, forward] of state.forwards.entries()) {
    const message = firstForwardError(validateForwardRow(forward));
    if (message) {
      return { forwards: `规则 ${index + 1}：${message}` };
    }
  }
  return {};
}

/** Validates the form; returns an empty object when everything is acceptable. */
export function validateSessionForm(
  state: SessionFormState,
  mode: SessionFormMode,
): FormErrors {
  const errors: FormErrors = {};

  if (!state.name.trim()) {
    errors.name = "请输入会话名称";
  }
  if (!state.host.trim()) {
    errors.host = "请输入主机地址";
  }
  if (!state.user.trim()) {
    errors.user = "请输入用户名";
  }
  if (parsePort(state.port) === null) {
    errors.port = PORT_ERROR;
  }

  if (requiresPassword(state, mode) && state.password === "") {
    errors.password = "请输入密码";
  }

  if (state.authType === "key" && !state.keyPath.trim()) {
    errors.keyPath = "请选择或输入私钥路径";
  }

  Object.assign(errors, validateNetwork(state), validateForwards(state));

  return errors;
}

/**
 * Validates only the fields needed by a connection test. Save-only requirements
 * (session name, forwarding rules) are intentionally skipped, while unsupported
 * proxy/jump-host settings are left for the backend to reject explicitly.
 */
export function validateTestConnection(
  state: SessionFormState,
  mode: SessionFormMode,
): FormErrors {
  const errors: FormErrors = {};

  if (!state.host.trim()) {
    errors.host = "请输入主机地址";
  }
  if (parsePort(state.port) === null) {
    errors.port = PORT_ERROR;
  }
  if (!state.user.trim()) {
    errors.user = "请输入用户名";
  }
  if (requiresPassword(state, mode) && state.password === "") {
    errors.password = "请输入密码";
  }
  if (state.authType === "key" && !state.keyPath.trim()) {
    errors.keyPath = "请选择或输入私钥路径";
  }
  if (!Number.isInteger(state.timeout) || state.timeout < 1 || state.timeout > 120) {
    errors.timeout = TIMEOUT_ERROR;
  }

  return errors;
}

/**
 * Builds a `test_connection` request from the editor form. Blank secrets are
 * omitted so an edited session falls back to its stored credential; `sessionId`
 * is present only in edit mode. `trustNewHost` always starts false.
 */
export function toTestConnectionRequest(
  state: SessionFormState,
  sessionId?: string,
): TestConnectionRequest {
  const request: TestConnectionRequest = {
    host: state.host.trim(),
    port: parsePort(state.port) ?? Number(state.port),
    user: state.user.trim(),
    authType: state.authType,
    trustNewHost: false,
    timeoutSeconds: state.timeout,
    proxyType: state.proxyType,
  };

  if (sessionId) {
    request.sessionId = sessionId;
  }
  if (state.authType === "key") {
    const keyPath = optionalText(state.keyPath);
    if (keyPath) {
      request.keyPath = keyPath;
    }
    if (state.passphrase !== "") {
      request.passphrase = state.passphrase;
    }
  } else if (state.password !== "") {
    request.password = state.password;
  }
  const jumpHost = optionalText(state.jumpHost);
  if (jumpHost) {
    request.jumpHost = jumpHost;
  }

  return request;
}

function optionalText(value: string): string | null {
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function parseOptionalPort(value: string): number | null {
  const trimmed = value.trim();
  if (trimmed === "") {
    return null;
  }
  const port = Number(trimmed);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

/** Parses an editable forwarding row into the DTO sent to the backend. */
export function toForwardDto(state: ForwardFormState): ForwardForm {
  const socks5 = state.type === "socks5";
  return {
    type: state.type,
    bind: state.bind.trim(),
    localPort: parsePort(state.localPort) ?? 0,
    remoteHost: socks5 ? null : optionalText(state.remoteHost),
    remotePort: socks5 ? null : parseOptionalPort(state.remotePort),
    enabled: state.enabled,
  };
}

/** Builds the DTO submitted to `create_session` / `update_session`. */
export function toSessionFormDto(state: SessionFormState): SessionForm {
  // Never send the secret belonging to the inactive auth mode: a stale value
  // typed before switching methods must not reach the backend.
  const password =
    state.authType === "password" && state.password !== "" ? state.password : undefined;
  const passphrase =
    state.authType === "key" && state.passphrase !== "" ? state.passphrase : undefined;

  return {
    name: state.name.trim(),
    folderId: state.folderId === "" ? null : state.folderId,
    host: state.host.trim(),
    port: parsePort(state.port) ?? Number(state.port),
    user: state.user.trim(),
    authType: state.authType,
    keyPath: state.authType === "key" ? optionalText(state.keyPath) : null,
    proxyType: state.proxyType,
    proxyHost: optionalText(state.proxyHost),
    proxyPort: parseOptionalPort(state.proxyPort),
    jumpHost: optionalText(state.jumpHost),
    keepalive: state.keepalive,
    timeout: state.timeout,
    autoReconnect: state.autoReconnect,
    defaultPath: optionalText(state.defaultPath),
    startCommand: optionalText(state.startCommand),
    logEnabled: state.logEnabled,
    tags: state.tags.map((tag) => tag.trim()).filter((tag) => tag !== ""),
    note: optionalText(state.note),
    color: state.color,
    favorite: state.favorite,
    forwards: state.forwards.map(toForwardDto),
    ...(password !== undefined ? { password } : {}),
    ...(passphrase !== undefined ? { passphrase } : {}),
    clearPassword:
      state.authType === "password" && state.clearPassword && password === undefined,
    clearPassphrase:
      state.authType === "key" && state.clearPassphrase && passphrase === undefined,
  };
}
