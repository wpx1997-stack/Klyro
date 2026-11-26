import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  DirListing,
  TransferEvent,
  TransferPlanSummary,
} from "../ipc/types";
import { SftpPanel } from "./panel";
import { TransferPanel } from "./transfer-panel";
import { TransferStore, type TransferApi } from "./transfer-store";

const sftpCss = readFileSync(
  resolve(process.cwd(), "src/styles/views/sftp.css"),
  "utf8",
);

async function flush(times = 12): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await Promise.resolve();
  }
}

const queued: TransferEvent = {
  type: "taskQueued",
  payload: {
    taskId: "task-1",
    direction: "upload",
    totalFiles: 1,
    totalBytes: 2000,
  },
};

const listing: DirListing = {
  entries: [
    {
      name: "docs",
      path: "/home/qs/docs",
      kind: "dir",
      size: 0,
      modified: null,
      mode: 0o755,
    },
    {
      name: "README.md",
      path: "/home/qs/README.md",
      kind: "file",
      size: 12,
      modified: null,
      mode: 0o644,
    },
  ],
  hiddenNonUtf8: 0,
};

function planSummary(overrides: Partial<TransferPlanSummary> = {}): TransferPlanSummary {
  return {
    planId: overrides.planId ?? "plan-1",
    direction: overrides.direction ?? "upload",
    totalFiles: overrides.totalFiles ?? 1,
    totalBytes: overrides.totalBytes ?? 2000,
    conflicts: overrides.conflicts ?? [],
    warnings: overrides.warnings ?? [],
  };
}

function browseApi() {
  return {
    sftpList: vi.fn(async () => listing),
    sftpCanonicalize: vi.fn(async () => "/home/qs"),
    sftpClose: vi.fn(async () => undefined),
  };
}

function transferApi(overrides: Partial<TransferApi> = {}) {
  const api: TransferApi = {
    sftpPreflightUpload: vi.fn(async () => planSummary()),
    sftpUpload: vi.fn(async () => "task-1"),
    sftpPreflightDownload: vi.fn(async () =>
      planSummary({ direction: "download" }),
    ),
    sftpDownload: vi.fn(async () => "task-d"),
    sftpCancelTransfer: vi.fn(async () => undefined),
    sftpCancelFile: vi.fn(async () => undefined),
    sftpDiscardPlan: vi.fn(async () => undefined),
    ...overrides,
  };
  return api as TransferApi & {
    sftpPreflightUpload: ReturnType<typeof vi.fn>;
    sftpUpload: ReturnType<typeof vi.fn>;
    sftpCancelTransfer: ReturnType<typeof vi.fn>;
    sftpCancelFile: ReturnType<typeof vi.fn>;
    sftpDiscardPlan: ReturnType<typeof vi.fn>;
  };
}

function startEvent(): TransferEvent {
  return { type: "taskStarted", payload: { taskId: "task-1" } };
}

function fileStarted(size = 2000): TransferEvent {
  return {
    type: "fileStarted",
    payload: {
      taskId: "task-1",
      fileId: "f1",
      name: "a.txt",
      source: "C:/tmp/a.txt",
      target: "/home/qs/a.txt",
      size,
    },
  };
}

const originalElementFromPoint = Object.getOwnPropertyDescriptor(
  document,
  "elementFromPoint",
);

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  if (originalElementFromPoint) {
    Object.defineProperty(document, "elementFromPoint", originalElementFromPoint);
  } else {
    Reflect.deleteProperty(document, "elementFromPoint");
  }
});

