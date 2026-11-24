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
} from "../ipc/types";
import { hostKeyInfoFromError, type HostKeyInfo } from "../lib/connection-flow";
import { el, showToast, type ToastKind } from "../lib/dom";
import { DEFAULT_SETTINGS } from "../lib/settings-draft";
import { confirmUnknownHostKey } from "../views/host-key-dialog";
import type { TabStatus, WorkspaceStore, WorkspaceTab } from "../workspace/store";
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
    focus(): void;
  };
  write(data: ArrayBuffer): void;
  fit(): void;
  focus(): void;
  dispose(): void;
}

export interface WorkspacePaneSource {
  paneFor(tabId: string): HTMLElement | null;
}

type TimerId = number;

export interface TerminalControllerOptions {
  api: TerminalApi;
  workspaceStore: WorkspaceStore;
  workspaceView: WorkspacePaneSource;
  /** Falls back to the backend defaults when settings are not loaded yet. */
  getSettings?: () => AppSettings | null | undefined;
  /** Injected so unit tests can use a fake instead of real xterm/WebGL. */
  createView: (container: HTMLElement, settings: AppSettings) => TerminalViewLike;
  /** Defaults to the shared `confirmDialog`. */
  confirmClose?: (tab: WorkspaceTab) => Promise<boolean>;
  /** Defaults to `confirmUnknownHostKey` (the M1 fingerprint dialog). */
  confirmHostKey?: (info: HostKeyInfo) => Promise<boolean>;
  notify?: (kind: ToastKind, title: string, detail?: string) => void;
  schedule?: (callback: () => void, delayMs: number) => TimerId;
  cancel?: (timerId: TimerId) => void;
  /** Override for deterministic tab ids in tests. */
  createTabId?: (result: ConnectSessionResult) => string;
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
  startupSent: boolean;
  closed: boolean;
  closeCause: TerminalCloseCause | null;
  connectedSize: { cols: number; rows: number } | null;
  input: { dispose(): void } | null;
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
  private readonly getSettings: () => AppSettings | null | undefined;
  private readonly createView: (
    container: HTMLElement,
    settings: AppSettings,
  ) => TerminalViewLike;
  private readonly confirmClose: (tab: WorkspaceTab) => Promise<boolean>;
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
  /** Monotonic generation per tab id; bumping invalidates stale callbacks. */
  private readonly generations = new Map<string, number>();
  /** Generation per session while the first tab is still being connected. */
  private readonly openGenerations = new Map<string, number>();
  private readonly timers = new Map<string, TimerId>();
  /** Tabs currently running close teardown; second clicks are no-ops. */
  private readonly closingTabs = new Set<string>();
  private disposed = false;

  constructor(options: TerminalControllerOptions) {
    this.api = options.api;
    this.workspaceStore = options.workspaceStore;
    this.workspaceView = options.workspaceView;
    this.getSettings = options.getSettings ?? (() => DEFAULT_SETTINGS);
    this.createView = options.createView;
    this.confirmClose =
      options.confirmClose ?? ((tab) => this.defaultConfirmClose(tab));
    this.confirmHostKey =
      options.confirmHostKey ?? ((info) => confirmUnknownHostKey(info));
    this.notify = options.notify ?? showToast;
    this.schedule =
      options.schedule ??
      ((callback, delayMs) => window.setTimeout(callback, delayMs));
    this.cancel = options.cancel ?? ((timerId) => window.clearTimeout(timerId));
    this.createTabId =
      options.createTabId ?? ((result) => `tab-${result.terminalId}`);
  }

  /** True when this session already has a workspace tab (open or exited). */
  isSessionOpen(sessionId: string): boolean {
    return this.workspaceStore.tabForSession(sessionId) !== undefined;
  }

