/**
 * Paste risk analysis for the terminal.
 *
 * The guard never changes the clipboard text; it only decides whether the
 * caller should ask before sending it. Multiline, invisible control characters
 * and oversized pastes are the three cases worth interrupting a user for.
 */

const MAX_PROMPT_CHARS = 100_000;
const MAX_PROMPT_LINES = 500;
const PREVIEW_LINES = 8;
const PREVIEW_CHARS = 1200;

export type PasteRiskReason = "multiline" | "control" | "large";

export interface PasteRisk {
  lines: number;
  chars: number;
  reasons: PasteRiskReason[];
  preview: string;
}

function splitLines(text: string): string[] {
  return text.split(/\r\n|\r|\n/);
}

function withoutTrailingLineBreak(text: string): string {
  return text.endsWith("\r\n")
    ? text.slice(0, -2)
    : text.endsWith("\n") || text.endsWith("\r")
      ? text.slice(0, -1)
      : text;
}

function hasInnerLineBreak(text: string): boolean {
  return /[\r\n]/.test(withoutTrailingLineBreak(text));
}

function hasControlCharacters(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 9 || code === 10 || code === 13) {
      continue;
    }
    if (code < 32 || code === 127 || (code >= 128 && code <= 159)) {
      return true;
    }
  }
  return false;
}

function buildPreview(lines: string[]): string {
  const preview = lines.slice(0, PREVIEW_LINES).join("\n");
  return preview.length <= PREVIEW_CHARS
    ? preview
    : preview.slice(0, PREVIEW_CHARS);
}

/** Returns `null` for safe text; otherwise the reasons and a display preview. */
export function analyzePaste(text: string): PasteRisk | null {
  const lines = splitLines(text);
  const effectiveLines = splitLines(withoutTrailingLineBreak(text)).length;
  const reasons: PasteRiskReason[] = [];

  if (hasInnerLineBreak(text)) {
    reasons.push("multiline");
  }
  if (hasControlCharacters(text)) {
    reasons.push("control");
  }
  if (text.length > MAX_PROMPT_CHARS || effectiveLines > MAX_PROMPT_LINES) {
    reasons.push("large");
  }
  if (reasons.length === 0) {
    return null;
  }

  return {
    lines: effectiveLines,
    chars: text.length,
    reasons,
    preview: buildPreview(lines),
  };
}
