/**
 * Transfer queue panel shown at the bottom of the SFTP file tree.
 *
 * The panel is purely presentational: `TransferStore` owns visibility, task
 * state and cancellation. Rows render per-file progress, target paths, speed
 * and status; the header offers collapse/hide, "cancel all" and clearing
 * retained failures. The file-tree toolbar (in `panel.ts`) owns the restore
 * button and active-count badge.
 */

import { openDialog, type DialogFocusTarget } from "../components/dialog";
import { el, icon } from "../lib/dom";
import type { TransferPlanSummary } from "../ipc/types";
import {
  filePercent,
  taskPercent,
  taskTransferred,
  type TransferFile,
  type TransferFileStatus,
  type TransferStore,
  type TransferTask,
  type TransferTaskStatus,
} from "./transfer-store";

export interface TransferPanelOptions {
  store: TransferStore;
  /** Reports cancel/IPC errors; defaults to a silent no-op in tests. */
  onError?: (message: string) => void;
  /** Heading text; the popover passes the tab title. Defaults to "传输". */
  title?: string;
  /** Closes the hosting popover; defaults to hiding the store. */
  onClose?: () => void;
}

const TASK_STATUS_LABEL: Record<TransferTaskStatus, string> = {
  queued: "排队中",
  running: "传输中",
  done: "已完成",
  cancelled: "已取消",
  failed: "失败",
};

const FILE_STATUS_LABEL: Record<TransferFileStatus, string> = {
  pending: "等待中",
  running: "传输中",
  done: "已完成",
  skipped: "已跳过",
  failed: "失败",
  cancelled: "已取消",
};

