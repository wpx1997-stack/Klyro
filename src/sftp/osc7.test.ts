import { describe, expect, it } from "vitest";
import { OSC7_CARRY_LIMIT, parseOsc7 } from "./osc7";

const EMPTY: Uint8Array<ArrayBufferLike> = new Uint8Array(0);

function bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const length = parts.reduce((total, part) => total + part.length, 0);
  const result = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

/** Feeds chunks one by one, threading the parser's carry between them. */
function feed(chunks: Uint8Array[]): {
  paths: string[];
  carry: Uint8Array;
} {
  let carry = EMPTY;
  const paths: string[] = [];
  for (const chunk of chunks) {
    const result = parseOsc7(chunk, carry);
    paths.push(...result.paths);
    carry = result.carry;
  }
  return { paths, carry };
}

describe("parseOsc7", () => {
  it("parses BEL-terminated file URIs and ignores the host", () => {
    const result = parseOsc7(
      bytes("before\x1b]7;file://build-host/srv/app\x07after"),
      EMPTY,
    );

    expect(result.paths).toEqual(["/srv/app"]);
    expect(result.carry.length).toBe(0);
  });

  it("parses ST and C1 ST terminators", () => {
    const st = parseOsc7(
      bytes("\x1b]7;file://host/var/log\x1b\\rest"),
      EMPTY,
    );
    expect(st.paths).toEqual(["/var/log"]);

    const c1 = parseOsc7(
      Uint8Array.from([
        ...bytes("\x1b]7;file://host/tmp"),
        0x9c,
        ...bytes("tail"),
      ]),
      EMPTY,
    );
    expect(c1.paths).toEqual(["/tmp"]);
  });

  it("percent-decodes UTF-8 paths", () => {
    const result = parseOsc7(
      bytes("\x1b]7;file://host/home/%E4%B8%AD%E6%96%87/%F0%9F%93%81%20dir\x07"),
      EMPTY,
    );

    expect(result.paths).toEqual(["/home/中文/📁 dir"]);
  });

  it("parses sequences split across chunks, including a split ST escape", () => {
    const result = feed([
      bytes("prompt$ "),
      bytes("\x1b"),
      bytes("]"),
      bytes("7;file://hos"),
      bytes("t/home/qs"),
      bytes("\x1b"),
      bytes("\\"),
      bytes(" trailing"),
    ]);

    expect(result.paths).toEqual(["/home/qs"]);
    expect(result.carry.length).toBe(0);
  });

  it("parses multiple sequences in one chunk", () => {
    const result = parseOsc7(
      bytes(
        "\x1b]7;file://h/one\x07mid\x1b]7;file://h/two\x1b\\\x1b]7;file://h/three\x07",
      ),
      EMPTY,
    );

    expect(result.paths).toEqual(["/one", "/two", "/three"]);
  });

  it("ignores relative, non-file, and malformed payloads", () => {
    const result = parseOsc7(
      bytes(
        "\x1b]7;file://hostrelative\x07" +
          "\x1b]7;http://host/srv\x07" +
          "\x1b]7;file://host/bad%ZZ\x07" +
          "\x1b]7;file://host/bad%FF\x07" +
          "\x1b]7;file://\x07" +
          "\x1b]0;window title\x07" +
          "\x1b]7;file://host/%00nul\x07",
      ),
      EMPTY,
    );

    expect(result.paths).toEqual([]);
  });

  it("keeps a bounded carry while a potential OSC 7 is incomplete", () => {
    const large = parseOsc7(
      concat(bytes("\x1b]7;file://host/"), new Uint8Array(20_000).fill(0x61)),
      EMPTY,
    );

    expect(large.paths).toEqual([]);
    expect(large.carry.length).toBeLessThanOrEqual(OSC7_CARRY_LIMIT);
    expect(large.carry.length).toBe(0);

    // A pathological unterminated path must not resurface as a giant cwd.
    const finished = parseOsc7(bytes("\x07"), large.carry);
    expect(finished.paths).toEqual([]);
  });

  it("does not carry ordinary output or non-7 OSC sequences", () => {
    const plain = parseOsc7(bytes("plain output without escapes"), EMPTY);
    expect(plain.paths).toEqual([]);
    expect(plain.carry.length).toBe(0);

    const otherOsc = parseOsc7(
      concat(bytes("\x1b]0;"), new Uint8Array(20_000).fill(0x62)),
      EMPTY,
    );
    expect(otherOsc.paths).toEqual([]);
    expect(otherOsc.carry.length).toBe(0);
  });

  it("never throws on arbitrary binary input", () => {
    const binary = Uint8Array.from(
      { length: 4096 },
      (_, index) => (index * 37 + 11) % 256,
    );

    expect(() => parseOsc7(binary, EMPTY)).not.toThrow();
    expect(() => parseOsc7(bytes("\x1b]\x00\xff"), bytes("\x1b"))).not.toThrow();
  });
});
