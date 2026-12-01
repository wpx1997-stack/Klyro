/**
 * IPC command wrappers. This layer only calls Tauri `invoke` and normalizes
 * errors; no UI logic lives here. Command names match the snake_case Rust
 * handler names registered in `src-tauri/src/lib.rs`.
 */

import { Channel, invoke } from "@tauri-apps/api/core";
import { toIpcError } from "./errors";
import type {
  AgentChatAccepted,
  AgentChatEvent,
  AgentChatStopResult,
  AgentMessage,
  AgentMode,
  AgentSession,
  AgentTestConnectionRequest,
  AgentTestConnectionResult,
  AppInfo,
  AppSettings,
  ConnectSessionRequest,
  ConnectSessionResult,
  CredentialState,
  DirListing,
  Folder,
  NetworkSession,
  RemoteEntry,
  Session,
  SessionForm,
  SessionLogContent,
  SessionLogFile,
  SessionLogStatus,
  SftpTextFile,
  Snippet,
  SnippetForm,
  SftpWriteTextRequest,
  TailEvent,
  TerminalEvent,
  TestConnectionRequest,
  TestConnectionResult,
  TransferEvent,
  TransferPlanSummary,
} from "./types";

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch (error) {
    throw toIpcError(error);
  }
}

/** SFTP browsing/editing commands backed by the SSH connection per terminal. */
export interface SftpApi {
  sftpList(terminalId: string, path: string): Promise<DirListing>;
  sftpStat(terminalId: string, path: string): Promise<RemoteEntry>;
  sftpCanonicalize(terminalId: string, path: string): Promise<string>;
  sftpMkdir(terminalId: string, path: string): Promise<void>;
  sftpCreateFile(terminalId: string, path: string): Promise<void>;
  sftpRename(terminalId: string, from: string, to: string): Promise<void>;
  sftpRemove(
    terminalId: string,
    path: string,
    recursive: boolean,
  ): Promise<void>;
  sftpChmod(
    terminalId: string,
    path: string,
    mode: number,
    recursive: boolean,
  ): Promise<void>;
  sftpReadText(terminalId: string, path: string): Promise<SftpTextFile>;
  sftpWriteText(request: SftpWriteTextRequest): Promise<void>;
  /** Scans local paths and stores an upload plan; only the summary crosses IPC. */
  sftpPreflightUpload(
    terminalId: string,
    targetDir: string,
    localPaths: string[],
  ): Promise<TransferPlanSummary>;
  /** Starts an upload plan immediately and streams events through the channel. */
  sftpUpload(
    planId: string,
    onEvent: (event: TransferEvent) => void,
  ): Promise<string>;
  /** Scans a remote path and stores a download plan. */
  sftpPreflightDownload(
    terminalId: string,
    remotePath: string,
    localDir: string,
  ): Promise<TransferPlanSummary>;
  /** Starts a download plan immediately and streams events through the channel. */
  sftpDownload(
    planId: string,
    onEvent: (event: TransferEvent) => void,
  ): Promise<string>;
  /** Cancels one queued/running transfer; unknown ids are ignored. */
  sftpCancelTransfer(taskId: string): Promise<void>;
  /** Cancels one file of a task; the rest of the task continues. */
  sftpCancelFile(taskId: string, fileId: string): Promise<void>;
  /** Releases an unused preflight plan; idempotent. */
  sftpDiscardPlan(planId: string): Promise<void>;
  /** Releases the browsing session; idempotent for unknown terminal ids. */
  sftpClose(terminalId: string): Promise<void>;
}

/** Mutating SFTP commands used by the file-ops menu and permission editor. */
export type SftpFileOpsApi = Pick<
  SftpApi,
  "sftpMkdir" | "sftpCreateFile" | "sftpRename" | "sftpRemove" | "sftpChmod"
>;

