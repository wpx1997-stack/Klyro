/**
 * Session log button and dialog.
 *
 * The button is enabled for a session tab. The dialog lists this session's
 * recorded files, controls recording for the active terminal, previews a file
 * and exports/deletes it.
 */

import { save } from "@tauri-apps/plugin-dialog";
import { confirmDialog } from "../components/confirm-dialog";
import { openDialog, type DialogHandle } from "../components/dialog";
import { toIpcError } from "../ipc/errors";
import type { SessionLogFile, SessionLogStatus } from "../ipc/types";
import { el, icon } from "../lib/dom";
import type { TabStatus } from "../workspace/store";
import type { SessionLogApi } from "./api";

export interface SessionLogTab {
  tabId: string;
  sessionId: string;
  title: string;
  status: TabStatus;
  terminalId: string | null;
}

export interface SessionLogTabs {
  activeTab(): SessionLogTab | null;
  subscribe(listener: () => void): () => void;
}

export interface SessionLogDialogOptions {
  api: SessionLogApi;
  tabs: SessionLogTabs;
  /** Override for tests; defaults to the Tauri save dialog. */
  pickExportPath?: (defaultName: string) => Promise<string | null>;
  /** Called after a successful start/pause so the tab can remember intent. */
  onLogIntent?: (tabId: string, recording: boolean) => void;
  onError?: (message: string) => void;
}

const IDLE_STATUS: SessionLogStatus = {
  state: "idle",
  fileName: null,
  message: null,
};

export class SessionLogDialog {
  readonly button: HTMLButtonElement;

  private readonly options: SessionLogDialogOptions;
  private readonly unsubscribeTabs: () => void;
  private dialog: DialogHandle | null = null;
  private tab: SessionLogTab | null = null;
  private status: SessionLogStatus = IDLE_STATUS;
  private files: SessionLogFile[] = [];
  private selected: string | null = null;
  private pending = false;

  private statusText!: HTMLElement;
  private statusDot!: HTMLElement;
  private statusMessage!: HTMLElement;
  private toggleButton!: HTMLButtonElement;
  private refreshButton!: HTMLButtonElement;
  private list!: HTMLElement;
  private preview!: HTMLElement;
  private previewNotice!: HTMLElement;
  private exportButton!: HTMLButtonElement;
  private deleteButton!: HTMLButtonElement;

  constructor(options: SessionLogDialogOptions) {
    this.options = options;
    this.button = el("button", "qs-icon-btn qs-topbar-session-log", [
      icon("i-log"),
    ]);
    this.button.type = "button";
    this.button.title = "会话日志";
    this.button.setAttribute("aria-label", "会话日志");
    this.button.addEventListener("click", () => this.open());

    this.syncButton();
    this.unsubscribeTabs = options.tabs.subscribe(() => this.onTabsChanged());
  }

  dispose(): void {
    this.unsubscribeTabs();
    this.dialog?.close();
    this.dialog = null;
    this.button.remove();
  }

  open(): void {
    if (this.dialog) {
      return;
    }
    const tab = this.options.tabs.activeTab();
    if (!tab) {
      return;
    }
    this.tab = tab;
    this.status = IDLE_STATUS;
    this.files = [];
    this.selected = null;
    this.build(tab);
    void this.refresh();
  }

  private syncButton(): void {
    const active = this.options.tabs.activeTab();
    this.button.disabled = active === null;
    const label = active ? `会话日志 · ${active.title}` : "会话日志";
    this.button.title = label;
    this.button.setAttribute("aria-label", label);
  }

  private onTabsChanged(): void {
    this.syncButton();
    if (!this.dialog || !this.tab) {
      return;
    }
    const active = this.options.tabs.activeTab();
    if (!active || active.tabId !== this.tab.tabId) {
      this.dialog.close();
      return;
    }
    const changed =
      active.terminalId !== this.tab.terminalId ||
      active.status !== this.tab.status;
    this.tab = active;
    if (changed) {
      void this.refresh();
    }
  }

