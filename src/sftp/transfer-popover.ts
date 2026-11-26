/**
 * Topbar transfer button and non-modal popover bound to the active tab's
 * per-tab TransferStore. The popover owns open/close, focus, Escape and
 * outside-click handling; the TransferPanel owns the task list.
 */

import { el, icon } from "../lib/dom";
import { TransferPanel } from "./transfer-panel";
import type { TransferStore } from "./transfer-store";

/** The tab surface the popover needs; main.ts adapts WorkspaceStore to it. */
export interface TransferPopoverTabs {
  activeTabId(): string | null;
  titleFor(tabId: string): string;
  subscribe(listener: () => void): () => void;
}

export interface TransferPopoverOptions {
  storeForTab: (tabId: string) => TransferStore | null;
  tabs: TransferPopoverTabs;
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
  private open = false;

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

  private toggle(): void {
    if (this.open) {
      this.close();
    } else {
      this.show();
    }
  }

  private show(): void {
    if (!this.store || this.open) {
      return;
    }
    this.open = true;
    this.element.hidden = false;
    this.button.setAttribute("aria-expanded", "true");
    document.addEventListener("pointerdown", this.onPointerDown, true);
    document.addEventListener("keydown", this.onKeyDown);
    this.element.focus();
  }

  private close(restoreFocus = true): void {
    if (!this.open) {
      return;
    }
    const focusInside = this.element.contains(document.activeElement);
    this.open = false;
    this.element.hidden = true;
    this.button.setAttribute("aria-expanded", "false");
    document.removeEventListener("pointerdown", this.onPointerDown, true);
    document.removeEventListener("keydown", this.onKeyDown);
    if (restoreFocus && focusInside) {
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
    });
    this.element.replaceChildren(this.panel.element);
    if (this.open) {
      this.element.focus();
    }
    this.updateBadge();
  }

  private updateBadge(): void {
    const count = this.store?.snapshot().activeCount ?? 0;
    this.badge.textContent = String(count);
    this.badge.hidden = count === 0;
    this.button.classList.toggle("is-active", count > 0);
    const label = count > 0 ? `传输（${count} 个进行中）` : "传输";
    this.button.title = label;
    this.button.setAttribute("aria-label", label);
    this.button.setAttribute("aria-expanded", String(this.open));
  }
}
