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
    requiresInput: false,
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
