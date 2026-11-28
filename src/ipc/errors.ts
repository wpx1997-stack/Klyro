/**
 * IPC error normalization. The Rust layer serializes errors as
 * `{ code, message, details }`; anything else (network/IPC failure, thrown
 * `Error`) is mapped to an `internal` error.
 */

import type { CommandError } from "./types";

export class IpcError extends Error {
  readonly code: string;
  readonly details?: unknown;

  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.name = "IpcError";
    this.code = code;
    this.details = details;
  }
}

function isCommandError(value: unknown): value is CommandError {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return typeof record.code === "string" && typeof record.message === "string";
}

/** User-facing text for failures that carry no structured command error. */
const UNKNOWN_ERROR_MESSAGE = "发生未知错误，请查看应用日志";

/** Converts an arbitrary rejection value into a typed `IpcError`. */
export function toIpcError(error: unknown): IpcError {
  if (error instanceof IpcError) {
    return error;
  }
  if (isCommandError(error)) {
    return new IpcError(error.code, error.message, error.details);
  }
  // The raw text is kept in `details` for diagnostics only; it may contain
  // technical wording that is not suitable for a toast or dialog.
  const raw = error instanceof Error ? error.message : String(error);
  return new IpcError("internal", UNKNOWN_ERROR_MESSAGE, raw);
}
