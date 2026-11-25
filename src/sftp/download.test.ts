import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  DirListing,
  RemoteEntry,
  TransferEvent,
  TransferPlanSummary,
} from "../ipc/types";
import {
  DOWNLOAD_CONFIRM_BYTES,
  DOWNLOAD_CONFIRM_FILES,
  confirmDownloadScale,
  needsDownloadConfirm,
  startDownload,
} from "./download";
import { SftpPanel } from "./panel";
import { TransferStore, type TransferApi } from "./transfer-store";

async function flush(times = 16): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await Promise.resolve();
  }
}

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

function planSummary(
  overrides: Partial<TransferPlanSummary> = {},
): TransferPlanSummary {
  return {
    planId: overrides.planId ?? "plan-d",
    direction: overrides.direction ?? "download",
    totalFiles: overrides.totalFiles ?? 1,
    totalBytes: overrides.totalBytes ?? 1024,
    conflicts: overrides.conflicts ?? [],
    warnings: overrides.warnings ?? [],
  };
}

function fakeTransfer(
  overrides: Partial<TransferPlanSummary> = {},
): {
  api: TransferApi & {
    sftpPreflightDownload: ReturnType<typeof vi.fn>;
    sftpDownload: ReturnType<typeof vi.fn>;
    sftpDiscardPlan: ReturnType<typeof vi.fn>;
  };
  summary: TransferPlanSummary;
} {
  const summary = planSummary(overrides);
  const api = {
    sftpPreflightUpload: vi.fn(async () => planSummary({ direction: "upload" })),
    sftpUpload: vi.fn(async () => "task-u"),
    sftpPreflightDownload: vi.fn(async () => summary),
    sftpDownload: vi.fn(async () => "task-d"),
    sftpCancelTransfer: vi.fn(async () => undefined),
    sftpCancelFile: vi.fn(async () => undefined),
    sftpDiscardPlan: vi.fn(async () => undefined),
  };
  return {
    api: api as TransferApi & {
      sftpPreflightDownload: ReturnType<typeof vi.fn>;
      sftpDownload: ReturnType<typeof vi.fn>;
      sftpDiscardPlan: ReturnType<typeof vi.fn>;
    },
    summary,
  };
}

function picker(save: string | null = "C:/Downloads/a.txt", dir: string | null = "C:/Downloads") {
  return {
    saveFile: vi.fn(async () => save),
    pickDirectory: vi.fn(async () => dir),
  };
}

const originalBody = document.body.innerHTML;

afterEach(() => {
  document.body.innerHTML = originalBody;
  vi.restoreAllMocks();
});

describe("needsDownloadConfirm", () => {
  it("does not prompt at exactly 50MB and 100 files", () => {
    expect(
      needsDownloadConfirm({
        totalBytes: DOWNLOAD_CONFIRM_BYTES,
        totalFiles: DOWNLOAD_CONFIRM_FILES,
      }),
    ).toBe(false);
    expect(
      needsDownloadConfirm({ totalBytes: 0, totalFiles: DOWNLOAD_CONFIRM_FILES }),
    ).toBe(false);
    expect(
      needsDownloadConfirm({ totalBytes: DOWNLOAD_CONFIRM_BYTES, totalFiles: 0 }),
    ).toBe(false);
  });

  it("triggers on either metric crossing its boundary", () => {
    expect(
      needsDownloadConfirm({
        totalBytes: DOWNLOAD_CONFIRM_BYTES + 1,
        totalFiles: 1,
      }),
    ).toBe(true);
    expect(
      needsDownloadConfirm({
        totalBytes: 0,
        totalFiles: DOWNLOAD_CONFIRM_FILES + 1,
      }),
    ).toBe(true);
    expect(
      needsDownloadConfirm({
        totalBytes: DOWNLOAD_CONFIRM_BYTES + 1,
        totalFiles: DOWNLOAD_CONFIRM_FILES + 1,
      }),
    ).toBe(true);
  });
});

