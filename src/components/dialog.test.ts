import { describe, expect, it } from "vitest";
import { openDialog } from "./dialog";

function button(label: string): HTMLButtonElement {
  const node = document.createElement("button");
  node.type = "button";
  node.textContent = label;
  document.body.append(node);
  return node;
}

describe("openDialog return focus", () => {
  it("focuses an explicit element after closing", () => {
    const trigger = button("trigger");
    const target = button("target");
    trigger.focus();

    const dialog = openDialog({
      title: "test",
      body: document.createElement("div"),
      returnFocus: target,
    });
    dialog.close();

    expect(document.activeElement).toBe(target);
    trigger.remove();
    target.remove();
  });

  it("resolves the target at close time so re-rendered elements work", () => {
    const trigger = button("trigger");
    trigger.focus();
    let replacement: HTMLButtonElement | null = null;

    const dialog = openDialog({
      title: "test",
      body: document.createElement("div"),
      returnFocus: () => replacement,
    });

    // Simulate a store re-render: the original invoker is gone and a new one
    // for the same logical item exists when the dialog closes.
    trigger.remove();
    replacement = button("replacement");
    dialog.close();

    expect(document.activeElement).toBe(replacement);
    replacement.remove();
  });

  it("never restores focus to <body>", () => {
    const trigger = button("trigger");
    trigger.focus();

    const dialog = openDialog({
      title: "test",
      body: document.createElement("div"),
      returnFocus: () => document.body,
    });
    dialog.close();

    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });
});
