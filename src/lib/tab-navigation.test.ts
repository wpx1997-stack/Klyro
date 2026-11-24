import { describe, expect, it } from "vitest";
import { resolveTabNavigation } from "./tab-navigation";

const TABS = ["basic", "network", "forwarding", "terminal"] as const;
type Tab = (typeof TABS)[number];

describe("resolveTabNavigation", () => {
  it("moves right and left with wrap-around", () => {
    expect(resolveTabNavigation(TABS, "basic", "ArrowRight")).toBe("network");
    expect(resolveTabNavigation(TABS, "terminal", "ArrowRight")).toBe("basic");
    expect(resolveTabNavigation(TABS, "basic", "ArrowLeft")).toBe("terminal");
    expect(resolveTabNavigation(TABS, "network", "ArrowLeft")).toBe("basic");
  });

  it("supports Home and End", () => {
    expect(resolveTabNavigation(TABS, "network", "Home")).toBe("basic");
    expect(resolveTabNavigation(TABS, "basic", "End")).toBe("terminal");
  });

  it("ignores non-navigation keys and unknown tabs", () => {
    expect(resolveTabNavigation(TABS, "basic", "Tab")).toBeNull();
    expect(resolveTabNavigation(TABS, "basic", "Enter")).toBeNull();
    expect(resolveTabNavigation(TABS, "basic", "ArrowUp")).toBeNull();
    expect(resolveTabNavigation(TABS, "bogus" as Tab, "ArrowRight")).toBeNull();
    expect(resolveTabNavigation([] as Tab[], "basic" as Tab, "ArrowRight")).toBeNull();
  });
});
