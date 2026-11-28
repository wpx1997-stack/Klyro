/**
 * Left-hand SFTP file browser mounted inside each workspace tab.
 *
 * The panel renders the current remote directory (breadcrumb, filter and a
 * single-selection list) and owns the browsing lifetime: `open` binds a fresh
 * terminal id, `rebind` swaps the SFTP session after a reconnect and `close`
 * releases it. It also hosts the upload entry points, drag/drop hit testing and
 * the per-tab transfer panel. `onOpenFile` is the editor extension point.
 */

import type { SftpApi, SftpFileOpsApi } from "../ipc/commands";
import { toIpcError } from "../ipc/errors";
import type { RemoteEntry, TransferPlanSummary } from "../ipc/types";
import { el, icon, showToast } from "../lib/dom";
import {
  startDownload,
  type SftpDownloadPicker,
} from "./download";
import { resolveDropTarget } from "./drop-target";
import {
  changePermissions,
  createEntry as createRemoteEntry,
  deleteEntry as deleteRemoteEntry,
  openFileOpsMenu,
  renameEntry as renameRemoteEntry,
} from "./file-ops";
import {
  SftpStore,
  visibleEntries,
  type SftpState,
} from "./store";
import type { SftpPlacement } from "./placement";
import { confirmTransferSummary } from "./transfer-panel";
import type { TransferStore } from "./transfer-store";
import { SFTP_ROW_HEIGHT, rowWindow } from "./virtual-window";
import type { SplitDirection } from "../workspace/split-log";

/** The browse API surface the panel needs (tests inject a small fake). */
export type SftpBrowseApi = Pick<
  SftpApi,
  "sftpList" | "sftpCanonicalize" | "sftpClose"
>;

/**
 * Browse commands plus the optional mutating file operations. Existing
 * browse-only tests can keep injecting the smaller fake; the context-menu
 * actions become unavailable when the operations are omitted.
 */
export type SftpPanelApi = SftpBrowseApi & Partial<SftpFileOpsApi>;

/** Native dialog picker; injected so panel tests never touch Tauri. */
export interface SftpUploadPicker {
  pickFiles(): Promise<string[] | null>;
  pickFolder(): Promise<string[] | null>;
}

export interface SftpPanelOptions {
  api: SftpPanelApi;
  /** Per-tab transfer queue; omitted in browse-only tests. */
  transfer?: TransferStore;
  /** Toolbar upload dialogs (main.ts wires the Tauri dialog plugin). */
  picker?: SftpUploadPicker;
  /** Toolbar download dialogs (Save-As / directory picker). */
  downloadPicker?: SftpDownloadPicker;
  /** Conflict/warning summary; defaults to the shared modal. */
  confirmUpload?: (summary: TransferPlanSummary) => Promise<boolean>;
  /** Download scale confirmation; defaults to the shared modal. */
  confirmDownloadScale?: (summary: TransferPlanSummary) => Promise<boolean>;
  /** Download conflict/warning summary; defaults to the shared modal. */
  confirmDownloadConflicts?: (summary: TransferPlanSummary) => Promise<boolean>;
  /** Reports upload/cancel failures (defaults to a toast). */
  onTransferError?: (message: string) => void;
  /** Reports create/rename/delete/chmod failures (defaults to a toast). */
  onOperationError?: (message: string) => void;
  /** Injected in tests; defaults to a new store bound to the same API. */
  store?: SftpStore;
  /**
   * Reads local file/folder paths from the OS clipboard for Ctrl+V upload.
   * Omitted in browse-only tests and on platforms without file-list support.
   */
  readClipboardFiles?: () => Promise<string[]>;
  /** Double-click on a regular file (Task 7/8 editor hook). */
  onOpenFile?: (entry: RemoteEntry) => void;
  /** Lets the workspace hide/restore the left column. */
  onCollapseChange?: (collapsed: boolean) => void;
  /** Switches the workspace between the left column and the bottom drawer. */
  onTogglePlacement?: () => void;
  /** Opens a read-only log split for a file row's context menu. */
  onOpenLogSplit?: (path: string, direction: SplitDirection) => void;
}

/** Returns the parent directory for the "up" action, or null at the root. */
export function parentPath(path: string | null): string | null {
  if (!path) {
    return null;
  }
  const trimmed = path.replace(/\/+$/, "");
  if (trimmed === "" || trimmed === "/") {
    return null;
  }
  const index = trimmed.lastIndexOf("/");
  return index <= 0 ? "/" : trimmed.slice(0, index);
}

/** Formats byte counts compactly (1024-based). */
export function formatSize(size: number): string {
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
  const digits = value >= 10 ? 0 : 1;
  return `${value.toFixed(digits)} ${units[unit]}`;
}

/** Renders permission bits as a three-digit octal string. */
export function formatPermissions(mode: number | null): string {
  if (mode === null || !Number.isFinite(mode)) {
    return "—";
  }
  return (mode & 0o777).toString(8).padStart(3, "0");
}

