/**
 * Session-manager screen.
 *
 * Renders the 260px sidebar tree plus the main area (title/stats, search,
 * grid/list toggle, new-session button, and the recent/favorites/all sections
 * or the filtered list). Folder CRUD, session menu actions and HTML5
 * drag-and-drop live here; the editor itself is in `session-editor.ts`.
 */

import { confirmDialog } from "../components/confirm-dialog";
import { openDialog } from "../components/dialog";
import { createEmptyState } from "../components/empty-state";
import { createField } from "../components/field";
import { openMenu, type MenuEntry } from "../components/menu";
import {
  createSessionCard,
  createSessionRow,
  isSessionDrag,
  readDraggedSessionId,
  type SessionCardActions,
} from "../components/session-card";
import { toIpcError, type IpcError } from "../ipc/errors";
import type { Folder, Session } from "../ipc/types";
import { el, icon, showToast } from "../lib/dom";
import { favoriteSessions, folderCounts, recentSessions, visibleSessions } from "../lib/selectors";
import { applyAppearance } from "../lib/theme";
import type { AppState, AppStore, ViewMode } from "../store/app-store";
import { openQuickConnect } from "./quick-connect";
import { bindSessionEditorStore, openSessionEditor } from "./session-editor";

const FILTER_ALL = "all";
const FILTER_RECENT = "recent";
const FILTER_FAVORITES = "favorites";
const FILTER_UNGROUPED = "ungrouped";

/** Terminal entry points exposed to the session cards by the app shell. */
export interface SessionTerminalActions {
  open(session: Session): void | Promise<void>;
  isOpen(sessionId: string): boolean;
  /** True while a first connect for this session is still in flight. */
  isConnecting?(sessionId: string): boolean;
  /** Closes a session's tab (without a second close prompt) before deletion. */
  close?(sessionId: string): Promise<void>;
  /** Fires when tabs open/close so the primary button says 切换. */
  subscribe?(listener: () => void): () => void;
}

