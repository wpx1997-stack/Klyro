/**
 * Per-tab transfer queue state.
 *
 * One `TransferStore` belongs to one workspace tab. It starts uploads and
 * downloads through the preflight/start IPC pair, then folds the backend's
 * `TransferEvent` stream into task/file rows. There is no polling: every visual
 * update comes from an event or an explicit user action.
 *
 * Panel visibility follows design §3.4: idle → hidden, a new task → auto-open,
 * success → auto-hide, failure/cancel → retained until dismissed. Hiding or
 * collapsing while a transfer runs only affects presentation; the task keeps
 * going.
 */

import { toIpcError } from "../ipc/errors";
import type {
  TransferDirection,
  TransferEvent,
  TransferPlanSummary,
} from "../ipc/types";

/** Transfer IPC surface the store needs (tests inject a small fake). */
export interface TransferApi {
  sftpPreflightUpload(
    terminalId: string,
    targetDir: string,
    localPaths: string[],
  ): Promise<TransferPlanSummary>;
  sftpUpload(
    planId: string,
    onEvent: (event: TransferEvent) => void,
  ): Promise<string>;
  sftpPreflightDownload(
    terminalId: string,
    remotePath: string,
    localDir: string,
  ): Promise<TransferPlanSummary>;
  sftpDownload(
    planId: string,
    onEvent: (event: TransferEvent) => void,
  ): Promise<string>;
  sftpCancelTransfer(taskId: string): Promise<void>;
  sftpCancelFile(taskId: string, fileId: string): Promise<void>;
  sftpDiscardPlan(planId: string): Promise<void>;
}

export type TransferTaskStatus =
  | "queued"
  | "running"
  | "done"
  | "cancelled"
  | "failed";

export type TransferFileStatus =
  | "pending"
  | "running"
  | "done"
  | "skipped"
  | "failed"
  | "cancelled";

export interface TransferFile {
  fileId: string;
  name: string;
  source: string;
  target: string;
  size: number;
  transferred: number;
  bytesPerSecond: number;
  status: TransferFileStatus;
  reason?: string;
  message?: string;
  cancelRequested: boolean;
}

export interface TransferTask {
  taskId: string;
  direction: TransferDirection;
  totalFiles: number;
  totalBytes: number;
  status: TransferTaskStatus;
  files: TransferFile[];
  /** The user asked to cancel; the backend event may still be in flight. */
  cancelRequested: boolean;
  message?: string;
  result?: { files: number; skipped: number; failed: number };
}

export interface TransferStoreState {
  tasks: TransferTask[];
  /** True while the panel should be mounted/visible. */
  visible: boolean;
  collapsed: boolean;
  /** Queued + running tasks, used by the toolbar badge. */
  activeCount: number;
}

export interface TransferStartOptions {
  /**
   * Called once with the preflight summary. Returning false discards the
   * backend plan and starts nothing. The panel uses this for the single
   * conflict-summary dialog.
   */
  confirm?: (summary: TransferPlanSummary) => boolean | Promise<boolean>;
}

const INITIAL: TransferStoreState = {
  tasks: [],
  visible: false,
  collapsed: false,
  activeCount: 0,
};

function isActive(task: TransferTask): boolean {
  return task.status === "queued" || task.status === "running";
}

function isTerminal(status: TransferTaskStatus): boolean {
  return status === "done" || status === "cancelled" || status === "failed";
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.min(100, Math.max(0, value));
}

/** Floor percentage for one file; completed files always read 100%. */
export function filePercent(file: TransferFile): number {
  if (file.status === "done") {
    return 100;
  }
  if (file.size <= 0) {
    return 0;
  }
  return clampPercent(Math.floor((file.transferred / file.size) * 100));
}

