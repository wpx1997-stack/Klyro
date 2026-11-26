/**
 * Topbar transfer button and non-modal popover bound to the active tab's
 * per-tab TransferStore. The popover owns open/close, focus, Escape and
 * outside-click handling; the TransferPanel owns the task list.
 */

import { el, icon } from "../lib/dom";
import { TransferPanel } from "./transfer-panel";
import type { TransferStore, TransferTask } from "./transfer-store";

/** The tab surface the popover needs; main.ts adapts WorkspaceStore to it. */
export interface TransferPopoverTabs {
  activeTabId(): string | null;
  titleFor(tabId: string): string;
  subscribe(listener: () => void): () => void;
}

export interface TransferPopoverOptions {
  storeForTab: (tabId: string) => TransferStore | null;
  tabs: TransferPopoverTabs;
  /** Reports task failures and cancel errors (defaults to silence in tests). */
  onError?: (message: string) => void;
}

function failedTaskCount(tasks: readonly TransferTask[]): number {
  return tasks.reduce((sum, task) => {
    const failedFiles = task.files.filter(
      (file) => file.status === "failed",
    ).length;
    if (task.status === "failed") {
      return sum + Math.max(1, failedFiles);
    }
    if (task.status === "done" && (task.result?.failed ?? 0) > 0) {
      return sum + task.result!.failed;
    }
    return sum + failedFiles;
  }, 0);
}

/**
 * Identity of terminal task failures. Per-file failures inside a running task
 * are intentionally excluded so a large failing transfer toasts once when the
 * task finishes, not once per file.
 */
function taskFailureKey(tasks: readonly TransferTask[]): string {
  return tasks
    .filter(
      (task) =>
        task.status === "failed" ||
        (task.status === "done" && (task.result?.failed ?? 0) > 0),
    )
    .map(
      (task) =>
        `${task.taskId}:${task.status}:${task.result?.failed ?? 0}`,
    )
    .join("|");
}

let sequence = 0;

export class TransferPopover {
  readonly button: HTMLButtonElement;
  readonly element: HTMLElement;

  private readonly options: TransferPopoverOptions;
  private readonly badge: HTMLElement;
  private readonly popoverId: string;
  private panel: TransferPanel | null = null;
  private store: TransferStore | null = null;
  private unsubscribeStore: (() => void) | null = null;
  private readonly unsubscribeTabs: () => void;
  private opened = false;
  private hadFocus = false;
  private failureKey = "";

  constructor(options: TransferPopoverOptions) {
    this.options = options;
    this.popoverId = `qs-transfer-popover-${++sequence}`;

    this.button = el("button", "qs-icon-btn qs-topbar-transfer", [
      icon("i-activity"),
    ]);
    this.button.type = "button";
    this.button.setAttribute("aria-haspopup", "dialog");
    this.button.setAttribute("aria-controls", this.popoverId);
    this.badge = el("span", "qs-transfer-badge");
    this.badge.hidden = true;
    this.button.append(this.badge);
    this.button.addEventListener("click", () => this.toggle());

    this.element = el("section", "qs-transfer-popover");
    this.element.id = this.popoverId;
    this.element.hidden = true;
    this.element.tabIndex = -1;
    this.element.setAttribute("role", "dialog");
    this.element.setAttribute("aria-modal", "false");
    this.element.setAttribute("aria-label", "文件传输");
    this.element.addEventListener("focusin", () => {
      this.hadFocus = true;
    });

    this.unsubscribeTabs = options.tabs.subscribe(() => this.syncStore());
    this.syncStore();
  }

  dispose(): void {
    this.unsubscribeTabs();
    this.unsubscribeStore?.();
    this.close(false);
    this.panel?.dispose();
    this.panel = null;
    this.element.remove();
    this.button.remove();
  }

  /** Opens the popover; used by the command palette. */
  open(): void {
    this.show();
  }

  private toggle(): void {
    if (this.opened) {
      this.close();
    } else {
      this.show();
    }
  }

  private show(): void {
    if (!this.store || this.opened) {
      return;
    }
    this.opened = true;
    this.hadFocus = true;
    this.element.hidden = false;
    this.button.setAttribute("aria-expanded", "true");
    document.addEventListener("pointerdown", this.onPointerDown, true);
    document.addEventListener("keydown", this.onKeyDown);
    this.element.focus();
  }

  private close(restoreFocus = true): void {
    if (!this.opened) {
      this.hadFocus = false;
      return;
    }
    const restore = restoreFocus && this.hadFocus && !this.button.disabled;
    this.opened = false;
    this.hadFocus = false;
    this.element.hidden = true;
    this.button.setAttribute("aria-expanded", "false");
    document.removeEventListener("pointerdown", this.onPointerDown, true);
    document.removeEventListener("keydown", this.onKeyDown);
    if (restore) {
      this.button.focus();
    }
  }

  private readonly onPointerDown = (event: PointerEvent): void => {
    const target = event.target;
    if (!(target instanceof Node)) {
      return;
    }
    if (this.element.contains(target) || this.button.contains(target)) {
      return;
    }
    this.close(false);
  };

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === "Escape") {
      event.preventDefault();
      this.close();
    }
  };

  private syncStore(): void {
    const tabId = this.options.tabs.activeTabId();
    const store = tabId ? this.options.storeForTab(tabId) : null;
    if (store === this.store) {
      this.updateBadge();
      return;
    }

    this.unsubscribeStore?.();
    this.store = store;
    this.failureKey = store ? taskFailureKey(store.snapshot().tasks) : "";
    this.unsubscribeStore = store
      ? store.subscribe(() => this.updateBadge())
      : null;

    if (!store) {
      this.close(false);
      this.panel?.dispose();
      this.panel = null;
      this.element.replaceChildren();
      this.button.disabled = true;
      this.updateBadge();
      return;
    }

    this.button.disabled = false;
    this.panel?.dispose();
    this.panel = new TransferPanel({
      store,
      title: `传输 · ${this.options.tabs.titleFor(tabId ?? "")}`,
      onClose: () => this.close(),
      onError: this.options.onError,
    });
    this.element.replaceChildren(this.panel.element);
    if (this.opened) {
      this.element.focus();
    }
    this.updateBadge();
  }

  private updateBadge(): void {
    const state = this.store?.snapshot();
    const count = state?.activeCount ?? 0;
    const failed = state ? failedTaskCount(state.tasks) : 0;
    const key = state ? taskFailureKey(state.tasks) : "";
    if (key !== this.failureKey) {
      this.failureKey = key;
      if (key) {
        this.options.onError?.("传输失败，打开传输面板查看详情。");
      }
    }

    const showError = count === 0 && failed > 0;
    this.badge.textContent = showError ? "!" : String(count);
    this.badge.hidden = count === 0 && failed === 0;
    this.badge.classList.toggle("is-error", showError);
    this.button.classList.toggle("is-active", count > 0);
    const parts: string[] = [];
    if (count > 0) {
      parts.push(`${count} 个进行中`);
    }
    if (failed > 0) {
      parts.push(`${failed} 个失败`);
    }
    const label = parts.length > 0 ? `传输（${parts.join("，")}）` : "传输";
    this.button.title = label;
    this.button.setAttribute("aria-label", label);
    this.button.setAttribute("aria-expanded", String(this.opened));
  }
}
