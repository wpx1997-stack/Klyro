/**
 * IPC command wrappers. This layer only calls Tauri `invoke` and normalizes
 * errors; no UI logic lives here. Command names match the snake_case Rust
 * handler names registered in `src-tauri/src/lib.rs`.
 */

import { Channel, invoke } from "@tauri-apps/api/core";
import { toIpcError } from "./errors";
import type {
  AppInfo,
  AppSettings,
  ConnectSessionRequest,
  ConnectSessionResult,
  Folder,
  Session,
  SessionForm,
  TerminalEvent,
  TestConnectionRequest,
  TestConnectionResult,
} from "./types";

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch (error) {
    throw toIpcError(error);
  }
}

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

export const api: AppApi = {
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
};
