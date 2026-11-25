import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  DirListing,
  RemoteEntry,
  TransferEvent,
  TransferPlanSummary,
} from "../ipc/types";
import { SftpPanel } from "./panel";
import { TransferStore, type TransferApi } from "./transfer-store";

async function flush(times = 20): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await Promise.resolve();
  }
}

function entry(path: string, kind: RemoteEntry["kind"] = "file"): RemoteEntry {
  return {
    name: path.split("/").pop() ?? path,
    path,
    kind,
    size: kind === "file" ? 12 : 0,
    modified: null,
    mode: kind === "dir" ? 0o755 : 0o644,
  };
}

const listing: DirListing = {
  entries: [entry("/home/qs/local.txt")],
  hiddenNonUtf8: 0,
};

function browseApi() {
  return {
    sftpList: vi.fn(async () => listing),
    sftpCanonicalize: vi.fn(async () => "/home/qs"),
    sftpClose: vi.fn(async () => undefined),
  };
}

function planSummary(
  overrides: Partial<TransferPlanSummary> = {},
): TransferPlanSummary {
  return {
    planId: overrides.planId ?? "plan-u",
    direction: overrides.direction ?? "upload",
    totalFiles: overrides.totalFiles ?? 1,
    totalBytes: overrides.totalBytes ?? 4,
    conflicts: overrides.conflicts ?? [],
    warnings: overrides.warnings ?? [],
  };
}

function fakeTransfer() {
  let uploadEvents: ((event: TransferEvent) => void) | null = null;
  const api = {
    sftpPreflightUpload: vi.fn(async () => planSummary()),
    sftpUpload: vi.fn(
      async (_planId: string, onEvent: (event: TransferEvent) => void) => {
        uploadEvents = onEvent;
        return "task-u";
      },
    ),
    sftpPreflightDownload: vi.fn(async () =>
      planSummary({ direction: "download" }),
    ),
    sftpDownload: vi.fn(async () => "task-d"),
    sftpCancelTransfer: vi.fn(async () => undefined),
    sftpCancelFile: vi.fn(async () => undefined),
    sftpDiscardPlan: vi.fn(async () => undefined),
  };
  return {
    api: api as unknown as TransferApi,
    emit: (event: TransferEvent): void => uploadEvents?.(event),
  };
}

const originalBody = document.body.innerHTML;

afterEach(() => {
  document.body.innerHTML = originalBody;
  vi.restoreAllMocks();
});

describe("upload refresh", () => {
  it("refreshes the tree when an upload task finishes, not when it starts", async () => {
    const browse = browseApi();
    const transfer = fakeTransfer();
    const panel = new SftpPanel({
      api: browse,
      transfer: new TransferStore(transfer.api),
    });
    document.body.append(panel.element);
    await panel.open("term-1", "/home/qs");
    browse.sftpList.mockClear();

    await panel.uploadPaths("/home/qs", ["C:/tmp/a.txt"]);
    expect(transfer.api.sftpPreflightUpload).toHaveBeenCalledWith(
      "term-1",
      "/home/qs",
      ["C:/tmp/a.txt"],
    );
    expect(browse.sftpList).not.toHaveBeenCalled();

    transfer.emit({
      type: "taskDone",
      payload: { taskId: "task-u", files: 1, skipped: 0, failed: 0 },
    });
    await flush();

    expect(browse.sftpList).toHaveBeenCalledTimes(1);
    expect(browse.sftpList).toHaveBeenCalledWith("term-1", "/home/qs");
  });

  it("refreshes after an upload that only created directories", async () => {
    const browse = browseApi();
    const transfer = fakeTransfer();
    const panel = new SftpPanel({
      api: browse,
      transfer: new TransferStore(transfer.api),
    });
    document.body.append(panel.element);
    await panel.open("term-1", "/home/qs");
    browse.sftpList.mockClear();

    await panel.uploadPaths("/home/qs", ["C:/tmp/empty"]);
    transfer.emit({
      type: "taskDone",
      payload: { taskId: "task-u", files: 0, skipped: 0, failed: 0 },
    });
    await flush();

    expect(browse.sftpList).toHaveBeenCalledTimes(1);
  });

  it("keeps the stale listing instead of refreshing while disconnected", async () => {
    const browse = browseApi();
    const transfer = fakeTransfer();
    const panel = new SftpPanel({
      api: browse,
      transfer: new TransferStore(transfer.api),
    });
    document.body.append(panel.element);
    await panel.open("term-1", "/home/qs");
    await panel.uploadPaths("/home/qs", ["C:/tmp/a.txt"]);
    browse.sftpList.mockClear();

    panel.setDisconnected(true);
    transfer.emit({
      type: "taskDone",
      payload: { taskId: "task-u", files: 1, skipped: 0, failed: 0 },
    });
    await flush();

    expect(browse.sftpList).not.toHaveBeenCalled();
    expect(panel.element.querySelectorAll(".qs-sftp-row")).toHaveLength(1);
  });

  it("defers the refresh when the upload finishes during a listing", async () => {
    const browse = browseApi();
    const transfer = fakeTransfer();
    const panel = new SftpPanel({
      api: browse,
      transfer: new TransferStore(transfer.api),
    });
    document.body.append(panel.element);
    await panel.open("term-1", "/home/qs");
    await panel.uploadPaths("/home/qs", ["C:/tmp/a.txt"]);
    browse.sftpList.mockClear();

    let resolveListing!: (value: DirListing) => void;
    browse.sftpList.mockImplementationOnce(
      () =>
        new Promise<DirListing>((resolve) => {
          resolveListing = resolve;
        }),
    );
    const loading = panel.store.load("/home/qs");
    transfer.emit({
      type: "taskDone",
      payload: { taskId: "task-u", files: 1, skipped: 0, failed: 0 },
    });
    await flush();
    expect(browse.sftpList).toHaveBeenCalledTimes(1);

    resolveListing(listing);
    await loading;
    await flush();

    expect(browse.sftpList).toHaveBeenCalledTimes(2);
  });

  it("refreshes after a cancelled upload that already wrote a file", async () => {
    const browse = browseApi();
    const transfer = fakeTransfer();
    const panel = new SftpPanel({
      api: browse,
      transfer: new TransferStore(transfer.api),
    });
    document.body.append(panel.element);
    await panel.open("term-1", "/home/qs");
    browse.sftpList.mockClear();

    await panel.uploadPaths("/home/qs", ["C:/tmp/a.txt"]);
    transfer.emit({
      type: "fileStarted",
      payload: {
        taskId: "task-u",
        fileId: "file-1",
        name: "a.txt",
        source: "C:/tmp/a.txt",
        target: "/home/qs/a.txt",
        size: 4,
      },
    });
    transfer.emit({
      type: "fileDone",
      payload: { taskId: "task-u", fileId: "file-1" },
    });
    transfer.emit({ type: "taskCancelled", payload: { taskId: "task-u" } });
    await flush();

    expect(browse.sftpList).toHaveBeenCalledTimes(1);
  });
});