/** Formats byte counts compactly (1024-based). */
export function formatBytes(size: number): string {
  if (!Number.isFinite(size) || size < 0) {
    return "—";
  }
  if (size < 1024) {
    return `${Math.trunc(size)} B`;
  }
  const units = ["KB", "MB", "GB", "TB"];
  let value = size / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`;
}

function formatSpeed(bytesPerSecond: number): string {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) {
    return "—";
  }
  return `${formatBytes(bytesPerSecond)}/s`;
}

function progressBar(value: number, className: string): HTMLProgressElement {
  const bar = document.createElement("progress");
  bar.className = className;
  bar.max = 100;
  bar.value = value;
  return bar;
}

function taskSpeed(task: TransferTask): number {
  return task.files.reduce((sum, file) => sum + file.bytesPerSecond, 0);
}

export class TransferPanel {
  readonly element: HTMLElement;

  private readonly store: TransferStore;
  private readonly options: TransferPanelOptions;
  private readonly title: string;
  private readonly head: HTMLElement;
  private readonly summary: HTMLElement;
  private readonly collapseButton: HTMLButtonElement;
  private readonly closeButton: HTMLButtonElement;
  private readonly cancelAllButton: HTMLButtonElement;
  private readonly dismissButton: HTMLButtonElement;
  private readonly body: HTMLElement;
  private readonly taskList: HTMLElement;
  private readonly unsubscribe: () => void;

  constructor(options: TransferPanelOptions) {
    this.options = options;
    this.store = options.store;
    this.title = options.title ?? "传输";

    this.summary = el("span", "qs-sftp-transfers-summary");

    this.collapseButton = el("button", "qs-icon-btn qs-sftp-transfers-collapse", [
      icon("i-chevron-down"),
    ]);
    this.collapseButton.type = "button";

    const cancelAll = el("button", "qs-btn qs-btn-xs qs-btn-danger qs-sftp-transfers-cancel-all", [
      "取消全部",
    ]);
    cancelAll.type = "button";
    this.cancelAllButton = cancelAll;

    const dismiss = el("button", "qs-btn qs-btn-xs qs-btn-ghost qs-sftp-transfers-dismiss", [
      "清除",
    ]);
    dismiss.type = "button";
    this.dismissButton = dismiss;

    const hide = el("button", "qs-icon-btn qs-transfer-close", [
      icon("i-x"),
    ]);
    hide.type = "button";
    hide.setAttribute("aria-label", "关闭传输面板");
    hide.title = "关闭传输面板";
    this.closeButton = hide;

    this.head = el("div", "qs-sftp-transfers-head", [
      el("span", "qs-sftp-transfers-icon", [icon("i-activity")]),
      el("span", "qs-sftp-transfers-title", [this.title]),
      this.summary,
      el("div", "qs-sftp-transfers-spacer"),
      this.cancelAllButton,
      this.dismissButton,
      this.collapseButton,
      this.closeButton,
    ]);

    this.taskList = el("div", "qs-transfer-list");
    this.body = el("div", "qs-sftp-transfers-body", [this.taskList]);
    this.element = el("section", "qs-sftp-transfers", [this.head, this.body]);
    this.element.setAttribute("aria-label", "传输队列");

    this.collapseButton.addEventListener("click", () => {
      this.store.setCollapsed(!this.store.snapshot().collapsed);
    });
    this.closeButton.addEventListener("click", () => {
      if (this.options.onClose) {
        this.options.onClose();
      } else {
        this.store.hide();
      }
    });
    this.cancelAllButton.addEventListener("click", () => {
      for (const task of this.store
        .tasks()
        .filter((item) => item.status === "queued" || item.status === "running")) {
        void this.cancel(task.taskId);
      }
    });
    this.dismissButton.addEventListener("click", () =>
      this.store.dismissFinished(),
    );

    this.unsubscribe = this.store.subscribe(() => this.render());
    this.render();
  }

  dispose(): void {
    this.unsubscribe();
    this.element.remove();
  }

  private async cancel(taskId: string, fileId?: string): Promise<void> {
    try {
      await this.store.cancel(taskId, fileId);
    } catch (error) {
      this.options.onError?.(
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private render(): void {
    const state = this.store.snapshot();
    const tasks = state.tasks;
    this.element.classList.toggle("is-collapsed", state.collapsed);
    this.body.hidden = state.collapsed;

    const running = tasks.filter(
      (task) => task.status === "queued" || task.status === "running",
    ).length;
    this.summary.textContent =
      running > 0
        ? `${running} 个进行中${tasks.length > running ? ` · 共 ${tasks.length} 个` : ""}`
        : `${tasks.length} 个任务`;
    this.cancelAllButton.hidden = running === 0;
    this.dismissButton.hidden = running > 0 || tasks.length === 0;

    this.collapseButton.setAttribute(
      "aria-label",
      state.collapsed ? "展开传输面板" : "折叠传输面板",
    );
    this.collapseButton.setAttribute("aria-expanded", String(!state.collapsed));
    this.collapseButton.replaceChildren(
      icon(state.collapsed ? "i-chevron-up" : "i-chevron-down"),
    );

    if (tasks.length === 0) {
      this.taskList.replaceChildren(
        el("div", "qs-transfer-empty", ["暂无传输任务"]),
      );
    } else {
      this.taskList.replaceChildren(
        ...[...tasks].reverse().map((task) => this.renderTask(task)),
      );
    }
  }

  private renderTask(task: TransferTask): HTMLElement {
    const percent = taskPercent(task);
    const active = task.status === "queued" || task.status === "running";
    const completed = task.files.filter(
      (file) =>
        file.status === "done" ||
        file.status === "skipped" ||
        file.status === "failed" ||
        file.status === "cancelled",
    ).length;
    const total = task.totalFiles > 0 ? task.totalFiles : task.files.length;

    const cancel = el("button", "qs-btn qs-btn-xs qs-btn-ghost qs-transfer-task-cancel", [
      task.cancelRequested ? "取消中…" : "取消任务",
    ]);
    cancel.type = "button";
    cancel.disabled = task.cancelRequested;
    cancel.addEventListener("click", () => void this.cancel(task.taskId));

    const head = el("div", "qs-transfer-task-head", [
      el("span", "qs-transfer-task-icon", [
        icon(task.direction === "upload" ? "i-upload" : "i-download"),
      ]),
      el("span", "qs-transfer-task-title", [
        task.direction === "upload" ? "上传" : "下载",
      ]),
      el("span", "qs-transfer-task-count", [
        `${completed}/${total} · ${percent}%`,
      ]),
      el("span", "qs-transfer-task-size", [
        `${formatBytes(taskTransferred(task))} / ${formatBytes(task.totalBytes)}`,
      ]),
      ...(active ? [cancel] : []),
    ]);

    const speed = taskSpeed(task);
    const meta = el("div", "qs-transfer-task-meta", [
      progressBar(percent, "qs-transfer-task-progress"),
      el("span", `qs-transfer-task-status is-${task.status}`, [
        TASK_STATUS_LABEL[task.status],
      ]),
      ...(speed > 0
        ? [el("span", "qs-transfer-task-speed", [formatSpeed(speed)])]
        : []),
    ]);

    const taskNode = el("div", `qs-transfer-task is-${task.status}`, [
      head,
      meta,
    ]);

    if (task.message) {
      taskNode.append(
        el("div", "qs-transfer-task-error", [task.message]),
      );
    }
    if (task.result) {
      taskNode.append(
        el("div", "qs-transfer-task-result", [
          `完成 ${task.result.files} · 跳过 ${task.result.skipped} · 失败 ${task.result.failed}`,
        ]),
      );
    }

    if (task.files.length > 0) {
      taskNode.append(
        el(
          "div",
          "qs-transfer-files",
          task.files.map((file) => this.renderFile(task, file)),
        ),
      );
    }

    return taskNode;
  }

  private renderFile(task: TransferTask, file: TransferFile): HTMLElement {
    const active = file.status === "pending" || file.status === "running";
    // Preflight skips and queued-file cancels carry no size/path. Do not
    // pretend they were zero-byte transfers; hide the numeric cells instead.
    const hasSize = file.size > 0 || file.transferred > 0;
    const percent = hasSize ? filePercent(file) : 0;
    const location = file.target || file.source;

    const cancel = el("button", "qs-transfer-file-cancel qs-icon-btn", [
      icon("i-x"),
    ]);
    cancel.type = "button";
    cancel.disabled = file.cancelRequested;
    cancel.title = file.cancelRequested ? "正在取消" : `取消 ${file.name}`;
    cancel.setAttribute(
      "aria-label",
      file.cancelRequested ? `${file.name} 正在取消` : `取消 ${file.name}`,
    );
    cancel.addEventListener("click", () =>
      void this.cancel(task.taskId, file.fileId),
    );

    const detail =
      file.cancelRequested && active
        ? "取消中…"
        : active
          ? hasSize
            ? [
                `${percent}%`,
                `${formatBytes(file.transferred)} / ${formatBytes(file.size)}`,
                ...(file.bytesPerSecond > 0
                  ? [formatSpeed(file.bytesPerSecond)]
                  : []),
              ].join(" · ")
            : (file.reason ?? file.message ?? FILE_STATUS_LABEL[file.status])
          : (file.reason ??
            file.message ??
            location ??
            FILE_STATUS_LABEL[file.status]);

    const row = el("div", `qs-transfer-file is-${file.status}`, [
      el("span", "qs-transfer-file-icon", [icon("i-file")]),
      el("div", "qs-transfer-file-main", [
        el("span", "qs-transfer-file-name", [file.name]),
        el("span", "qs-transfer-file-detail", [detail]),
      ]),
      el("span", `qs-transfer-file-status is-${file.status}`, [
        FILE_STATUS_LABEL[file.status],
      ]),
      active ? cancel : el("span", "qs-transfer-file-action"),
    ]);
    row.title = location || file.name;
    return row;
  }
}

/**
 * Single conflict/warning summary dialog for a preflight plan.
 *
 * Upload conflicts are never filtered client-side: the backend skips those
 * files, so confirming uploads everything else in one task. Resolves false when
 * the user cancels (the caller must discard the plan).
 */
export function confirmTransferSummary(
  summary: TransferPlanSummary,
  returnFocus?: DialogFocusTarget,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const settle = (value: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(value);
    };

    const body = el("div", "qs-transfer-summary");
    if (summary.conflicts.length > 0) {
      body.append(
        el("div", "qs-transfer-summary-title", [
          summary.direction === "download"
            ? `${summary.conflicts.length} 个本地冲突将被跳过`
            : `${summary.conflicts.length} 个同名文件将被跳过`,
        ]),
        el(
          "div",
          "qs-transfer-conflict-list",
          summary.conflicts.map((path) =>
            el("div", "qs-transfer-conflict-item", [
              icon("i-file"),
              el("span", "qs-transfer-conflict-path", [path]),
            ]),
          ),
        ),
      );
    }
    if (summary.warnings.length > 0) {
      body.append(
        el("div", "qs-transfer-summary-title", ["提示"]),
        el(
          "div",
          "qs-transfer-warning-list",
          summary.warnings.map((warning) =>
            el("div", "qs-transfer-warning-item", [warning]),
          ),
        ),
      );
    }
    body.append(
      el("div", "qs-transfer-summary-note", [
        `共 ${summary.totalFiles} 个文件 · ${formatBytes(summary.totalBytes)}`,
      ]),
    );

    const cancelButton = el("button", "qs-btn qs-btn-secondary", ["取消"]);
    cancelButton.type = "button";
    const confirmButton = el("button", "qs-btn qs-btn-primary qs-transfer-confirm", [
      summary.direction === "upload" ? "跳过冲突并上传" : "跳过冲突并下载",
    ]);
    confirmButton.type = "button";

    const footer = el("div", "qs-dialog-foot qs-transfer-summary-foot", [
      cancelButton,
      confirmButton,
    ]);

    const dialog = openDialog({
      title: summary.direction === "upload" ? "上传冲突" : "下载冲突",
      description: "开始前统一检查同名文件，确认后只跳过冲突项。",
      iconId: "i-alert-triangle",
      body,
      footer,
      initialFocus: cancelButton,
      returnFocus,
      onClose: () => settle(false),
    });

    cancelButton.addEventListener("click", () => {
      settle(false);
      dialog.close();
    });
    confirmButton.addEventListener("click", () => {
      settle(true);
      dialog.close();
    });
  });
}
