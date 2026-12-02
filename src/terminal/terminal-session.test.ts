import { describe, expect, it, vi } from "vitest";
import type {
  AppSettings,
  ConnectSessionRequest,
  ConnectSessionResult,
  Session,
  TerminalEvent,
} from "../ipc/types";
import { IpcError } from "../ipc/errors";
import { DEFAULT_SETTINGS } from "../lib/settings-draft";
import { WorkspaceStore } from "../workspace/store";
import {
  TerminalController,
  normalizeTerminalSize,
  statusForCloseCause,
  type TerminalControllerOptions,
  type TerminalViewLike,
} from "./terminal-session";

function session(overrides: Partial<Session> = {}): Session {
  return {
    id: "s1",
    name: "生产服务器",
    folderId: null,
    host: "10.0.0.8",
    port: 22,
    user: "deploy",
    authType: "password",
    keyPath: null,
    proxyType: "none",
    proxyHost: null,
    proxyPort: null,
    proxyUsername: null,
    jumpHost: null,
    jumpSessions: [],
    keepalive: 30,
    timeout: 10,
    autoReconnect: false,
    defaultPath: null,
    startCommand: null,
    logEnabled: false,
    tags: [],
    note: null,
    color: "blue",
    favorite: false,
    lastConnectedAt: null,
    createdAt: "2026-11-24T00:00:00Z",
    updatedAt: "2026-11-24T00:00:00Z",
    forwards: [],
    credentialState: "present",
    proxyCredentialState: "not_required",
    ...overrides,
  };
}

function result(
  terminalId: string,
  overrides: Partial<ConnectSessionResult> = {},
): ConnectSessionResult {
  return {
    terminalId,
    sessionId: "s1",
    title: "生产服务器",
    cols: 100,
    rows: 30,
    ...overrides,
  };
}

function buffer(text: string): ArrayBuffer {
  const bytes = new TextEncoder().encode(text);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

interface PendingConnect {
  request: ConnectSessionRequest;
  onData: (data: ArrayBuffer) => void;
  onEvent: (event: TerminalEvent) => void;
  resolve: (value: ConnectSessionResult) => void;
  reject: (error: unknown) => void;
}

function createApi() {
  const calls: PendingConnect[] = [];
  const connectSession = (
    request: ConnectSessionRequest,
    onData: (data: ArrayBuffer) => void,
    onEvent: (event: TerminalEvent) => void,
  ): Promise<ConnectSessionResult> =>
    new Promise<ConnectSessionResult>((resolve, reject) => {
      calls.push({ request, onData, onEvent, resolve, reject });
    });

  return {
    calls,
    api: {
      connectSession,
      terminalWrite: vi.fn(async () => undefined),
      terminalResize: vi.fn(async () => undefined),
      disconnectTerminal: vi.fn(async () => undefined),
    },
  };
}

function createFakeView() {
  let listener: ((data: string) => void) | null = null;
  const resizeListeners = new Set<
    (size: { cols: number; rows: number }) => void
  >();
  let disposed = false;
  let fits = 0;
  let fitCols = 120;
  let fitRows = 32;
  const writes: string[] = [];
  const settings: unknown[] = [];
  let themeUpdates = 0;
  let focuses = 0;
  const terminal = {
    cols: 100,
    rows: 30,
    onData(next: (data: string) => void) {
      listener = next;
      return {
        dispose() {
          if (listener === next) {
            listener = null;
          }
        },
      };
    },
    onResize(next: (size: { cols: number; rows: number }) => void) {
      resizeListeners.add(next);
      return {
        dispose() {
          resizeListeners.delete(next);
        },
      };
    },
    focus() {},
  };

  function applySize(cols: number, rows: number): void {
    if (terminal.cols === cols && terminal.rows === rows) {
      return;
    }
    terminal.cols = cols;
    terminal.rows = rows;
    for (const notify of [...resizeListeners]) {
      notify({ cols, rows });
    }
  }

  const view: TerminalViewLike = {
    terminal,
    write(data: ArrayBuffer) {
      writes.push(new TextDecoder().decode(new Uint8Array(data)));
    },
    fit() {
      fits += 1;
      applySize(fitCols, fitRows);
    },
    focus() {
      focuses += 1;
    },
    dispose() {
      disposed = true;
      resizeListeners.clear();
    },
    setSettings(next: AppSettings) {
      settings.push(next);
    },
    setTheme() {
      themeUpdates += 1;
    },
  };
  return {
    view,
    writes,
    terminal,
    settings,
    emitInput: (data: string) => listener?.(data),
    emitResize: (cols: number, rows: number) => applySize(cols, rows),
    setFitSize(cols: number, rows: number) {
      fitCols = cols;
      fitRows = rows;
    },
    get disposed() {
      return disposed;
    },
    get fits() {
      return fits;
    },
    get themeUpdates() {
      return themeUpdates;
    },
    get focuses() {
      return focuses;
    },
  };
}

type Scheduled = { callback: () => void; delayMs: number; id: number };

function setup(overrides: Partial<TerminalControllerOptions> = {}) {
  const workspaceStore = new WorkspaceStore();
  const pane = document.createElement("div");
  const api = createApi();
  const views: Array<ReturnType<typeof createFakeView>> = [];
  const scheduled: Scheduled[] = [];
  const cancelled: number[] = [];

  const controller = new TerminalController({
    api: api.api,
    workspaceStore,
    workspaceView: { paneFor: () => pane },
    getSettings: () => DEFAULT_SETTINGS,
    createView: () => {
      const fake = createFakeView();
      views.push(fake);
      return fake.view;
    },
    confirmClose: async () => true,
    confirmHostKey: async () => true,
    notify: () => {},
    schedule: (callback, delayMs) => {
      const id = scheduled.length + 1;
      scheduled.push({ callback, delayMs, id });
      return id;
    },
    cancel: (id) => {
      cancelled.push(id);
    },
    ...overrides,
  });

  return {
    controller,
    workspaceStore,
    api,
    pane,
    views,
    scheduled,
    cancelled,
  };
}

async function flush(times = 6): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await Promise.resolve();
  }
}

