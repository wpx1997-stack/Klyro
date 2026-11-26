import { describe, expect, it } from "vitest";
import type { Session } from "../ipc/types";
import { shellQuote, startupCommands } from "./startup";

function session(overrides: Partial<Session> = {}): Session {
  return {
    id: "s1",
    name: "生产服务器",
    folderId: null,
    host: "10.0.0.8",
    port: 22,
    user: "deploy",
    authType: "password",
    keyPath: null,
    proxyType: "none",
    proxyHost: null,
    proxyPort: null,
    proxyUsername: null,
    jumpHost: null,
    jumpSessions: [],
    keepalive: 30,
    timeout: 10,
    autoReconnect: false,
    defaultPath: null,
    startCommand: null,
    logEnabled: false,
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

describe("shellQuote", () => {
  it("quotes paths for posix shells", () => {
    expect(shellQuote("/tmp/a b'c")).toBe("'/tmp/a b'\\''c'");
  });

  it("quotes simple paths and spaces", () => {
    expect(shellQuote("/srv/app")).toBe("'/srv/app'");
    expect(shellQuote("/srv/my app")).toBe("'/srv/my app'");
  });

  it("escapes every single quote", () => {
    expect(shellQuote("it's a 'test'")).toBe("'it'\\''s a '\\''test'\\'''");
  });
});

describe("startupCommands", () => {
  it("sends defaultPath every time and startCommand only first", () => {
    const current = session({ defaultPath: "/srv/app", startCommand: "tmux" });

    expect(startupCommands(current, true)).toEqual([
      "cd -- '/srv/app'",
      "tmux",
    ]);
    expect(startupCommands(current, false)).toEqual(["cd -- '/srv/app'"]);
  });

  it("skips empty values and keeps startCommand raw", () => {
    expect(
      startupCommands(
        session({ defaultPath: "", startCommand: "  " }),
        true,
      ),
    ).toEqual([]);
    expect(
      startupCommands(
        session({ defaultPath: null, startCommand: "tmux attach -t dev" }),
        true,
      ),
    ).toEqual(["tmux attach -t dev"]);
  });

  it("skips whitespace-only paths but preserves the raw path", () => {
    expect(startupCommands(session({ defaultPath: "   " }), false)).toEqual([]);
    expect(startupCommands(session({ defaultPath: "/srv/my app" }), false)).toEqual([
      "cd -- '/srv/my app'",
    ]);
  });
});
