import { describe, expect, it, vi } from "vitest";
import type { AppApi } from "../ipc/commands";
import type { AppSettings, Folder, Session } from "../ipc/types";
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
    jumpHost: partial.jumpHost ?? null,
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
  };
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
    testConnection: vi.fn(),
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

    const form = { ...created, clearPassword: false, clearPassphrase: false };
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

    const form = { ...updated, clearPassword: false, clearPassphrase: false };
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
});