/** Renders the `.qs-home` shell (sidebar + main) wired to the store. */
export function renderSessionManager(
  store: AppStore,
  terminal?: SessionTerminalActions,
): HTMLElement {
  bindSessionEditorStore(store);
  const home = el("div", "qs-home");

  // ---- Sidebar ----
  const newFolderButton = el("button", "qs-icon-btn", [icon("i-folder-plus")]);
  newFolderButton.type = "button";
  newFolderButton.setAttribute("aria-label", "新建分组");
  newFolderButton.addEventListener("click", () => void promptCreateFolder(store));

  const sidebarScroll = el("div", "qs-sidebar-scroll");
  const sidebar = el("aside", "qs-sidebar", [
    el("div", "qs-sidebar-head", [el("span", "qs-sidebar-title", ["会话"]), newFolderButton]),
    sidebarScroll,
    el("div", "qs-sidebar-footer", [
      el("div", "qs-local-note", [
        icon("i-shield-check", "qs-icon"),
        el("div", undefined, [
          el("div", "qs-local-note-title", ["本地模式"]),
          el("div", "qs-local-note-sub", ["凭据仅保存在本机，不向任何服务器上传"]),
        ]),
      ]),
    ]),
  ]);

  // ---- Main header (built once so the search input keeps focus) ----
  const subtitle = el("div", "qs-main-subtitle");
  const heading = el("div", "qs-main-heading", [el("h1", "qs-main-title", ["会话管理"]), subtitle]);

  const searchInput = document.createElement("input");
  searchInput.type = "text";
  searchInput.placeholder = "搜索会话…";
  searchInput.setAttribute("aria-label", "搜索会话");
  searchInput.addEventListener("input", () => store.setSearch(searchInput.value));
  const search = el("div", "qs-search-field", [icon("i-search"), searchInput]);

  const gridButton = el("button", "qs-icon-btn is-active", [icon("i-grid")]);
  gridButton.type = "button";
  gridButton.setAttribute("aria-label", "网格视图");
  gridButton.addEventListener("click", () => store.setViewMode("grid"));
  const listButton = el("button", "qs-icon-btn", [icon("i-list")]);
  listButton.type = "button";
  listButton.setAttribute("aria-label", "列表视图");
  listButton.addEventListener("click", () => store.setViewMode("list"));
  const viewToggle = el("div", "qs-view-toggle", [gridButton, listButton]);

  const newSessionButton = el("button", "qs-btn qs-btn-primary", [icon("i-plus"), "新建会话"]);
  newSessionButton.type = "button";
  newSessionButton.addEventListener("click", () =>
    openCreate(store.snapshot(), newSessionButton),
  );

  const header = el("div", "qs-main-header", [
    heading,
    el("div", "qs-main-actions", [search, viewToggle, newSessionButton]),
  ]);

  const warning = el("div", "qs-credential-warning", [
    icon("i-alert-triangle"),
    el("span", undefined, ["系统凭据库暂时不可用，部分已保存密码无法读取"]),
  ]);
  warning.hidden = true;

  const content = el("div", "qs-main-scroll");
  const main = el("main", "qs-main", [header, warning, content]);

  home.append(sidebar, main);

  const cardActions: SessionCardActions = {
    onOpen: terminal ? (session) => void terminal.open(session) : undefined,
    isSessionOpen: terminal ? (sessionId) => terminal.isOpen(sessionId) : undefined,
    isSessionConnecting: terminal?.isConnecting
      ? (sessionId) => terminal.isConnecting!(sessionId)
      : undefined,
    onEdit: openEdit,
    onDuplicate: (session) => void duplicateSession(store, session),
    onToggleFavorite: (session) => void toggleFavorite(store, session),
    onRequestMove: (session, anchor) => openMoveMenu(store, session, anchor),
    onDelete: (session) => void confirmDeleteSession(store, session, terminal),
    onMoveToFolder: (sessionId, folderId) => void moveToFolder(store, sessionId, folderId),
  };

  let openTabsKey = "";

  /** Open/connecting ids; drives the 切换 / 连接中 label. */
  function openTabsKeyFor(): string {
    if (!terminal) {
      return "";
    }
    const state = store.snapshot();
    const open = state.sessions
      .filter((session) => terminal.isOpen(session.id))
      .map((session) => `open:${session.id}`);
    const connecting = terminal.isConnecting
      ? state.sessions
          .filter((session) => terminal.isConnecting!(session.id))
          .map((session) => `connecting:${session.id}`)
      : [];
    return [...open, ...connecting].sort().join("\u0000");
  }

  function update(): void {
    const state = store.snapshot();
    openTabsKey = openTabsKeyFor();
    renderSidebar(sidebarScroll, state, store);
    updateSubtitle(subtitle, state);
    updateWarning(warning, state);
    updateViewToggle(gridButton, listButton, state.viewMode);
    updateContent(content, state, store, cardActions);
  }

  update();
  // Terminal tab changes do not touch the app store; re-render cards only when
  // the set of open sessions actually changes (not on every status/size tick).
  terminal?.subscribe?.(() => {
    if (openTabsKeyFor() !== openTabsKey) {
      update();
    }
  });
  store.subscribe(update);

  return home;
}

function treeItem(
  label: string,
  iconId: string,
  count: number | undefined,
  active: boolean,
  onClick: () => void,
): HTMLElement {
  const item = el("button", active ? "qs-tree-item is-active" : "qs-tree-item", [
    icon(iconId, "qs-icon qs-tree-item-icon"),
    el("span", "qs-tree-item-label", [label]),
  ]);
  if (count !== undefined) {
    item.append(el("span", "qs-tree-item-count", [String(count)]));
  }
  item.type = "button";
  item.addEventListener("click", onClick);
  return item;
}

function renderSidebar(scroll: HTMLElement, state: Readonly<AppState>, store: AppStore): void {
  const counts = folderCounts(state);
  const items: HTMLElement[] = [
    treeItem("全部会话", "i-layers", counts.all, state.filter === FILTER_ALL, () =>
      store.setFilter(FILTER_ALL),
    ),
    treeItem("最近连接", "i-clock", counts.recent, state.filter === FILTER_RECENT, () =>
      store.setFilter(FILTER_RECENT),
    ),
    treeItem("收藏", "i-star", counts.favorites, state.filter === FILTER_FAVORITES, () =>
      store.setFilter(FILTER_FAVORITES),
    ),
  ];
  if (state.folders.length > 0) {
    items.push(el("div", "qs-tree-divider"));
    for (const folder of state.folders) {
      items.push(folderTreeRow(state, store, folder, counts[folder.id] ?? 0));
    }
    items.push(ungroupedTreeRow(state, store, counts.ungrouped ?? 0));
  }
  scroll.replaceChildren(...items);
}

