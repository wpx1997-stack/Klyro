import { afterEach, describe, expect, it, vi } from "vitest";
import type { RemoteEntry } from "../ipc/types";
import {
  changePermissions,
  createEntry,
  deleteEntry,
  flagsToMode,
  modeToFlags,
  openFileOpsMenu,
  promptEntryName,
  renameEntry,
  validateEntryName,
  type FileOpsMenuActions,
  type PermissionFlags,
} from "./file-ops";
import { SftpPanel } from "./panel";

function remoteEntry(overrides: Partial<RemoteEntry> = {}): RemoteEntry {
  return {
    name: overrides.name ?? "a.txt",
    path: overrides.path ?? "/home/qs/a.txt",
    kind: overrides.kind ?? "file",
    size: overrides.size ?? 1024,
    modified: overrides.modified ?? null,
    mode: overrides.mode ?? 0o644,
  };
}

function fakeOps() {
  return {
    sftpMkdir: vi.fn<(terminalId: string, path: string) => Promise<void>>(
      async () => undefined,
    ),
    sftpCreateFile: vi.fn<(terminalId: string, path: string) => Promise<void>>(
      async () => undefined,
    ),
    sftpRename: vi.fn<
      (terminalId: string, from: string, to: string) => Promise<void>
    >(async () => undefined),
    sftpRemove: vi.fn<
      (terminalId: string, path: string, recursive: boolean) => Promise<void>
    >(async () => undefined),
    sftpChmod: vi.fn<
      (
        terminalId: string,
        path: string,
        mode: number,
        recursive: boolean,
      ) => Promise<void>
    >(async () => undefined),
  };
}

async function flush(times = 24): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await Promise.resolve();
  }
}

function dialog(): HTMLElement {
  const dialogs = Array.from(document.querySelectorAll<HTMLElement>(".qs-dialog"));
  return dialogs[dialogs.length - 1]!;
}

function nameInput(): HTMLInputElement {
  return dialog().querySelector<HTMLInputElement>(".qs-sftp-name-input")!;
}

function click(selector: string, root: ParentNode = document): void {
  const target = root.querySelector<HTMLButtonElement>(selector);
  if (!target) {
    throw new Error(`missing ${selector}`);
  }
  target.click();
}

function permissionCheckbox(scope: string, bit: string): HTMLInputElement {
  return dialog().querySelector<HTMLInputElement>(
    `.qs-sftp-perm-checkbox[data-scope="${scope}"][data-bit="${bit}"]`,
  )!;
}

function menuLabels(): string[] {
  return Array.from(
    document.querySelectorAll<HTMLElement>(".qs-menu__item"),
  ).map((item) => item.querySelector(".qs-menu__label")?.textContent ?? "");
}

function menuItem(label: string): HTMLButtonElement {
  const found = Array.from(
    document.querySelectorAll<HTMLButtonElement>(".qs-menu__item"),
  ).find((item) => item.textContent?.includes(label));
  if (!found) {
    throw new Error(`missing menu item ${label}`);
  }
  return found;
}

function menuActions(): FileOpsMenuActions {
  return {
    download: vi.fn(),
    rename: vi.fn(),
    delete: vi.fn(),
    permissions: vi.fn(),
    newFile: vi.fn(),
    newFolder: vi.fn(),
    refresh: vi.fn(),
  };
}

const originalBody = document.body.innerHTML;

afterEach(() => {
  document.body.innerHTML = originalBody;
  vi.restoreAllMocks();
});

