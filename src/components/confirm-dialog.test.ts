import { afterEach, describe, expect, it } from "vitest";
import { confirmDialog } from "./confirm-dialog";

afterEach(() => {
  document.body.replaceChildren();
});

function confirmButton(): HTMLButtonElement {
  return document.querySelector<HTMLButtonElement>(".qs-dialog .qs-btn-danger")!;
}

function cancelButton(): HTMLButtonElement {
  return document.querySelector<HTMLButtonElement>(".qs-dialog .qs-btn-secondary")!;
}

function layer(): HTMLElement {
  return document.querySelector<HTMLElement>(".qs-dialog-layer")!;
}

describe("confirmDialog", () => {
  it("resolves true on confirm even though closing also fires onClose", async () => {
    const result = confirmDialog({
      title: "删除会话",
      message: "会话将被删除。",
      confirmLabel: "删除会话",
      danger: true,
    });

    confirmButton().click();

    await expect(result).resolves.toBe(true);
    expect(document.querySelector(".qs-dialog")).toBeNull();
  });

  it("settles only once when confirm closes the dialog", async () => {
    const OriginalPromise = globalThis.Promise;
    let resolveCalls = 0;

    // The dialog resolves its promise before closing; closing then invokes
    // onClose, which tries to resolve false. The internal guard must ensure the
    // tracked resolve runs exactly once.
    class TrackingPromise<T> extends OriginalPromise<T> {
      constructor(
        executor: (
          resolve: (value: T | PromiseLike<T>) => void,
          reject: (reason?: unknown) => void,
        ) => void,
      ) {
        super((resolve, reject) => {
          executor((value) => {
            // jsdom's mutation observers also create promises while the
            // dialog is built; only the boolean settlement matters here.
            if (typeof value === "boolean") {
              resolveCalls += 1;
            }
            resolve(value);
          }, reject);
        });
      }
    }

    globalThis.Promise = TrackingPromise as unknown as PromiseConstructor;
    let result: Promise<boolean>;
    try {
      result = confirmDialog({
        title: "删除分组",
        message: "分组将被删除。",
        confirmLabel: "删除分组",
        danger: true,
      });
    } finally {
      globalThis.Promise = OriginalPromise;
    }

    confirmButton().click();
    // Both settle(true) and the closing onClose's settle(false) run
    // synchronously, so the guard can be observed before awaiting.
    expect(resolveCalls).toBe(1);

    await expect(result!).resolves.toBe(true);
  });

  it("resolves false on cancel", async () => {
    const result = confirmDialog({ title: "删除", message: "确定？" });

    cancelButton().click();

    await expect(result).resolves.toBe(false);
    expect(document.querySelector(".qs-dialog")).toBeNull();
  });

  it("resolves false on Escape", async () => {
    const result = confirmDialog({ title: "删除", message: "确定？" });

    layer().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

    await expect(result).resolves.toBe(false);
    expect(document.querySelector(".qs-dialog")).toBeNull();
  });

  it("resolves false on a backdrop click", async () => {
    const result = confirmDialog({ title: "删除", message: "确定？" });

    document.querySelector<HTMLElement>(".qs-dialog-backdrop")!.click();

    await expect(result).resolves.toBe(false);
    expect(document.querySelector(".qs-dialog")).toBeNull();
  });
});