function folderTreeRow(
  state: Readonly<AppState>,
  store: AppStore,
  folder: Folder,
  count: number,
): HTMLElement {
  const row = el("div", "qs-tree-row has-actions");
  row.dataset.folderId = folder.id;

  const item = treeItem(
    folder.name,
    "i-folder",
    count,
    state.filter === folder.id,
    () => store.setFilter(folder.id),
  );

  const more = el("button", "qs-icon-btn sm qs-tree-more", [icon("i-more")]);
  more.type = "button";
  more.setAttribute("aria-label", `分组「${folder.name}」操作`);
  more.setAttribute("aria-haspopup", "menu");
  more.addEventListener("click", (event) => {
    event.stopPropagation();
    openFolderMenu(store, folder, { anchor: more });
  });

  row.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    event.stopPropagation();
    openFolderMenu(store, folder, { x: event.clientX, y: event.clientY });
  });

  attachFolderDropTarget(row, (sessionId) => moveToFolder(store, sessionId, folder.id));
  row.append(item, more);
  return row;
}

function ungroupedTreeRow(
  state: Readonly<AppState>,
  store: AppStore,
  count: number,
): HTMLElement {
  const row = el("div", "qs-tree-row");
  const item = treeItem(
    "未分组",
    "i-folder",
    count,
    state.filter === FILTER_UNGROUPED,
    () => store.setFilter(FILTER_UNGROUPED),
  );
  attachFolderDropTarget(row, (sessionId) => moveToFolder(store, sessionId, null));
  row.append(item);
  return row;
}

function attachFolderDropTarget(
  row: HTMLElement,
  onDrop: (sessionId: string) => Promise<void>,
): void {
  const clear = (): void => row.classList.remove("is-drop-target");

  row.addEventListener("dragover", (event) => {
    if (!isSessionDrag(event)) {
      return;
    }
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = "move";
    }
    row.classList.add("is-drop-target");
  });
  row.addEventListener("dragleave", (event) => {
    const next = event.relatedTarget;
    if (next instanceof Node && row.contains(next)) {
      return;
    }
    clear();
  });
  row.addEventListener("drop", (event) => {
    if (!isSessionDrag(event)) {
      return;
    }
    clear();
    const sessionId = readDraggedSessionId(event);
    if (!sessionId) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    void onDrop(sessionId);
  });
  row.addEventListener("dragend", clear);
}

function updateSubtitle(subtitle: HTMLElement, state: Readonly<AppState>): void {
  const total = state.sessions.length;
  const folders = state.folders.length;
  subtitle.replaceChildren(`${total} 个会话 · ${folders} 个分组`);
}

function updateWarning(warning: HTMLElement, state: Readonly<AppState>): void {
  warning.hidden = !state.credentialWarning;
}

function updateViewToggle(
  gridButton: HTMLElement,
  listButton: HTMLElement,
  viewMode: ViewMode,
): void {
  gridButton.classList.toggle("is-active", viewMode === "grid");
  listButton.classList.toggle("is-active", viewMode === "list");
}

function updateContent(
  content: HTMLElement,
  state: Readonly<AppState>,
  store: AppStore,
  actions: SessionCardActions,
): void {
  content.replaceChildren(...renderContent(state, store, actions));
}

/** Opens create mode, prefilled with the currently selected folder if any. */
function openCreate(state: Readonly<AppState>, trigger?: HTMLElement): void {
  const folder = selectedFolder(state);
  openSessionEditor({
    mode: "create",
    prefill: { folderId: folder ? folder.id : null },
    returnFocus: trigger,
  });
}

function openEdit(session: Session, trigger?: HTMLElement): void {
  openSessionEditor({ mode: "edit", session, returnFocus: trigger });
}

