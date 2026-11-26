/**
 * Command palette overlay: searchable, grouped commands with keyboard
 * navigation, focus trapping and focus restoration. Commands are supplied by
 * the caller so the same component can serve navigation and future actions.
 */

import { el, icon, showToast } from "../lib/dom";

export interface PaletteCommand {
  id: string;
  group: string;
  title: string;
  subtitle?: string;
  keywords?: string;
  iconId?: string;
  shortcut?: string;
  run: () => void | Promise<void>;
}

export interface CommandPaletteOptions {
  getCommands: () => PaletteCommand[];
  /** Reports command failures; defaults to an error toast. */
  onError?: (message: string) => void;
}

/** Filters commands by all whitespace-separated terms (AND, case-insensitive). */
export function filterPaletteCommands(
  commands: readonly PaletteCommand[],
  query: string,
): PaletteCommand[] {
  const terms = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (terms.length === 0) {
    return [...commands];
  }
  return commands.filter((command) => {
    const haystack = `${command.title} ${command.subtitle ?? ""} ${
      command.keywords ?? ""
    }`.toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}

function hint(keys: string[], label: string): HTMLElement {
  const node = el("span", "qs-palette-hint");
  for (const key of keys) {
    node.append(el("span", "qs-kbd", [key]));
  }
  node.append(el("span", "qs-palette-hint-label", [label]));
  return node;
}

let paletteSequence = 0;

export class CommandPalette {
  private readonly options: CommandPaletteOptions;
  private readonly onGlobalKeydown: (event: KeyboardEvent) => void;
  private readonly onFocusIn: (event: FocusEvent) => void;
  private readonly idBase: string;
  private layer: HTMLElement | null = null;
  private input: HTMLInputElement | null = null;
  private results: HTMLElement | null = null;
  private commands: PaletteCommand[] = [];
  private filtered: PaletteCommand[] = [];
  private activeIndex = 0;
  private returnFocus: HTMLElement | null = null;

  constructor(options: CommandPaletteOptions) {
    this.options = options;
    this.idBase = `qs-palette-${++paletteSequence}`;
    this.onGlobalKeydown = (event) => {
      if (event.isComposing) {
        return;
      }
      if (this.layer && event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        this.close();
        return;
      }
      if (
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "k"
      ) {
        event.preventDefault();
        event.stopPropagation();
        this.toggle();
      }
    };
    document.addEventListener("keydown", this.onGlobalKeydown, true);
    this.onFocusIn = (event) => {
      if (!this.layer) {
        return;
      }
      const target = event.target;
      if (target instanceof Node && this.layer.contains(target)) {
        return;
      }
      if (document.querySelector(".qs-dialog-layer")) {
        this.close(false);
        return;
      }
      this.input?.focus({ preventScroll: true });
    };
    document.addEventListener("focusin", this.onFocusIn, true);
  }

  get isOpen(): boolean {
    return this.layer !== null;
  }

  open(): void {
    if (this.layer || document.querySelector(".qs-dialog-layer")) {
      return;
    }
    this.commands = this.options.getCommands();
    const active =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    this.returnFocus =
      active && active !== document.body && active !== document.documentElement
        ? active
        : null;
    this.activeIndex = 0;
    this.render();
    this.renderResults();
    this.input?.focus();
  }

  close(restoreFocus = true): void {
    if (!this.layer) {
      return;
    }
    const layer = this.layer;
    this.layer = null;
    this.input = null;
    this.results = null;
    this.commands = [];
    this.filtered = [];
    layer.remove();
    const target = this.returnFocus;
    this.returnFocus = null;
    if (restoreFocus && target && target.isConnected) {
      try {
        target.focus({ preventScroll: true });
      } catch {
        // Focus can fail for removed/disabled targets; closing still succeeds.
      }
    }
  }

  toggle(): void {
    if (this.layer) {
      this.close();
    } else {
      this.open();
    }
  }

  dispose(): void {
    this.close();
    document.removeEventListener("keydown", this.onGlobalKeydown, true);
    document.removeEventListener("focusin", this.onFocusIn, true);
  }

  private render(): void {
    const input = document.createElement("input");
    input.className = "qs-palette-input";
    input.type = "text";
    input.placeholder = "输入命令或搜索会话…";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.setAttribute("role", "combobox");
    input.setAttribute("aria-label", "命令面板搜索");
    input.setAttribute("aria-expanded", "true");
    input.setAttribute("aria-controls", `${this.idBase}-results`);
    input.setAttribute("aria-autocomplete", "list");
    input.addEventListener("input", () => {
      this.activeIndex = 0;
      this.renderResults();
    });
    this.input = input;

    const inputRow = el("div", "qs-palette-input-row", [
      icon("i-search"),
      input,
      el("span", "qs-kbd qs-palette-esc", ["Esc"]),
    ]);

    const results = el("div", "qs-palette-results");
    results.id = `${this.idBase}-results`;
    results.setAttribute("role", "listbox");
    results.setAttribute("aria-label", "命令结果");
    results.addEventListener("click", (event) => {
      const target =
        event.target instanceof Element
          ? event.target.closest<HTMLElement>(".qs-palette-item")
          : null;
      if (!target) {
        return;
      }
      const index = Number(target.dataset.index);
      if (Number.isInteger(index)) {
        this.execute(index);
      }
    });
    results.addEventListener("mousemove", (event) => {
      const target =
        event.target instanceof Element
          ? event.target.closest<HTMLElement>(".qs-palette-item")
          : null;
      if (!target) {
        return;
      }
      const index = Number(target.dataset.index);
      if (Number.isInteger(index)) {
        this.setActive(index);
      }
    });
    this.results = results;

    const footer = el("div", "qs-palette-foot", [
      hint(["↑", "↓"], "选择"),
      hint(["↵"], "执行"),
      hint(["Esc"], "关闭"),
    ]);

    const panel = el("div", "qs-palette", [inputRow, results, footer]);
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-modal", "true");
    panel.setAttribute("aria-label", "命令面板");
    panel.addEventListener("mousedown", (event) => {
      if (event.target !== input) {
        event.preventDefault();
      }
    });
    panel.addEventListener("keydown", (event) => this.onKeydown(event));

    const backdrop = el("div", "qs-palette-backdrop");
    backdrop.addEventListener("click", () => this.close());

    const layer = el("div", "qs-palette-layer", [backdrop, panel]);
    this.layer = layer;
    document.body.append(layer);
  }

  private renderResults(): void {
    const results = this.results;
    const input = this.input;
    if (!results || !input) {
      return;
    }
    this.filtered = filterPaletteCommands(this.commands, input.value);
    if (this.filtered.length === 0) {
      results.replaceChildren(
        el("div", "qs-palette-empty", [
          icon("i-search"),
          el("div", "qs-palette-empty-title", ["没有匹配的命令"]),
          el("div", "qs-palette-empty-hint", [
            "试试“新建”、“设置”或“会话”",
          ]),
        ]),
      );
      input.removeAttribute("aria-activedescendant");
      return;
    }

    if (this.activeIndex >= this.filtered.length) {
      this.activeIndex = this.filtered.length - 1;
    }
    if (this.activeIndex < 0) {
      this.activeIndex = 0;
    }

    const groups = new Map<
      string,
      Array<{ command: PaletteCommand; index: number }>
    >();
    this.filtered.forEach((command, index) => {
      const bucket = groups.get(command.group) ?? [];
      bucket.push({ command, index });
      groups.set(command.group, bucket);
    });

    const children: HTMLElement[] = [];
    for (const [group, items] of groups) {
      const groupTitle = el("div", "qs-palette-group", [group]);
      groupTitle.setAttribute("role", "presentation");
      children.push(groupTitle);
      for (const { command, index } of items) {
        const active = index === this.activeIndex;
        const item = el(
          "div",
          active ? "qs-palette-item is-active" : "qs-palette-item",
          [
            el("span", "qs-palette-item-icon", [
              icon(command.iconId ?? "i-zap"),
            ]),
            el("span", "qs-palette-item-main", [
              el("span", "qs-palette-item-title", [command.title]),
              ...(command.subtitle
                ? [el("span", "qs-palette-item-sub", [command.subtitle])]
                : []),
            ]),
            ...(command.shortcut
              ? [
                  el("span", "qs-kbd qs-palette-shortcut", [
                    command.shortcut,
                  ]),
                ]
              : []),
          ],
        );
        item.id = `${this.idBase}-item-${index}`;
        item.dataset.index = String(index);
        item.setAttribute("role", "option");
        item.setAttribute("aria-selected", String(active));
        children.push(item);
      }
    }
    results.replaceChildren(...children);

    const activeItem = results.querySelector<HTMLElement>(
      ".qs-palette-item.is-active",
    );
    if (activeItem) {
      input.setAttribute("aria-activedescendant", activeItem.id);
      if (typeof activeItem.scrollIntoView === "function") {
        activeItem.scrollIntoView({ block: "nearest" });
      }
    } else {
      input.removeAttribute("aria-activedescendant");
    }
  }

  private setActive(index: number): void {
    if (this.filtered.length === 0) {
      return;
    }
    const clamped = Math.max(
      0,
      Math.min(index, this.filtered.length - 1),
    );
    if (clamped === this.activeIndex) {
      return;
    }
    this.activeIndex = clamped;
    const results = this.results;
    const input = this.input;
    if (!results) {
      return;
    }
    const items = results.querySelectorAll<HTMLElement>(".qs-palette-item");
    items.forEach((item, itemIndex) => {
      const active = itemIndex === clamped;
      item.classList.toggle("is-active", active);
      item.setAttribute("aria-selected", String(active));
      if (active && input) {
        input.setAttribute("aria-activedescendant", item.id);
        if (typeof item.scrollIntoView === "function") {
          item.scrollIntoView({ block: "nearest" });
        }
      }
    });
  }

  private onKeydown(event: KeyboardEvent): void {
    if (event.isComposing) {
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      this.close();
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      this.setActive(this.activeIndex + 1);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      this.setActive(this.activeIndex - 1);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      this.execute(this.activeIndex);
      return;
    }
    if (event.key === "Tab") {
      event.preventDefault();
      this.input?.focus();
    }
  }

  private execute(index: number): void {
    const command = this.filtered[index];
    if (!command) {
      return;
    }
    this.close();
    try {
      const result = command.run();
      if (result && typeof (result as Promise<void>).catch === "function") {
        void (result as Promise<void>).catch((error) => this.report(error));
      }
    } catch (error) {
      this.report(error);
    }
  }

  private report(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    if (this.options.onError) {
      this.options.onError(message);
      return;
    }
    showToast("error", "命令执行失败", message);
  }
}
