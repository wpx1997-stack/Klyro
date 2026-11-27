/**
 * Window-close guard for the desktop shell.
 *
 * M2 keeps terminal state only in memory: closing the window tears down every
 * SSH/PTY connection and the scrollback. When `confirmClose` is enabled and a
 * terminal is live (connected or still connecting), intercept the OS close
 * request, ask for confirmation and only then destroy the window. M2 does not
 * restore sessions on the next launch.
 *
 * The predicate is pure so the close policy can be tested without Tauri.
 */

import { confirmDialog } from "../components/confirm-dialog";
import type { AppSettings } from "../ipc/types";
import type { WorkspaceTab } from "../workspace/store";

export type WindowCloseTab = Pick<WorkspaceTab, "status">;
export type WindowCloseSettings = Pick<AppSettings, "confirmClose">;

/** True when a tab still owns a live or in-flight terminal connection. */
export function hasLiveTerminal(tabs: readonly WindowCloseTab[]): boolean {
  return tabs.some(
    (tab) => tab.status === "connected" || tab.status === "connecting",
  );
}

/** Whether closing the window must ask the user first. */
export function shouldConfirmWindowClose(
  tabs: readonly WindowCloseTab[],
  settings: WindowCloseSettings | null | undefined,
): boolean {
  return Boolean(settings?.confirmClose) && hasLiveTerminal(tabs);
}

/** Minimal shape of Tauri's close-requested event used by the guard. */
export interface CloseRequestedEventLike {
  preventDefault(): void;
}

export interface WindowCloseGuardOptions {
  getTabs: () => readonly WindowCloseTab[];
  getSettings: () => WindowCloseSettings | null | undefined;
  /** Registers the close handler; mirrors `getCurrentWindow().onCloseRequested`. */
  onCloseRequested: (
    handler: (event: CloseRequestedEventLike) => void | Promise<void>,
  ) => Promise<() => void>;
  /** Forcibly closes the window without emitting another close request. */
  destroy: () => Promise<void>;
  /** Defaults to the shared Chinese confirmation dialog. */
  confirm?: () => Promise<boolean>;
  /** Flushes active session logs before the process exits. */
  flushLogs?: () => Promise<void>;
  /** Cheap, fire-and-forget teardown before the process exits. */
  dispose?: () => void;
  /** Receives confirmation/teardown failures so the caller can surface them. */
  onError?: (error: unknown) => void;
}

/** The M2 window-exit confirmation shown when terminals are still open. */
export function confirmWindowClose(): Promise<boolean> {
  return confirmDialog({
    title: "退出 QuickShell",
    message: "仍有终端连接处于活动状态，确定退出？",
    detail: "退出后所有终端连接将断开，未保存的终端状态不会保留。",
    confirmLabel: "退出",
    danger: true,
    iconId: "i-alert-triangle",
  });
}

/**
 * Installs the window-close guard and returns Tauri's unlisten function.
 *
 * A confirmed exit is not blocked on backend disconnects: `dispose()` stops
 * the UI/controllers and the process teardown closes the SSH connections.
 */
export async function installWindowCloseGuard(
  options: WindowCloseGuardOptions,
): Promise<() => void> {
  let inFlight = false;
  let closing = false;
  const report = (error: unknown): void => {
    try {
      options.onError?.(error);
    } catch {
      // Reporting must never prevent the window from closing.
    }
  };

  return options.onCloseRequested(async (event) => {
    if (closing) {
      return;
    }
    if (inFlight) {
      // A confirmation dialog is already open; never stack a second one.
      event.preventDefault();
      return;
    }
    const tabs = options.getTabs();
    if (!hasLiveTerminal(tabs)) {
      return;
    }

    // Prevent the default close before awaiting the dialog or the log flush:
    // Tauri destroys the window as soon as a non-prevented handler resolves.
    event.preventDefault();
    inFlight = true;
    try {
      if (shouldConfirmWindowClose(tabs, options.getSettings())) {
        const confirmed = await (options.confirm ?? confirmWindowClose)();
        if (!confirmed) {
          return;
        }
      }

      closing = true;
      // Flush is best-effort: a disk error must not leave the window open.
      try {
        await options.flushLogs?.();
      } catch (error) {
        report(error);
      }
      try {
        options.dispose?.();
      } catch (error) {
        report(error);
      }
      await options.destroy();
    } catch (error) {
      // Keep the guard usable after a failed confirmation or destroy.
      inFlight = false;
      closing = false;
      report(error);
    } finally {
      if (!closing) {
        inFlight = false;
      }
    }
  });
}
