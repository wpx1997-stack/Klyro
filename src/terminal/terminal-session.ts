/**
 * Frontend terminal lifecycle controller.
 *
 * Owns the mapping between workspace tabs and backend `terminalId`s: opening a
 * session (including unknown-host trust), mounting/resizing xterm, forwarding
 * input, classifying close events, auto/manual reconnect and tab teardown.
 *
 * Design points from §7.2 / §8 / §9.3–9.4:
 * - xterm and both Channels exist before `connect_session` is invoked, so the
 *   first bytes are buffered instead of dropped.
 * - The workspace tab is created only after the connect promise succeeds; a
 *   fast `Closed` event before that success never yields a "connected" tab.
 * - Every connect attempt has a generation; stale data/events and late
 *   terminalIds are ignored/disconnected instead of resurrecting a dead tab.
 * - Startup commands are sent by the frontend after the first output chunk.
 */

import { confirmDialog } from "../components/confirm-dialog";
import type { AppApi } from "../ipc/commands";
import { toIpcError } from "../ipc/errors";
import type {
  AppSettings,
  ConnectSessionRequest,
  ConnectSessionResult,
  Session,
  TerminalCloseCause,
  TerminalEvent,
  TrustedHostKey,
} from "../ipc/types";
import {
  hostKeyInfoFromError,
  MAX_TRUST_PROMPTS,
  type HostKeyInfo,
} from "../lib/connection-flow";
import { el, showToast, type ToastKind } from "../lib/dom";
import { DEFAULT_SETTINGS } from "../lib/settings-draft";
import { parseOsc7 } from "../sftp/osc7";
import { confirmUnknownHostKey } from "../views/host-key-dialog";
import {
  HOME_TAB_ID,
  type TabStatus,
  type WorkspaceStore,
  type WorkspaceTab,
} from "../workspace/store";
import { reconnectDelayMs, shouldAutoReconnect } from "./reconnect";
import { startupCommands } from "./startup";

export type TerminalApi = Pick<
  AppApi,
  "connectSession" | "terminalWrite" | "terminalResize" | "disconnectTerminal"
>;

/**
 * The slice of `TerminalView` the controller needs. Keeping it structural lets
 * tests inject a fake without constructing xterm/WebGL.
 */
export interface TerminalViewLike {
  readonly terminal: {
    readonly cols: number;
    readonly rows: number;
    onData(listener: (data: string) => void): { dispose(): void };
    onResize(
      listener: (size: { cols: number; rows: number }) => void,
    ): { dispose(): void };
    focus(): void;
  };
  write(data: ArrayBuffer): void;
  fit(): void;
  focus(): void;
  clear(): void;
  dispose(): void;
  setSettings(settings: AppSettings): void;
  setTheme(): void;
}

export interface WorkspacePaneSource {
  paneFor(tabId: string): HTMLElement | null;
}

/**
 * SFTP browsing lifecycle owned by the workspace view. The controller notifies
 * it when a terminal is first bound, re-bound after reconnect, or torn down.
 * Shell exit deliberately does not unbind it: the browsing session stays usable.
 */
export interface SftpTabLifecycle {
  bindTabSftp(
    tabId: string,
    terminalId: string,
    initialPath: string | null,
  ): void;
  unbindTabSftp(tabId: string, terminalId: string | null): void;
  /** Best-effort OSC 7 cwd notification for the active terminal output. */
  followTabCwd?(tabId: string, cwd: string): void;
  /** Marks/clears the tree's network-disconnect state. */
  setTabSftpConnected?(tabId: string, connected: boolean): void;
}

type TimerId = number;

export interface TerminalControllerOptions {
  api: TerminalApi;
  workspaceStore: WorkspaceStore;
  workspaceView: WorkspacePaneSource;
  /** Optional SFTP panel lifecycle (absent in terminal-only tests). */
  sftp?: SftpTabLifecycle;
  /** Falls back to the backend defaults when settings are not loaded yet. */
  getSettings?: () => AppSettings | null | undefined;
  /** Looks up the current saved session so reconnect uses fresh settings. */
  getSession?: (sessionId: string) => Session | undefined;
  /** Fires after a terminal connects so the app can reload `lastConnectedAt`. */
  onConnected?: (sessionId: string) => void;
  /** Injected so unit tests can use a fake instead of real xterm/WebGL. */
  createView: (container: HTMLElement, settings: AppSettings) => TerminalViewLike;
  /** Defaults to the shared `confirmDialog`. */
  confirmClose?: (tab: WorkspaceTab) => Promise<boolean>;
  /** One confirmation for closing several tabs at once. */
  confirmBulkClose?: (tabs: WorkspaceTab[]) => Promise<boolean>;
  /** Defaults to `confirmUnknownHostKey` (the shared fingerprint dialog). */
  confirmHostKey?: (info: HostKeyInfo) => Promise<boolean>;
  notify?: (kind: ToastKind, title: string, detail?: string) => void;
  schedule?: (callback: () => void, delayMs: number) => TimerId;
  cancel?: (timerId: TimerId) => void;
  /** Override for deterministic tab ids in tests. */
  createTabId?: (result: ConnectSessionResult) => string;
}

/** Backend PTY limits (`normalize_terminal_size` in klyro-core). */
const MIN_TERMINAL_SIZE = 2;
const MAX_TERMINAL_SIZE = 500;

/**
 * Clamps a requested terminal size to the PTY range, falling back to 80×24
 * when xterm has no meaningful value yet (hidden/zero-sized host).
 */
