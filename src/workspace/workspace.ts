/**
 * Workspace shell: dynamic tab bar, workspace panes and status bar.
 *
 * The controller mounts each terminal into the stable pane returned by
 * `paneFor`; switching tabs only toggles pane visibility, so xterm state and
 * scrollback survive. The home screen stays mounted outside this view;
 * `renderShell` hides it while a workspace tab is active.
 */

import { openMenu } from "../components/menu";
import type { Session, TerminalCloseCause } from "../ipc/types";
import { el, icon } from "../lib/dom";
import type { SftpPlacement } from "../sftp/placement";
import type { TransferStore } from "../sftp/transfer-store";
import { MAX_RECONNECT_ATTEMPTS } from "../terminal/reconnect";
import type { SplitDirection } from "./split-log";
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

/**
 * The slice of `SftpPanel` the workspace layout drives. Keeping it structural
 * lets tests use a fake panel while `main.ts` wires the real implementation.
 */
export interface SftpPanelLike {
  readonly element: HTMLElement;
  open(terminalId: string, initialPath?: string | null): void | Promise<void>;
  rebind(terminalId: string): void | Promise<void>;
  close(terminalId?: string | null): void;
  setCollapsed?(collapsed: boolean): void;
  setPlacement?(placement: SftpPlacement): void;
  readonly transferStore?: TransferStore | null;
  focusFilter?(): void;
  /** Best-effort OSC 7 navigation from terminal output. */
  followCwd?(cwd: string): void;
  /** Shows/clears the network-disconnect marker without clearing entries. */
  setDisconnected?(disconnected: boolean): void;
  /** Native drag-drop target resolution (logical/CSS coordinates). */
  dropAt?(paths: string[], x: number, y: number): void | Promise<void>;
  dragOverAt?(x: number, y: number): void;
  clearDropHighlight?(): void;
  /** The selected entry when it is a regular file; null otherwise. */
  selectedPath?(): string | null;
  /** The directory currently shown in the panel. */
  currentPath?(): string | null;
  dispose?(): void;
}

/** Structural slice of `SplitLogPane` the workspace layout drives. */
export interface SplitLogPaneLike {
  readonly element: HTMLElement;
  start(terminalId: string, path: string): Promise<void>;
  setDirection(direction: SplitDirection): void;
  setActive(visible: boolean): void;
  setConnection(terminalId: string | null, connected: boolean): void;
  close(): void;
  dispose(): void;
}

interface TerminalHead {
  readonly root: HTMLElement;
  readonly identity: HTMLElement;
  readonly cwd: HTMLElement;
}

export interface SplitPaneCallbacks {
  /** The pane's close button was used; the workspace removes the split. */
  onClose(): void;
  /** A non-fatal pane error, surfaced as a toast by the shell. */
  onError(message: string): void;
}

export interface WorkspaceViewOptions {
  /**
   * Closes a tab through the terminal controller (confirm/disconnect/dispose).
   * Falling back to a direct `removeTab` would leak a live terminal, so this
   * is required in the app shell; tests and isolated views may omit it.
   */
  onCloseTab?: (tabId: string) => void;
  /** Closes a group of tabs after the controller's single confirmation. */
  onCloseTabs?: (tabIds: string[]) => void;
  /** Manual reconnect from a disconnect/exited/error banner. */
  onReconnectTab?: (tabId: string) => void;
  /** Opens another terminal tab for the same saved connection profile. */
  onDuplicateTab?: (tabId: string) => void;
  /** Clears the tab's terminal viewport and scrollback (header button). */
  onClearTab?: (tabId: string) => void;
  /** Creates the left SFTP file panel for a tab (Task 6). */
  createSftpPanel?: (tabId: string) => SftpPanelLike | null;
  /** Creates the split log pane; omitted in isolated views/tests. */
  createSplitPane?: (callbacks: SplitPaneCallbacks) => SplitLogPaneLike;
  /** Prompts for a log path when the SFTP panel has no file selected. */
  promptSplitPath?: (defaultPath: string) => Promise<string | null>;
  /** Surfaces pane failures (toast in the app shell). */
  onSplitError?: (message: string) => void;
}

const STATUS_LABELS: Record<TabStatus, string> = {
  connecting: "连接中",
  connected: "已连接",
  disconnected: "已断开",
  error: "错误",
  exited: "已退出",
};

const CLOSE_CAUSE_LABELS: Record<TerminalCloseCause, string> = {
  user: "用户已关闭",
  remote_exit: "远端已退出",
  network: "网络连接中断",
  unknown: "连接异常中断",
};

const AUTH_LABELS: Record<Session["authType"], string> = {
  password: "密码认证",
  key: "密钥认证",
};

const EMPTY_TITLE = "打开一个会话开始";

const SFTP_WIDTH_STORAGE_KEY = "quickshell.sftp.width";
const SFTP_MIN_WIDTH = 18;
const SFTP_MAX_WIDTH = 40;
const SFTP_WIDTH_STEP = 2;

const SFTP_HEIGHT_STORAGE_KEY = "quickshell.sftp.height";
const SFTP_PLACEMENT_STORAGE_KEY = "quickshell.sftp.placement";
const SFTP_MIN_HEIGHT = 22;
const SFTP_MAX_HEIGHT = 55;
const SFTP_DEFAULT_HEIGHT = 35;
const SFTP_HEIGHT_STEP = 2;