export interface AppApi {
  listFolders(): Promise<Folder[]>;
  listSessions(): Promise<Session[]>;
  getSettings(): Promise<AppSettings>;
  createFolder(name: string): Promise<Folder>;
  renameFolder(id: string, name: string): Promise<Folder>;
  deleteFolder(id: string): Promise<void>;
  createSession(form: SessionForm): Promise<Session>;
  updateSession(id: string, form: SessionForm): Promise<Session>;
  deleteSession(id: string): Promise<void>;
  duplicateSession(id: string): Promise<Session>;
  updateSettings(settings: AppSettings): Promise<AppSettings>;
  getAppInfo(): Promise<AppInfo>;
  agentApiKeyState(profileId: string): Promise<CredentialState>;
  /** Reads the saved key so the masked input can be refilled. */
  agentRevealApiKey(profileId: string): Promise<string | null>;
  /** Writes the key to the OS credential store; never persists it in SQLite. */
  agentSetApiKey(profileId: string, apiKey: string): Promise<void>;
  agentClearApiKey(profileId: string): Promise<void>;
  agentTestConnection(
    request: AgentTestConnectionRequest,
  ): Promise<AgentTestConnectionResult>;
  agentListSessions(): Promise<AgentSession[]>;
  agentCreateSession(request: {
    terminalSessionId?: string | null;
    title?: string | null;
  }): Promise<AgentSession>;
  agentDeleteSession(id: string): Promise<void>;
  agentSessionMessages(id: string): Promise<AgentMessage[]>;
  agentSetSessionMode(id: string, mode: AgentMode): Promise<AgentSession>;
  /** 立即返回 runId；流式内容通过 Channel 推送。 */
  agentChat(
    sessionId: string,
    content: string,
    onEvent: (event: AgentChatEvent) => void,
  ): Promise<AgentChatAccepted>;
  /** 幂等；没有运行时返回 stopped=false。 */
  agentChatStop(sessionId: string): Promise<AgentChatStopResult>;
  logFrontend(
    level: "trace" | "debug" | "info" | "warn" | "error",
    message: string,
    context?: string,
  ): Promise<void>;
  openAppLogsFolder(): Promise<void>;
  listSnippets(): Promise<Snippet[]>;
  createSnippet(form: SnippetForm): Promise<Snippet>;
  updateSnippet(id: string, form: SnippetForm): Promise<Snippet>;
  deleteSnippet(id: string): Promise<void>;
  markSnippetUsed(id: string): Promise<Snippet>;
  listSessionLogs(sessionId: string): Promise<SessionLogFile[]>;
  readSessionLog(
    sessionId: string,
    name: string,
  ): Promise<SessionLogContent>;
  exportSessionLog(
    sessionId: string,
    name: string,
    target: string,
  ): Promise<void>;
  deleteSessionLog(sessionId: string, name: string): Promise<void>;
  startSessionLog(
    terminalId: string,
    sessionId: string,
  ): Promise<SessionLogStatus>;
  pauseSessionLog(terminalId: string): Promise<SessionLogStatus>;
  sessionLogStatus(terminalId: string): Promise<SessionLogStatus>;
  stopAllSessionLogs(): Promise<void>;
  openSessionLogsFolder(sessionId: string): Promise<void>;
  /**
   * Starts a remote `tail -F` on the terminal's existing SSH connection.
   * Lines are batched; `closed` arrives once when the stream ends.
   */
  startLogTail(
    terminalId: string,
    path: string,
    onEvent: (event: TailEvent) => void,
  ): Promise<string>;
  /** Stops one tail; unknown ids are ignored by the backend. */
  stopLogTail(tailId: string): Promise<void>;
  /** Stops every tail, used when the window closes. */
  stopAllLogTails(): Promise<void>;
  /** File/folder paths copied in Explorer; empty for text/image clipboards. */
  readClipboardFiles(): Promise<string[]>;
  listNetworkStatus(): Promise<NetworkSession[]>;
  startForward(sessionId: string, forwardId: string): Promise<void>;
  stopForward(sessionId: string, forwardId: string): Promise<void>;
  testConnection(request: TestConnectionRequest): Promise<TestConnectionResult>;
  /**
   * Opens a real PTY. Both channels must exist before invoking so the first
   * output batch is buffered by xterm instead of being dropped (design §7.2).
   */
  connectSession(
    request: ConnectSessionRequest,
    onData: (data: ArrayBuffer) => void,
    onEvent: (event: TerminalEvent) => void,
  ): Promise<ConnectSessionResult>;
  /** Sends raw input bytes; the backend expects `Vec<u8>` as a number array. */
  terminalWrite(terminalId: string, data: number[]): Promise<void>;
  terminalResize(terminalId: string, cols: number, rows: number): Promise<void>;
  /** Idempotent; missing terminal ids are ignored by the backend. */
  disconnectTerminal(terminalId: string): Promise<void>;
}

