/**
 * Quick-connect parsing and request construction.
 *
 * The parser is pure and intentionally strict: the user must supply a username
 * and a non-ambiguous host, IPv6 literals must be bracketed, and the port (when
 * present) must be a valid TCP port. Secrets stay in the in-memory
 * `QuickConnectInput`; they are never persisted by this module.
 */

import type { AuthType, TestConnectionRequest } from "../ipc/types";

export const DEFAULT_SSH_PORT = 22;
export const QUICK_CONNECT_TIMEOUT_SECONDS = 10;

export interface QuickConnectTarget {
  user: string;
  host: string;
  port: number;
}

export interface QuickConnectParseError {
  error: string;
}

export type QuickConnectParseResult = QuickConnectTarget | QuickConnectParseError;

export interface QuickConnectInput {
  raw: string;
  user: string;
  host: string;
  port: number;
  authType: AuthType;
  /** Newly typed password; memory only. */
  password?: string;
  /** Private-key path for key auth. */
  keyPath?: string;
  /** Newly typed key passphrase; memory only. */
  passphrase?: string;
}

const USER_ERROR = "用户名不能为空，也不能包含空格";
const HOST_ERROR = "主机地址无效；IPv6 请使用 [::1] 形式";
const PORT_ERROR = "端口必须在 1–65535 之间";
const FORMAT_ERROR = "格式应为 user@host:port，例如 deploy@10.0.0.5:22";

function parsePort(value: string): number | null {
  if (!/^\d+$/.test(value)) {
    return null;
  }
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

function validUser(user: string): boolean {
  return user !== "" && !/[\s@]/.test(user);
}

function validPlainHost(host: string): boolean {
  return host !== "" && !/[\s@:]/.test(host);
}

function validIpv6Literal(host: string): boolean {
  return host !== "" && /^[0-9a-fA-F:.]+$/.test(host) && host.includes(":");
}

/**
 * Parses `user@host[:port]` (with bracketed IPv6 support).
 *
 * Port defaults to 22 only when the colon is omitted entirely; an empty or
 * invalid port after a colon is an error.
 */
export function parseQuickConnect(raw: string): QuickConnectParseResult {
  const value = raw.trim();
  if (value === "") {
    return { error: FORMAT_ERROR };
  }

  const at = value.indexOf("@");
  if (at === -1) {
    return { error: FORMAT_ERROR };
  }

  const user = value.slice(0, at);
  const rest = value.slice(at + 1);
  if (!validUser(user)) {
    return { error: USER_ERROR };
  }
  if (rest === "") {
    return { error: HOST_ERROR };
  }

  let host: string;
  let portText: string | null = null;

  if (rest.startsWith("[")) {
    const close = rest.indexOf("]");
    if (close === -1) {
      return { error: HOST_ERROR };
    }
    host = rest.slice(1, close);
    if (!validIpv6Literal(host)) {
      return { error: HOST_ERROR };
    }
    const tail = rest.slice(close + 1);
    if (tail !== "") {
      if (!tail.startsWith(":") || tail.length === 1) {
        return { error: PORT_ERROR };
      }
      portText = tail.slice(1);
    }
  } else {
    const colon = rest.lastIndexOf(":");
    if (colon !== -1) {
      // More than one colon without brackets is ambiguous IPv6.
      if (rest.indexOf(":") !== colon) {
        return { error: HOST_ERROR };
      }
      host = rest.slice(0, colon);
      portText = rest.slice(colon + 1);
    } else {
      host = rest;
    }
    if (!validPlainHost(host)) {
      return { error: HOST_ERROR };
    }
  }

  let port = DEFAULT_SSH_PORT;
  if (portText !== null) {
    const parsed = parsePort(portText);
    if (parsed === null) {
      return { error: PORT_ERROR };
    }
    port = parsed;
  }

  return { user, host, port };
}

/** True when a parse result is a usable target. */
export function isQuickConnectTarget(
  result: QuickConnectParseResult,
): result is QuickConnectTarget {
  return !("error" in result);
}

/**
 * Builds the real `test_connection` request. Blank optional secrets are
 * omitted; `trustNewHost` starts false unless a caller retries after the
 * fingerprint dialog.
 */
export function toQuickConnectRequest(
  input: QuickConnectInput,
  options: { trustNewHost?: boolean; timeoutSeconds?: number } = {},
): TestConnectionRequest {
  const request: TestConnectionRequest = {
    host: input.host,
    port: input.port,
    user: input.user,
    authType: input.authType,
    trustNewHost: options.trustNewHost ?? false,
    timeoutSeconds: options.timeoutSeconds ?? QUICK_CONNECT_TIMEOUT_SECONDS,
    proxyType: "none",
  };

  if (input.authType === "key") {
    const keyPath = input.keyPath?.trim();
    if (keyPath) {
      request.keyPath = keyPath;
    }
    if (input.passphrase) {
      request.passphrase = input.passphrase;
    }
  } else if (input.password) {
    request.password = input.password;
  }

  return request;
}
