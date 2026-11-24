/**
 * Workspace shell: dynamic tab bar, workspace panes and status bar.
 *
 * The controller mounts each terminal into the stable pane returned by
 * `paneFor`; switching tabs only toggles pane visibility, so xterm state and
 * scrollback survive. The home screen stays mounted outside this view;
 * `renderShell` hides it while a workspace tab is active.
 */

import type { Session } from "../ipc/types";
import { el, icon } from "../lib/dom";
import {
  HOME_TAB_ID,
  WorkspaceStore,
  type TabStatus,
  type WorkspaceTab,
} from "./store";

/** The app-store surface the status bar needs; avoids importing the whole store. */
export interface WorkspaceSessionSource {
  snapshot(): { sessions: readonly Session[] };
  subscribe(listener: () => void): () => void;
}

export interface WorkspaceViewOptions {
  /**
   * Closes a tab through the terminal controller (confirm/disconnect/dispose).
   * Falling back to a direct `removeTab` would leak a live terminal, so this
   * is required in the app shell; tests and isolated views may omit it.
   */
  onCloseTab?: (tabId: string) => void;
}

const STATUS_LABELS: Record<TabStatus, string> = {
  connecting: "连接中",
  connected: "已连接",
  disconnected: "已断开",
  error: "错误",
  exited: "已退出",
};

const AUTH_LABELS: Record<Session["authType"], string> = {
  password: "密码认证",
  key: "密钥认证",
};

const EMPTY_TITLE = "打开一个会话开始";

export class WorkspaceView {
  readonly element: HTMLElement;
  readonly workspace: HTMLElement;
  readonly statusbar: HTMLElement;

  private readonly tabbarTabs: HTMLElement;
  private readonly empty: HTMLElement;
  private readonly panes = new Map<string, HTMLElement>();
  private readonly unsubscribeWorkspace: () => void;
  private readonly unsubscribeSessions: () => void;
  private tabbarKey = "";

  constructor(
    private readonly workspaceStore: WorkspaceStore,
    private readonly sessionSource: WorkspaceSessionSource,
    private readonly options: WorkspaceViewOptions = {},
  ) {
    this.tabbarTabs = el("div", "qs-tabbar-tabs");
    this.tabbarTabs.setAttribute("role", "tablist");

    const tabbar = el("nav", "qs-tabbar", [
      el("div", "qs-tabbar-inner", [this.tabbarTabs]),
    ]);
    tabbar.setAttribute("aria-label", "工作区标签");

    this.workspace = el("div", "qs-workspace");
    this.statusbar = el("footer", "qs-statusbar");
    this.statusbar.setAttribute("aria-label", "连接状态");

    this.empty = createEmptyState();

    const body = el("div", "qs-workspace-body", [this.workspace, this.statusbar]);
    this.element = el("div", "qs-workspace-view", [tabbar, body]);

    this.unsubscribeWorkspace = this.workspaceStore.subscribe(() => this.render());
    this.unsubscribeSessions = this.sessionSource.subscribe(() => this.renderStatusbar());
    this.render();
  }

  /** Switches to the fixed home tab. */
  showHome(): void {
    this.workspaceStore.focusTab(HOME_TAB_ID);
  }

  /** Switches to an open tab; unknown ids are ignored by the store. */
  showTab(tabId: string): void {
    this.workspaceStore.focusTab(tabId);
  }

  /** The mounted pane for a tab, ready for the controller to append xterm. */
  paneFor(tabId: string): HTMLElement | null {
    return this.panes.get(tabId) ?? null;
  }

  /** Rebuilds the tab bar from the current store snapshot. */
  updateTabbar(): void {
    const { tabs, activeTabId } = this.workspaceStore.snapshot();
    const key = JSON.stringify([
      activeTabId,
      tabs.map((tab) => [tab.id, tab.title, tab.status]),
    ]);
    if (key === this.tabbarKey) {
      return;
    }
    this.tabbarKey = key;

    const home = this.createHomeTab(activeTabId === HOME_TAB_ID);
    this.tabbarTabs.replaceChildren(home, ...tabs.map((tab) => this.createTab(tab, tab.id === activeTabId)));
  }

  dispose(): void {
    this.unsubscribeWorkspace();
    this.unsubscribeSessions();
  }

  /** Routes close requests through the controller when one is wired. */
  private requestClose(tabId: string): void {
    if (this.options.onCloseTab) {
      this.options.onCloseTab(tabId);
      return;
    }
    this.workspaceStore.removeTab(tabId);
  }

  private render(): void {
    const { tabs, activeTabId } = this.workspaceStore.snapshot();
    const isHome = activeTabId === HOME_TAB_ID;

    this.element.classList.toggle("is-home", isHome);
    this.updateTabbar();
    this.syncPanes(tabs, activeTabId);
    this.renderStatusbar();
  }

