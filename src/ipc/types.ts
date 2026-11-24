/**
 * IPC DTO types mirroring the Rust camelCase DTOs in `src-tauri/src/dto.rs`
 * and `crates/quickshell-store/src/models.rs`.
 *
 * Field names match the serde output exactly: structs are camelCase, closed
 * enums (`authType`, `proxyType`, `type`, `theme`, `accent`, `density`,
 * `terminalCursor`) are lowercase, and `credentialState` is snake_case.
 */

import type { AppearanceSettings } from "../lib/theme";

export type AuthType = "password" | "key";
export type ProxyType = "none" | "http" | "socks5";
export type ForwardType = "local" | "remote" | "socks5";
export type CursorStyle = "block" | "bar" | "underline";

/** present | missing | not_required | unavailable — never the secret itself. */
export type CredentialState = "present" | "missing" | "not_required" | "unavailable";

export interface Folder {
  id: string;
  name: string;
  parentId: string | null;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export interface Forward {
  id: string;
  type: ForwardType;
  bind: string;
  localPort: number;
  remoteHost: string | null;
  remotePort: number | null;
  enabled: boolean;
}

/** A forwarding rule submitted by the frontend (no id). */
export interface ForwardForm {
  type: ForwardType;
  bind: string;
  localPort: number;
  remoteHost: string | null;
  remotePort: number | null;
  enabled: boolean;
}

export interface Session {
  id: string;
  name: string;
  folderId: string | null;
  host: string;
  port: number;
  user: string;
  authType: AuthType;
  keyPath: string | null;
  proxyType: ProxyType;
  proxyHost: string | null;
  proxyPort: number | null;
  jumpHost: string | null;
  keepalive: number;
  timeout: number;
  autoReconnect: boolean;
  defaultPath: string | null;
  startCommand: string | null;
  logEnabled: boolean;
  tags: string[];
  note: string | null;
  color: string;
  favorite: boolean;
  lastConnectedAt: string | null;
  createdAt: string;
  updatedAt: string;
  forwards: Forward[];
  credentialState: CredentialState;
}

/**
 * A session submitted for create/update. Carries optional secret fields, so
 * callers must never log it. Matches `SessionFormDto`.
 */
export interface SessionForm {
  name: string;
  folderId: string | null;
  host: string;
  port: number;
  user: string;
  authType: AuthType;
  keyPath: string | null;
  proxyType: ProxyType;
  proxyHost: string | null;
  proxyPort: number | null;
  jumpHost: string | null;
  keepalive: number;
  timeout: number;
  autoReconnect: boolean;
  defaultPath: string | null;
  startCommand: string | null;
  logEnabled: boolean;
  tags: string[];
  note: string | null;
  color: string;
  favorite: boolean;
  forwards: ForwardForm[];
  password?: string;
  passphrase?: string;
  clearPassword: boolean;
  clearPassphrase: boolean;
}

/** Global application settings; extends the appearance fields with terminal. */
export interface AppSettings extends AppearanceSettings {
  terminalFont: string;
  terminalFontSize: number;
  terminalLineHeight: number;
  terminalCursor: CursorStyle;
  terminalCursorBlink: boolean;
  scrollback: number;
  confirmClose: boolean;
}

export interface AppInfo {
  version: string;
  appDataDir: string;
}

export interface TestConnectionRequest {
  sessionId?: string;
  host: string;
  port: number;
  user: string;
  authType: AuthType;
  keyPath?: string;
  password?: string;
  passphrase?: string;
  trustNewHost: boolean;
  timeoutSeconds: number;
  proxyType: ProxyType;
  jumpHost?: string;
}

export interface TestConnectionResult {
  ok: boolean;
  latencyMs: number;
  host: string;
  port: number;
}

/** Reason reported by the backend when a PTY session ends (design §7.5). */
export type TerminalCloseCause = "user" | "remote_exit" | "network" | "unknown";

/**
 * Events streamed on `connect_session`'s JSON channel. `error` is reserved for
 * later milestones; M2 reports terminal failures as `closed`.
 */
export type TerminalEvent =
  | { type: "connected"; payload: { cols: number; rows: number } }
  | {
      type: "closed";
      payload: {
        cause: TerminalCloseCause;
        exitStatus?: number | null;
        reason?: string | null;
      };
    }
  | { type: "error"; payload: { message: string } };

/** Request passed to `connect_session`; never carries secrets. */
export interface ConnectSessionRequest {
  sessionId: string;
  cols: number;
  rows: number;
  trustNewHost: boolean;
}

/** Result of a successful `connect_session` (camelCase serde output). */
export interface ConnectSessionResult {
  terminalId: string;
  sessionId: string;
  title: string;
  cols: number;
  rows: number;
}

/** `details` payload attached to an `unknown_host_key` error. */
export interface UnknownHostKeyDetails {
  host: string;
  port: number;
  fingerprint: string;
}

/** The `{ code, message, details }` error shape serialized by the Rust layer. */
export interface CommandError {
  code: string;
  message: string;
  details?: unknown;
}
