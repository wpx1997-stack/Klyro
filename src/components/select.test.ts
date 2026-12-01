import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSelect } from "./select";

beforeEach(() => {
  document.body.replaceChildren();
});

function option(label: string): HTMLButtonElement {
  const node = Array.from(
    document.querySelectorAll<HTMLButtonElement>(".qs-menu__item"),
  ).find((item) => item.textContent?.trim() === label);
  if (!node) {
    throw new Error(`missing option ${label}`);
  }
  return node;
}

describe("createSelect", () => {
  it("opens the list, selects an option and reports the change", () => {
    const onChange = vi.fn();
    const select = createSelect({
      id: "qs-test-select",
      options: [
        { value: "a", label: "选项 A" },
        { value: "b", label: "选项 B" },
      ],
      value: "a",
      ariaLabel: "测试",
      onChange,
    });
    document.body.append(select.root);

    expect(select.root.textContent).toContain("选项 A");
    select.root.click();
    expect(select.root.getAttribute("aria-expanded")).toBe("true");

    option("选项 B").click();

    expect(select.getValue()).toBe("b");
    expect(select.root.textContent).toContain("选项 B");
    expect(onChange).toHaveBeenCalledWith("b");
    expect(select.root.getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector(".qs-menu")).toBeNull();
  });

  it("opens with the keyboard and closes when the trigger is clicked again", () => {
    const select = createSelect({
      id: "qs-test-select",
      options: [{ value: "a", label: "选项 A" }],
      value: "a",
      onChange: () => {},
    });
    document.body.append(select.root);

    select.root.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
    );
    expect(select.root.getAttribute("aria-expanded")).toBe("true");

    select.root.click();
    expect(select.root.getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector(".qs-menu")).toBeNull();
  });
});
