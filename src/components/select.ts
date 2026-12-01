/**
 * Custom single-select control.
 *
 * The native `<select>` popup is drawn by the OS in WebView2 and ignores the
 * app theme, so the option list is rendered with `openMenu` instead. The
 * trigger looks like the other form fields and exposes the current label.
 */

import { el, icon } from "../lib/dom";
import { openMenu, type MenuHandle } from "./menu";

export interface SelectOption {
  value: string;
  label: string;
}

export interface SelectOptions {
  id: string;
  options: readonly SelectOption[];
  value: string;
  ariaLabel?: string;
  onChange(value: string): void;
}

export interface SelectHandle {
  readonly root: HTMLButtonElement;
  getValue(): string;
  setValue(value: string): void;
  setDisabled(disabled: boolean): void;
}

export function createSelect(options: SelectOptions): SelectHandle {
  let value = options.value;
  let menu: MenuHandle | null = null;

  const label = el("span", "qs-combobox__value");
  const trigger = el("button", "qs-combobox", [
    label,
    icon("i-chevron-down", "qs-icon qs-combobox__chevron"),
  ]);
  trigger.type = "button";
  trigger.id = options.id;
  trigger.setAttribute("aria-haspopup", "menu");
  trigger.setAttribute("aria-expanded", "false");
  if (options.ariaLabel) {
    trigger.setAttribute("aria-label", options.ariaLabel);
  }

  function labelFor(next: string): string {
    return options.options.find((item) => item.value === next)?.label ?? next;
  }

  function render(): void {
    label.textContent = labelFor(value);
  }

  function close(): void {
    menu?.close();
  }

  function open(): void {
    trigger.setAttribute("aria-expanded", "true");
    menu = openMenu({
      entries: options.options.map((option) => ({
        label: option.label,
        checked: option.value === value,
        onSelect: () => {
          if (option.value === value) {
            return;
          }
          value = option.value;
          render();
          options.onChange(option.value);
        },
      })),
      anchor: trigger,
      matchAnchorWidth: true,
      focusChecked: true,
      ignoreAnchorPointerDown: true,
      ariaLabel: options.ariaLabel ?? labelFor(value),
      returnFocus: () => trigger,
      onClose: () => {
        menu = null;
        trigger.setAttribute("aria-expanded", "false");
      },
    });
  }

  trigger.addEventListener("click", () => {
    if (trigger.disabled) {
      return;
    }
    if (menu) {
      close();
      return;
    }
    open();
  });

  trigger.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") {
      return;
    }
    event.preventDefault();
    if (!menu) {
      open();
    }
  });

  render();

  return {
    root: trigger,
    getValue: () => value,
    setValue(next: string): void {
      value = next;
      render();
    },
    setDisabled(disabled: boolean): void {
      trigger.disabled = disabled;
      if (disabled) {
        close();
      }
    },
  };
}
