/**
 * Quick command (snippet) state shared by the topbar popover.
 *
 * The store owns the loaded snippet list and last-used ordering. CRUD failures
 * are thrown as `IpcError` so dialogs can stay open; `markUsed` is best-effort
 * and never blocks sending a command.
 */

import { api as defaultApi, type AppApi } from "../ipc/commands";
import { IpcError, toIpcError } from "../ipc/errors";
import type { Snippet, SnippetForm } from "../ipc/types";

/** The snippet API surface the store needs (tests inject a small fake). */
export type SnippetApi = Pick<
  AppApi,
  | "listSnippets"
  | "createSnippet"
  | "updateSnippet"
  | "deleteSnippet"
  | "markSnippetUsed"
>;

export interface SnippetStoreState {
  snippets: Snippet[];
  loading: boolean;
  error: IpcError | null;
}

/** Last-used first, then case-insensitive name order. */
export function sortSnippets(snippets: readonly Snippet[]): Snippet[] {
  return [...snippets].sort((left, right) => {
    if (left.lastUsedAt !== right.lastUsedAt) {
      if (left.lastUsedAt === null) {
        return 1;
      }
      if (right.lastUsedAt === null) {
        return -1;
      }
      return right.lastUsedAt.localeCompare(left.lastUsedAt);
    }
    return left.name.localeCompare(right.name, "zh-CN");
  });
}

export class SnippetStore {
  private state: SnippetStoreState = {
    snippets: [],
    loading: false,
    error: null,
  };
  private readonly listeners = new Set<() => void>();

  constructor(private readonly api: SnippetApi = defaultApi) {}

  snapshot(): Readonly<SnippetStoreState> {
    return this.state;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Loads all snippets; failures are stored and rethrown for the caller. */
  async load(): Promise<void> {
    this.patch({ loading: true, error: null });
    try {
      const snippets = await this.api.listSnippets();
      this.patch({
        snippets: sortSnippets(snippets),
        loading: false,
        error: null,
      });
    } catch (error) {
      const ipc = toIpcError(error);
      this.patch({ loading: false, error: ipc });
      throw ipc;
    }
  }

  async create(form: SnippetForm): Promise<Snippet> {
    try {
      const created = await this.api.createSnippet(form);
      this.setSnippets([...this.state.snippets, created]);
      return created;
    } catch (error) {
      throw toIpcError(error);
    }
  }

  async update(id: string, form: SnippetForm): Promise<Snippet> {
    try {
      const updated = await this.api.updateSnippet(id, form);
      const exists = this.state.snippets.some((item) => item.id === id);
      this.setSnippets(
        exists
          ? this.state.snippets.map((item) => (item.id === id ? updated : item))
          : [...this.state.snippets, updated],
      );
      return updated;
    } catch (error) {
      throw toIpcError(error);
    }
  }

  async remove(id: string): Promise<void> {
    try {
      await this.api.deleteSnippet(id);
      this.setSnippets(this.state.snippets.filter((item) => item.id !== id));
    } catch (error) {
      throw toIpcError(error);
    }
  }

  /**
   * Marks a snippet as used. The local timestamp/sort update is optimistic;
   * the backend call is best-effort and never rejects.
   */
  async markUsed(id: string): Promise<void> {
    const usedAt = new Date().toISOString();
    this.setSnippets(
      this.state.snippets.map((item) =>
        item.id === id ? { ...item, lastUsedAt: usedAt } : item,
      ),
    );
    try {
      const saved = await this.api.markSnippetUsed(id);
      this.setSnippets(
        this.state.snippets.map((item) => (item.id === id ? saved : item)),
      );
    } catch {
      // The command was already inserted; usage tracking must not surface.
    }
  }

  private setSnippets(snippets: readonly Snippet[]): void {
    this.patch({ snippets: sortSnippets(snippets) });
  }

  private patch(partial: Partial<SnippetStoreState>): void {
    this.state = { ...this.state, ...partial };
    for (const listener of this.listeners) {
      listener();
    }
  }
}