describe("normalizeTerminalSize", () => {
  it("clamps to the backend PTY range and falls back for missing values", () => {
    expect(normalizeTerminalSize(0, 0)).toEqual({ cols: 80, rows: 24 });
    expect(normalizeTerminalSize(1, 1)).toEqual({ cols: 2, rows: 2 });
    expect(normalizeTerminalSize(999, 999)).toEqual({ cols: 500, rows: 500 });
    expect(normalizeTerminalSize(120, 32)).toEqual({ cols: 120, rows: 32 });
  });
});

describe("statusForCloseCause", () => {
  it("maps exit and disconnect causes", () => {
    expect(statusForCloseCause("remote_exit")).toBe("exited");
    expect(statusForCloseCause("network")).toBe("disconnected");
    expect(statusForCloseCause("unknown")).toBe("disconnected");
    expect(statusForCloseCause("user")).toBe("disconnected");
  });
});

describe("TerminalController.openSession", () => {
  it("creates the view and channels before invoking and buffers early data", async () => {
    const { controller, workspaceStore, api, views } = setup();
    const current = session({ defaultPath: "/srv/app", startCommand: "tmux" });

    const opening = controller.openSession(current);

    expect(views).toHaveLength(1);
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0].request).toEqual({
      sessionId: "s1",
      cols: 100,
      rows: 30,
      trustedHosts: [],
    });
    expect(api.calls[0].request.logOverride).toBeUndefined();

    // First output arrives before the command resolves.
    api.calls[0].onData(buffer("welcome"));
    expect(views[0].writes).toEqual(["welcome"]);
    expect(api.api.terminalWrite).not.toHaveBeenCalled();

    api.calls[0].resolve(result("term-1", { cols: 120, rows: 32 }));
    await opening;

    expect(workspaceStore.tabForSession("s1")).toMatchObject({
      terminalId: "term-1",
      status: "connected",
      cols: 120,
      rows: 32,
      autoReconnect: false,
    });
    expect(api.api.terminalWrite.mock.calls).toEqual([
      ["term-1", Array.from(new TextEncoder().encode("cd -- '/srv/app'\r"))],
      ["term-1", Array.from(new TextEncoder().encode("tmux\r"))],
    ]);
    expect(api.api.terminalResize).toHaveBeenCalledWith("term-1", 120, 32);
  });

  it("notifies after a successful connect so cards can refresh", async () => {
    const onConnected = vi.fn();
    const { controller, api } = setup({ onConnected });

    const opening = controller.openSession(session());
    expect(onConnected).not.toHaveBeenCalled();

    api.calls[0].resolve(result("term-1"));
    await opening;

    expect(onConnected).toHaveBeenCalledWith("s1");
  });

  it("does not overwrite the fitted size with a late connected event", async () => {
    const { controller, workspaceStore, api } = setup();
    const opening = controller.openSession(session());
    api.calls[0].resolve(result("term-1", { cols: 100, rows: 30 }));
    await opening;
    const tabId = workspaceStore.tabForSession("s1")!.id;
    expect(workspaceStore.tabForId(tabId)).toMatchObject({
      cols: 120,
      rows: 32,
    });

    api.calls[0].onEvent({
      type: "connected",
      payload: { cols: 100, rows: 30 },
    });

    expect(workspaceStore.tabForId(tabId)).toMatchObject({
      cols: 120,
      rows: 32,
    });
  });

  it("opens a new tab for every openSession call", async () => {
    const { controller, workspaceStore, api } = setup();

    const first = controller.openSession(session());
    api.calls[0].resolve(result("term-1"));
    await first;

    const second = controller.openSession(session());
    api.calls[1].resolve(result("term-2"));
    await second;

    expect(workspaceStore.snapshot().tabs).toMatchObject([
      { id: "tab-term-1", sessionId: "s1", terminalId: "term-1" },
      { id: "tab-term-2", sessionId: "s1", terminalId: "term-2" },
    ]);
    expect(workspaceStore.snapshot().activeTabId).toBe("tab-term-2");
  });

  it("focuses the view of a live tab and ignores unknown tabs", async () => {
    const { controller, workspaceStore, api, views } = setup();
    const opening = controller.openSession(session());
    api.calls[0].resolve(result("term-1"));
    await opening;
    const tabId = workspaceStore.tabForSession("s1")!.id;

    const before = views[0].focuses;
    controller.focus(tabId);
    expect(views[0].focuses).toBe(before + 1);

    controller.focus("missing");
    expect(views[0].focuses).toBe(before + 1);
  });

  it("sends the tab's log override on reconnect", async () => {
    const { controller, workspaceStore, api } = setup();
    const opening = controller.openSession(session());
    api.calls[0].resolve(result("term-1"));
    await opening;
    const tabId = workspaceStore.tabForSession("s1")!.id;

    workspaceStore.setLogIntent(tabId, false);
    const reconnectPaused = controller.reconnect(tabId);
    await flush();
    api.calls[1].resolve(result("term-2"));
    await reconnectPaused;
    expect(api.calls[1].request.logOverride).toBe(false);

    workspaceStore.setLogIntent(tabId, true);
    const reconnectRecording = controller.reconnect(tabId);
    await flush();
    api.calls[2].resolve(result("term-3"));
    await reconnectRecording;
    expect(api.calls[2].request.logOverride).toBe(true);
  });

  it("shows a warning when session logging cannot start", async () => {
    const notify = vi.fn();
    const { controller, api } = setup({ notify });
    const opening = controller.openSession(session());
    api.calls[0].resolve(result("term-1"));
    await opening;

    api.calls[0].onEvent({
      type: "sessionLogWarning",
      payload: { message: "日志目录不可写" },
    });

    expect(notify).toHaveBeenCalledWith(
      "warning",
      "会话日志",
      "日志目录不可写",
    );
  });

  it("closes every tab belonging to a session", async () => {
    const { controller, workspaceStore, api } = setup();
    const first = controller.openSession(session());
    api.calls[0].resolve(result("term-1"));
    await first;
    const second = controller.openSession(session());
    api.calls[1].resolve(result("term-2"));
    await second;

    await controller.closeSession("s1");

    expect(workspaceStore.snapshot().tabs).toHaveLength(0);
    expect(api.api.disconnectTerminal).toHaveBeenCalledWith("term-1");
    expect(api.api.disconnectTerminal).toHaveBeenCalledWith("term-2");
  });

  it("closes several tabs after one bulk confirmation", async () => {
    const confirmBulkClose = vi.fn(async () => true);
    const { controller, workspaceStore, api } = setup({ confirmBulkClose });
    const first = controller.openSession(session());
    api.calls[0].resolve(result("term-1"));
    await first;
    const second = controller.openSession(session());
    api.calls[1].resolve(result("term-2"));
    await second;

    await controller.closeTabs(["tab-term-1", "tab-term-2"]);

    expect(confirmBulkClose).toHaveBeenCalledTimes(1);
    expect(workspaceStore.snapshot().tabs).toHaveLength(0);
    expect(api.api.disconnectTerminal).toHaveBeenCalledWith("term-1");
    expect(api.api.disconnectTerminal).toHaveBeenCalledWith("term-2");
  });

  it("keeps tabs when a bulk close is cancelled", async () => {
    const confirmBulkClose = vi.fn(async () => false);
    const { controller, workspaceStore, api } = setup({ confirmBulkClose });
    const first = controller.openSession(session());
    api.calls[0].resolve(result("term-1"));
    await first;
    const second = controller.openSession(session());
    api.calls[1].resolve(result("term-2"));
    await second;

    await controller.closeTabs(["tab-term-1", "tab-term-2"]);

    expect(confirmBulkClose).toHaveBeenCalledTimes(1);
    expect(workspaceStore.snapshot().tabs).toHaveLength(2);
    expect(api.api.disconnectTerminal).not.toHaveBeenCalled();
  });

  it("sends startup commands after the first output only once", async () => {    const { controller, api } = setup();
    const current = session({ defaultPath: "/srv/app", startCommand: "tmux" });

    const opening = controller.openSession(current);
    api.calls[0].resolve(result("term-1"));
    await opening;

    expect(api.api.terminalWrite).not.toHaveBeenCalled();

    api.calls[0].onData(buffer("$ "));
    expect(api.api.terminalWrite).toHaveBeenCalledTimes(2);

    api.calls[0].onData(buffer("more output"));
    expect(api.api.terminalWrite).toHaveBeenCalledTimes(2);
  });

  it("does not mark a tab connected when the terminal closes before resolve", async () => {
    const { controller, workspaceStore, api, views } = setup();

    const opening = controller.openSession(session());
    api.calls[0].onEvent({
      type: "closed",
      payload: { cause: "remote_exit", exitStatus: 0 },
    });
    api.calls[0].resolve(result("term-1"));
    await opening;

    const tab = workspaceStore.tabForSession("s1");
    expect(tab?.status).toBe("exited");
    expect(tab?.terminalId).toBeNull();
    expect(api.api.terminalWrite).not.toHaveBeenCalled();
    expect(views[0].disposed).toBe(false);
  });

  it("confirms an unknown host key and retries with its exact fingerprint", async () => {
    const confirmHostKey = vi.fn(async () => true);
    const { controller, workspaceStore, api } = setup({ confirmHostKey });

    const opening = controller.openSession(session());
    api.calls[0].reject(
      new IpcError("unknown_host_key", "未知主机", {
        host: "10.0.0.8",
        port: 22,
        fingerprint: "SHA256:abc",
      }),
    );
    await flush();

    expect(confirmHostKey).toHaveBeenCalledWith({
      host: "10.0.0.8",
      port: 22,
      fingerprint: "SHA256:abc",
    });
    expect(api.calls).toHaveLength(2);
    expect(api.calls[1].request.trustedHosts).toEqual([
      { host: "10.0.0.8", port: 22, fingerprint: "SHA256:abc" },
    ]);

    api.calls[1].resolve(result("term-2"));
    await opening;

    expect(workspaceStore.tabForSession("s1")?.terminalId).toBe("term-2");
  });

  it("leaves no tab when unknown-host trust is rejected", async () => {
    const { controller, workspaceStore, api, views } = setup({
      confirmHostKey: async () => false,
    });

    const opening = controller.openSession(session());
    api.calls[0].reject(
      new IpcError("unknown_host_key", "未知主机", {
        host: "10.0.0.8",
        port: 22,
        fingerprint: "SHA256:abc",
      }),
    );
    await opening;

    expect(workspaceStore.snapshot().tabs).toHaveLength(0);
    expect(workspaceStore.snapshot().connectingSessions.size).toBe(0);
    expect(views[0].disposed).toBe(true);
    expect(api.calls).toHaveLength(1);
  });
});

