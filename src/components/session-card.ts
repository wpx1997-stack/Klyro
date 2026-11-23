/**
 * Session card (grid) and session row (list) components. Display-only: the
 * test-connection and more-menu controls are disabled until later tasks.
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
  for (const tag of tags.slice(0, 3)) {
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

/** A grid card for a single session. */
export function createSessionCard(session: Session): HTMLElement {
  const card = el("article", "qs-session-card");
  card.dataset.color = tintColor(session.color);

  const header = el("div", "qs-session-card__header", [
    el("div", "qs-session-card__icon", [icon("i-server")]),
    el("div", "qs-session-card__titles", [
      el("div", "qs-session-card__title", [session.name]),
      el("div", "qs-session-card__host", [endpoint(session)]),
    ]),
    favoriteStar(session.favorite),
    disabledIconButton("i-more", "更多操作"),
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
  return card;
}

/** A compact list row for a single session. */
export function createSessionRow(session: Session): HTMLElement {
  const row = el("article", "qs-session-row");
  row.dataset.color = tintColor(session.color);

  row.append(
    el("div", "qs-session-row__icon", [icon("i-server")]),
    el("span", "qs-session-row__name", [session.name]),
    el("span", "qs-session-row__host", [endpoint(session)]),
    authBadge(session),
    tagChips(session.tags),
    el("span", "qs-session-row__time", [formatRecentTime(session.lastConnectedAt)]),
    favoriteStar(session.favorite),
    disabledIconButton("i-zap", "测试连接"),
    disabledIconButton("i-more", "更多操作"),
  );
  return row;
}
