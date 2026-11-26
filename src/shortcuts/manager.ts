/**
 * Document-level dispatcher for application/workspace shortcuts.
 *
 * Terminal-only shortcuts (search/copy/paste) stay in the xterm view because
 * they need the focused terminal. This manager handles every action that lives
 * outside the terminal and shares the same resolved keymap.
 */

import type { AppSettings } from "../ipc/types";
import {
  SHORTCUT_ACTIONS,
  type ShortcutActionId,
} from "./definitions";
import { chordFromEvent, resolveShortcuts } from "./keymap";

export interface ShortcutActionHandlers {
  palette(): void;
  nextTab(): void;
  previousTab(): void;
  closeTab(): void;
  toggleFiles(): void;
  transfers(): void;
  sessionLog(): void;
  splitRight(): void;
  splitDown(): void;
}

export interface ShortcutManagerOptions {
  getSettings(): AppSettings | null | undefined;
  actions: ShortcutActionHandlers;
  /** Overrides the default modal/menu check (tests). */
  isBlocked?(): boolean;
}

const GLOBAL_ACTIONS: Partial<
  Record<ShortcutActionId, keyof ShortcutActionHandlers>
> = {
  palette: "palette",
  nextTab: "nextTab",
  previousTab: "previousTab",
  closeTab: "closeTab",
  toggleFiles: "toggleFiles",
  transfers: "transfers",
  sessionLog: "sessionLog",
  splitRight: "splitRight",
  splitDown: "splitDown",
};

function defaultBlocked(): boolean {
  return (
    document.querySelector(
      ".qs-dialog-layer, .qs-palette-layer, .qs-menu",
    ) !== null
  );
}

export class ShortcutManager {
  private readonly onKeyDown: (event: KeyboardEvent) => void;
  private installed = false;

  constructor(private readonly options: ShortcutManagerOptions) {
    this.onKeyDown = (event) => this.handle(event);
  }

  /** Starts listening; the returned function is idempotent. */
  install(): () => void {
    if (!this.installed) {
      this.installed = true;
      document.addEventListener("keydown", this.onKeyDown, true);
    }
    return () => this.dispose();
  }

  dispose(): void {
    if (!this.installed) {
      return;
    }
    this.installed = false;
    document.removeEventListener("keydown", this.onKeyDown, true);
  }

  private handle(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.isComposing) {
      return;
    }
    const target = event.target;
    if (target instanceof Element && target.closest(".qs-terminal-search")) {
      return;
    }
    const blocked = this.options.isBlocked ?? defaultBlocked;
    if (blocked()) {
      return;
    }

    const chord = chordFromEvent(event);
    if (chord === null) {
      return;
    }
    const shortcuts = resolveShortcuts(
      this.options.getSettings()?.shortcuts,
    );
    const actionId = SHORTCUT_ACTIONS.find(
      (action) =>
        GLOBAL_ACTIONS[action.id] !== undefined &&
        shortcuts[action.id] === chord,
    )?.id;
    const handler = actionId ? GLOBAL_ACTIONS[actionId] : undefined;
    if (!handler) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    this.options.actions[handler]();
  }
}
