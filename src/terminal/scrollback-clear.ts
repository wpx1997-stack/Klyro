/**
 * Terminal output filter that preserves scrollback across `CSI 2 J`.
 *
 * xterm.js implements `ESC [ 2 J` by clearing the visible buffer, which also
 * discards lines that have not scrolled off yet. Full-screen tools such as
 * procps `top` use that sequence on startup, so the previous command's output
 * disappears. Before forwarding the clear, scroll the current screen into the
 * scrollback by moving to the bottom row and emitting one line feed per row;
 * then clear the (now blank) viewport as the application requested.
 */

const ESC = 0x1b;
const LBRACKET = 0x5b;
const TWO = 0x32;
const THREE = 0x33;
const J = 0x4a;
const PATTERN = [ESC, LBRACKET] as const;
const EMPTY = new Uint8Array(0);
const ENCODER = new TextEncoder();
const MAX_ROWS = 500;

export interface ClearScreenFilterResult {
  data: Uint8Array;
  /** Trailing bytes that may become a split `CSI 2 J` in the next chunk. */
  carry: Uint8Array;
}

function clearSequence(rows: number, scrollLines: number): Uint8Array {
  const normalizedRows =
    Number.isFinite(rows) && rows > 0 ? Math.floor(rows) : 24;
  const rowCount = Math.min(MAX_ROWS, Math.max(1, normalizedRows));
  const scrollCount = Math.min(
    rowCount,
    Math.max(
      0,
      Number.isFinite(scrollLines) ? Math.floor(scrollLines) : rowCount,
    ),
  );
  const scroll =
    scrollCount > 0
      ? `\x1b[${rowCount};1H${"\n".repeat(scrollCount)}`
      : "";
  return ENCODER.encode(`${scroll}\x1b[H\x1b[2J`);
}

function isClearAt(source: Uint8Array, index: number): boolean {
  return (
    source[index] === ESC &&
    source[index + 1] === LBRACKET &&
    (source[index + 2] === TWO || source[index + 2] === THREE) &&
    source[index + 3] === J
  );
}

function isPatternPrefix(
  source: Uint8Array,
  start: number,
  length: number,
): boolean {
  for (let index = 0; index < length; index += 1) {
    if (index < PATTERN.length) {
      if (source[start + index] !== PATTERN[index]) {
        return false;
      }
      continue;
    }
    if (index === 2) {
      if (source[start + index] !== TWO && source[start + index] !== THREE) {
        return false;
      }
      continue;
    }
    if (source[start + index] !== J) {
      return false;
    }
  }
  return true;
}

function concat(first: Uint8Array, second: Uint8Array): Uint8Array {
  if (first.length === 0) {
    return second;
  }
  if (second.length === 0) {
    return first;
  }
  const joined = new Uint8Array(first.length + second.length);
  joined.set(first, 0);
  joined.set(second, first.length);
  return joined;
}

function joinPieces(pieces: readonly Uint8Array[]): Uint8Array {
  let length = 0;
  for (const piece of pieces) {
    length += piece.length;
  }
  if (length === 0) {
    return EMPTY;
  }
  const result = new Uint8Array(length);
  let offset = 0;
  for (const piece of pieces) {
    result.set(piece, offset);
    offset += piece.length;
  }
  return result;
}

/**
 * Rewrites `CSI 2 J` in one output chunk while keeping a small carry for
 * sequences split across reads. `rows` is the terminal's current row count.
 */
export function preserveClearScreen(
  chunk: Uint8Array,
  rows: number,
  carry: Uint8Array = EMPTY,
  scrollLines: number = rows,
): ClearScreenFilterResult {
  const source = concat(carry, chunk);
  if (source.length === 0) {
    return { data: EMPTY, carry: EMPTY };
  }

  const replacement = clearSequence(rows, scrollLines);
  const emptyReplacement = clearSequence(rows, 0);
  const pieces: Uint8Array[] = [];
  let searchFrom = 0;
  let segmentStart = 0;
  let firstClear = true;

  while (searchFrom <= source.length - 4) {
    if (isClearAt(source, searchFrom)) {
      if (searchFrom > segmentStart) {
        pieces.push(source.subarray(segmentStart, searchFrom));
      }
      pieces.push(firstClear ? replacement : emptyReplacement);
      firstClear = false;
      searchFrom += 4;
      segmentStart = searchFrom;
    } else {
      searchFrom += 1;
    }
  }

  let hold = 0;
  const available = Math.min(3, source.length - segmentStart);
  for (let length = available; length > 0; length -= 1) {
    if (isPatternPrefix(source, source.length - length, length)) {
      hold = length;
      break;
    }
  }

  const end = source.length - hold;
  if (end > segmentStart) {
    pieces.push(source.subarray(segmentStart, end));
  }

  return {
    data: joinPieces(pieces),
    carry: hold > 0 ? source.slice(end) : EMPTY,
  };
}
