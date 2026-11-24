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

const AUTH_LABELS: Record<string, { icon: string; label: string }> = {
  password: { icon: "i-lock", label: "密码" },
  key: { icon: "i-key", label: "密钥" },
};

function endpoint(session: Session): string {
  return `${session.user}@${session.host}:${session.port}`;
}

function authBadge(session: Session): HTMLElement {
  const auth = AUTH_LABELS[session.authType] ?? AUTH_LABELS.password;
  return el("span", "qs-badge", [icon(auth.icon), auth.label]);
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
  /** Drives the primary button label: 打开终端 vs 切换. */
  isSessionOpen?: (sessionId: string) => boolean;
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
  return actions.isSessionOpen?.(session.id) ? "切换" : "打开终端";
}

/** Wires the primary open-terminal button. */
function attachOpenAction(
  button: HTMLButtonElement,
  session: Session,
  actions: SessionCardActions,
  root: HTMLElement,
): void {
  if (!actions.onOpen || actions.isSessionConnecting?.(session.id)) {
    button.disabled = true;
    return;
  }
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    actions.onOpen?.(session, root);
  });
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
  const onEdit = actions.onEdit;
  root.tabIndex = 0;
  root.title = onEdit ? "双击打开编辑器" : "";
  root.addEventListener("dblclick", (event) => {
    if (!onEdit) {
      return;
    }
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest("button")) {
      return;
    }
    onEdit(session, root);
  });
  root.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && event.target === root && onEdit) {
      event.preventDefault();
      onEdit(session, root);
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

  const meta = el("div", "qs-session-card__meta", [
    authBadge(session),
    tagChips(session.tags),
    el("span", "qs-session-card__time", [formatRecentTime(session.lastConnectedAt)]),
  ]);

  const open = el("button", "qs-btn qs-btn-primary qs-btn-sm", [
    icon("i-play"),
    openLabel(session, actions),
  ]);
  open.type = "button";
  attachOpenAction(open, session, actions, card);

  card.append(header, meta, el("div", "qs-session-card__footer", [open]));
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
  const open = el("button", "qs-btn qs-btn-primary qs-btn-sm", [
    icon("i-play"),
    openLabel(session, actions),
  ]);
  open.type = "button";
  attachOpenAction(open, session, actions, row);

  row.append(
    el("div", "qs-session-row__icon", [icon("i-server")]),
    el("span", "qs-session-row__name", [session.name]),
    el("span", "qs-session-row__host", [endpoint(session)]),
    authBadge(session),
    tagChips(session.tags),
    el("span", "qs-session-row__time", [formatRecentTime(session.lastConnectedAt)]),
    favoriteStar(session.favorite),
    open,
    more,
  );
  attachDragInteractions(row, session, actions);
  attachInteractions(row, session, actions, more);
  return row;
}