  private currentTab(): SessionLogTab | null {
    const active = this.options.tabs.activeTab();
    return this.dialog && active && active.tabId === this.tab?.tabId
      ? active
      : null;
  }

  private build(tab: SessionLogTab): void {
    this.statusDot = el("span", "qs-session-log-dot");
    this.statusText = el("span", "qs-session-log-state");
    this.statusMessage = el("span", "qs-session-log-message");
    this.statusMessage.hidden = true;

    this.toggleButton = el("button", "qs-btn qs-btn-secondary qs-session-log-toggle");
    this.toggleButton.type = "button";
    this.toggleButton.addEventListener("click", () => {
      void this.toggleRecording();
    });

    this.refreshButton = el("button", "qs-icon-btn qs-session-log-refresh", [
      icon("i-refresh"),
    ]);
    this.refreshButton.type = "button";
    this.refreshButton.title = "刷新";
    this.refreshButton.setAttribute("aria-label", "刷新");
    this.refreshButton.addEventListener("click", () => {
      void this.refresh();
    });

    const statusRow = el("div", "qs-session-log-status", [
      this.statusDot,
      this.statusText,
      this.statusMessage,
      this.toggleButton,
      this.refreshButton,
    ]);

    const warning = el("div", "qs-session-log-warning", [
      icon("i-info"),
      el("span", undefined, ["日志可能包含敏感信息，仅保存在本机。"]),
    ]);

    this.list = el("div", "qs-session-log-list");
    this.preview = el("pre", "qs-session-log-preview");
    this.previewNotice = el("div", "qs-session-log-notice");
    this.previewNotice.hidden = true;
    const previewPane = el("div", "qs-session-log-preview-pane", [
      this.previewNotice,
      this.preview,
    ]);
    const panes = el("div", "qs-session-log-body", [this.list, previewPane]);
    const body = el("div", "qs-session-log", [statusRow, warning, panes]);

    const folderButton = el(
      "button",
      "qs-btn qs-btn-secondary qs-session-log-folder",
      ["打开文件夹"],
    );
    folderButton.type = "button";
    folderButton.addEventListener("click", () => {
      void this.openFolder();
    });

    this.exportButton = el(
      "button",
      "qs-btn qs-btn-secondary qs-session-log-export",
      ["导出"],
    );
    this.exportButton.type = "button";
    this.exportButton.addEventListener("click", () => {
      void this.exportSelected();
    });

    this.deleteButton = el(
      "button",
      "qs-btn qs-btn-danger qs-session-log-delete",
      ["删除"],
    );
    this.deleteButton.type = "button";
    this.deleteButton.addEventListener("click", () => {
      void this.deleteSelected();
    });

    const closeButton = el("button", "qs-btn qs-btn-primary qs-session-log-close", [
      "关闭",
    ]);
    closeButton.type = "button";
    closeButton.addEventListener("click", () => this.dialog?.close());

    const footer = el("div", "qs-dialog-foot qs-session-log-foot", [
      folderButton,
      this.exportButton,
      this.deleteButton,
      closeButton,
    ]);

    this.dialog = openDialog({
      title: `会话日志 · ${tab.title}`,
      iconId: "i-log",
      wide: true,
      body,
      footer,
      initialFocus: this.refreshButton,
      returnFocus: this.button,
      onClose: () => {
        this.dialog = null;
        this.tab = null;
        this.selected = null;
        this.files = [];
      },
    });
    this.renderStatus();
    this.renderFiles();
    this.renderPreviewEmpty();
  }