describe("TerminalController input and tabs", () => {
  it("forwards typed input for a connected tab", async () => {
    const { controller, api, views } = setup();
    const opening = controller.openSession(session());
    api.calls[0].onData(buffer("$ "));
    api.calls[0].resolve(result("term-1"));
    await opening;
    api.api.terminalWrite.mockClear();

    views[0].emitInput("id\r");

    expect(api.api.terminalWrite).toHaveBeenCalledWith(
      "term-1",
      Array.from(new TextEncoder().encode("id\r")),
    );
  });

  it("ignores input while the tab is not connected", async () => {
    const { controller, workspaceStore, api, views } = setup();
    const opening = controller.openSession(session());
    api.calls[0].resolve(result("term-1"));
    await opening;
    const tabId = workspaceStore.tabForSession("s1")!.id;
    api.api.terminalWrite.mockClear();

    const reconnecting = controller.reconnect(tabId);
    await flush();
    views[0].emitInput("ignored while reconnecting");
    expect(api.api.terminalWrite).not.toHaveBeenCalled();

    api.calls[1].resolve(result("term-2"));
    await reconnecting;
    views[0].emitInput("id\r");
    expect(api.api.terminalWrite).toHaveBeenCalledWith(
      "term-2",
      Array.from(new TextEncoder().encode("id\r")),
    );
  });

  it("disconnects, disposes and removes a tab in order after confirmation", async () => {
    const order: string[] = [];
    const fakeView = createFakeView();
    const originalDispose = fakeView.view.dispose;
    fakeView.view.dispose = () => {
      order.push("dispose");
      originalDispose();
    };
    const confirmClose = vi.fn(async () => true);
    const { controller, workspaceStore, api, pane } = setup({
      confirmClose,
      createView: () => fakeView.view,
    });
    api.api.disconnectTerminal.mockImplementation(async () => {
      order.push("disconnect");
    });
    const opening = controller.openSession(session());
    api.calls[0].resolve(result("term-1"));
    await opening;
    const tabId = workspaceStore.tabForSession("s1")!.id;
    expect(pane.querySelector(".qs-terminal-host")).not.toBeNull();
    const originalRemove = workspaceStore.removeTab.bind(workspaceStore);
    vi.spyOn(workspaceStore, "removeTab").mockImplementation((id) => {
      order.push("remove");
      return originalRemove(id);
    });

    await controller.closeTab(tabId);

    expect(confirmClose).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["disconnect", "dispose", "remove"]);
    expect(fakeView.disposed).toBe(true);
    expect(workspaceStore.tabForId(tabId)).toBeUndefined();
    expect(pane.querySelector(".qs-terminal-host")).toBeNull();
  });

  it("ignores a second close while confirmation is in flight", async () => {
    let resolveConfirm!: (value: boolean) => void;
    const confirmClose = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveConfirm = resolve;
        }),
    );
    const { controller, workspaceStore, api } = setup({ confirmClose });
    const opening = controller.openSession(session());
    api.calls[0].resolve(result("term-1"));
    await opening;
    const tabId = workspaceStore.tabForSession("s1")!.id;

    const first = controller.closeTab(tabId);
    const second = controller.closeTab(tabId);
    await second;

    expect(confirmClose).toHaveBeenCalledTimes(1);
    resolveConfirm(true);
    await first;

    expect(workspaceStore.tabForId(tabId)).toBeUndefined();
    expect(api.api.disconnectTerminal).toHaveBeenCalledTimes(1);
  });

  it("keeps the tab when close confirmation is rejected", async () => {
    const { controller, workspaceStore, api } = setup({
      confirmClose: async () => false,
    });
    const opening = controller.openSession(session());
    api.calls[0].resolve(result("term-1"));
    await opening;
    const tabId = workspaceStore.tabForSession("s1")!.id;

    await controller.closeTab(tabId);

    expect(workspaceStore.tabForId(tabId)).toBeDefined();
    expect(api.api.disconnectTerminal).not.toHaveBeenCalled();
  });
});

