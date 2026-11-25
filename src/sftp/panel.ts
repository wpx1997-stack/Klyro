/**
 * Left-hand SFTP file browser mounted inside each workspace tab.
 *
 * The panel renders the current remote directory (breadcrumb, filter and a
 * single-selection list) and owns the browsing lifetime: `open` binds a fresh
 * terminal id, `rebind` swaps the SFTP session after a reconnect and `close`
 * releases it. File contents, transfers and drag/drop are later tasks; the
 * `onOpenFile` hook is the extension point for the editor.
 */

import type { SftpApi } from "../ipc/commands";
import { toIpcError } from "../ipc/errors";
import type { RemoteEntry } from "../ipc/types";
import { el, icon } from "../lib/dom";
import {
  SftpStore,
  visibleEntries,
  type SftpState,
} from "./store";

/** The browse API surface the panel needs (tests inject a small fake). */
export type SftpBrowseApi = Pick<
  SftpApi,
  "sftpList" | "sftpCanonicalize" | "sftpClose"
>;

export interface SftpPanelOptions {
  api: SftpBrowseApi;
  /** Injected in tests; defaults to a new store bound to the same API. */
  store?: SftpStore;
  /** Double-click on a regular file (Task 7/8 editor hook). */
  onOpenFile?: (entry: RemoteEntry) => void;
  /** Lets the workspace hide/restore the left column. */
  onCollapseChange?: (collapsed: boolean) => void;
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
export function formatModified(modified: number | null): string {
  if (modified === null || !Number.isFinite(modified)) {
    return "—";
  }
  const date = new Date(modified * 1000);
  if (Number.isNaN(date.getTime())) {
    return "—";
  }
  const pad = (value: number): string => String(value).padStart(2, "0");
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
  private readonly options: SftpPanelOptions;
  private readonly toolbar: HTMLElement;
  private readonly body: HTMLElement;
  private readonly breadcrumb: HTMLElement;
  private readonly filterInput: HTMLInputElement;
  private readonly warning: HTMLElement;
  private readonly list: HTMLElement;
  private readonly state: HTMLElement;
  private readonly upButton: HTMLButtonElement;
  private readonly followButton: HTMLButtonElement;
  private readonly collapseButton: HTMLButtonElement;
  private readonly unsubscribe: () => void;

  private readonly idBase: string;
  private terminalIdValue: string | null = null;
  /** Invalidates initial-path/canonicalize work after close/rebind. */
  private generation = 0;
  private collapsedValue = false;
  /** Avoids rebuilding rows when only the selection changed. */
  private renderedRowKey = "";

  constructor(options: SftpPanelOptions) {
    this.options = options;
    this.api = options.api;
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
    // OSC 7 cwd following lands in Task 11; keep the affordance visible but
    // clearly inactive instead of pretending to work.
    this.followButton.disabled = true;
    this.followButton.title = "跟随终端目录将在后续任务接入（OSC 7）";
    this.followButton.setAttribute(
      "aria-label",
      "跟随终端目录（尚未接入 OSC 7）",
    );
    this.followButton.addEventListener("click", () => {
      this.store.setFollow(!this.store.snapshot().follow);
    });

    this.collapseButton = iconButton("i-panel-left", "折叠文件树");
    this.collapseButton.classList.add("qs-sftp-collapse");
    this.collapseButton.addEventListener("click", () => {
      this.setCollapsed(!this.collapsedValue);
    });

    this.toolbar = el("div", "qs-sftp-toolbar", [
      this.upButton,
      refreshButton,
      this.followButton,
      el("div", "qs-sftp-toolbar-spacer"),
      this.collapseButton,
    ]);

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

    this.state = el("div", "qs-sftp-state");
    this.state.hidden = true;

    this.body = el("div", "qs-sftp-body", [
      this.breadcrumb,
      filter,
      this.warning,
      this.list,
      this.state,
    ]);

    this.element = el("section", "qs-sftp", [this.toolbar, this.body]);
    this.element.setAttribute("aria-label", "SFTP 文件");

    this.unsubscribe = this.store.subscribe(() => this.render());
    this.render();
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
    const previous = this.terminalIdValue;
    if (previous && previous !== terminalId) {
      void this.api.sftpClose(previous).catch(() => undefined);
    }

    const generation = ++this.generation;
    this.terminalIdValue = terminalId;
    this.store.reset(terminalId);

    const explicit =
      initialPath && initialPath.trim() ? initialPath.trim() : null;
    if (explicit) {
      const listed = await this.store.load(explicit);
      if (listed || generation !== this.generation) {
        return;
      }
      // A saved defaultPath can disappear or be inaccessible; fall back to
      // the remote home instead of leaving the panel on an error screen.
    }

    try {
      const path = await this.api.sftpCanonicalize(terminalId, ".");
      if (generation !== this.generation) {
        return;
      }
      await this.store.load(path);
    } catch (error) {
      if (generation !== this.generation) {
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
    this.store.setTerminalId(terminalId);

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
    if (target) {
      void this.api.sftpClose(target).catch(() => undefined);
    }
    this.store.reset();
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

  focusFilter(): void {
    this.filterInput.focus();
  }

  dispose(): void {
    this.unsubscribe();
    this.element.remove();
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

    if (this.filterInput.value !== state.filter) {
      this.filterInput.value = state.filter;
    }

    this.renderBreadcrumb(state.path);

    this.warning.hidden = state.hiddenNonUtf8 <= 0;
    this.warning.textContent =
      state.hiddenNonUtf8 > 0
        ? `${state.hiddenNonUtf8} 个非 UTF-8 文件名已隐藏`
        : "";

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
    const entries = visibleEntries(state.entries, state.filter);
    const rowKey = entries
      .map((entry) =>
        [
          entry.path,
          entry.name,
          entry.kind,
          entry.size,
          entry.modified ?? "",
          entry.mode ?? "",
        ].join("\u0000"),
      )
      .join("\u0001");

    if (rowKey !== this.renderedRowKey) {
      this.renderedRowKey = rowKey;
      this.list.replaceChildren(
        ...entries.map((entry, index) => this.createRow(entry, index)),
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
    if (activeIndex >= 0) {
      this.list.setAttribute(
        "aria-activedescendant",
        this.optionId(activeIndex),
      );
    } else {
      this.list.removeAttribute("aria-activedescendant");
    }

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
  }

  private createRow(entry: RemoteEntry, index: number): HTMLElement {
    const row = el("div", `qs-sftp-row is-${entry.kind}`, [
      el("span", "qs-sftp-row-icon", [icon(entryIcon(entry))]),
      this.rowName(entry),
      el("span", "qs-sftp-size", [
        entry.kind === "dir" ? "—" : formatSize(entry.size),
      ]),
      el("span", "qs-sftp-mode", [formatPermissions(entry.mode)]),
      el("span", "qs-sftp-time", [formatModified(entry.modified)]),
    ]);
    row.id = this.optionId(index);
    row.dataset.path = entry.path;
    row.dataset.kind = entry.kind;
    row.setAttribute("role", "option");
    row.setAttribute("aria-selected", "false");
    row.setAttribute("aria-posinset", String(index + 1));
    if (entry.kind === "symlink") {
      row.title = "符号链接";
    }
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
    const entries = visibleEntries(state.entries, state.filter);
    if (entries.length === 0) {
      return;
    }
    const index = entries.findIndex((entry) => entry.path === state.selection);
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
      case "Enter":
        event.preventDefault();
        if (index >= 0) {
          this.activate(entries[index]);
        }
        return;
      case " ":
        event.preventDefault();
        this.store.select(entries[index < 0 ? 0 : index].path);
        return;
      default:
        return;
    }

    event.preventDefault();
    this.store.select(entries[next].path);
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