describe("permission mode conversion", () => {
  it("maps 644, 755 and 600 to the 3x3 checkbox flags", () => {
    expect(modeToFlags(0o644)).toEqual({
      owner: { read: true, write: true, exec: false },
      group: { read: true, write: false, exec: false },
      other: { read: true, write: false, exec: false },
    });
    expect(modeToFlags(0o755)).toEqual({
      owner: { read: true, write: true, exec: true },
      group: { read: true, write: false, exec: true },
      other: { read: true, write: false, exec: true },
    });
    expect(modeToFlags(0o600)).toEqual({
      owner: { read: true, write: true, exec: false },
      group: { read: false, write: false, exec: false },
      other: { read: false, write: false, exec: false },
    });
  });

  it("ignores special bits when displaying and never sets them on save", () => {
    expect(modeToFlags(0o4755)).toEqual(modeToFlags(0o755));
    expect(modeToFlags(0o7777)).toEqual(modeToFlags(0o777));
    expect(flagsToMode(modeToFlags(0o4755))).toBe(0o755);
  });

  it("rejects invalid modes", () => {
    for (const invalid of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 0o10000]) {
      expect(() => modeToFlags(invalid)).toThrow();
    }
  });

  it("converts every checkbox combination back to a mode", () => {
    expect(flagsToMode(modeToFlags(0))).toBe(0);
    expect(flagsToMode(modeToFlags(0o777))).toBe(0o777);
    for (const mode of [0o644, 0o755, 0o600, 0o640, 0o604, 0o444, 0o111]) {
      expect(flagsToMode(modeToFlags(mode))).toBe(mode);
    }
    const explicit: PermissionFlags = {
      owner: { read: false, write: false, exec: false },
      group: { read: false, write: true, exec: false },
      other: { read: true, write: false, exec: false },
    };
    expect(flagsToMode(explicit)).toBe(0o024);
  });

  it("round-trips every permission combination", () => {
    for (let mode = 0; mode <= 0o777; mode += 1) {
      expect(flagsToMode(modeToFlags(mode))).toBe(mode);
    }
  });
});

describe("entry name validation", () => {
  it("rejects empty, slash, NUL, dot and dot-dot names", () => {
    expect(validateEntryName("")).not.toBeNull();
    expect(validateEntryName("   ")).not.toBeNull();
    expect(validateEntryName("a/b")).not.toBeNull();
    expect(validateEntryName("/")).not.toBeNull();
    expect(validateEntryName("a\u0000b")).not.toBeNull();
    expect(validateEntryName(".")).not.toBeNull();
    expect(validateEntryName("..")).not.toBeNull();
  });

  it("accepts ordinary names including spaces and dots", () => {
    expect(validateEntryName("notes.txt")).toBeNull();
    expect(validateEntryName("my notes 2.txt")).toBeNull();
    expect(validateEntryName(".env")).toBeNull();
  });
});

describe("name dialog", () => {
  it("keeps the dialog open and explains every invalid name", async () => {
    const result = promptEntryName({
      title: "新建文件",
      label: "文件名",
      confirmLabel: "创建",
    });
    await flush();

    click(".qs-sftp-name-save");
    await flush();
    expect(dialog().querySelector(".qs-field-error")?.textContent).toBe(
      "名称不能为空",
    );

    nameInput().value = "a/b";
    click(".qs-sftp-name-save");
    await flush();
    expect(dialog().querySelector(".qs-field-error")?.textContent).toContain("/");

    nameInput().value = "a\u0000b";
    click(".qs-sftp-name-save");
    await flush();
    expect(dialog().querySelector(".qs-field-error")?.textContent).toContain(
      "NUL",
    );

    nameInput().value = "notes.txt";
    click(".qs-sftp-name-save");
    await expect(result).resolves.toBe("notes.txt");
    expect(document.querySelector(".qs-dialog")).toBeNull();
  });

  it("resolves null when cancelled", async () => {
    const result = promptEntryName({
      title: "新建文件夹",
      label: "文件夹名称",
      confirmLabel: "创建",
    });
    await flush();

    click(".qs-btn-secondary");
    await expect(result).resolves.toBeNull();
  });
});

