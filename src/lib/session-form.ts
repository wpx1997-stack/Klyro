/**
 * Session editor form state and validation.
 *
 * Pure functions only: no DOM and no IPC. The editor keeps all numeric inputs
 * as strings while the user types, and `toSessionFormDto` parses them into the
 * `SessionForm` DTO right before saving. Secrets live only in this in-memory
 * state and are never persisted by the frontend; blank secrets are omitted so
 * the backend keeps whatever is already stored.
 */

import type {
  AuthType,
  CredentialState,
  ForwardForm,
  ProxyType,
  Session,
  SessionForm,
} from "../ipc/types";

export type SessionFormMode = "create" | "update";
export type SessionFormTab = "basic" | "network" | "forwarding" | "terminal";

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
  forwards: ForwardForm[];
}

export type SessionFormField =
  | "name"
  | "host"
  | "port"
  | "user"
  | "password"
  | "keyPath";

export type FormErrors = Partial<Record<SessionFormField, string>>;

const PORT_ERROR = "端口必须在 1–65535 之间";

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
  logEnabled: true,
  forwards: [],
};

function copyForwards(forwards: readonly ForwardForm[]): ForwardForm[] {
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
      localPort,
      remoteHost,
      remotePort,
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
  const hasStoredPassword = state.credentialState === "present" && state.savedAuthType !== "key";
  return !hasStoredPassword || state.clearPassword;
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

  return errors;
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

/** Builds the DTO submitted to `create_session` / `update_session`. */
export function toSessionFormDto(state: SessionFormState): SessionForm {
  const password = state.password === "" ? undefined : state.password;
  const passphrase = state.passphrase === "" ? undefined : state.passphrase;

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
    forwards: copyForwards(state.forwards),
    ...(password !== undefined ? { password } : {}),
    ...(passphrase !== undefined ? { passphrase } : {}),
    clearPassword: state.clearPassword && password === undefined,
    clearPassphrase: state.clearPassphrase && passphrase === undefined,
  };
}
