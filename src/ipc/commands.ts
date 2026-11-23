/**
 * IPC command wrappers. This layer only calls Tauri `invoke` and normalizes
 * errors; no UI logic lives here. Command names match the snake_case Rust
 * handler names registered in `src-tauri/src/lib.rs`.
 */

import { invoke } from "@tauri-apps/api/core";
import { toIpcError } from "./errors";
import type {
  AppInfo,
  AppSettings,
  Folder,
  Session,
  SessionForm,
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
};
