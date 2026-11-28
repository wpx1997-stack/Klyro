import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RemoteEntry } from "../ipc/types";
import { SftpPanel, formatModified } from "./panel";
import { visibleEntries } from "./store";
import { TransferStore, type TransferApi } from "./transfer-store";

const sftpCss = readFileSync(
  resolve(process.cwd(), "src/styles/views/sftp.css"),
  "utf8",
);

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

const homeEntries: RemoteEntry[] = [
  entry({
    path: "/home/qs/README.md",
    size: 1234,
    mode: 0o644,
    modified: 1_700_000_000,
  }),
  entry({
    path: "/home/qs/src",
    kind: "dir",
    size: 4096,
    mode: 0o755,
    modified: 1_700_000_100,
  }),
  entry({
    path: "/home/qs/latest",
    kind: "symlink",
    size: 7,
    mode: 0o777,
  }),
  entry({ path: "/home/qs/docs", kind: "dir", mode: 0o700 }),
];

function fakeApi(overrides: Record<string, unknown> = {}) {
  const sftpList = vi.fn(async (_terminalId: string, path: string) => {
    if (path === "/home/qs/empty") {
      return { entries: [], hiddenNonUtf8: 0 };
    }
    if (path === "/home/qs/src") {
      return {
        entries: [entry({ path: "/home/qs/src/main.ts", size: 42 })],
        hiddenNonUtf8: 0,
      };
    }
    return { entries: homeEntries, hiddenNonUtf8: 2 };
  });
  const sftpCanonicalize = vi.fn(async () => "/home/qs");
  const sftpClose = vi.fn(async () => undefined);
  const api = { sftpList, sftpCanonicalize, sftpClose, ...overrides };
  return {
    api,
    sftpList: api.sftpList as typeof sftpList,
    sftpCanonicalize: api.sftpCanonicalize as typeof sftpCanonicalize,
    sftpClose: api.sftpClose as typeof sftpClose,
  };
}

async function flush(times = 8): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await Promise.resolve();
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function keydown(target: HTMLElement, key: string): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
  });
  target.dispatchEvent(event);
  return event;
}

/** 5000-entry listing used by the windowing tests. */
function largeEntries(count = 5000): RemoteEntry[] {
  return Array.from({ length: count }, (_, index) => {
    const isDir = index % 10 === 0;
    const name = `${isDir ? "dir" : "file"}-${String(index).padStart(
      4,
      "0",
    )}${isDir ? "" : ".txt"}`;
    return entry({
      path: `/big/${name}`,
      name,
      kind: isDir ? "dir" : "file",
      size: isDir ? 4096 : index * 17,
      modified: 1_700_000_000 + index,
      mode: isDir ? 0o755 : 0o644,
    });
  });
}

function largePanelApi(count = 5000) {
  const entries = largeEntries(count);
  const { api } = fakeApi({
    sftpList: vi.fn(async () => ({ entries, hiddenNonUtf8: 0 })),
  });
  return { api, entries };
}

/** Waits for the panel's coalesced scroll render (rAF or its fallback). */
async function nextFrame(): Promise<void> {
  await new Promise<void>((resolve) => {
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => resolve());
    } else {
      setTimeout(resolve, 20);
    }
  });
}

afterEach(() => {
  document.body.replaceChildren();
});