/** Renders a Unix timestamp as local `YYYY-MM-DD HH:mm`. */
export function formatModified(
  modified: number | null,
  compact = false,
): string {
  if (modified === null || !Number.isFinite(modified)) {
    return "—";
  }
  const date = new Date(modified * 1000);
  if (Number.isNaN(date.getTime())) {
    return "—";
  }
  const pad = (value: number): string => String(value).padStart(2, "0");
  if (compact) {
    const monthDay = `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    return date.getFullYear() === new Date().getFullYear()
      ? monthDay
      : `${pad(date.getFullYear() % 100)}-${monthDay}`;
  }
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(
    date.getDate(),
  )} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function entryIcon(entry: RemoteEntry): string {
  switch (entry.kind) {
    case "dir":
      return "i-folder";
    case "symlink":
      return "i-link";
    case "other":
      return "i-file";
    default:
      return "i-file-text";
  }
}

let panelSequence = 0;

function iconButton(iconId: string, label: string): HTMLButtonElement {
  const button = el("button", "qs-icon-btn qs-sftp-icon-btn", [icon(iconId)]);
  button.type = "button";
  button.setAttribute("aria-label", label);
  button.title = label;
  return button;
}

export class SftpPanel {
  readonly element: HTMLElement;
  readonly store: SftpStore;

  private readonly api: SftpBrowseApi;
  /** Present only when the injected API implements every mutating command. */
  private readonly fileOpsApi: SftpFileOpsApi | null;
  private readonly options: SftpPanelOptions;
  private readonly toolbar: HTMLElement;
  private readonly body: HTMLElement;
  private readonly breadcrumb: HTMLElement;
  private readonly filterInput: HTMLInputElement;
  private readonly warning: HTMLElement;
  private readonly list: HTMLElement;
  private readonly state: HTMLElement;
  private readonly disconnectBanner: HTMLElement;
  private readonly upButton: HTMLButtonElement;
  private readonly followButton: HTMLButtonElement;
  private readonly collapseButton: HTMLButtonElement;
  private readonly placementButton: HTMLButtonElement;
  private readonly downloadButton: HTMLButtonElement;
  private readonly unsubscribe: () => void;
  private readonly transfer: TransferStore | null;
  private readonly transferUnsubscribe: (() => void) | null;

  private readonly idBase: string;
  private terminalIdValue: string | null = null;
  /** Invalidates initial-path/canonicalize work after close/rebind. */
  private generation = 0;
  private collapsedValue = false;
  private placementValue: SftpPlacement = "left";
  /** Avoids rebuilding rows when only the selection changed. */
  private renderedRowKey = "";
  /** Path/filter/loading identity the current scroll position belongs to. */
  private scrollResetKey = "";
  /** Coalesces scroll-driven window renders into one animation frame. */
  private scrollFrame: number | null = null;
  private scrollFrameIsRaf = false;
  private readonly resizeObserver: ResizeObserver | null;
  /** Sorted+filtered listing reused across selection-only renders. */
  private visibleCache: {
    entries: ReadonlyArray<RemoteEntry>;
    filter: string;
    visible: RemoteEntry[];
  } | null = null;
  private dropRow: HTMLElement | null = null;
  /** Prevents a double-click from opening two native dialogs/plans. */
  private picking = false;
  /** Prevents a held Ctrl+V from starting duplicate upload tasks. */
  private pasting = false;
  /** Upload tasks whose completion already refreshed the tree. */
  private readonly refreshedUploads = new Set<string>();
  /** A finished upload arrived while a listing was in flight. */
  private pendingUploadRefresh = false;

  constructor(options: SftpPanelOptions) {
    this.options = options;
    this.api = options.api;
    const candidate = options.api;
    this.fileOpsApi =
      candidate.sftpMkdir &&
      candidate.sftpCreateFile &&
      candidate.sftpRename &&
      candidate.sftpRemove &&
      candidate.sftpChmod
        ? (candidate as SftpFileOpsApi)
        : null;
    this.store = options.store ?? new SftpStore(options.api);
    this.idBase = `qs-sftp-${++panelSequence}`;

    this.upButton = iconButton("i-arrow-up", "上一级");
    this.upButton.classList.add("qs-sftp-up");
    this.upButton.addEventListener("click", () => {
      const parent = parentPath(this.store.snapshot().path);
      if (parent) {
        void this.store.navigate(parent);
      }
    });

    const refreshButton = iconButton("i-refresh", "刷新");
    refreshButton.classList.add("qs-sftp-refresh");
    refreshButton.addEventListener("click", () => {
      void this.store.refresh();
    });

    this.followButton = el("button", "qs-btn qs-btn-xs qs-btn-ghost qs-sftp-follow", [
      icon("i-eye"),
      el("span", "qs-sftp-follow-label", ["跟随"]),
    ]);
    this.followButton.type = "button";
    this.followButton.title = "跟随终端目录（OSC 7 或 Linux /proc）";
    this.followButton.setAttribute(
      "aria-label",
      "跟随终端目录（OSC 7 或 Linux /proc）",
    );
    this.followButton.addEventListener("click", () => {
      this.store.setFollow(!this.store.snapshot().follow);
    });

    this.collapseButton = iconButton("i-panel-left", "折叠文件树");
    this.collapseButton.classList.add("qs-sftp-collapse");
    this.collapseButton.addEventListener("click", () => {
      this.setCollapsed(!this.collapsedValue);
    });

    this.placementButton = iconButton("i-panel-bottom", "文件区移至下方");
    this.placementButton.classList.add("qs-sftp-placement");
    this.placementButton.addEventListener("click", () => {
      this.options.onTogglePlacement?.();
    });

    this.transfer = options.transfer ?? null;

    const toolbar: Array<Node> = [
      this.upButton,
      refreshButton,
      this.followButton,
      el("div", "qs-sftp-toolbar-spacer"),
    ];
    const actions = el("div", "qs-sftp-toolbar-actions");

    const uploadFile = iconButton("i-upload", "上传文件");
    uploadFile.classList.add("qs-sftp-upload-file");
    uploadFile.disabled = !this.transfer || !options.picker;
    uploadFile.addEventListener("click", () => void this.pickAndUpload("files"));
    actions.append(uploadFile);

    const uploadFolder = iconButton("i-folder-plus", "上传文件夹");
    uploadFolder.classList.add("qs-sftp-upload-folder");
    uploadFolder.disabled = !this.transfer || !options.picker;
    uploadFolder.addEventListener("click", () =>
      void this.pickAndUpload("folder"),
    );
    actions.append(uploadFolder);

    const download = iconButton("i-download", "下载");
    download.classList.add("qs-sftp-download");
    download.disabled = true;
    download.addEventListener("click", () => void this.downloadSelection());
    this.downloadButton = download;
    actions.append(download);

    actions.append(this.placementButton, this.collapseButton);
    toolbar.push(actions);
    this.toolbar = el("div", "qs-sftp-toolbar", toolbar);

    this.breadcrumb = el("nav", "qs-sftp-breadcrumb");
    this.breadcrumb.setAttribute("aria-label", "远端路径");

    this.filterInput = document.createElement("input");
    this.filterInput.type = "text";
    this.filterInput.className = "qs-input qs-sftp-filter-input";
    this.filterInput.placeholder = "过滤当前目录…";
    this.filterInput.setAttribute("aria-label", "过滤当前目录");
    this.filterInput.addEventListener("input", () => {
      this.store.setFilter(this.filterInput.value);
    });

    const filter = el("div", "qs-sftp-filter", [this.filterInput]);

    this.warning = el("div", "qs-sftp-warning");
    this.warning.setAttribute("role", "status");
    this.warning.hidden = true;

    this.list = el("div", "qs-sftp-list");
    this.list.setAttribute("role", "listbox");
    this.list.setAttribute("aria-label", "远端文件列表");
    this.list.tabIndex = 0;
    this.list.addEventListener("keydown", (event) =>
      this.handleListKeydown(event),
    );
    this.list.addEventListener("scroll", () => this.scheduleWindowRender());
    this.resizeObserver =
      typeof ResizeObserver === "function"
        ? new ResizeObserver(() => this.scheduleWindowRender())
        : null;
    this.resizeObserver?.observe(this.list);

    this.state = el("div", "qs-sftp-state");
    this.state.hidden = true;

    this.disconnectBanner = el("div", "qs-sftp-disconnected", [
      "连接已断开，文件树保留但操作需等待重连。",
    ]);
    this.disconnectBanner.hidden = true;
    this.disconnectBanner.setAttribute("role", "status");

    this.list.addEventListener("contextmenu", (event) =>
      this.handleContextMenu(event),
    );
    this.state.addEventListener("contextmenu", (event) =>
      this.handleContextMenu(event),
    );

    const bodyChildren: Node[] = [
      this.disconnectBanner,
      this.breadcrumb,
      filter,
      this.warning,
      this.list,
      this.state,
    ];

    this.body = el("div", "qs-sftp-body", bodyChildren);

    this.element = el("section", "qs-sftp is-placement-left", [
      this.toolbar,
      this.body,
    ]);
    this.element.setAttribute("aria-label", "SFTP 文件");
    this.element.addEventListener("keydown", (event) =>
      this.handlePanelKeydown(event),
    );

    this.unsubscribe = this.store.subscribe(() => {
      this.render();
      this.flushUploadRefresh();
    });
    this.transferUnsubscribe = this.transfer
      ? this.transfer.subscribe(() => this.refreshFinishedUploads())
      : null;
    this.render();
  }

  /** Per-tab transfer queue used by the topbar transfer popover. */
  get transferStore(): TransferStore | null {
    return this.transfer;
  }

  /** Current browsing terminal id, or null while unbound. */
  get terminalId(): string | null {
    return this.terminalIdValue;
  }

  get collapsed(): boolean {
    return this.collapsedValue;
  }

  /** Binds a terminal and loads `initialPath` (or the remote home). */
  async open(
    terminalId: string,
    initialPath: string | null = null,
  ): Promise<void> {
    const startedAt = performance.now();
    let firstRenderMeasured = false;
    const measureFirstRender = (): void => {
      if (firstRenderMeasured) {
        return;
      }
      firstRenderMeasured = true;
      try {
        performance.measure("qs:sftp:first-render", {
          start: startedAt,
          end: performance.now(),
        });
      } catch {
        // User Timing is unavailable in some embedded/test environments.
      }
    };

    const previous = this.terminalIdValue;
    if (previous && previous !== terminalId) {
      void this.api.sftpClose(previous).catch(() => undefined);
      // The backend cancels transfers for the old terminal when its session
      // closes; drop the stale rows so the new session starts clean.
      this.transfer?.reset();
    }

    const generation = ++this.generation;
    this.terminalIdValue = terminalId;
    this.pendingUploadRefresh = false;
    this.store.reset(terminalId);

    const explicit =
      initialPath && initialPath.trim() ? initialPath.trim() : null;
    if (explicit) {
      const loadToken = this.store.loadToken;
      const listed = await this.store.load(explicit);
      if (listed && generation === this.generation) {
        measureFirstRender();
      }
      if (listed || generation !== this.generation) {
        return;
      }
      // A newer user navigation already owns the panel; the failed default
      // path must not override it with a home fallback.
      if (this.store.loadToken !== loadToken + 1) {
        return;
      }
      // A saved defaultPath can disappear or be inaccessible; fall back to
      // the remote home instead of leaving the panel on an error screen.
    }

    const homeToken = this.store.loadToken;
    try {
      const path = await this.api.sftpCanonicalize(terminalId, ".");
      if (
        generation !== this.generation ||
        this.store.loadToken !== homeToken
      ) {
        return;
      }
      const listed = await this.store.load(path);
      if (listed && generation === this.generation) {
        measureFirstRender();
      }
    } catch (error) {
      if (
        generation !== this.generation ||
        this.store.loadToken !== homeToken
      ) {
        return;
      }
      this.store.setError(toIpcError(error).message);
    }
  }

  /**
   * Swaps to a new terminal id after a reconnect. The old SFTP session is
   * closed best-effort and the current path is re-listed; when that fails the
   * panel falls back to the remote home directory.
   */
  async rebind(terminalId: string): Promise<void> {
    if (this.terminalIdValue === terminalId) {
      return;
    }
    const generation = ++this.generation;
    const previous = this.terminalIdValue;
    this.terminalIdValue = terminalId;
    this.pendingUploadRefresh = false;
    this.store.setTerminalId(terminalId);
    this.store.setDisconnected(false);
    this.transfer?.reset();

    if (previous) {
      void this.api.sftpClose(previous).catch(() => undefined);
    }

    const path = this.store.snapshot().path;
    if (!path) {
      await this.open(terminalId, null);
      return;
    }

    const loadToken = this.store.loadToken;
    const listed = await this.store.load(path);
    if (listed || generation !== this.generation) {
      return;
    }
    // A newer user navigation already owns the panel; never replace it with a
    // home fallback triggered by the stale rebind listing.
    if (this.store.loadToken !== loadToken + 1) {
      return;
    }

    try {
      const homeToken = this.store.loadToken;
      const home = await this.api.sftpCanonicalize(terminalId, ".");
      if (
        generation !== this.generation ||
        this.store.loadToken !== homeToken
      ) {
        return;
      }
      await this.store.load(home);
    } catch (error) {
      if (generation !== this.generation) {
        return;
      }
      this.store.setError(toIpcError(error).message);
    }
  }

  /** Releases the browsing session and clears the panel. */
  close(terminalId: string | null = null): void {
    const target = terminalId ?? this.terminalIdValue;
    this.generation += 1;
    this.terminalIdValue = null;
    this.pendingUploadRefresh = false;
    if (target) {
      // Backend `sftp_close` cancels every transfer for this terminal; only the
      // frontend rows and panel visibility need clearing here.
      void this.api.sftpClose(target).catch(() => undefined);
    }
    this.store.reset();
    this.transfer?.reset();
    this.refreshedUploads.clear();
    this.clearDropHighlight();
  }

  setCollapsed(collapsed: boolean): void {
    const changed = this.collapsedValue !== collapsed;
    this.collapsedValue = collapsed;
    this.element.classList.toggle("is-collapsed", collapsed);
    this.body.hidden = collapsed;
    this.collapseButton.setAttribute(
      "aria-label",
      collapsed ? "展开文件树" : "折叠文件树",
    );
    this.collapseButton.setAttribute("aria-expanded", String(!collapsed));
    if (changed) {
      this.options.onCollapseChange?.(collapsed);
    }
  }

  /**
   * Applies the workspace placement. Only row density changes here: the panel
   * element moves in the DOM through CSS order, never by re-parenting, so the
   * listing, selection and transfer state survive a switch.
   */
  setPlacement(placement: SftpPlacement): void {
    const normalized: SftpPlacement =
      placement === "bottom" ? "bottom" : "left";
    if (
      this.placementValue === normalized &&
      this.element.classList.contains(`is-placement-${normalized}`)
    ) {
      return;
    }
    this.placementValue = normalized;
    this.element.classList.toggle("is-placement-left", normalized === "left");
    this.element.classList.toggle("is-placement-bottom", normalized === "bottom");
    const label =
      normalized === "bottom" ? "文件区移至左侧" : "文件区移至下方";
    this.placementButton.replaceChildren(
      icon(normalized === "bottom" ? "i-panel-left" : "i-panel-bottom"),
    );
    this.placementButton.title = label;
    this.placementButton.setAttribute("aria-label", label);
    this.renderedRowKey = "";
    this.render();
  }

  focusFilter(): void {
    this.filterInput.focus();
  }

  /**
   * Best-effort OSC 7 cwd navigation. The store ignores relative paths and a
   * disabled follow flag, and a failed listing keeps the current tree.
   */
  followCwd(cwd: string): void {
    void this.store.navigateFromTerminal(cwd);
  }

  /** Shows/clears the "连接已断开" marker while keeping the listing. */
  setDisconnected(disconnected: boolean): void {
    this.store.setDisconnected(disconnected);
  }

  /**
   * Uploads local paths into `targetDir` through the transfer store.
   *
   * The preflight summary is confirmed exactly once; declining discards the
   * backend plan. The tree refreshes when a task completes, not when it
   * starts, so the new entries are actually visible.
   */
  async uploadPaths(targetDir: string, paths: string[]): Promise<void> {
    const transfer = this.transfer;
    const terminalId = this.terminalIdValue;
    if (!transfer || paths.length === 0) {
      return;
    }
    if (!terminalId || !this.store.snapshot().path) {
      this.notifyUnavailable();
      return;
    }
    try {
      const confirm =
        this.options.confirmUpload ??
        ((summary: TransferPlanSummary) =>
          summary.conflicts.length > 0 || summary.warnings.length > 0
            ? confirmTransferSummary(summary, this.element)
            : true);
      await transfer.startUpload(terminalId, targetDir, paths, { confirm });
    } catch (error) {
      this.reportTransferError(toIpcError(error).message);
    }
  }

  /** Refreshes once per finished upload task that actually wrote files. */
  private refreshFinishedUploads(): void {
    const transfer = this.transfer;
    if (!transfer || !this.terminalIdValue) {
      return;
    }
    // A dropped connection must keep the stale listing visible; refreshing
    // would clear it through the dead SFTP session. Reconnect re-lists anyway.
    if (this.store.snapshot().disconnected) {
      return;
    }
    const finished = transfer.snapshot().tasks.filter(
      (task) =>
        task.direction === "upload" &&
        (task.status === "done" ||
          task.status === "cancelled" ||
          task.status === "failed") &&
        !this.refreshedUploads.has(task.taskId),
    );
    if (finished.length === 0) {
      return;
    }
    if (this.store.snapshot().loading) {
      // Do not lose the refresh when the completion lands mid-load.
      this.pendingUploadRefresh = true;
      return;
    }
    for (const task of finished) {
      this.refreshedUploads.add(task.taskId);
    }
    // Always refresh after a finished upload: folders (including empty ones)
    // can be created even when no file was transferred, and partial uploads
    // must appear after cancel/failure too.
    void this.store.refresh();
  }

  /** Runs a refresh deferred while a listing was in flight. */
  private flushUploadRefresh(): void {
    if (!this.pendingUploadRefresh) {
      return;
    }
    const state = this.store.snapshot();
    if (state.loading || state.disconnected) {
      return;
    }
    this.pendingUploadRefresh = false;
    for (const task of this.transfer?.snapshot().tasks ?? []) {
      if (
        task.direction === "upload" &&
        (task.status === "done" ||
          task.status === "cancelled" ||
          task.status === "failed")
      ) {
        this.refreshedUploads.add(task.taskId);
      }
    }
    void this.store.refresh();
  }

  /**
   * Ctrl/Cmd+V in the file panel uploads files copied in Explorer.
   * Text fields keep their native paste, and the terminal never sees this
   * handler, so shell text paste is untouched.
   */
  private handlePanelKeydown(event: KeyboardEvent): void {
    if (
      !(event.ctrlKey || event.metaKey) ||
      event.altKey ||
      event.shiftKey ||
      event.key.toLowerCase() !== "v"
    ) {
      return;
    }
    const target = event.target;
    if (
      target instanceof HTMLElement &&
      (target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.isContentEditable)
    ) {
      return;
    }
    if (!this.options.readClipboardFiles) {
      return;
    }
    event.preventDefault();
    void this.pasteClipboardUpload();
  }

  private async pasteClipboardUpload(): Promise<void> {
    if (this.pasting) {
      return;
    }
    const read = this.options.readClipboardFiles;
    const path = this.store.snapshot().path;
    if (!read || !this.terminalIdValue || !path) {
      return;
    }
    this.pasting = true;
    try {
      const paths = await read();
      if (paths.length > 0) {
        await this.uploadPaths(path, paths);
      }
    } catch (error) {
      this.reportTransferError(toIpcError(error).message);
    } finally {
      this.pasting = false;
    }
  }

  /**
   * Downloads the single selected file or directory.
   *
   * The target comes from the native dialogs: Save-As for files (intentional
   * overwrite) and a parent-directory picker for folders. Scale and conflict
   * confirmations live in `download.ts`; declining either discards the plan.
   */
  async downloadSelection(): Promise<void> {
    const entry = this.selectedEntry();
    if (entry) {
      await this.downloadEntry(entry);
    }
  }

  /** Native drag-drop entry: coordinates are logical/CSS pixels. */
  async dropAt(paths: string[], x: number, y: number): Promise<void> {
    this.clearDropHighlight();
    if (paths.length === 0) {
      return;
    }
    const currentPath = this.store.snapshot().path;
    if (!this.terminalIdValue || !currentPath) {
      this.notifyUnavailable();
      return;
    }
    const target = this.elementAt(x, y);
    const resolved = resolveDropTarget(target, this.dropTree(), currentPath);
    if (resolved.kind === "none" || !resolved.path) {
      return;
    }
    await this.uploadPaths(resolved.path, paths);
  }

  /** Highlights the row/blank area under an in-flight native drag. */
  dragOverAt(x: number, y: number): void {
    const currentPath = this.store.snapshot().path;
    if (!this.terminalIdValue || !currentPath) {
      this.clearDropHighlight();
      return;
    }
    const target = this.elementAt(x, y);
    const resolved = resolveDropTarget(target, this.dropTree(), currentPath);
    this.clearDropHighlight();
    if (resolved.kind === "none") {
      return;
    }
    const row =
      target instanceof Element
        ? target.closest<HTMLElement>(".qs-sftp-row")
        : null;
    if (resolved.kind === "directory" || resolved.kind === "file-parent") {
      if (row && this.dropTree().contains(row)) {
        row.classList.add("is-drop-target");
        this.dropRow = row;
      }
      return;
    }
    this.dropTree().classList.add("is-drop-target");
  }

  clearDropHighlight(): void {
    this.dropRow?.classList.remove("is-drop-target");
    this.dropRow = null;
    this.list.classList.remove("is-drop-target");
    this.state.classList.remove("is-drop-target");
  }

  dispose(): void {
    this.cancelWindowRender();
    this.resizeObserver?.disconnect();
    this.unsubscribe();
    this.transferUnsubscribe?.();
    this.element.remove();
  }

  // -------------------------------------------------------------------------
  // File operation context menus
  // -------------------------------------------------------------------------

  private handleContextMenu(event: MouseEvent): void {
    if (!this.store.snapshot().path) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const target = event.target instanceof Element ? event.target : null;
    const row = target?.closest<HTMLElement>(".qs-sftp-row") ?? null;
    if (row && this.list.contains(row)) {
      const entry = this.store
        .snapshot()
        .entries.find((item) => item.path === row.dataset.path);
      if (entry) {
        this.openRowMenu(entry, { x: event.clientX, y: event.clientY });
      }
      return;
    }
    this.openBlankMenu({ x: event.clientX, y: event.clientY });
  }

  private openRowMenu(
    entry: RemoteEntry,
    position: { x: number; y: number } | { anchor: HTMLElement },
  ): void {
    if (!this.terminalIdValue) {
      this.notifyUnavailable("操作");
      return;
    }
    this.store.select(entry.path);
    openFileOpsMenu({
      entry,
      canDownload: this.canDownloadEntry(entry),
      ...position,
      returnFocus: () => this.list,
      actions: {
        download: () => void this.downloadEntry(entry),
        rename: () => void this.renameSelected(entry),
        delete: () => void this.removeEntry(entry),
        permissions: () => void this.editPermissions(entry),
        newFile: () => undefined,
        newFolder: () => undefined,
        refresh: () => void this.store.refresh(),
        openLogSplit: this.options.onOpenLogSplit
          ? (direction) =>
              this.options.onOpenLogSplit?.(entry.path, direction)
          : undefined,
      },
    });
  }

  private openBlankMenu(
    position: { x: number; y: number } | { anchor: HTMLElement },
  ): void {
    const currentPath = this.store.snapshot().path;
    if (!currentPath) {
      return;
    }
    openFileOpsMenu({
      entry: null,
      canDownload: false,
      ...position,
      returnFocus: () => this.dropTree(),
      actions: {
        download: () => undefined,
        rename: () => undefined,
        delete: () => undefined,
        permissions: () => undefined,
        newFile: () => void this.createNewEntry("file"),
        newFolder: () => void this.createNewEntry("dir"),
        refresh: () => void this.store.refresh(),
      },
    });
  }

  private rowElement(path: string): HTMLElement | null {
    return (
      Array.from(
        this.list.querySelectorAll<HTMLElement>(".qs-sftp-row"),
      ).find((row) => row.dataset.path === path) ?? null
    );
  }

  // -------------------------------------------------------------------------
  // File operations
  // -------------------------------------------------------------------------

  private async downloadEntry(entry: RemoteEntry): Promise<void> {
    const transfer = this.transfer;
    const picker = this.options.downloadPicker;
    const terminalId = this.terminalIdValue;
    if (!transfer || !picker) {
      return;
    }
    if (!terminalId) {
      this.notifyUnavailable("下载");
      return;
    }
    if (entry.kind !== "file" && entry.kind !== "dir") {
      return;
    }
    if (this.picking) {
      return;
    }
    this.picking = true;
    try {
      await startDownload(entry, {
        terminalId,
        transfer,
        picker,
        returnFocus: this.downloadButton,
        confirmScale: this.options.confirmDownloadScale,
        confirmConflicts: this.options.confirmDownloadConflicts,
      });
    } catch (error) {
      this.reportTransferError(toIpcError(error).message);
    } finally {
      this.picking = false;
    }
  }

  private async createNewEntry(kind: "file" | "dir"): Promise<void> {
    const context = this.fileOperationContext(
      kind === "file" ? "新建文件" : "新建文件夹",
    );
    if (!context) {
      return;
    }
    try {
      const target = await createRemoteEntry(kind, {
        api: context.api,
        terminalId: context.terminalId,
        currentDir: context.currentDir,
        returnFocus: () => this.list,
      });
      if (target === null) {
        return;
      }
      await this.store.refresh();
      this.store.select(target);
    } catch (error) {
      this.reportOperationError(toIpcError(error).message);
    }
  }

  private async renameSelected(entry: RemoteEntry): Promise<void> {
    const context = this.fileOperationContext("重命名");
    if (!context) {
      return;
    }
    try {
      const target = await renameRemoteEntry(entry, {
        api: context.api,
        terminalId: context.terminalId,
        returnFocus: () => this.list,
      });
      if (target === null) {
        return;
      }
      await this.store.refresh();
      this.store.select(target);
    } catch (error) {
      this.reportOperationError(toIpcError(error).message);
    }
  }

  private async removeEntry(entry: RemoteEntry): Promise<void> {
    const context = this.fileOperationContext("删除");
    if (!context) {
      return;
    }
    try {
      const removed = await deleteRemoteEntry(entry, {
        api: context.api,
        terminalId: context.terminalId,
        returnFocus: () => this.list,
      });
      if (removed) {
        await this.store.refresh();
      }
    } catch (error) {
      this.reportOperationError(toIpcError(error).message);
    }
  }

  private async editPermissions(entry: RemoteEntry): Promise<void> {
    const context = this.fileOperationContext("修改权限");
    if (!context) {
      return;
    }
    try {
      const saved = await changePermissions(entry, {
        api: context.api,
        terminalId: context.terminalId,
        returnFocus: () => this.list,
        onError: (message) => this.reportOperationError(message),
      });
      if (saved) {
        await this.store.refresh();
      }
    } catch (failure) {
      this.reportOperationError(toIpcError(failure).message);
    }
  }

  private fileOperationContext(
    action: string,
  ): { api: SftpFileOpsApi; terminalId: string; currentDir: string } | null {
    const api = this.fileOpsApi;
    if (!api) {
      showToast("warning", "操作不可用", "当前版本未提供文件操作命令");
      return null;
    }
    const terminalId = this.terminalIdValue;
    const currentDir = this.store.snapshot().path;
    if (!terminalId || !currentDir) {
      showToast("warning", `无法${action}`, "请先连接会话并打开远端目录");
      return null;
    }
    return { api, terminalId, currentDir };
  }

  private canDownloadEntry(entry: RemoteEntry): boolean {
    return (
      Boolean(this.transfer) &&
      Boolean(this.options.downloadPicker) &&
      this.terminalIdValue !== null &&
      (entry.kind === "file" || entry.kind === "dir")
    );
  }

  private reportOperationError(message: string): void {
    if (this.options.onOperationError) {
      this.options.onOperationError(message);
      return;
    }
    showToast("error", "操作失败", message);
  }

  // -------------------------------------------------------------------------
  // Upload / transfer helpers
  // -------------------------------------------------------------------------

  private async pickAndUpload(kind: "files" | "folder"): Promise<void> {
    if (this.picking) {
      return;
    }
    const picker = this.options.picker;
    const targetDir = this.store.snapshot().path;
    if (!picker) {
      return;
    }
    if (!this.terminalIdValue || !targetDir) {
      this.notifyUnavailable();
      return;
    }
    this.picking = true;
    try {
      const paths =
        kind === "files" ? await picker.pickFiles() : await picker.pickFolder();
      if (paths && paths.length > 0) {
        await this.uploadPaths(targetDir, paths);
      }
    } catch (error) {
      this.reportTransferError(toIpcError(error).message);
    } finally {
      this.picking = false;
    }
  }

  private notifyUnavailable(action: "上传" | "下载" | "操作" = "上传"): void {
    showToast("warning", `无法${action}`, "请先连接会话");
  }

  /** The selected entry from the last loaded listing, if any. */
  private selectedEntry(): RemoteEntry | null {
    const state = this.store.snapshot();
    if (!state.selection) {
      return null;
    }
    return (
      state.entries.find((entry) => entry.path === state.selection) ?? null
    );
  }

  /** The selected regular file's remote path, or null for dirs/no selection. */
  selectedPath(): string | null {
    const entry = this.selectedEntry();
    return entry?.kind === "file" ? entry.path : null;
  }

  /** The remote directory currently shown in the list. */
  currentPath(): string | null {
    return this.store.snapshot().path;
  }

  /** The element used for blank-space hit testing (list or its empty state). */
  private dropTree(): HTMLElement {
    return this.list.hidden ? this.state : this.list;
  }

  private elementAt(x: number, y: number): Element | null {
    if (typeof document.elementFromPoint !== "function") {
      return null;
    }
    return document.elementFromPoint(x, y);
  }

  private reportTransferError(message: string): void {
    if (this.options.onTransferError) {
      this.options.onTransferError(message);
      return;
    }
    showToast("error", "传输失败", message);
  }

  // -------------------------------------------------------------------------
  // Rendering
  // -------------------------------------------------------------------------

  private render(): void {
    const state = this.store.snapshot();

    this.upButton.disabled = parentPath(state.path) === null;
    this.followButton.classList.toggle("is-active", state.follow);
    this.followButton.setAttribute("aria-pressed", String(state.follow));
    this.collapseButton.setAttribute(
      "aria-expanded",
      String(!this.collapsedValue),
    );

    const selected = this.selectedEntry();

    if (this.filterInput.value !== state.filter) {
      this.filterInput.value = state.filter;
    }

    this.renderBreadcrumb(state.path);

    this.warning.hidden = state.hiddenNonUtf8 <= 0;
    this.warning.textContent =
      state.hiddenNonUtf8 > 0
        ? `${state.hiddenNonUtf8} 个非 UTF-8 文件名已隐藏`
        : "";

    this.disconnectBanner.hidden = !state.disconnected;
    this.element.classList.toggle("is-disconnected", state.disconnected);
    this.downloadButton.disabled =
      state.disconnected ||
      selected === null ||
      !this.canDownloadEntry(selected);

    this.renderList(state);
  }

  private renderBreadcrumb(path: string | null): void {
    this.breadcrumb.replaceChildren();

    if (!path) {
      this.breadcrumb.append(
        el("span", "qs-sftp-crumb is-muted", ["未连接"]),
      );
      return;
    }

    const root = el("button", "qs-sftp-crumb qs-sftp-crumb-root", [
      icon("i-home"),
    ]);
    root.type = "button";
    root.title = "根目录";
    root.setAttribute("aria-label", "根目录");
    root.classList.toggle("is-current", path === "/");
    root.addEventListener("click", () => {
      if (path !== "/") {
        void this.store.navigate("/");
      }
    });
    this.breadcrumb.append(root);

    const segments = path.split("/").filter(Boolean);
    let current = "";
    for (const segment of segments) {
      current += `/${segment}`;
      this.breadcrumb.append(el("span", "qs-sftp-crumb-sep", ["/"]));
      const target = current;
      const button = el("button", "qs-sftp-crumb", [segment]);
      button.type = "button";
      const isCurrent = target === path;
      button.classList.toggle("is-current", isCurrent);
      button.setAttribute("aria-current", isCurrent ? "location" : "false");
      if (!isCurrent) {
        button.addEventListener("click", () => {
          void this.store.navigate(target);
        });
      }
      this.breadcrumb.append(button);
    }
  }

  private renderList(state: Readonly<SftpState>): void {
    const entries = this.visibleFor(state);
    this.resetRowScroll(state);

    if (state.loading) {
      this.list.hidden = true;
      this.state.hidden = false;
      this.state.className = "qs-sftp-state is-loading";
      this.state.replaceChildren(
        el("div", "qs-sftp-loading-label", ["正在加载…"]),
        el("div", "qs-sftp-skeleton"),
        el("div", "qs-sftp-skeleton"),
        el("div", "qs-sftp-skeleton"),
      );
      return;
    }

    if (state.error) {
      this.list.hidden = true;
      this.state.hidden = false;
      this.state.className = "qs-sftp-state is-error";
      const retry = el("button", "qs-btn qs-btn-xs qs-btn-secondary qs-sftp-retry", [
        icon("i-refresh"),
        "重试",
      ]);
      retry.type = "button";
      retry.addEventListener("click", () => this.retry());
      this.state.replaceChildren(
        el("div", "qs-sftp-state-title", ["无法打开目录"]),
        el("div", "qs-sftp-state-detail", [state.error]),
        retry,
      );
      return;
    }

    if (!state.path) {
      this.list.hidden = true;
      this.state.hidden = false;
      this.state.className = "qs-sftp-state is-unbound";
      this.state.replaceChildren(
        el("div", "qs-sftp-state-title", ["未连接"]),
      );
      return;
    }

    if (entries.length === 0) {
      this.list.hidden = true;
      this.state.hidden = false;
      this.state.className = "qs-sftp-state is-empty";
      this.state.replaceChildren(
        el("div", "qs-sftp-state-title", [
          state.filter.trim() ? "没有匹配的条目" : "此目录为空",
        ]),
      );
      return;
    }

    this.state.hidden = true;
    this.list.hidden = false;

    // jsdom has no layout, so the fallback keeps the window deterministic.
    const viewport = this.list.clientHeight || 600;
    const { start, end } = rowWindow(
      this.list.scrollTop,
      viewport,
      entries.length,
    );
    const windowEntries = entries.slice(start, end);
    const rowKey = [
      String(entries.length),
      String(start),
      String(end),
      ...windowEntries.map((entry) =>
        [
          entry.path,
          entry.name,
          entry.kind,
          entry.size,
          entry.modified ?? "",
          entry.mode ?? "",
        ].join("\u0000"),
      ),
    ].join("\u0001");

    if (rowKey !== this.renderedRowKey) {
      this.renderedRowKey = rowKey;
      this.list.style.paddingTop = `${start * SFTP_ROW_HEIGHT}px`;
      this.list.style.paddingBottom = `${
        (entries.length - end) * SFTP_ROW_HEIGHT
      }px`;
      this.list.replaceChildren(
        ...windowEntries.map((entry, index) =>
          this.createRow(entry, start + index, entries.length),
        ),
      );
    }
    for (const row of this.list.querySelectorAll<HTMLElement>(".qs-sftp-row")) {
      const selected = row.dataset.path === state.selection;
      row.setAttribute("aria-selected", String(selected));
      row.classList.toggle("is-selected", selected);
    }
    const activeIndex = entries.findIndex(
      (entry) => entry.path === state.selection,
    );
    if (activeIndex >= start && activeIndex < end) {
      this.list.setAttribute(
        "aria-activedescendant",
        this.optionId(activeIndex),
      );
    } else {
      this.list.removeAttribute("aria-activedescendant");
    }
  }

  /** Sorted + filtered rows, reused while the listing and filter are stable. */
  private visibleFor(state: Readonly<SftpState>): RemoteEntry[] {
    const cached = this.visibleCache;
    if (
      cached &&
      cached.entries === state.entries &&
      cached.filter === state.filter
    ) {
      return cached.visible;
    }
    const visible = visibleEntries(state.entries, state.filter);
    this.visibleCache = {
      entries: state.entries,
      filter: state.filter,
      visible,
    };
    return visible;
  }

  /**
   * Navigation, refresh and filtering start at the top; plain selection and
   * scrolling keep the current offset.
   */
  private resetRowScroll(state: Readonly<SftpState>): void {
    const key = [
      state.path ?? "",
      state.filter,
      state.loading ? "loading" : "ready",
    ].join("\u0000");
    if (key === this.scrollResetKey) {
      return;
    }
    this.scrollResetKey = key;
    this.list.scrollTop = 0;
  }

  /** Re-renders the window on scroll/resize, at most once per frame. */
  private scheduleWindowRender(): void {
    if (this.scrollFrame !== null) {
      return;
    }
    const run = (): void => {
      this.scrollFrame = null;
      this.renderList(this.store.snapshot());
    };
    if (typeof requestAnimationFrame === "function") {
      this.scrollFrameIsRaf = true;
      this.scrollFrame = requestAnimationFrame(run);
    } else {
      this.scrollFrameIsRaf = false;
      this.scrollFrame = window.setTimeout(run, 16);
    }
  }

  private cancelWindowRender(): void {
    if (this.scrollFrame === null) {
      return;
    }
    if (this.scrollFrameIsRaf) {
      cancelAnimationFrame(this.scrollFrame);
    } else {
      clearTimeout(this.scrollFrame);
    }
    this.scrollFrame = null;
  }

  /** Scrolls just enough to make `index` visible, then re-renders the window. */
  private revealRow(index: number): void {
    if (index < 0) {
      return;
    }
    const viewport = this.list.clientHeight || 600;
    const rowTop = index * SFTP_ROW_HEIGHT;
    const rowBottom = rowTop + SFTP_ROW_HEIGHT;
    const viewTop = this.list.scrollTop;
    const viewBottom = viewTop + viewport;
    if (rowTop < viewTop) {
      this.list.scrollTop = rowTop;
    } else if (rowBottom > viewBottom) {
      this.list.scrollTop = rowBottom - viewport;
    }
    this.renderList(this.store.snapshot());
  }

  private createRow(
    entry: RemoteEntry,
    index: number,
    total: number,
  ): HTMLElement {
    const compact = this.placementValue === "left";
    const permissions = formatPermissions(entry.mode);
    const row = el("div", `qs-sftp-row is-${entry.kind}`, [
      el("span", "qs-sftp-row-icon", [icon(entryIcon(entry))]),
      this.rowName(entry),
      el("span", "qs-sftp-size", [
        entry.kind === "dir" ? "—" : formatSize(entry.size),
      ]),
      el("span", "qs-sftp-mode", [permissions]),
      el("span", "qs-sftp-time", [
        formatModified(entry.modified, compact),
      ]),
    ]);
    row.id = this.optionId(index);
    row.dataset.path = entry.path;
    row.dataset.kind = entry.kind;
    row.setAttribute("role", "option");
    row.setAttribute("aria-selected", "false");
    row.setAttribute("aria-setsize", String(total));
    row.setAttribute("aria-posinset", String(index + 1));
    const details = [
      entry.name,
      formatModified(entry.modified, false),
      `权限 ${permissions}`,
    ];
    if (entry.kind === "symlink") {
      details.push("符号链接");
    }
    row.title = details.join(" · ");
    row.addEventListener("click", () => {
      this.store.select(entry.path);
      this.list.focus();
    });
    row.addEventListener("dblclick", () => this.activate(entry));
    return row;
  }

  private rowName(entry: RemoteEntry): HTMLElement {
    const name = el("span", "qs-sftp-name", [entry.name]);
    if (entry.kind !== "symlink") {
      return name;
    }
    return el("span", "qs-sftp-name-wrap", [
      name,
      el("span", "qs-sftp-link-mark", ["链接"]),
    ]);
  }

  private handleListKeydown(event: KeyboardEvent): void {
    const state = this.store.snapshot();
    const entries = this.visibleFor(state);
    const index = entries.findIndex((entry) => entry.path === state.selection);

    if (
      event.key === "ContextMenu" ||
      (event.key === "F10" && event.shiftKey)
    ) {
      if (!state.path) {
        return;
      }
      event.preventDefault();
      if (index >= 0) {
        this.revealRow(index);
        const entry = entries[index];
        this.openRowMenu(entry, {
          anchor: this.rowElement(entry.path) ?? this.list,
        });
      } else {
        this.openBlankMenu({ anchor: this.dropTree() });
      }
      return;
    }

    if (entries.length === 0) {
      return;
    }
    let next = index;

    switch (event.key) {
      case "ArrowDown":
        next = index < 0 ? 0 : Math.min(entries.length - 1, index + 1);
        break;
      case "ArrowUp":
        next = index < 0 ? entries.length - 1 : Math.max(0, index - 1);
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = entries.length - 1;
        break;
      case "PageDown":
        next =
          index < 0
            ? 0
            : Math.min(entries.length - 1, index + this.pageSize());
        break;
      case "PageUp":
        next =
          index < 0
            ? entries.length - 1
            : Math.max(0, index - this.pageSize());
        break;
      case "Enter":
        event.preventDefault();
        if (index >= 0) {
          this.activate(entries[index]);
        }
        return;
      case " ":
        event.preventDefault();
        this.revealRow(index < 0 ? 0 : index);
        this.store.select(entries[index < 0 ? 0 : index].path);
        return;
      default:
        return;
    }

    event.preventDefault();
    this.revealRow(next);
    this.store.select(entries[next].path);
  }

  /** Rows moved by PageUp/PageDown, leaving one row of context. */
  private pageSize(): number {
    const viewport = this.list.clientHeight || 600;
    return Math.max(1, Math.floor(viewport / SFTP_ROW_HEIGHT) - 1);
  }

  private optionId(index: number): string {
    return `${this.idBase}-option-${index}`;
  }

  private activate(entry: RemoteEntry): void {
    if (entry.kind === "dir") {
      void this.store.navigate(entry.path);
      return;
    }
    if (entry.kind === "file") {
      this.options.onOpenFile?.(entry);
    }
  }

  private retry(): void {
    const state = this.store.snapshot();
    if (state.path) {
      void this.store.refresh();
      return;
    }
    if (this.terminalIdValue) {
      void this.open(this.terminalIdValue, null);
    }
  }
}