describe("TerminalController settings and close metadata", () => {
  it("applies terminal settings to every live view and refits the active tab", async () => {
    const { controller, api, views } = setup();
    const first = controller.openSession(session({ id: "s1" }));
    api.calls[0].resolve(result("term-1", { sessionId: "s1" }));
    await first;

    const second = controller.openSession(session({ id: "s2" }));
    api.calls[1].resolve(result("term-2", { sessionId: "s2" }));
    await second;

    api.api.terminalResize.mockClear();
    views[1].setFitSize(140, 40);
    const next = { ...DEFAULT_SETTINGS, terminalFontSize: 18 };

    controller.applySettings(next);

    expect(views[0].settings).toEqual([next]);
    expect(views[1].settings).toEqual([next]);
    expect(api.api.terminalResize).toHaveBeenCalledWith("term-2", 140, 40);
  });

  it("applies the rebuilt theme to every live view even from home", async () => {
    const { controller, workspaceStore, api, views } = setup();
    const first = controller.openSession(session({ id: "s1" }));
    api.calls[0].resolve(result("term-1", { sessionId: "s1" }));
    await first;
    const second = controller.openSession(session({ id: "s2" }));
    api.calls[1].resolve(result("term-2", { sessionId: "s2" }));
    await second;

    workspaceStore.focusTab("home");
    controller.applyTheme();

    expect(views[0].themeUpdates).toBe(1);
    expect(views[1].themeUpdates).toBe(1);
  });

  it("stores the full close payload and clears it on reconnect", async () => {
    const { controller, workspaceStore, api } = setup();
    const opening = controller.openSession(session());
    api.calls[0].resolve(result("term-1"));
    await opening;
    const tabId = workspaceStore.tabForSession("s1")!.id;

    api.calls[0].onEvent({
      type: "closed",
      payload: { cause: "network", exitStatus: 3, reason: "broken pipe" },
    });

    expect(workspaceStore.tabForId(tabId)).toMatchObject({
      status: "disconnected",
      closeCause: "network",
      exitStatus: 3,
      closeReason: "broken pipe",
    });

    const reconnecting = controller.reconnect(tabId);
    expect(workspaceStore.tabForId(tabId)).toMatchObject({
      status: "connecting",
      closeCause: null,
      exitStatus: null,
      closeReason: null,
    });

    await flush();
    api.calls[1].resolve(result("term-2"));
    await reconnecting;

    expect(workspaceStore.tabForId(tabId)).toMatchObject({
      status: "connected",
      closeCause: null,
      exitStatus: null,
      closeReason: null,
    });
  });

  it("resets the auto-reconnect attempt count on manual reconnect", async () => {
    const { controller, workspaceStore, api, scheduled, cancelled } = setup();
    const opening = controller.openSession(session({ autoReconnect: true }));
    api.calls[0].resolve(result("term-1"));
    await opening;
    const tabId = workspaceStore.tabForSession("s1")!.id;

    api.calls[0].onEvent({
      type: "closed",
      payload: { cause: "network", exitStatus: null, reason: null },
    });
    expect(workspaceStore.tabForId(tabId)?.reconnectAttempt).toBe(1);
    expect(scheduled).toHaveLength(1);

    const reconnecting = controller.reconnect(tabId);

    expect(cancelled).toContain(scheduled[0].id);
    expect(workspaceStore.tabForId(tabId)?.reconnectAttempt).toBe(0);
    await flush();
    api.calls[1].resolve(result("term-2"));
    await reconnecting;
  });

  it("closes a session tab without a second confirmation", async () => {
    const confirmClose = vi.fn(async () => true);
    const { controller, workspaceStore, api } = setup({ confirmClose });
    const opening = controller.openSession(session());
    api.calls[0].resolve(result("term-1"));
    await opening;

    await controller.closeSession("s1");

    expect(confirmClose).not.toHaveBeenCalled();
    expect(workspaceStore.tabForSession("s1")).toBeUndefined();
    expect(api.api.disconnectTerminal).toHaveBeenCalledWith("term-1");
  });

  it("waits for an in-flight close and retries when it is cancelled", async () => {
    let resolveConfirm!: (value: boolean) => void;
    const confirmClose = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveConfirm = resolve;
        }),
    );
    const { controller, workspaceStore, api } = setup({ confirmClose });
    const opening = controller.openSession(session());
    api.calls[0].resolve(result("term-1"));
    await opening;
    const tabId = workspaceStore.tabForSession("s1")!.id;

    const userClose = controller.closeTab(tabId);
    const deleting = controller.closeSession("s1");
    await flush();

    expect(workspaceStore.tabForId(tabId)).toBeDefined();
    resolveConfirm(false);
    await userClose;
    await deleting;

    expect(confirmClose).toHaveBeenCalledTimes(1);
    expect(workspaceStore.tabForSession("s1")).toBeUndefined();
    expect(api.api.disconnectTerminal).toHaveBeenCalledWith("term-1");
  });

  it("invalidates an in-flight open when its session is deleted", async () => {
    const { controller, workspaceStore, api } = setup();
    const opening = controller.openSession(session());

    await controller.closeSession("s1");
    api.calls[0].resolve(result("late-term"));
    await opening;

    expect(workspaceStore.snapshot().tabs).toHaveLength(0);
    expect(workspaceStore.snapshot().connectingSessions.size).toBe(0);
    expect(api.api.disconnectTerminal).toHaveBeenCalledWith("late-term");
  });

  it("updates the stored size from onResize without resizing a disconnected PTY", async () => {
    const { controller, workspaceStore, api, views } = setup();
    const opening = controller.openSession(session());
    api.calls[0].resolve(result("term-1"));
    await opening;
    const tabId = workspaceStore.tabForSession("s1")!.id;

    api.calls[0].onEvent({
      type: "closed",
      payload: { cause: "network", exitStatus: null, reason: null },
    });
    api.api.terminalResize.mockClear();

    views[0].emitResize(90, 20);

    expect(workspaceStore.tabForId(tabId)).toMatchObject({
      cols: 90,
      rows: 20,
    });
    expect(api.api.terminalResize).not.toHaveBeenCalled();
  });
});

