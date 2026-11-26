/**
 * Writes a quick command into the active terminal.
 *
 * Kept separate from `main.ts` so the acceptance-critical behavior is unit
 * tested: only connected tabs receive bytes, insert never sends Enter while
 * run appends `\r`, and only user snippets record usage.
 */

import type { QuickCommand } from "./quick-command";

export interface SnippetSendTab {
  status: string;
}

export interface SnippetSendWorkspace {
  activeTabId(): string | null;
  tabForId(tabId: string): SnippetSendTab | null | undefined;
}

export interface SnippetSendController {
  write(tabId: string, data: string): void;
  focus(tabId: string): void;
}

export interface SnippetSendOptions {
  command: QuickCommand;
  /** `true` appends Enter and runs the command; `false` only fills the line. */
  execute: boolean;
  workspace: SnippetSendWorkspace;
  /** Resolved lazily because the controller is created after the popover. */
  controller: () => SnippetSendController | null;
  onUnavailable(): void;
  onUsed(snippetId: string): void;
}

/** Returns `false` (and calls `onUnavailable`) when nothing was written. */
export function sendSnippet(options: SnippetSendOptions): boolean {
  const tabId = options.workspace.activeTabId();
  const tab = tabId ? options.workspace.tabForId(tabId) : null;
  const controller = options.controller();
  if (!tabId || !tab || tab.status !== "connected" || !controller) {
    options.onUnavailable();
    return false;
  }
  controller.write(
    tabId,
    options.execute ? `${options.command.command}\r` : options.command.command,
  );
  controller.focus(tabId);
  if (options.command.source === "user") {
    options.onUsed(options.command.id);
  }
  return true;
}
