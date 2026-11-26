import { describe, expect, it } from "vitest";
import { preserveClearScreen } from "./scrollback-clear";

const ESC = "\x1b";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function text(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}

describe("preserveClearScreen", () => {
  it("leaves ordinary output untouched", () => {
    const result = preserveClearScreen(encoder.encode("docker ps\r\nok\r\n"), 10);
    expect(text(result.data)).toBe("docker ps\r\nok\r\n");
    expect(result.carry).toHaveLength(0);
  });

  it("replaces CSI 2 J with a scroll-then-clear sequence", () => {
    const result = preserveClearScreen(
      encoder.encode(`before${ESC}[2Jafter`),
      10,
    );
    expect(result.carry).toHaveLength(0);
    expect(text(result.data)).toBe(
      `before${ESC}[10;1H${"\n".repeat(10)}${ESC}[H${ESC}[2Jafter`,
    );
  });

  it("reassembles a CSI 2 J split across chunks", () => {
    const first = preserveClearScreen(encoder.encode(`before${ESC}[2`), 5);
    expect(text(first.data)).toBe("before");
    expect(text(first.carry)).toBe(`${ESC}[2`);

    const second = preserveClearScreen(
      encoder.encode("Jafter"),
      5,
      first.carry,
    );
    expect(second.carry).toHaveLength(0);
    expect(text(second.data)).toBe(
      `${ESC}[5;1H${"\n".repeat(5)}${ESC}[H${ESC}[2Jafter`,
    );
  });

  it("reassembles a CSI 3 J split across chunks", () => {
    const first = preserveClearScreen(encoder.encode(`before${ESC}[3`), 5);
    expect(text(first.data)).toBe("before");
    expect(text(first.carry)).toBe(`${ESC}[3`);

    const second = preserveClearScreen(
      encoder.encode("Jafter"),
      5,
      first.carry,
    );
    expect(text(second.data)).toBe(
      `${ESC}[5;1H${"\n".repeat(5)}${ESC}[H${ESC}[2Jafter`,
    );
  });

  it("replaces CSI 3 J with the same scroll-then-clear sequence", () => {
    const result = preserveClearScreen(
      encoder.encode(`${ESC}[3Jafter`),
      10,
    );
    expect(text(result.data)).toBe(
      `${ESC}[10;1H${"\n".repeat(10)}${ESC}[H${ESC}[2Jafter`,
    );
  });

  it("only scrolls once when 2J and 3J arrive together", () => {
    const result = preserveClearScreen(
      encoder.encode(`${ESC}[2J${ESC}[3J`),
      10,
      undefined,
      5,
    );
    expect(text(result.data)).toBe(
      `${ESC}[10;1H${"\n".repeat(5)}${ESC}[H${ESC}[2J${ESC}[H${ESC}[2J`,
    );
  });

  it("does not replace other J modes", () => {
    const input = `${ESC}[?2J${ESC}[0J`;
    const result = preserveClearScreen(encoder.encode(input), 10);
    expect(text(result.data)).toBe(input);
    expect(result.carry).toHaveLength(0);
  });

  it("keeps a trailing partial prefix for the next chunk", () => {
    const first = preserveClearScreen(encoder.encode(`data${ESC}[`), 8);
    expect(text(first.data)).toBe("data");
    expect(text(first.carry)).toBe(`${ESC}[`);

    const second = preserveClearScreen(encoder.encode("2Jend"), 8, first.carry);
    expect(text(second.data)).toBe(
      `${ESC}[8;1H${"\n".repeat(8)}${ESC}[H${ESC}[2Jend`,
    );
    expect(second.carry).toHaveLength(0);
  });

  it("scrolls only the occupied screen rows when asked", () => {
    const result = preserveClearScreen(
      encoder.encode(`${ESC}[2J`),
      10,
      undefined,
      3,
    );
    expect(text(result.data)).toBe(
      `${ESC}[10;1H${"\n".repeat(3)}${ESC}[H${ESC}[2J`,
    );
  });

  it("clamps scroll lines to the screen height", () => {
    const result = preserveClearScreen(
      encoder.encode(`${ESC}[2J`),
      10,
      undefined,
      50,
    );
    expect(text(result.data)).toBe(
      `${ESC}[10;1H${"\n".repeat(10)}${ESC}[H${ESC}[2J`,
    );
  });

  it("does not add blank scrollback when the screen is empty", () => {
    const result = preserveClearScreen(
      encoder.encode(`${ESC}[2J`),
      10,
      undefined,
      0,
    );
    expect(text(result.data)).toBe(`${ESC}[H${ESC}[2J`);
  });
});