describe("startDownload", () => {
  it("uses Save-As for a single file and starts without threshold or conflict prompts", async () => {
    const { api } = fakeTransfer({ direction: "download", totalFiles: 1 });
    const store = new TransferStore(api);
    const pick = picker("C:/Downloads/renamed.txt");
    const confirmScale = vi.fn(async () => true);
    const confirmConflicts = vi.fn(async () => true);

    const taskId = await startDownload(
      remoteEntry({ name: "a.txt", path: "/home/qs/a.txt", kind: "file" }),
      {
        terminalId: "term-1",
        transfer: store,
        picker: pick,
        confirmScale,
        confirmConflicts,
      },
    );

    expect(taskId).toBe("task-d");
    expect(pick.saveFile).toHaveBeenCalledWith("a.txt");
    expect(pick.pickDirectory).not.toHaveBeenCalled();
    expect(api.sftpPreflightDownload).toHaveBeenCalledWith(
      "term-1",
      "/home/qs/a.txt",
      "C:/Downloads/renamed.txt",
    );
    expect(confirmScale).not.toHaveBeenCalled();
    expect(confirmConflicts).not.toHaveBeenCalled();
    expect(api.sftpDownload).toHaveBeenCalledTimes(1);
    expect(store.tasks()[0]).toMatchObject({
      taskId: "task-d",
      direction: "download",
    });
  });

  it("picks a parent directory for a folder and merges into it", async () => {
    const { api } = fakeTransfer({ direction: "download", totalFiles: 2 });
    const store = new TransferStore(api);
    const pick = picker(null, "D:/downloads");

    await startDownload(
      remoteEntry({ name: "docs", path: "/home/qs/docs", kind: "dir" }),
      { terminalId: "term-1", transfer: store, picker: pick },
    );

    expect(pick.saveFile).not.toHaveBeenCalled();
    expect(pick.pickDirectory).toHaveBeenCalledTimes(1);
    expect(api.sftpPreflightDownload).toHaveBeenCalledWith(
      "term-1",
      "/home/qs/docs",
      "D:/downloads",
    );
    expect(api.sftpDownload).toHaveBeenCalledTimes(1);
  });

  it("does nothing when the native target dialog is cancelled", async () => {
    const { api } = fakeTransfer();
    const store = new TransferStore(api);
    const pick = picker(null);

    const taskId = await startDownload(remoteEntry(), {
      terminalId: "term-1",
      transfer: store,
      picker: pick,
    });

    expect(taskId).toBeNull();
    expect(api.sftpPreflightDownload).not.toHaveBeenCalled();
    expect(api.sftpDownload).not.toHaveBeenCalled();
  });

  it("does not prompt at the exact 50MB/100-file boundaries", async () => {
    const { api } = fakeTransfer({
      totalBytes: DOWNLOAD_CONFIRM_BYTES,
      totalFiles: DOWNLOAD_CONFIRM_FILES,
    });
    const store = new TransferStore(api);
    const confirmScale = vi.fn(async () => true);
    const confirmConflicts = vi.fn(async () => true);

    await startDownload(
      remoteEntry({ name: "docs", path: "/home/qs/docs", kind: "dir" }),
      {
        terminalId: "term-1",
        transfer: store,
        picker: picker(),
        confirmScale,
        confirmConflicts,
      },
    );

    expect(confirmScale).not.toHaveBeenCalled();
    expect(confirmConflicts).not.toHaveBeenCalled();
    expect(api.sftpDownload).toHaveBeenCalledTimes(1);
  });

  it("asks for scale first, then one conflict summary, preserving order", async () => {
    const { api } = fakeTransfer({
      totalBytes: DOWNLOAD_CONFIRM_BYTES + 1,
      totalFiles: 101,
      conflicts: ["C:/Downloads/docs/a.txt", "C:/Downloads/docs/b.txt"],
    });
    const store = new TransferStore(api);
    const order: string[] = [];
    const confirmScale = vi.fn(async (_summary: TransferPlanSummary) => {
      order.push("scale");
      return true;
    });
    const confirmConflicts = vi.fn(
      async (_summary: TransferPlanSummary) => {
        order.push("conflicts");
        return true;
      },
    );

    const taskId = await startDownload(
      remoteEntry({ name: "docs", path: "/home/qs/docs", kind: "dir" }),
      {
        terminalId: "term-1",
        transfer: store,
        picker: picker(),
        confirmScale,
        confirmConflicts,
      },
    );

    expect(taskId).toBe("task-d");
    expect(order).toEqual(["scale", "conflicts"]);
    expect(confirmConflicts).toHaveBeenCalledTimes(1);
    expect(confirmConflicts.mock.calls[0][0].conflicts).toEqual([
      "C:/Downloads/docs/a.txt",
      "C:/Downloads/docs/b.txt",
    ]);
    expect(api.sftpDownload).toHaveBeenCalledTimes(1);
  });

  it("discards the plan and starts nothing when the scale prompt is cancelled", async () => {
    const { api } = fakeTransfer({
      totalBytes: DOWNLOAD_CONFIRM_BYTES + 1,
      totalFiles: 3,
      conflicts: ["C:/Downloads/docs/a.txt"],
    });
    const store = new TransferStore(api);
    const confirmConflicts = vi.fn(async () => true);

    const taskId = await startDownload(
      remoteEntry({ name: "docs", path: "/home/qs/docs", kind: "dir" }),
      {
        terminalId: "term-1",
        transfer: store,
        picker: picker(),
        confirmScale: vi.fn(async () => false),
        confirmConflicts,
      },
    );

    expect(taskId).toBeNull();
    expect(confirmConflicts).not.toHaveBeenCalled();
    expect(api.sftpDiscardPlan).toHaveBeenCalledWith("plan-d");
    expect(api.sftpDownload).not.toHaveBeenCalled();
    expect(store.tasks()).toHaveLength(0);
  });

  it("discards the plan when the single conflict summary is cancelled", async () => {
    const { api } = fakeTransfer({ conflicts: ["C:/Downloads/docs/a.txt"] });
    const store = new TransferStore(api);

    const taskId = await startDownload(
      remoteEntry({ name: "docs", path: "/home/qs/docs", kind: "dir" }),
      {
        terminalId: "term-1",
        transfer: store,
        picker: picker(),
        confirmConflicts: vi.fn(async () => false),
      },
    );

    expect(taskId).toBeNull();
    expect(api.sftpDiscardPlan).toHaveBeenCalledWith("plan-d");
    expect(api.sftpDownload).not.toHaveBeenCalled();
  });

  it("surfaces a preflight failure without starting or fabricating a task", async () => {
    const { api } = fakeTransfer();
    api.sftpPreflightDownload.mockRejectedValueOnce(new Error("远端不可读"));
    const store = new TransferStore(api);

    await expect(
      startDownload(
        remoteEntry({ name: "docs", path: "/home/qs/docs", kind: "dir" }),
        { terminalId: "term-1", transfer: store, picker: picker() },
      ),
    ).rejects.toThrow("远端不可读");
    expect(api.sftpDownload).not.toHaveBeenCalled();
    expect(store.tasks()).toHaveLength(0);
  });

  it("folds a task cancel event into the shared transfer state", async () => {
    const { api } = fakeTransfer();
    const store = new TransferStore(api);

    await startDownload(remoteEntry(), {
      terminalId: "term-1",
      transfer: store,
      picker: picker(),
    });

    const cancelled: TransferEvent = {
      type: "taskCancelled",
      payload: { taskId: "task-d" },
    };
    store.applyEvent(cancelled);

    expect(store.tasks()[0].status).toBe("cancelled");
    expect(store.snapshot().visible).toBe(true);
  });

  it("shows the exact recursive counts and size in the scale dialog", async () => {
    const summary = planSummary({
      totalBytes: 60 * 1024 * 1024,
      totalFiles: 101,
    });

    const result = confirmDownloadScale(summary);
    await flush();

    const dialog = document.querySelector<HTMLElement>(".qs-dialog")!;
    expect(dialog.textContent).toContain("101 个");
    expect(dialog.textContent).toContain("60 MB");
    expect(dialog.textContent).toContain("总大小超过 50 MB");
    expect(dialog.textContent).toContain("文件数量超过 100 个");

    dialog.querySelector<HTMLButtonElement>(".qs-btn-secondary")!.click();
    await expect(result).resolves.toBe(false);
  });
});

