/**
 * Session card (grid) and session row (list) components.
 *
 * Double-clicking a card/row or pressing Enter (while it is focused) opens the
 * editor; the more menu currently exposes only "编辑". Test-connection and the
 * remaining menu actions stay disabled until later tasks.
 */

import { el, icon } from "../lib/dom";
import type { Session } from "../ipc/types";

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

function disabledIconButton(iconId: string, label: string): HTMLButtonElement {
  const button = el("button", "qs-icon-btn sm", [icon(iconId)]);
  button.type = "button";
  button.disabled = true;
  button.setAttribute("aria-label", label);
  return button;
}

export interface SessionCardActions {
  /**
   * Opens the editor. The second argument is the card/row that triggered the
   * action, captured before any menu is removed so focus can be restored.
   */
  onEdit?: (session: Session, trigger?: HTMLElement) => void;
}

function attachEditInteractions(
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

  if (!onEdit) {
    moreButton.disabled = true;
    return;
  }

  let menu: HTMLElement | null = null;
  let closeMenu: (() => void) | null = null;

  moreButton.addEventListener("click", (event) => {
    event.stopPropagation();
    if (menu) {
      closeMenu?.();
      return;
    }

    menu = el("div", "qs-card-menu");
    menu.setAttribute("role", "menu");
    const editItem = el("button", "qs-card-menu__item", [icon("i-pencil"), "编辑"]);
    editItem.type = "button";
    editItem.setAttribute("role", "menuitem");
    editItem.addEventListener("click", (event) => {
      event.stopPropagation();
      const trigger = root;
      closeMenu?.();
      onEdit(session, trigger);
    });
    menu.append(editItem);
    root.append(menu);

    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null;
      if (target && (menu?.contains(target) || moreButton.contains(target))) {
        return;
      }
      closeMenu?.();
    };
    const onKeydown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        closeMenu?.();
      }
    };

    closeMenu = (): void => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeydown);
      menu?.remove();
      menu = null;
      closeMenu = null;
      moreButton.setAttribute("aria-expanded", "false");
    };

    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeydown);
    moreButton.setAttribute("aria-expanded", "true");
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

  const test = el("button", "qs-btn qs-btn-secondary qs-btn-sm", [icon("i-zap"), "测试连接"]);
  test.type = "button";
  test.disabled = true;

  card.append(header, meta, el("div", "qs-session-card__footer", [test]));
  attachEditInteractions(card, session, actions, more);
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

  if (!actions.onEdit) {
    more.disabled = true;
  }

  row.append(
    el("div", "qs-session-row__icon", [icon("i-server")]),
    el("span", "qs-session-row__name", [session.name]),
    el("span", "qs-session-row__host", [endpoint(session)]),
    authBadge(session),
    tagChips(session.tags),
    el("span", "qs-session-row__time", [formatRecentTime(session.lastConnectedAt)]),
    favoriteStar(session.favorite),
    disabledIconButton("i-zap", "测试连接"),
    more,
  );
  attachEditInteractions(row, session, actions, more);
  return row;
}
