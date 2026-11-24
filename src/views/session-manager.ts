/**
 * Session-manager screen (read-only first screen for M1).
 *
 * Renders the 260px sidebar tree plus the main area (title/stats, search,
 * grid/list toggle, new-session button, and the recent/favorites/all sections
 * or the filtered list). No session editor yet; creation actions report
 * "将在下一步接入".
 */

import { el, icon, showToast } from "../lib/dom";
import type { AppState, AppStore, ViewMode } from "../store/app-store";
import type { IpcError } from "../ipc/errors";
import type { Session } from "../ipc/types";
import { favoriteSessions, folderCounts, recentSessions, visibleSessions } from "../lib/selectors";
import { createEmptyState } from "../components/empty-state";
import { createSessionCard, createSessionRow } from "../components/session-card";
import { bindSessionEditorStore, openSessionEditor } from "./session-editor";

const FILTER_ALL = "all";
const FILTER_RECENT = "recent";
const FILTER_FAVORITES = "favorites";

/** Renders the `.qs-home` shell (sidebar + main) wired to the store. */
export function renderSessionManager(store: AppStore): HTMLElement {
  bindSessionEditorStore(store);
  const home = el("div", "qs-home");

  // ---- Sidebar ----
  const newFolderButton = el("button", "qs-icon-btn", [icon("i-folder-plus")]);
  newFolderButton.type = "button";
  newFolderButton.setAttribute("aria-label", "新建分组");
  newFolderButton.addEventListener("click", () => showToast("info", "新建分组", "将在下一步接入"));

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

  function update(): void {
    const state = store.snapshot();
    renderSidebar(sidebarScroll, state, store);
    updateSubtitle(subtitle, state);
    updateWarning(warning, state);
    updateViewToggle(gridButton, listButton, state.viewMode);
    updateContent(content, state, store);
  }

  update();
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
      items.push(
        treeItem(
          folder.name,
          "i-folder",
          counts[folder.id] ?? 0,
          state.filter === folder.id,
          () => store.setFilter(folder.id),
        ),
      );
    }
  }
  scroll.replaceChildren(...items);
}

function updateSubtitle(subtitle: HTMLElement, state: Readonly<AppState>): void {
  const total = state.sessions.length;
  const status = state.connectionStatus === "success" ? "已连接" : "未连接";
  subtitle.replaceChildren(`${total} 个会话 · ${status}`);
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
): void {
  content.replaceChildren(...renderContent(state, store));
}

/** Opens create mode, prefilled with the currently selected folder if any. */
function openCreate(state: Readonly<AppState>, trigger?: HTMLElement): void {
  const inFolder =
    state.filter !== FILTER_ALL &&
    state.filter !== FILTER_RECENT &&
    state.filter !== FILTER_FAVORITES;
  openSessionEditor({
    mode: "create",
    prefill: { folderId: inFolder ? state.filter : null },
    returnFocus: trigger,
  });
}

function openEdit(session: Session, trigger?: HTMLElement): void {
  openSessionEditor({ mode: "edit", session, returnFocus: trigger });
}

function renderContent(state: Readonly<AppState>, store: AppStore): Node[] {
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
      }),
    ];
  }

  const searching = state.search.trim() !== "";

  if (state.filter === FILTER_ALL && !searching) {
    const nodes: HTMLElement[] = [];
    const recent = section("最近连接", recentSessions(state, 4), state.viewMode);
    if (recent) {
      nodes.push(recent);
    }
    const favorites = section("收藏", favoriteSessions(state), state.viewMode);
    if (favorites) {
      nodes.push(favorites);
    }
    const all = section("全部会话", state.sessions, state.viewMode);
    if (all) {
      nodes.push(all);
    }
    return nodes;
  }

  const visible = visibleSessions(state);
  if (visible.length === 0) {
    return [
      createEmptyState({
        title: "没有匹配的会话",
        desc: "试试其他关键词或分组。",
        showActions: false,
      }),
    ];
  }
  const title = searching ? "搜索结果" : filterTitle(state);
  const result = section(title, visible, state.viewMode);
  return result ? [result] : [];
}

function filterTitle(state: Readonly<AppState>): string {
  switch (state.filter) {
    case FILTER_RECENT:
      return "最近连接";
    case FILTER_FAVORITES:
      return "收藏";
    case FILTER_ALL:
      return "全部会话";
    default: {
      const folder = state.folders.find((f) => f.id === state.filter);
      return folder ? folder.name : "全部会话";
    }
  }
}

function section(title: string, sessions: Session[], viewMode: ViewMode): HTMLElement | null {
  if (sessions.length === 0) {
    return null;
  }
  const head = el("div", "qs-section-head", [
    el("h2", "qs-section-title", [title]),
    el("span", "qs-section-count", [String(sessions.length)]),
  ]);
  const list = renderSessions(sessions, viewMode);
  return el("section", "qs-section", [head, list]);
}

function renderSessions(sessions: Session[], viewMode: ViewMode): HTMLElement {
  const container = el("div", viewMode === "grid" ? "qs-session-grid" : "qs-session-list");
  const actions = { onEdit: openEdit };
  for (const session of sessions) {
    container.append(
      viewMode === "grid" ? createSessionCard(session, actions) : createSessionRow(session, actions),
    );
  }
  return container;
}

function errorState(error: IpcError, store: AppStore): HTMLElement {
  const retry = el("button", "qs-btn qs-btn-secondary", [icon("i-refresh"), "重试"]);
  retry.type = "button";
  retry.addEventListener("click", () => void store.loadAll());

  return el("div", "qs-error-state", [
    el("div", "qs-error-state__icon", [icon("i-alert-circle")]),
    el("div", "qs-error-state__title", ["加载失败"]),
    el("div", "qs-error-state__desc", [error.message]),
    retry,
  ]);
}