describe("SftpPanel download affordance", () => {
  const listing: DirListing = {
    entries: [
      remoteEntry({ name: "docs", path: "/home/qs/docs", kind: "dir", size: 0 }),
      remoteEntry({
        name: "a.txt",
        path: "/home/qs/a.txt",
        kind: "file",
        size: 12,
      }),
      remoteEntry({
        name: "link",
        path: "/home/qs/link",
        kind: "symlink",
        size: 0,
      }),
    ],
    hiddenNonUtf8: 0,
  };

  function browseApi() {
    return {
      sftpList: vi.fn(async () => listing),
      sftpCanonicalize: vi.fn(async () => "/home/qs"),
      sftpClose: vi.fn(async () => undefined),
    };
  }

  it("enables download only for a selected file or directory", async () => {
    const { api } = fakeTransfer();
    const store = new TransferStore(api);
    const panel = new SftpPanel({
      api: browseApi(),
      transfer: store,
      downloadPicker: picker(),
    });
    document.body.append(panel.element);
    await panel.open("term-1", "/home/qs");

    const button = panel.element.querySelector<HTMLButtonElement>(
      ".qs-sftp-download",
    )!;
    expect(button.disabled).toBe(true);

    panel.element
      .querySelector<HTMLElement>('.qs-sftp-row[data-path="/home/qs/a.txt"]')!
      .click();
    expect(button.disabled).toBe(false);

    panel.element
      .querySelector<HTMLElement>('.qs-sftp-row[data-path="/home/qs/docs"]')!
      .click();
    expect(button.disabled).toBe(false);

    panel.element
      .querySelector<HTMLElement>('.qs-sftp-row[data-path="/home/qs/link"]')!
      .click();
    expect(button.disabled).toBe(true);
  });

  it("downloads the selected file through the Save-As picker", async () => {
    const { api } = fakeTransfer();
    const store = new TransferStore(api);
    const pick = picker("C:/Downloads/renamed.txt");
    const panel = new SftpPanel({
      api: browseApi(),
      transfer: store,
      downloadPicker: pick,
    });
    document.body.append(panel.element);
    await panel.open("term-1", "/home/qs");

    panel.element
      .querySelector<HTMLElement>('.qs-sftp-row[data-path="/home/qs/a.txt"]')!
      .click();
    panel.element
      .querySelector<HTMLButtonElement>(".qs-sftp-download")!
      .click();
    await flush();

    expect(pick.saveFile).toHaveBeenCalledWith("a.txt");
    expect(api.sftpPreflightDownload).toHaveBeenCalledWith(
      "term-1",
      "/home/qs/a.txt",
      "C:/Downloads/renamed.txt",
    );
    expect(api.sftpDownload).toHaveBeenCalledTimes(1);
  });
});
