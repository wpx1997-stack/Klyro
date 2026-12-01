/**
 * IPC DTO types mirroring the Rust camelCase DTOs in `src-tauri/src/dto.rs`
 * and `crates/klyro-store/src/models.rs`.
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

/** A saved single-line command snippet. */
export interface Snippet {
  id: string;
  name: string;
  command: string;
  category: string;
  description: string;
  lastUsedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** A snippet submitted for create/update. */
export interface SnippetForm {
  name: string;
  command: string;
  category: string;
  description: string;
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

export type ForwardRuntimeState =
  | "offline"
  | "stopped"
  | "starting"
  | "running"
  | "stopping"
  | "error";

/** One forwarding rule's runtime status in the network popover. */
export interface ForwardRuntime {
  id: string;
  type: ForwardType;
  bind: string;
  localPort: number;
  remoteHost: string | null;
  remotePort: number | null;
  enabled: boolean;
  state: ForwardRuntimeState;
  message: string | null;
}

/** A live session and all of its forwarding rules. */
export interface NetworkSession {
  sessionId: string;
  sessionName: string;
  connected: boolean;
  forwards: ForwardRuntime[];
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
  proxyUsername: string | null;
  jumpHost: string | null;
  jumpSessions: string[];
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
  proxyCredentialState: CredentialState;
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
  proxyUsername: string | null;
  jumpHost: string | null;
  jumpSessions: string[];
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
  proxyPassword?: string;
  clearPassword: boolean;
  clearPassphrase: boolean;
  clearProxyPassword: boolean;
}

export type AgentPreset = "openai" | "deepseek" | "dashscope" | "moonshot" | "custom";
export type AgentMode = "auto" | "plan" | "flow";

export interface AgentProfile {
  id: string;
  name: string;
  preset: AgentPreset;
  baseUrl: string;
  model: string;
}

export interface AgentSettings {
  enabled: boolean;
  activeProfileId: string;
  profiles: AgentProfile[];
  defaultMode: AgentMode;
  maxSteps: number;
  readTimeoutSeconds: number;
  writeTimeoutSeconds: number;
  maxOutputKb: number;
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
  /** Ask before pasting multiline/control/large clipboard text. */
  confirmRiskyPaste: boolean;
  /** Shortcut overrides keyed by action id; missing entries use defaults. */
  shortcuts: Record<string, string>;
  agent: AgentSettings;
}

export interface AppInfo {
  version: string;
  appDataDir: string;
  appLogDir: string;
}

export interface TrustedHostKey {
  host: string;
  port: number;
  fingerprint: string;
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
  timeoutSeconds: number;
  proxyType: ProxyType;
  proxyHost?: string;
  proxyPort?: number;
  proxyUsername?: string;
  proxyPassword?: string;
  jumpSessions: string[];
  trustedHosts: TrustedHostKey[];
}

export interface TestConnectionResult {
  ok: boolean;
  latencyMs: number;
  host: string;
  port: number;
}

export type AgentTestKind =
  | "ok"
  | "auth"
  | "not_found"
  | "rate_limit"
  | "network"
  | "timeout"
  | "missing_key"
  | "config"
  | "server"
  | "other";

export interface AgentTestConnectionRequest {
  profileId: string;
  baseUrl: string;
  model: string;
  /** 未保存的新 Key；留空时后端使用已保存的 Key。 */
  apiKey?: string;
}

export interface AgentTestConnectionResult {
  ok: boolean;
  kind: AgentTestKind;
  message: string;
  latencyMs: number;
}

export type AgentRole = "user" | "assistant" | "system";

/** A saved Agent conversation; `chatMode` defaults to the settings mode. */
export interface AgentSession {
  id: string;
  title: string;
  chatMode: AgentMode;
  terminalSessionId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AgentMessage {
  id: string;
  sessionId: string;
  seq: number;
  role: AgentRole;
  content: string;
  /** plan / status / usage JSON；普通用户消息为 null。 */
  payload: string | null;
  createdAt: string;
}

export interface AgentChatAccepted {
  runId: string;
}

export interface AgentChatStopResult {
  stopped: boolean;
}

export interface AgentUsage {
  promptTokens: number;
  completionTokens: number;
}

export type AgentIntentKind = "reply" | "task" | "clarify";

/** Events streamed by `agent_chat` through a Channel. */
export type AgentChatEvent =
  | {
      type: "started";
      payload: { runId: string; sessionId: string; userMessage: AgentMessage };
    }
  | {
      type: "intent";
      payload: { runId: string; sessionId: string; kind: AgentIntentKind };
    }
  | { type: "delta"; payload: { runId: string; sessionId: string; text: string } }
  | {
      type: "done";
      payload: {
        runId: string;
        sessionId: string;
        message: AgentMessage;
        usage?: AgentUsage | null;
      };
    }
  | {
      type: "stopped";
      payload: {
        runId: string;
        sessionId: string;
        message?: AgentMessage | null;
        reason: string;
      };
    }
  | {
      type: "error";
      payload: {
        runId: string;
        sessionId: string;
        kind: string;
        message: string;
        partial?: AgentMessage | null;
      };
    };

/** Reason reported by the backend when a PTY session ends (design §7.5). */
export type TerminalCloseCause = "user" | "remote_exit" | "network" | "unknown";

/**
 * Events streamed on `connect_session`'s JSON channel. `error` is reserved for
 * later milestones; M2 reports terminal failures as `closed`.
 */
export type TerminalEvent =
  | { type: "connected"; payload: { cols: number; rows: number } }
  | { type: "cwd"; payload: { path: string } }
  | {
      type: "closed";
      payload: {
        cause: TerminalCloseCause;
        exitStatus?: number | null;
        reason?: string | null;
      };
    }
  | { type: "error"; payload: { message: string } }
  | { type: "sessionLogWarning"; payload: { message: string } };

/**
 * Events streamed by `start_log_tail` through a Channel. The backend sends
 * batched lines while the remote `tail` runs, then exactly one `closed`.
 */
export type TailEvent =
  | { type: "lines"; payload: { lines: string[] } }
  | { type: "error"; payload: { message: string } }
  | { type: "closed"; payload: { reason?: string | null } };

/** Request passed to `connect_session`; never carries secrets. */
export interface ConnectSessionRequest {
  sessionId: string;
  cols: number;
  rows: number;
  trustedHosts: TrustedHostKey[];
  /** Manual logging intent for this tab; omitted uses the session setting. */
  logOverride?: boolean;
}

export type SessionLogState = "idle" | "recording" | "paused" | "failed";

export interface SessionLogFile {
  name: string;
  size: number;
  modifiedAt: string;
  active: boolean;
  truncated: boolean;
}

export interface SessionLogStatus {
  state: SessionLogState;
  fileName: string | null;
  message: string | null;
}

export interface SessionLogContent {
  content: string;
  truncated: boolean;
}

/** Result of a successful `connect_session` (camelCase serde output). */
export interface ConnectSessionResult {
  terminalId: string;
  sessionId: string;
  title: string;
  cols: number;
  rows: number;
}

/** Kind reported for a remote SFTP entry. */
export type RemoteEntryKind = "file" | "dir" | "symlink" | "other";

/** One remote directory entry (`RemoteEntryDto`, camelCase serde output). */
export interface RemoteEntry {
  name: string;
  path: string;
  kind: RemoteEntryKind;
  size: number;
  modified: number | null;
  mode: number | null;
}

/**
 * One remote directory listing. `hiddenNonUtf8` counts names that were decoded
 * lossily (U+FFFD); those entries are omitted and must never be operated on.
 */
export interface DirListing {
  entries: RemoteEntry[];
  hiddenNonUtf8: number;
}

/** Text encoding chosen for remote edits. */
export type SftpTextEncoding = "utf8" | "gbk";

/** Decoded remote text file plus the SHA-256 save baseline. */
export interface SftpTextFile {
  content: string;
  encoding: SftpTextEncoding;
  hadBom: boolean;
  size: number;
  /** Lowercase hex SHA-256 of the raw bytes when the file was opened. */
  sha256: string;
  mode: number | null;
}

/** Request passed to `sftp_write_text`; carries file content, never log it. */
export interface SftpWriteTextRequest {
  terminalId: string;
  path: string;
  content: string;
  encoding: SftpTextEncoding;
  hadBom: boolean;
  expectedSha256: string;
  force: boolean;
}

export type TransferDirection = "upload" | "download";

/** Preflight summary; the full plan stays in the backend. */
export interface TransferPlanSummary {
  planId: string;
  direction: TransferDirection;
  totalFiles: number;
  totalBytes: number;
  conflicts: string[];
  warnings: string[];
}

/** Events streamed by `sftp_upload` / `sftp_download` through a Channel. */
export type TransferEvent =
  | {
      type: "taskQueued";
      payload: {
        taskId: string;
        direction: TransferDirection;
        totalFiles: number;
        totalBytes: number;
      };
    }
  | { type: "taskStarted"; payload: { taskId: string } }
  | {
      type: "fileStarted";
      payload: {
        taskId: string;
        fileId: string;
        name: string;
        source: string;
        target: string;
        size: number;
      };
    }
  | {
      type: "progress";
      payload: {
        taskId: string;
        fileId: string;
        transferred: number;
        total: number;
        bytesPerSecond: number;
      };
    }
  | { type: "fileDone"; payload: { taskId: string; fileId: string } }
  | {
      type: "fileSkipped";
      payload: {
        taskId: string;
        fileId: string;
        name: string;
        reason: string;
      };
    }
  | {
      type: "fileFailed";
      payload: {
        taskId: string;
        fileId: string;
        name: string;
        message: string;
      };
    }
  | {
      type: "fileCancelled";
      payload: {
        taskId: string;
        fileId: string;
        name: string;
      };
    }
  | {
      type: "taskDone";
      payload: {
        taskId: string;
        files: number;
        skipped: number;
        failed: number;
      };
    }
  | { type: "taskCancelled"; payload: { taskId: string } }
  | {
      type: "taskFailed";
      payload: { taskId: string; message: string };
    };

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