  private createHomeTab(active: boolean): HTMLElement {
    const tab = el("div", active ? "qs-tab qs-tab-home is-active" : "qs-tab qs-tab-home", [
      icon("i-home"),
      "会话管理",
    ]);
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-selected", String(active));
    tab.tabIndex = 0;
    tab.addEventListener("click", () => this.showHome());
    tab.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        this.showHome();
      }
    });
    return tab;
  }

  private createTab(tab: WorkspaceTab, active: boolean): HTMLElement {
    const statusLabel = STATUS_LABELS[tab.status];
    const dot = el("span", `qs-status-dot is-${tab.status}`);
    dot.setAttribute("aria-label", statusLabel);

    const title = el("span", "qs-tab-title", [tab.title]);
    const close = el("button", "qs-tab-close", [icon("i-x")]);
    close.type = "button";
    close.setAttribute("aria-label", `关闭 ${tab.title}`);
    close.addEventListener("click", (event) => {
      event.stopPropagation();
      this.requestClose(tab.id);
    });

    const node = el(
      "div",
      active ? "qs-tab qs-tab-terminal is-active" : "qs-tab qs-tab-terminal",
      [dot, title, close],
    );
    node.dataset.tabId = tab.id;
    node.setAttribute("role", "tab");
    node.setAttribute("aria-selected", String(active));
    node.setAttribute("title", `${tab.title} · ${statusLabel}`);
    node.tabIndex = 0;
    node.addEventListener("click", () => this.showTab(tab.id));
    node.addEventListener("auxclick", (event) => {
      if (event.button === 1) {
        event.preventDefault();
        this.requestClose(tab.id);
      }
    });
    node.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        this.showTab(tab.id);
      }
    });
    return node;
  }

  /**
   * Keeps one stable pane per tab; the controller mounts xterm into it once,
   * and switching tabs only toggles visibility (scrollback/selection survive).
   */
  private syncPanes(tabs: WorkspaceTab[], activeTabId: string): void {
    const open = new Set(tabs.map((tab) => tab.id));
    for (const [id, pane] of this.panes) {
      if (!open.has(id)) {
        pane.remove();
        this.panes.delete(id);
      }
    }
    for (const tab of tabs) {
      if (!this.panes.has(tab.id)) {
        const pane = el("div", "qs-workspace-pane");
        pane.dataset.tabId = tab.id;
        this.panes.set(tab.id, pane);
      }
    }

    if (this.empty.parentElement !== this.workspace) {
      this.workspace.append(this.empty);
    }
    this.empty.hidden = tabs.length > 0;
    for (const [id, pane] of this.panes) {
      if (pane.parentElement !== this.workspace) {
        this.workspace.append(pane);
      }
      pane.hidden = id !== activeTabId;
    }
  }

  private renderStatusbar(): void {
    const { tabs, activeTabId } = this.workspaceStore.snapshot();
    const tab = tabs.find((item) => item.id === activeTabId);
    if (!tab) {
      this.statusbar.replaceChildren(statusGroup(["就绪"]));
      return;
    }

    const session = this.sessionSource
      .snapshot()
      .sessions.find((item) => item.id === tab.sessionId);

    const name = el("span", "qs-statusbar-name", [tab.title]);
    const nameGroup = statusGroup([statusDot(tab.status), name]);

    const groups: HTMLElement[] = [nameGroup];

    if (session) {
      groups.push(
        statusGroup([icon("i-user", "qs-icon qs-statusbar-icon"), `${session.user}@${session.host}:${session.port}`]),
        statusGroup([icon("i-key", "qs-icon qs-statusbar-icon"), AUTH_LABELS[session.authType]]),
      );
    }

    groups.push(statusGroup([STATUS_LABELS[tab.status]]));
    groups.push(el("div", "qs-statusbar-spacer"));
    groups.push(
      statusGroup([
        el("span", "qs-statusbar-size", [`${tab.cols} × ${tab.rows}`]),
      ]),
    );

    this.statusbar.replaceChildren(...groups);
  }
}

/** Creates the workspace view bound to the workspace and session stores. */
export function createWorkspaceView(
  workspaceStore: WorkspaceStore,
  sessionSource: WorkspaceSessionSource,
  options: WorkspaceViewOptions = {},
): WorkspaceView {
  return new WorkspaceView(workspaceStore, sessionSource, options);
}

function createEmptyState(): HTMLElement {
  return el("div", "qs-workspace-empty", [
    el("div", "qs-workspace-empty-icon", [icon("i-terminal")]),
    el("div", "qs-workspace-empty-title", [EMPTY_TITLE]),
    el("div", "qs-workspace-empty-desc", [
      "从会话管理选择一个会话，或使用快速连接建立临时连接。",
    ]),
  ]);
}

function statusGroup(children: Array<Node | string>): HTMLElement {
  return el("div", "qs-statusbar-group", children);
}

function statusDot(status: TabStatus): HTMLElement {
  const dot = el("span", `qs-status-dot is-${status}`);
  dot.setAttribute("aria-label", STATUS_LABELS[status]);
  return dot;
}