describe("permission dialog", () => {
  it("shows nine checkboxes and saves the converted mode for a file", async () => {
    const api = fakeOps();
    const result = changePermissions(remoteEntry({ mode: 0o644 }), {
      api,
      terminalId: "term-1",
    });
    await flush();

    const boxes = dialog().querySelectorAll(
      '.qs-sftp-perm-checkbox[type="checkbox"]',
    );
    expect(boxes).toHaveLength(9);
    expect(permissionCheckbox("owner", "read").checked).toBe(true);
    expect(permissionCheckbox("owner", "write").checked).toBe(true);
    expect(permissionCheckbox("owner", "exec").checked).toBe(false);
    expect(permissionCheckbox("group", "read").checked).toBe(true);
    expect(permissionCheckbox("group", "write").checked).toBe(false);
    expect(permissionCheckbox("other", "read").checked).toBe(true);
    expect(dialog().querySelector(".qs-sftp-perm-recursive")).toBeNull();

    permissionCheckbox("owner", "exec").checked = true;
    permissionCheckbox("group", "exec").checked = true;
    permissionCheckbox("other", "exec").checked = true;
    click(".qs-sftp-perm-save");

    await expect(result).resolves.toBe(true);
    expect(api.sftpChmod).toHaveBeenCalledWith(
      "term-1",
      "/home/qs/a.txt",
      0o755,
      false,
    );
    expect(document.querySelector(".qs-dialog")).toBeNull();
  });

  it("asks a second time before recursing into a folder", async () => {
    const api = fakeOps();
    const result = changePermissions(
      remoteEntry({
        name: "docs",
        path: "/home/qs/docs",
        kind: "dir",
        mode: 0o755,
      }),
      { api, terminalId: "term-1" },
    );
    await flush();

    expect(dialog().querySelector(".qs-sftp-perm-recursive")).not.toBeNull();
    permissionCheckbox("other", "write").checked = true;
    dialog()
      .querySelector<HTMLInputElement>(".qs-sftp-perm-recursive input")!
      .click();
    click(".qs-sftp-perm-save");
    await flush();

    expect(document.querySelectorAll(".qs-dialog")).toHaveLength(2);
    expect(dialog().textContent).toContain("递归");
    expect(dialog().textContent).toContain("docs");
    click(".qs-btn-danger");

    await expect(result).resolves.toBe(true);
    expect(api.sftpChmod).toHaveBeenCalledWith(
      "term-1",
      "/home/qs/docs",
      0o757,
      true,
    );
  });

  it("keeps the permission dialog open when the recursive confirmation is declined", async () => {
    const api = fakeOps();
    const result = changePermissions(
      remoteEntry({ name: "docs", path: "/home/qs/docs", kind: "dir" }),
      { api, terminalId: "term-1" },
    );
    await flush();

    dialog()
      .querySelector<HTMLInputElement>(".qs-sftp-perm-recursive input")!
      .click();
    click(".qs-sftp-perm-save");
    await flush();
    expect(document.querySelectorAll(".qs-dialog")).toHaveLength(2);

    click(".qs-btn-secondary", dialog());
    await flush();
    expect(api.sftpChmod).not.toHaveBeenCalled();
    expect(document.querySelector(".qs-sftp-perm-grid")).not.toBeNull();

    click(".qs-btn-secondary", dialog());
    await expect(result).resolves.toBe(false);
  });

  it("reports a chmod failure inline and does not close the dialog", async () => {
    const api = fakeOps();
    api.sftpChmod.mockRejectedValueOnce({ code: "sftp", message: "权限不足" });
    const onError = vi.fn();
    const result = changePermissions(remoteEntry(), {
      api,
      terminalId: "term-1",
      onError,
    });
    await flush();

    click(".qs-sftp-perm-save");
    await flush();

    expect(onError).toHaveBeenCalledWith("权限不足");
    expect(dialog().querySelector(".qs-sftp-perm-error")?.textContent).toContain(
      "权限不足",
    );
    click(".qs-btn-secondary", dialog());
    await expect(result).resolves.toBe(false);
  });

  it("keeps saving disabled for an unknown mode until a checkbox changes", async () => {
    const api = fakeOps();
    const entry: RemoteEntry = {
      name: "mystery",
      path: "/home/qs/mystery",
      kind: "dir",
      size: 0,
      modified: null,
      mode: null,
    };
    const result = changePermissions(entry, { api, terminalId: "term-1" });
    await flush();

    const save =
      dialog().querySelector<HTMLButtonElement>(".qs-sftp-perm-save")!;
    expect(save.disabled).toBe(true);
    expect(
      dialog().querySelector(".qs-sftp-perm-unknown")?.textContent,
    ).toContain("无法读取当前权限");
    // A directory starts from 0755 instead of a non-traversable 0644.
    expect(permissionCheckbox("owner", "exec").checked).toBe(true);
    expect(permissionCheckbox("group", "exec").checked).toBe(true);
    expect(permissionCheckbox("other", "exec").checked).toBe(true);

    save.click();
    await flush();
    expect(api.sftpChmod).not.toHaveBeenCalled();

    permissionCheckbox("other", "write").checked = true;
    permissionCheckbox("other", "write").dispatchEvent(
      new Event("change", { bubbles: true }),
    );
    expect(save.disabled).toBe(false);

    save.click();
    await expect(result).resolves.toBe(true);
    expect(api.sftpChmod).toHaveBeenCalledWith(
      "term-1",
      "/home/qs/mystery",
      0o757,
      false,
    );
  });

  it("ignores close requests while the chmod request is in flight", async () => {
    const api = fakeOps();
    let finish!: () => void;
    api.sftpChmod.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const result = changePermissions(remoteEntry(), {
      api,
      terminalId: "term-1",
    });
    await flush();

    click(".qs-sftp-perm-save");
    await flush();
    dialog().dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    await flush();
    expect(document.querySelector(".qs-dialog")).not.toBeNull();

    finish();
    await expect(result).resolves.toBe(true);
    expect(document.querySelector(".qs-dialog")).toBeNull();
  });
});