describe("TerminalController.reconnect", () => {
  it("keeps the xterm, swaps terminalId and repeats only defaultPath", async () => {
    const { controller, workspaceStore, api, views } = setup();
    const current = session({ defaultPath: "/srv/app", startCommand: "tmux" });
    const opening = controller.openSession(current);
    api.calls[0].onData(buffer("$ "));
    api.calls[0].resolve(result("term-1"));
    await opening;
    const tabId = workspaceStore.tabForSession("s1")!.id;
    api.api.terminalWrite.mockClear();

    const reconnecting = controller.reconnect(tabId);
    expect(workspaceStore.tabForId(tabId)?.status).toBe("connecting");
    expect(workspaceStore.tabForId(tabId)?.terminalId).toBeNull();
    await flush();

    expect(api.api.disconnectTerminal).toHaveBeenCalledWith("term-1");
    expect(api.calls).toHaveLength(2);
    expect(workspaceStore.tabForId(tabId)?.status).toBe("connecting");

    api.calls[1].onEvent({
      type: "connected",
      payload: { cols: 100, rows: 30 },
    });
    // The event may precede the command result; the tab stays connecting.
    expect(workspaceStore.tabForId(tabId)?.status).toBe("connecting");

    api.calls[1].onData(buffer("fresh output"));
    api.calls[1].resolve(result("term-2", { cols: 100, rows: 30 }));
    await reconnecting;

    expect(workspaceStore.tabForId(tabId)).toMatchObject({
      terminalId: "term-2",
      status: "connected",
    });
    expect(views[0].writes).toContain("\r\n[已重新连接]\r\n");
    expect(api.api.terminalResize).toHaveBeenCalledWith("term-2", 120, 32);
    expect(api.api.terminalWrite.mock.calls).toEqual([
      ["term-2", Array.from(new TextEncoder().encode("cd -- '/srv/app'\r"))],
    ]);

    views[0].emitInput("id\r");
    expect(api.api.terminalWrite).toHaveBeenLastCalledWith(
      "term-2",
      Array.from(new TextEncoder().encode("id\r")),
    );
    expect(views[0].disposed).toBe(false);
  });

  it("notifies after a successful reconnect", async () => {
    const onConnected = vi.fn();
    const { controller, workspaceStore, api } = setup({ onConnected });
    const opening = controller.openSession(session());
    api.calls[0].resolve(result("term-1"));
    await opening;
    const tabId = workspaceStore.tabForSession("s1")!.id;
    onConnected.mockClear();

    const reconnecting = controller.reconnect(tabId);
    await flush();
    api.calls[1].resolve(result("term-2"));
    await reconnecting;

    expect(onConnected).toHaveBeenCalledWith("s1");
  });

  it("uses the latest saved session settings and title on reconnect", async () => {
    let latest = session({ name: "旧名称", defaultPath: "/old", startCommand: "tmux" });
    const { controller, workspaceStore, api } = setup({ getSession: () => latest });
    const opening = controller.openSession(latest);
    api.calls[0].resolve(result("term-1"));
    await opening;
    const tabId = workspaceStore.tabForSession("s1")!.id;
    api.api.terminalWrite.mockClear();

    latest = session({
      name: "新名称",
      defaultPath: "/new",
      startCommand: "htop",
      autoReconnect: true,
    });
    const reconnecting = controller.reconnect(tabId);
    await flush();
    api.calls[1].onData(buffer("fresh output"));
    api.calls[1].resolve(result("term-2"));
    await reconnecting;

    expect(workspaceStore.tabForId(tabId)).toMatchObject({
      title: "新名称",
      autoReconnect: true,
      status: "connected",
    });
    expect(api.api.terminalWrite.mock.calls).toEqual([
      ["term-2", Array.from(new TextEncoder().encode("cd -- '/new'\r"))],
    ]);
  });

  it("auto-reconnects network closes with 1s/2s/4s backoff", async () => {
    const { controller, workspaceStore, api, scheduled } = setup();
    const opening = controller.openSession(session({ autoReconnect: true }));
    api.calls[0].resolve(result("term-1"));
    await opening;
    const tabId = workspaceStore.tabForSession("s1")!.id;

    api.calls[0].onEvent({ type: "closed", payload: { cause: "network" } });

    expect(workspaceStore.tabForId(tabId)?.status).toBe("disconnected");
    expect(workspaceStore.tabForId(tabId)?.reconnectAttempt).toBe(1);
    expect(scheduled.map((item) => item.delayMs)).toEqual([1000]);

    scheduled[0].callback();
    await flush();
    expect(api.calls).toHaveLength(2);
    expect(workspaceStore.tabForId(tabId)?.status).toBe("connecting");
  });

  it("does not auto-reconnect a clean remote exit", async () => {
    const { controller, workspaceStore, api, scheduled } = setup();
    const opening = controller.openSession(session({ autoReconnect: true }));
    api.calls[0].resolve(result("term-1"));
    await opening;
    const tabId = workspaceStore.tabForSession("s1")!.id;

    api.calls[0].onEvent({
      type: "closed",
      payload: { cause: "remote_exit", exitStatus: 0 },
    });

    expect(workspaceStore.tabForId(tabId)?.status).toBe("exited");
    expect(scheduled).toHaveLength(0);
  });

  it("disconnects a late terminalId when the tab closed mid-reconnect", async () => {
    const { controller, workspaceStore, api } = setup();
    const opening = controller.openSession(session());
    api.calls[0].resolve(result("term-1"));
    await opening;
    const tabId = workspaceStore.tabForSession("s1")!.id;

    const reconnecting = controller.reconnect(tabId);
    await flush();
    await controller.closeTab(tabId);

    api.calls[1].resolve(result("late-term"));
    await reconnecting;

    expect(api.api.disconnectTerminal).toHaveBeenCalledWith("late-term");
    expect(workspaceStore.tabForId(tabId)).toBeUndefined();
  });
});

