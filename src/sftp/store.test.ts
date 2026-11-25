import { describe, expect, it, vi } from "vitest";
import type { RemoteEntry } from "../ipc/types";
import {
  SftpStore,
  filterEntries,
  sortEntries,
  visibleEntries,
} from "./store";

function entry(overrides: Partial<RemoteEntry> & { path: string }): RemoteEntry {
  return {
    name: overrides.name ?? overrides.path.split("/").pop() ?? overrides.path,
    path: overrides.path,
    kind: overrides.kind ?? "file",
    size: overrides.size ?? 0,
    modified: overrides.modified ?? null,
    mode: overrides.mode ?? null,
  };
}

function fakeApi(overrides: Record<string, unknown> = {}) {
  return {
    sftpList: vi.fn(async () => ({
      entries: [
        entry({ path: "/home/qs/report.txt", size: 12 }),
        entry({ path: "/home/qs/src", kind: "dir" }),
      ],
      hiddenNonUtf8: 2,
    })),
    ...overrides,
  };
}

describe("SftpStore", () => {
  it("loads a listing into path/entries/hiddenNonUtf8 and clears loading", async () => {
    const api = fakeApi();
    const store = new SftpStore(api);
    store.reset("term-1");

    const loading = store.load("/home/qs");
    expect(store.snapshot()).toMatchObject({
      terminalId: "term-1",
      path: "/home/qs",
      loading: true,
      error: null,
    });

    await expect(loading).resolves.toBe(true);
    expect(api.sftpList).toHaveBeenCalledWith("term-1", "/home/qs");
    expect(store.snapshot()).toMatchObject({
      path: "/home/qs",
      hiddenNonUtf8: 2,
      loading: false,
      error: null,
    });
    expect(store.snapshot().entries.map((item) => item.path)).toEqual([
      "/home/qs/report.txt",
      "/home/qs/src",
    ]);
  });

  it("stores a readable error and leaves loading", async () => {
    const api = fakeApi({
      sftpList: vi.fn(async () => {
        throw { code: "sftp", message: "无法列出目录" };
      }),
    });
    const store = new SftpStore(api);
    store.reset("term-1");

    await expect(store.load("/root")).resolves.toBe(false);

    expect(store.snapshot()).toMatchObject({
      path: "/root",
      entries: [],
      loading: false,
      error: "无法列出目录",
    });
  });

  it("navigates and refreshes through the same list API", async () => {
    const api = fakeApi();
    const store = new SftpStore(api);
    store.reset("term-1");

    await store.navigate("/var/log");
    expect(store.snapshot().path).toBe("/var/log");

    api.sftpList.mockClear();
    await store.refresh();
    expect(api.sftpList).toHaveBeenCalledWith("term-1", "/var/log");
  });

  it("filters the already loaded entries without calling the API", async () => {
    const api = fakeApi();
    const store = new SftpStore(api);
    store.reset("term-1");
    await store.load("/home/qs");
    api.sftpList.mockClear();

    store.setFilter("SRC");

    expect(store.snapshot().filter).toBe("SRC");
    expect(api.sftpList).not.toHaveBeenCalled();
    expect(
      filterEntries(store.snapshot().entries, store.snapshot().filter).map(
        (item) => item.path,
      ),
    ).toEqual(["/home/qs/src"]);

    await store.navigate("/var/log");
    expect(store.snapshot().filter).toBe("");
  });

  it("sorts directories first and uses a stable case-insensitive name order", () => {
    const entries = [
      entry({ path: "/x/zeta.txt" }),
      entry({ path: "/x/alpha.txt" }),
      entry({ path: "/x/Beta", kind: "dir" }),
      entry({ path: "/x/alpha-dir", kind: "dir" }),
    ];

    expect(sortEntries(entries).map((item) => item.name)).toEqual([
      "alpha-dir",
      "Beta",
      "alpha.txt",
      "zeta.txt",
    ]);
    expect(visibleEntries(entries, "alpha").map((item) => item.name)).toEqual([
      "alpha-dir",
      "alpha.txt",
    ]);
  });

  it("tracks the follow flag, selection, and reset state", async () => {
    const api = fakeApi();
    const store = new SftpStore(api);
    store.reset("term-1");

    expect(store.snapshot().follow).toBe(true);
    store.setFollow(false);
    expect(store.snapshot().follow).toBe(false);

    await store.load("/home/qs");
    expect(store.snapshot().follow).toBe(false);
    store.select("/home/qs/src");
    expect(store.snapshot().selection).toBe("/home/qs/src");

    store.setFilter("q");
    store.reset("term-2");
    expect(store.snapshot()).toMatchObject({
      terminalId: "term-2",
      path: null,
      entries: [],
      hiddenNonUtf8: 0,
      loading: false,
      error: null,
      selection: null,
      filter: "",
      follow: true,
    });
    expect(store.snapshot().follow).toBe(true);
  });

  it("keeps a selection only while it still exists after a refresh", async () => {
    const api = fakeApi();
    const store = new SftpStore(api);
    store.reset("term-1");
    await store.load("/home/qs");
    store.select("/home/qs/src");

    api.sftpList.mockResolvedValueOnce({
      entries: [entry({ path: "/home/qs/src", kind: "dir" })],
      hiddenNonUtf8: 0,
    });
    await store.refresh();
    expect(store.snapshot().selection).toBe("/home/qs/src");

    api.sftpList.mockResolvedValueOnce({
      entries: [entry({ path: "/home/qs/only.txt" })],
      hiddenNonUtf8: 0,
    });
    await store.refresh();
    expect(store.snapshot().selection).toBeNull();
  });

  it("ignores a stale listing response after a newer load", async () => {
    let resolveFirst!: (value: {
      entries: RemoteEntry[];
      hiddenNonUtf8: number;
    }) => void;
    const first = new Promise<{
      entries: RemoteEntry[];
      hiddenNonUtf8: number;
    }>((resolve) => {
      resolveFirst = resolve;
    });
    const api = fakeApi();
    api.sftpList
      .mockImplementationOnce(() => first)
      .mockResolvedValueOnce({
        entries: [entry({ path: "/new/file.txt" })],
        hiddenNonUtf8: 0,
      });
    const store = new SftpStore(api);
    store.reset("term-1");

    const slow = store.load("/slow");
    await store.load("/new");
    resolveFirst({
      entries: [entry({ path: "/slow/stale.txt" })],
      hiddenNonUtf8: 9,
    });

    await expect(slow).resolves.toBe(false);
    expect(store.snapshot()).toMatchObject({
      path: "/new",
      hiddenNonUtf8: 0,
    });
    expect(store.snapshot().entries.map((item) => item.path)).toEqual([
      "/new/file.txt",
    ]);
  });

  it("follows an absolute cwd only while the follow flag is on", async () => {
    const api = fakeApi();
    const store = new SftpStore(api);
    store.reset("term-1");
    await store.load("/home/qs");
    api.sftpList.mockClear();

    store.setFollow(false);
    await expect(store.navigateFromTerminal("/srv/app")).resolves.toBe(false);
    expect(store.snapshot().path).toBe("/home/qs");
    expect(api.sftpList).not.toHaveBeenCalled();

    store.setFollow(true);
    api.sftpList.mockResolvedValueOnce({
      entries: [entry({ path: "/srv/app/main.ts" })],
      hiddenNonUtf8: 1,
    });
    await expect(store.navigateFromTerminal("/srv/app")).resolves.toBe(true);
    expect(api.sftpList).toHaveBeenCalledWith("term-1", "/srv/app");
    expect(store.snapshot()).toMatchObject({
      path: "/srv/app",
      hiddenNonUtf8: 1,
      loading: false,
      error: null,
      filter: "",
      selection: null,
    });
    expect(store.snapshot().entries.map((item) => item.path)).toEqual([
      "/srv/app/main.ts",
    ]);
  });

  it("keeps the current listing visible while a followed path loads", async () => {
    let resolveListing!: (value: {
      entries: RemoteEntry[];
      hiddenNonUtf8: number;
    }) => void;
    const pending = new Promise<{
      entries: RemoteEntry[];
      hiddenNonUtf8: number;
    }>((resolve) => {
      resolveListing = resolve;
    });
    const api = fakeApi();
    const store = new SftpStore(api);
    store.reset("term-1");
    await store.load("/home/qs");
    store.select("/home/qs/src");
    store.setFilter("src");
    api.sftpList.mockImplementationOnce(() => pending);

    const following = store.navigateFromTerminal("/srv/app");
    expect(store.snapshot()).toMatchObject({
      path: "/home/qs",
      loading: false,
      selection: "/home/qs/src",
    });
    expect(store.snapshot().entries.map((item) => item.path)).toEqual([
      "/home/qs/report.txt",
      "/home/qs/src",
    ]);

    resolveListing({
      entries: [entry({ path: "/srv/app/main.ts" })],
      hiddenNonUtf8: 0,
    });
    await expect(following).resolves.toBe(true);
    expect(store.snapshot()).toMatchObject({
      path: "/srv/app",
      loading: false,
      filter: "",
      selection: null,
    });
  });

  it("does not preempt an in-flight user navigation", async () => {
    let resolveLoad!: (value: {
      entries: RemoteEntry[];
      hiddenNonUtf8: number;
    }) => void;
    const pending = new Promise<{
      entries: RemoteEntry[];
      hiddenNonUtf8: number;
    }>((resolve) => {
      resolveLoad = resolve;
    });
    const api = fakeApi();
    const store = new SftpStore(api);
    store.reset("term-1");
    await store.load("/home/qs");
    api.sftpList.mockClear();
    api.sftpList.mockImplementationOnce(() => pending);

    const navigation = store.load("/var/log");
    expect(store.snapshot().loading).toBe(true);
    await expect(store.navigateFromTerminal("/srv/app")).resolves.toBe(false);
    expect(api.sftpList).toHaveBeenCalledTimes(1);

    resolveLoad({
      entries: [entry({ path: "/var/log/syslog" })],
      hiddenNonUtf8: 0,
    });
    await expect(navigation).resolves.toBe(true);
    expect(store.snapshot()).toMatchObject({
      path: "/var/log",
      loading: false,
      error: null,
    });
    expect(store.snapshot().entries.map((item) => item.path)).toEqual([
      "/var/log/syslog",
    ]);
  });

  it("discards a follow that a newer user navigation supersedes", async () => {
    let resolveFollow!: (value: {
      entries: RemoteEntry[];
      hiddenNonUtf8: number;
    }) => void;
    const pending = new Promise<{
      entries: RemoteEntry[];
      hiddenNonUtf8: number;
    }>((resolve) => {
      resolveFollow = resolve;
    });
    const api = fakeApi();
    const store = new SftpStore(api);
    store.reset("term-1");
    await store.load("/home/qs");
    api.sftpList.mockImplementationOnce(() => pending).mockResolvedValueOnce({
      entries: [entry({ path: "/var/log/syslog" })],
      hiddenNonUtf8: 0,
    });

    const following = store.navigateFromTerminal("/srv/app");
    const navigation = store.load("/var/log");
    resolveFollow({
      entries: [entry({ path: "/srv/app/stale.txt" })],
      hiddenNonUtf8: 0,
    });
    await expect(following).resolves.toBe(false);
    await expect(navigation).resolves.toBe(true);

    expect(store.snapshot().path).toBe("/var/log");
    expect(store.snapshot().entries.map((item) => item.path)).toEqual([
      "/var/log/syslog",
    ]);
  });

  it("discards a stale follow after the newer navigation completes", async () => {
    let resolveFollow!: (value: {
      entries: RemoteEntry[];
      hiddenNonUtf8: number;
    }) => void;
    const pending = new Promise<{
      entries: RemoteEntry[];
      hiddenNonUtf8: number;
    }>((resolve) => {
      resolveFollow = resolve;
    });
    const api = fakeApi();
    const store = new SftpStore(api);
    store.reset("term-1");
    await store.load("/home/qs");
    api.sftpList.mockImplementationOnce(() => pending).mockResolvedValueOnce({
      entries: [entry({ path: "/var/log/syslog" })],
      hiddenNonUtf8: 0,
    });

    const following = store.navigateFromTerminal("/srv/app");
    await store.load("/var/log");
    expect(store.snapshot().path).toBe("/var/log");

    resolveFollow({
      entries: [entry({ path: "/srv/app/stale.txt" })],
      hiddenNonUtf8: 0,
    });
    await expect(following).resolves.toBe(false);
    expect(store.snapshot().path).toBe("/var/log");
    expect(store.snapshot().entries.map((item) => item.path)).toEqual([
      "/var/log/syslog",
    ]);
  });

  it("recovers follow after a failed request and after reset", async () => {
    const api = fakeApi();
    const store = new SftpStore(api);
    store.reset("term-1");
    await store.load("/home/qs");

    api.sftpList.mockRejectedValueOnce({
      code: "sftp_path",
      message: "路径不存在",
    });
    await expect(store.navigateFromTerminal("/missing")).resolves.toBe(false);

    api.sftpList.mockResolvedValueOnce({
      entries: [entry({ path: "/srv/app/main.ts" })],
      hiddenNonUtf8: 0,
    });
    await expect(store.navigateFromTerminal("/srv/app")).resolves.toBe(true);

    let releaseStuck!: () => void;
    const stuck = new Promise<{
      entries: RemoteEntry[];
      hiddenNonUtf8: number;
    }>((resolve) => {
      releaseStuck = () =>
        resolve({
          entries: [entry({ path: "/stuck/stale.txt" })],
          hiddenNonUtf8: 0,
        });
    });
    api.sftpList.mockImplementationOnce(() => stuck);
    const abandoned = store.navigateFromTerminal("/stuck");

    store.reset("term-2");
    await store.load("/home/qs");
    api.sftpList.mockResolvedValueOnce({
      entries: [entry({ path: "/after/reset.txt" })],
      hiddenNonUtf8: 0,
    });
    await expect(store.navigateFromTerminal("/after")).resolves.toBe(true);
    expect(store.snapshot().path).toBe("/after");

    releaseStuck();
    await expect(abandoned).resolves.toBe(false);
    expect(store.snapshot().path).toBe("/after");
  });

  it("does not commit a follow after the flag is turned off", async () => {
    let resolveListing!: (value: {
      entries: RemoteEntry[];
      hiddenNonUtf8: number;
    }) => void;
    const pending = new Promise<{
      entries: RemoteEntry[];
      hiddenNonUtf8: number;
    }>((resolve) => {
      resolveListing = resolve;
    });
    const api = fakeApi();
    const store = new SftpStore(api);
    store.reset("term-1");
    await store.load("/home/qs");
    api.sftpList.mockImplementationOnce(() => pending);

    const following = store.navigateFromTerminal("/srv/app");
    store.setFollow(false);
    resolveListing({
      entries: [entry({ path: "/srv/app/main.ts" })],
      hiddenNonUtf8: 0,
    });
    await expect(following).resolves.toBe(false);
    expect(store.snapshot().path).toBe("/home/qs");
  });

  it("silently preserves path, entries and selection when a follow fails", async () => {
    const api = fakeApi();
    const store = new SftpStore(api);
    store.reset("term-1");
    await store.load("/home/qs");
    store.select("/home/qs/src");
    store.setFilter("src");
    const before = store.snapshot();

    api.sftpList.mockRejectedValueOnce({
      code: "sftp_path",
      message: "路径不存在",
    });
    await expect(store.navigateFromTerminal("/missing")).resolves.toBe(false);

    const after = store.snapshot();
    expect(after).toMatchObject({
      path: "/home/qs",
      loading: false,
      error: null,
      selection: "/home/qs/src",
      filter: "src",
      hiddenNonUtf8: before.hiddenNonUtf8,
    });
    expect(after.entries).toEqual(before.entries);
  });

  it("ignores relative cwd values, the current path and an unbound store", async () => {
    const api = fakeApi();
    const store = new SftpStore(api);
    store.reset("term-1");
    await store.load("/home/qs");
    api.sftpList.mockClear();

    await expect(store.navigateFromTerminal("/home/qs")).resolves.toBe(false);
    await expect(store.navigateFromTerminal("relative/dir")).resolves.toBe(
      false,
    );
    await expect(store.navigateFromTerminal("")).resolves.toBe(false);
    await expect(store.navigateFromTerminal(null)).resolves.toBe(false);
    expect(api.sftpList).not.toHaveBeenCalled();

    store.reset(null);
    await expect(store.navigateFromTerminal("/srv/app")).resolves.toBe(false);
    expect(api.sftpList).not.toHaveBeenCalled();
  });
});
