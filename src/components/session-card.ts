/**
 * Session card (grid) and session row (list) components.
 *
 * Double-clicking a card/row or pressing Enter (while it is focused) opens the
 * editor. The primary button opens a real terminal (or switches to its tab)
 * and the more menu exposes open / edit / duplicate / favorite / move / delete.
 * Cards are HTML5 drag sources and drop targets: dropping a session onto a card
 * moves it into that card's folder.
 */

import { el, icon } from "../lib/dom";
import type { Session } from "../ipc/types";
import { openMenu, type MenuEntry } from "./menu";

/** MIME type used to carry a dragged session id between cards and the tree. */
export const SESSION_DRAG_TYPE = "application/x-quickshell-session";

/** True when the drag in progress started from a session card/row. */
export function isSessionDrag(event: DragEvent): boolean {
  const types = event.dataTransfer?.types;
  return types !== undefined && Array.from(types).includes(SESSION_DRAG_TYPE);
}

/** Reads the dragged session id, or `null` when the drag is unrelated. */
export function readDraggedSessionId(event: DragEvent): string | null {
  const value = event.dataTransfer?.getData(SESSION_DRAG_TYPE);
  return value ? value : null;
}

const TINT_COLORS = new Set(["blue", "purple", "green", "amber", "cyan", "gray"]);