const SPLIT_RATIO_STORAGE_KEY = "qs.split.ratio";
const SPLIT_DEFAULT_RATIO = 50;
const SPLIT_MIN_RATIO = 20;
const SPLIT_MAX_RATIO = 80;
const SPLIT_RATIO_STEP = 5;

function clampSftpWidth(percent: number): number {
  return Math.min(
    SFTP_MAX_WIDTH,
    Math.max(SFTP_MIN_WIDTH, Number.isFinite(percent) ? percent : 25),
  );
}

function readStoredSftpWidth(): number {
  try {
    const raw = localStorage.getItem(SFTP_WIDTH_STORAGE_KEY);
    if (raw === null) {
      return 25;
    }
    return clampSftpWidth(Number(raw));
  } catch {
    return 25;
  }
}

function storeSftpWidth(percent: number): void {
  try {
    localStorage.setItem(SFTP_WIDTH_STORAGE_KEY, String(percent));
  } catch {
    // Storage can be unavailable (private mode); the in-memory width still works.
  }
}

function clampSftpHeight(percent: number): number {
  return Math.min(
    SFTP_MAX_HEIGHT,
    Math.max(
      SFTP_MIN_HEIGHT,
      Number.isFinite(percent) ? percent : SFTP_DEFAULT_HEIGHT,
    ),
  );
}

function readStoredSftpHeight(): number {
  try {
    const raw = localStorage.getItem(SFTP_HEIGHT_STORAGE_KEY);
    if (raw === null) {
      return SFTP_DEFAULT_HEIGHT;
    }
    return clampSftpHeight(Number(raw));
  } catch {
    return SFTP_DEFAULT_HEIGHT;
  }
}

function storeSftpHeight(percent: number): void {
  try {
    localStorage.setItem(SFTP_HEIGHT_STORAGE_KEY, String(percent));
  } catch {
    // Storage can be unavailable (private mode); the in-memory height still works.
  }
}

function readStoredSftpPlacement(): SftpPlacement {
  try {
    return localStorage.getItem(SFTP_PLACEMENT_STORAGE_KEY) === "bottom"
      ? "bottom"
      : "left";
  } catch {
    return "left";
  }
}

function storeSftpPlacement(placement: SftpPlacement): void {
  try {
    localStorage.setItem(SFTP_PLACEMENT_STORAGE_KEY, placement);
  } catch {
    // Storage can be unavailable (private mode); the in-memory placement works.
  }
}

function clampSplitRatio(percent: number): number {
  return Math.min(
    SPLIT_MAX_RATIO,
    Math.max(
      SPLIT_MIN_RATIO,
      Number.isFinite(percent) ? percent : SPLIT_DEFAULT_RATIO,
    ),
  );
}

function readStoredSplitRatio(): number {
  try {
    const raw = localStorage.getItem(SPLIT_RATIO_STORAGE_KEY);
    if (raw === null) {
      return SPLIT_DEFAULT_RATIO;
    }
    return clampSplitRatio(Number(raw));
  } catch {
    return SPLIT_DEFAULT_RATIO;
  }
}

function storeSplitRatio(percent: number): void {
  try {
    localStorage.setItem(SPLIT_RATIO_STORAGE_KEY, String(percent));
  } catch {
    // Storage can be unavailable (private mode); the in-memory ratio works.
  }
}

export class WorkspaceView {
  readonly element: HTMLElement;
  readonly workspace: HTMLElement;
  readonly statusbar: HTMLElement;

  private readonly tabbarTabs: HTMLElement;
  private readonly empty: HTMLElement;
  private readonly panes = new Map<string, HTMLElement>();
  private readonly terminalSlots = new Map<string, HTMLElement>();
  private readonly sftpHosts = new Map<string, HTMLElement>();
  private readonly resizers = new Map<string, HTMLElement>();
  private readonly expandRails = new Map<string, HTMLElement>();
  private readonly sftpPanels = new Map<string, SftpPanelLike>();
  private readonly boundSftpTerminals = new Map<string, string>();
  private readonly splitPanes = new Map<string, SplitLogPaneLike>();
  private readonly splitDirections = new Map<string, SplitDirection>();
  private readonly splitResizers = new Map<string, HTMLElement>();
  private readonly collapsedSftp = new Set<string>();
  private readonly bannerKeys = new Map<string, string>();
  private readonly heads = new Map<string, TerminalHead>();
  private readonly cwds = new Map<string, string>();
  private readonly tabNodes = new Map<string, HTMLElement>();
  private readonly unsubscribeWorkspace: () => void;
  private readonly unsubscribeSessions: () => void;
  private tabbarIds = "\u0000uninitialized";
  private homeNode: HTMLElement | null = null;
  private widthPercent = readStoredSftpWidth();
  private heightPercent = readStoredSftpHeight();
  private placement: SftpPlacement = readStoredSftpPlacement();
  private splitPercent = readStoredSplitRatio();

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

  /**
   * The mounted terminal slot for a tab. The controller appends xterm here so
   * the left SFTP column keeps its width and the terminal fills the remainder.
   */
  paneFor(tabId: string): HTMLElement | null {
    return this.terminalSlots.get(tabId) ?? null;
  }