describe("disconnect marker", () => {
  it("keeps the listing while showing the disconnected banner", async () => {
    const browse = browseApi();
    const panel = new SftpPanel({ api: browse });
    document.body.append(panel.element);
    await panel.open("term-1", "/home/qs");

    panel.setDisconnected(true);
    const banner = panel.element.querySelector<HTMLElement>(
      ".qs-sftp-disconnected",
    )!;
    expect(banner.hidden).toBe(false);
    expect(panel.element.classList.contains("is-disconnected")).toBe(true);
    expect(
      panel.element.querySelectorAll(".qs-sftp-row").length,
    ).toBe(1);

    panel.setDisconnected(false);
    expect(banner.hidden).toBe(true);
    expect(
      panel.element.querySelectorAll(".qs-sftp-row").length,
    ).toBe(1);
  });
});

describe("Ctrl+V upload", () => {
  function openPanel(readClipboardFiles: () => Promise<string[]>) {
    const browse = browseApi();
    const transfer = fakeTransfer();
    const panel = new SftpPanel({
      api: browse,
      transfer: new TransferStore(transfer.api),
      readClipboardFiles,
    });
    document.body.append(panel.element);
    return { panel, browse, transfer };
  }

  it("uploads clipboard paths into the current directory", async () => {
    const read = vi.fn(async () => ["C:/tmp/a.txt", "C:/tmp/docs"]);
    const { panel, transfer } = openPanel(read);
    await panel.open("term-1", "/home/qs");

    panel.element
      .querySelector<HTMLElement>(".qs-sftp-list")!
      .dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "v",
          ctrlKey: true,
          bubbles: true,
        }),
      );
    await flush();

    expect(read).toHaveBeenCalledTimes(1);
    expect(transfer.api.sftpPreflightUpload).toHaveBeenCalledWith(
      "term-1",
      "/home/qs",
      ["C:/tmp/a.txt", "C:/tmp/docs"],
    );
  });

  it("keeps native paste inside the filter input", async () => {
    const read = vi.fn(async () => ["C:/tmp/a.txt"]);
    const { panel, transfer } = openPanel(read);
    await panel.open("term-1", "/home/qs");

    panel.element
      .querySelector<HTMLInputElement>(".qs-sftp-filter-input")!
      .dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "v",
          ctrlKey: true,
          bubbles: true,
        }),
      );
    await flush();

    expect(read).not.toHaveBeenCalled();
    expect(transfer.api.sftpPreflightUpload).not.toHaveBeenCalled();
  });

  it("ignores repeated Ctrl+V while a clipboard read is in flight", async () => {
    let resolveRead!: (paths: string[]) => void;
    const read = vi.fn(
      () =>
        new Promise<string[]>((resolve) => {
          resolveRead = resolve;
        }),
    );
    const { panel, transfer } = openPanel(read);
    await panel.open("term-1", "/home/qs");
    const list = panel.element.querySelector<HTMLElement>(".qs-sftp-list")!;

    list.dispatchEvent(
      new KeyboardEvent("keydown", { key: "v", ctrlKey: true, bubbles: true }),
    );
    list.dispatchEvent(
      new KeyboardEvent("keydown", { key: "v", ctrlKey: true, bubbles: true }),
    );
    await flush();
    expect(read).toHaveBeenCalledTimes(1);

    resolveRead(["C:/tmp/a.txt"]);
    await flush();

    expect(transfer.api.sftpPreflightUpload).toHaveBeenCalledTimes(1);
  });

  it("stays silent when the clipboard has no files", async () => {
    const read = vi.fn(async () => []);
    const { panel, transfer } = openPanel(read);
    await panel.open("term-1", "/home/qs");

    panel.element
      .querySelector<HTMLElement>(".qs-sftp-list")!
      .dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "v",
          ctrlKey: true,
          bubbles: true,
        }),
      );
    await flush();

    expect(read).toHaveBeenCalledTimes(1);
    expect(transfer.api.sftpPreflightUpload).not.toHaveBeenCalled();
  });
});
