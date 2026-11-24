/**
 * Startup command construction for a freshly opened or reconnected terminal.
 *
 * Commands are sent through the normal `terminal_write` channel after the
 * first PTY output arrives (design §7.6): the heuristic gives the shell time
 * to become ready without parsing prompts or exit codes.
 */

import type { Session } from "../ipc/types";

/**
 * Quotes a path for a POSIX shell using single quotes.
 *
 * Every embedded single quote becomes `'\''`, which closes the quoted string,
 * emits an escaped quote and reopens it. Newlines and `$` are safe inside the
 * quotes.
 */
export function shellQuote(path: string): string {
  return `'${path.replace(/'/g, "'\\''")}'`;
}

/**
 * Returns the commands to send after the first successful connect of a tab.
 *
 * `defaultPath` is sent on every connect, including reconnects (so a manual
 * `cd` is undone). `startCommand` runs only on the first successful connect of
 * a tab to avoid repeating side effects. Both are skipped when null/blank.
 * `startCommand` is deliberately sent raw: it is a user-authored shell command,
 * not a path.
 */
export function startupCommands(
  session: Session,
  firstConnect: boolean,
): string[] {
  const commands: string[] = [];

  if (session.defaultPath && session.defaultPath.trim() !== "") {
    commands.push(`cd -- ${shellQuote(session.defaultPath)}`);
  }
  if (
    firstConnect &&
    session.startCommand &&
    session.startCommand.trim() !== ""
  ) {
    commands.push(session.startCommand);
  }

  return commands;
}