/** Overall task percentage derived from transferred bytes. */
export function taskPercent(task: TransferTask): number {
  if (task.status === "done") {
    return 100;
  }
  if (task.totalBytes <= 0) {
    if (task.totalFiles <= 0) {
      return 0;
    }
    const finished = task.files.filter(
      (file) => file.status === "done" || file.status === "skipped",
    ).length;
    return clampPercent(Math.floor((finished / task.totalFiles) * 100));
  }
  const transferred = task.files.reduce(
    (sum, file) => sum + Math.max(0, file.transferred),
    0,
  );
  return clampPercent(Math.floor((transferred / task.totalBytes) * 100));
}

/** Bytes transferred so far across a task. */
export function taskTransferred(task: TransferTask): number {
  return task.files.reduce(
    (sum, file) => sum + Math.max(0, file.transferred),
    0,
  );
}

function emptyFile(
  fileId: string,
  overrides: Partial<TransferFile> = {},
): TransferFile {
  return {
    fileId,
    name: overrides.name ?? fileId,
    source: overrides.source ?? "",
    target: overrides.target ?? "",
    size: overrides.size ?? 0,
    transferred: overrides.transferred ?? 0,
    bytesPerSecond: overrides.bytesPerSecond ?? 0,
    status: overrides.status ?? "pending",
    reason: overrides.reason,
    message: overrides.message,
    cancelRequested: overrides.cancelRequested ?? false,
  };
}

export class TransferStore {
  private state: TransferStoreState = INITIAL;
  private readonly listeners = new Set<() => void>();
  /** Invalidates channel callbacks from a previous terminal binding. */
  private epoch = 0;

  constructor(private readonly api: TransferApi) {}

  snapshot(): Readonly<TransferStoreState> {
    return this.state;
  }

  tasks(): readonly TransferTask[] {
    return this.state.tasks;
  }

  /** Panel visibility as a direct property in addition to `snapshot()`. */
  get visible(): boolean {
    return this.state.visible;
  }

  get collapsed(): boolean {
    return this.state.collapsed;
  }

