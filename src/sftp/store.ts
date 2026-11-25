/**
 * SFTP browsing state for one workspace tab.
 *
 * One store instance backs one `SftpPanel`; it owns the terminal binding, the
 * current remote directory, its listing, loading/error state, selection and the
 * client-side filter. Filtering never calls the backend.
 */

import type { SftpApi } from "../ipc/commands";
import { toIpcError } from "../ipc/errors";
import type { RemoteEntry } from "../ipc/types";

/** The browse API surface the store needs (tests inject a small fake). */
export type SftpListApi = Pick<SftpApi, "sftpList">;

export interface SftpState {
  terminalId: string | null;
  path: string | null;
  entries: RemoteEntry[];
  hiddenNonUtf8: number;
  loading: boolean;
  error: string | null;
  /** Selected entry path, or `null` when nothing is selected. */
  selection: string | null;
  /** Client-side current-directory filter. */
  filter: string;
  /** Whether OSC 7 cwd changes should navigate this panel. */
  follow: boolean;
  /** The SSH connection dropped; keep the path/entries but mark them stale. */
  disconnected: boolean;
}

function initialState(terminalId: string | null = null): SftpState {
  return {
    terminalId,
    path: null,
    entries: [],
    hiddenNonUtf8: 0,
    loading: false,
    error: null,
    selection: null,
    filter: "",
    follow: true,
    disconnected: false,
  };
}

/** Directories first, then case-insensitive natural name order. */
export function sortEntries(
  entries: readonly RemoteEntry[],
): RemoteEntry[] {
  const rank = (entry: RemoteEntry): number => (entry.kind === "dir" ? 0 : 1);
  return [...entries].sort((left, right) => {
    const byKind = rank(left) - rank(right);
    if (byKind !== 0) {
      return byKind;
    }
    return left.name.localeCompare(right.name, undefined, {
      numeric: true,
      sensitivity: "base",
    });
  });
}

/** Case-insensitive substring filter over already loaded entries. */
export function filterEntries(
  entries: readonly RemoteEntry[],
  filter: string,
): RemoteEntry[] {
  const needle = filter.trim().toLocaleLowerCase();
  if (!needle) {
    return [...entries];
  }
  return entries.filter((entry) =>
    entry.name.toLocaleLowerCase().includes(needle),
  );
}

/** Sorted + filtered entries, ready to render. */
export function visibleEntries(
  entries: readonly RemoteEntry[],
  filter: string,
): RemoteEntry[] {
  return sortEntries(filterEntries(entries, filter));
}

export class SftpStore {
  private state: SftpState = initialState();
  private readonly listeners = new Set<() => void>();
  /** Invalidates a listing response when a newer load/reset took over. */
  private generation = 0;
  /** Prevents overlapping best-effort follows without touching `loading`. */
  private followPending = false;

  constructor(private readonly api: SftpListApi) {}

  snapshot(): Readonly<SftpState> {
    return this.state;
  }

