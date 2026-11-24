/**
 * QuickShell application store — a small, framework-free state container.
 *
 * Owns the loaded folders/sessions/settings plus view state (filter, search,
 * view mode) and loading/error/connection/credential flags. Views subscribe
 * and re-render only the affected regions.
 */

import { api as defaultApi, type AppApi } from "../ipc/commands";
import { toIpcError, type IpcError } from "../ipc/errors";
import type { AppSettings, Folder, Session, SessionForm } from "../ipc/types";

/** Reserved filter values; any other string is treated as a folder id. */
export type ViewFilter = "all" | "recent" | "favorites" | string;
export type ViewMode = "grid" | "list";
export type ConnectionStatus = "idle" | "testing" | "success" | "error";

export interface AppState {
  folders: Folder[];
  sessions: Session[];
  settings: AppSettings | null;
  filter: ViewFilter;
  search: string;
  viewMode: ViewMode;
  loading: boolean;
  error: IpcError | null;
  connectionStatus: ConnectionStatus;
  credentialWarning: boolean;
}

export class AppStore {
  private state: AppState;
  private readonly listeners = new Set<() => void>();
  private readonly api: AppApi;

  constructor(api: AppApi = defaultApi) {
    this.api = api;
    this.state = {
      folders: [],
      sessions: [],
      settings: null,
      filter: "all",
      search: "",
      viewMode: "grid",
      loading: false,
      error: null,
      connectionStatus: "idle",
      credentialWarning: false,
    };
  }

  /** Loads folders, sessions and settings in parallel. */
  async loadAll(): Promise<void> {
    this.patch({ loading: true, error: null });
    try {
      const [folders, sessions, settings] = await Promise.all([
        this.api.listFolders(),
        this.api.listSessions(),
        this.api.getSettings(),
      ]);
      this.patch({
        folders,
        sessions,
        settings,
        loading: false,
        error: null,
        credentialWarning: sessions.some((s) => s.credentialState === "unavailable"),
      });
    } catch (error) {
      // Keep previously loaded data; only surface the error.
      this.patch({ loading: false, error: toIpcError(error) });
    }
  }

  /** Returns a read-only snapshot of the current state. */
  snapshot(): Readonly<AppState> {
    return this.state;
  }

  /** Subscribes to state changes; returns an unsubscribe function. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  setFilter(filter: ViewFilter): void {
    this.patch({ filter });
  }

  setSearch(search: string): void {
    this.patch({ search });
  }

  setViewMode(viewMode: ViewMode): void {
    this.patch({ viewMode });
  }

  /**
   * Creates a session and adds it to the in-memory list. Rejects with an
   * `IpcError` so the editor can show the message and stay open.
   */
  async createSession(form: SessionForm): Promise<Session> {
    try {
      const session = await this.api.createSession(form);
      this.setSessions([...this.state.sessions, session]);
      return session;
    } catch (error) {
      throw toIpcError(error);
    }
  }

  /** Updates a session and replaces it in the in-memory list. */
  async updateSession(id: string, form: SessionForm): Promise<Session> {
    try {
      const session = await this.api.updateSession(id, form);
      const exists = this.state.sessions.some((item) => item.id === id);
      const sessions = exists
        ? this.state.sessions.map((item) => (item.id === id ? session : item))
        : [...this.state.sessions, session];
      this.setSessions(sessions);
      return session;
    } catch (error) {
      throw toIpcError(error);
    }
  }

  private setSessions(sessions: Session[]): void {
    this.patch({
      sessions,
      credentialWarning: sessions.some((session) => session.credentialState === "unavailable"),
    });
  }

  private patch(partial: Partial<AppState>): void {
    this.state = { ...this.state, ...partial };
    for (const listener of this.listeners) {
      listener();
    }
  }
}
