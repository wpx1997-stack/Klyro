import { describe, expect, it } from "vitest";
import type { AppState } from "../store/app-store";
import type { Folder, Session } from "../ipc/types";
import { favoriteSessions, folderCounts, recentSessions, visibleSessions } from "./selectors";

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

function storeState(overrides: Partial<AppState> = {}): AppState {
  const folders = [makeFolder("f-prod", "生产")];
  const sessions = [
    makeSession({
      id: "s-1",
      name: "nginx-web",
      host: "10.0.0.5",
      user: "root",
      tags: ["nginx"],
      note: "生产 nginx",
      folderId: "f-prod",
      favorite: true,
      lastConnectedAt: "2026-11-24T10:00:00Z",
    }),
    makeSession({
      id: "s-2",
      name: "postgres-db",
      host: "10.0.0.6",
      user: "admin",
      lastConnectedAt: "2026-11-24T11:00:00Z",
    }),
  ];
  return {
    folders,
    sessions,
    settings: null,
    filter: "all",
    search: "",
    viewMode: "grid",
    loading: false,
    error: null,
    credentialWarning: false,
    ...overrides,
  };
}

describe("selectors", () => {
  it("filters by search across name, host, user, tag, note", () => {
    const state = storeState({ search: "nginx" });
    expect(visibleSessions(state).map((s) => s.id)).toEqual(["s-1"]);
  });

  it("returns recent sessions sorted and limited", () => {
    const state = storeState();
    expect(recentSessions(state, 4).map((s) => s.id)).toEqual(["s-2", "s-1"]);
  });

  it("counts sessions per folder", () => {
    expect(folderCounts(storeState())).toEqual({
      all: 2,
      recent: 2,
      favorites: 1,
      ungrouped: 1,
      "f-prod": 1,
    });
  });

  it("searches case-insensitively", () => {
    expect(visibleSessions(storeState({ search: "NGINX" })).map((s) => s.id)).toEqual(["s-1"]);
  });

  it("searches host, user and note", () => {
    expect(visibleSessions(storeState({ search: "10.0.0.6" })).map((s) => s.id)).toEqual(["s-2"]);
    expect(visibleSessions(storeState({ search: "admin" })).map((s) => s.id)).toEqual(["s-2"]);
    expect(visibleSessions(storeState({ search: "生产" })).map((s) => s.id)).toEqual(["s-1"]);
  });

  it("recent only includes sessions with a lastConnectedAt", () => {
    const state = storeState({
      sessions: [
        ...storeState().sessions,
        makeSession({ id: "s-3", name: "never-connected" }),
      ],
    });
    expect(recentSessions(state, 10).map((s) => s.id)).toEqual(["s-2", "s-1"]);
  });

  it("favoriteSessions returns only favorites", () => {
    expect(favoriteSessions(storeState()).map((s) => s.id)).toEqual(["s-1"]);
  });

  it("visibleSessions respects the folder filter", () => {
    expect(visibleSessions(storeState({ filter: "f-prod" })).map((s) => s.id)).toEqual(["s-1"]);
  });

  it("visibleSessions recent filter returns all recent sessions", () => {
    expect(visibleSessions(storeState({ filter: "recent" })).map((s) => s.id)).toEqual([
      "s-2",
      "s-1",
    ]);
  });

  it("visibleSessions favorites filter returns favorites only", () => {
    expect(visibleSessions(storeState({ filter: "favorites" })).map((s) => s.id)).toEqual(["s-1"]);
  });

  it("visibleSessions ungrouped filter returns sessions without a folder", () => {
    expect(visibleSessions(storeState({ filter: "ungrouped" })).map((s) => s.id)).toEqual(["s-2"]);
  });
});
