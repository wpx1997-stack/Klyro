/**
 * Pure selectors over the app state. No DOM, no IPC — just derived views used
 * by the session-manager screen.
 */

import type { AppState } from "../store/app-store";
import type { Session } from "../ipc/types";

function matchesSearch(session: Session, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) {
    return true;
  }
  const hay = [session.name, session.host, session.user, ...session.tags, session.note ?? ""];
  return hay.some((part) => part.toLowerCase().includes(q));
}

function lastConnectedTime(session: Session): number {
  if (!session.lastConnectedAt) {
    return -Infinity;
  }
  const time = Date.parse(session.lastConnectedAt);
  return Number.isNaN(time) ? -Infinity : time;
}

/** Sessions with a `lastConnectedAt`, newest first (excludes nulls). */
function byRecentDesc(sessions: readonly Session[]): Session[] {
  return [...sessions]
    .filter((session) => session.lastConnectedAt !== null)
    .sort((a, b) => lastConnectedTime(b) - lastConnectedTime(a));
}

/** Most recently connected sessions, sorted descending and capped at `limit`. */
export function recentSessions(state: Readonly<AppState>, limit: number): Session[] {
  return byRecentDesc(state.sessions).slice(0, limit);
}

/** Sessions marked as favorites. */
export function favoriteSessions(state: Readonly<AppState>): Session[] {
  return state.sessions.filter((session) => session.favorite);
}

/** Sessions matching the current filter and search query. */
export function visibleSessions(state: Readonly<AppState>): Session[] {
  const matched = state.sessions.filter((session) => matchesSearch(session, state.search));
  switch (state.filter) {
    case "recent":
      return byRecentDesc(matched);
    case "favorites":
      return matched.filter((session) => session.favorite);
    case "ungrouped":
      return matched.filter((session) => session.folderId === null);
    case "all":
      return matched;
    default:
      return matched.filter((session) => session.folderId === state.filter);
  }
}

/** Counts sessions for `all`, `recent`, `favorites` and each folder. */
export function folderCounts(state: Readonly<AppState>): Record<string, number> {
  const counts: Record<string, number> = {
    all: state.sessions.length,
    recent: byRecentDesc(state.sessions).length,
    favorites: favoriteSessions(state).length,
    ungrouped: state.sessions.filter((session) => session.folderId === null).length,
  };
  for (const folder of state.folders) {
    counts[folder.id] = state.sessions.filter((s) => s.folderId === folder.id).length;
  }
  return counts;
}