function renderContent(
  state: Readonly<AppState>,
  store: AppStore,
  actions: SessionCardActions,
): Node[] {
  if (state.loading) {
    return [
      el("div", "qs-loading-state", [
        icon("i-refresh"),
        el("div", "qs-loading-state__label", ["正在加载会话…"]),
      ]),
    ];
  }
  if (state.error) {
    return [errorState(state.error, store)];
  }
  if (state.sessions.length === 0) {
    return [
      createEmptyState({
        onNewSession: (trigger) => openCreate(state, trigger),
        onQuickConnect: () => openQuickConnect(),
      }),
    ];
  }

  const searching = state.search.trim() !== "";

  if (state.filter === FILTER_ALL && !searching) {
    const nodes: HTMLElement[] = [];
    const recent = section("最近连接", recentSessions(state, 4), state.viewMode, actions);
    if (recent) {
      nodes.push(recent);
    }
    const favorites = section("收藏", favoriteSessions(state), state.viewMode, actions);
    if (favorites) {
      nodes.push(favorites);
    }
    const all = section("全部会话", state.sessions, state.viewMode, actions);
    if (all) {
      nodes.push(all);
    }
    return nodes;
  }

  const visible = visibleSessions(state);
  if (visible.length === 0) {
    if (!searching && state.filter === FILTER_FAVORITES) {
      return [
        createEmptyState({
          title: "还没有收藏的会话",
          desc: "在会话菜单中选择“收藏”，会话会固定显示在这里。",
          showActions: false,
        }),
      ];
    }
    if (!searching && state.filter === FILTER_RECENT) {
      return [
        createEmptyState({
          title: "还没有最近连接",
          desc: "成功测试连接后，会话会出现在这里。",
          showActions: false,
        }),
      ];
    }
    if (!searching && state.filter === FILTER_UNGROUPED) {
      return [
        createEmptyState({
          title: "没有未分组的会话",
          desc: "所有会话都已归入分组。",
          showActions: false,
        }),
      ];
    }
    if (!searching && selectedFolder(state)) {
      return [
        createEmptyState({
          title: "这个分组还没有会话",
          desc: "把会话拖到左侧分组，或直接在这里新建一个会话。",
          onNewSession: (trigger) => openCreate(state, trigger),
          onQuickConnect: () => openQuickConnect(),
        }),
      ];
    }
    return [
      createEmptyState({
        title: "没有匹配的会话",
        desc: "试试其他关键词或分组。",
        showActions: false,
      }),
    ];
  }
  const title = searching ? "搜索结果" : filterTitle(state);
  const result = section(title, visible, state.viewMode, actions);
  return result ? [result] : [];
}

/** The selected custom folder, if the current filter is a real folder id. */
function selectedFolder(state: Readonly<AppState>): Folder | undefined {
  if (
    state.filter === FILTER_ALL ||
    state.filter === FILTER_RECENT ||
    state.filter === FILTER_FAVORITES ||
    state.filter === FILTER_UNGROUPED
  ) {
    return undefined;
  }
  return state.folders.find((folder) => folder.id === state.filter);
}

function filterTitle(state: Readonly<AppState>): string {
  switch (state.filter) {
    case FILTER_RECENT:
      return "最近连接";
    case FILTER_FAVORITES:
      return "收藏";
    case FILTER_UNGROUPED:
      return "未分组";
    case FILTER_ALL:
      return "全部会话";
    default: {
      const folder = selectedFolder(state);
      return folder ? folder.name : "全部会话";
    }
  }
}

function section(
  title: string,
  sessions: Session[],
  viewMode: ViewMode,
  actions: SessionCardActions,
): HTMLElement | null {
  if (sessions.length === 0) {
    return null;
  }
  const head = el("div", "qs-section-head", [
    el("h2", "qs-section-title", [title]),
    el("span", "qs-section-count", [String(sessions.length)]),
  ]);
  const list = renderSessions(sessions, viewMode, actions);
  return el("section", "qs-section", [head, list]);
}

function renderSessions(
  sessions: Session[],
  viewMode: ViewMode,
  actions: SessionCardActions,
): HTMLElement {
  const container = el("div", viewMode === "grid" ? "qs-session-grid" : "qs-session-list");
  for (const session of sessions) {
    container.append(
      viewMode === "grid"
        ? createSessionCard(session, actions)
        : createSessionRow(session, actions),
    );
  }
  return container;
}

// ---------------------------------------------------------------------------
// Folder dialogs
// ---------------------------------------------------------------------------

interface FolderNameDialogOptions {
  title: string;
  description: string;
  confirmLabel: string;
  initialValue?: string;
}

