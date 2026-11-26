/**
 * Display model shared by built-in and user snippets.
 *
 * Built-ins are read-only catalog entries; user snippets are persisted. The
 * popover renders both through this shape, and the send layer uses `source`
 * to skip usage tracking for built-ins.
 */

import type { Snippet } from "../ipc/types";
import type { BuiltinSnippet } from "./builtin-snippets";

export type QuickCommandSource = "builtin" | "user";

/**
 * A `<placeholder>` token. Requiring a closing `>` and no whitespace keeps
 * ordinary shell redirection (`cmd < file`) from disabling the Run action.
 */
const INPUT_PLACEHOLDER = /<[^<>\s]+>/;

export function commandNeedsInput(command: string): boolean {
  return INPUT_PLACEHOLDER.test(command);
}

export interface QuickCommand {
  id: string;
  name: string;
  command: string;
  category: string;
  description: string;
  source: QuickCommandSource;
  requiresInput: boolean;
}

export function fromUserSnippet(snippet: Snippet): QuickCommand {
  return {
    id: snippet.id,
    name: snippet.name,
    command: snippet.command,
    category: snippet.category,
    description: snippet.description,
    source: "user",
    requiresInput: commandNeedsInput(snippet.command),
  };
}

export function fromBuiltinSnippet(snippet: BuiltinSnippet): QuickCommand {
  return {
    id: snippet.id,
    name: snippet.name,
    command: snippet.command,
    category: snippet.category,
    description: snippet.description,
    source: "builtin",
    requiresInput: snippet.requiresInput,
  };
}