describe("TerminalController sftp lifecycle", () => {
  it("binds on first connect, rebinds on reconnect, and unbinds on tab close", async () => {
    const bindTabSftp = vi.fn();
    const unbindTabSftp = vi.fn();
    const { controller, workspaceStore, api } = setup({
      sftp: { bindTabSftp, unbindTabSftp },
    });
    const opening = controller.openSession(
      session({ defaultPath: "/srv/app" }),
    );
    api.calls[0].resolve(result("term-1"));
    await opening;
    const tabId = workspaceStore.tabForSession("s1")!.id;

    expect(bindTabSftp).toHaveBeenCalledWith(tabId, "term-1", "/srv/app");

    const reconnecting = controller.reconnect(tabId);
    await flush();
    api.calls[1].resolve(result("term-2"));
    await reconnecting;

    expect(bindTabSftp).toHaveBeenLastCalledWith(tabId, "term-2", "/srv/app");

    await controller.closeTab(tabId);
    expect(unbindTabSftp).toHaveBeenCalledWith(tabId, "term-2");
  });

  it("keeps the browsing session after a remote shell exit", async () => {
    const bindTabSftp = vi.fn();
    const unbindTabSftp = vi.fn();
    const setTabSftpConnected = vi.fn();
    const { controller, workspaceStore, api } = setup({
      sftp: { bindTabSftp, unbindTabSftp, setTabSftpConnected },
    });
    const opening = controller.openSession(session());
    api.calls[0].resolve(result("term-1"));
    await opening;

    api.calls[0].onEvent({
      type: "closed",
      payload: { cause: "remote_exit", exitStatus: 0 },
    });

    expect(bindTabSftp).toHaveBeenCalledTimes(1);
    expect(unbindTabSftp).not.toHaveBeenCalled();
    expect(setTabSftpConnected).not.toHaveBeenCalled();
    expect(workspaceStore.tabForSession("s1")?.status).toBe("exited");
  });

  it("marks the sftp tree disconnected on network loss and clears on rebind", async () => {
    const bindTabSftp = vi.fn();
    const unbindTabSftp = vi.fn();
    const setTabSftpConnected = vi.fn();
    const { controller, workspaceStore, api } = setup({
      sftp: { bindTabSftp, unbindTabSftp, setTabSftpConnected },
    });
    const opening = controller.openSession(session());
    api.calls[0].resolve(result("term-1"));
    await opening;
    const tabId = workspaceStore.tabForSession("s1")!.id;

    api.calls[0].onEvent({
      type: "closed",
      payload: { cause: "network", reason: "连接超时" },
    });
    expect(setTabSftpConnected).toHaveBeenCalledWith(tabId, false);

    const reconnecting = controller.reconnect(tabId);
    await flush();
    api.calls[1].resolve(result("term-2"));
    await reconnecting;
    expect(bindTabSftp).toHaveBeenLastCalledWith(tabId, "term-2", null);
  });

  it("forwards OSC 7 cwd per tab without altering the xterm bytes", async () => {
    const bindTabSftp = vi.fn();
    const unbindTabSftp = vi.fn();
    const followTabCwd = vi.fn();
    const { controller, workspaceStore, api, views } = setup({
      sftp: { bindTabSftp, unbindTabSftp, followTabCwd },
    });
    const opening = controller.openSession(session());
    api.calls[0].resolve(result("term-1"));
    await opening;
    const tabId = workspaceStore.tabForSession("s1")!.id;
    const write = vi.spyOn(views[0].view, "write");

    const raw = buffer("out\x1b]7;file://host/srv/app\x07done");
    api.calls[0].onData(raw);
    expect(write).toHaveBeenCalledWith(raw);
    expect(followTabCwd).toHaveBeenCalledWith(tabId, "/srv/app");

    // A sequence split across two output chunks still reaches the hook once.
    api.calls[0].onData(buffer("\x1b]7;file://host/va"));
    api.calls[0].onData(buffer("r/log\x07"));
    expect(followTabCwd).toHaveBeenLastCalledWith(tabId, "/var/log");
    expect(followTabCwd).toHaveBeenCalledTimes(2);

    // Multiple prompts in one chunk: only the newest cwd is followed.
    api.calls[0].onData(
      buffer("\x1b]7;file://host/one\x07\x1b]7;file://host/two\x07"),
    );
    expect(followTabCwd).toHaveBeenLastCalledWith(tabId, "/two");
    expect(followTabCwd).toHaveBeenCalledTimes(3);
  });

  it("ignores OSC 7 when the sftp lifecycle is absent or has no cwd hook", async () => {
    const bare = setup();
    const bareOpening = bare.controller.openSession(session());
    bare.api.calls[0].resolve(result("term-1"));
    await bareOpening;

    expect(() =>
      bare.api.calls[0].onData(buffer("\x1b]7;file://host/srv/app\x07")),
    ).not.toThrow();

    const bindTabSftp = vi.fn();
    const unbindTabSftp = vi.fn();
    const { controller, api } = setup({
      sftp: { bindTabSftp, unbindTabSftp },
    });
    const opening = controller.openSession(session());
    api.calls[0].resolve(result("term-1"));
    await opening;

    expect(() =>
      api.calls[0].onData(buffer("\x1b]7;file://host/srv/app\x07")),
    ).not.toThrow();
  });

  it("forwards backend cwd events to the tab's file panel", async () => {
    const followTabCwd = vi.fn();
    const { controller, workspaceStore, api } = setup({
      sftp: {
        bindTabSftp: vi.fn(),
        unbindTabSftp: vi.fn(),
        followTabCwd,
      },
    });
    const opening = controller.openSession(session());
    api.calls[0].resolve(result("term-1"));
    await opening;
    const tabId = workspaceStore.tabForSession("s1")!.id;

    api.calls[0].onEvent({ type: "cwd", payload: { path: "/srv/app" } });
    expect(followTabCwd).toHaveBeenCalledWith(tabId, "/srv/app");
  });
});
