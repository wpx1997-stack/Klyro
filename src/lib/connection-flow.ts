/**
 * Connection-test orchestration shared by the editor, quick connect and the
 * session cards.
 *
 * `runConnectionTest` performs a real `test_connection` call. Only an
 * `unknown_host_key` error can be retried, and only after the caller's
 * fingerprint confirmation resolves `true`. Host-key mismatches are hard
 * failures and never reach the confirmation step.
 */

import { toIpcError, type IpcError } from "../ipc/errors";
import type {
  Session,
  TestConnectionRequest,
  TestConnectionResult,
  TrustedHostKey,
  UnknownHostKeyDetails,
} from "../ipc/types";

export type HostKeyInfo = UnknownHostKeyDetails;

/** 10 saved jump sessions plus the target can each ask once. */
export const MAX_TRUST_PROMPTS = 11;

export interface ConnectionTestDeps {
  test(request: TestConnectionRequest): Promise<TestConnectionResult>;
  confirmHostKey(info: HostKeyInfo): Promise<boolean>;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function validPort(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535
    ? value
    : null;
}

/**
 * Reads the host-key information from `IpcError.details`, falling back to the
 * requested target for a missing host/port. Returns `null` when the details are
 * malformed or omit the fingerprint, so callers cannot show an empty or
 * misleading trust dialog.
 */
export function hostKeyInfoFromError(
  error: IpcError,
  request: { host: string; port: number },
): HostKeyInfo | null {
  const details = error.details;
  if (typeof details !== "object" || details === null) {
    return null;
  }
  const record = details as Record<string, unknown>;
  const fingerprint = nonEmptyString(record.fingerprint);
  if (!fingerprint) {
    return null;
  }
  return {
    host: nonEmptyString(record.host) ?? request.host,
    port: validPort(record.port) ?? request.port,
    fingerprint,
  };
}

function sameHostKey(left: TrustedHostKey, right: TrustedHostKey): boolean {
  return (
    left.host === right.host &&
    left.port === right.port &&
    left.fingerprint === right.fingerprint
  );
}

/**
 * Tests a connection, confirming each unknown host key by exact fingerprint.
 *
 * A chain retries until every hop and the target are known. The accumulated
 * list ensures a retry never learns a key the user did not see. Rejected trust
 * rethrows the original `unknown_host_key` error. Any other error (including
 * `host_key_mismatch`) is thrown unchanged.
 */
export async function runConnectionTest(
  request: TestConnectionRequest,
  deps: ConnectionTestDeps,
): Promise<TestConnectionResult> {
  let trusted = [...request.trustedHosts];
  for (;;) {
    try {
      return await deps.test({ ...request, trustedHosts: trusted });
    } catch (error) {
      const ipcError = toIpcError(error);
      if (ipcError.code !== "unknown_host_key") {
        throw ipcError;
      }

      const info = hostKeyInfoFromError(ipcError, request);
      if (!info) {
        throw ipcError;
      }
      if (trusted.some((entry) => sameHostKey(entry, info))) {
        // The backend still considers this key unknown after we asked to
        // learn it; prompting again would loop forever.
        throw ipcError;
      }
      if (trusted.length >= MAX_TRUST_PROMPTS) {
        throw ipcError;
      }

      const accepted = await deps.confirmHostKey(info);
      if (!accepted) {
        throw ipcError;
      }
      trusted = [...trusted, info];
    }
  }
}

/**
 * Builds a test request for a saved session. Secrets are intentionally absent:
 * the backend resolves them from the credential store via `sessionId`.
 */
export function testRequestFromSession(session: Session): TestConnectionRequest {
  const request: TestConnectionRequest = {
    sessionId: session.id,
    host: session.host,
    port: session.port,
    user: session.user,
    authType: session.authType,
    timeoutSeconds: session.timeout,
    proxyType: session.proxyType,
    jumpSessions: [...session.jumpSessions],
    trustedHosts: [],
  };
  if (session.authType === "key" && session.keyPath) {
    request.keyPath = session.keyPath;
  }
  if (session.proxyHost) {
    request.proxyHost = session.proxyHost;
  }
  if (session.proxyPort !== null) {
    request.proxyPort = session.proxyPort;
  }
  if (session.proxyUsername) {
    request.proxyUsername = session.proxyUsername;
  }
  return request;
}