  /** The mounted SFTP panel for a tab (used by the native drag-drop router). */
  sftpPanelFor(tabId: string): SftpPanelLike | null {
    return this.sftpPanels.get(tabId) ?? null;
  }

  /** Current SFTP column width as a percentage of the pane. */
  get sftpWidthPercent(): number {
    return this.widthPercent;
  }

  /** Current SFTP panel placement; global for all tabs. */
  get sftpPlacement(): SftpPlacement {
    return this.placement;
  }

  /** Current bottom-panel height as a percentage of the pane. */
  get sftpHeightPercent(): number {
    return this.heightPercent;
  }

  /** Clamps and applies a new SFTP column width (18%–40%). */
  setSftpWidth(percent: number): number {
    const clamped = clampSftpWidth(percent);
    this.widthPercent = clamped;
    storeSftpWidth(clamped);
    if (this.placement === "left") {
      for (const host of this.sftpHosts.values()) {
        host.style.flexBasis = `${clamped}%`;
      }
      for (const resizer of this.resizers.values()) {
        resizer.setAttribute("aria-valuenow", String(clamped));
        resizer.setAttribute("aria-valuetext", `${clamped}%`);
      }
    }
    return clamped;
  }

  /** Clamps and applies a new bottom-panel height (22%–55%). */
  setSftpHeight(percent: number): number {
    const clamped = clampSftpHeight(percent);
    this.heightPercent = clamped;
    storeSftpHeight(clamped);
    if (this.placement === "bottom") {
      for (const host of this.sftpHosts.values()) {
        host.style.flexBasis = `${clamped}%`;
      }
      for (const resizer of this.resizers.values()) {
        resizer.setAttribute("aria-valuenow", String(clamped));
        resizer.setAttribute("aria-valuetext", `${clamped}%`);
      }
    }
    return clamped;
  }

  /** Switches every open pane between the left column and the bottom drawer. */
  setSftpPlacement(placement: SftpPlacement): SftpPlacement {
    this.placement = placement === "bottom" ? "bottom" : "left";
    storeSftpPlacement(this.placement);
    for (const tabId of this.panes.keys()) {
      this.applySftpPlacement(tabId);
    }
    return this.placement;
  }

  /** Collapses/expands one tab's SFTP column. */
  setSftpCollapsed(tabId: string, collapsed: boolean): void {
    this.applySftpCollapsed(tabId, collapsed);
  }

  isSftpCollapsed(tabId: string): boolean {
    return this.collapsedSftp.has(tabId);
  }

  /**
   * Terminal lifecycle hook: first bind opens the file panel, a changed
   * terminal id rebinds it (closing the old browsing session inside the panel).
   */
  bindTabSftp(
    tabId: string,
    terminalId: string,
    initialPath: string | null,
  ): void {
    const panel = this.sftpPanels.get(tabId);
    if (!panel) {
      return;
    }
    panel.setDisconnected?.(false);
    const previous = this.boundSftpTerminals.get(tabId) ?? null;
    this.boundSftpTerminals.set(tabId, terminalId);
    if (previous === null) {
      void panel.open(terminalId, initialPath);
      return;
    }
    if (previous !== terminalId) {
      void panel.rebind(terminalId);
    }
  }

  /** Terminal lifecycle hook: tab close/dispose releases the SFTP session. */
  unbindTabSftp(tabId: string, terminalId: string | null): void {
    const panel = this.sftpPanels.get(tabId);
    const bound = this.boundSftpTerminals.get(tabId) ?? null;
    this.boundSftpTerminals.delete(tabId);
    panel?.close(bound ?? terminalId);
  }

  /** Terminal output hook: shows the cwd in the header and follows it in SFTP. */
  followTabCwd(tabId: string, cwd: string): void {
    this.cwds.set(tabId, cwd);
    const head = this.heads.get(tabId);
    if (head) {
      head.cwd.textContent = cwd;
    }
    this.sftpPanelFor(tabId)?.followCwd?.(cwd);
  }

  /** Terminal lifecycle hook: marks the tree stale on network loss. */
  setTabSftpConnected(tabId: string, connected: boolean): void {
    this.sftpPanelFor(tabId)?.setDisconnected?.(!connected);
  }

  /** Whether this tab currently has a log split mounted. */
  isSplitOpen(tabId: string): boolean {
    return this.splitPanes.has(tabId);
  }

  /** Current split log size as a percentage of the terminal slot. */
  get splitRatioPercent(): number {
    return this.splitPercent;
  }