describe("create, rename and delete", () => {
  it("creates an empty file at the current directory", async () => {
    const api = fakeOps();
    const result = createEntry("file", {
      api,
      terminalId: "term-1",
      currentDir: "/home/qs",
    });
    await flush();

    nameInput().value = "notes.txt";
    click(".qs-sftp-name-save");

    await expect(result).resolves.toBe("/home/qs/notes.txt");
    expect(api.sftpCreateFile).toHaveBeenCalledWith(
      "term-1",
      "/home/qs/notes.txt",
    );
    expect(api.sftpMkdir).not.toHaveBeenCalled();
  });

  it("creates a folder at the root without a double slash", async () => {
    const api = fakeOps();
    const result = createEntry("dir", {
      api,
      terminalId: "term-1",
      currentDir: "/",
    });
    await flush();

    nameInput().value = "logs";
    click(".qs-sftp-name-save");

    await expect(result).resolves.toBe("/logs");
    expect(api.sftpMkdir).toHaveBeenCalledWith("term-1", "/logs");
  });

  it("renames inside the same directory", async () => {
    const api = fakeOps();
    const result = renameEntry(remoteEntry({ name: "old.txt", path: "/home/qs/old.txt" }), {
      api,
      terminalId: "term-1",
    });
    await flush();

    expect(nameInput().value).toBe("old.txt");
    nameInput().value = "new.txt";
    click(".qs-sftp-name-save");

    await expect(result).resolves.toBe("/home/qs/new.txt");
    expect(api.sftpRename).toHaveBeenCalledWith(
      "term-1",
      "/home/qs/old.txt",
      "/home/qs/new.txt",
    );
  });

  it("does nothing when the rename dialog is cancelled", async () => {
    const api = fakeOps();
    const result = renameEntry(remoteEntry(), { api, terminalId: "term-1" });
    await flush();

    click(".qs-btn-secondary");
    await expect(result).resolves.toBeNull();
    expect(api.sftpRename).not.toHaveBeenCalled();
  });

  it("deletes a file only after confirmation, without recursion", async () => {
    const api = fakeOps();
    const result = deleteEntry(remoteEntry(), { api, terminalId: "term-1" });
    await flush();

    expect(dialog().textContent).toContain("删除");
    expect(dialog().textContent).toContain("a.txt");
    click(".qs-btn-danger");

    await expect(result).resolves.toBe(true);
    expect(api.sftpRemove).toHaveBeenCalledWith(
      "term-1",
      "/home/qs/a.txt",
      false,
    );
  });

  it("warns that deleting a folder is recursive and irreversible", async () => {
    const api = fakeOps();
    const result = deleteEntry(
      remoteEntry({ name: "docs", path: "/home/qs/docs", kind: "dir" }),
      { api, terminalId: "term-1" },
    );
    await flush();

    expect(dialog().textContent).toContain("不可恢复");
    expect(dialog().textContent).toContain("递归");
    click(".qs-btn-danger");

    await expect(result).resolves.toBe(true);
    expect(api.sftpRemove).toHaveBeenCalledWith(
      "term-1",
      "/home/qs/docs",
      true,
    );
  });

  it("does not delete anything when cancelled", async () => {
    const api = fakeOps();
    const result = deleteEntry(remoteEntry(), { api, terminalId: "term-1" });
    await flush();

    click(".qs-btn-secondary");
    await expect(result).resolves.toBe(false);
    expect(api.sftpRemove).not.toHaveBeenCalled();
  });
});

