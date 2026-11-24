/**
 * Automatic reconnect policy.
 *
 * A dropped connection is retried only for `network`/`unknown` closes when the
 * session opted in. `user` closes and clean remote exits are never retried, and
 * the backoff is capped at three attempts (1s / 2s / 4s).
 */

import type { TerminalCloseCause } from "../ipc/types";

/** Maximum number of automatic reconnect attempts per disconnect. */
export const MAX_RECONNECT_ATTEMPTS = 3;

/**
 * True when another automatic attempt is allowed.
 *
 * `attempt` is the number of automatic reconnects already scheduled for the
 * current disconnect (zero initially), so attempts 0, 1 and 2 are allowed and
 * the fourth attempt is refused.
 */
export function shouldAutoReconnect(
  cause: TerminalCloseCause,
  attempt: number,
  enabled: boolean,
): boolean {
  if (!enabled) {
    return false;
  }
  if (cause !== "network" && cause !== "unknown") {
    return false;
  }
  return attempt < MAX_RECONNECT_ATTEMPTS;
}

/**
 * Backoff before the given 1-based automatic attempt: 1s, 2s, then 4s.
 * Values outside 1–3 are clamped instead of throwing.
 */
export function reconnectDelayMs(attempt: number): number {
  const index = Math.min(Math.max(Math.trunc(attempt), 1), 3) - 1;
  return [1000, 2000, 4000][index];
}