  /**
   * Opens a terminal for a saved session, or focuses its existing tab.
   * Failures (including a rejected fingerprint) leave no tab behind.
   */
  async openSession(session: Session): Promise<void> {
    if (this.disposed) {
      return;
    }

    const existing = this.workspaceStore.tabForSession(session.id);
    if (existing) {
      this.focusTab(existing.id);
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
    const session = previous.session;

    previous.input?.dispose();
    previous.input = null;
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
        this.scheduleAutoReconnect(tabId, cause);
        return;
      }

      this.workspaceStore.setStatus(tabId, "connected");
      this.workspaceStore.setReconnectAttempt(tabId, 0);
      this.writeViewText(previous.view, "\r\n[已重新连接]\r\n");
      this.fitAndResize(tabId, bridge);
      previous.view.focus();
      // The first output may have arrived while terminalId was still unknown.
      this.sendStartup(bridge);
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
   */
  async closeTab(tabId: string): Promise<void> {
    const tab = this.workspaceStore.tabForId(tabId);
    if (!tab || this.closingTabs.has(tabId)) {
      return;
    }
    this.closingTabs.add(tabId);
    try {
      if (this.settings().confirmClose && tab.status === "connected") {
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
      }

      const terminalId =
        this.workspaceStore.tabForId(tabId)?.terminalId ?? tab.terminalId;
      await this.safeDisconnect(terminalId);
      try {
        bridge?.view.dispose();
      } finally {
        bridge?.host.remove();
        this.workspaceStore.removeTab(tabId);
      }
    } finally {
      this.closingTabs.delete(tabId);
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

  /** Sends a new PTY size and mirrors it into the status bar. */
  resize(tabId: string, cols: number, rows: number): void {
    const bridge = this.bridges.get(tabId);
    const tab = this.workspaceStore.tabForId(tabId);
    if (!bridge || !tab) {
      return;
    }
    this.workspaceStore.setSize(tabId, cols, rows);
    if (
      tab.status !== "connected" ||
      tab.terminalId === null ||
      !this.isBridgeCurrent(bridge)
    ) {
      return;
    }
    this.sendResize(bridge, cols, rows);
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

  /** Disposes every terminal and invalidates all in-flight work. */
  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;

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
      const terminalId =
        this.workspaceStore.tabForId(tabId)?.terminalId ?? bridge.terminalId;
      if (terminalId) {
        void this.safeDisconnect(terminalId);
      }
      bridge.view.dispose();
      bridge.host.remove();
    }
    this.bridges.clear();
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
      startupSent: false,
      closed: false,
      closeCause: null,
      connectedSize: null,
      input: null,
      disposed: false,
      ioErrorNotified: false,
    };

    bridge.input = view.terminal.onData((data) => {
      if (bridge.tabId === null) {
        return;
      }
      this.write(bridge.tabId, data);
    });

    return bridge;
  }

  private async connectWithTrust(
    session: Session,
    bridge: ConnectBridge,
    allowTrust: boolean,
  ): Promise<ConnectSessionResult> {
    const request: ConnectSessionRequest = {
      sessionId: session.id,
      cols: Math.max(2, Math.trunc(bridge.view.terminal.cols) || 80),
      rows: Math.max(2, Math.trunc(bridge.view.terminal.rows) || 24),
      trustNewHost: false,
    };

    const invoke = (next: ConnectSessionRequest): Promise<ConnectSessionResult> =>
      this.api.connectSession(
        next,
        (data) => this.handleData(bridge, data),
        (event) => this.handleEvent(bridge, event),
      );

    try {
      return await invoke(request);
    } catch (error) {
      const ipcError = toIpcError(error);
      if (ipcError.code !== "unknown_host_key" || !allowTrust) {
        throw ipcError;
      }
      const info = hostKeyInfoFromError(ipcError, session);
      if (!info) {
        throw ipcError;
      }
      const trusted = await this.confirmHostKey(info);
      if (!trusted) {
        throw ipcError;
      }
      if (!this.isBridgeCurrent(bridge)) {
        throw ipcError;
      }
      return invoke({ ...request, trustNewHost: true });
    }
  }

  /** Buffers output into xterm and sends startup commands after the first byte. */
  private handleData(bridge: ConnectBridge, data: ArrayBuffer): void {
    if (!this.isBridgeCurrent(bridge)) {
      return;
    }
    bridge.view.write(data);
    if (!bridge.firstDataSeen) {
      bridge.firstDataSeen = true;
      this.sendStartup(bridge);
    }
  }

  private handleEvent(bridge: ConnectBridge, event: TerminalEvent): void {
    if (!this.isBridgeCurrent(bridge)) {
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
      this.handleClosed(bridge, event.payload.cause);
      return;
    }

    // M2 never emits `error`; keep a defensive path for later milestones.
    bridge.closed = true;
    bridge.closeCause = "unknown";
    bridge.startupSent = true;
    if (bridge.tabId !== null) {
      this.workspaceStore.setTerminalId(bridge.tabId, null);
      this.workspaceStore.setStatus(bridge.tabId, "error");
    }
  }

  private handleClosed(bridge: ConnectBridge, cause: TerminalCloseCause): void {
    bridge.closed = true;
    bridge.closeCause = cause;
    bridge.startupSent = true;
    if (bridge.tabId === null) {
      return;
    }
    this.workspaceStore.setTerminalId(bridge.tabId, null);
    this.workspaceStore.setStatus(bridge.tabId, statusForCloseCause(cause));
    this.scheduleAutoReconnect(bridge.tabId, cause);
  }

  /** Adds the tab for a successful first connect and mounts the buffered view. */
  private mountBridge(
    bridge: ConnectBridge,
    result: ConnectSessionResult,
  ): void {
    const tabId = this.createTabId(result);

    // A tab appeared while the promise was in flight (defensive; the
    // connecting-session guard should prevent it). Discard this terminal.
    if (this.workspaceStore.tabForSession(result.sessionId)) {
      this.abandonBridge(bridge, result.terminalId);
      return;
    }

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
    });

    const pane = this.workspaceView.paneFor(tabId);
    if (pane) {
      this.attachTerminal(tabId, pane);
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
    bridge.closed = true;
    this.workspaceStore.setTerminalId(bridge.tabId, null);
    this.workspaceStore.setStatus(bridge.tabId, "disconnected");
    if (!bridge.ioErrorNotified) {
      bridge.ioErrorNotified = true;
      this.notify("error", "终端连接已断开", toIpcError(error).message);
    }
    this.scheduleAutoReconnect(bridge.tabId, "network");
  }

  /** Measures the mounted view and informs the PTY of the real size. */
  private fitAndResize(tabId: string, bridge: ConnectBridge): void {
    bridge.view.fit();
    const { cols, rows } = bridge.view.terminal;
    if (cols >= 2 && rows >= 2) {
      this.workspaceStore.setSize(tabId, cols, rows);
      if (this.isBridgeCurrent(bridge)) {
        this.sendResize(bridge, cols, rows);
      }
    }
  }

  private focusTab(tabId: string): void {
    this.workspaceStore.focusTab(tabId);
    const bridge = this.bridges.get(tabId);
    if (bridge) {
      this.fitAndResize(tabId, bridge);
      bridge.view.focus();
    }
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
    bridge.view.dispose();
    bridge.host.remove();
    void this.safeDisconnect(terminalId);
  }

  private disposeBridge(bridge: ConnectBridge): void {
    bridge.disposed = true;
    bridge.input?.dispose();
    bridge.input = null;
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
}