describe("file operations menu", () => {
  it("lists file actions and routes the selected one", () => {
    const actions = menuActions();
    openFileOpsMenu({
      entry: remoteEntry(),
      canDownload: true,
      x: 10,
      y: 10,
      actions,
    });

    expect(menuLabels()).toEqual(["下载", "重命名", "删除", "权限"]);
    menuItem("重命名").click();
    expect(actions.rename).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".qs-menu")).toBeNull();
  });

  it("disables chmod for symlinks and download when unavailable", () => {
    openFileOpsMenu({
      entry: remoteEntry({ kind: "symlink", mode: 0o777 }),
      canDownload: false,
      x: 10,
      y: 10,
      actions: menuActions(),
    });

    expect(menuItem("下载").disabled).toBe(true);
    expect(menuItem("权限").disabled).toBe(true);
  });

  it("adds log split actions for files only", () => {
    const openLogSplit = vi.fn();
    openFileOpsMenu({
      entry: remoteEntry(),
      canDownload: false,
      x: 10,
      y: 10,
      actions: { ...menuActions(), openLogSplit },
    });

    expect(menuLabels()).toEqual([
      "向右分屏查看日志",
      "向下分屏查看日志",
      "下载",
      "重命名",
      "删除",
      "权限",
    ]);
    menuItem("向右分屏查看日志").click();
    expect(openLogSplit).toHaveBeenCalledWith("vertical");

    openFileOpsMenu({
      entry: remoteEntry({ kind: "dir", path: "/home/qs/docs" }),
      canDownload: false,
      x: 10,
      y: 10,
      actions: { ...menuActions(), openLogSplit },
    });
    expect(menuLabels()).toEqual(["下载", "重命名", "删除", "权限"]);
  });

  it("lists blank-area actions", () => {
    const actions = menuActions();
    openFileOpsMenu({ entry: null, canDownload: false, x: 10, y: 10, actions });

    expect(menuLabels()).toEqual(["新建文件", "新建文件夹", "刷新"]);
    menuItem("新建文件夹").click();
    expect(actions.newFolder).toHaveBeenCalledTimes(1);
    expect(actions.newFile).not.toHaveBeenCalled();
  });
});

