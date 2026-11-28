import { describe, expect, it, vi } from "vitest";

const logFrontendMock = vi.hoisted(() => vi.fn());

vi.mock("../ipc/commands", () => ({
  api: { logFrontend: logFrontendMock },
}));

import { installGlobalErrorLogging, logFrontend } from "./app-log";

describe("logFrontend", () => {
  it("serializes the context and never throws when the command fails", async () => {
    logFrontendMock.mockResolvedValueOnce(undefined);
    logFrontend("warn", "缓存未命中", { tab: 1 });
    expect(logFrontendMock).toHaveBeenCalledWith("warn", "缓存未命中", '{"tab":1}');

    logFrontendMock.mockRejectedValueOnce(new Error("ipc down"));
    expect(() => logFrontend("error", "boom")).not.toThrow();
    await Promise.resolve();
  });

  it("falls back to text for a context that cannot be serialized", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    logFrontendMock.mockResolvedValueOnce(undefined);
    logFrontend("info", "循环对象", circular);
    expect(logFrontendMock).toHaveBeenCalledWith("info", "循环对象", "[object Object]");
  });
});

describe("installGlobalErrorLogging", () => {
  it("installs once and truncates global error messages", () => {
    const first: unknown[][] = [];
    const second: unknown[][] = [];
    installGlobalErrorLogging((...args) => first.push(args));
    installGlobalErrorLogging((...args) => second.push(args));

    window.dispatchEvent(new ErrorEvent("error", { message: "x".repeat(5000) }));
    const rejection = new Event("unhandledrejection") as Event & { reason?: unknown };
    rejection.reason = new TypeError("boom");
    window.dispatchEvent(rejection);

    expect(first).toHaveLength(2);
    expect(second).toHaveLength(0);

    const [level, message, context] = first[0];
    expect(level).toBe("error");
    expect(typeof message).toBe("string");
    expect((message as string).length).toBeLessThanOrEqual(4096);
    expect(context).toEqual({ source: "window.error" });

    expect(first[1][1]).toBe("boom");
    expect(first[1][2]).toEqual({ source: "unhandledrejection" });
  });
});
