import { describe, expect, it, vi } from "vitest";
import { PasteGate } from "./paste-gate";

describe("PasteGate", () => {
  it("serializes paste attempts so only one confirmation can be pending", async () => {
    const gate = new PasteGate();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = vi.fn(async () => pending);
    const second = vi.fn(async () => undefined);

    expect(gate.run(first)).toBe(true);
    expect(gate.run(second)).toBe(false);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();

    release();
    await pending;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(gate.run(second)).toBe(true);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it("reopens after a rejected task", async () => {
    const gate = new PasteGate();
    expect(
      gate.run(async () => {
        throw new Error("denied");
      }),
    ).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(gate.run(async () => undefined)).toBe(true);
  });
});