  private async refresh(): Promise<void> {
    const tab = this.currentTab();
    if (!tab || !this.dialog) {
      return;
    }
    this.tab = tab;
    try {
      const [status, files] = await Promise.all([
        tab.terminalId
          ? this.options.api.sessionLogStatus(tab.terminalId)
          : Promise.resolve(IDLE_STATUS),
        this.options.api.listSessionLogs(tab.sessionId),
      ]);
      if (!this.dialog || this.tab?.tabId !== tab.tabId) {
        return;
      }
      this.status = status;
      this.files = files;
      if (this.selected && !files.some((file) => file.name === this.selected)) {
        this.selected = null;
      }
      if (!this.selected && files.length > 0) {
        this.selected = files[0].name;
      }
      this.renderStatus();
      this.renderFiles();
      if (this.selected) {
        await this.loadPreview(this.selected);
      } else {
        this.renderPreviewEmpty();
      }
    } catch (error) {
      this.options.onError?.(toIpcError(error).message);
    }
  }

  private async loadFiles(): Promise<void> {
    const tab = this.currentTab();
    if (!tab || !this.dialog) {
      return;
    }
    this.tab = tab;
    try {
      const files = await this.options.api.listSessionLogs(tab.sessionId);
      if (!this.dialog || this.tab?.tabId !== tab.tabId) {
        return;
      }
      this.files = files;
      if (this.selected && !files.some((file) => file.name === this.selected)) {
        this.selected = null;
      }
      if (!this.selected && files.length > 0) {
        this.selected = files[0].name;
      }
      this.renderFiles();
      if (this.selected) {
        await this.loadPreview(this.selected);
      } else {
        this.renderPreviewEmpty();
      }
    } catch (error) {
      this.options.onError?.(toIpcError(error).message);
    }
  }

  private async toggleRecording(): Promise<void> {
    const tab = this.currentTab();
    if (!tab || !tab.terminalId || this.pending) {
      return;
    }
    if (tab.status !== "connected") {
      return;
    }
    this.pending = true;
    this.renderStatus();
    try {
      const next =
        this.status.state === "recording"
          ? await this.options.api.pauseSessionLog(tab.terminalId)
          : await this.options.api.startSessionLog(
              tab.terminalId,
              tab.sessionId,
            );
      // Persist the intent before any dialog-liveness guard: the pause may
      // finish after the user switched tabs, and a later reconnect must not
      // silently resume recording.
      this.options.onLogIntent?.(tab.tabId, next.state === "recording");
      const current = this.currentTab();
      if (!current) {
        return;
      }
      if (current.terminalId !== tab.terminalId) {
        await this.refresh();
        return;
      }
      this.status = next;
      await this.loadFiles();
    } catch (error) {
      this.options.onError?.(toIpcError(error).message);
      try {
        this.status = tab.terminalId
          ? await this.options.api.sessionLogStatus(tab.terminalId)
          : this.status;
      } catch {
        // Keep the previous status; the toast already reported the failure.
      }
    } finally {
      this.pending = false;
      if (this.dialog) {
        this.renderStatus();
      }
    }
  }

  private renderStatus(): void {
    if (!this.dialog || !this.tab) {
      return;
    }
    const connected =
      this.tab.status === "connected" && this.tab.terminalId !== null;
    this.statusDot.className = "qs-session-log-dot";
    if (!connected) {
      this.statusText.textContent = "未连接";
    } else {
      this.statusDot.classList.add(`is-${this.status.state}`);
      this.statusText.textContent = stateLabel(this.status.state);
    }
    this.statusMessage.textContent = this.status.message ?? "";
    this.statusMessage.hidden = !this.status.message;

    const labels: Record<SessionLogStatus["state"], string> = {
      idle: "开始记录",
      recording: "暂停记录",
      paused: "继续记录",
      failed: "重试",
    };
    this.toggleButton.textContent = labels[this.status.state];
    this.toggleButton.disabled = !connected || this.pending;

    const file = this.selectedFile();
    this.exportButton.disabled = file === null;
    this.deleteButton.disabled = file === null || file.active;
  }

