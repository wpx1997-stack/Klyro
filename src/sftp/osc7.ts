/**
 * Incremental, byte-level OSC 7 (`file://host/path`) parser.
 *
 * Terminal output arrives in arbitrary chunks, so a sequence (or even its ST
 * escape) can be split across reads. The parser keeps at most
 * `OSC7_CARRY_LIMIT` trailing bytes and only when they can still become a
 * `\x1b]7;` sequence; everything else is scanned and discarded.
 *
 * It never throws: malformed escapes, invalid percent encoding, non-UTF-8
 * bytes and non-file URIs are simply ignored.
 */

export interface Osc7ParseResult {
  /** Absolute, percent-decoded cwd paths found in this chunk (in order). */
  paths: string[];
  /** Trailing partial OSC 7 bytes to pass to the next call. */
  carry: Uint8Array;
}

/** Upper bound for a partial sequence retained between chunks. */
export const OSC7_CARRY_LIMIT = 8192;

const EMPTY = new Uint8Array(0);
const ESC = 0x1b;
const BEL = 0x07;
const C1_ST = 0x9c;
const OSC_INTRO = 0x5d; // ']'
const BACKSLASH = 0x5c;
const SLASH = 0x2f;
const PERCENT = 0x25;
const NUL = 0x00;
const PREFIX = [0x37, 0x3b]; // "7;"
const URI_PREFIX = [0x66, 0x69, 0x6c, 0x65, 0x3a, 0x2f, 0x2f]; // "file://"
const UTF8 = new TextDecoder("utf-8", { fatal: true });

interface CompleteOsc {
  kind: "complete";
  payload: Uint8Array;
  end: number;
}

interface IncompleteOsc {
  kind: "incomplete";
}

interface AbortedOsc {
  kind: "aborted";
  end: number;
}

type OscScan = CompleteOsc | IncompleteOsc | AbortedOsc;

/**
 * Parses one chunk. `carry` is the previous call's `carry` (defaults to empty).
 */
export function parseOsc7(
  chunk: Uint8Array,
  carry: Uint8Array = EMPTY,
): Osc7ParseResult {
  const paths: string[] = [];
  let buffer = chunk;
  if (carry.length > 0) {
    buffer = new Uint8Array(carry.length + chunk.length);
    buffer.set(carry, 0);
    buffer.set(chunk, carry.length);
  }

  let index = 0;
  while (index < buffer.length) {
    if (buffer[index] !== ESC) {
      index += 1;
      continue;
    }
    if (index + 1 >= buffer.length) {
      return { paths, carry: boundedCarry(buffer, index) };
    }
    if (buffer[index + 1] !== OSC_INTRO) {
      index += 1;
      continue;
    }

    const scan = scanOsc(buffer, index + 2);
    if (scan.kind === "complete") {
      const path = payloadToPath(scan.payload);
      if (path !== null) {
        paths.push(path);
      }
      index = scan.end;
      continue;
    }
    if (scan.kind === "aborted") {
      // A bare ESC inside the payload ends the malformed sequence; resume
      // scanning at it in case a fresh OSC starts there.
      index = scan.end;
      continue;
    }

    const candidate = buffer.subarray(index);
    if (!isOsc7Prefix(candidate, 2)) {
      // It can never become OSC 7, so there is nothing worth carrying.
      return { paths, carry: EMPTY };
    }
    return { paths, carry: boundedCarry(buffer, index) };
  }

  return { paths, carry: EMPTY };
}

/** Copies `buffer[start..]` while keeping the carry below the limit. */
function boundedCarry(buffer: Uint8Array, start: number): Uint8Array {
  const length = buffer.length - start;
  if (length <= 0 || length > OSC7_CARRY_LIMIT) {
    return EMPTY;
  }
  return buffer.slice(start);
}

/**
 * Scans an OSC payload starting right after `ESC ]`. Complete means a BEL,
 * ST (`ESC \`) or C1 ST terminator was found; `end` points after it.
 */
function scanOsc(buffer: Uint8Array, start: number): OscScan {
  for (let index = start; index < buffer.length; index += 1) {
    const byte = buffer[index];
    if (byte === BEL || byte === C1_ST) {
      return {
        kind: "complete",
        payload: buffer.subarray(start, index),
        end: index + 1,
      };
    }
    if (byte !== ESC) {
      continue;
    }
    if (index + 1 >= buffer.length) {
      return { kind: "incomplete" };
    }
    if (buffer[index + 1] === BACKSLASH) {
      return {
        kind: "complete",
        payload: buffer.subarray(start, index),
        end: index + 2,
      };
    }
    return { kind: "aborted", end: index };
  }
  return { kind: "incomplete" };
}

/** Whether the bytes before the payload can still turn into `7;`. */
function isOsc7Prefix(candidate: Uint8Array, payloadOffset: number): boolean {
  const available = Math.min(candidate.length - payloadOffset, PREFIX.length);
  for (let index = 0; index < available; index += 1) {
    if (candidate[payloadOffset + index] !== PREFIX[index]) {
      return false;
    }
  }
  return true;
}

/** Validates `7;file://host/path`, percent-decodes and UTF-8 decodes it. */
function payloadToPath(payload: Uint8Array): string | null {
  if (
    payload.length <= PREFIX.length ||
    payload[0] !== PREFIX[0] ||
    payload[1] !== PREFIX[1]
  ) {
    return null;
  }
  const uri = payload.subarray(PREFIX.length);
  if (!startsWithAsciiIgnoreCase(uri, URI_PREFIX)) {
    return null;
  }
  const rest = uri.subarray(URI_PREFIX.length);
  const slash = rest.indexOf(SLASH);
  if (slash < 0) {
    return null;
  }
  const rawPath = rest.subarray(slash);
  const decoded = percentDecode(rawPath);
  if (decoded === null) {
    return null;
  }
  if (decoded.length === 0 || decoded[0] !== SLASH) {
    return null;
  }
  if (decoded.includes(NUL)) {
    return null;
  }
  try {
    return UTF8.decode(decoded);
  } catch {
    return null;
  }
}

function startsWithAsciiIgnoreCase(
  value: Uint8Array,
  prefix: readonly number[],
): boolean {
  if (value.length < prefix.length) {
    return false;
  }
  for (let index = 0; index < prefix.length; index += 1) {
    let byte = value[index];
    if (byte >= 0x41 && byte <= 0x5a) {
      byte += 0x20;
    }
    if (byte !== prefix[index]) {
      return false;
    }
  }
  return true;
}

/** Percent-decodes into bytes; invalid escapes return null. */
function percentDecode(raw: Uint8Array): Uint8Array | null {
  const output = new Uint8Array(raw.length);
  let length = 0;
  for (let index = 0; index < raw.length; index += 1) {
    const byte = raw[index];
    if (byte !== PERCENT) {
      output[length] = byte;
      length += 1;
      continue;
    }
    if (index + 2 >= raw.length) {
      return null;
    }
    const high = hexValue(raw[index + 1]);
    const low = hexValue(raw[index + 2]);
    if (high < 0 || low < 0) {
      return null;
    }
    output[length] = high * 16 + low;
    length += 1;
    index += 2;
  }
  return output.subarray(0, length);
}

function hexValue(byte: number): number {
  if (byte >= 0x30 && byte <= 0x39) {
    return byte - 0x30;
  }
  if (byte >= 0x41 && byte <= 0x46) {
    return byte - 0x41 + 10;
  }
  if (byte >= 0x61 && byte <= 0x66) {
    return byte - 0x61 + 10;
  }
  return -1;
}
