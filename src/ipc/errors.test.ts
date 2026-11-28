import { describe, expect, it } from "vitest";
import { IpcError, toIpcError } from "./errors";

describe("toIpcError", () => {
  it("maps unknown errors to a localized fallback", () => {
    const error = toIpcError(new TypeError("boom"));
    expect(error).toBeInstanceOf(IpcError);
    expect(error.code).toBe("internal");
    expect(error.message).toBe("发生未知错误，请查看应用日志");
    // The raw text stays available for diagnostics but is never user-facing.
    expect(error.details).toBe("boom");
  });

  it("keeps structured command errors and their details", () => {
    const error = toIpcError({
      code: "not_found",
      message: "终端不存在",
      details: { terminalId: "t1" },
    });
    expect(error.code).toBe("not_found");
    expect(error.message).toBe("终端不存在");
    expect(error.details).toEqual({ terminalId: "t1" });
  });

  it("normalizes non-Error rejections without exposing them", () => {
    const error = toIpcError("plain failure");
    expect(error.code).toBe("internal");
    expect(error.message).toBe("发生未知错误，请查看应用日志");
    expect(error.details).toBe("plain failure");
  });

  it("returns an existing IpcError unchanged", () => {
    const original = new IpcError("timeout", "连接超时");
    expect(toIpcError(original)).toBe(original);
  });
});