function promptFolderName(options: FolderNameDialogOptions): Promise<string | null> {
  return new Promise<string | null>((resolve) => {
    let settled = false;
    const finish = (value: string | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(value);
    };

    const input = document.createElement("input");
    input.type = "text";
    input.id = "qs-folder-name";
    input.className = "qs-input";
    input.value = options.initialValue ?? "";
    input.placeholder = "例如：生产环境";
    input.dataset.autofocus = "true";

    const field = createField({
      label: "分组名称",
      control: input,
      controlId: "qs-folder-name",
      required: true,
      full: true,
    });

    const body = el("div", "qs-folder-prompt", [field.root]);

    const cancelButton = el("button", "qs-btn qs-btn-secondary", ["取消"]);
    cancelButton.type = "button";
    const saveButton = el("button", "qs-btn qs-btn-primary", [options.confirmLabel]);
    saveButton.type = "button";

    const footer = el("div", "qs-dialog-foot", [cancelButton, saveButton]);

    const dialog = openDialog({
      title: options.title,
      description: options.description,
      iconId: "i-folder",
      body,
      footer,
      initialFocus: input,
      onClose: () => finish(null),
    });

    function submit(): void {
      const name = input.value.trim();
      if (!name) {
        field.setError("请输入分组名称");
        input.focus();
        return;
      }
      field.setError(undefined);
      finish(name);
      dialog.close();
    }

    input.addEventListener("input", () => field.setError(undefined));
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.isComposing) {
        event.preventDefault();
        submit();
      }
    });
    cancelButton.addEventListener("click", () => dialog.close());
    saveButton.addEventListener("click", submit);
  });
}

async function promptCreateFolder(store: AppStore): Promise<void> {
  const name = await promptFolderName({
    title: "新建分组",
    description: "按环境、项目或团队给会话分组。",
    confirmLabel: "创建",
  });
  if (!name) {
    return;
  }
  try {
    const folder = await store.createFolder(name);
    showToast("success", "分组已创建", folder.name);
  } catch (error) {
    showToast("error", "创建分组失败", toIpcError(error).message);
  }
}

async function promptRenameFolder(store: AppStore, folder: Folder): Promise<void> {
  const name = await promptFolderName({
    title: "重命名分组",
    description: `当前名称：${folder.name}`,
    confirmLabel: "保存",
    initialValue: folder.name,
  });
  if (!name) {
    return;
  }
  try {
    await store.renameFolder(folder.id, name);
    showToast("success", "分组已重命名", name);
  } catch (error) {
    showToast("error", "重命名失败", toIpcError(error).message);
  }
}

async function confirmDeleteFolder(store: AppStore, folder: Folder): Promise<void> {
  const count = store
    .snapshot()
    .sessions.filter((session) => session.folderId === folder.id).length;
  const confirmed = await confirmDialog({
    title: "删除分组",
    message:
      count > 0
        ? `分组「${folder.name}」将被删除，其中 ${count} 个会话会移到未分组。`
        : `分组「${folder.name}」将被删除。`,
    detail: "会话本身和已保存的凭据不会被删除。",
    confirmLabel: "删除分组",
    danger: true,
    iconId: "i-trash",
  });
  if (!confirmed) {
    return;
  }
  try {
    await store.deleteFolder(folder.id);
    showToast("success", "分组已删除", folder.name);
  } catch (error) {
    showToast("error", "删除分组失败", toIpcError(error).message);
  }
}

// ---------------------------------------------------------------------------
// Folder and session menus
// ---------------------------------------------------------------------------

interface MenuPosition {
  anchor?: HTMLElement;
  x?: number;
  y?: number;
}

function openFolderMenu(store: AppStore, folder: Folder, position: MenuPosition): void {
  const entries: MenuEntry[] = [
    {
      label: "新建分组",
      iconId: "i-folder-plus",
      onSelect: () => void promptCreateFolder(store),
    },
    {
      label: "重命名",
      iconId: "i-pencil",
      onSelect: () => void promptRenameFolder(store, folder),
    },
    { separator: true },
    {
      label: "删除分组",
      iconId: "i-trash",
      danger: true,
      onSelect: () => void confirmDeleteFolder(store, folder),
    },
  ];
  openMenu({
    entries,
    anchor: position.anchor,
    x: position.x,
    y: position.y,
    align: "end",
    ariaLabel: `分组「${folder.name}」`,
    returnFocus: () =>
      document.querySelector<HTMLElement>(
        `[data-folder-id="${folder.id}"] .qs-tree-item`,
      ),
  });
}