/** Maps a session color to one of the known tint keys (unknown → blue). */
function tintColor(color: string): string {
  return TINT_COLORS.has(color) ? color : "blue";
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** Formats an RFC3339 `lastConnectedAt` into a compact relative label. */
export function formatRecentTime(iso: string | null): string {
  if (!iso) {
    return "从未连接";
  }
  const time = Date.parse(iso);
  if (Number.isNaN(time)) {
    return "从未连接";
  }
  const diff = Date.now() - time;
  const minute = 60_000;
  const hour = 3_600_000;
  const day = 86_400_000;
  if (diff < minute) {
    return "刚刚";
  }
  if (diff < hour) {
    return `${Math.floor(diff / minute)} 分钟前`;
  }
  if (diff < day) {
    return `${Math.floor(diff / hour)} 小时前`;
  }
  if (diff < 7 * day) {
    return `${Math.floor(diff / day)} 天前`;
  }
  const date = new Date(time);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function endpoint(session: Session): string {
  return `${session.user}@${session.host}:${session.port}`;
}

function noteBadge(session: Session): HTMLElement | null {
  const note = session.note?.trim();
  if (!note) {
    return null;
  }
  const badge = el("span", "qs-session-note", [
    icon("i-file-text", "qs-icon"),
    el("span", "qs-session-note__text", [note]),
  ]);
  badge.title = note;
  return badge;
}

function logBadge(session: Session): HTMLElement | null {
  if (!session.logEnabled) {
    return null;
  }
  const badge = el("span", "qs-session-card-log", [
    icon("i-log", "qs-icon"),
    "日志",
  ]);
  badge.title = "已启用会话日志";
  return badge;
}

function tagChips(tags: string[]): HTMLElement {
  const container = el("div", "qs-tags");
  for (const tag of tags.slice(0, 2)) {
    container.append(el("span", "qs-tag", [tag]));
  }
  return container;
}

function favoriteStar(favorite: boolean): HTMLElement {
  return el("span", favorite ? "qs-fav is-fav" : "qs-fav", [icon("i-star")]);
}

export interface SessionCardActions {
  /** Opens a terminal (or focuses its existing tab). */
  onOpen?: (session: Session, trigger?: HTMLElement) => void;
  /** True while the first connect is in flight; disables the primary button. */
  isSessionConnecting?: (sessionId: string) => boolean;
  /**
   * Opens the editor. The second argument is the card/row that triggered the
   * action, captured before any menu is removed so focus can be restored.
   */
  onEdit?: (session: Session, trigger?: HTMLElement) => void;
  onDuplicate?: (session: Session) => void;
  onToggleFavorite?: (session: Session) => void;
  /** Opens the caller-owned folder picker anchored to the more button. */
  onRequestMove?: (session: Session, anchor: HTMLElement) => void;
  onDelete?: (session: Session) => void;
  /** Moves a session dropped on this card into the card's folder. */
  onMoveToFolder?: (sessionId: string, folderId: string | null) => void;
}

function openLabel(session: Session, actions: SessionCardActions): string {
  if (actions.isSessionConnecting?.(session.id)) {
    return "连接中…";
  }
  return "打开终端";
}

function hasMenuActions(actions: SessionCardActions): boolean {
  return Boolean(
    actions.onOpen ||
      actions.onEdit ||
      actions.onDuplicate ||
      actions.onToggleFavorite ||
      actions.onRequestMove ||
      actions.onDelete,
  );
}

function hasSecondaryMenuActions(actions: SessionCardActions): boolean {
  return Boolean(
    actions.onEdit ||
      actions.onDuplicate ||
      actions.onToggleFavorite ||
      actions.onRequestMove ||
      actions.onDelete,
  );
}

function menuEntries(
  session: Session,
  actions: SessionCardActions,
  root: HTMLElement,
  moreButton: HTMLButtonElement,
): MenuEntry[] {
  const entries: MenuEntry[] = [];
  if (actions.onOpen) {
    entries.push({
      label: openLabel(session, actions),
      iconId: "i-terminal",
      disabled: actions.isSessionConnecting?.(session.id) === true,
      onSelect: () => actions.onOpen?.(session, root),
    });
    if (hasSecondaryMenuActions(actions)) {
      entries.push({ separator: true });
    }
  }
  if (actions.onEdit) {
    entries.push({
      label: "编辑",
      iconId: "i-pencil",
      onSelect: () => actions.onEdit?.(session, root),
    });
  }
  if (actions.onDuplicate) {
    entries.push({
      label: "复制会话",
      iconId: "i-copy",
      onSelect: () => actions.onDuplicate?.(session),
    });
  }
  if (actions.onToggleFavorite) {
    entries.push({
      label: session.favorite ? "取消收藏" : "收藏",
      iconId: "i-star",
      onSelect: () => actions.onToggleFavorite?.(session),
    });
  }
  if (actions.onRequestMove) {
    entries.push({
      label: "移动到分组",
      iconId: "i-move",
      onSelect: () => actions.onRequestMove?.(session, moreButton),
    });
  }
  if (actions.onDelete) {
    if (entries.length > 0) {
      entries.push({ separator: true });
    }
    entries.push({
      label: "删除会话",
      iconId: "i-trash",
      danger: true,
      onSelect: () => actions.onDelete?.(session),
    });
  }
  return entries;
}

function focusTargetFor(session: Session, root: HTMLElement): () => HTMLElement | null {
  return () => {
    if (root.isConnected) {
      return root;
    }
    return document.querySelector<HTMLElement>(`[data-session-id="${session.id}"]`);
  };
}

function attachDragInteractions(
  root: HTMLElement,
  session: Session,
  actions: SessionCardActions,
): void {
  if (!actions.onMoveToFolder) {
    return;
  }

  root.draggable = true;
  root.addEventListener("dragstart", (event) => {
    if (!event.dataTransfer) {
      return;
    }
    event.dataTransfer.setData(SESSION_DRAG_TYPE, session.id);
    event.dataTransfer.effectAllowed = "move";
    root.classList.add("is-dragging");
  });
  root.addEventListener("dragend", () => {
    root.classList.remove("is-dragging");
    root.classList.remove("is-drop-target");
  });
  root.addEventListener("dragover", (event) => {
    if (!isSessionDrag(event)) {
      return;
    }
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = "move";
    }
    root.classList.add("is-drop-target");
  });
  root.addEventListener("dragleave", (event) => {
    const next = event.relatedTarget;
    if (next instanceof Node && root.contains(next)) {
      return;
    }
    root.classList.remove("is-drop-target");
  });
  root.addEventListener("drop", (event) => {
    if (!isSessionDrag(event)) {
      return;
    }
    const draggedId = readDraggedSessionId(event);
    root.classList.remove("is-drop-target");
    if (!draggedId || draggedId === session.id) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    actions.onMoveToFolder?.(draggedId, session.folderId);
  });
}

interface SessionMenuPosition {
  anchor?: HTMLElement;
  x?: number;
  y?: number;
}

function openSessionMenu(
  session: Session,
  actions: SessionCardActions,
  root: HTMLElement,
  moreButton: HTMLButtonElement,
  position: SessionMenuPosition,
): void {
  moreButton.setAttribute("aria-expanded", "true");
  openMenu({
    entries: menuEntries(session, actions, root, moreButton),
    anchor: position.anchor,
    x: position.x,
    y: position.y,
    align: "end",
    ariaLabel: "会话操作",
    returnFocus: focusTargetFor(session, root),
    onClose: () => moreButton.setAttribute("aria-expanded", "false"),
  });
}

function attachInteractions(
  root: HTMLElement,
  session: Session,
  actions: SessionCardActions,
  moreButton: HTMLButtonElement,
): void {
  const onOpen = actions.onOpen;
  const openTerminal = (): void => {
    if (!onOpen || actions.isSessionConnecting?.(session.id)) {
      return;
    }
    onOpen(session, root);
  };
  root.tabIndex = 0;
  root.title = onOpen ? "双击打开终端" : "";
  root.addEventListener("dblclick", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest("button")) {
      return;
    }
    openTerminal();
  });
  root.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && event.target === root) {
      event.preventDefault();
      openTerminal();
    }
  });

  if (!hasMenuActions(actions)) {
    moreButton.disabled = true;
    return;
  }

  moreButton.addEventListener("click", (event) => {
    event.stopPropagation();
    openSessionMenu(session, actions, root, moreButton, { anchor: moreButton });
  });

  root.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    event.stopPropagation();
    openSessionMenu(session, actions, root, moreButton, {
      x: event.clientX,
      y: event.clientY,
    });
  });
}