  /**
   * Opens (or reorients) the log split for a tab.
   *
   * With no explicit path the SFTP selection wins; an empty selection prompts,
   * seeded with the current SFTP directory. Reopening an existing split only
   * flips the axis and never restarts the tail.
   */
  async openSplitForTab(
    tabId: string,
    direction: SplitDirection,
    path?: string,
  ): Promise<void> {
    if (this.splitPanes.has(tabId)) {
      this.applySplitDirection(tabId, direction);
      return;
    }

    const findTab = (): WorkspaceTab | undefined =>
      this.workspaceStore.snapshot().tabs.find((item) => item.id === tabId);
    const tab = findTab();
    if (!tab || tab.status !== "connected" || tab.terminalId === null) {
      this.options.onSplitError?.("终端尚未连接，无法查看日志");
      return;
    }

    let target = path && path.length > 0 ? path : null;
    if (target === null) {
      target = this.sftpPanels.get(tabId)?.selectedPath?.() ?? null;
    }
    if (target === null) {
      if (!this.options.promptSplitPath) {
        this.options.onSplitError?.("请选择要查看的日志文件");
        return;
      }
      const current = this.sftpPanels.get(tabId)?.currentPath?.() ?? "/var/log/";
      const base = current.endsWith("/") ? current : `${current}/`;
      target = await this.options.promptSplitPath(base);
      if (target === null) {
        return;
      }
    }

    const currentTab = findTab();
    const slot = this.terminalSlots.get(tabId);
    if (
      !currentTab ||
      currentTab.status !== "connected" ||
      currentTab.terminalId === null ||
      !slot ||
      !this.options.createSplitPane
    ) {
      this.options.onSplitError?.("终端尚未连接，无法查看日志");
      return;
    }
    if (this.splitPanes.has(tabId)) {
      this.applySplitDirection(tabId, direction);
      return;
    }

    const pane = this.options.createSplitPane({
      onClose: () => this.closeSplitForTab(tabId),
      onError: (message) => this.options.onSplitError?.(message),
    });
    const resizer = this.createSplitResizer(tabId);
    this.splitPanes.set(tabId, pane);
    this.splitDirections.set(tabId, direction);
    this.splitResizers.set(tabId, resizer);
    slot.append(resizer, pane.element);
    this.applySplitDirection(tabId, direction);
    pane.setActive(this.workspaceStore.snapshot().activeTabId === tabId);

    try {
      await pane.start(currentTab.terminalId, target);
    } catch {
      // The pane already reported the message through `onError`; a split that
      // never started must not stay mounted.
      this.closeSplitForTab(tabId);
    }
  }

  /** Removes a tab's split, stopping its tail and releasing the DOM. */
  closeSplitForTab(tabId: string): void {
    const pane = this.splitPanes.get(tabId);
    if (!pane) {
      return;
    }
    this.splitPanes.delete(tabId);
    this.splitDirections.delete(tabId);
    const resizer = this.splitResizers.get(tabId);
    resizer?.remove();
    this.splitResizers.delete(tabId);
    const slot = this.terminalSlots.get(tabId);
    slot?.classList.remove("is-split-vertical", "is-split-horizontal");
    slot?.style.removeProperty("--qs-split-size");
    pane.dispose();
  }

  /** Applies a clamped split ratio to every open pane. */
  setSplitRatio(percent: number): number {
    this.splitPercent = clampSplitRatio(percent);
    storeSplitRatio(this.splitPercent);
    for (const tabId of this.splitPanes.keys()) {
      const slot = this.terminalSlots.get(tabId);
      if (slot) {
        this.applySplitSize(slot);
      }
      const resizer = this.splitResizers.get(tabId);
      const direction = this.splitDirections.get(tabId);
      if (resizer && direction) {
        this.configureSplitResizer(resizer, direction);
      }
    }
    return this.splitPercent;
  }

  private applySplitDirection(
    tabId: string,
    direction: SplitDirection,
  ): void {
    this.splitDirections.set(tabId, direction);
    const slot = this.terminalSlots.get(tabId);
    const resizer = this.splitResizers.get(tabId);
    const pane = this.splitPanes.get(tabId);
    if (!slot || !resizer || !pane) {
      return;
    }
    const vertical = direction === "vertical";
    slot.classList.toggle("is-split-vertical", vertical);
    slot.classList.toggle("is-split-horizontal", !vertical);
    this.applySplitSize(slot);
    this.configureSplitResizer(resizer, direction);
    pane.setDirection(direction);
  }

  private applySplitSize(slot: HTMLElement): void {
    slot.style.setProperty("--qs-split-size", `${this.splitPercent}%`);
  }

  private configureSplitResizer(
    resizer: HTMLElement,
    direction: SplitDirection,
  ): void {
    const vertical = direction === "vertical";
    resizer.setAttribute("aria-orientation", vertical ? "vertical" : "horizontal");
    resizer.setAttribute(
      "aria-label",
      vertical ? "调整日志分屏宽度" : "调整日志分屏高度",
    );
    resizer.setAttribute("aria-valuemin", String(SPLIT_MIN_RATIO));
    resizer.setAttribute("aria-valuemax", String(SPLIT_MAX_RATIO));
    resizer.setAttribute("aria-valuenow", String(this.splitPercent));
    resizer.setAttribute("aria-valuetext", `${this.splitPercent}%`);
    resizer.title = vertical
      ? "拖动或使用左右方向键调整日志宽度"
      : "拖动或使用上下方向键调整日志高度";
  }

  private createSplitResizer(tabId: string): HTMLElement {
    const resizer = el("div", "qs-split-resizer");
    resizer.tabIndex = 0;
    resizer.setAttribute("role", "separator");
    resizer.addEventListener("mousedown", (event) => {
      this.startSplitResize(tabId, event);
    });
    resizer.addEventListener("keydown", (event) => {
      this.handleSplitResizeKeydown(tabId, event);
    });
    return resizer;
  }