describe("SftpPanel", () => {
  it("renders breadcrumbs, directories first, metadata, symlinks, and the hidden warning", async () => {
    const { api } = fakeApi();
    const panel = new SftpPanel({ api });
    document.body.append(panel.element);

    await panel.open("term-1", "/home/qs");

    expect(
      panel.element.querySelector(".qs-sftp-breadcrumb")?.textContent,
    ).toContain("home");
    const rows = Array.from(
      panel.element.querySelectorAll<HTMLElement>(".qs-sftp-row"),
    );
    expect(rows.map((row) => row.dataset.kind)).toEqual([
      "dir",
      "dir",
      "symlink",
      "file",
    ]);
    expect(rows[0].textContent).toContain("docs");
    expect(rows[1].textContent).toContain("src");

    const fileRow = rows.find((row) => row.dataset.path === "/home/qs/README.md")!;
    expect(fileRow.textContent).toContain("1.2 KB");
    expect(fileRow.textContent).toContain("644");
    expect(fileRow.textContent).not.toContain("—");

    const linkRow = rows.find((row) => row.dataset.path === "/home/qs/latest")!;
    expect(linkRow.classList.contains("is-symlink")).toBe(true);
    expect(linkRow.querySelector(".qs-sftp-link-mark")).not.toBeNull();

    const warning = panel.element.querySelector<HTMLElement>(".qs-sftp-warning");
    expect(warning?.hidden).toBe(false);
    expect(warning?.textContent).toContain("2 个非 UTF-8 文件名已隐藏");
  });

  it("selects one row and navigates into a directory on double click", async () => {
    const { api, sftpList } = fakeApi();
    const panel = new SftpPanel({ api });
    document.body.append(panel.element);
    await panel.open("term-1", "/home/qs");

    const rows = panel.element.querySelectorAll<HTMLElement>(".qs-sftp-row");
    const docs = Array.from(rows).find((row) => row.dataset.path === "/home/qs/docs")!;
    const src = Array.from(rows).find((row) => row.dataset.path === "/home/qs/src")!;

    docs.click();
    expect(docs.getAttribute("aria-selected")).toBe("true");
    expect(panel.store.snapshot().selection).toBe("/home/qs/docs");

    src.click();
    expect(src.getAttribute("aria-selected")).toBe("true");
    expect(docs.getAttribute("aria-selected")).toBe("false");
    expect(panel.store.snapshot().selection).toBe("/home/qs/src");

    src.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    await flush();

    expect(sftpList).toHaveBeenCalledWith("term-1", "/home/qs/src");
    expect(panel.store.snapshot().path).toBe("/home/qs/src");
    expect(panel.element.textContent).toContain("main.ts");
  });

  it("filters the loaded rows without another API request", async () => {
    const { api, sftpList } = fakeApi();
    const panel = new SftpPanel({ api });
    document.body.append(panel.element);
    await panel.open("term-1", "/home/qs");
    sftpList.mockClear();

    const input = panel.element.querySelector<HTMLInputElement>(
      ".qs-sftp-filter-input",
    )!;
    input.value = "readme";
    input.dispatchEvent(new Event("input", { bubbles: true }));

    const rows = panel.element.querySelectorAll<HTMLElement>(".qs-sftp-row");
    expect(rows).toHaveLength(1);
    expect(rows[0].dataset.path).toBe("/home/qs/README.md");
    expect(sftpList).not.toHaveBeenCalled();
  });

  it("renders only a windowed slice of a large directory", async () => {
    const { api, entries } = largePanelApi();
    const panel = new SftpPanel({ api });
    document.body.append(panel.element);
    await panel.open("term-1", "/big");

    const list = panel.element.querySelector<HTMLElement>(".qs-sftp-list")!;
    const rows = panel.element.querySelectorAll<HTMLElement>(".qs-sftp-row");
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(100);
    expect(list.style.paddingTop).toBe("0px");
    expect(list.style.paddingBottom).toBe(
      `${(entries.length - rows.length) * 23}px`,
    );
    expect(rows[0].getAttribute("aria-setsize")).toBe("5000");
    expect(rows[0].getAttribute("aria-posinset")).toBe("1");
  });

  it("renders the scrolled window with absolute row positions", async () => {
    const { api } = largePanelApi();
    const panel = new SftpPanel({ api });
    document.body.append(panel.element);
    await panel.open("term-1", "/big");

    const list = panel.element.querySelector<HTMLElement>(".qs-sftp-list")!;
    list.scrollTop = 2300;
    list.dispatchEvent(new Event("scroll"));
    await nextFrame();

    const rows = Array.from(
      list.querySelectorAll<HTMLElement>(".qs-sftp-row"),
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(100);
    expect(list.style.paddingTop).toBe(`${92 * 23}px`);
    expect(rows[0].getAttribute("aria-posinset")).toBe("93");

    rows[2].click();
    expect(rows[2].getAttribute("aria-selected")).toBe("true");
    expect(panel.store.snapshot().selection).toBe(rows[2].dataset.path);
  });

  it("windows a filtered result and returns to the top when cleared", async () => {
    const { api } = largePanelApi();
    const panel = new SftpPanel({ api });
    document.body.append(panel.element);
    await panel.open("term-1", "/big");

    const list = panel.element.querySelector<HTMLElement>(".qs-sftp-list")!;
    list.scrollTop = 46000;
    list.dispatchEvent(new Event("scroll"));
    await nextFrame();
    expect(list.style.paddingTop).not.toBe("0px");

    const input = panel.element.querySelector<HTMLInputElement>(
      ".qs-sftp-filter-input",
    )!;
    input.value = "file-4999";
    input.dispatchEvent(new Event("input", { bubbles: true }));

    let rows = list.querySelectorAll<HTMLElement>(".qs-sftp-row");
    expect(rows).toHaveLength(1);
    expect(rows[0].dataset.path).toBe("/big/file-4999.txt");
    expect(list.style.paddingTop).toBe("0px");
    expect(list.style.paddingBottom).toBe("0px");

    input.value = "";
    input.dispatchEvent(new Event("input", { bubbles: true }));

    expect(list.scrollTop).toBe(0);
    rows = list.querySelectorAll<HTMLElement>(".qs-sftp-row");
    expect(rows.length).toBeLessThan(100);
    expect(rows[0].getAttribute("aria-posinset")).toBe("1");
  });

  it("scrolls keyboard-selected rows into the window", async () => {
    const { api, entries } = largePanelApi();
    const panel = new SftpPanel({ api });
    document.body.append(panel.element);
    await panel.open("term-1", "/big");

    const list = panel.element.querySelector<HTMLElement>(".qs-sftp-list")!;
    const sorted = visibleEntries(entries, "");
    list.focus();

    keydown(list, "End");
    expect(panel.store.snapshot().selection).toBe(
      sorted[sorted.length - 1].path,
    );
    const selected = list.querySelector<HTMLElement>(
      ".qs-sftp-row.is-selected",
    )!;
    expect(selected).not.toBeNull();
    expect(selected.getAttribute("aria-posinset")).toBe("5000");
    expect(list.getAttribute("aria-activedescendant")).toBe(selected.id);
    expect(list.style.paddingTop).not.toBe("0px");

    keydown(list, "Home");
    expect(panel.store.snapshot().selection).toBe(sorted[0].path);
    expect(list.scrollTop).toBe(0);
    const first = list.querySelector<HTMLElement>(".qs-sftp-row")!;
    expect(first.getAttribute("aria-selected")).toBe("true");
    expect(list.getAttribute("aria-activedescendant")).toBe(first.id);

    keydown(list, "PageDown");
    expect(panel.store.snapshot().selection).toBe(sorted[25].path);
    expect(
      list.querySelector<HTMLElement>(".qs-sftp-row.is-selected"),
    ).not.toBeNull();

    keydown(list, "PageUp");
    expect(panel.store.snapshot().selection).toBe(sorted[0].path);
  });

  it("updates the scroll extent when the entry count changes in place", async () => {
    const initial = largeEntries(5000);
    const reduced = largeEntries(3000);
    const sftpList = vi.fn();
    sftpList.mockResolvedValueOnce({ entries: initial, hiddenNonUtf8: 0 });
    sftpList.mockResolvedValueOnce({ entries: reduced, hiddenNonUtf8: 0 });
    const { api } = fakeApi({ sftpList });
    const panel = new SftpPanel({ api });
    document.body.append(panel.element);
    await panel.open("term-1", "/big");

    const list = panel.element.querySelector<HTMLElement>(".qs-sftp-list")!;
    const rowsBefore = list.querySelectorAll<HTMLElement>(".qs-sftp-row").length;
    expect(rowsBefore).toBeLessThan(100);
    const paddingBefore = list.style.paddingBottom;

    await panel.store.refresh();

    const rows = list.querySelectorAll<HTMLElement>(".qs-sftp-row");
    expect(rows.length).toBe(rowsBefore);
    expect(list.style.paddingBottom).toBe(
      `${(reduced.length - rows.length) * 23}px`,
    );
    expect(list.style.paddingBottom).not.toBe(paddingBefore);
    expect(rows[0].getAttribute("aria-setsize")).toBe("3000");
  });

  it("drops aria-activedescendant while the selection is outside the window", async () => {
    const { api } = largePanelApi();
    const panel = new SftpPanel({ api });
    document.body.append(panel.element);
    await panel.open("term-1", "/big");

    const list = panel.element.querySelector<HTMLElement>(".qs-sftp-list")!;
    const first = list.querySelector<HTMLElement>(".qs-sftp-row")!;
    first.click();
    expect(list.getAttribute("aria-activedescendant")).toBe(first.id);

    list.scrollTop = 50000;
    list.dispatchEvent(new Event("scroll"));
    await nextFrame();
    expect(list.getAttribute("aria-activedescendant")).toBeNull();
    expect(list.querySelector(".qs-sftp-row.is-selected")).toBeNull();

    list.scrollTop = 0;
    list.dispatchEvent(new Event("scroll"));
    await nextFrame();
    const restored = list.querySelector<HTMLElement>(".qs-sftp-row.is-selected");
    expect(restored).not.toBeNull();
    expect(list.getAttribute("aria-activedescendant")).toBe(restored!.id);
  });

  it("shows empty and filtered-empty states", async () => {
    const { api } = fakeApi();
    const panel = new SftpPanel({ api });
    document.body.append(panel.element);
    await panel.open("term-1", "/home/qs");

    await panel.store.navigate("/home/qs/empty");
    expect(panel.element.querySelector(".qs-sftp-state")?.textContent).toContain(
      "此目录为空",
    );

    const input = panel.element.querySelector<HTMLInputElement>(
      ".qs-sftp-filter-input",
    )!;
    input.value = "does-not-match";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(panel.element.querySelector(".qs-sftp-state")?.textContent).toContain(
      "没有匹配的条目",
    );
  });

  it("shows an error with a retry action", async () => {
    const listing = { entries: homeEntries, hiddenNonUtf8: 0 };
    const { api, sftpList } = fakeApi({
      sftpList: vi
        .fn()
        .mockRejectedValueOnce({ code: "sftp", message: "权限不足" })
        .mockResolvedValue(listing),
    });
    const panel = new SftpPanel({ api });
    document.body.append(panel.element);

    await panel.open("term-1", null);

    const state = panel.element.querySelector<HTMLElement>(".qs-sftp-state")!;
    expect(state.hidden).toBe(false);
    expect(state.textContent).toContain("权限不足");
    const retry = state.querySelector<HTMLButtonElement>(".qs-sftp-retry")!;
    expect(retry).not.toBeNull();

    retry.click();
    await flush();

    expect(sftpList).toHaveBeenCalledTimes(2);
    expect(panel.element.querySelectorAll(".qs-sftp-row")).toHaveLength(4);
    expect(panel.store.snapshot().error).toBeNull();
  });

  it("uses sftp_canonicalize for the initial home path and calls the file hook", async () => {
    const onOpenFile = vi.fn();
    const { api, sftpList, sftpCanonicalize } = fakeApi();
    const panel = new SftpPanel({ api, onOpenFile });
    document.body.append(panel.element);

    await panel.open("term-1", null);
    expect(sftpCanonicalize).toHaveBeenCalledWith("term-1", ".");
    expect(sftpList).toHaveBeenCalledWith("term-1", "/home/qs");

    const file = panel.element.querySelector<HTMLElement>(
      '.qs-sftp-row[data-path="/home/qs/README.md"]',
    )!;
    file.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    expect(onOpenFile).toHaveBeenCalledWith(
      expect.objectContaining({ path: "/home/qs/README.md", kind: "file" }),
    );
  });

  it("collapses through its toolbar button and notifies the owner", async () => {
    const onCollapseChange = vi.fn();
    const { api } = fakeApi();
    const panel = new SftpPanel({ api, onCollapseChange });
    document.body.append(panel.element);
    await panel.open("term-1", "/home/qs");

    const collapse = panel.element.querySelector<HTMLButtonElement>(
      ".qs-sftp-collapse",
    )!;
    collapse.click();

    expect(panel.collapsed).toBe(true);
    expect(panel.element.classList.contains("is-collapsed")).toBe(true);
    expect(onCollapseChange).toHaveBeenLastCalledWith(true);

    collapse.click();
    expect(panel.collapsed).toBe(false);
    expect(onCollapseChange).toHaveBeenLastCalledWith(false);
  });

  it("rebinds to a new terminal id, closes the old session, and keeps the path", async () => {
    const { api, sftpList, sftpClose } = fakeApi();
    const panel = new SftpPanel({ api });
    document.body.append(panel.element);
    await panel.open("term-1", "/home/qs");
    sftpList.mockClear();

    await panel.rebind("term-2");

    expect(sftpClose).toHaveBeenCalledWith("term-1");
    expect(sftpList).toHaveBeenCalledWith("term-2", "/home/qs");
    expect(panel.store.snapshot().path).toBe("/home/qs");
  });

  it("falls back to the remote home when rebinding cannot list the current path", async () => {
    const { api, sftpList, sftpCanonicalize } = fakeApi();
    const panel = new SftpPanel({ api });
    document.body.append(panel.element);
    await panel.open("term-1", "/srv/app");
    sftpList.mockRejectedValueOnce({
      code: "sftp",
      message: "目录不存在",
    });

    await panel.rebind("term-2");

    expect(sftpCanonicalize).toHaveBeenCalledWith("term-2", ".");
    expect(sftpList).toHaveBeenLastCalledWith("term-2", "/home/qs");
    expect(panel.store.snapshot().path).toBe("/home/qs");
    expect(panel.store.snapshot().error).toBeNull();
  });

  it("closes the browsing session and clears state", async () => {
    const { api, sftpClose } = fakeApi();
    const panel = new SftpPanel({ api });
    document.body.append(panel.element);
    await panel.open("term-1", "/home/qs");

    panel.close();

    expect(sftpClose).toHaveBeenCalledWith("term-1");
    expect(panel.store.snapshot()).toMatchObject({
      terminalId: null,
      path: null,
      entries: [],
      selection: null,
    });
  });

  it("shows 未连接 before binding and after closing", async () => {
    const { api } = fakeApi();
    const panel = new SftpPanel({ api });
    document.body.append(panel.element);

    expect(panel.element.querySelector(".qs-sftp-state")?.textContent).toContain(
      "未连接",
    );

    await panel.open("term-1", "/home/qs");
    panel.close();

    expect(panel.element.querySelector(".qs-sftp-state")?.textContent).toContain(
      "未连接",
    );
  });

  it("clears the filter when navigating to a different directory", async () => {
    const { api } = fakeApi();
    const panel = new SftpPanel({ api });
    document.body.append(panel.element);
    await panel.open("term-1", "/home/qs");

    const input = panel.element.querySelector<HTMLInputElement>(
      ".qs-sftp-filter-input",
    )!;
    input.value = "readme";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(panel.store.snapshot().filter).toBe("readme");

    await panel.store.navigate("/home/qs/src");

    expect(panel.store.snapshot().filter).toBe("");
    expect(input.value).toBe("");
  });

  it("supports keyboard selection and opening through the listbox", async () => {
    const onOpenFile = vi.fn();
    const { api } = fakeApi();
    const panel = new SftpPanel({ api, onOpenFile });
    document.body.append(panel.element);
    await panel.open("term-1", "/home/qs");
    const list = panel.element.querySelector<HTMLElement>(".qs-sftp-list")!;
    list.focus();

    expect(list.tabIndex).toBe(0);
    keydown(list, "ArrowDown");
    const docs = panel.element.querySelector<HTMLElement>(
      '.qs-sftp-row[data-path="/home/qs/docs"]',
    )!;
    expect(panel.store.snapshot().selection).toBe("/home/qs/docs");
    expect(docs.getAttribute("aria-selected")).toBe("true");
    expect(list.getAttribute("aria-activedescendant")).toBe(docs.id);

    keydown(list, "End");
    expect(panel.store.snapshot().selection).toBe("/home/qs/README.md");
    keydown(list, "ArrowUp");
    expect(panel.store.snapshot().selection).toBe("/home/qs/latest");
    keydown(list, "Home");
    expect(panel.store.snapshot().selection).toBe("/home/qs/docs");
    keydown(list, "ArrowDown");
    expect(panel.store.snapshot().selection).toBe("/home/qs/src");

    expect(keydown(list, "Enter").defaultPrevented).toBe(true);
    await flush();
    expect(panel.store.snapshot().path).toBe("/home/qs/src");

    keydown(list, "ArrowDown");
    expect(panel.store.snapshot().selection).toBe("/home/qs/src/main.ts");
    keydown(list, "Enter");
    expect(onOpenFile).toHaveBeenCalledWith(
      expect.objectContaining({ path: "/home/qs/src/main.ts" }),
    );

    await panel.store.navigate("/home/qs");
    panel.store.select(null);
    keydown(list, " ");
    expect(panel.store.snapshot().selection).toBe("/home/qs/docs");
  });

  it("closes an existing bound session before opening a new terminal", async () => {
    const { api, sftpClose } = fakeApi();
    const panel = new SftpPanel({ api });
    document.body.append(panel.element);
    await panel.open("term-1", "/home/qs");

    await panel.open("term-2", "/home/qs");

    expect(sftpClose).toHaveBeenCalledWith("term-1");
    expect(panel.terminalId).toBe("term-2");
  });

  it("falls back to the remote home when defaultPath cannot be listed", async () => {
    const { api, sftpList, sftpCanonicalize } = fakeApi();
    sftpList.mockRejectedValueOnce({ code: "sftp", message: "目录不存在" });
    const panel = new SftpPanel({ api });
    document.body.append(panel.element);

    await panel.open("term-1", "/missing");

    expect(sftpCanonicalize).toHaveBeenCalledWith("term-1", ".");
    expect(sftpList).toHaveBeenCalledWith("term-1", "/home/qs");
    expect(panel.store.snapshot().path).toBe("/home/qs");
    expect(panel.store.snapshot().error).toBeNull();
  });

  it("does not override a newer user navigation while opening a missing default path", async () => {
    const { api, sftpList, sftpCanonicalize } = fakeApi();
    const panel = new SftpPanel({ api });
    document.body.append(panel.element);

    const pending = deferred<{ entries: RemoteEntry[]; hiddenNonUtf8: number }>();
    sftpList.mockImplementationOnce(() => pending.promise);
    const opening = panel.open("term-1", "/missing");
    await flush();

    await panel.store.navigate("/home/qs");
    pending.reject({ code: "sftp", message: "目录不存在" });
    await opening;

    expect(panel.store.snapshot().path).toBe("/home/qs");
    expect(sftpCanonicalize).not.toHaveBeenCalled();
  });

  it("does not override a newer user navigation while rebinding", async () => {
    const { api, sftpList, sftpCanonicalize } = fakeApi();
    const panel = new SftpPanel({ api });
    document.body.append(panel.element);
    await panel.open("term-1", "/srv/app");
    sftpCanonicalize.mockClear();

    const pending = deferred<{ entries: RemoteEntry[]; hiddenNonUtf8: number }>();
    sftpList.mockImplementationOnce(() => pending.promise);
    const rebinding = panel.rebind("term-2");
    await flush();

    await panel.store.navigate("/home/qs");
    pending.resolve({ entries: homeEntries, hiddenNonUtf8: 2 });
    await rebinding;

    expect(panel.store.snapshot().path).toBe("/home/qs");
    expect(sftpCanonicalize).not.toHaveBeenCalled();
  });

  it("enables the follow toggle and flips the store flag", () => {
    const { api } = fakeApi();
    const panel = new SftpPanel({ api });
    const follow = panel.element.querySelector<HTMLButtonElement>(
      ".qs-sftp-follow",
    )!;

    expect(follow.disabled).toBe(false);
    expect(follow.title).toContain("OSC 7");
    expect(follow.title).toContain("/proc");
    expect(follow.getAttribute("aria-pressed")).toBe("true");

    follow.click();
    expect(panel.store.snapshot().follow).toBe(false);
    expect(follow.getAttribute("aria-pressed")).toBe("false");

    follow.click();
    expect(panel.store.snapshot().follow).toBe(true);
    expect(follow.getAttribute("aria-pressed")).toBe("true");
  });

  it("navigates on followCwd and ignores relative values", async () => {
    const { api, sftpList } = fakeApi();
    const panel = new SftpPanel({ api });
    await panel.open("term-1", "/home/qs");
    sftpList.mockClear();

    panel.followCwd("/home/qs/src");
    await flush();
    expect(sftpList).toHaveBeenCalledWith("term-1", "/home/qs/src");
    expect(panel.store.snapshot().path).toBe("/home/qs/src");

    panel.followCwd("relative/dir");
    await flush();
    expect(sftpList).toHaveBeenCalledTimes(1);
  });

  it("formats compact dates by current year", () => {
    const now = new Date();
    const sameYear = new Date(now.getFullYear(), 4, 6, 7, 8).getTime() / 1000;
    expect(formatModified(sameYear, true)).toBe("05-06");
    const otherYear = new Date(2001, 0, 2, 3, 4).getTime() / 1000;
    expect(formatModified(otherYear, true)).toBe("01-01-02");
  });

  it("uses compact rows on the left and full rows below", async () => {
    const { api } = fakeApi();
    const panel = new SftpPanel({ api });
    document.body.append(panel.element);
    await panel.open("term-1", "/home/qs");

    expect(panel.element.classList.contains("is-placement-left")).toBe(true);
    const row = panel.element.querySelector<HTMLElement>(
      '.qs-sftp-row[data-path="/home/qs/README.md"]',
    )!;
    expect(row.querySelector(".qs-sftp-time")!.textContent).toBe(
      formatModified(1_700_000_000, true),
    );
    expect(row.title).toContain(formatModified(1_700_000_000, false));
    expect(row.title).toContain("权限 644");
    expect(row.title).toContain("README.md");

    panel.setPlacement("bottom");
    expect(panel.element.classList.contains("is-placement-bottom")).toBe(true);
    const bottomRow = panel.element.querySelector<HTMLElement>(
      '.qs-sftp-row[data-path="/home/qs/README.md"]',
    )!;
    expect(bottomRow.querySelector(".qs-sftp-time")!.textContent).toBe(
      formatModified(1_700_000_000, false),
    );
  });

  it("toggles placement through the toolbar button", () => {
    const { api } = fakeApi();
    const onTogglePlacement = vi.fn();
    const panel = new SftpPanel({ api, onTogglePlacement });
    document.body.append(panel.element);

    panel.element
      .querySelector<HTMLButtonElement>(".qs-sftp-placement")!
      .click();

    expect(onTogglePlacement).toHaveBeenCalledTimes(1);
  });

  it("updates the placement button when set externally", () => {
    const { api } = fakeApi();
    const panel = new SftpPanel({ api });
    document.body.append(panel.element);

    panel.setPlacement("bottom");
    const button = panel.element.querySelector<HTMLButtonElement>(
      ".qs-sftp-placement",
    )!;
    expect(button.title).toBe("文件区移至左侧");
    expect(button.querySelector("use")!.getAttribute("href")).toBe(
      "#i-panel-left",
    );
  });

  it("reserves the full timestamp width in bottom placement", () => {
    const rowRule = /\.qs-sftp-row\s*\{([^}]*)\}/.exec(sftpCss)?.[1] ?? "";
    expect(rowRule).toContain("max-content");
    const leftRule =
      /\.qs-sftp\.is-placement-left \.qs-sftp-row\s*\{([^}]*)\}/.exec(
        sftpCss,
      )?.[1] ?? "";
    expect(leftRule).toContain("15px minmax(0, 1fr) 52px 62px");
  });

  it("keeps the placement control in a wrapping toolbar action group", () => {
    const { api } = fakeApi();
    const panel = new SftpPanel({ api });
    document.body.append(panel.element);

    const actions = panel.element.querySelector<HTMLElement>(
      ".qs-sftp-toolbar-actions",
    );
    expect(actions).not.toBeNull();
    expect(actions!.querySelector(".qs-sftp-placement")).not.toBeNull();
    expect(actions!.querySelector(".qs-sftp-collapse")).not.toBeNull();
    expect(sftpCss).toMatch(
      /\.qs-sftp-toolbar\s*\{[^}]*flex-wrap:\s*wrap/s,
    );
    expect(sftpCss).toMatch(
      /\.qs-sftp-toolbar-actions\s*\{[^}]*flex-wrap:\s*wrap/s,
    );
  });

  it("exposes the transfer store without embedding transfer UI", () => {
    const transfer = new TransferStore({} as TransferApi);
    const { api } = fakeApi();
    const panel = new SftpPanel({ api, transfer });
    document.body.append(panel.element);

    expect(panel.transferStore).toBe(transfer);
    expect(panel.element.querySelector(".qs-sftp-transfers")).toBeNull();
    expect(panel.element.querySelector(".qs-sftp-transfer-toggle")).toBeNull();
  });
});