function openMoveMenu(store: AppStore, session: Session, anchor: HTMLElement): void {
  const entries: MenuEntry[] = [
    {
      label: "未分组",
      iconId: "i-folder",
      checked: session.folderId === null,
      onSelect: () => void moveToFolder(store, session.id, null),
    },
  ];
  for (const folder of store.snapshot().folders) {
    entries.push({
      label: folder.name,
      iconId: "i-folder",
      checked: session.folderId === folder.id,
      onSelect: () => void moveToFolder(store, session.id, folder.id),
    });
  }
  if (store.snapshot().folders.length === 0) {
    entries.push({ label: "还没有分组", disabled: true });
  }
  openMenu({
    entries,
    anchor,
    align: "end",
    ariaLabel: "移动到分组",
    returnFocus: () =>
      document.querySelector<HTMLElement>(`[data-session-id="${session.id}"]`),
  });
}

// ---------------------------------------------------------------------------
// Session actions
// ---------------------------------------------------------------------------

async function moveToFolder(
  store: AppStore,
  sessionId: string,
  folderId: string | null,
): Promise<void> {
  const session = store.snapshot().sessions.find((item) => item.id === sessionId);
  if (!session || session.folderId === folderId) {
    return;
  }
  try {
    await store.moveSession(sessionId, folderId);
    const folder = folderId
      ? store.snapshot().folders.find((item) => item.id === folderId)
      : null;
    showToast("success", "会话已移动", folder ? folder.name : "未分组");
  } catch (error) {
    showToast("error", "移动会话失败", toIpcError(error).message);
  }
}

async function duplicateSession(store: AppStore, session: Session): Promise<void> {
  try {
    const copy = await store.duplicateSession(session.id);
    showToast("success", "会话已复制", copy.name);
  } catch (error) {
    showToast("error", "复制会话失败", toIpcError(error).message);
  }
}

async function toggleFavorite(store: AppStore, session: Session): Promise<void> {
  try {
    await store.toggleFavorite(session.id);
  } catch (error) {
    showToast("error", "收藏更新失败", toIpcError(error).message);
  }
}

async function confirmDeleteSession(
  store: AppStore,
  session: Session,
  terminal?: SessionTerminalActions,
): Promise<void> {
  const confirmed = await confirmDialog({
    title: "删除会话",
    message: `会话「${session.name}」将被删除。`,
    detail: "已保存的密码或私钥口令也会从本机凭据库删除，且无法恢复。",
    confirmLabel: "删除会话",
    danger: true,
    iconId: "i-trash",
  });
  if (!confirmed) {
    return;
  }
  try {
    // The deletion confirmation already covers the open terminal; close the
    // tab without stacking a second "close terminal" dialog. Closing is best
    // effort: teardown already ran its safe disconnect, so a close error must
    // not keep the session in the list. If deletion then fails, the tab may
    // stay closed (documented behaviour).
    try {
      await terminal?.close?.(session.id);
    } catch {
      // Continue with deletion.
    }
    await store.deleteSession(session.id);
    showToast("success", "会话已删除", session.name);
  } catch (error) {
    showToast("error", "删除会话失败", toIpcError(error).message);
  }
}

/**
 * Retries the initial load. On success the loaded settings are applied exactly
 * like boot (via `applyAppearance`), so a retry never leaves stale theme
 * attributes behind.
 */
async function retryLoad(store: AppStore): Promise<void> {
  await store.loadAll();
  const snapshot = store.snapshot();
  if (!snapshot.error && snapshot.settings) {
    applyAppearance(snapshot.settings);
  }
}

function errorState(error: IpcError, store: AppStore): HTMLElement {
  const retry = el("button", "qs-btn qs-btn-secondary", [icon("i-refresh"), "重试"]);
  retry.type = "button";
  retry.addEventListener("click", () => void retryLoad(store));

  return el("div", "qs-error-state", [
    el("div", "qs-error-state__icon", [icon("i-alert-circle")]),
    el("div", "qs-error-state__title", ["加载失败"]),
    el("div", "qs-error-state__desc", [error.message]),
    retry,
  ]);
}
