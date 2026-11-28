/**
 * Frontend application logging.
 *
 * Explicit calls and uncaught errors are written through the `log_frontend`
 * command into the same rotating application log as the Rust side. Logging
 * must never throw: a failed write is silently dropped so it cannot cause a
 * second failure inside an error handler.
 */

import { api } from "../ipc/commands";

export type AppLogLevel = "trace" | "debug" | "info" | "warn" | "error";

/** Receives one application log entry. */
export type AppLogSink = (
  level: AppLogLevel,
  message: string,
  context?: unknown,
) => void;

/** Matches the backend's 4 KiB cap so global errors stay bounded. */
const MAX_GLOBAL_ERROR_MESSAGE = 4096;

let installed = false;

/** Writes one frontend log entry; failures are ignored. */
export function logFrontend(
  level: AppLogLevel,
  message: string,
  context?: unknown,
): void {
  let serialized: string | undefined;
  if (context !== undefined) {
    try {
      serialized = JSON.stringify(context);
    } catch {
      // Circular or otherwise unserializable context degrades to text.
      serialized = String(context);
    }
  }
  void api.logFrontend(level, message, serialized).catch(() => {});
}

function truncate(message: string): string {
  return message.length > MAX_GLOBAL_ERROR_MESSAGE
    ? message.slice(0, MAX_GLOBAL_ERROR_MESSAGE)
    : message;
}

function describeRejection(reason: unknown): string {
  if (reason instanceof Error) {
    return reason.message || reason.name || "未捕获的 Promise 拒绝";
  }
  if (typeof reason === "string") {
    return reason;
  }
  try {
    return JSON.stringify(reason) ?? String(reason);
  } catch {
    return String(reason);
  }
}

/**
 * Logs uncaught errors and unhandled promise rejections once per page.
 *
 * Repeated calls are ignored; the first sink wins so the app can install the
 * default logger at boot without tests or previews stacking handlers.
 */
export function installGlobalErrorLogging(sink: AppLogSink = logFrontend): void {
  if (installed) {
    return;
  }
  installed = true;

  window.addEventListener("error", (event) => {
    sink("error", truncate(event.message || "未捕获的脚本错误"), {
      source: "window.error",
    });
  });

  window.addEventListener("unhandledrejection", (event) => {
    const reason = (event as PromiseRejectionEvent).reason;
    sink("error", truncate(describeRejection(reason)), {
      source: "unhandledrejection",
    });
  });
}
