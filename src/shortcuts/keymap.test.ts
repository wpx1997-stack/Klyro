import { describe, expect, it } from "vitest";
import {
  DEFAULT_SHORTCUTS,
  RESERVED_CHORDS,
  SHORTCUT_ACTIONS,
} from "./definitions";
import {
  chordFromEvent,
  formatChord,
  resolveShortcuts,
  validateShortcut,
} from "./keymap";

function key(keyValue: string, init: Partial<KeyboardEvent> = {}): KeyboardEvent {
  return {
    key: keyValue,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    ...init,
  } as KeyboardEvent;
}

describe("chordFromEvent", () => {
  it("normalizes the platform modifier and Shift into Mod chords", () => {
    expect(chordFromEvent(key("k", { ctrlKey: true }))).toBe("Mod+K");
    expect(chordFromEvent(key("K", { ctrlKey: true, shiftKey: true }))).toBe(
      "Mod+Shift+K",
    );
    expect(chordFromEvent(key("Tab", { ctrlKey: true, shiftKey: true }))).toBe(
      "Mod+Shift+Tab",
    );
  });

  it("uses Meta on macOS and never accepts both modifiers", () => {
    expect(
      chordFromEvent(key("K", { metaKey: true, shiftKey: true }), true),
    ).toBe("Mod+Shift+K");
    expect(chordFromEvent(key("k", { ctrlKey: true }), true)).toBeNull();
    expect(chordFromEvent(key("k", { metaKey: true }), false)).toBeNull();
    expect(
      chordFromEvent(key("k", { ctrlKey: true, metaKey: true })),
    ).toBeNull();
  });

  it("normalizes shifted punctuation to its base key", () => {
    expect(
      chordFromEvent(key("|", { ctrlKey: true, shiftKey: true })),
    ).toBe("Mod+Shift+\\");
    expect(
      chordFromEvent(key("_", { ctrlKey: true, shiftKey: true })),
    ).toBe("Mod+Shift+-");
    expect(
      chordFromEvent(key("?", { ctrlKey: true, shiftKey: true })),
    ).toBe("Mod+Shift+/");
    expect(
      chordFromEvent(key("!", { ctrlKey: true, shiftKey: true })),
    ).toBe("Mod+Shift+1");
  });

  it("rejects Alt, bare keys, modifiers only and navigation keys", () => {
    expect(chordFromEvent(key("k", { ctrlKey: true, altKey: true }))).toBeNull();
    expect(chordFromEvent(key("k"))).toBeNull();
    expect(chordFromEvent(key("Control", { ctrlKey: true }))).toBeNull();
    expect(chordFromEvent(key(" ", { ctrlKey: true }))).toBeNull();
    expect(chordFromEvent(key("Enter", { ctrlKey: true }))).toBeNull();
    expect(chordFromEvent(key("Escape", { ctrlKey: true }))).toBeNull();
    expect(chordFromEvent(key("a", { ctrlKey: true, isComposing: true }))).toBeNull();
  });
});

describe("formatChord", () => {
  it("uses Ctrl on Windows and the command symbol on macOS", () => {
    expect(formatChord("Mod+Shift+C")).toBe("Ctrl+Shift+C");
    expect(formatChord("Mod+Shift+C", true)).toBe("⌘+Shift+C");
    expect(formatChord("Mod+K", false)).toBe("Ctrl+K");
  });
});

describe("definitions", () => {
  it("has a default for every action and reserves terminal/file keys", () => {
    for (const action of SHORTCUT_ACTIONS) {
      expect(action.defaultChord).toBe(DEFAULT_SHORTCUTS[action.id]);
      expect(RESERVED_CHORDS[action.defaultChord]).toBeUndefined();
    }
    expect(RESERVED_CHORDS["Mod+C"]).toContain("终端");
    expect(RESERVED_CHORDS["Mod+V"]).toContain("文件区");
  });
});

describe("validateShortcut", () => {
  it("accepts a free chord", () => {
    expect(validateShortcut("Mod+Shift+P", "palette", {})).toBeNull();
  });

  it("rejects reserved keys and conflicts with another action", () => {
    expect(validateShortcut("Mod+C", "palette", {})).toContain("终端");
    expect(validateShortcut("Mod+V", "palette", {})).toContain("文件区");
    expect(validateShortcut("Mod+Shift+C", "palette", {})).toContain(
      "复制终端选区",
    );
  });

  it("accepts a chord freed by another override", () => {
    const overrides = { copy: "Mod+Shift+X" };
    expect(validateShortcut("Mod+Shift+C", "palette", overrides)).toBeNull();
  });
});

describe("resolveShortcuts", () => {
  it("returns every default when there are no overrides", () => {
    expect(resolveShortcuts(undefined)).toEqual(DEFAULT_SHORTCUTS);
    expect(resolveShortcuts({})).toEqual(DEFAULT_SHORTCUTS);
  });

  it("applies valid overrides and ignores invalid or reserved ones", () => {
    expect(resolveShortcuts({ palette: "Mod+Shift+P" })).toMatchObject({
      palette: "Mod+Shift+P",
      search: "Mod+F",
    });
    expect(resolveShortcuts({ palette: "K" })).toMatchObject({ palette: "Mod+K" });
    expect(resolveShortcuts({ palette: "Mod+C" })).toMatchObject({
      palette: "Mod+K",
    });
    expect(resolveShortcuts({ unknown: "Mod+U" })).toEqual(DEFAULT_SHORTCUTS);
  });

  it("applies overrides before defaults so a freed default can move", () => {
    const resolved = resolveShortcuts({
      copy: "Mod+Shift+X",
      paste: "Mod+Shift+C",
    });
    expect(resolved.copy).toBe("Mod+Shift+X");
    expect(resolved.paste).toBe("Mod+Shift+C");
    expect(resolved.palette).toBe("Mod+K");
  });

  it("keeps the first duplicate override and falls back for the second", () => {
    const resolved = resolveShortcuts({
      palette: "Mod+Shift+P",
      search: "Mod+Shift+P",
    });
    expect(resolved.palette).toBe("Mod+Shift+P");
    expect(resolved.search).toBe("Mod+F");
  });

  it("ignores overrides that would displace an un-freed default", () => {
    const resolved = resolveShortcuts({ palette: "Mod+F" });
    expect(resolved.palette).toBe("Mod+K");
    expect(resolved.search).toBe("Mod+F");
  });

  it("always assigns every action after resets and conflicting overrides", () => {
    const sequence: Array<Record<string, string>> = [
      {},
      { copy: "Mod+Shift+Q", palette: "Mod+Shift+C", search: "Mod+K" },
      { palette: "Mod+Shift+C", search: "Mod+K" },
      { palette: "Mod+F" },
      { copy: "Mod+Shift+Q", paste: "Mod+Shift+C" },
    ];

    for (const overrides of sequence) {
      const resolved = resolveShortcuts(overrides);
      for (const action of SHORTCUT_ACTIONS) {
        expect(resolved[action.id]).toMatch(/^Mod\+/);
      }
      expect(new Set(Object.values(resolved)).size).toBe(
        SHORTCUT_ACTIONS.length,
      );
    }

    const reset = resolveShortcuts({ palette: "Mod+Shift+C", search: "Mod+K" });
    expect(reset.palette).toBe("Mod+K");
    expect(reset.search).toBe("Mod+F");
    expect(reset.copy).toBe("Mod+Shift+C");
  });
});