describe("SftpPanel file operations", () => {
  function panelHarness(options: {
    opsError?: unknown;
    onOperationError?: (message: string) => void;
    onOpenLogSplit?: (path: string, direction: "vertical" | "horizontal") => void;
  } = {}) {
    const entries: RemoteEntry[] = [
      remoteEntry(),
      remoteEntry({
        name: "docs",
        path: "/home/qs/docs",
        kind: "dir",
        mode: 0o755,
        size: 4096,
      }),
    ];
    const list = vi.fn(async (_terminalId: string, path: string) => ({
      entries: path === "/home/qs" ? [...entries] : [],
      hiddenNonUtf8: 0,
    }));
    const ops = fakeOps();
    ops.sftpCreateFile.mockImplementation(async (_terminalId, path) => {
      if (options.opsError) {
        throw options.opsError;
      }
      entries.push(remoteEntry({ name: path.split("/").pop()!, path }));
    });
    ops.sftpMkdir.mockImplementation(async (_terminalId, path) => {
      entries.push(
        remoteEntry({
          name: path.split("/").pop()!,
          path,
          kind: "dir",
          size: 0,
          mode: 0o755,
        }),
      );
    });
    ops.sftpRename.mockImplementation(async (_terminalId, from, to) => {
      const target = entries.find((item) => item.path === from);
      if (target) {
        target.path = to;
        target.name = to.split("/").pop()!;
      }
    });
    ops.sftpRemove.mockImplementation(async (_terminalId, path) => {
      const index = entries.findIndex((item) => item.path === path);
      if (index >= 0) {
        entries.splice(index, 1);
      }
    });
    const panel = new SftpPanel({
      api: {
        sftpList: list,
        sftpCanonicalize: vi.fn(async () => "/home/qs"),
        sftpClose: vi.fn(async () => undefined),
        ...ops,
      },
      onOpenFile: vi.fn(),
      onOperationError: options.onOperationError,
      onOpenLogSplit: options.onOpenLogSplit,
    });
    document.body.append(panel.element);
    return { panel, list, ops, entries };
  }

  async function openPanel(options: {
    opsError?: unknown;
    onOperationError?: (message: string) => void;
    onOpenLogSplit?: (path: string, direction: "vertical" | "horizontal") => void;
  } = {}): Promise<{
    panel: SftpPanel;
    list: ReturnType<typeof vi.fn>;
    ops: ReturnType<typeof fakeOps>;
    entries: RemoteEntry[];
  }> {
    const harness = panelHarness(options);
    await harness.panel.open("term-1", "/home/qs");
    return harness;
  }

  it("creates a file from the blank-area menu, refreshes, and selects it", async () => {
    const { panel, list, ops } = await openPanel();
    const listEl = panel.element.querySelector<HTMLElement>(".qs-sftp-list")!;

    listEl.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 12,
        clientY: 12,
      }),
    );
    expect(menuLabels()).toEqual(["新建文件", "新建文件夹", "刷新"]);

    menuItem("新建文件").click();
    await flush();
    nameInput().value = "notes.txt";
    click(".qs-sftp-name-save");
    await flush();

    expect(ops.sftpCreateFile).toHaveBeenCalledWith(
      "term-1",
      "/home/qs/notes.txt",
    );
    expect(list).toHaveBeenCalledTimes(2);
    expect(panel.store.snapshot().selection).toBe("/home/qs/notes.txt");
    expect(
      panel.element.querySelector(
        '.qs-sftp-row.is-selected[data-path="/home/qs/notes.txt"]',
      ),
    ).not.toBeNull();
  });

  it("renames from the row menu and selects the new path", async () => {
    const { panel, ops } = await openPanel();
    const row = panel.element.querySelector<HTMLElement>(
      '.qs-sftp-row[data-path="/home/qs/a.txt"]',
    )!;

    row.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 20,
        clientY: 20,
      }),
    );
    expect(menuLabels()).toEqual(["下载", "重命名", "删除", "权限"]);
    menuItem("重命名").click();
    await flush();
    nameInput().value = "b.txt";
    click(".qs-sftp-name-save");
    await flush();

    expect(ops.sftpRename).toHaveBeenCalledWith(
      "term-1",
      "/home/qs/a.txt",
      "/home/qs/b.txt",
    );
    expect(panel.store.snapshot().selection).toBe("/home/qs/b.txt");
    expect(
      panel.element.querySelector(
        '.qs-sftp-row[data-path="/home/qs/b.txt"]',
      ),
    ).not.toBeNull();
  });

  it("exposes the selected regular file and current directory", async () => {
    const { panel } = await openPanel();

    expect(panel.selectedPath()).toBeNull();
    expect(panel.currentPath()).toBe("/home/qs");

    panel.store.select("/home/qs/a.txt");
    expect(panel.selectedPath()).toBe("/home/qs/a.txt");

    panel.store.select("/home/qs/docs");
    expect(panel.selectedPath()).toBeNull();
  });

  it("opens log splits from file rows but not from folders", async () => {
    const openLogSplit = vi.fn();
    const { panel } = await openPanel({ onOpenLogSplit: openLogSplit });
    const contextmenu = (path: string): void => {
      panel.element
        .querySelector<HTMLElement>(`.qs-sftp-row[data-path="${path}"]`)!
        .dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            clientX: 20,
            clientY: 20,
          }),
        );
    };

    contextmenu("/home/qs/a.txt");
    expect(menuLabels().slice(0, 2)).toEqual([
      "向右分屏查看日志",
      "向下分屏查看日志",
    ]);
    menuItem("向右分屏查看日志").click();
    expect(openLogSplit).toHaveBeenCalledWith(
      "/home/qs/a.txt",
      "vertical",
    );

    contextmenu("/home/qs/docs");
    expect(menuLabels()).toEqual(["下载", "重命名", "删除", "权限"]);
  });

  it("deletes a folder recursively from the row menu after confirmation", async () => {
    const { panel, ops } = await openPanel();
    const row = panel.element.querySelector<HTMLElement>(
      '.qs-sftp-row[data-path="/home/qs/docs"]',
    )!;

    row.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 20,
        clientY: 20,
      }),
    );
    menuItem("删除").click();
    await flush();
    expect(dialog().textContent).toContain("不可恢复");
    click(".qs-btn-danger");
    await flush();

    expect(ops.sftpRemove).toHaveBeenCalledWith(
      "term-1",
      "/home/qs/docs",
      true,
    );
    expect(
      panel.element.querySelector('.qs-sftp-row[data-path="/home/qs/docs"]'),
    ).toBeNull();
    expect(panel.store.snapshot().selection).toBeNull();
  });

  it("edits permissions from the row menu and refreshes the listing", async () => {
    const { panel, list, ops } = await openPanel();
    const row = panel.element.querySelector<HTMLElement>(
      '.qs-sftp-row[data-path="/home/qs/a.txt"]',
    )!;

    row.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 20,
        clientY: 20,
      }),
    );
    menuItem("权限").click();
    await flush();
    permissionCheckbox("owner", "exec").checked = true;
    click(".qs-sftp-perm-save");
    await flush();

    expect(ops.sftpChmod).toHaveBeenCalledWith(
      "term-1",
      "/home/qs/a.txt",
      0o744,
      false,
    );
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("shows an operation error and does not refresh", async () => {
    const onOperationError = vi.fn();
    const harness = panelHarness({
      opsError: { code: "sftp", message: "目标已存在" },
      onOperationError,
    });
    await harness.panel.open("term-1", "/home/qs");

    const listEl = harness.panel.element.querySelector<HTMLElement>(
      ".qs-sftp-list",
    )!;
    listEl.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 12,
        clientY: 12,
      }),
    );
    menuItem("新建文件").click();
    await flush();
    nameInput().value = "exists.txt";
    click(".qs-sftp-name-save");
    await flush();

    expect(onOperationError).toHaveBeenCalledWith("目标已存在");
    expect(harness.list).toHaveBeenCalledTimes(1);
  });

  it("does not call the API when the new-file dialog is cancelled", async () => {
    const { panel, ops } = await openPanel();
    const listEl = panel.element.querySelector<HTMLElement>(".qs-sftp-list")!;

    listEl.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 12,
        clientY: 12,
      }),
    );
    menuItem("新建文件").click();
    await flush();
    click(".qs-btn-secondary");
    await flush();

    expect(ops.sftpCreateFile).not.toHaveBeenCalled();
  });

  it("opens the row context menu from the keyboard", async () => {
    const { panel } = await openPanel();
    const list = panel.element.querySelector<HTMLElement>(".qs-sftp-list")!;
    list.focus();
    list.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "ArrowDown",
        bubbles: true,
        cancelable: true,
      }),
    );

    list.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "F10",
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );

    expect(menuLabels()).toEqual(["下载", "重命名", "删除", "权限"]);
    expect(document.activeElement?.closest(".qs-menu")).not.toBeNull();
  });
});