/** The subset of `AppApi` the Agent panel depends on (test fixtures rely on it). */
export type AgentChatApi = Pick<
  AppApi,
  | "agentListSessions"
  | "agentCreateSession"
  | "agentDeleteSession"
  | "agentSessionMessages"
  | "agentSetSessionMode"
  | "agentChat"
  | "agentChatStop"
  | "agentApiKeyState"
>;

export const api: AppApi & SftpApi = {
  listFolders: () => call<Folder[]>("list_folders"),
  listSessions: () => call<Session[]>("list_sessions"),
  getSettings: () => call<AppSettings>("get_settings"),
  createFolder: (name) => call<Folder>("create_folder", { name }),
  renameFolder: (id, name) => call<Folder>("rename_folder", { id, name }),
  deleteFolder: (id) => call<void>("delete_folder", { id }),
  createSession: (form) => call<Session>("create_session", { form }),
  updateSession: (id, form) => call<Session>("update_session", { id, form }),
  deleteSession: (id) => call<void>("delete_session", { id }),
  duplicateSession: (id) => call<Session>("duplicate_session", { id }),
  updateSettings: (settings) => call<AppSettings>("update_settings", { settings }),
  getAppInfo: () => call<AppInfo>("get_app_info"),
  agentApiKeyState: (profileId) =>
    call<CredentialState>("agent_api_key_state", { profileId }),
  agentRevealApiKey: (profileId) =>
    call<string | null>("agent_reveal_api_key", { profileId }),
  agentSetApiKey: (profileId, apiKey) =>
    call<void>("agent_set_api_key", { profileId, apiKey }),
  agentClearApiKey: (profileId) =>
    call<void>("agent_clear_api_key", { profileId }),
  agentTestConnection: (request) =>
    call<AgentTestConnectionResult>("agent_test_connection", { request }),
  agentListSessions: () => call<AgentSession[]>("agent_list_sessions"),
  agentCreateSession: (request) =>
    call<AgentSession>("agent_create_session", { request }),
  agentDeleteSession: (id) => call<void>("agent_delete_session", { id }),
  agentSessionMessages: (id) =>
    call<AgentMessage[]>("agent_session_messages", { id }),
  agentSetSessionMode: (id, mode) =>
    call<AgentSession>("agent_set_session_mode", { id, mode }),
  agentChat: (sessionId, content, onEvent) => {
    const eventChannel = new Channel<AgentChatEvent>();
    eventChannel.onmessage = onEvent;
    return call<AgentChatAccepted>("agent_chat", {
      sessionId,
      content,
      onEvent: eventChannel,
    });
  },
  agentChatStop: (sessionId) =>
    call<AgentChatStopResult>("agent_chat_stop", { sessionId }),
  logFrontend: (level, message, context) =>
    call<void>("log_frontend", { level, message, context }),
  openAppLogsFolder: () => call<void>("open_app_logs_folder"),
  listSnippets: () => call<Snippet[]>("list_snippets"),
  createSnippet: (form) => call<Snippet>("create_snippet", { form }),
  updateSnippet: (id, form) => call<Snippet>("update_snippet", { id, form }),
  deleteSnippet: (id) => call<void>("delete_snippet", { id }),
  markSnippetUsed: (id) => call<Snippet>("mark_snippet_used", { id }),
  listSessionLogs: (sessionId) =>
    call<SessionLogFile[]>("list_session_logs", { sessionId }),
  readSessionLog: (sessionId, name) =>
    call<SessionLogContent>("read_session_log", { sessionId, name }),
  exportSessionLog: (sessionId, name, target) =>
    call<void>("export_session_log", { sessionId, name, target }),
  deleteSessionLog: (sessionId, name) =>
    call<void>("delete_session_log", { sessionId, name }),
  startSessionLog: (terminalId, sessionId) =>
    call<SessionLogStatus>("start_session_log", { terminalId, sessionId }),
  pauseSessionLog: (terminalId) =>
    call<SessionLogStatus>("pause_session_log", { terminalId }),
  sessionLogStatus: (terminalId) =>
    call<SessionLogStatus>("session_log_status", { terminalId }),
  stopAllSessionLogs: () => call<void>("stop_all_session_logs"),
  openSessionLogsFolder: (sessionId) =>
    call<void>("open_session_logs_folder", { sessionId }),
  startLogTail: (terminalId, path, onEvent) => {
    const eventChannel = new Channel<TailEvent>();
    eventChannel.onmessage = onEvent;
    return call<string>("start_log_tail", {
      terminalId,
      path,
      onEvent: eventChannel,
    });
  },
  stopLogTail: (tailId) => call<void>("stop_log_tail", { tailId }),
  stopAllLogTails: () => call<void>("stop_all_log_tails"),
  readClipboardFiles: () => call<string[]>("read_clipboard_files"),
  listNetworkStatus: () => call<NetworkSession[]>("list_network_status"),
  startForward: (sessionId, forwardId) =>
    call<void>("start_forward", { sessionId, forwardId }),
  stopForward: (sessionId, forwardId) =>
    call<void>("stop_forward", { sessionId, forwardId }),
  testConnection: (request) => call<TestConnectionResult>("test_connection", { request }),
  connectSession: (request, onData, onEvent) => {
    // `onData` carries `InvokeResponseBody::Raw`, exposed as an ArrayBuffer.
    // Never switch this to `Channel<Vec<u8>>`: JSON number arrays are far too
    // expensive for terminal throughput (design §2.3 / §7.3).
    const dataChannel = new Channel<ArrayBuffer>();
    dataChannel.onmessage = onData;
    const eventChannel = new Channel<TerminalEvent>();
    eventChannel.onmessage = onEvent;
    return call<ConnectSessionResult>("connect_session", {
      request,
      onData: dataChannel,
      onEvent: eventChannel,
    });
  },
  terminalWrite: (terminalId, data) =>
    call<void>("terminal_write", { terminalId, data }),
  terminalResize: (terminalId, cols, rows) =>
    call<void>("terminal_resize", { terminalId, cols, rows }),
  disconnectTerminal: (terminalId) =>
    call<void>("disconnect_terminal", { terminalId }),
  sftpList: (terminalId, path) =>
    call<DirListing>("sftp_list", { terminalId, path }),
  sftpStat: (terminalId, path) =>
    call<RemoteEntry>("sftp_stat", { terminalId, path }),
  sftpCanonicalize: (terminalId, path) =>
    call<string>("sftp_canonicalize", { terminalId, path }),
  sftpMkdir: (terminalId, path) =>
    call<void>("sftp_mkdir", { terminalId, path }),
  sftpCreateFile: (terminalId, path) =>
    call<void>("sftp_create_file", { terminalId, path }),
  sftpRename: (terminalId, from, to) =>
    call<void>("sftp_rename", { terminalId, from, to }),
  sftpRemove: (terminalId, path, recursive) =>
    call<void>("sftp_remove", { terminalId, path, recursive }),
  sftpChmod: (terminalId, path, mode, recursive) =>
    call<void>("sftp_chmod", { terminalId, path, mode, recursive }),
  sftpReadText: (terminalId, path) =>
    call<SftpTextFile>("sftp_read_text", { terminalId, path }),
  sftpWriteText: (request) =>
    call<void>("sftp_write_text", { request }),
  sftpPreflightUpload: (terminalId, targetDir, localPaths) =>
    call<TransferPlanSummary>("sftp_preflight_upload", {
      terminalId,
      targetDir,
      localPaths,
    }),
  sftpUpload: (planId, onEvent) => {
    const eventChannel = new Channel<TransferEvent>();
    eventChannel.onmessage = onEvent;
    return call<string>("sftp_upload", { planId, onEvent: eventChannel });
  },
  sftpPreflightDownload: (terminalId, remotePath, localDir) =>
    call<TransferPlanSummary>("sftp_preflight_download", {
      terminalId,
      remotePath,
      localDir,
    }),
  sftpDownload: (planId, onEvent) => {
    const eventChannel = new Channel<TransferEvent>();
    eventChannel.onmessage = onEvent;
    return call<string>("sftp_download", { planId, onEvent: eventChannel });
  },
  sftpCancelTransfer: (taskId) =>
    call<void>("sftp_cancel_transfer", { taskId }),
  sftpCancelFile: (taskId, fileId) =>
    call<void>("sftp_cancel_file", { taskId, fileId }),
  sftpDiscardPlan: (planId) =>
    call<void>("sftp_discard_plan", { planId }),
  sftpClose: (terminalId) =>
    call<void>("sftp_close", { terminalId }),
};
