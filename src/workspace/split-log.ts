/**
 * Split log pane: a read-only view of a remote file streamed by `tail -F`.
 *
 * The pane owns one tail subscription at a time. Incoming lines are batched by
 * the backend; this component caps the DOM at 500 lines and buffers new lines
 * while paused (also capped, keeping the newest). Pausing never stops the tail
 * itself, so resuming shows the missed window without a round trip.
 *
 * Terminal disconnects stop the tail and keep the path; the workspace calls
 * `setConnection` again after reconnecting so the same file resumes.
 */

import { el, icon } from "../lib/dom";
import { toIpcError } from "../ipc/errors";
import type { TailEvent } from "../ipc/types";
import type { AppApi } from "../ipc/commands";

export type SplitDirection = "vertical" | "horizontal";

export type TailApi = Pick<AppApi, "startLogTail" | "stopLogTail">;

export interface SplitLogPaneOptions {
  api: TailApi;
  onClose(): void;
  onError?(message: string): void;
}

const MAX_LINES = 500;
const BOTTOM_THRESHOLD = 24;

function basename(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

export class SplitLogPane {
  readonly element: HTMLElement;

  private readonly api: TailApi;
  private readonly onClose: () => void;
  private readonly onError?: (message: string) => void;

  private readonly status: HTMLElement;
  private readonly title: HTMLElement;
  private readonly pauseButton: HTMLButtonElement;
  private readonly body: HTMLElement;
  private readonly empty: HTMLElement;
  private readonly footer: HTMLElement;
  private readonly footerIcon: SVGSVGElement;
  private readonly footerMessage: HTMLElement;
  private readonly retryButton: HTMLButtonElement;

  private readonly lineElements: HTMLElement[] = [];
  private readonly pendingLines: string[] = [];

  private generation = 0;
  private tailId: string | null = null;
  private terminalId: string | null = null;
  private path: string | null = null;
  private connected = false;
  private paused = false;
  private visible = true;
  private followTail = true;
  private hiddenScrollTop = 0;
  private errorMessage: string | null = null;
  private closedReason: string | null = null;
  private disposed = false;

  constructor(options: SplitLogPaneOptions) {
    this.api = options.api;
    this.onClose = options.onClose;
    this.onError = options.onError;

    this.status = el("span", "qs-split-log-status", ["LIVE"]);
    this.title = el("span", "qs-split-log-title", ["日志"]);
    this.title.title = "日志";

    this.pauseButton = el("button", "qs-icon-btn sm qs-split-log-pause", [
      icon("i-pause"),
    ]);
    this.pauseButton.type = "button";
    this.pauseButton.setAttribute("aria-label", "暂停日志");
    this.pauseButton.addEventListener("click", () => this.togglePause());

    const clearButton = el("button", "qs-icon-btn sm qs-split-log-clear", [
      icon("i-trash"),
    ]);
    clearButton.type = "button";
    clearButton.setAttribute("aria-label", "清空日志");
    clearButton.addEventListener("click", () => this.clear());

    const closeButton = el("button", "qs-icon-btn sm qs-split-log-close", [
      icon("i-x"),
    ]);
    closeButton.type = "button";
    closeButton.setAttribute("aria-label", "关闭分屏");
    closeButton.addEventListener("click", () => this.close());

    const header = el("header", "qs-split-log-header", [
      this.status,
      this.title,
      el("span", "qs-split-log-spacer"),
      this.pauseButton,
      clearButton,
      closeButton,
    ]);

    this.empty = el("div", "qs-split-log-empty", ["等待日志输出…"]);
    this.body = el("div", "qs-split-log-body", [this.empty]);
    this.body.tabIndex = 0;
    this.body.setAttribute("role", "log");
    this.body.setAttribute("aria-live", "off");
    this.body.addEventListener("scroll", () => {
      if (this.visible) {
        this.followTail = this.isAtBottom();
      }
    });

    this.footerMessage = el("span", "qs-split-log-message");
    this.footerIcon = icon(
      "i-alert-circle",
      "qs-icon qs-split-log-footer-icon",
    );
    this.retryButton = el("button", "qs-btn qs-btn-secondary qs-split-log-retry", [
      icon("i-refresh"),
      "重试",
    ]);
    this.retryButton.type = "button";
    this.retryButton.addEventListener("click", () => this.retry());
    this.footer = el("footer", "qs-split-log-footer", [
      this.footerIcon,
      this.footerMessage,
      this.retryButton,
    ]);
    this.footer.hidden = true;

    this.element = el("section", "qs-split-log is-vertical", [
      header,
      this.body,
      this.footer,
    ]);
    this.element.setAttribute("aria-label", "远程日志");

    this.render();
  }

  /** Starts (or restarts) the tail for `path` on the given terminal. */
  async start(terminalId: string, path: string): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.generation += 1;
    const generation = this.generation;
    this.stopTail(generation);

    this.terminalId = terminalId;
    this.connected = true;
    this.path = path;
    this.errorMessage = null;
    this.closedReason = null;
    this.paused = false;
    this.pendingLines.length = 0;
    this.title.textContent = basename(path);
    this.title.title = path;
    this.render();

    try {
      const tailId = await this.api.startLogTail(terminalId, path, (event) =>
        this.handleEvent(generation, event),
      );
      if (this.disposed || generation !== this.generation) {
        void this.api.stopLogTail(tailId).catch(() => undefined);
        return;
      }
      this.tailId = tailId;
      this.render();
    } catch (error) {
      if (this.disposed || generation !== this.generation) {
        return;
      }
      const message = toIpcError(error).message;
      this.errorMessage = message;
      this.render();
      this.onError?.(message);
      // Let WorkspaceView remove a split that never started.
      throw error;
    }
  }

  /** Switches the split axis without restarting the tail. */
  setDirection(direction: SplitDirection): void {
    this.element.classList.toggle("is-vertical", direction === "vertical");
    this.element.classList.toggle("is-horizontal", direction === "horizontal");
  }

  /**
   * Mirrors the workspace pane's visibility. Hidden panes measure 0×0, so
   * auto-scroll is deferred until the pane is shown again; a reader who had
   * scrolled up keeps their previous position.
   */
  setActive(visible: boolean): void {
    const becameVisible = visible && !this.visible;
    const becameHidden = !visible && this.visible;
    this.visible = visible;

    if (becameHidden) {
      this.hiddenScrollTop = this.body.scrollTop;
      return;
    }
    if (!becameVisible) {
      return;
    }
    this.body.scrollTop = this.followTail
      ? this.body.scrollHeight
      : this.hiddenScrollTop;
  }

  /**
   * Mirrors the owning tab's connection. A disconnect stops the tail; a later
   * connect with a new terminal id restarts the same path automatically.
   */
  setConnection(terminalId: string | null, connected: boolean): void {
    if (!connected || terminalId === null) {
      if (this.connected || this.tailId !== null) {
        this.generation += 1;
        this.stopTail(this.generation);
      }
      this.connected = false;
      this.terminalId = null;
      this.closedReason = null;
      this.render();
      return;
    }

    if (this.connected && this.terminalId === terminalId && this.tailId !== null) {
      return;
    }

    const shouldRestart =
      this.path !== null && (!this.connected || this.terminalId !== terminalId);
    this.connected = true;
    this.terminalId = terminalId;
    if (shouldRestart) {
      void this.start(terminalId, this.path!).catch(() => undefined);
    } else {
      this.render();
    }
  }

  /** Stops the tail and asks the workspace to remove the pane. */
  close(): void {
    this.generation += 1;
    this.stopTail(this.generation);
    this.connected = false;
    this.onClose();
  }

  /** Stops the tail and removes the element without notifying the workspace. */
  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.generation += 1;
    this.stopTail(this.generation);
    this.element.remove();
  }

  private handleEvent(generation: number, event: TailEvent): void {
    if (this.disposed || generation !== this.generation) {
      return;
    }
    switch (event.type) {
      case "lines":
        this.receiveLines(event.payload.lines);
        break;
      case "error":
        this.errorMessage = event.payload.message;
        this.render();
        break;
      case "closed":
        this.tailId = null;
        this.closedReason = event.payload.reason ?? "日志流已结束";
        this.render();
        break;
    }
  }

  private receiveLines(lines: string[]): void {
    if (lines.length === 0) {
      return;
    }
    if (this.paused) {
      this.pendingLines.push(...lines);
      if (this.pendingLines.length > MAX_LINES) {
        this.pendingLines.splice(0, this.pendingLines.length - MAX_LINES);
      }
      return;
    }
    this.appendLines(lines);
  }

  private appendLines(lines: string[]): void {
    if (this.visible) {
      this.followTail = this.isAtBottom();
    }
    const fragment = document.createDocumentFragment();
    for (const text of lines) {
      const line = el("div", "qs-split-log-line", [text]);
      this.lineElements.push(line);
      fragment.append(line);
    }
    this.body.append(fragment);
    this.trimLines();
    this.empty.hidden = this.lineElements.length > 0;
    if (this.followTail) {
      this.body.scrollTop = this.body.scrollHeight;
    }
  }

  private isAtBottom(): boolean {
    return (
      this.body.scrollHeight - this.body.scrollTop - this.body.clientHeight <
      BOTTOM_THRESHOLD
    );
  }

  private trimLines(): void {
    while (this.lineElements.length > MAX_LINES) {
      this.lineElements.shift()?.remove();
    }
  }

  private togglePause(): void {
    this.paused = !this.paused;
    if (!this.paused && this.pendingLines.length > 0) {
      const buffered = this.pendingLines.splice(0);
      this.appendLines(buffered);
    }
    this.render();
  }

  private clear(): void {
    this.pendingLines.length = 0;
    for (const line of this.lineElements.splice(0)) {
      line.remove();
    }
    this.followTail = true;
    this.empty.hidden = false;
    this.empty.textContent = "等待日志输出…";
  }

  private retry(): void {
    if (!this.connected || this.terminalId === null || this.path === null) {
      return;
    }
    void this.start(this.terminalId, this.path).catch(() => undefined);
  }

  private stopTail(generation: number): void {
    const tailId = this.tailId;
    this.tailId = null;
    if (tailId !== null) {
      void this.api.stopLogTail(tailId).catch(() => undefined);
    }
    if (generation === this.generation) {
      // Keep the pane's own status in sync even when no tail was running.
      this.render();
    }
  }

  private render(): void {
    let statusText = "LIVE";
    let statusClass = "is-live";
    if (!this.connected && this.path !== null) {
      statusText = "连接已断开";
      statusClass = "is-disconnected";
    } else if (this.errorMessage !== null) {
      statusText = "错误";
      statusClass = "is-error";
    } else if (this.closedReason !== null) {
      statusText = "已结束";
      statusClass = "is-closed";
    } else if (this.paused) {
      statusText = "已暂停";
      statusClass = "is-paused";
    }
    this.status.textContent = statusText;
    this.status.className = `qs-split-log-status ${statusClass}`;

    let message = "";
    if (!this.connected && this.path !== null) {
      message = "终端连接已断开，重新连接后自动恢复";
    } else if (this.errorMessage !== null) {
      message = this.errorMessage;
    } else if (this.closedReason !== null) {
      message = this.closedReason;
    } else if (this.paused) {
      message = "已暂停，继续后将补上缓冲的日志";
    }
    this.footerMessage.textContent = message;
    this.footer.hidden = message === "";
    this.footerIcon.classList.toggle(
      "is-hidden",
      this.connected &&
        this.errorMessage === null &&
        this.closedReason === null,
    );

    const canRetry =
      this.connected &&
      (this.closedReason !== null ||
        (this.errorMessage !== null && this.tailId === null));
    this.retryButton.hidden = !canRetry;

    this.pauseButton.replaceChildren(icon(this.paused ? "i-play" : "i-pause"));
    this.pauseButton.setAttribute(
      "aria-label",
      this.paused ? "继续日志" : "暂停日志",
    );
    this.element.classList.toggle("is-paused", this.paused);
    this.element.classList.toggle("is-error", this.errorMessage !== null);
  }
}