  private handleSplitResizeKeydown(
    tabId: string,
    event: KeyboardEvent,
  ): void {
    const direction = this.splitDirections.get(tabId);
    if (!direction) {
      return;
    }
    const step = event.shiftKey ? SPLIT_RATIO_STEP * 2.5 : SPLIT_RATIO_STEP;
    if (direction === "vertical") {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") {
        return;
      }
      event.preventDefault();
      const delta = event.key === "ArrowLeft" ? step : -step;
      this.setSplitRatio(this.splitPercent + delta);
      return;
    }
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") {
      return;
    }
    event.preventDefault();
    const delta = event.key === "ArrowUp" ? step : -step;
    this.setSplitRatio(this.splitPercent + delta);
  }

  private startSplitResize(tabId: string, event: MouseEvent): void {
    const slot = this.terminalSlots.get(tabId);
    const direction = this.splitDirections.get(tabId);
    if (!slot || !direction || event.button !== 0) {
      return;
    }
    const rect = slot.getBoundingClientRect();
    const vertical = direction === "vertical";
    if (vertical ? rect.width <= 0 : rect.height <= 0) {
      return;
    }
    event.preventDefault();

    const move = (moveEvent: MouseEvent): void => {
      const percent = vertical
        ? ((rect.right - moveEvent.clientX) / rect.width) * 100
        : ((rect.bottom - moveEvent.clientY) / rect.height) * 100;
      this.setSplitRatio(percent);
    };
    const stop = (): void => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", stop);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", stop);
  }

  /**
   * Rebuilds the tab bar only when tabs are added/removed. Status-only changes
   * update the existing dots in place, so focus survives connect/disconnect.
   */
  updateTabbar(): void {
    const { tabs, activeTabId } = this.workspaceStore.snapshot();
    const ids = tabs.map((tab) => tab.id).join("\u0000");
    if (ids !== this.tabbarIds) {
      this.tabbarIds = ids;
      this.homeNode = this.createHomeTab(false);
      this.tabNodes.clear();
      for (const tab of tabs) {
        this.tabNodes.set(tab.id, this.createTab(tab, false));
      }
      this.tabbarTabs.replaceChildren(
        this.homeNode,
        ...this.tabNodes.values(),
      );
    }

    this.updateTabbarState(tabs, activeTabId);
  }

  /** Applies active/status state without replacing tab nodes. */
  private updateTabbarState(tabs: WorkspaceTab[], activeTabId: string): void {
    if (this.homeNode) {
      const homeActive = activeTabId === HOME_TAB_ID;
      this.homeNode.classList.toggle("is-active", homeActive);
      this.homeNode.setAttribute("aria-selected", String(homeActive));
    }

    for (const tab of tabs) {
      const node = this.tabNodes.get(tab.id);
      if (!node) {
        continue;
      }
      const active = tab.id === activeTabId;
      const statusLabel = STATUS_LABELS[tab.status];
      node.classList.toggle("is-active", active);
      node.setAttribute("aria-selected", String(active));
      node.setAttribute("title", `${tab.title} · ${statusLabel}`);
      const dot = node.querySelector<HTMLElement>(".qs-status-dot");
      if (dot) {
        dot.className = `qs-status-dot is-${tab.status}`;
        dot.setAttribute("aria-label", statusLabel);
      }
    }
  }

  dispose(): void {
    this.unsubscribeWorkspace();
    this.unsubscribeSessions();
    for (const tabId of [...this.splitPanes.keys()]) {
      this.closeSplitForTab(tabId);
    }
    for (const panel of this.sftpPanels.values()) {
      panel.close();
      panel.dispose?.();
    }
    this.sftpPanels.clear();
    this.boundSftpTerminals.clear();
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
    tab.addEventListener("contextmenu", (event) => event.preventDefault());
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
    node.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      event.stopPropagation();
      const tabs = this.workspaceStore.snapshot().tabs;
      const index = tabs.findIndex((item) => item.id === tab.id);
      const left = tabs.slice(0, index).map((item) => item.id);
      const right = tabs.slice(index + 1).map((item) => item.id);
      const others = [...left, ...right];
      const current = tabs.find((item) => item.id === tab.id);
      const connected =
        current?.status === "connected" && current.terminalId !== null;
      const splitOpen = this.splitPanes.has(tab.id);
      const splitEntries = splitOpen && !connected
        ? [
            {
              label: "关闭分屏",
              iconId: "i-x",
              onSelect: () => this.closeSplitForTab(tab.id),
            },
          ]
        : [
            {
              label: "向右分屏查看日志",
              iconId: "i-columns",
              disabled: !connected,
              onSelect: () =>
                void this.openSplitForTab(tab.id, "vertical"),
            },
            {
              label: "向下分屏查看日志",
              iconId: "i-rows",
              disabled: !connected,
              onSelect: () =>
                void this.openSplitForTab(tab.id, "horizontal"),
            },
            ...(splitOpen
              ? [
                  {
                    label: "关闭分屏",
                    iconId: "i-x",
                    onSelect: () => this.closeSplitForTab(tab.id),
                  },
                ]
              : []),
            { separator: true as const },
          ];
      openMenu({
        entries: [
          ...splitEntries,
          {
            label: "关闭",
            iconId: "i-x",
            onSelect: () => this.requestClose(tab.id),
          },
          ...(this.options.onCloseTabs
            ? [
                {
                  label: "关闭左侧全部",
                  iconId: "i-chevron-left",
                  disabled: left.length === 0,
                  onSelect: () => this.options.onCloseTabs?.(left),
                },
                {
                  label: "关闭右侧全部",
                  iconId: "i-chevron-right",
                  disabled: right.length === 0,
                  onSelect: () => this.options.onCloseTabs?.(right),
                },
                {
                  label: "关闭其他选项卡",
                  iconId: "i-x",
                  disabled: others.length === 0,
                  onSelect: () => this.options.onCloseTabs?.(others),
                },
              ]
            : []),
          ...(this.options.onDuplicateTab
            ? [
                { separator: true as const },
                {
                  label: "复制新会话",
                  iconId: "i-copy",
                  onSelect: () => this.options.onDuplicateTab?.(tab.id),
                },
              ]
            : []),
        ],
        x: event.clientX,
        y: event.clientY,
        ariaLabel: "终端标签操作",
        returnFocus: () => (node.isConnected ? node : null),
      });
    });
    node.addEventListener("keydown", (event) => {
      // Let the nested close button handle its own Enter/Space activation.
      if (event.target !== node) {
        return;
      }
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
        this.closeSplitForTab(id);
        this.sftpPanels.get(id)?.close();
        this.sftpPanels.get(id)?.dispose?.();
        pane.remove();
        this.panes.delete(id);
        this.terminalSlots.delete(id);
        this.sftpHosts.delete(id);
        this.resizers.delete(id);
        this.expandRails.delete(id);
        this.sftpPanels.delete(id);
        this.boundSftpTerminals.delete(id);
        this.collapsedSftp.delete(id);
        this.bannerKeys.delete(id);
        this.heads.delete(id);
        this.cwds.delete(id);
      }
    }
    for (const tab of tabs) {
      if (!this.panes.has(tab.id)) {
        this.createPane(tab);
      }
    }

    for (const tab of tabs) {
      const slot = this.terminalSlots.get(tab.id);
      if (slot) {
        this.updateBanner(slot, tab);
      }
      const split = this.splitPanes.get(tab.id);
      if (split) {
        const terminalId = tab.terminalId;
        const connected = tab.status === "connected" && terminalId !== null;
        split.setConnection(connected ? terminalId : null, connected);
        // Capture the scroll position before the pane is hidden below.
        if (tab.id !== activeTabId) {
          split.setActive(false);
        }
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
    // Activate after the active pane is visible: hidden panes measure 0×0.
    this.splitPanes.get(activeTabId)?.setActive(true);
  }

  /** Creates the flex row: [SFTP panel][resizer][terminal slot]. */
  private createPane(tab: WorkspaceTab): void {
    const pane = el("div", "qs-workspace-pane");
    pane.dataset.tabId = tab.id;

    const expand = el("div", "qs-pane-sftp-expand");
    const expandButton = el("button", "qs-icon-btn qs-pane-sftp-expand-btn", [
      icon("i-panel-left"),
    ]);
    expandButton.type = "button";
    expandButton.setAttribute("aria-label", "展开文件树");
    expandButton.title = "展开文件树";
    expandButton.addEventListener("click", () => {
      this.setSftpCollapsed(tab.id, false);
    });
    expand.append(expandButton);
    expand.hidden = true;

    const host = el("div", "qs-pane-sftp");

    const resizer = el("div", "qs-pane-resizer");
    resizer.tabIndex = 0;
    resizer.setAttribute("role", "separator");
    resizer.addEventListener("mousedown", (event) => {
      this.startResize(tab.id, event);
    });
    resizer.addEventListener("keydown", (event) => {
      this.handleResizeKeydown(event);
    });

    const slot = el("div", "qs-workspace-terminal");
    slot.dataset.tabId = tab.id;

    const head = this.createTerminalHead(tab);
    slot.append(head.root);
    this.heads.set(tab.id, head);

    pane.append(expand, host, resizer, slot);
    this.panes.set(tab.id, pane);
    this.terminalSlots.set(tab.id, slot);
    this.sftpHosts.set(tab.id, host);
    this.resizers.set(tab.id, resizer);
    this.expandRails.set(tab.id, expand);

    const panel = this.options.createSftpPanel?.(tab.id) ?? null;
    if (panel) {
      this.sftpPanels.set(tab.id, panel);
      host.append(panel.element);
    } else {
      // Without a panel (isolated views/tests) the terminal keeps full width.
      host.hidden = true;
      resizer.hidden = true;
    }

    this.applySftpPlacement(tab.id);
  }

  /** Builds the terminal header: connection identity, cwd and the clear action. */
  private createTerminalHead(tab: WorkspaceTab): TerminalHead {
    const identity = el("span", "qs-terminal-head-identity");
    const cwd = el("span", "qs-terminal-head-cwd");

    const title = el("div", "qs-terminal-head-title", [
      icon("i-terminal", "qs-icon qs-terminal-head-icon"),
      identity,
      el("span", "qs-terminal-head-sep", ["·"]),
      cwd,
    ]);
    title.title = `${tab.title} 的终端`;

    const clearButton = el("button", "qs-terminal-head-btn", [
      icon("i-refresh", "qs-icon"),
      "清屏",
    ]);
    clearButton.type = "button";
    clearButton.title = "清空屏幕与回滚缓冲";
    clearButton.setAttribute("aria-label", "清屏");
    clearButton.addEventListener("click", () => {
      this.options.onClearTab?.(tab.id);
    });

    const root = el("div", "qs-terminal-head", [
      title,
      el("div", "qs-terminal-head-actions", [clearButton]),
    ]);

    const head: TerminalHead = { root, identity, cwd };
    this.applyTerminalHead(tab, head);
    return head;
  }

  /** Refreshes identity and cwd text without rebuilding the header. */
  private applyTerminalHead(tab: WorkspaceTab, head: TerminalHead): void {
    const session = this.sessionForTab(tab);
    head.identity.textContent = session
      ? `${session.user}@${session.host}:${session.port}`
      : tab.title;
    head.cwd.textContent = this.cwds.get(tab.id) ?? "~";
  }

  private renderTerminalHeads(): void {
    for (const [tabId, head] of this.heads) {
      const tab = this.workspaceStore.tabForId(tabId);
      if (tab) {
        this.applyTerminalHead(tab, head);
      }
    }
  }

  private sessionForTab(tab: WorkspaceTab): Session | undefined {
    return this.sessionSource
      .snapshot()
      .sessions.find((item) => item.id === tab.sessionId);
  }

  /** Applies the global placement and matching size to one mounted pane. */
  private applySftpPlacement(tabId: string): void {
    const pane = this.panes.get(tabId);
    const host = this.sftpHosts.get(tabId);
    const resizer = this.resizers.get(tabId);
    if (!pane || !host || !resizer) {
      return;
    }
    const bottom = this.placement === "bottom";
    const percent = bottom ? this.heightPercent : this.widthPercent;
    pane.classList.toggle("is-sftp-bottom", bottom);
    host.style.flexBasis = `${percent}%`;
    this.configureSftpResizer(resizer);
    this.sftpPanels.get(tabId)?.setPlacement?.(this.placement);
  }

  /** Updates the divider's axis, accessible range and tooltip. */
  private configureSftpResizer(resizer: HTMLElement): void {
    const bottom = this.placement === "bottom";
    const percent = bottom ? this.heightPercent : this.widthPercent;
    resizer.setAttribute(
      "aria-orientation",
      bottom ? "horizontal" : "vertical",
    );
    resizer.setAttribute(
      "aria-label",
      bottom ? "调整文件区高度" : "调整文件树宽度",
    );
    resizer.setAttribute(
      "aria-valuemin",
      String(bottom ? SFTP_MIN_HEIGHT : SFTP_MIN_WIDTH),
    );
    resizer.setAttribute(
      "aria-valuemax",
      String(bottom ? SFTP_MAX_HEIGHT : SFTP_MAX_WIDTH),
    );
    resizer.setAttribute("aria-valuenow", String(percent));
    resizer.setAttribute("aria-valuetext", `${percent}%`);
    resizer.title = bottom
      ? "拖动或使用上下方向键调整文件区高度"
      : "拖动或使用左右方向键调整文件树宽度";
  }

  private applySftpCollapsed(tabId: string, collapsed: boolean): void {
    const host = this.sftpHosts.get(tabId);
    const resizer = this.resizers.get(tabId);
    const rail = this.expandRails.get(tabId);
    const pane = this.panes.get(tabId);
    if (!host || !resizer || !rail || !pane) {
      return;
    }

    if (collapsed) {
      this.collapsedSftp.add(tabId);
    } else {
      this.collapsedSftp.delete(tabId);
    }
    const hasPanel = this.sftpPanels.has(tabId);
    host.hidden = collapsed || !hasPanel;
    resizer.hidden = collapsed || !hasPanel;
    rail.hidden = !collapsed || !hasPanel;
    pane.classList.toggle("is-sftp-collapsed", collapsed);
    // Keep the panel's own toolbar state in sync; its change callback is a
    // no-op once the panel is already at this collapsed value.
    this.sftpPanels.get(tabId)?.setCollapsed?.(collapsed);
  }

  /** Arrow keys move the divider; Shift accelerates the step. */
  private handleResizeKeydown(event: KeyboardEvent): void {
    if (this.placement === "bottom") {
      if (event.key !== "ArrowUp" && event.key !== "ArrowDown") {
        return;
      }
      event.preventDefault();
      const step = event.shiftKey ? SFTP_HEIGHT_STEP * 2.5 : SFTP_HEIGHT_STEP;
      const direction = event.key === "ArrowUp" ? 1 : -1;
      this.setSftpHeight(this.heightPercent + step * direction);
      return;
    }
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") {
      return;
    }
    event.preventDefault();
    const step = event.shiftKey ? SFTP_WIDTH_STEP * 2.5 : SFTP_WIDTH_STEP;
    const direction = event.key === "ArrowRight" ? 1 : -1;
    this.setSftpWidth(this.widthPercent + step * direction);
  }

  /** Drags the divider: width on the left, height in the bottom drawer. */
  private startResize(tabId: string, event: MouseEvent): void {
    const pane = this.panes.get(tabId);
    if (!pane || event.button !== 0) {
      return;
    }
    event.preventDefault();
    const rect = pane.getBoundingClientRect();
    const bottom = this.placement === "bottom";
    if (bottom ? rect.height <= 0 : rect.width <= 0) {
      return;
    }

    const move = (moveEvent: MouseEvent): void => {
      if (this.placement === "bottom") {
        const percent = ((rect.bottom - moveEvent.clientY) / rect.height) * 100;
        this.setSftpHeight(percent);
        return;
      }
      const percent = ((moveEvent.clientX - rect.left) / rect.width) * 100;
      this.setSftpWidth(percent);
    };
    const stop = (): void => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", stop);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", stop);
  }

  /** Adds/removes the per-pane close banner without touching xterm's host. */
  private updateBanner(pane: HTMLElement, tab: WorkspaceTab): void {
    const show =
      tab.status === "disconnected" ||
      tab.status === "exited" ||
      tab.status === "error";
    const existing = pane.querySelector<HTMLElement>(".qs-terminal-banner");

    if (!show) {
      if (existing) {
        existing.remove();
      }
      this.bannerKeys.delete(tab.id);
      return;
    }

    const key = JSON.stringify([
      tab.status,
      tab.closeCause,
      tab.exitStatus,
      tab.closeReason,
      tab.reconnectAttempt,
      tab.autoReconnect,
    ]);
    if (existing && this.bannerKeys.get(tab.id) === key) {
      return;
    }
    existing?.remove();

    const banner = createCloseBanner(tab, () => {
      this.options.onReconnectTab?.(tab.id);
    });
    pane.prepend(banner);
    this.bannerKeys.set(tab.id, key);
  }

  private renderStatusbar(): void {
    const { tabs, activeTabId } = this.workspaceStore.snapshot();
    const tab = tabs.find((item) => item.id === activeTabId);
    this.renderTerminalHeads();
    if (!tab) {
      this.statusbar.replaceChildren(statusGroup(["就绪"]));
      return;
    }

    const session = this.sessionForTab(tab);

    const name = el("span", "qs-statusbar-name", [tab.title]);
    const nameGroup = statusGroup([statusDot(tab.status), name]);

    const groups: HTMLElement[] = [nameGroup];

    if (session) {
      groups.push(
        statusGroup([icon("i-user", "qs-icon qs-statusbar-icon"), `${session.user}@${session.host}:${session.port}`]),
        statusGroup([
          icon(
            session.authType === "password" ? "i-lock" : "i-key",
            "qs-icon qs-statusbar-icon",
          ),
          AUTH_LABELS[session.authType],
        ]),
      );

      if (session.logEnabled || tab.logIntent !== null) {
        const enabled = tab.logIntent ?? session.logEnabled;
        const recording = enabled && tab.status === "connected";
        const label = recording ? "记录中" : enabled ? "已启用" : "已暂停";
        const logGroup = statusGroup([
          icon("i-log", "qs-icon qs-statusbar-icon"),
          `日志 ${label}`,
        ]);
        logGroup.classList.add("qs-statusbar-log");
        logGroup.classList.toggle("is-recording", recording);
        logGroup.classList.toggle("is-paused", !enabled);
        logGroup.title = `会话日志：${label}`;
        groups.push(logGroup);
      }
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
      "从会话管理选择一个会话建立连接。",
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

function closeBannerTitle(tab: WorkspaceTab): string {
  switch (tab.status) {
    case "exited":
      return "终端已退出";
    case "error":
      return "终端出错";
    default:
      return "连接已断开";
  }
}

function closeBannerAction(tab: WorkspaceTab): {
  label: string;
  iconId: string;
} {
  switch (tab.status) {
    case "exited":
      return { label: "重新打开", iconId: "i-play" };
    case "error":
      return { label: "重试", iconId: "i-refresh" };
    default:
      return { label: "重新连接", iconId: "i-refresh" };
  }
}

/** Builds the close/exited/error banner that sits above a pane's xterm host. */
function createCloseBanner(
  tab: WorkspaceTab,
  onReconnect: () => void,
): HTMLElement {
  const action = closeBannerAction(tab);
  const iconId = tab.status === "exited" ? "i-terminal" : "i-alert-triangle";

  const details: string[] = [];
  if (tab.closeCause) {
    details.push(CLOSE_CAUSE_LABELS[tab.closeCause]);
  }
  if (tab.exitStatus !== null) {
    details.push(`退出码 ${tab.exitStatus}`);
  }
  if (tab.closeReason) {
    details.push(tab.closeReason);
  }
  if (tab.reconnectAttempt > 0) {
    details.push(
      `自动重连 ${tab.reconnectAttempt}/${MAX_RECONNECT_ATTEMPTS}`,
    );
  }

  const button = el("button", "qs-btn qs-btn-sm qs-btn-secondary", [
    icon(action.iconId),
    action.label,
  ]);
  button.type = "button";
  button.addEventListener("click", onReconnect);

  const banner = el("div", `qs-terminal-banner is-${tab.status}`, [
    el("span", "qs-terminal-banner-icon", [icon(iconId)]),
    el("div", "qs-terminal-banner-main", [
      el("div", "qs-terminal-banner-title", [closeBannerTitle(tab)]),
      el("div", "qs-terminal-banner-detail", [
        details.join(" · ") || "连接已经结束",
      ]),
    ]),
    button,
  ]);
  banner.setAttribute("role", "status");
  banner.setAttribute("aria-live", "polite");
  return banner;
}