  private renderFiles(): void {
    this.list.replaceChildren();
    if (this.files.length === 0) {
      this.list.append(el("div", "qs-session-log-empty", ["还没有会话日志"]));
      this.renderStatus();
      return;
    }
    for (const file of this.files) {
      const row = el("button", "qs-session-log-file");
      row.type = "button";
      row.title = file.name;
      row.classList.toggle("is-active", file.name === this.selected);
      row.append(
        el("span", "qs-session-log-time", [formatDate(file.modifiedAt)]),
        el("span", "qs-session-log-size", [formatSize(file.size)]),
      );
      if (file.active) {
        row.append(el("span", "qs-session-log-active", ["记录中"]));
      }
      if (file.truncated) {
        row.append(el("span", "qs-session-log-truncated", ["已截断"]));
      }
      row.addEventListener("click", () => {
        void this.selectFile(file.name);
      });
      this.list.append(row);
    }
    this.renderStatus();
  }

  private async selectFile(name: string): Promise<void> {
    this.selected = name;
    this.renderFiles();
    await this.loadPreview(name);
  }

  private async loadPreview(name: string): Promise<void> {
    const tab = this.currentTab();
    if (!tab || !this.dialog) {
      return;
    }
    try {
      const content = await this.options.api.readSessionLog(tab.sessionId, name);
      if (!this.dialog || this.selected !== name) {
        return;
      }
      this.preview.textContent = content.content || "（空日志）";
      this.previewNotice.textContent = content.truncated
        ? "日志较大，仅显示末尾部分。"
        : "";
      this.previewNotice.hidden = !content.truncated;
    } catch (error) {
      this.options.onError?.(toIpcError(error).message);
    }
  }

  private renderPreviewEmpty(): void {
    this.preview.textContent = "选择左侧日志查看内容。";
    this.previewNotice.hidden = true;
  }

  private selectedFile(): SessionLogFile | null {
    return this.files.find((file) => file.name === this.selected) ?? null;
  }

  private async exportSelected(): Promise<void> {
    const tab = this.currentTab();
    const file = this.selectedFile();
    if (!tab || !file) {
      return;
    }
    const defaultName = `${safeFileName(tab.title)}-${file.name}`;
    try {
      const target = await (this.options.pickExportPath ?? pickSavePath)(
        defaultName,
      );
      if (!target) {
        return;
      }
      await this.options.api.exportSessionLog(tab.sessionId, file.name, target);
    } catch (error) {
      this.options.onError?.(toIpcError(error).message);
    }
  }

  private async deleteSelected(): Promise<void> {
    const tab = this.currentTab();
    const file = this.selectedFile();
    if (!tab || !file || file.active) {
      return;
    }
    const confirmed = await confirmDialog({
      title: "删除会话日志",
      message: `确定删除“${file.name}”吗？`,
      detail: "删除后无法恢复。",
      danger: true,
      confirmLabel: "删除",
    });
    if (!confirmed) {
      return;
    }
    try {
      await this.options.api.deleteSessionLog(tab.sessionId, file.name);
      this.selected = null;
      await this.loadFiles();
    } catch (error) {
      this.options.onError?.(toIpcError(error).message);
    }
  }

  private async openFolder(): Promise<void> {
    const tab = this.currentTab();
    if (!tab) {
      return;
    }
    try {
      await this.options.api.openSessionLogsFolder(tab.sessionId);
    } catch (error) {
      this.options.onError?.(toIpcError(error).message);
    }
  }
}

function stateLabel(state: SessionLogStatus["state"]): string {
  switch (state) {
    case "recording":
      return "记录中";
    case "paused":
      return "已暂停";
    case "failed":
      return "录制失败";
    default:
      return "未开始";
  }
}

function formatDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }
  return date.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatSize(size: number): string {
  if (size < 1024) {
    return `${size} B`;
  }
  if (size < 1024 * 1024) {
    return `${(size / 1024).toFixed(1)} KB`;
  }
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

function safeFileName(title: string): string {
  return title.replace(/[\\/:*?"<>|]/g, "_");
}

async function pickSavePath(defaultName: string): Promise<string | null> {
  const selected = await save({
    title: "导出会话日志",
    defaultPath: defaultName,
  });
  return selected ?? null;
}
