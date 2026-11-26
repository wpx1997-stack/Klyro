import { describe, expect, it, vi } from "vitest";
import {
  copyTerminalSelection,
  pasteTerminalClipboard,
  pasteTerminalText,
  type ClipboardLike,
} from "./clipboard";

function clipboard(overrides: Partial<ClipboardLike> = {}): ClipboardLike {
  return {
    writeText: vi.fn(async () => undefined),
    readText: vi.fn(async () => ""),
    ...overrides,
  };
}

describe("copyTerminalSelection", () => {
  it("copies the current selection through the clipboard API", async () => {
    const target = clipboard();
    const term = { getSelection: () => "hello world" };

    await expect(copyTerminalSelection(term, { clipboard: target })).resolves.toBe(
      true,
    );
    expect(target.writeText).toHaveBeenCalledWith("hello world");
  });

  it("does nothing when there is no selection", async () => {
    const target = clipboard();
    const term = { getSelection: () => "" };

    await expect(copyTerminalSelection(term, { clipboard: target })).resolves.toBe(
      false,
    );
    expect(target.writeText).not.toHaveBeenCalled();
  });

  it("shows a toast instead of throwing when the clipboard fails", async () => {
    const target = clipboard({
      writeText: vi.fn(async () => {
        throw new Error("denied");
      }),
    });
    const notify = vi.fn();
    const term = { getSelection: () => "secret" };

    await expect(
      copyTerminalSelection(term, { clipboard: target, notify }),
    ).resolves.toBe(false);
    expect(notify).toHaveBeenCalledWith("error", "复制失败", expect.any(String));
  });
});

describe("pasteTerminalClipboard", () => {
  it("reads the clipboard and pastes into the terminal", async () => {
    const target = clipboard({ readText: vi.fn(async () => "ls\r") });
    const term = { paste: vi.fn() };

    await expect(pasteTerminalClipboard(term, { clipboard: target })).resolves.toBe(
      true,
    );
    expect(term.paste).toHaveBeenCalledWith("ls\r");
  });

  it("does nothing for empty clipboard content", async () => {
    const target = clipboard({ readText: vi.fn(async () => "") });
    const term = { paste: vi.fn() };

    await expect(pasteTerminalClipboard(term, { clipboard: target })).resolves.toBe(
      false,
    );
    expect(term.paste).not.toHaveBeenCalled();
  });

  it("shows a toast instead of throwing when reading fails", async () => {
    const target = clipboard({
      readText: vi.fn(async () => {
        throw new Error("denied");
      }),
    });
    const notify = vi.fn();
    const term = { paste: vi.fn() };

    await expect(
      pasteTerminalClipboard(term, { clipboard: target, notify }),
    ).resolves.toBe(false);
    expect(notify).toHaveBeenCalledWith("error", "粘贴失败", expect.any(String));
    expect(term.paste).not.toHaveBeenCalled();
  });

  it("asks before pasting risky content and respects cancellation", async () => {
    const confirmPaste = vi.fn(async () => false);
    const term = { paste: vi.fn() };
    const target = clipboard({ readText: vi.fn(async () => "one\ntwo") });

    await expect(
      pasteTerminalClipboard(term, {
        clipboard: target,
        guardPaste: true,
        confirmPaste,
      }),
    ).resolves.toBe(false);
    expect(confirmPaste).toHaveBeenCalledTimes(1);
    expect(term.paste).not.toHaveBeenCalled();
  });

  it("pastes risky content unchanged after confirmation", async () => {
    const text = "one\ntwo";
    const term = { paste: vi.fn() };
    const target = clipboard({ readText: vi.fn(async () => text) });

    await expect(
      pasteTerminalClipboard(term, {
        clipboard: target,
        guardPaste: true,
        confirmPaste: async () => true,
      }),
    ).resolves.toBe(true);
    expect(term.paste).toHaveBeenCalledWith(text);
  });

  it("does not ask when the guard is disabled", async () => {
    const confirmPaste = vi.fn(async () => true);
    const term = { paste: vi.fn() };
    const target = clipboard({ readText: vi.fn(async () => "one\ntwo") });

    await pasteTerminalClipboard(term, {
      clipboard: target,
      guardPaste: false,
      confirmPaste,
    });

    expect(confirmPaste).not.toHaveBeenCalled();
    expect(term.paste).toHaveBeenCalledWith("one\ntwo");
  });

  it("guards text supplied by a native paste event", async () => {
    const confirmPaste = vi.fn(async () => false);
    const term = { paste: vi.fn() };

    await expect(
      pasteTerminalText(term, "one\ntwo", {
        guardPaste: true,
        confirmPaste,
      }),
    ).resolves.toBe(false);
    expect(term.paste).not.toHaveBeenCalled();
  });
});
