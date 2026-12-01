import { describe, expect, it, vi } from "vitest";
import type { AppApi } from "../ipc/commands";
import { IpcError } from "../ipc/errors";
import type { AppSettings, Folder, Session, SessionForm } from "../ipc/types";
import { DEFAULT_AGENT_SETTINGS } from "../lib/settings-draft";
import { AppStore } from "./app-store";

function settings(overrides: Partial<AppSettings> = {}): AppSettings {
  return {
    theme: "dark",
    accent: "blue",
    density: "compact",
    terminalFont: "mono",
    terminalFontSize: 14,
    terminalLineHeight: 1.4,
    terminalCursor: "block",
    terminalCursorBlink: true,
    scrollback: 10000,
    confirmClose: true,
    confirmRiskyPaste: true,
    shortcuts: {},
    agent: DEFAULT_AGENT_SETTINGS,
    ...overrides,
  };
}

function makeFolder(id: string, name: string): Folder {
  return { id, name, parentId: null, sortOrder: 0, createdAt: "t", updatedAt: "t" };
}

function makeSession(partial: Partial<Session> & { id: string }): Session {
  return {
    id: partial.id,
    name: partial.name ?? partial.id,
    folderId: partial.folderId ?? null,
    host: partial.host ?? "127.0.0.1",
    port: partial.port ?? 22,
    user: partial.user ?? "root",
    authType: partial.authType ?? "password",
    keyPath: partial.keyPath ?? null,
    proxyType: partial.proxyType ?? "none",
    proxyHost: partial.proxyHost ?? null,
    proxyPort: partial.proxyPort ?? null,
    proxyUsername: partial.proxyUsername ?? null,
    jumpHost: partial.jumpHost ?? null,
    jumpSessions: partial.jumpSessions ?? [],
    keepalive: partial.keepalive ?? 30,
    timeout: partial.timeout ?? 10,
    autoReconnect: partial.autoReconnect ?? true,
    defaultPath: partial.defaultPath ?? null,
    startCommand: partial.startCommand ?? null,
    logEnabled: partial.logEnabled ?? true,
    tags: partial.tags ?? [],
    note: partial.note ?? null,
    color: partial.color ?? "blue",
    favorite: partial.favorite ?? false,
    lastConnectedAt: partial.lastConnectedAt ?? null,
    createdAt: partial.createdAt ?? "2026-11-24T00:00:00Z",
    updatedAt: partial.updatedAt ?? "2026-11-24T00:00:00Z",
    forwards: partial.forwards ?? [],
    credentialState: partial.credentialState ?? "present",
    proxyCredentialState: partial.proxyCredentialState ?? "not_required",
  };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeApi(overrides: Partial<AppApi> = {}): AppApi {
  return {
    listFolders: vi.fn(async () => [] as Folder[]),
    listSessions: vi.fn(async () => [] as Session[]),
    getSettings: vi.fn(async () => settings()),
    createFolder: vi.fn(),
    renameFolder: vi.fn(),
    deleteFolder: vi.fn(),
    createSession: vi.fn(),
    updateSession: vi.fn(),
    deleteSession: vi.fn(),
    duplicateSession: vi.fn(),
    updateSettings: vi.fn(),
    getAppInfo: vi.fn(),
    agentApiKeyState: vi.fn(async () => "present" as const),
    agentRevealApiKey: vi.fn(async () => "sk-test"),
    agentSetApiKey: vi.fn(async () => undefined),
    agentClearApiKey: vi.fn(async () => undefined),
    agentTestConnection: vi.fn(),
    agentListSessions: vi.fn(async () => []),
    agentCreateSession: vi.fn(),
    agentDeleteSession: vi.fn(),
    agentSessionMessages: vi.fn(async () => []),
    agentSetSessionMode: vi.fn(),
    agentChat: vi.fn(),
    agentChatStop: vi.fn(),
    logFrontend: vi.fn(),
    openAppLogsFolder: vi.fn(),
    listSnippets: vi.fn(async () => []),
    createSnippet: vi.fn(),
    updateSnippet: vi.fn(),
    deleteSnippet: vi.fn(),
    markSnippetUsed: vi.fn(),
    listSessionLogs: vi.fn(async () => []),
    readSessionLog: vi.fn(),
    exportSessionLog: vi.fn(),
    deleteSessionLog: vi.fn(),
    startSessionLog: vi.fn(),
    pauseSessionLog: vi.fn(),
    sessionLogStatus: vi.fn(),
    stopAllSessionLogs: vi.fn(),
    openSessionLogsFolder: vi.fn(),
    startLogTail: vi.fn(async () => ""),
    stopLogTail: vi.fn(async () => undefined),
    stopAllLogTails: vi.fn(async () => undefined),
    readClipboardFiles: vi.fn(async () => []),
    listNetworkStatus: vi.fn(async () => []),
    startForward: vi.fn(async () => undefined),
    stopForward: vi.fn(async () => undefined),
    testConnection: vi.fn(),
    connectSession: vi.fn(),
    terminalWrite: vi.fn(),
    terminalResize: vi.fn(),
    disconnectTerminal: vi.fn(),
    ...overrides,
  };
}

describe("AppStore", () => {
  it("loads folders, sessions and settings in parallel", async () => {
    const api = makeApi({
      listFolders: vi.fn(async () => [makeFolder("f-1", "生产")]),
      listSessions: vi.fn(async () => [makeSession({ id: "s-1" })]),
      getSettings: vi.fn(async () => settings({ accent: "purple" })),
    });
    const store = new AppStore(api);
    await store.loadAll();

    const snap = store.snapshot();
    expect(snap.loading).toBe(false);
    expect(snap.error).toBeNull();
    expect(snap.folders).toHaveLength(1);
    expect(snap.sessions).toHaveLength(1);
    expect(snap.settings?.accent).toBe("purple");
  });

  it("keeps previously loaded data and records the error when a reload fails", async () => {
    let fail = false;
    const api = makeApi({
      listFolders: vi.fn(async () => {
        if (fail) throw { code: "database", message: "boom" };
        return [makeFolder("f-1", "生产")];
      }),
    });
    const store = new AppStore(api);
    await store.loadAll();
    expect(store.snapshot().folders).toHaveLength(1);

    fail = true;
    await store.loadAll();

    const snap = store.snapshot();
    expect(snap.error?.code).toBe("database");
    expect(snap.loading).toBe(false);
    expect(snap.folders).toHaveLength(1);
  });

  it("notifies subscribers on updates and unsubscribes cleanly", () => {
    const store = new AppStore(makeApi());
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);

    store.setSearch("web");
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    store.setSearch("db");
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("updates filter, search and view mode through setters", () => {
    const store = new AppStore(makeApi());
    store.setFilter("favorites");
    store.setSearch("web");
    store.setViewMode("list");

    const snap = store.snapshot();
    expect(snap.filter).toBe("favorites");
    expect(snap.search).toBe("web");
    expect(snap.viewMode).toBe("list");
  });

  it("sets credentialWarning when any session credential is unavailable", async () => {
    const api = makeApi({
      listSessions: vi.fn(async () => [
        makeSession({ id: "s-1", credentialState: "unavailable" }),
        makeSession({ id: "s-2" }),
      ]),
    });
    const store = new AppStore(api);
    await store.loadAll();
    expect(store.snapshot().credentialWarning).toBe(true);
  });

  it("sets credentialWarning when only a proxy credential is unavailable", async () => {
    const api = makeApi({
      listSessions: vi.fn(async () => [
        makeSession({ id: "s-1", proxyCredentialState: "unavailable" }),
      ]),
    });
    const store = new AppStore(api);
    await store.loadAll();
    expect(store.snapshot().credentialWarning).toBe(true);
  });

  it("clears credentialWarning when no session is unavailable", async () => {
    const api = makeApi({
      listSessions: vi.fn(async () => [makeSession({ id: "s-1" })]),
    });
    const store = new AppStore(api);
    await store.loadAll();
    expect(store.snapshot().credentialWarning).toBe(false);
  });

  it("creates a session and adds it to the in-memory list", async () => {
    const created = makeSession({ id: "s-new", name: "new" });
    const api = makeApi({ createSession: vi.fn(async () => created) });
    const store = new AppStore(api);
    const listener = vi.fn();
    store.subscribe(listener);

    const form = {
      ...created,
      clearPassword: false,
      clearPassphrase: false,
      clearProxyPassword: false,
    };
    await expect(store.createSession(form)).resolves.toBe(created);
    expect(store.snapshot().sessions).toEqual([created]);
    expect(listener).toHaveBeenCalled();
  });

  it("updates a session in place and rethrows IpcError on failure", async () => {
    const existing = makeSession({ id: "s-1", name: "old" });
    const updated = makeSession({ id: "s-1", name: "new" });
    const api = makeApi({
      listSessions: vi.fn(async () => [existing]),
      updateSession: vi.fn(async () => updated),
    });
    const store = new AppStore(api);
    await store.loadAll();

    const form = {
      ...updated,
      clearPassword: false,
      clearPassphrase: false,
      clearProxyPassword: false,
    };
    await store.updateSession("s-1", form);
    expect(store.snapshot().sessions[0].name).toBe("new");

    const failingApi = makeApi({
      updateSession: vi.fn(async () => {
        throw { code: "validation", message: "名称已存在" };
      }),
    });
    const failing = new AppStore(failingApi);
    await expect(
      failing.updateSession("s-1", form),
    ).rejects.toMatchObject({ code: "validation", message: "名称已存在" });
  });

  it("adds a created folder without reloading everything", async () => {
    const createFolder = vi.fn(async (name: string) => makeFolder("f-new", name));
    const api = makeApi({ createFolder });
    const store = new AppStore(api);

    const created = await store.createFolder("测试");

    expect(created.name).toBe("测试");
    expect(store.snapshot().folders.map((folder) => folder.name)).toContain("测试");
    expect(api.listFolders).not.toHaveBeenCalled();
    expect(api.listSessions).not.toHaveBeenCalled();
  });

  it("renames a folder in place", async () => {
    const api = makeApi({
      listFolders: vi.fn(async () => [makeFolder("f-1", "生产")]),
      renameFolder: vi.fn(async (id: string, name: string) => makeFolder(id, name)),
    });
    const store = new AppStore(api);
    await store.loadAll();

    await store.renameFolder("f-1", "生产环境");

    expect(store.snapshot().folders).toEqual([makeFolder("f-1", "生产环境")]);
    expect(api.renameFolder).toHaveBeenCalledWith("f-1", "生产环境");
  });

  it("deletes a folder locally and moves its sessions back to ungrouped", async () => {
    const api = makeApi({
      listFolders: vi.fn(async () => [makeFolder("f-1", "生产"), makeFolder("f-2", "测试")]),
      listSessions: vi.fn(async () => [
        makeSession({ id: "s-1", folderId: "f-1" }),
        makeSession({ id: "s-2", folderId: "f-2" }),
      ]),
      deleteFolder: vi.fn(async () => {}),
    });
    const store = new AppStore(api);
    await store.loadAll();
    store.setFilter("f-1");

    await store.deleteFolder("f-1");

    const snap = store.snapshot();
    expect(snap.folders.map((folder) => folder.id)).toEqual(["f-2"]);
    expect(snap.sessions.find((session) => session.id === "s-1")?.folderId).toBeNull();
    expect(snap.sessions.find((session) => session.id === "s-2")?.folderId).toBe("f-2");
    expect(snap.filter).toBe("all");
  });

  it("sends a full session form when moving and rolls back on failure", async () => {
    const existing = makeSession({
      id: "s-1",
      name: "prod",
      folderId: "f-1",
      host: "10.0.0.5",
      port: 2222,
      user: "deploy",
      tags: ["web"],
      note: "生产",
    });
    const updateSession = vi.fn(async () => {
      throw new IpcError("database", "失败");
    });
    const api = makeApi({
      listSessions: vi.fn(async () => [existing]),
      updateSession,
    });
    const store = new AppStore(api);
    await store.loadAll();

    await expect(store.moveSession("s-1", "f-2")).rejects.toMatchObject({
      code: "database",
      message: "失败",
    });
    expect(store.snapshot().sessions[0].folderId).toBe("f-1");

    const [, form] = updateSession.mock.calls[0] as unknown as [string, SessionForm];
    expect(form).toMatchObject({
      name: "prod",
      folderId: "f-2",
      host: "10.0.0.5",
      port: 2222,
      user: "deploy",
      tags: ["web"],
      note: "生产",
    });
    expect(form).not.toHaveProperty("password");
    expect(form).not.toHaveProperty("passphrase");
    expect(form.clearPassword).toBe(false);
  });

  it("applies a successful move and replaces the returned session", async () => {
    const existing = makeSession({ id: "s-1", folderId: null, favorite: false });
    const updateSession = vi.fn(async (_id: string, form: SessionForm) => ({
      ...existing,
      folderId: form.folderId,
      favorite: form.favorite,
    }));
    const store = new AppStore(makeApi({
      listSessions: vi.fn(async () => [existing]),
      updateSession,
    }));
    await store.loadAll();

    await store.moveSession("s-1", "f-9");

    expect(store.snapshot().sessions[0].folderId).toBe("f-9");
    expect(updateSession).toHaveBeenCalledTimes(1);
  });

  it("changes the folder optimistically before the update resolves", async () => {
    const existing = makeSession({ id: "s-1", folderId: "f-1" });
    const pending = deferred<Session>();
    const store = new AppStore(makeApi({
      listSessions: vi.fn(async () => [existing]),
      updateSession: vi.fn(() => pending.promise),
    }));
    await store.loadAll();

    const moving = store.moveSession("s-1", "f-2");
    // Mid-flight: the update promise has not settled yet.
    expect(store.snapshot().sessions[0].folderId).toBe("f-2");

    const moved = makeSession({ ...existing, folderId: "f-2" });
    pending.resolve(moved);
    await expect(moving).resolves.toBe(moved);
    expect(store.snapshot().sessions[0].folderId).toBe("f-2");
  });

  it("rolls back a pending move when the deferred update rejects", async () => {
    const existing = makeSession({ id: "s-1", folderId: "f-1" });
    const pending = deferred<Session>();
    const store = new AppStore(makeApi({
      listSessions: vi.fn(async () => [existing]),
      updateSession: vi.fn(() => pending.promise),
    }));
    await store.loadAll();

    const moving = store.moveSession("s-1", "f-2");
    expect(store.snapshot().sessions[0].folderId).toBe("f-2");

    const assertion = expect(moving).rejects.toMatchObject({
      code: "database",
      message: "失败",
    });
    pending.reject(new IpcError("database", "失败"));
    await assertion;
    expect(store.snapshot().sessions[0].folderId).toBe("f-1");
  });

  it("toggles favorite through a full form and rolls back on failure", async () => {
    const existing = makeSession({ id: "s-1", favorite: false, host: "web.internal" });
    const updateSession = vi.fn(async (_id: string, form: SessionForm) => ({
      ...existing,
      favorite: form.favorite,
    }));
    const store = new AppStore(makeApi({
      listSessions: vi.fn(async () => [existing]),
      updateSession,
    }));
    await store.loadAll();

    await store.toggleFavorite("s-1");
    expect(store.snapshot().sessions[0].favorite).toBe(true);

    const [, form] = updateSession.mock.calls[0] as unknown as [string, SessionForm];
    expect(form.favorite).toBe(true);
    expect(form.host).toBe("web.internal");
    expect(form).not.toHaveProperty("password");

    const failing = new AppStore(makeApi({
      listSessions: vi.fn(async () => [existing]),
      updateSession: vi.fn(async () => {
        throw new IpcError("database", "失败");
      }),
    }));
    await failing.loadAll();
    await expect(failing.toggleFavorite("s-1")).rejects.toMatchObject({ code: "database" });
    expect(failing.snapshot().sessions[0].favorite).toBe(false);
  });

  it("duplicates a session into the local list", async () => {
    const existing = makeSession({ id: "s-1", name: "prod", credentialState: "present" });
    const copy = makeSession({ id: "s-copy", name: "prod 副本", credentialState: "present" });
    const duplicateSession = vi.fn(async () => copy);
    const store = new AppStore(makeApi({
      listSessions: vi.fn(async () => [existing]),
      duplicateSession,
    }));
    await store.loadAll();

    const created = await store.duplicateSession("s-1");

    expect(created).toBe(copy);
    expect(store.snapshot().sessions.map((session) => session.id)).toEqual(["s-1", "s-copy"]);
    expect(duplicateSession).toHaveBeenCalledWith("s-1");
  });

  it("removes a deleted session locally", async () => {
    const existing = makeSession({ id: "s-1" });
    const deleteSession = vi.fn(async () => {});
    const store = new AppStore(makeApi({
      listSessions: vi.fn(async () => [existing]),
      deleteSession,
    }));
    await store.loadAll();

    await store.deleteSession("s-1");

    expect(store.snapshot().sessions).toEqual([]);
    expect(deleteSession).toHaveBeenCalledWith("s-1");
  });

  it("strips a deleted jump session from cached chains", async () => {
    const jump = makeSession({ id: "j-1", name: "jump" });
    const target = makeSession({
      id: "s-1",
      name: "target",
      jumpSessions: ["j-1", "j-2"],
    });
    const store = new AppStore(makeApi({
      listSessions: vi.fn(async () => [jump, target]),
      deleteSession: vi.fn(async () => {}),
    }));
    await store.loadAll();

    await store.deleteSession("j-1");

    const cached = store.snapshot().sessions[0];
    expect(cached.id).toBe("s-1");
    expect(cached.jumpSessions).toEqual(["j-2"]);
  });

  it("persists settings and caches the backend-sanitized snapshot", async () => {
    const updateSettings = vi.fn(async (next: AppSettings) =>
      settings({ ...next, terminalFontSize: 20 }),
    );
    const store = new AppStore(makeApi({
      getSettings: vi.fn(async () => settings()),
      updateSettings,
    }));
    await store.loadAll();

    await store.saveSettings(settings({ theme: "light", terminalFontSize: 99 }));

    expect(updateSettings).toHaveBeenCalledTimes(1);
    expect(store.snapshot().settings).toMatchObject({
      theme: "light",
      terminalFontSize: 20,
    });
  });

  it("rethrows IpcError when saving settings fails", async () => {
    const store = new AppStore(makeApi({
      getSettings: vi.fn(async () => settings()),
      updateSettings: vi.fn(async () => {
        throw new IpcError("database", "写入失败");
      }),
    }));
    await store.loadAll();

    await expect(store.saveSettings(settings({ theme: "light" }))).rejects.toMatchObject({
      code: "database",
      message: "写入失败",
    });
    expect(store.snapshot().settings?.theme).toBe("dark");
  });

  it("delegates getAppInfo to the injected API", async () => {
    const info = {
      version: "1.2.3",
      appDataDir: "C:\\Users\\test\\AppData\\Roaming\\com.klyro.desktop",
      appLogDir: "C:\\Users\\test\\AppData\\Local\\com.klyro.desktop\\logs",
    };
    const getAppInfo = vi.fn(async () => info);
    const store = new AppStore(makeApi({ getAppInfo }));

    await expect(store.getAppInfo()).resolves.toBe(info);
    expect(getAppInfo).toHaveBeenCalledTimes(1);
  });

  it("delegates agent key and connection calls", async () => {
    const api = makeApi({
      agentApiKeyState: vi.fn(async () => "missing" as const),
      agentRevealApiKey: vi.fn(async () => "sk-test"),
      agentSetApiKey: vi.fn(async () => undefined),
      agentClearApiKey: vi.fn(async () => undefined),
      agentTestConnection: vi.fn(async () => ({
        ok: true,
        kind: "ok" as const,
        message: "连接成功",
        latencyMs: 3,
      })),
    });
    const store = new AppStore(api);

    await expect(store.getAgentApiKeyState("default")).resolves.toBe("missing");
    await expect(store.revealAgentApiKey("default")).resolves.toBe("sk-test");
    await store.saveAgentApiKey("default", "sk-test");
    await store.clearAgentApiKey("default");
    await expect(
      store.testAgentConnection({
        profileId: "default",
        baseUrl: "https://api.deepseek.com",
        model: "deepseek-chat",
      }),
    ).resolves.toMatchObject({ ok: true });

    expect(api.agentSetApiKey).toHaveBeenCalledWith("default", "sk-test");
    expect(api.agentRevealApiKey).toHaveBeenCalledWith("default");
    expect(api.agentClearApiKey).toHaveBeenCalledWith("default");
  });
});
