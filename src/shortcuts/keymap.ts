import {
  DEFAULT_SHORTCUTS,
  RESERVED_CHORDS,
  SHORTCUT_ACTIONS,
  type ShortcutActionId,
} from "./definitions";

/** A chord that could not be assigned at runtime (hand-edited config only). */
export type ResolvedShortcuts = Partial<Record<ShortcutActionId, string>>;

const MODIFIER_KEYS = new Set([
  "Alt",
  "AltGraph",
  "CapsLock",
  "Control",
  "Fn",
  "FnLock",
  "Hyper",
  "Meta",
  "NumLock",
  "ScrollLock",
  "Shift",
  "Super",
  "Symbol",
  "SymbolLock",
]);

const NAMED_KEYS = new Set([
  "Tab",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "F1",
  "F2",
  "F3",
  "F4",
  "F5",
  "F6",
  "F7",
  "F8",
  "F9",
  "F10",
  "F11",
  "F12",
]);

/** Shift turns punctuation into another `event.key`; map it back. */
const SHIFTED_KEYS: Readonly<Record<string, string>> = {
  "|": "\\",
  _: "-",
  "?": "/",
  ">": ".",
  "<": ",",
  ":": ";",
  '"': "'",
  "{": "[",
  "}": "]",
  "+": "=",
  "~": "`",
  "!": "1",
  "@": "2",
  "#": "3",
  $: "4",
  "%": "5",
  "^": "6",
  "&": "7",
  "*": "8",
  "(": "9",
  ")": "0",
};

function normalizeKey(key: string): string | null {
  if (key === "" || MODIFIER_KEYS.has(key) || key === "Unidentified") {
    return null;
  }
  if (key === " " || key === "Enter" || key === "Escape" || key === "Backspace" || key === "Delete") {
    return null;
  }
  if (NAMED_KEYS.has(key)) {
    return key;
  }
  if (key.length === 1) {
    const shifted = SHIFTED_KEYS[key];
    if (shifted) {
      return shifted;
    }
    return /[a-z]/i.test(key) ? key.toUpperCase() : key;
  }
  return null;
}

/** Canonical `Mod+[Shift+]Key` chord, or null when the event is not usable. */
export function chordFromEvent(
  event: KeyboardEvent,
  mac = isMacPlatform(),
): string | null {
  if (event.isComposing || event.altKey) {
    return null;
  }
  const modifier = mac
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey;
  if (!modifier) {
    return null;
  }
  const key = normalizeKey(event.key);
  if (key === null) {
    return null;
  }
  return event.shiftKey ? `Mod+Shift+${key}` : `Mod+${key}`;
}

function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") {
    return false;
  }
  return /Mac/i.test(navigator.platform || navigator.userAgent);
}

/** Display form: `Ctrl+...` on Windows/Linux, `⌘...` on macOS. */
export function formatChord(chord: string, mac = isMacPlatform()): string {
  return chord
    .split("+")
    .map((part) => (part === "Mod" ? (mac ? "⌘" : "Ctrl") : part))
    .join("+");
}

function isChordShape(chord: string): boolean {
  const parts = chord.split("+");
  if (parts[0] !== "Mod" || parts.length < 2 || parts.length > 3) {
    return false;
  }
  if (parts.length === 3 && parts[1] !== "Shift") {
    return false;
  }
  return parts[parts.length - 1] !== "";
}

export function isReservedChord(chord: string): boolean {
  return Object.prototype.hasOwnProperty.call(RESERVED_CHORDS, chord);
}

/**
 * Returns an inline error for a capture attempt, or null when the chord can be
 * assigned. Conflicts are checked against the resolved current keymap, so a
 * chord can be reused once its previous owner has moved.
 */
export function validateShortcut(
  chord: string,
  actionId: ShortcutActionId,
  overrides: Record<string, string>,
): string | null {
  const reserved = RESERVED_CHORDS[chord];
  if (reserved) {
    return reserved;
  }
  if (!isChordShape(chord)) {
    return "快捷键需要 Ctrl/Cmd + 一个非修饰键";
  }

  const current = resolveShortcuts(overrides);
  const conflict = SHORTCUT_ACTIONS.find(
    (action) => action.id !== actionId && current[action.id] === chord,
  );
  if (conflict) {
    return `已被「${conflict.label}」使用`;
  }
  return null;
}

/**
 * Applies overrides before defaults. An override may reuse the default chord of
 * another action only when that action also has a valid override (freeing it).
 * Invalid/conflicting overrides are ignored, so every action always resolves.
 */
export function resolveShortcuts(
  overrides: Record<string, string> | null | undefined,
): ResolvedShortcuts {
  const candidates = new Map<ShortcutActionId, string>();
  const claimed = new Set<string>();

  if (overrides) {
    for (const action of SHORTCUT_ACTIONS) {
      const raw = overrides[action.id];
      const chord = typeof raw === "string" ? raw.trim() : "";
      if (
        chord === "" ||
        !isChordShape(chord) ||
        isReservedChord(chord) ||
        claimed.has(chord)
      ) {
        continue;
      }
      candidates.set(action.id, chord);
      claimed.add(chord);
    }
  }

  const lockedDefaults = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    lockedDefaults.clear();
    for (const action of SHORTCUT_ACTIONS) {
      if (!candidates.has(action.id)) {
        lockedDefaults.add(DEFAULT_SHORTCUTS[action.id]);
      }
    }
    for (const [id, chord] of candidates) {
      if (lockedDefaults.has(chord)) {
        candidates.delete(id);
        changed = true;
      }
    }
  }

  const resolved: ResolvedShortcuts = {};
  const used = new Set<string>();
  for (const action of SHORTCUT_ACTIONS) {
    const chord = candidates.get(action.id);
    if (chord && !used.has(chord)) {
      resolved[action.id] = chord;
      used.add(chord);
    }
  }
  for (const action of SHORTCUT_ACTIONS) {
    if (resolved[action.id] !== undefined) {
      continue;
    }
    const fallback = DEFAULT_SHORTCUTS[action.id];
    if (!used.has(fallback)) {
      resolved[action.id] = fallback;
      used.add(fallback);
    }
  }

  return resolved;
}
