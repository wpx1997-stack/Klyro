/**
 * Minimal Chrome DevTools Protocol helper for the release probes.
 *
 * The WebView2 runtime exposes the same `/json/list` + WebSocket endpoint as
 * Chrome when the app is started with `--remote-debugging-port`. Node's global
 * `WebSocket` (Node >= 22) is used so these scripts need no dependencies.
 */

import process from "node:process";

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_INTERVAL_MS = 250;

/** Polls `/json/list` until a page target with a debugger URL is available. */
export async function waitForPage(
  port,
  { timeoutMs = DEFAULT_TIMEOUT_MS, intervalMs = DEFAULT_INTERVAL_MS } = {},
) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (response.ok) {
        const targets = await response.json();
        const page = targets.find(
          (target) => target.type === "page" && target.webSocketDebuggerUrl,
        );
        if (page) {
          return page;
        }
      }
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  const suffix = lastError ? `: ${lastError.message}` : "";
  throw new Error(`CDP page target not available on port ${port}${suffix}`);
}

/**
 * Connects to the first page target on `port`.
 *
 * Returns `{ page, evaluate, close }`; `evaluate` runs an expression in the
 * page and resolves its JSON value (`awaitPromise` is enabled).
 */
export async function connect(port, options = {}) {
  const page = await waitForPage(port, options);
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener(
      "error",
      () =>
        reject(
          new Error(`CDP websocket failed: ${page.webSocketDebuggerUrl}`),
        ),
      { once: true },
    );
  });

  let sequence = 0;
  const pending = new Map();
  socket.addEventListener("message", (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    if (typeof message.id !== "number") {
      return;
    }
    const entry = pending.get(message.id);
    if (!entry) {
      return;
    }
    pending.delete(message.id);
    if (message.error) {
      entry.reject(new Error(message.error.message ?? "CDP error"));
    } else {
      entry.resolve(message.result);
    }
  });

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++sequence;
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });

  return {
    page,
    async evaluate(expression) {
      const result = await send("Runtime.evaluate", {
        expression,
        returnByValue: true,
        awaitPromise: true,
      });
      if (result.exceptionDetails) {
        const detail =
          result.exceptionDetails.exception?.description ??
          result.exceptionDetails.text ??
          "CDP evaluation failed";
        throw new Error(detail);
      }
      return result.result?.value;
    },
    async close() {
      try {
        socket.close();
      } catch {
        // Already closed; nothing to clean up.
      }
    },
  };
}

/** Parses `--name value` flags from argv, returning `fallback` when absent. */
export function numericOption(argv, name, fallback) {
  const index = argv.indexOf(`--${name}`);
  if (index < 0 || index + 1 >= argv.length) {
    return fallback;
  }
  const value = Number(argv[index + 1]);
  return Number.isFinite(value) ? value : fallback;
}

/** Positional arguments (everything that is not a flag or flag value). */
export function positionalArgs(argv) {
  const values = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg.startsWith("--")) {
      index += 1;
      continue;
    }
    values.push(arg);
  }
  return values;
}

/** Default probe port; also used by startup.mjs and marks.mjs. */
export const DEFAULT_CDP_PORT = Number(
  process.env.QS_PERF_CDP_PORT ?? 9223,
);
