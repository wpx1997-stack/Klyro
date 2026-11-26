import { afterEach, describe, expect, it } from "vitest";
import {
  promptSplitPath,
  validateSplitPath,
} from "./split-path-dialog";
import { el } from "../lib/dom";

function input(): HTMLInputElement {
  return document.querySelector<HTMLInputElement>(".qs-split-path-input")!;
}

function confirm(): HTMLButtonElement {
  return document.querySelector<HTMLButtonElement>(
    ".qs-split-path-confirm",
  )!;
}

afterEach(() => {
  document.body.replaceChildren();
});

describe("validateSplitPath", () => {
  it("accepts absolute paths with spaces and Chinese", () => {
    expect(validateSplitPath("/var/log/a.log")).toBeNull();
    expect(validateSplitPath("/var/log/a b/中文.log")).toBeNull();
  });

  it("rejects empty, relative, newline and NUL paths", () => {
    expect(validateSplitPath("")).not.toBeNull();
    expect(validateSplitPath("relative.log")).not.toBeNull();
    expect(validateSplitPath("/var/log/a\nb.log")).not.toBeNull();
    expect(validateSplitPath("/var/log/a\u0000b.log")).not.toBeNull();
    expect(validateSplitPath("/var/log/a\tb.log")).not.toBeNull();
    expect(validateSplitPath("/var/log/a\u0085b.log")).not.toBeNull();
  });
});

describe("promptSplitPath", () => {
  it("prefills the default path and resolves on Enter", async () => {
    const promise = promptSplitPath("/var/log/");
    expect(input().value).toBe("/var/log/");

    input().value = "/var/log/nginx/error.log";
    input().dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      }),
    );

    await expect(promise).resolves.toBe("/var/log/nginx/error.log");
    expect(document.querySelector(".qs-dialog-layer")).toBeNull();
  });

  it("keeps the dialog open with an inline error for relative paths", async () => {
    const promise = promptSplitPath("/var/log/");
    input().value = "relative.log";
    confirm().click();

    expect(document.querySelector(".qs-dialog-layer")).not.toBeNull();
    expect(document.querySelector(".qs-field-error")?.textContent).toBe(
      "日志路径必须是绝对路径",
    );

    input().value = "/var/log/ok.log";
    confirm().click();
    await expect(promise).resolves.toBe("/var/log/ok.log");
  });

  it("resolves null when cancelled", async () => {
    const promise = promptSplitPath("/var/log/");
    const cancel = Array.from(
      document.querySelectorAll<HTMLButtonElement>(".qs-dialog-foot button"),
    ).find((button) => button.textContent === "取消")!;
    cancel.click();

    await expect(promise).resolves.toBeNull();
  });

  it("returns focus to the opener after closing", async () => {
    const opener = el("button", "qs-opener", ["打开"]);
    document.body.append(opener);
    opener.focus();

    const promise = promptSplitPath("/var/log/");
    confirm().click();
    await promise;

    expect(document.activeElement).toBe(opener);
  });
});
