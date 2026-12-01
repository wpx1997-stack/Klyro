/**
 * Klyro application store — a small, framework-free state container.
 *
 * Owns the loaded folders/sessions/settings plus view state (filter, search,
 * view mode) and loading/error/connection/credential flags. Views subscribe
 * and re-render only the affected regions.
 */

import { api as defaultApi, type AppApi } from "../ipc/commands";
import { IpcError, toIpcError } from "../ipc/errors";
import type {
  AgentTestConnectionRequest,
  AgentTestConnectionResult,
  AppInfo,
  AppSettings,
  CredentialState,
  Folder,
  Session,
  SessionForm,
} from "../ipc/types";
import { formStateFromSession, toSessionFormDto } from "../lib/session-form";

/**
 * Reserved filter values (`all`, `recent`, `favorites`, `ungrouped`); any
 * other string is treated as a folder id.
 */
export type ViewFilter = "all" | "recent" | "favorites" | "ungrouped" | string;
export type ViewMode = "grid" | "list";

export interface AppState {
  folders: Folder[];
  sessions: Session[];
  settings: AppSettings | null;
  filter: ViewFilter;
  search: string;
  viewMode: ViewMode;
  loading: boolean;
  error: IpcError | null;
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
        credentialWarning: hasUnavailableCredential(sessions),
      });
    } catch (error) {
      // Keep previously loaded data; only surface the error.
      this.patch({ loading: false, error: toIpcError(error) });
    }
  }

  /**
   * Reloads only the session list. Used after a successful connection test so
   * the backend-updated `lastConnectedAt` reaches the cards without a full
   * loading state.
   */
  async refreshSessions(): Promise<void> {
    try {
      const sessions = await this.api.listSessions();
      this.setSessions(sessions);
    } catch (error) {
      throw toIpcError(error);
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

  /** Creates a folder and inserts it into the in-memory list. */
  async createFolder(name: string): Promise<Folder> {
    try {
      const folder = await this.api.createFolder(name);
      this.setFolders([...this.state.folders, folder]);
      return folder;
    } catch (error) {
      throw toIpcError(error);
    }
  }

  /** Renames a folder and replaces it in the in-memory list. */
  async renameFolder(id: string, name: string): Promise<Folder> {
    try {
      const folder = await this.api.renameFolder(id, name);
      this.setFolders(
        this.state.folders.map((item) => (item.id === id ? folder : item)),
      );
      return folder;
    } catch (error) {
      throw toIpcError(error);
    }
  }

  /**
   * Deletes a folder. The backend sets its sessions back to ungrouped; the
   * local list mirrors that without a full reload.
   */
  async deleteFolder(id: string): Promise<void> {
    try {
      await this.api.deleteFolder(id);
      const sessions = this.state.sessions.map((session) =>
        session.folderId === id ? { ...session, folderId: null } : session,
      );
      const folders = this.state.folders.filter((folder) => folder.id !== id);
      const filter = this.state.filter === id ? "all" : this.state.filter;
      this.patch({
        sessions,
        folders,
        filter,
        credentialWarning: hasUnavailableCredential(sessions),
      });
    } catch (error) {
      throw toIpcError(error);
    }
  }

  /**
   * Deletes a session and removes it from the in-memory list. Dependent jump
   * chains are stripped locally because the backend cascade only changes the
   * database rows.
   */
  async deleteSession(id: string): Promise<void> {
    try {
      await this.api.deleteSession(id);
      const sessions = this.state.sessions
        .filter((session) => session.id !== id)
        .map((session) =>
          session.jumpSessions.includes(id)
            ? {
                ...session,
                jumpSessions: session.jumpSessions.filter((jump) => jump !== id),
              }
            : session,
        );
      this.setSessions(sessions);
    } catch (error) {
      throw toIpcError(error);
    }
  }

  /** Duplicates a session (credentials included) and adds the copy locally. */
  async duplicateSession(id: string): Promise<Session> {
    try {
      const copy = await this.api.duplicateSession(id);
      this.setSessions([...this.state.sessions, copy]);
      return copy;
    } catch (error) {
      throw toIpcError(error);
    }
  }

  /**
   * Persists global settings and replaces the cached snapshot with the
   * backend-sanitized result. Rejects with `IpcError` so the settings dialog
   * can roll back its preview and stay open.
   */
  async saveSettings(settings: AppSettings): Promise<void> {
    try {
      const saved = await this.api.updateSettings(settings);
      this.patch({ settings: saved });
    } catch (error) {
      throw toIpcError(error);
    }
  }

  /** Reads whether an Agent profile has an API key in the OS credential store. */
  async getAgentApiKeyState(profileId: string): Promise<CredentialState> {
    try {
      return await this.api.agentApiKeyState(profileId);
    } catch (error) {
      throw toIpcError(error);
    }
  }

  /** Reads the saved Agent API key so the masked input can be refilled. */
  async revealAgentApiKey(profileId: string): Promise<string | null> {
    try {
      return await this.api.agentRevealApiKey(profileId);
    } catch (error) {
      throw toIpcError(error);
    }
  }

  /** Writes an Agent API key to the OS credential store. */
  async saveAgentApiKey(profileId: string, apiKey: string): Promise<void> {
    try {
      await this.api.agentSetApiKey(profileId, apiKey);
    } catch (error) {
      throw toIpcError(error);
    }
  }

  async clearAgentApiKey(profileId: string): Promise<void> {
    try {
      await this.api.agentClearApiKey(profileId);
    } catch (error) {
      throw toIpcError(error);
    }
  }

  async testAgentConnection(
    request: AgentTestConnectionRequest,
  ): Promise<AgentTestConnectionResult> {
    try {
      return await this.api.agentTestConnection(request);
    } catch (error) {
      throw toIpcError(error);
    }
  }

  /** Reads application metadata (version and app data directory). */
  async getAppInfo(): Promise<AppInfo> {
    try {
      return await this.api.getAppInfo();
    } catch (error) {
      throw toIpcError(error);
    }
  }

  /** Opens the rotating application log directory in the OS file manager. */
  async openAppLogsFolder(): Promise<void> {
    try {
      await this.api.openAppLogsFolder();
    } catch (error) {
      throw toIpcError(error);
    }
  }

  /**
   * Toggles a session's favorite flag optimistically. The submitted form is a
   * full `SessionForm` with only `favorite` changed and blank secrets, so the
   * backend preserves any stored password/passphrase.
   */
  async toggleFavorite(id: string): Promise<Session> {
    const current = this.requireSession(id);
    const previous = current;
    this.replaceSession({ ...current, favorite: !current.favorite });
    try {
      const updated = await this.api.updateSession(
        id,
        buildSessionForm(current, { favorite: !current.favorite }),
      );
      this.replaceSession(updated);
      return updated;
    } catch (error) {
      this.replaceSession(previous);
      throw toIpcError(error);
    }
  }

  /**
   * Moves a session to a folder optimistically. The submitted form is full
   * (built from the current session) with only `folderId` changed; on failure
   * the previous folder is restored and the `IpcError` is rethrown for a toast.
   */
  async moveSession(id: string, folderId: string | null): Promise<Session> {
    const current = this.requireSession(id);
    const previous = current;
    this.replaceSession({ ...current, folderId });
    try {
      const updated = await this.api.updateSession(
        id,
        buildSessionForm(current, { folderId }),
      );
      this.replaceSession(updated);
      return updated;
    } catch (error) {
      this.replaceSession(previous);
      throw toIpcError(error);
    }
  }

  private requireSession(id: string): Session {
    const session = this.state.sessions.find((item) => item.id === id);
    if (!session) {
      throw new IpcError("not_found", "会话不存在，可能已被删除");
    }
    return session;
  }

  private replaceSession(session: Session): void {
    this.setSessions(
      this.state.sessions.map((item) => (item.id === session.id ? session : item)),
    );
  }

  private setFolders(folders: Folder[]): void {
    this.patch({ folders: [...folders].sort(compareFolders) });
  }

  private setSessions(sessions: Session[]): void {
    this.patch({
      sessions,
      credentialWarning: hasUnavailableCredential(sessions),
    });
  }

  private patch(partial: Partial<AppState>): void {
    this.state = { ...this.state, ...partial };
    for (const listener of this.listeners) {
      listener();
    }
  }
}

function hasUnavailableCredential(sessions: readonly Session[]): boolean {
  return sessions.some(
    (session) =>
      session.credentialState === "unavailable" ||
      session.proxyCredentialState === "unavailable",
  );
}

/** Mirrors the backend's `sort_order, name` ordering for local inserts. */
function compareFolders(a: Folder, b: Folder): number {
  return a.sortOrder - b.sortOrder || a.name.localeCompare(b.name);
}

/**
 * Builds a complete update form from the current session, changing only the
 * provided fields. Secrets stay blank so the backend preserves stored values.
 */
function buildSessionForm(
  session: Session,
  overrides: Partial<Pick<SessionForm, "folderId" | "favorite">>,
): SessionForm {
  return toSessionFormDto({
    ...formStateFromSession(session),
    ...overrides,
  });
}