export function normalizeTerminalSize(
  cols: number,
  rows: number,
): { cols: number; rows: number } {
  const clamp = (value: number, fallback: number): number => {
    const integer = Math.trunc(value);
    if (!Number.isFinite(integer) || integer <= 0) {
      return fallback;
    }
    return Math.min(MAX_TERMINAL_SIZE, Math.max(MIN_TERMINAL_SIZE, integer));
  };
  return { cols: clamp(cols, 80), rows: clamp(rows, 24) };
}

/** Maps a backend close cause to the tab status shown in the UI. */
export function statusForCloseCause(cause: TerminalCloseCause): TabStatus {
  return cause === "remote_exit" ? "exited" : "disconnected";
}

/** Errors that mean retrying automatically would be wrong or useless. */
function isFatalReconnectError(code: string): boolean {
  return (
    code === "auth" ||
    code === "key" ||
    code === "host_key_mismatch" ||
    code === "unknown_host_key" ||
    code === "unsupported" ||
    code === "not_found"
  );
}

interface ConnectBridge {
  session: Session;
  view: TerminalViewLike;
  host: HTMLElement;
  /** Tab generation, or the pre-tab open generation while connecting. */
  generation: number;
  /** Set once the tab exists. */
  tabId: string | null;
  terminalId: string | null;
  /** Whether this is the tab's first successful connect (startCommand gate). */
  firstConnect: boolean;
  firstDataSeen: boolean;
  /** Trailing partial OSC 7 bytes carried between output chunks. */
  oscCarry: Uint8Array;
  startupSent: boolean;
  closed: boolean;
  closeCause: TerminalCloseCause | null;
  closeExitStatus: number | null;
  closeReason: string | null;
  connectedSize: { cols: number; rows: number } | null;
  input: { dispose(): void } | null;
  resize: { dispose(): void } | null;
  disposed: boolean;
  ioErrorNotified: boolean;
}

interface ReconnectOptions {
  auto?: boolean;
}

function encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function encodeBytes(text: string): number[] {
  return Array.from(encode(text));
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

/**
 * Coordinates workspace tabs with live backend terminals.
 *
 * All asynchronous continuations re-check their generation before touching
 * the store, so closing a tab or starting a new reconnect makes old results
 * harmless (late terminalIds are disconnected best-effort).
 */
export class TerminalController {
  private readonly api: TerminalApi;
  private readonly workspaceStore: WorkspaceStore;
  private readonly workspaceView: WorkspacePaneSource;
  private readonly sftp: SftpTabLifecycle | undefined;
  private readonly getSettings: () => AppSettings | null | undefined;
  private readonly getSession: (sessionId: string) => Session | undefined;
  private readonly onConnected: (sessionId: string) => void;
  private readonly createView: (
    container: HTMLElement,
    settings: AppSettings,
  ) => TerminalViewLike;
  private readonly confirmClose: (tab: WorkspaceTab) => Promise<boolean>;
  private readonly confirmBulkClose: (tabs: WorkspaceTab[]) => Promise<boolean>;
  private readonly confirmHostKey: (info: HostKeyInfo) => Promise<boolean>;
  private readonly notify: (
    kind: ToastKind,
    title: string,
    detail?: string,
  ) => void;
  private readonly schedule: (callback: () => void, delayMs: number) => TimerId;
  private readonly cancel: (timerId: TimerId) => void;
  private readonly createTabId: (result: ConnectSessionResult) => string;

  /** Live tab id → current connect bridge. */
  private readonly bridges = new Map<string, ConnectBridge>();
  /** Every live xterm (including a hidden pre-connect view). */
  private readonly views = new Set<TerminalViewLike>();
  /** Monotonic generation per tab id; bumping invalidates stale callbacks. */
  private readonly generations = new Map<string, number>();
  /** Generation per session while the first tab is still being connected. */
  private readonly openGenerations = new Map<string, number>();
  private readonly timers = new Map<string, TimerId>();
  /** Tabs currently running close teardown; second clicks are no-ops. */
  private readonly closingTabs = new Set<string>();
  /** In-flight close per tab, so session deletion can await it. */
  private readonly closeOperations = new Map<string, Promise<void>>();
  private readonly unsubscribeWorkspace: () => void;
  private lastActiveTabId: string;
  private disposed = false;

  constructor(options: TerminalControllerOptions) {
    this.api = options.api;
    this.workspaceStore = options.workspaceStore;
    this.workspaceView = options.workspaceView;
    this.sftp = options.sftp;
    this.getSettings = options.getSettings ?? (() => DEFAULT_SETTINGS);
    this.getSession = options.getSession ?? (() => undefined);
    this.onConnected = options.onConnected ?? (() => {});
    this.createView = options.createView;
    this.confirmClose =
      options.confirmClose ?? ((tab) => this.defaultConfirmClose(tab));
    this.confirmBulkClose =
      options.confirmBulkClose ??
      ((tabs) => this.defaultConfirmBulkClose(tabs));
    this.confirmHostKey =
      options.confirmHostKey ?? ((info) => confirmUnknownHostKey(info));
    this.notify = options.notify ?? showToast;
    this.schedule =
      options.schedule ??
      ((callback, delayMs) => window.setTimeout(callback, delayMs));
    this.cancel = options.cancel ?? ((timerId) => window.clearTimeout(timerId));
    this.createTabId =
      options.createTabId ?? ((result) => `tab-${result.terminalId}`);

    this.lastActiveTabId = this.workspaceStore.activeTabId;
    this.unsubscribeWorkspace = this.workspaceStore.subscribe(() => {
      this.handleActiveTabChange();
    });
  }

  /**
   * Opens a new terminal for a saved session. A saved connection profile can
   * back several independent terminal tabs.
   * Failures (including a rejected fingerprint) leave no tab behind.
   */
  async openSession(session: Session): Promise<void> {
    if (this.disposed) {
      return;
    }

    if (this.workspaceStore.connectingSessions.has(session.id)) {
      return;
    }

    const generation = this.bumpOpenGeneration(session.id);
    this.workspaceStore.beginConnect(session.id);

    const settings = this.settings();
    const host = el("div", "qs-terminal-host");
    let view: TerminalViewLike;
    try {
      view = this.createView(host, settings);
    } catch (error) {
      this.workspaceStore.endConnect(session.id);
      if (this.openGenerations.get(session.id) === generation) {
        this.openGenerations.delete(session.id);
      }
      this.notify("error", "无法创建终端", toIpcError(error).message);
      return;
    }

    const bridge = this.createBridge(session, view, host, generation, null, true);
    try {
      const result = await this.connectWithTrust(session, bridge, true);
      this.workspaceStore.endConnect(session.id);

      if (!this.isOpenCurrent(session.id, generation)) {
        this.abandonBridge(bridge, result.terminalId);
        return;
      }

      this.openGenerations.delete(session.id);
      this.mountBridge(bridge, result);
      this.onConnected(session.id);
    } catch (error) {
      this.workspaceStore.endConnect(session.id);
      this.disposeBridge(bridge);
      if (this.isOpenCurrent(session.id, generation)) {
        this.openGenerations.delete(session.id);
        this.notify("error", "打开终端失败", toIpcError(error).message);
      }
    }
  }

  /**
   * Reconnects an existing tab, keeping its xterm buffer. The old terminalId is
   * disconnected best-effort; a late result is discarded by generation.
   */
  async reconnect(tabId: string, options: ReconnectOptions = {}): Promise<void> {
    if (this.disposed || this.closingTabs.has(tabId)) {
      return;
    }
    const tab = this.workspaceStore.tabForId(tabId);
    const previous = this.bridges.get(tabId);
    if (!tab || !previous) {
      return;
    }

    this.clearReconnectTimer(tabId);
    const generation = this.bumpGeneration(tabId);
    // Re-read the saved session so edits made while the tab is open (startup
    // commands, auto-reconnect, display name) take effect on reconnect.
    const session = this.getSession(previous.session.id) ?? previous.session;
    this.workspaceStore.setTitle(tabId, session.name);
    this.workspaceStore.setAutoReconnect(tabId, session.autoReconnect);

    previous.input?.dispose();
    previous.input = null;
    previous.resize?.dispose();
    previous.resize = null;
    previous.disposed = true;

    const bridge = this.createBridge(
      session,
      previous.view,
      previous.host,
      generation,
      tabId,
      false,
    );
    this.bridges.set(tabId, bridge);

    this.workspaceStore.setStatus(tabId, "connecting");
    this.workspaceStore.setTerminalId(tabId, null);
    this.workspaceStore.clearCloseInfo(tabId);
    if (!options.auto) {
      this.workspaceStore.setReconnectAttempt(tabId, 0);
    }

    await this.safeDisconnect(tab.terminalId);
    if (!this.isBridgeCurrent(bridge)) {
      return;
    }

    try {
      const result = await this.connectWithTrust(
        session,
        bridge,
        options.auto !== true,
      );
      if (!this.isBridgeCurrent(bridge)) {
        await this.safeDisconnect(result.terminalId);
        return;
      }

      bridge.terminalId = result.terminalId;
      const size = bridge.connectedSize ?? {
        cols: result.cols,
        rows: result.rows,
      };
      this.workspaceStore.setTerminalId(tabId, result.terminalId);
      this.workspaceStore.setSize(tabId, size.cols, size.rows);

      if (bridge.closed) {
        // A very fast close after reconnect: never report the tab as connected.
        const cause = bridge.closeCause ?? "unknown";
        this.workspaceStore.setTerminalId(tabId, null);
        this.workspaceStore.setStatus(tabId, statusForCloseCause(cause));
        this.workspaceStore.setCloseInfo(tabId, {
          cause,
          exitStatus: bridge.closeExitStatus,
          reason: bridge.closeReason,
        });
        this.scheduleAutoReconnect(tabId, cause);
        return;
      }

      this.workspaceStore.setStatus(tabId, "connected");
      this.workspaceStore.setReconnectAttempt(tabId, 0);
      this.workspaceStore.clearCloseInfo(tabId);
      this.sftp?.bindTabSftp(tabId, result.terminalId, session.defaultPath);
      this.writeViewText(previous.view, "\r\n[已重新连接]\r\n");
      this.fitAndResize(tabId, bridge);
      // A hidden tab may have been fitted while reconnecting; the new PTY must
      // receive the current size even when xterm emitted no fresh onResize.
      const viewSize = normalizeTerminalSize(
        bridge.view.terminal.cols,
        bridge.view.terminal.rows,
      );
      this.sendResize(bridge, viewSize.cols, viewSize.rows);
      previous.view.focus();
      // The first output may have arrived while terminalId was still unknown.
      this.sendStartup(bridge);
      this.onConnected(session.id);
    } catch (error) {
      if (!this.isBridgeCurrent(bridge)) {
        return;
      }
      const ipcError = toIpcError(error);
      bridge.closed = true;
      bridge.startupSent = true;
      this.workspaceStore.setTerminalId(tabId, null);
      this.workspaceStore.setStatus(
        tabId,
        options.auto ? "disconnected" : "error",
      );
      this.workspaceStore.setCloseInfo(tabId, {
        cause: options.auto ? "network" : "unknown",
        exitStatus: null,
        reason: ipcError.message,
      });

      const retryable =
        options.auto === true &&
        !isFatalReconnectError(ipcError.code) &&
        this.canAutoReconnect(tabId, "network");
      if (retryable) {
        this.scheduleAutoReconnect(tabId, "network");
      } else {
        this.notify("error", "终端重连失败", ipcError.message);
      }
    }
  }

  /**
   * Closes a tab: confirmation, disconnect, dispose xterm, remove the tab.
   * Teardown follows the mandated order so a throw in the view/host teardown
   * can never leave the SSH/PTY connected. Repeat clicks are ignored.
   *
   * `confirm: false` is used by session deletion, which already asked the user
   * to delete the session (and must not stack a second close confirmation).
   */
  async closeTab(
    tabId: string,
    options: { confirm?: boolean } = {},
  ): Promise<void> {
    const tab = this.workspaceStore.tabForId(tabId);
    if (!tab || this.closingTabs.has(tabId)) {
      return;
    }
    this.closingTabs.add(tabId);
    const operation = this.performCloseTab(tab, options);
    this.closeOperations.set(tabId, operation);
    try {
      await operation;
    } finally {
      this.closingTabs.delete(tabId);
      if (this.closeOperations.get(tabId) === operation) {
        this.closeOperations.delete(tabId);
      }
    }
  }

  private async performCloseTab(
    tab: WorkspaceTab,
    options: { confirm?: boolean },
  ): Promise<void> {
    const tabId = tab.id;
    if (
      options.confirm !== false &&
      this.settings().confirmClose &&
      tab.status === "connected"
    ) {
      const confirmed = await this.confirmClose(tab);
      if (!confirmed) {
        return;
      }
      // The tab may have closed itself while the dialog was open.
      if (!this.workspaceStore.tabForId(tabId)) {
        return;
      }
    }

    this.clearReconnectTimer(tabId);
    this.bumpGeneration(tabId);
    this.generations.delete(tabId);
    const bridge = this.bridges.get(tabId);
    this.bridges.delete(tabId);
    if (bridge) {
      bridge.disposed = true;
      bridge.input?.dispose();
      bridge.input = null;
      bridge.resize?.dispose();
      bridge.resize = null;
      this.views.delete(bridge.view);
    }

    const terminalId =
      this.workspaceStore.tabForId(tabId)?.terminalId ?? tab.terminalId;
    // Design §3.8: release the browsing session before disconnecting the PTY.
    this.sftp?.unbindTabSftp(tabId, terminalId);
    await this.safeDisconnect(terminalId);
    try {
      bridge?.view.dispose();
    } finally {
      bridge?.host.remove();
      this.workspaceStore.removeTab(tabId);
    }
  }

  /**
   * Closes several tabs after one confirmation (when `confirmClose` is on and
   * at least one of them is connected). Unknown or already-closed ids are
   * ignored.
   */
  async closeTabs(tabIds: readonly string[]): Promise<void> {
    if (this.disposed) {
      return;
    }
    const tabs = [...new Set(tabIds)]
      .map((tabId) => this.workspaceStore.tabForId(tabId))
      .filter((tab): tab is WorkspaceTab => tab !== undefined);
    if (tabs.length === 0) {
      return;
    }

    if (
      this.settings().confirmClose &&
      tabs.some((tab) => tab.status === "connected")
    ) {
      const confirmed = await this.confirmBulkClose(tabs);
      if (!confirmed) {
        return;
      }
    }

    for (const tab of tabs) {
      await this.closeTab(tab.id, { confirm: false });
    }
  }

  /**
   * Closes the tab belonging to a session without a second close prompt.
   * Used before deleting a session so no orphan tab survives the deletion.
   *
   * A user close may already be in flight (for example a confirmation dialog);
   * await it and retry if it was rejected, instead of silently returning early.
   */
  async closeSession(sessionId: string): Promise<void> {
    for (let guard = 0; guard < 100; guard += 1) {
      const tab = this.workspaceStore.tabForSession(sessionId);
      if (!tab) {
        break;
      }
      const inFlight = this.closeOperations.get(tab.id);
      if (inFlight) {
        try {
          await inFlight;
        } catch {
          // Teardown already ran safeDisconnect; retry/continue below.
        }
      } else {
        await this.closeTab(tab.id, { confirm: false });
      }
    }

    // A first connect may still be in flight (no tab exists yet). Invalidate it
    // so a late result cannot recreate a tab for a deleted session.
    if (this.openGenerations.has(sessionId)) {
      this.bumpOpenGeneration(sessionId);
      this.openGenerations.delete(sessionId);
      this.workspaceStore.endConnect(sessionId);
    }
  }

  /** Sends raw xterm input (already contains `\r` for Enter). */
  write(tabId: string, data: string): void {
    const bridge = this.bridges.get(tabId);
    const tab = this.workspaceStore.tabForId(tabId);
    if (
      !bridge ||
      !tab ||
      tab.status !== "connected" ||
      tab.terminalId === null ||
      !this.isBridgeCurrent(bridge)
    ) {
      return;
    }
    this.sendRaw(bridge, data);
  }

  /** Focuses a live terminal without changing tab state. */
  focus(tabId: string): void {
    this.bridges.get(tabId)?.view.focus();
  }

  /** Sends a new PTY size and mirrors it into the status bar. */
  resize(tabId: string, cols: number, rows: number): void {
    const bridge = this.bridges.get(tabId);
    const tab = this.workspaceStore.tabForId(tabId);
    if (!bridge || !tab) {
      return;
    }
    const size = normalizeTerminalSize(cols, rows);
    this.workspaceStore.setSize(tabId, size.cols, size.rows);
    if (
      tab.status !== "connected" ||
      tab.terminalId === null ||
      !this.isBridgeCurrent(bridge)
    ) {
      return;
    }
    this.sendResize(bridge, size.cols, size.rows);
  }

  /**
   * Mounts the existing xterm host into a tab pane, then re-measures and tells
   * the PTY the real size. Task 7 reuses this when switching tabs.
   */
  attachTerminal(
    tabId: string,
    container: HTMLElement,
  ): TerminalViewLike | null {
    const bridge = this.bridges.get(tabId);
    if (!bridge) {
      return null;
    }
    if (bridge.host.parentElement !== container) {
      container.append(bridge.host);
    }
    this.fitAndResize(tabId, bridge);
    bridge.view.focus();
    return bridge.view;
  }

  /**
   * Clears one tab's viewport and scrollback locally. Nothing is written to the
   * PTY; a running remote command keeps running.
   */
  clearTerminal(tabId: string): void {
    this.bridges.get(tabId)?.view.clear();
  }

  /**
   * Applies terminal font/cursor/scrollback settings to every live view,
   * including hidden tabs while home is visible, then refits the active tab.
   * The resulting xterm `onResize` event is what informs the PTY.
   */
  applySettings(settings: AppSettings): void {
    for (const view of [...this.views]) {
      view.setSettings(settings);
    }
    this.fitActiveTerminal();
  }

  /** Rebuilds the xterm theme from the current CSS tokens for every view. */
  applyTheme(): void {
    for (const view of [...this.views]) {
      view.setTheme();
    }
  }

  /** Re-measures the currently active terminal, if any. */
  fitActiveTerminal(): void {
    const tabId = this.workspaceStore.activeTabId;
    if (tabId === HOME_TAB_ID) {
      return;
    }
    const bridge = this.bridges.get(tabId);
    if (bridge && this.isBridgeCurrent(bridge)) {
      this.fitAndResize(tabId, bridge);
    }
  }

  /** Disposes every terminal and invalidates all in-flight work. */
  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.unsubscribeWorkspace();

    for (const sessionId of [...this.openGenerations.keys()]) {
      this.bumpOpenGeneration(sessionId);
    }
    this.openGenerations.clear();

    for (const [tabId, bridge] of this.bridges) {
      this.bumpGeneration(tabId);
      this.clearReconnectTimer(tabId);
      bridge.disposed = true;
      bridge.input?.dispose();
      bridge.input = null;
      bridge.resize?.dispose();
      bridge.resize = null;
      const terminalId =
        this.workspaceStore.tabForId(tabId)?.terminalId ?? bridge.terminalId;
      if (terminalId) {
        this.sftp?.unbindTabSftp(tabId, terminalId);
        void this.safeDisconnect(terminalId);
      }
      bridge.view.dispose();
      bridge.host.remove();
    }
    this.bridges.clear();
    this.views.clear();
    this.generations.clear();

    for (const timerId of this.timers.values()) {
      this.cancel(timerId);
    }
    this.timers.clear();
  }

  // -------------------------------------------------------------------------
  // Connection internals
  // -------------------------------------------------------------------------

  private createBridge(
    session: Session,
    view: TerminalViewLike,
    host: HTMLElement,
    generation: number,
    tabId: string | null,
    firstConnect: boolean,
  ): ConnectBridge {
    const bridge: ConnectBridge = {
      session,
      view,
      host,
      generation,
      tabId,
      terminalId: null,
      firstConnect,
      firstDataSeen: false,
      oscCarry: new Uint8Array(0),
      startupSent: false,
      closed: false,
      closeCause: null,
      closeExitStatus: null,
      closeReason: null,
      connectedSize: null,
      input: null,
      resize: null,
      disposed: false,
      ioErrorNotified: false,
    };

    this.views.add(view);
    bridge.input = view.terminal.onData((data) => {
      if (bridge.tabId === null) {
        return;
      }
      this.write(bridge.tabId, data);
    });
    bridge.resize = view.terminal.onResize(({ cols, rows }) => {
      this.handleTerminalResize(bridge, cols, rows);
    });

    return bridge;
  }

  private async connectWithTrust(
    session: Session,
    bridge: ConnectBridge,
    allowTrust: boolean,
  ): Promise<ConnectSessionResult> {
    const size = normalizeTerminalSize(
      bridge.view.terminal.cols,
      bridge.view.terminal.rows,
    );
    const tab = bridge.tabId
      ? this.workspaceStore.tabForId(bridge.tabId)
      : undefined;
    const request: ConnectSessionRequest = {
      sessionId: session.id,
      cols: size.cols,
      rows: size.rows,
      trustedHosts: [],
      ...(tab?.logIntent !== null && tab?.logIntent !== undefined
        ? { logOverride: tab.logIntent }
        : {}),
    };

    const invoke = (next: ConnectSessionRequest): Promise<ConnectSessionResult> =>
      this.api.connectSession(
        next,
        (data) => this.handleData(bridge, data),
        (event) => this.handleEvent(bridge, event),
      );

    let trusted: TrustedHostKey[] = [];
    for (;;) {
      try {
        return await invoke({ ...request, trustedHosts: trusted });
      } catch (error) {
        const ipcError = toIpcError(error);
        if (ipcError.code !== "unknown_host_key" || !allowTrust) {
          throw ipcError;
        }
        const info = hostKeyInfoFromError(ipcError, session);
        if (!info) {
          throw ipcError;
        }
        if (
          trusted.some(
            (entry) =>
              entry.host === info.host &&
              entry.port === info.port &&
              entry.fingerprint === info.fingerprint,
          )
        ) {
          throw ipcError;
        }
        if (trusted.length >= MAX_TRUST_PROMPTS) {
          throw ipcError;
        }
        const accepted = await this.confirmHostKey(info);
        if (!accepted) {
          throw ipcError;
        }
        if (!this.isBridgeCurrent(bridge)) {
          throw ipcError;
        }
        trusted = [...trusted, info];
      }
    }
  }

  /** Buffers output into xterm and sends startup commands after the first byte. */
  private handleData(bridge: ConnectBridge, data: ArrayBuffer): void {
    if (!this.isBridgeCurrent(bridge)) {
      return;
    }
    // xterm gets the untouched bytes; OSC 7 is only sniffed for the SFTP
    // panel and never stripped or rewritten.
    bridge.view.write(data);
    this.followOsc7Cwd(bridge, data);
    if (!bridge.firstDataSeen) {
      bridge.firstDataSeen = true;
      this.sendStartup(bridge);
    }
  }

  /** Best-effort OSC 7 scan of one output chunk (never throws). */
  private followOsc7Cwd(bridge: ConnectBridge, data: ArrayBuffer): void {
    const lifecycle = this.sftp;
    const tabId = bridge.tabId;
    if (!lifecycle?.followTabCwd || tabId === null) {
      return;
    }
    const parsed = parseOsc7(new Uint8Array(data), bridge.oscCarry);
    bridge.oscCarry = parsed.carry;
    // A chunk can contain several prompts (for example a batch script); only
    // the last cwd is current, and starting multiple follows would drop all
    // but the first because the store serializes them.
    const cwd = parsed.paths[parsed.paths.length - 1];
    if (cwd) {
      lifecycle.followTabCwd(tabId, cwd);
    }
  }

  private handleEvent(bridge: ConnectBridge, event: TerminalEvent): void {
    if (!this.isBridgeCurrent(bridge)) {
      return;
    }

    if (event.type === "sessionLogWarning") {
      this.notify("warning", "会话日志", event.payload.message);
      return;
    }

    if (event.type === "cwd") {
      if (bridge.tabId !== null) {
        this.sftp?.followTabCwd?.(bridge.tabId, event.payload.path);
      }
      return;
    }

    if (event.type === "connected") {
      bridge.connectedSize = {
        cols: event.payload.cols,
        rows: event.payload.rows,
      };
      if (
        bridge.tabId !== null &&
        !bridge.closed &&
        bridge.terminalId !== null
      ) {
        const tab = this.workspaceStore.tabForId(bridge.tabId);
        this.workspaceStore.setStatus(bridge.tabId, "connected");
        this.workspaceStore.clearCloseInfo(bridge.tabId);
        // Once mounted, the fitted xterm size is authoritative; `Connected`
        // still reports the pre-mount request size and must not shrink it.
        if (!tab || tab.terminalId === null) {
          this.workspaceStore.setSize(
            bridge.tabId,
            event.payload.cols,
            event.payload.rows,
          );
        }
      }
      return;
    }

    if (event.type === "closed") {
      this.handleClosed(bridge, event.payload);
      return;
    }

    // M2 never emits `error`; keep a defensive path for later milestones.
    bridge.closed = true;
    bridge.closeCause = "unknown";
    bridge.closeReason = event.payload.message;
    bridge.startupSent = true;
    if (bridge.tabId !== null) {
      this.workspaceStore.setTerminalId(bridge.tabId, null);
      this.workspaceStore.setStatus(bridge.tabId, "error");
      this.workspaceStore.setCloseInfo(bridge.tabId, {
        cause: "unknown",
        exitStatus: null,
        reason: event.payload.message,
      });
    }
  }

  private handleClosed(
    bridge: ConnectBridge,
    payload: { cause: TerminalCloseCause; exitStatus?: number | null; reason?: string | null },
  ): void {
    bridge.closed = true;
    bridge.closeCause = payload.cause;
    bridge.closeExitStatus = payload.exitStatus ?? null;
    bridge.closeReason = payload.reason ?? null;
    bridge.startupSent = true;
    if (bridge.tabId === null) {
      return;
    }
    this.workspaceStore.setTerminalId(bridge.tabId, null);
    this.workspaceStore.setStatus(
      bridge.tabId,
      statusForCloseCause(payload.cause),
    );
    this.workspaceStore.setCloseInfo(bridge.tabId, {
      cause: payload.cause,
      exitStatus: payload.exitStatus,
      reason: payload.reason,
    });
    if (payload.cause === "network" || payload.cause === "unknown") {
      this.sftp?.setTabSftpConnected?.(bridge.tabId, false);
    }
    this.scheduleAutoReconnect(bridge.tabId, payload.cause);
  }

  /** Adds the tab for a successful first connect and mounts the buffered view. */
  private mountBridge(
    bridge: ConnectBridge,
    result: ConnectSessionResult,
  ): void {
    const tabId = this.createTabId(result);

    const generation = this.bumpGeneration(tabId);
    bridge.tabId = tabId;
    bridge.generation = generation;
    bridge.terminalId = bridge.closed ? null : result.terminalId;
    this.bridges.set(tabId, bridge);

    const size = bridge.connectedSize ?? {
      cols: result.cols,
      rows: result.rows,
    };
    const status = bridge.closed
      ? statusForCloseCause(bridge.closeCause ?? "unknown")
      : "connected";

    this.workspaceStore.addTab({
      id: tabId,
      sessionId: result.sessionId,
      terminalId: bridge.terminalId,
      title: result.title || bridge.session.name,
      status,
      cols: size.cols,
      rows: size.rows,
      autoReconnect: bridge.session.autoReconnect,
      reconnectAttempt: 0,
      logIntent: null,
      closeCause: bridge.closed ? (bridge.closeCause ?? "unknown") : null,
      exitStatus: bridge.closed ? bridge.closeExitStatus : null,
      closeReason: bridge.closed ? bridge.closeReason : null,
    });

    const pane = this.workspaceView.paneFor(tabId);
    if (pane) {
      this.attachTerminal(tabId, pane);
    }

    if (bridge.terminalId !== null) {
      this.sftp?.bindTabSftp(
        tabId,
        bridge.terminalId,
        bridge.session.defaultPath,
      );
    }

    if (bridge.closed) {
      this.scheduleAutoReconnect(tabId, bridge.closeCause ?? "unknown");
    } else {
      // Data may already have arrived before terminalId was known.
      this.sendStartup(bridge);
    }
  }

  /** Sends startup commands once per successful connect (first data trigger). */
  private sendStartup(bridge: ConnectBridge): void {
    if (
      bridge.startupSent ||
      bridge.closed ||
      bridge.disposed ||
      bridge.terminalId === null ||
      !bridge.firstDataSeen
    ) {
      return;
    }
    bridge.startupSent = true;
    for (const command of startupCommands(
      bridge.session,
      bridge.firstConnect,
    )) {
      this.sendRaw(bridge, `${command}\r`);
    }
  }

  private sendRaw(bridge: ConnectBridge, text: string): void {
    const terminalId = bridge.terminalId;
    if (terminalId === null) {
      return;
    }
    void this.api
      .terminalWrite(terminalId, encodeBytes(text))
      .catch((error) => this.handleWriteError(bridge, error));
  }

  private sendResize(bridge: ConnectBridge, cols: number, rows: number): void {
    const terminalId = bridge.terminalId;
    if (terminalId === null) {
      return;
    }
    void this.api
      .terminalResize(terminalId, cols, rows)
      .catch((error) => this.handleWriteError(bridge, error));
  }

  /**
   * A write/resize failure means the backend no longer knows this terminal.
   * Surface it as a disconnect instead of throwing into xterm.
   */
  private handleWriteError(bridge: ConnectBridge, error: unknown): void {
    if (!this.isBridgeCurrent(bridge) || bridge.tabId === null) {
      return;
    }
    const message = toIpcError(error).message;
    bridge.closed = true;
    bridge.closeCause = "network";
    bridge.closeReason = message;
    this.workspaceStore.setTerminalId(bridge.tabId, null);
    this.workspaceStore.setStatus(bridge.tabId, "disconnected");
    this.workspaceStore.setCloseInfo(bridge.tabId, {
      cause: "network",
      exitStatus: null,
      reason: message,
    });
    this.sftp?.setTabSftpConnected?.(bridge.tabId, false);
    if (!bridge.ioErrorNotified) {
      bridge.ioErrorNotified = true;
      this.notify("error", "终端连接已断开", message);
    }
    this.scheduleAutoReconnect(bridge.tabId, "network");
  }

  /**
   * `term.onResize` is the single source for PTY columns/rows: every fit (mount,
   * tab activation, ResizeObserver, font change) ends here. Sizes below the
   * backend's minimum are ignored so a hidden 0×0 pane never reaches the PTY.
   */
  private handleTerminalResize(
    bridge: ConnectBridge,
    cols: number,
    rows: number,
  ): void {
    if (!this.isBridgeCurrent(bridge) || bridge.tabId === null) {
      return;
    }
    if (cols < 2 || rows < 2) {
      return;
    }
    const size = normalizeTerminalSize(cols, rows);
    this.workspaceStore.setSize(bridge.tabId, size.cols, size.rows);
    const tab = this.workspaceStore.tabForId(bridge.tabId);
    if (!tab || tab.status !== "connected" || tab.terminalId === null) {
      return;
    }
    this.sendResize(bridge, size.cols, size.rows);
  }

  /** Measures the mounted view; the resulting `onResize` updates the PTY. */
  private fitAndResize(tabId: string, bridge: ConnectBridge): void {
    bridge.view.fit();
    const { cols, rows } = bridge.view.terminal;
    if (cols >= 2 && rows >= 2) {
      const size = normalizeTerminalSize(cols, rows);
      this.workspaceStore.setSize(tabId, size.cols, size.rows);
    }
  }

  /** Fits the newly active tab after the workspace view has made it visible. */
  private handleActiveTabChange(): void {
    const next = this.workspaceStore.activeTabId;
    if (next === this.lastActiveTabId) {
      return;
    }
    this.lastActiveTabId = next;
    if (next === HOME_TAB_ID) {
      return;
    }
    const bridge = this.bridges.get(next);
    if (!bridge || !this.isBridgeCurrent(bridge)) {
      return;
    }
    this.fitAndResize(next, bridge);
    bridge.view.focus();
  }

  private writeViewText(view: TerminalViewLike, text: string): void {
    view.write(toArrayBuffer(encode(text)));
  }

  // -------------------------------------------------------------------------
  // Auto reconnect
  // -------------------------------------------------------------------------

  private canAutoReconnect(
    tabId: string,
    cause: TerminalCloseCause,
  ): boolean {
    const tab = this.workspaceStore.tabForId(tabId);
    if (!tab) {
      return false;
    }
    return shouldAutoReconnect(
      cause,
      tab.reconnectAttempt,
      tab.autoReconnect,
    );
  }

  private scheduleAutoReconnect(
    tabId: string,
    cause: TerminalCloseCause,
  ): void {
    if (this.disposed || this.closingTabs.has(tabId) || this.timers.has(tabId)) {
      return;
    }
    const tab = this.workspaceStore.tabForId(tabId);
    if (!tab || tab.status === "connecting") {
      return;
    }
    if (!shouldAutoReconnect(cause, tab.reconnectAttempt, tab.autoReconnect)) {
      return;
    }

    const attempt = tab.reconnectAttempt;
    const timerId = this.schedule(() => {
      this.timers.delete(tabId);
      if (this.closingTabs.has(tabId)) {
        return;
      }
      const current = this.workspaceStore.tabForId(tabId);
      if (!current || current.status === "connecting") {
        return;
      }
      void this.reconnect(tabId, { auto: true });
    }, reconnectDelayMs(attempt + 1));

    this.timers.set(tabId, timerId);
    this.workspaceStore.setReconnectAttempt(tabId, attempt + 1);
  }

  private clearReconnectTimer(tabId: string): void {
    const timerId = this.timers.get(tabId);
    if (timerId === undefined) {
      return;
    }
    this.timers.delete(tabId);
    this.cancel(timerId);
  }

  // -------------------------------------------------------------------------
  // Generation and teardown helpers
  // -------------------------------------------------------------------------

  private isOpenCurrent(sessionId: string, generation: number): boolean {
    return (
      !this.disposed &&
      (this.openGenerations.get(sessionId) ?? -1) === generation
    );
  }

  private bumpOpenGeneration(sessionId: string): number {
    const next = (this.openGenerations.get(sessionId) ?? 0) + 1;
    this.openGenerations.set(sessionId, next);
    return next;
  }

  private isBridgeCurrent(bridge: ConnectBridge): boolean {
    if (this.disposed || bridge.disposed) {
      return false;
    }
    if (bridge.tabId !== null) {
      return (
        this.generations.get(bridge.tabId) === bridge.generation &&
        this.bridges.get(bridge.tabId) === bridge
      );
    }
    return this.isOpenCurrent(bridge.session.id, bridge.generation);
  }

  private bumpGeneration(tabId: string): number {
    const next = (this.generations.get(tabId) ?? 0) + 1;
    this.generations.set(tabId, next);
    return next;
  }

  private abandonBridge(bridge: ConnectBridge, terminalId: string): void {
    bridge.disposed = true;
    bridge.input?.dispose();
    bridge.input = null;
    bridge.resize?.dispose();
    bridge.resize = null;
    this.views.delete(bridge.view);
    bridge.view.dispose();
    bridge.host.remove();
    void this.safeDisconnect(terminalId);
  }

  private disposeBridge(bridge: ConnectBridge): void {
    bridge.disposed = true;
    bridge.input?.dispose();
    bridge.input = null;
    bridge.resize?.dispose();
    bridge.resize = null;
    this.views.delete(bridge.view);
    bridge.view.dispose();
    bridge.host.remove();
  }

  private async safeDisconnect(terminalId: string | null): Promise<void> {
    if (!terminalId) {
      return;
    }
    try {
      await this.api.disconnectTerminal(terminalId);
    } catch {
      // Best effort: the backend disconnect is idempotent and the tab may
      // already be closing; there is nothing useful to show the user.
    }
  }

  private settings(): AppSettings {
    return this.getSettings() ?? DEFAULT_SETTINGS;
  }

  private defaultConfirmClose(tab: WorkspaceTab): Promise<boolean> {
    return confirmDialog({
      title: "关闭终端",
      message: `关闭「${tab.title}」的终端标签？`,
      detail: "正在运行的命令会被终止，终端输出不会保留。",
      confirmLabel: "关闭终端",
      danger: true,
      iconId: "i-terminal",
    });
  }

  private defaultConfirmBulkClose(tabs: WorkspaceTab[]): Promise<boolean> {
    return confirmDialog({
      title: "关闭多个终端",
      message: `关闭 ${tabs.length} 个终端标签？`,
      detail: "正在运行的命令会被终止，终端输出不会保留。",
      confirmLabel: "关闭终端",
      danger: true,
      iconId: "i-terminal",
    });
  }
}