describe("TransferPanel", () => {
  it("renders an empty state while idle and progress, targets and speed once events arrive", () => {
    const store = new TransferStore(transferApi());
    const panel = new TransferPanel({ store });
    document.body.append(panel.element);

    expect(
      panel.element.querySelector(".qs-transfer-empty")?.textContent,
    ).toBe("暂无传输任务");

    store.applyEvent(queued);
    store.applyEvent(startEvent());
    store.applyEvent(fileStarted());
    store.applyEvent({
      type: "progress",
      payload: {
        taskId: "task-1",
        fileId: "f1",
        transferred: 1000,
        total: 2000,
        bytesPerSecond: 2048,
      },
    });

    expect(panel.element.querySelector(".qs-transfer-empty")).toBeNull();
    const row = panel.element.querySelector<HTMLElement>(".qs-transfer-file")!;
    expect(row.textContent).toContain("a.txt");
    expect(row.textContent).toContain("50%");
    expect(row.textContent).toContain("1000 B");
    expect(row.textContent).toContain("2.0 KB/s");
    expect(row.title).toContain("/home/qs/a.txt");
    expect(row.querySelector("progress")).toBeNull();
    const taskBar = panel.element.querySelector<HTMLProgressElement>(
      ".qs-transfer-task-progress",
    )!;
    expect(taskBar.value).toBe(50);
  });

  it("renders the newest task first without changing queue order", () => {
    const store = new TransferStore(transferApi());
    const panel = new TransferPanel({ store });
    document.body.append(panel.element);

    store.applyEvent({
      type: "taskQueued",
      payload: {
        taskId: "old-task",
        direction: "upload",
        totalFiles: 1,
        totalBytes: 1,
      },
    });
    store.applyEvent({
      type: "taskQueued",
      payload: {
        taskId: "new-task",
        direction: "download",
        totalFiles: 1,
        totalBytes: 1,
      },
    });

    const tasks = panel.element.querySelectorAll<HTMLElement>(
      ".qs-transfer-task",
    );
    expect(tasks[0].textContent).toContain("下载");
    expect(tasks[1].textContent).toContain("上传");
    expect(store.tasks().map((task) => task.taskId)).toEqual([
      "old-task",
      "new-task",
    ]);
  });

  it("uses the supplied title, shows an empty state and closes through the header", () => {
    const store = new TransferStore(transferApi());
    const onClose = vi.fn();
    const panel = new TransferPanel({
      store,
      title: "传输 · 阿里云",
      onClose,
    });
    document.body.append(panel.element);

    expect(
      panel.element.querySelector(".qs-sftp-transfers-title")?.textContent,
    ).toBe("传输 · 阿里云");
    expect(panel.element.querySelector(".qs-transfer-empty")?.textContent).toBe(
      "暂无传输任务",
    );

    panel.element.querySelector<HTMLButtonElement>(".qs-transfer-close")!.click();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("shows one task bar and a target/reason detail line for finished files", () => {
    const store = new TransferStore(transferApi());
    const panel = new TransferPanel({ store });
    document.body.append(panel.element);

    store.applyEvent(queued);
    store.applyEvent(startEvent());
    store.applyEvent(fileStarted());
    store.applyEvent({ type: "fileDone", payload: { taskId: "task-1", fileId: "f1" } });
    store.applyEvent({
      type: "taskDone",
      payload: { taskId: "task-1", files: 1, skipped: 0, failed: 0 },
    });

    const task = panel.element.querySelector<HTMLElement>(".qs-transfer-task")!;
    expect(task.querySelectorAll(".qs-transfer-task-progress")).toHaveLength(1);
    expect(
      task.querySelector<HTMLProgressElement>(".qs-transfer-task-progress")!
        .value,
    ).toBe(100);
    expect(task.querySelectorAll(".qs-transfer-task-status")).toHaveLength(1);
    expect(task.querySelector(".qs-transfer-task-state")).toBeNull();
    expect(task.querySelector(".qs-transfer-task-speed")).toBeNull();

    const row = task.querySelector<HTMLElement>(".qs-transfer-file")!;
    expect(row.querySelector("progress")).toBeNull();
    expect(row.textContent).toContain("/home/qs/a.txt");
  });

  it("keeps file rows name-first without horizontal scrolling", () => {
    const fileRule = /\.qs-transfer-file\s*\{([^}]*)\}/.exec(sftpCss)?.[1] ?? "";
    expect(fileRule).toContain("14px minmax(0, 1fr) auto 22px");
    const bodyRule =
      /\.qs-sftp-transfers-body\s*\{([^}]*)\}/.exec(sftpCss)?.[1] ?? "";
    expect(bodyRule).toContain("overflow-x: hidden");
    expect(sftpCss).not.toContain(".qs-transfer-file-progress");
  });

  it("hides hidden header buttons despite the button display rule", () => {
    expect(sftpCss).toMatch(
      /\.qs-sftp-transfers \[hidden\]\s*\{[^}]*display:\s*none/s,
    );
  });

  it("uses roomier transfer typography and spacing", () => {
    const panelRule =
      /\.qs-sftp-transfers\s*\{([^}]*)\}/.exec(sftpCss)?.[1] ?? "";
    expect(panelRule).toContain("font-size: var(--qs-fs-md)");
    const headRule =
      /\.qs-sftp-transfers-head\s*\{([^}]*)\}/.exec(sftpCss)?.[1] ?? "";
    expect(headRule).toContain("min-height: 40px");
    const titleRule =
      /\.qs-sftp-transfers-title\s*\{([^}]*)\}/.exec(sftpCss)?.[1] ?? "";
    expect(titleRule).toContain("font-size: var(--qs-fs-lg)");
    const emptyRule =
      /\.qs-transfer-empty\s*\{([^}]*)\}/.exec(sftpCss)?.[1] ?? "";
    expect(emptyRule).toContain("font-size: var(--qs-fs-md)");
  });

  it("renders skipped/cancelled rows once without pretending they were zero-byte transfers", () => {
    const store = new TransferStore(transferApi());
    const panel = new TransferPanel({ store });
    document.body.append(panel.element);

    store.applyEvent(queued);
    store.applyEvent(startEvent());
    store.applyEvent({
      type: "fileSkipped",
      payload: {
        taskId: "task-1",
        fileId: "skip-1",
        name: "conflict.txt",
        reason: "目标已存在",
      },
    });
    store.applyEvent({
      type: "fileCancelled",
      payload: { taskId: "task-1", fileId: "cancel-1", name: "queued.txt" },
    });

    const rows = panel.element.querySelectorAll<HTMLElement>(".qs-transfer-file");
    const skipped = rows[0];
    expect(skipped.classList.contains("is-skipped")).toBe(true);
    expect(skipped.textContent).toContain("conflict.txt");
    expect(skipped.querySelectorAll(".qs-transfer-file-status")).toHaveLength(1);
    expect(skipped.querySelector(".qs-transfer-file-state")).toBeNull();
    expect(skipped.textContent).not.toContain("0 B / 0 B");
    expect(skipped.textContent).not.toContain("0%");
    expect(
      skipped.textContent?.match(/目标已存在/g)?.length ?? 0,
    ).toBe(1);

    const cancelled = rows[1];
    expect(cancelled.classList.contains("is-cancelled")).toBe(true);
    expect(cancelled.textContent).toContain("queued.txt");
    expect(cancelled.querySelectorAll(".qs-transfer-file-status")).toHaveLength(1);
    expect(cancelled.textContent).not.toContain("0 B / 0 B");
  });

  it("cancels a single file, one task and every active task", () => {
    const api = transferApi();
    const store = new TransferStore(api);
    const panel = new TransferPanel({ store });
    document.body.append(panel.element);

    store.applyEvent(queued);
    store.applyEvent(startEvent());
    store.applyEvent(fileStarted());

    panel.element
      .querySelector<HTMLButtonElement>(".qs-transfer-file-cancel")!
      .click();
    expect(api.sftpCancelFile).toHaveBeenCalledWith("task-1", "f1");
    expect(api.sftpCancelTransfer).not.toHaveBeenCalled();
    expect(panel.element.textContent).toContain("取消中…");

    store.applyEvent({
      type: "fileCancelled",
      payload: { taskId: "task-1", fileId: "f1", name: "a.txt" },
    });
    expect(store.tasks()[0].status).toBe("running");
    store.applyEvent({
      type: "taskDone",
      payload: { taskId: "task-1", files: 0, skipped: 1, failed: 0 },
    });
    store.dismissFinished();
    store.applyEvent(queued);
    store.applyEvent(startEvent());

    panel.element
      .querySelector<HTMLButtonElement>(".qs-transfer-task-cancel")!
      .click();
    expect(api.sftpCancelTransfer).toHaveBeenCalledWith("task-1");
    expect(api.sftpCancelTransfer).toHaveBeenCalledTimes(1);

    store.applyEvent({ type: "taskCancelled", payload: { taskId: "task-1" } });
    store.dismissFinished();
    store.applyEvent({
      type: "taskQueued",
      payload: {
        taskId: "task-2",
        direction: "upload",
        totalFiles: 1,
        totalBytes: 10,
      },
    });

    panel.element
      .querySelector<HTMLButtonElement>(".qs-sftp-transfers-cancel-all")!
      .click();
    expect(api.sftpCancelTransfer).toHaveBeenCalledWith("task-2");
  });

  it("collapses the body and closes through the header", () => {
    const store = new TransferStore(transferApi());
    const onClose = vi.fn();
    const panel = new TransferPanel({ store, onClose });
    document.body.append(panel.element);

    store.applyEvent(queued);
    panel.element
      .querySelector<HTMLButtonElement>(".qs-sftp-transfers-collapse")!
      .click();
    expect(store.snapshot().collapsed).toBe(true);
    expect(
      panel.element.querySelector<HTMLElement>(".qs-sftp-transfers-body")!.hidden,
    ).toBe(true);

    panel.element
      .querySelector<HTMLButtonElement>(".qs-sftp-transfers-collapse")!
      .click();
    expect(store.snapshot().collapsed).toBe(false);
    expect(
      panel.element.querySelector<HTMLElement>(".qs-sftp-transfers-body")!.hidden,
    ).toBe(false);

    panel.element.querySelector<HTMLButtonElement>(".qs-transfer-close")!.click();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("retains a failed row with its message and lets the user dismiss it", () => {
    const store = new TransferStore(transferApi());
    const panel = new TransferPanel({ store });
    document.body.append(panel.element);

    store.applyEvent(queued);
    store.applyEvent(startEvent());
    store.applyEvent(fileStarted());
    store.applyEvent({
      type: "fileFailed",
      payload: {
        taskId: "task-1",
        fileId: "f1",
        name: "a.txt",
        message: "权限不足",
      },
    });
    store.applyEvent({
      type: "taskDone",
      payload: { taskId: "task-1", files: 0, skipped: 0, failed: 1 },
    });

    expect(panel.element.textContent).toContain("权限不足");
    expect(
      panel.element.querySelector(".qs-transfer-file.is-failed"),
    ).not.toBeNull();

    panel.element
      .querySelector<HTMLButtonElement>(".qs-sftp-transfers-dismiss")!
      .click();
    expect(panel.element.querySelector(".qs-transfer-empty")).not.toBeNull();
  });
});

