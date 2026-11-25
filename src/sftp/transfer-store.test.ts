import { describe, expect, it, vi } from "vitest";
import type { TransferEvent, TransferPlanSummary } from "../ipc/types";
import { TransferStore, taskPercent, type TransferApi } from "./transfer-store";

function summary(overrides: Partial<TransferPlanSummary> = {}): TransferPlanSummary {
  return {
    planId: overrides.planId ?? "plan-1",
    direction: overrides.direction ?? "upload",
    totalFiles: overrides.totalFiles ?? 2,
    totalBytes: overrides.totalBytes ?? 3000,
    conflicts: overrides.conflicts ?? [],
    warnings: overrides.warnings ?? [],
  };
}

function fakeApi(overrides: Partial<TransferApi> = {}) {
  let emit: ((event: TransferEvent) => void) | null = null;
  const preflightSummary = summary();
  const sftpPreflightUpload = vi.fn(async () => preflightSummary);
  const sftpUpload = vi.fn(
    async (_planId: string, onEvent: (event: TransferEvent) => void) => {
      emit = onEvent;
      return "task-1";
    },
  );
  const sftpCancelTransfer = vi.fn(async () => undefined);
  const sftpCancelFile = vi.fn(async () => undefined);
  const sftpDiscardPlan = vi.fn(async () => undefined);
  const api: TransferApi = {
    sftpPreflightUpload,
    sftpUpload,
    sftpPreflightDownload: vi.fn(async () => summary({ direction: "download" })),
    sftpDownload: vi.fn(async () => "task-d"),
    sftpCancelTransfer,
    sftpCancelFile,
    sftpDiscardPlan,
    ...overrides,
  };
  return {
    api,
    sftpPreflightUpload:
      api.sftpPreflightUpload as unknown as typeof sftpPreflightUpload,
    sftpUpload: api.sftpUpload as unknown as typeof sftpUpload,
    sftpCancelTransfer:
      api.sftpCancelTransfer as unknown as typeof sftpCancelTransfer,
    sftpCancelFile: api.sftpCancelFile as unknown as typeof sftpCancelFile,
    sftpDiscardPlan:
      api.sftpDiscardPlan as unknown as typeof sftpDiscardPlan,
    emit: (event: TransferEvent) => emit?.(event),
    preflightSummary,
  };
}

const queued: TransferEvent = {
  type: "taskQueued",
  payload: {
    taskId: "task-1",
    direction: "upload",
    totalFiles: 2,
    totalBytes: 3000,
  },
};