  /**
   * Monotonic token for the latest load/reset. Callers that await a listing
   * can compare it to detect a newer navigation having taken over.
   */
  get loadToken(): number {
    return this.generation;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Binds the store to a browsing session (cancels in-flight loads). */
  setTerminalId(terminalId: string | null): void {
    if (this.state.terminalId === terminalId) {
      return;
    }
    this.generation += 1;
    this.followPending = false;
    this.patch({ terminalId, loading: false, error: null });
  }

  setEntries(entries: RemoteEntry[], hiddenNonUtf8 = 0): void {
    this.patch({
      entries: [...entries],
      hiddenNonUtf8,
      loading: false,
      error: null,
      selection: this.pickSelection(entries, this.state.selection),
    });
  }

  setHiddenNonUtf8(hiddenNonUtf8: number): void {
    if (this.state.hiddenNonUtf8 === hiddenNonUtf8) {
      return;
    }
    this.patch({ hiddenNonUtf8 });
  }

  setError(message: string): void {
    this.patch({
      loading: false,
      error: message,
      entries: [],
      hiddenNonUtf8: 0,
      selection: null,
    });
  }

  select(path: string | null): void {
    if (this.state.selection === path) {
      return;
    }
    this.patch({ selection: path });
  }

  /** Updates the client-side filter only; deliberately never calls the API. */
  setFilter(filter: string): void {
    if (this.state.filter === filter) {
      return;
    }
    this.patch({ filter });
  }

  setFollow(follow: boolean): void {
    if (this.state.follow === follow) {
      return;
    }
    this.patch({ follow });
  }

  /** Marks the browsing connection as lost without clearing the tree. */
  setDisconnected(disconnected: boolean): void {
    if (this.state.disconnected === disconnected) {
      return;
    }
    this.patch({ disconnected });
  }

  /** Clears browsing state, optionally binding a new terminal id. */
  reset(terminalId: string | null = null): void {
    this.generation += 1;
    this.followPending = false;
    this.state = initialState(terminalId);
    this.emit();
  }

  /**
   * Loads one directory. A failure is stored on the state (not thrown) so the
   * panel can render an error/retry state; the boolean lets callers decide
   * whether to fall back to the remote home directory.
   */
  async load(path: string): Promise<boolean> {
    const terminalId = this.state.terminalId;
    if (!terminalId) {
      this.patch({
        path,
        entries: [],
        hiddenNonUtf8: 0,
        loading: false,
        error: "SFTP 会话不可用",
        selection: null,
      });
      return false;
    }

    const generation = ++this.generation;
    const samePath = this.state.path === path;
    this.patch({
      path,
      loading: true,
      error: null,
      // The filter is scoped to the current directory; a real navigation
      // starts clean, while refresh keeps the user's filter.
      filter: samePath ? this.state.filter : "",
      selection: samePath ? this.state.selection : null,
    });

    try {
      const listing = await this.api.sftpList(terminalId, path);
      if (generation !== this.generation) {
        return false;
      }
      const entries = listing.entries ?? [];
      this.patch({
        entries,
        hiddenNonUtf8: listing.hiddenNonUtf8 ?? 0,
        loading: false,
        error: null,
        selection: this.pickSelection(entries, this.state.selection),
      });
      return true;
    } catch (error) {
      if (generation !== this.generation) {
        return false;
      }
      this.patch({
        entries: [],
        hiddenNonUtf8: 0,
        loading: false,
        error: toIpcError(error).message,
        selection: null,
      });
      return false;
    }
  }

  /** Navigates to a directory (same behaviour as `load`). */
  navigate(path: string): Promise<boolean> {
    return this.load(path);
  }

  /** Reloads the current directory, if any. */
  refresh(): Promise<boolean> {
    const path = this.state.path;
    if (!path) {
      return Promise.resolve(false);
    }
    return this.load(path);
  }

  /**
   * Best-effort navigation requested by the terminal's OSC 7 cwd.
   *
   * Unlike `load`, a failure is silent: the current path, entries and
   * selection stay untouched and no error state is stored. The listing is
   * only committed after it succeeds, and the existing tree stays visible
   * while it loads (no skeleton flash on every shell prompt). Relative paths,
   * a disabled follow flag, a pending user load, an error state, a repeat of
   * the current directory and overlapping follows are ignored.
   */
  async navigateFromTerminal(path: string | null | undefined): Promise<boolean> {
    const terminalId = this.state.terminalId;
    if (
      !this.state.follow ||
      !terminalId ||
      !path ||
      !path.startsWith("/") ||
      path === this.state.path ||
      this.state.path === null ||
      this.state.loading ||
      this.state.error !== null ||
      this.followPending
    ) {
      return false;
    }

    // Capture, never bump, the generation: a user navigation that starts
    // while this follow is in flight must win and this response be discarded.
    const generation = this.generation;
    this.followPending = true;
    try {
      const listing = await this.api.sftpList(terminalId, path);
      if (
        generation !== this.generation ||
        !this.state.follow ||
        this.state.loading
      ) {
        return false;
      }
      const entries = listing.entries ?? [];
      this.patch({
        path,
        entries,
        hiddenNonUtf8: listing.hiddenNonUtf8 ?? 0,
        loading: false,
        error: null,
        filter: "",
        selection: null,
      });
      return true;
    } catch {
      // Path/entries/selection/error were never replaced; nothing to restore.
      return false;
    } finally {
      this.followPending = false;
    }
  }

  private pickSelection(
    entries: readonly RemoteEntry[],
    selection: string | null,
  ): string | null {
    if (selection === null) {
      return null;
    }
    return entries.some((entry) => entry.path === selection) ? selection : null;
  }

  private patch(partial: Partial<SftpState>): void {
    this.state = { ...this.state, ...partial };
    this.emit();
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}