function moreButton(): HTMLButtonElement {
  const button = el("button", "qs-icon-btn sm", [icon("i-more")]);
  button.type = "button";
  button.setAttribute("aria-label", "更多操作");
  button.setAttribute("aria-haspopup", "menu");
  button.setAttribute("aria-expanded", "false");
  return button;
}

/** A grid card for a single session. */
export function createSessionCard(
  session: Session,
  actions: SessionCardActions = {},
): HTMLElement {
  const card = el("article", "qs-session-card");
  card.dataset.color = tintColor(session.color);
  card.dataset.sessionId = session.id;
  const more = moreButton();

  const header = el("div", "qs-session-card__header", [
    el("div", "qs-session-card__icon", [icon("i-server")]),
    el("div", "qs-session-card__titles", [
      el("div", "qs-session-card__title", [session.name]),
      el("div", "qs-session-card__host", [endpoint(session)]),
    ]),
    favoriteStar(session.favorite),
    more,
  ]);

  const connecting = actions.isSessionConnecting?.(session.id) === true;
  const note = noteBadge(session);
  const log = logBadge(session);
  const metaChildren: Node[] = [
    ...(note ? [note] : []),
    ...(log ? [log] : []),
    tagChips(session.tags),
  ];
  if (connecting) {
    metaChildren.push(
      el("span", "qs-session-card__connecting", [icon("i-refresh", "qs-icon"), "连接中…"]),
    );
  }
  metaChildren.push(
    el("span", "qs-session-card__time", [
      formatRecentTime(session.lastConnectedAt),
    ]),
  );
  const meta = el("div", "qs-session-card__meta", metaChildren);
  if (connecting) {
    card.classList.add("is-connecting");
    card.setAttribute("aria-busy", "true");
  }

  card.append(header, meta);
  attachDragInteractions(card, session, actions);
  attachInteractions(card, session, actions, more);
  return card;
}

/** A compact list row for a single session. */
export function createSessionRow(
  session: Session,
  actions: SessionCardActions = {},
): HTMLElement {
  const row = el("article", "qs-session-row");
  row.dataset.color = tintColor(session.color);
  row.dataset.sessionId = session.id;
  const more = moreButton();
  const connecting = actions.isSessionConnecting?.(session.id) === true;
  const note = noteBadge(session);
  const log = logBadge(session);
  if (connecting) {
    row.classList.add("is-connecting");
    row.setAttribute("aria-busy", "true");
  }

  row.append(
    el("div", "qs-session-row__icon", [icon("i-server")]),
    el("span", "qs-session-row__name", [session.name]),
    el("span", "qs-session-row__host", [endpoint(session)]),
    ...(note ? [note] : []),
    ...(log ? [log] : []),
    tagChips(session.tags),
    ...(connecting
      ? [
          el("span", "qs-session-row__connecting", [
            icon("i-refresh", "qs-icon"),
            "连接中…",
          ]),
        ]
      : []),
    el("span", "qs-session-row__time", [formatRecentTime(session.lastConnectedAt)]),
    favoriteStar(session.favorite),
    more,
  );
  attachDragInteractions(row, session, actions);
  attachInteractions(row, session, actions, more);
  return row;
}
