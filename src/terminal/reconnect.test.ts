import { describe, expect, it } from "vitest";
import { reconnectDelayMs, shouldAutoReconnect } from "./reconnect";

describe("shouldAutoReconnect", () => {
  it("stops auto reconnect on remote exit", () => {
    expect(shouldAutoReconnect("remote_exit", 1, true)).toBe(false);
    expect(shouldAutoReconnect("network", 1, true)).toBe(true);
    expect(shouldAutoReconnect("network", 3, true)).toBe(false);
  });

  it("only retries network and unknown causes", () => {
    expect(shouldAutoReconnect("user", 0, true)).toBe(false);
    expect(shouldAutoReconnect("unknown", 0, true)).toBe(true);
    expect(shouldAutoReconnect("remote_exit", 0, true)).toBe(false);
  });

  it("requires the session setting", () => {
    expect(shouldAutoReconnect("network", 0, false)).toBe(false);
    expect(shouldAutoReconnect("unknown", 2, false)).toBe(false);
    expect(shouldAutoReconnect("unknown", 2, true)).toBe(true);
  });
});

describe("reconnectDelayMs", () => {
  it("backs off 1s / 2s / 4s", () => {
    expect(reconnectDelayMs(1)).toBe(1000);
    expect(reconnectDelayMs(2)).toBe(2000);
    expect(reconnectDelayMs(3)).toBe(4000);
  });

  it("clamps unexpected attempt values", () => {
    expect(reconnectDelayMs(0)).toBe(1000);
    expect(reconnectDelayMs(9)).toBe(4000);
  });
});
