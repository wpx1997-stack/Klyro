import { describe, expect, it } from "vitest";
import { nextTerminalTabId } from "./tab-cycle";

const tabs = [{ id: "t1" }, { id: "t2" }, { id: "t3" }];

describe("nextTerminalTabId", () => {
  it("cycles forward and backward with wraparound", () => {
    expect(nextTerminalTabId(tabs, "t1", 1)).toBe("t2");
    expect(nextTerminalTabId(tabs, "t3", 1)).toBe("t1");
    expect(nextTerminalTabId(tabs, "t1", -1)).toBe("t3");
    expect(nextTerminalTabId(tabs, "t2", -1)).toBe("t1");
  });

  it("starts at the first/last tab when home is active", () => {
    expect(nextTerminalTabId(tabs, "home", 1)).toBe("t1");
    expect(nextTerminalTabId(tabs, "home", -1)).toBe("t3");
  });

  it("returns the same tab for one tab and null for none", () => {
    expect(nextTerminalTabId([{ id: "t1" }], "t1", 1)).toBe("t1");
    expect(nextTerminalTabId([], "home", 1)).toBeNull();
  });
});
