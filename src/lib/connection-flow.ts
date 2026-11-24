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
  UnknownHostKeyDetails,
} from "../ipc/types";

export type HostKeyInfo = UnknownHostKeyDetails;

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

/**
 * Tests a connection, asking the user to trust an unknown host key once.
 *
 * Accepted trust retries the same request with `trustNewHost: true`. Rejected
 * trust rethrows the original `unknown_host_key` error. Any other error
 * (including `host_key_mismatch`) is thrown unchanged.
 */
export async function runConnectionTest(
  request: TestConnectionRequest,
  deps: ConnectionTestDeps,
): Promise<TestConnectionResult> {
  try {
    return await deps.test(request);
  } catch (error) {
    const ipcError = toIpcError(error);
    if (ipcError.code !== "unknown_host_key") {
      throw ipcError;
    }

    const info = hostKeyInfoFromError(ipcError, request);
    if (!info) {
      throw ipcError;
    }

    const trusted = await deps.confirmHostKey(info);
    if (!trusted) {
      throw ipcError;
    }

    return deps.test({ ...request, trustNewHost: true });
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
    trustNewHost: false,
    timeoutSeconds: session.timeout,
    proxyType: session.proxyType,
  };
  if (session.authType === "key" && session.keyPath) {
    request.keyPath = session.keyPath;
  }
  if (session.jumpHost) {
    request.jumpHost = session.jumpHost;
  }
  return request;
}
