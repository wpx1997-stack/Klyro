import { afterEach, describe, expect, it } from "vitest";
import type { PasteRisk } from "./paste-guard";
import { confirmPasteRisk } from "./paste-dialog";

const risk: PasteRisk = {
  lines: 2,
  chars: 7,
  reasons: ["multiline"],
  preview: "one\ntwo",
};

function dialog(): HTMLElement {
  return document.querySelector<HTMLElement>(".qs-dialog")!;
}

afterEach(() => {
  document.body.replaceChildren();
});

describe("confirmPasteRisk", () => {
  it("shows the reasons, counts and preview", async () => {
    const promise = confirmPasteRisk(risk);

    expect(dialog().textContent).toContain("确认粘贴");
    expect(dialog().textContent).toContain("多行");
    expect(dialog().textContent).toContain("2 行");
    expect(dialog().textContent).toContain("7 个字符");
    expect(
      dialog().querySelector<HTMLElement>(".qs-paste-preview")?.textContent,
    ).toBe("one\ntwo");

    dialog().querySelector<HTMLButtonElement>(".qs-paste-cancel")!.click();
    await expect(promise).resolves.toBe(false);
  });

  it("resolves true when the user still pastes", async () => {
    const promise = confirmPasteRisk(risk);

    dialog().querySelector<HTMLButtonElement>(".qs-paste-confirm")!.click();
    await expect(promise).resolves.toBe(true);
  });

  it("lists control and large reasons", async () => {
    const promise = confirmPasteRisk({
      lines: 600,
      chars: 120_000,
      reasons: ["control", "large"],
      preview: "preview",
    });

    expect(dialog().textContent).toContain("控制字符");
    expect(dialog().textContent).toContain("过大");
    dialog().querySelector<HTMLButtonElement>(".qs-paste-cancel")!.click();
    await promise;
  });
});
