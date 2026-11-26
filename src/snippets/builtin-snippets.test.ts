import { describe, expect, it } from "vitest";
import { BUILTIN_SNIPPETS } from "./builtin-snippets";

describe("BUILTIN_SNIPPETS", () => {
  it("has unique stable ids and non-empty single-line fields", () => {
    const ids = new Set<string>();
    for (const snippet of BUILTIN_SNIPPETS) {
      expect(ids.has(snippet.id)).toBe(false);
      ids.add(snippet.id);
      expect(snippet.id.startsWith("builtin-")).toBe(true);
      expect(snippet.name.trim()).not.toBe("");
      expect(snippet.command.trim()).not.toBe("");
      expect(snippet.category.trim()).not.toBe("");
      expect(snippet.description.trim()).not.toBe("");
      expect(snippet.command).not.toMatch(/[\r\n]/);
    }
  });

  it("marks exactly the commands with placeholders as requiring input", () => {
    for (const snippet of BUILTIN_SNIPPETS) {
      expect(snippet.requiresInput).toBe(snippet.command.includes("<"));
    }
    expect(
      BUILTIN_SNIPPETS.filter((snippet) => snippet.requiresInput),
    ).toHaveLength(5);
  });

  it("keeps the declared category order and count", () => {
    expect([
      ...new Set(BUILTIN_SNIPPETS.map((snippet) => snippet.category)),
    ]).toEqual(["Docker", "日志", "系统", "网络"]);
    expect(BUILTIN_SNIPPETS).toHaveLength(13);
  });
});