describe("SftpPanel upload entry points", () => {
  it("uploads picked files and folders to the current directory", async () => {
    const api = transferApi();
    const store = new TransferStore(api);
    const pickFiles = vi.fn(async () => ["C:/tmp/a.txt", "C:/tmp/b.txt"]);
    const pickFolder = vi.fn(async () => ["C:/tmp/project"]);
    const panel = new SftpPanel({
      api: browseApi(),
      transfer: store,
      picker: { pickFiles, pickFolder },
    });
    document.body.append(panel.element);
    await panel.open("term-1", "/home/qs");

    panel.element
      .querySelector<HTMLButtonElement>(".qs-sftp-upload-file")!
      .click();
    await flush();
    expect(pickFiles).toHaveBeenCalledTimes(1);
    expect(api.sftpPreflightUpload).toHaveBeenCalledWith("term-1", "/home/qs", [
      "C:/tmp/a.txt",
      "C:/tmp/b.txt",
    ]);

    panel.element
      .querySelector<HTMLButtonElement>(".qs-sftp-upload-folder")!
      .click();
    await flush();
    expect(pickFolder).toHaveBeenCalledTimes(1);
    expect(api.sftpPreflightUpload).toHaveBeenLastCalledWith(
      "term-1",
      "/home/qs",
      ["C:/tmp/project"],
    );
  });

  it("shows one conflict summary listing every conflict and continues after confirmation", async () => {
    const api = transferApi({
      sftpPreflightUpload: vi.fn(async () =>
        planSummary({
          totalFiles: 3,
          conflicts: ["a.txt", "docs/b.txt"],
          warnings: ["符号链接已跳过"],
        }),
      ),
    });
    const store = new TransferStore(api);
    const panel = new SftpPanel({
      api: browseApi(),
      transfer: store,
      picker: { pickFiles: async () => ["C:/tmp"], pickFolder: async () => null },
    });
    document.body.append(panel.element);
    await panel.open("term-1", "/home/qs");

    panel.element
      .querySelector<HTMLButtonElement>(".qs-sftp-upload-file")!
      .click();
    await flush(20);

    const dialog = document.querySelector<HTMLElement>(".qs-dialog")!;
    expect(dialog).not.toBeNull();
    expect(dialog.textContent).toContain("上传冲突");
    expect(dialog.textContent).toContain("a.txt");
    expect(dialog.textContent).toContain("docs/b.txt");
    expect(dialog.textContent).toContain("符号链接已跳过");
    expect(document.querySelectorAll(".qs-transfer-conflict-item")).toHaveLength(
      2,
    );

    dialog
      .querySelector<HTMLButtonElement>(".qs-transfer-confirm")!
      .click();
    await flush(20);

    expect(api.sftpUpload).toHaveBeenCalledTimes(1);
    expect(api.sftpDiscardPlan).not.toHaveBeenCalled();
  });

  it("discards the plan and uploads nothing when the conflict summary is cancelled", async () => {
    const api = transferApi({
      sftpPreflightUpload: vi.fn(async () =>
        planSummary({ conflicts: ["a.txt"] }),
      ),
    });
    const store = new TransferStore(api);
    const panel = new SftpPanel({
      api: browseApi(),
      transfer: store,
      picker: { pickFiles: async () => ["C:/tmp/a.txt"], pickFolder: async () => null },
    });
    document.body.append(panel.element);
    await panel.open("term-1", "/home/qs");

    panel.element
      .querySelector<HTMLButtonElement>(".qs-sftp-upload-file")!
      .click();
    await flush(20);

    document
      .querySelector<HTMLButtonElement>(".qs-dialog-foot .qs-btn-secondary")!
      .click();
    await flush(20);

    expect(api.sftpDiscardPlan).toHaveBeenCalledWith("plan-1");
    expect(api.sftpUpload).not.toHaveBeenCalled();
  });

  it("resolves drag-drop coordinates against directory rows, file rows and blank space", async () => {
    const api = transferApi();
    const store = new TransferStore(api);
    const panel = new SftpPanel({
      api: browseApi(),
      transfer: store,
      picker: { pickFiles: async () => null, pickFolder: async () => null },
    });
    document.body.append(panel.element);
    await panel.open("term-1", "/home/qs");

    const list = panel.element.querySelector<HTMLElement>(".qs-sftp-list")!;
    const dirRow = panel.element.querySelector<HTMLElement>(
      '.qs-sftp-row[data-path="/home/qs/docs"]',
    )!;
    const fileRow = panel.element.querySelector<HTMLElement>(
      '.qs-sftp-row[data-path="/home/qs/README.md"]',
    )!;
    const terminal = document.createElement("div");
    document.body.append(terminal);

    let hit: Element | null = null;
    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: () => hit,
    });
    const at = (element: Element | null): void => {
      hit = element;
    };

    at(dirRow);
    await panel.dropAt(["C:/tmp/project"], 20, 40);
    expect(api.sftpPreflightUpload).toHaveBeenLastCalledWith(
      "term-1",
      "/home/qs/docs",
      ["C:/tmp/project"],
    );

    at(fileRow);
    await panel.dropAt(["C:/tmp/a.txt"], 20, 60);
    expect(api.sftpPreflightUpload).toHaveBeenLastCalledWith(
      "term-1",
      "/home/qs",
      ["C:/tmp/a.txt"],
    );

    at(list);
    await panel.dropAt(["C:/tmp/b.txt"], 20, 500);
    expect(api.sftpPreflightUpload).toHaveBeenLastCalledWith(
      "term-1",
      "/home/qs",
      ["C:/tmp/b.txt"],
    );

    const calls = api.sftpPreflightUpload.mock.calls.length;
    at(terminal);
    await panel.dropAt(["C:/tmp/nope.txt"], 400, 400);
    expect(api.sftpPreflightUpload).toHaveBeenCalledTimes(calls);
  });

  it("highlights the dragged-over row or blank tree and clears it", async () => {
    const api = transferApi();
    const store = new TransferStore(api);
    const panel = new SftpPanel({
      api: browseApi(),
      transfer: store,
      picker: { pickFiles: async () => null, pickFolder: async () => null },
    });
    document.body.append(panel.element);
    await panel.open("term-1", "/home/qs");

    const list = panel.element.querySelector<HTMLElement>(".qs-sftp-list")!;
    const dirRow = panel.element.querySelector<HTMLElement>(
      '.qs-sftp-row[data-path="/home/qs/docs"]',
    )!;
    let hit: Element | null = dirRow;
    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: () => hit,
    });

    panel.dragOverAt(10, 20);
    expect(dirRow.classList.contains("is-drop-target")).toBe(true);

    hit = list;
    panel.dragOverAt(10, 500);
    expect(list.classList.contains("is-drop-target")).toBe(true);
    expect(dirRow.classList.contains("is-drop-target")).toBe(false);

    panel.clearDropHighlight();
    expect(list.classList.contains("is-drop-target")).toBe(false);
  });

  it("does not open two pickers from a double click", async () => {
    const api = transferApi();
    const store = new TransferStore(api);
    let resolvePick!: (paths: string[]) => void;
    const pickFiles = vi.fn(
      () =>
        new Promise<string[]>((resolve) => {
          resolvePick = resolve;
        }),
    );
    const panel = new SftpPanel({
      api: browseApi(),
      transfer: store,
      picker: { pickFiles, pickFolder: async () => null },
    });
    document.body.append(panel.element);
    await panel.open("term-1", "/home/qs");

    const button = panel.element.querySelector<HTMLButtonElement>(
      ".qs-sftp-upload-file",
    )!;
    button.click();
    button.click();
    await flush();
    expect(pickFiles).toHaveBeenCalledTimes(1);

    resolvePick([]);
    await flush();
    button.click();
    await flush();
    expect(pickFiles).toHaveBeenCalledTimes(2);
  });

  it("warns instead of uploading when no connection is bound", async () => {
    const api = transferApi();
    const store = new TransferStore(api);
    const pickFiles = vi.fn(async () => ["C:/tmp/a.txt"]);
    const panel = new SftpPanel({
      api: browseApi(),
      transfer: store,
      picker: { pickFiles, pickFolder: async () => null },
    });
    document.body.append(panel.element);
    const toastRoot = document.createElement("div");
    toastRoot.id = "toast-root";
    document.body.append(toastRoot);

    panel.element
      .querySelector<HTMLButtonElement>(".qs-sftp-upload-file")!
      .click();
    await flush();
    expect(pickFiles).not.toHaveBeenCalled();
    expect(toastRoot.textContent).toContain("请先连接会话");

    toastRoot.replaceChildren();
    await panel.dropAt(["C:/tmp/dropped.txt"], 10, 10);
    expect(api.sftpPreflightUpload).not.toHaveBeenCalled();
    expect(toastRoot.textContent).toContain("请先连接会话");
  });
});
