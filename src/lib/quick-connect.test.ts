import { describe, expect, it } from "vitest";
import {
  parseQuickConnect,
  toQuickConnectRequest,
  type QuickConnectInput,
} from "./quick-connect";

describe("parseQuickConnect", () => {
  it("parses user@host:port", () => {
    expect(parseQuickConnect("deploy@10.0.0.5:2222")).toEqual({
      user: "deploy",
      host: "10.0.0.5",
      port: 2222,
    });
  });

  it("defaults the port to 22", () => {
    expect(parseQuickConnect("root@example.com")).toEqual({
      user: "root",
      host: "example.com",
      port: 22,
    });
  });

  it("parses bracketed IPv6 addresses", () => {
    expect(parseQuickConnect("root@[::1]:2222")).toEqual({
      user: "root",
      host: "::1",
      port: 2222,
    });
    expect(parseQuickConnect("root@[2001:db8::1]")).toEqual({
      user: "root",
      host: "2001:db8::1",
      port: 22,
    });
  });

  it("trims surrounding whitespace", () => {
    expect(parseQuickConnect("  ops@gateway:2200  ")).toEqual({
      user: "ops",
      host: "gateway",
      port: 2200,
    });
  });

  it("rejects missing user, host or port", () => {
    for (const raw of ["", "   ", "example.com", "@example.com", "root@", "root@:22"]) {
      expect("error" in parseQuickConnect(raw)).toBe(true);
    }
  });

  it("rejects invalid ports", () => {
    for (const raw of [
      "root@host:0",
      "root@host:70000",
      "root@host:abc",
      "root@host:",
      "root@host:22.5",
    ]) {
      expect("error" in parseQuickConnect(raw)).toBe(true);
    }
  });

  it("rejects ambiguous or malformed IPv6 without brackets", () => {
    for (const raw of [
      "root@::1",
      "root@::1:22",
      "root@[::1",
      "root@[::1]22",
      "root@[::1]:abc",
    ]) {
      expect("error" in parseQuickConnect(raw)).toBe(true);
    }
  });

  it("rejects whitespace inside the user or host", () => {
    expect("error" in parseQuickConnect("ro ot@host")).toBe(true);
    expect("error" in parseQuickConnect("root@ho st")).toBe(true);
  });
});

function input(overrides: Partial<QuickConnectInput> = {}): QuickConnectInput {
  return {
    raw: "qs@127.0.0.1:2222",
    user: "qs",
    host: "127.0.0.1",
    port: 2222,
    authType: "password",
    ...overrides,
  };
}

describe("toQuickConnectRequest", () => {
  it("builds a password test request that starts without trusting the host", () => {
    const request = toQuickConnectRequest(input({ password: "qs-test" }));
    expect(request).toEqual({
      host: "127.0.0.1",
      port: 2222,
      user: "qs",
      authType: "password",
      password: "qs-test",
      trustNewHost: false,
      timeoutSeconds: 10,
      proxyType: "none",
    });
  });

  it("keeps key auth material out of a password request", () => {
    const request = toQuickConnectRequest(
      input({ authType: "password", password: "secret", keyPath: "C:/key" }),
    );
    expect(request.password).toBe("secret");
    expect(request.keyPath).toBeUndefined();
  });

  it("includes the key path and optional passphrase for key auth", () => {
    const request = toQuickConnectRequest(
      input({ authType: "key", keyPath: "C:/keys/id_ed25519", passphrase: "phrase" }),
    );
    expect(request.authType).toBe("key");
    expect(request.keyPath).toBe("C:/keys/id_ed25519");
    expect(request.passphrase).toBe("phrase");
    expect(request.password).toBeUndefined();
  });

  it("omits a blank passphrase and accepts explicit trust/timeout options", () => {
    const request = toQuickConnectRequest(
      input({ authType: "key", keyPath: "C:/keys/id_ed25519", passphrase: "" }),
      { trustNewHost: true, timeoutSeconds: 30 },
    );
    expect(request.passphrase).toBeUndefined();
    expect(request.trustNewHost).toBe(true);
    expect(request.timeoutSeconds).toBe(30);
  });
});