describe("TransferStore", () => {
  it("tracks the queued → started → progress → done event sequence", () => {
    const { api } = fakeApi();
    const store = new TransferStore(api);
    expect(store.snapshot().visible).toBe(false);
    expect(store.snapshot().activeCount).toBe(0);

    store.applyEvent(queued);
    expect(store.snapshot().visible).toBe(true);
    expect(store.tasks()[0].status).toBe("queued");
    expect(store.snapshot().activeCount).toBe(1);

    store.applyEvent({ type: "taskStarted", payload: { taskId: "task-1" } });
    expect(store.tasks()[0].status).toBe("running");

    store.applyEvent({
      type: "fileStarted",
      payload: {
        taskId: "task-1",
        fileId: "f1",
        name: "a.txt",
        source: "C:/tmp/a.txt",
        target: "/remote/a.txt",
        size: 2000,
      },
    });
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

    let file = store.tasks()[0].files[0];
    expect(file.status).toBe("running");
    expect(file.transferred).toBe(1000);
    expect(file.bytesPerSecond).toBe(2048);
    expect(taskPercent(store.tasks()[0])).toBe(33);

    store.applyEvent({
      type: "fileDone",
      payload: { taskId: "task-1", fileId: "f1" },
    });
    file = store.tasks()[0].files[0];
    expect(file.status).toBe("done");
    expect(file.transferred).toBe(2000);

    store.applyEvent({
      type: "taskDone",
      payload: { taskId: "task-1", files: 1, skipped: 0, failed: 0 },
    });
    const task = store.tasks()[0];
    expect(task.status).toBe("done");
    expect(task.result).toEqual({ files: 1, skipped: 0, failed: 0 });
    expect(store.snapshot().activeCount).toBe(0);
    // A fully successful task auto-hides the panel but stays in the queue
    // until the user dismisses it from the reopened panel.
    expect(store.snapshot().visible).toBe(false);
    expect(store.tasks()).toHaveLength(1);
  });

  it("keeps a failed or cancelled task visible until dismissed", () => {
    const { api } = fakeApi();
    const store = new TransferStore(api);

    store.applyEvent(queued);
    store.applyEvent({ type: "taskStarted", payload: { taskId: "task-1" } });
    store.applyEvent({
      type: "fileStarted",
      payload: {
        taskId: "task-1",
        fileId: "f1",
        name: "a.txt",
        source: "C:/tmp/a.txt",
        target: "/remote/a.txt",
        size: 2000,
      },
    });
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

    expect(store.snapshot().visible).toBe(true);
    expect(store.tasks()[0].files[0]).toMatchObject({
      status: "failed",
      message: "权限不足",
    });

    store.applyEvent({ type: "taskCancelled", payload: { taskId: "task-1" } });
    expect(store.tasks()[0].status).toBe("cancelled");
    expect(store.snapshot().visible).toBe(true);

    store.dismissFinished();
    expect(store.tasks()).toHaveLength(0);
    expect(store.snapshot().visible).toBe(false);
  });

  it("does not let a successful task hide an older failed task", () => {
    const { api } = fakeApi();
    const store = new TransferStore(api);

    // Task A fails.
    store.applyEvent(queued);
    store.applyEvent({ type: "taskStarted", payload: { taskId: "task-1" } });
    store.applyEvent({
      type: "fileStarted",
      payload: {
        taskId: "task-1",
        fileId: "f1",
        name: "a.txt",
        source: "C:/tmp/a.txt",
        target: "/remote/a.txt",
        size: 100,
      },
    });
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
    expect(store.snapshot().visible).toBe(true);

    // Task B succeeds and must not hide A's retained failure.
    store.applyEvent({
      type: "taskQueued",
      payload: {
        taskId: "task-2",
        direction: "upload",
        totalFiles: 1,
        totalBytes: 50,
      },
    });
    store.applyEvent({ type: "taskStarted", payload: { taskId: "task-2" } });
    store.applyEvent({
      type: "fileStarted",
      payload: {
        taskId: "task-2",
        fileId: "f2",
        name: "b.txt",
        source: "C:/tmp/b.txt",
        target: "/remote/b.txt",
        size: 50,
      },
    });
    store.applyEvent({
      type: "fileDone",
      payload: { taskId: "task-2", fileId: "f2" },
    });
    store.applyEvent({
      type: "taskDone",
      payload: { taskId: "task-2", files: 1, skipped: 0, failed: 0 },
    });

    expect(store.snapshot().visible).toBe(true);
    expect(store.tasks()).toHaveLength(2);
    expect(store.tasks()[0].result).toEqual({
      files: 0,
      skipped: 0,
      failed: 1,
    });
    expect(store.tasks()[1].status).toBe("done");
  });

  it("ignores late channel events after reset", async () => {
    const { api, emit } = fakeApi();
    const store = new TransferStore(api);
    await store.startUpload("term-1", "/remote", ["C:/tmp/a"]);
    expect(store.tasks()).toHaveLength(1);

    store.reset();
    emit(queued);
    emit({ type: "taskStarted", payload: { taskId: "task-1" } });
    emit({
      type: "fileStarted",
      payload: {
        taskId: "task-1",
        fileId: "ghost",
        name: "ghost.txt",
        source: "C:/tmp/ghost.txt",
        target: "/remote/ghost.txt",
        size: 10,
      },
    });

    expect(store.tasks()).toHaveLength(0);
    expect(store.snapshot().visible).toBe(false);
  });

  it("cancels a queued task locally and through the API", async () => {
    const { api, sftpCancelTransfer } = fakeApi();
    const store = new TransferStore(api);
    store.applyEvent(queued);

    await store.cancel("task-1");

    expect(sftpCancelTransfer).toHaveBeenCalledWith("task-1");
    expect(store.tasks()[0].status).toBe("cancelled");
    expect(store.tasks()[0].cancelRequested).toBe(true);
    expect(store.snapshot().activeCount).toBe(0);
  });

  it("cancels one file without cancelling the task and keeps later files moving", async () => {
    const { api, sftpCancelFile, sftpCancelTransfer } = fakeApi();
    const store = new TransferStore(api);
    store.applyEvent(queued);
    store.applyEvent({ type: "taskStarted", payload: { taskId: "task-1" } });
    store.applyEvent({
      type: "fileStarted",
      payload: {
        taskId: "task-1",
        fileId: "f1",
        name: "a.txt",
        source: "C:/tmp/a.txt",
        target: "/remote/a.txt",
        size: 2000,
      },
    });

    await store.cancel("task-1", "f1");

    expect(sftpCancelFile).toHaveBeenCalledWith("task-1", "f1");
    expect(sftpCancelTransfer).not.toHaveBeenCalled();
    expect(store.tasks()[0].status).toBe("running");
    expect(store.tasks()[0].cancelRequested).toBe(false);
    expect(store.tasks()[0].files[0].cancelRequested).toBe(true);

    store.applyEvent({
      type: "fileCancelled",
      payload: { taskId: "task-1", fileId: "f1", name: "a.txt" },
    });
    expect(store.tasks()[0].status).toBe("running");
    expect(store.tasks()[0].files[0]).toMatchObject({
      status: "cancelled",
      cancelRequested: false,
    });

    // The rest of the task still runs and reports progress.
    store.applyEvent({
      type: "fileStarted",
      payload: {
        taskId: "task-1",
        fileId: "f2",
        name: "b.txt",
        source: "C:/tmp/b.txt",
        target: "/remote/b.txt",
        size: 1000,
      },
    });
    store.applyEvent({
      type: "progress",
      payload: {
        taskId: "task-1",
        fileId: "f2",
        transferred: 500,
        total: 1000,
        bytesPerSecond: 512,
      },
    });
    expect(store.tasks()[0].files[1]).toMatchObject({
      status: "running",
      transferred: 500,
    });

    store.applyEvent({
      type: "fileDone",
      payload: { taskId: "task-1", fileId: "f2" },
    });
    store.applyEvent({
      type: "taskDone",
      payload: { taskId: "task-1", files: 1, skipped: 1, failed: 0 },
    });
    expect(store.tasks()[0]).toMatchObject({
      status: "done",
      result: { files: 1, skipped: 1, failed: 0 },
    });
    // A per-file cancel is retained history, not a silent success.
    expect(store.snapshot().visible).toBe(true);
  });

  it("hides, restores and clears the panel", () => {
    const { api } = fakeApi();
    const store = new TransferStore(api);
    store.applyEvent(queued);

    expect(store.snapshot().visible).toBe(true);
    store.hide();
    expect(store.snapshot().visible).toBe(false);
    store.show();
    expect(store.snapshot().visible).toBe(true);

    store.setCollapsed(true);
    expect(store.snapshot().collapsed).toBe(true);
    store.setCollapsed(false);
    expect(store.snapshot().collapsed).toBe(false);

    store.reset();
    expect(store.snapshot()).toMatchObject({
      tasks: [],
      visible: false,
      collapsed: false,
      activeCount: 0,
    });
  });

  it("runs preflight, asks once, starts and refreshes without discarding the plan", async () => {
    const { api, sftpPreflightUpload, sftpUpload, sftpDiscardPlan } = fakeApi();
    const store = new TransferStore(api);
    const confirm = vi.fn(async () => true);

    const taskId = await store.startUpload("term-1", "/remote", ["C:/tmp/a"], {
      confirm,
    });

    expect(taskId).toBe("task-1");
    expect(sftpPreflightUpload).toHaveBeenCalledWith("term-1", "/remote", [
      "C:/tmp/a",
    ]);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(sftpUpload).toHaveBeenCalledTimes(1);
    expect(sftpDiscardPlan).not.toHaveBeenCalled();
    expect(store.tasks()[0]).toMatchObject({
      taskId: "task-1",
      direction: "upload",
      totalFiles: 2,
      totalBytes: 3000,
      status: "queued",
    });
    expect(store.snapshot().visible).toBe(true);
  });

  it("discards the stored plan when the conflict summary is declined", async () => {
    const { api, sftpPreflightUpload, sftpUpload, sftpDiscardPlan } = fakeApi({
      sftpPreflightUpload: vi.fn(async () =>
        summary({ conflicts: ["a.txt", "docs/b.txt"] }),
      ),
    });
    const store = new TransferStore(api);
    const confirm = vi.fn(async () => false);

    const taskId = await store.startUpload("term-1", "/remote", ["C:/tmp"], {
      confirm,
    });

    expect(taskId).toBeNull();
    expect(sftpPreflightUpload).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({ conflicts: ["a.txt", "docs/b.txt"] }),
    );
    expect(sftpUpload).not.toHaveBeenCalled();
    expect(sftpDiscardPlan).toHaveBeenCalledWith(summary().planId);
    expect(store.tasks()).toHaveLength(0);
  });

  it("discards the plan when start fails and never leaves a ghost task", async () => {
    const { api, sftpDiscardPlan } = fakeApi({
      sftpUpload: vi.fn(async () => {
        throw { code: "sftp", message: "计划已过期" };
      }),
    });
    const store = new TransferStore(api);

    await expect(
      store.startUpload("term-1", "/remote", ["C:/tmp"], { confirm: () => true }),
    ).rejects.toMatchObject({ message: "计划已过期" });

    expect(sftpDiscardPlan).toHaveBeenCalledWith(summary().planId);
    expect(store.tasks()).toHaveLength(0);
  });
});
