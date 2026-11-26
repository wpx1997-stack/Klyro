import { describe, expect, it } from "vitest";
import { analyzePaste } from "./paste-guard";

describe("analyzePaste", () => {
  it("returns null for ordinary single-line text and one trailing newline", () => {
    expect(analyzePaste("ls -la")).toBeNull();
    expect(analyzePaste("ls -la\n")).toBeNull();
    expect(analyzePaste("\tindented")).toBeNull();
  });

  it("flags multiline text but not a single trailing newline", () => {
    expect(analyzePaste("ls\npwd")?.reasons).toEqual(["multiline"]);
    expect(analyzePaste("ls\n\n")?.reasons).toEqual(["multiline"]);
    expect(analyzePaste("ls\r\npwd")?.reasons).toEqual(["multiline"]);
  });

  it("flags invisible control characters", () => {
    expect(analyzePaste("\u001b[31mred")?.reasons).toEqual(["control"]);
    expect(analyzePaste("a\u0000b")?.reasons).toEqual(["control"]);
    expect(analyzePaste("a\u0085b")?.reasons).toEqual(["control"]);
  });

  it("flags oversized pastes", () => {
    const manyLines = Array.from({ length: 501 }, (_, index) => `line ${index}`);
    const largeLines = analyzePaste(manyLines.join("\n"));
    expect(largeLines?.reasons).toContain("large");
    expect(largeLines?.lines).toBe(501);

    const largeChars = analyzePaste("x".repeat(100_001));
    expect(largeChars?.reasons).toContain("large");
    expect(largeChars?.chars).toBe(100_001);

    const exactly500 = Array.from({ length: 500 }, (_, index) => `l${index}`);
    const trailing = analyzePaste(`${exactly500.join("\n")}\n`);
    expect(trailing?.reasons).not.toContain("large");
    expect(trailing?.lines).toBe(500);
  });

  it("caps the preview to eight lines and 1200 characters", () => {
    const text = Array.from({ length: 20 }, (_, index) => `line ${index}`).join(
      "\n",
    );
    const risk = analyzePaste(text);
    expect(risk?.preview.split("\n")).toHaveLength(8);
    expect(risk!.preview.length).toBeLessThanOrEqual(1200);
  });
});