  get activeCount(): number {
    return this.state.activeCount;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  hide(): void {
    if (!this.state.visible) {
      return;
    }
    this.patch({ visible: false });
  }

  show(): void {
    if (this.state.visible) {
      return;
    }
    this.patch({ visible: true });
  }

  setCollapsed(collapsed: boolean): void {
    if (this.state.collapsed === collapsed) {
      return;
    }
    this.patch({ collapsed });
  }

  /** Removes finished rows; active tasks stay. Empty means the panel hides. */
  dismissFinished(): void {
    const tasks = this.state.tasks.filter(isActive);
    const activeCount = tasks.filter(isActive).length;
    this.patch({
      tasks,
      activeCount,
      visible: activeCount > 0 ? this.state.visible : false,
    });
  }

  /** Clears every task; used when the tab/session closes or rebinds. */
  reset(): void {
    this.epoch += 1;
    this.state = INITIAL;
    this.emit();
  }

  /**
   * Runs preflight → optional confirmation → start. The plan is discarded on
   * every path that does not start a task. Returns the task id, or null when
   * the user declined.
   */
  async startUpload(
    terminalId: string,
    targetDir: string,
    localPaths: string[],
    options: TransferStartOptions = {},
  ): Promise<string | null> {
    const epoch = this.epoch;
    const summary = await this.api.sftpPreflightUpload(
      terminalId,
      targetDir,
      localPaths,
    );
    return this.startPlan(
      summary,
      options,
      (planId, onEvent) => this.api.sftpUpload(planId, onEvent),
      epoch,
    );
  }

  /** Download counterpart; the transfer panel is shared by both directions. */
  async startDownload(
    terminalId: string,
    remotePath: string,
    localDir: string,
    options: TransferStartOptions = {},
  ): Promise<string | null> {
    const epoch = this.epoch;
    const summary = await this.api.sftpPreflightDownload(
      terminalId,
      remotePath,
      localDir,
    );
    return this.startPlan(
      summary,
      options,
      (planId, onEvent) => this.api.sftpDownload(planId, onEvent),
      epoch,
    );
  }

  /**
   * Cancels a file when `fileId` is given, otherwise the whole task.
   *
   * A file cancel never touches the task-level cancel endpoint: the backend
   * stops only that file, emits `fileCancelled`, and continues the plan. The
   * row stays in “取消中…” until that event arrives.
   */
  async cancel(taskId: string, fileId?: string): Promise<void> {
    const task = this.findTask(taskId);
    if (!task || isTerminal(task.status)) {
      return;
    }

    if (fileId) {
      this.updateTask(taskId, (current) => ({
        ...current,
        files: current.files.map((file) =>
          file.fileId === fileId ? { ...file, cancelRequested: true } : file,
        ),
      }));
      try {
        await this.api.sftpCancelFile(taskId, fileId);
      } catch (error) {
        this.updateTask(taskId, (current) => ({
          ...current,
          files: current.files.map((file) =>
            file.fileId === fileId
              ? { ...file, cancelRequested: false }
              : file,
          ),
        }));
        throw toIpcError(error);
      }
      return;
    }

    this.updateTask(taskId, (current) => {
      if (current.status === "queued") {
        return {
          ...current,
          status: "cancelled",
          cancelRequested: true,
          files: current.files.map((file) =>
            file.status === "done" || file.status === "skipped"
              ? file
              : { ...file, status: "cancelled", cancelRequested: true },
          ),
        };
      }
      return {
        ...current,
        cancelRequested: true,
        files: current.files.map((file) =>
          file.status === "done" || file.status === "skipped"
            ? file
            : { ...file, cancelRequested: true },
        ),
      };
    });
    this.refreshDerived();

    try {
      await this.api.sftpCancelTransfer(taskId);
    } catch (error) {
      // Keep the optimistic cancel marker: the task row is still useful and
      // the backend may have accepted the cancel before the channel closed.
      throw toIpcError(error);
    }
  }

  /** Folds one backend event into the task table. Idempotent. */
  applyEvent(event: TransferEvent): void {
    switch (event.type) {
      case "taskQueued": {
        const { taskId, direction, totalFiles, totalBytes } = event.payload;
        const existing = this.findTask(taskId);
        if (existing) {
          this.updateTask(taskId, (task) => ({
            ...task,
            direction,
            totalFiles: Math.max(task.totalFiles, totalFiles),
            totalBytes: Math.max(task.totalBytes, totalBytes),
          }));
        } else {
          this.addTask({
            taskId,
            direction,
            totalFiles,
            totalBytes,
            status: "queued",
            files: [],
            cancelRequested: false,
          });
        }
        // A newly started task always reopens the panel, even if the user hid
        // it while a previous transfer was running.
        this.patch({ visible: true, collapsed: false });
        break;
      }

      case "taskStarted":
        this.updateTask(event.payload.taskId, (task) => ({
          ...task,
          status: task.status === "cancelled" ? task.status : "running",
        }));
        break;

      case "fileStarted": {
        const { taskId, fileId, name, source, target, size } = event.payload;
        this.ensureTask(taskId);
        this.updateTask(taskId, (task) => {
          const index = task.files.findIndex((file) => file.fileId === fileId);
          const file = emptyFile(fileId, {
            name,
            source,
            target,
            size,
            status: "running",
          });
          return {
            ...task,
            status: task.status === "queued" ? "running" : task.status,
            files:
              index < 0
                ? [...task.files, file]
                : task.files.map((current, position) =>
                    position === index ? file : current,
                  ),
          };
        });
        break;
      }

      case "progress": {
        const { taskId, fileId, transferred, total, bytesPerSecond } =
          event.payload;
        this.updateTask(taskId, (task) => ({
          ...task,
          files: task.files.map((file) =>
            file.fileId === fileId
              ? {
                  ...file,
                  transferred: Math.min(
                    Math.max(file.transferred, transferred),
                    total > 0 ? total : Math.max(file.size, transferred),
                  ),
                  size: total > 0 ? total : file.size,
                  bytesPerSecond,
                  status: file.status === "pending" ? "running" : file.status,
                }
              : file,
          ),
        }));
        break;
      }

      case "fileDone": {
        const { taskId, fileId } = event.payload;
        this.updateTask(taskId, (task) => ({
          ...task,
          files: task.files.map((file) =>
            file.fileId === fileId
              ? {
                  ...file,
                  status: "done",
                  transferred: Math.max(file.size, file.transferred),
                  bytesPerSecond: 0,
                }
              : file,
          ),
        }));
        break;
      }

      case "fileSkipped": {
        const { taskId, fileId, name, reason } = event.payload;
        this.ensureTask(taskId);
        this.updateTask(taskId, (task) => {
          const exists = task.files.some((file) => file.fileId === fileId);
          return {
            ...task,
            files: exists
              ? task.files.map((file) =>
                  file.fileId === fileId
                    ? {
                        ...file,
                        name: file.name || name,
                        status: "skipped",
                        reason,
                        bytesPerSecond: 0,
                      }
                    : file,
                )
              : [
                  ...task.files,
                  emptyFile(fileId, { name, status: "skipped", reason }),
                ],
          };
        });
        break;
      }

      case "fileFailed": {
        const { taskId, fileId, name, message } = event.payload;
        this.ensureTask(taskId);
        this.updateTask(taskId, (task) => {
          const exists = task.files.some((file) => file.fileId === fileId);
          const failed = (file: TransferFile): TransferFile => ({
            ...file,
            name: file.name || name,
            status: "failed",
            message,
            bytesPerSecond: 0,
          });
          return {
            ...task,
            files: exists
              ? task.files.map((file) =>
                  file.fileId === fileId ? failed(file) : file,
                )
              : [...task.files, failed(emptyFile(fileId, { name }))],
          };
        });
        break;
      }

      case "fileCancelled": {
        const { taskId, fileId, name } = event.payload;
        this.ensureTask(taskId);
        this.updateTask(taskId, (task) => {
          const exists = task.files.some((file) => file.fileId === fileId);
          const cancelled = (file: TransferFile): TransferFile => ({
            ...file,
            name: file.name || name,
            status: "cancelled",
            cancelRequested: false,
            bytesPerSecond: 0,
          });
          return {
            ...task,
            files: exists
              ? task.files.map((file) =>
                  file.fileId === fileId ? cancelled(file) : file,
                )
              : [...task.files, cancelled(emptyFile(fileId, { name }))],
          };
        });
        break;
      }

      case "taskDone": {
        const { taskId, files, skipped, failed } = event.payload;
        this.updateTask(taskId, (task) => ({
          ...task,
          status: "done",
          cancelRequested: false,
          files: task.files.map((file) =>
            file.status === "running"
              ? { ...file, status: "done", bytesPerSecond: 0 }
              : file,
          ),
          result: { files, skipped, failed },
        }));
        this.refreshDerived();
        // Successful work may not hide an older failed/cancelled task, nor a
        // task with skipped/cancelled files the user still needs to see.
        this.patch({ visible: this.shouldBeVisible() });
        break;
      }

      case "taskCancelled": {
        this.updateTask(event.payload.taskId, (task) => ({
          ...task,
          status: "cancelled",
          cancelRequested: true,
          files: task.files.map((file) =>
            file.status === "running" || file.status === "pending"
              ? { ...file, status: "cancelled", bytesPerSecond: 0 }
              : file,
          ),
        }));
        this.refreshDerived();
        // Cancellation is retained so the user can see what did not finish.
        this.patch({ visible: true });
        break;
      }

      case "taskFailed": {
        this.updateTask(event.payload.taskId, (task) => ({
          ...task,
          status: "failed",
          message: event.payload.message,
          cancelRequested: false,
        }));
        this.refreshDerived();
        this.patch({ visible: true });
        break;
      }
    }

    this.refreshDerived();
    this.emit();
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private async startPlan(
    summary: TransferPlanSummary,
    options: TransferStartOptions,
    start: (
      planId: string,
      onEvent: (event: TransferEvent) => void,
    ) => Promise<string>,
    epoch: number,
  ): Promise<string | null> {
    // A tab close/rebind between preflight and start invalidates this plan.
    if (epoch !== this.epoch) {
      await this.discard(summary.planId);
      return null;
    }

    let proceed = true;
    if (options.confirm) {
      try {
        proceed = await options.confirm(summary);
      } catch (error) {
        await this.discard(summary.planId);
        throw error;
      }
    }
    if (!proceed) {
      await this.discard(summary.planId);
      return null;
    }
    if (epoch !== this.epoch) {
      await this.discard(summary.planId);
      return null;
    }

    let taskId: string;
    try {
      taskId = await start(summary.planId, (event) => {
        // Late channel events from a previous terminal binding must never
        // recreate a row after close/rebind/reset.
        if (epoch === this.epoch) {
          this.applyEvent(event);
        }
      });
    } catch (error) {
      await this.discard(summary.planId);
      throw toIpcError(error);
    }
    if (epoch !== this.epoch) {
      return null;
    }

    // The backend emits `taskQueued` before returning, but a fake/slow channel
    // may deliver it later; seed the row so the panel opens immediately.
    this.applyEvent({
      type: "taskQueued",
      payload: {
        taskId,
        direction: summary.direction,
        totalFiles: summary.totalFiles,
        totalBytes: summary.totalBytes,
      },
    });
    return taskId;
  }

  private async discard(planId: string): Promise<void> {
    try {
      await this.api.sftpDiscardPlan(planId);
    } catch {
      // The plan expires server-side anyway; never mask the user's decision.
    }
  }

  private findTask(taskId: string): TransferTask | null {
    return this.state.tasks.find((task) => task.taskId === taskId) ?? null;
  }

  /** Creates a placeholder row for events that beat `taskQueued`. */
  private ensureTask(taskId: string): void {
    if (this.findTask(taskId)) {
      return;
    }
    this.addTask({
      taskId,
      direction: "upload",
      totalFiles: 0,
      totalBytes: 0,
      status: "running",
      files: [],
      cancelRequested: false,
    });
    this.patch({ visible: true, collapsed: false });
  }

  private addTask(task: TransferTask): void {
    this.patch({ tasks: [...this.state.tasks, task] });
  }

  private updateTask(
    taskId: string,
    update: (task: TransferTask) => TransferTask,
  ): void {
    let changed = false;
    const tasks = this.state.tasks.map((task) => {
      if (task.taskId !== taskId) {
        return task;
      }
      changed = true;
      return update(task);
    });
    if (changed) {
      this.patch({ tasks });
    }
  }

  private hasActive(): boolean {
    return this.state.tasks.some(isActive);
  }

  /**
   * True when a finished task has history the user has not dismissed yet:
   * a task-level failure/cancel, a failed/cancelled/skipped file, or a result
   * that reports skipped/failed work.
   */
  private hasRetainedIssues(): boolean {
    return this.state.tasks.some((task) => {
      if (task.status === "failed" || task.status === "cancelled") {
        return true;
      }
      if (
        task.result &&
        (task.result.failed > 0 || task.result.skipped > 0)
      ) {
        return true;
      }
      return task.files.some(
        (file) =>
          file.status === "failed" ||
          file.status === "cancelled" ||
          file.status === "skipped",
      );
    });
  }

  private shouldBeVisible(): boolean {
    return this.hasActive() || this.hasRetainedIssues();
  }

  private refreshDerived(): void {
    this.patch({
      activeCount: this.state.tasks.filter(isActive).length,
    });
  }

  private patch(partial: Partial<TransferStoreState>): void {
    this.state = { ...this.state, ...partial };
    this.emit();
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}
