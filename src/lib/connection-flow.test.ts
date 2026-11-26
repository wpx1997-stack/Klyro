import { describe, expect, it, vi } from "vitest";
import { IpcError } from "../ipc/errors";
import type { Session, TestConnectionRequest, TestConnectionResult } from "../ipc/types";
import {
  runConnectionTest,
  testRequestFromSession,
  type ConnectionTestDeps,
} from "./connection-flow";

function sampleRequest(): TestConnectionRequest {
  return {
    host: "10.0.0.5",
    port: 22,
    user: "deploy",
    authType: "password",
    password: "secret",
    trustNewHost: false,
    timeoutSeconds: 10,
    proxyType: "none",
  };
}

function okResult(): TestConnectionResult {
  return { ok: true, latencyMs: 12, host: "10.0.0.5", port: 22 };
}

function unknownHostError(): IpcError {
  return new IpcError("unknown_host_key", "未知主机密钥", {
    host: "10.0.0.5",
    port: 22,
    fingerprint: "SHA256:abc123",
  });
}

function mismatchError(): IpcError {
  return new IpcError("host_key_mismatch", "主机密钥不匹配");
}

describe("runConnectionTest", () => {
  it("retries only after trust is confirmed", async () => {
    const calls: boolean[] = [];
    const deps: ConnectionTestDeps = {
      test: async (request) => {
        calls.push(request.trustNewHost);
        if (!request.trustNewHost) {
          throw unknownHostError();
        }
        return okResult();
      },
      confirmHostKey: async () => true,
    };

    await expect(runConnectionTest(sampleRequest(), deps)).resolves.toEqual(okResult());
    expect(calls).toEqual([false, true]);
  });

  it("passes the fingerprint details to the confirmation step", async () => {
    const confirmHostKey = vi.fn(async () => true);
    const deps: ConnectionTestDeps = {
      test: async (request) => {
        if (!request.trustNewHost) {
          throw unknownHostError();
        }
        return okResult();
      },
      confirmHostKey,
    };

    await runConnectionTest(sampleRequest(), deps);
    expect(confirmHostKey).toHaveBeenCalledWith({
      host: "10.0.0.5",
      port: 22,
      fingerprint: "SHA256:abc123",
    });
  });

  it("throws the unknown-host error without retrying when trust is rejected", async () => {
    const test = vi.fn(async () => {
      throw unknownHostError();
    });
    const deps: ConnectionTestDeps = {
      test,
      confirmHostKey: async () => false,
    };

    await expect(runConnectionTest(sampleRequest(), deps)).rejects.toMatchObject({
      code: "unknown_host_key",
    });
    expect(test).toHaveBeenCalledTimes(1);
  });

  it("does not offer trust for a host key mismatch", async () => {
    const confirmHostKey = vi.fn(async () => true);
    const deps: ConnectionTestDeps = {
      test: async () => {
        throw mismatchError();
      },
      confirmHostKey,
    };

    await expect(runConnectionTest(sampleRequest(), deps)).rejects.toMatchObject({
      code: "host_key_mismatch",
    });
    expect(confirmHostKey).not.toHaveBeenCalled();
  });

  it("hard-fails unknown-host errors with missing or malformed details", async () => {
    for (const details of [
      undefined,
      {},
      { host: "10.0.0.5", port: 22 },
      { fingerprint: 42 },
      { localPort: 22, remotePort: 22, keyType: "ssh-ed25519" },
    ]) {
      const confirmHostKey = vi.fn(async () => true);
      const deps: ConnectionTestDeps = {
        test: async () => {
          throw new IpcError("unknown_host_key", "未知主机密钥", details);
        },
        confirmHostKey,
      };

      await expect(runConnectionTest(sampleRequest(), deps)).rejects.toMatchObject({
        code: "unknown_host_key",
      });
      expect(confirmHostKey).not.toHaveBeenCalled();
    }
  });

  it("falls back to the request target when only host/port details are missing", async () => {
    const confirmHostKey = vi.fn(async () => true);
    const deps: ConnectionTestDeps = {
      test: async (request) => {
        if (!request.trustNewHost) {
          throw new IpcError("unknown_host_key", "未知主机密钥", {
            fingerprint: "SHA256:abc123",
          });
        }
        return okResult();
      },
      confirmHostKey,
    };

    await runConnectionTest(sampleRequest(), deps);
    expect(confirmHostKey).toHaveBeenCalledWith({
      host: "10.0.0.5",
      port: 22,
      fingerprint: "SHA256:abc123",
    });
  });

  it("propagates non-host-key errors without confirming", async () => {
    const confirmHostKey = vi.fn(async () => true);
    const deps: ConnectionTestDeps = {
      test: async () => {
        throw new IpcError("auth", "认证失败");
      },
      confirmHostKey,
    };

    await expect(runConnectionTest(sampleRequest(), deps)).rejects.toMatchObject({
      code: "auth",
    });
    expect(confirmHostKey).not.toHaveBeenCalled();
  });
});

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: "s-1",
    name: "prod",
    folderId: null,
    host: "10.0.0.5",
    port: 2222,
    user: "deploy",
    authType: "key",
    keyPath: "C:/keys/id_ed25519",
    proxyType: "none",
    proxyHost: null,
    proxyPort: null,
    proxyUsername: null,
    jumpHost: null,
    jumpSessions: [],
    keepalive: 30,
    timeout: 15,
    autoReconnect: true,
    defaultPath: null,
    startCommand: null,
    logEnabled: true,
    tags: [],
    note: null,
    color: "blue",
    favorite: false,
    lastConnectedAt: null,
    createdAt: "2026-11-24T00:00:00Z",
    updatedAt: "2026-11-24T00:00:00Z",
    forwards: [],
    credentialState: "present",
    proxyCredentialState: "not_required",
    ...overrides,
  };
}

describe("testRequestFromSession", () => {
  it("builds a request that lets the backend resolve stored secrets", () => {
    const request = testRequestFromSession(makeSession());
    expect(request).toEqual({
      sessionId: "s-1",
      host: "10.0.0.5",
      port: 2222,
      user: "deploy",
      authType: "key",
      keyPath: "C:/keys/id_ed25519",
      trustNewHost: false,
      timeoutSeconds: 15,
      proxyType: "none",
    });
    expect(request.password).toBeUndefined();
    expect(request.passphrase).toBeUndefined();
  });

  it("keeps proxy and jump-host settings so the backend can report unsupported", () => {
    const request = testRequestFromSession(
      makeSession({ proxyType: "socks5", jumpHost: "jump@gateway:22" }),
    );
    expect(request.proxyType).toBe("socks5");
    expect(request.jumpHost).toBe("jump@gateway:22");
  });
});
