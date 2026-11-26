/**
 * Topbar quick-command button and popover.
 *
 * Two tabs separate the read-only built-in catalog from the user's persisted
 * snippets. Each tab keeps its own search and category filter. Clicking a card
 * inserts the command into the active terminal; the play button runs it.
 * Create/edit/delete use the shared dialog components and the SnippetStore.
 */

import { confirmDialog } from "../components/confirm-dialog";
import { openDialog, type DialogHandle } from "../components/dialog";
import { createField } from "../components/field";
import { toIpcError } from "../ipc/errors";
import type { SnippetForm } from "../ipc/types";
import { el, icon } from "../lib/dom";
import { BUILTIN_SNIPPETS, type BuiltinSnippet } from "./builtin-snippets";
import {
  fromBuiltinSnippet,
  fromUserSnippet,
  type QuickCommand,
} from "./quick-command";
import type { SnippetStore } from "./snippet-store";

export interface SnippetActions {
  insert(command: QuickCommand): void;
  run(command: QuickCommand): void;
}

export interface SnippetPopoverOptions {
  store: SnippetStore;
  actions: SnippetActions;
  /** Built-in catalog; defaults to the shipped list (injectable in tests). */
  builtins?: readonly BuiltinSnippet[];
  /** Reports delete failures (defaults to silence in tests). */
  onError?: (message: string) => void;
}

const ALL_CATEGORIES = "全部";

type SnippetTab = "builtin" | "mine";

let sequence = 0;

export class SnippetPopover {
  readonly button: HTMLButtonElement;
  readonly element: HTMLElement;

  private readonly options: SnippetPopoverOptions;
  private readonly builtins: readonly BuiltinSnippet[];
  private readonly popoverId: string;
  private readonly searchInput: HTMLInputElement;
  private readonly count: HTMLElement;
  private readonly tabs: HTMLElement;
  private readonly tabButtons: Record<SnippetTab, HTMLButtonElement>;
  private readonly chips: HTMLElement;
  private readonly list: HTMLElement;
  private readonly unsubscribeStore: () => void;
  private readonly searches = { builtin: "", mine: "" };
  private readonly categories = {
    builtin: ALL_CATEGORIES,
    mine: ALL_CATEGORIES,
  };
  private opened = false;
  private hadFocus = false;
  private tab: SnippetTab = "builtin";

  constructor(options: SnippetPopoverOptions) {
    this.options = options;
    this.builtins = options.builtins ?? BUILTIN_SNIPPETS;
    this.popoverId = `qs-snippet-popover-${++sequence}`;

    this.button = el("button", "qs-icon-btn qs-topbar-snippets", [icon("i-zap")]);
    this.button.type = "button";
    this.button.title = "快捷命令";
    this.button.setAttribute("aria-label", "快捷命令");
    this.button.setAttribute("aria-haspopup", "dialog");
    this.button.setAttribute("aria-controls", this.popoverId);
    this.button.setAttribute("aria-expanded", "false");
    this.button.addEventListener("click", () => this.toggle());

    this.count = el("span", "qs-snippet-count");
    const title = el("div", "qs-snippet-title-wrap", [
      el("span", "qs-snippet-title", ["快捷命令"]),
      this.count,
    ]);

    const addButton = this.actionButton("qs-snippet-add", "i-plus", "新建快捷命令");
    addButton.addEventListener("click", () => this.openForm(null));
    const closeButton = this.actionButton("qs-snippet-close", "i-x", "关闭");
    closeButton.addEventListener("click", () => this.close());

    const head = el("header", "qs-snippet-head", [
      title,
      el("div", "qs-snippet-head-actions", [addButton, closeButton]),
    ]);

    const makeTab = (tab: SnippetTab, label: string): HTMLButtonElement => {
      const button = el("button", "qs-snippet-tab", [label]);
      button.type = "button";
      button.dataset.tab = tab;
      button.setAttribute("role", "tab");
      button.setAttribute("aria-selected", "false");
      button.tabIndex = -1;
      button.addEventListener("click", () => this.selectTab(tab));
      return button;
    };
    this.tabButtons = {
      builtin: makeTab("builtin", "内置"),
      mine: makeTab("mine", "我的"),
    };
    this.tabs = el("div", "qs-snippet-tabs", [
      this.tabButtons.builtin,
      this.tabButtons.mine,
    ]);
    this.tabs.setAttribute("role", "tablist");
    this.tabs.setAttribute("aria-label", "快捷命令来源");
    this.tabs.addEventListener("keydown", this.onTabsKeyDown);

    this.searchInput = el("input", "qs-snippet-search-input");
    this.searchInput.type = "text";
    this.searchInput.placeholder = "搜索快捷命令…";
    this.searchInput.setAttribute("aria-label", "搜索快捷命令");
    this.searchInput.autocomplete = "off";
    this.searchInput.spellcheck = false;
    this.searchInput.addEventListener("input", () => {
      this.searches[this.tab] = this.searchInput.value;
      this.renderList();
    });
    const search = el("div", "qs-search-field qs-snippet-search", [
      icon("i-search"),
      this.searchInput,
    ]);

    this.chips = el("div", "qs-snippet-chips");
    this.chips.setAttribute("role", "group");
    this.chips.setAttribute("aria-label", "分类");
    this.list = el("div", "qs-snippet-list");

    this.element = el("section", "qs-snippet-popover", [
      head,
      this.tabs,
      search,
      this.chips,
      this.list,
    ]);
    this.element.id = this.popoverId;
    this.element.hidden = true;
    this.element.tabIndex = -1;
    this.element.setAttribute("role", "dialog");
    this.element.setAttribute("aria-modal", "false");
    this.element.setAttribute("aria-label", "快捷命令");
    this.element.addEventListener("focusin", () => {
      this.hadFocus = true;
    });

    this.unsubscribeStore = options.store.subscribe(() => this.render());
    this.render();
  }

  dispose(): void {
    this.unsubscribeStore();
    this.close(false);
    this.element.remove();
    this.button.remove();
  }

  open(): void {
    this.show();
  }

  private toggle(): void {
    if (this.opened) {
      this.close();
    } else {
      this.show();
    }
  }

  private show(): void {
    if (this.opened) {
      return;
    }
    this.opened = true;
    this.hadFocus = true;
    this.element.hidden = false;
    this.button.setAttribute("aria-expanded", "true");
    document.addEventListener("pointerdown", this.onPointerDown, true);
    document.addEventListener("keydown", this.onKeyDown);
    this.searchInput.focus();
  }

  /** Closes the popover; callers can use it to make room for another panel. */
  close(restoreFocus = true): void {
    if (!this.opened) {
      this.hadFocus = false;
      return;
    }
    const restore = restoreFocus && this.hadFocus && !this.button.disabled;
    this.opened = false;
    this.hadFocus = false;
    this.element.hidden = true;
    this.button.setAttribute("aria-expanded", "false");
    document.removeEventListener("pointerdown", this.onPointerDown, true);
    document.removeEventListener("keydown", this.onKeyDown);
    if (restore) {
      this.button.focus();
    }
  }

  private readonly onPointerDown = (event: PointerEvent): void => {
    // A modal CRUD dialog sits outside the popover; clicks there must not
    // dismiss the list behind it.
    if (document.querySelector(".qs-dialog-layer")) {
      return;
    }
    const target = event.target;
    if (!(target instanceof Node)) {
      return;
    }
    if (this.element.contains(target) || this.button.contains(target)) {
      return;
    }
    this.close(false);
  };

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (document.querySelector(".qs-dialog-layer")) {
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      this.close();
    }
  };

  private render(): void {
    const commands = this.commandsFor(this.tab);
    this.count.textContent = String(commands.length);
    this.updateTabs();
    this.searchInput.value = this.searches[this.tab];
    this.searchInput.placeholder =
      this.tab === "builtin" ? "搜索内置命令…" : "搜索我的命令…";
    this.renderChips();
    this.renderList();
  }

  private updateTabs(): void {
    for (const tab of ["builtin", "mine"] as const) {
      const active = tab === this.tab;
      const button = this.tabButtons[tab];
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-selected", String(active));
      button.tabIndex = active ? 0 : -1;
    }
  }

  private selectTab(tab: SnippetTab): void {
    if (this.tab === tab) {
      return;
    }
    this.tab = tab;
    this.render();
  }

  private readonly onTabsKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") {
      return;
    }
    event.preventDefault();
    const next: SnippetTab = this.tab === "builtin" ? "mine" : "builtin";
    this.selectTab(next);
    this.tabButtons[next].focus();
  };

  private commandsFor(tab: SnippetTab): QuickCommand[] {
    return tab === "builtin"
      ? this.builtins.map(fromBuiltinSnippet)
      : this.options.store.snapshot().snippets.map(fromUserSnippet);
  }

  private renderChips(): void {
    const commands = this.commandsFor(this.tab);
    const categories = [
      ALL_CATEGORIES,
      ...new Set(commands.map((command) => command.category)),
    ];
    if (!categories.includes(this.categories[this.tab])) {
      this.categories[this.tab] = ALL_CATEGORIES;
    }
    const selected = this.categories[this.tab];
    this.chips.replaceChildren(
      ...categories.map((category) => {
        const chip = el("button", "qs-snippet-chip", [category]);
        chip.type = "button";
        chip.dataset.category = category;
        const active = category === selected;
        chip.classList.toggle("is-active", active);
        chip.setAttribute("aria-pressed", String(active));
        chip.addEventListener("click", () => this.selectCategory(category));
        return chip;
      }),
    );
  }

  private selectCategory(category: string): void {
    const hadFocus =
      document.activeElement instanceof HTMLElement &&
      this.chips.contains(document.activeElement);
    this.categories[this.tab] = category;
    this.render();
    if (hadFocus) {
      Array.from(
        this.chips.querySelectorAll<HTMLButtonElement>(".qs-snippet-chip"),
      )
        .find((chip) => chip.dataset.category === category)
        ?.focus();
    }
  }

  private renderList(): void {
    this.list.replaceChildren();
    const all = this.commandsFor(this.tab);
    const commands = this.visibleCommands();

    if (commands.length > 0) {
      this.list.append(...commands.map((command) => this.card(command)));
      return;
    }
    if (this.tab === "builtin") {
      this.list.append(
        this.empty(
          all.length === 0 ? "没有内置命令" : "没有匹配的内置命令",
        ),
      );
      return;
    }
    const state = this.options.store.snapshot();
    if (all.length === 0) {
      this.list.append(
        this.empty(
          state.loading ? "正在加载快捷命令…" : "还没有自己的快捷命令",
          state.loading ? undefined : "从“内置”复制一条，或点击右上角 + 新建。",
        ),
      );
      return;
    }
    this.list.append(this.empty("没有匹配的快捷命令"));
  }

  private visibleCommands(): QuickCommand[] {
    const needle = this.searches[this.tab].trim().toLocaleLowerCase();
    const category = this.categories[this.tab];
    return this.commandsFor(this.tab).filter((command) => {
      if (category !== ALL_CATEGORIES && command.category !== category) {
        return false;
      }
      if (!needle) {
        return true;
      }
      return [
        command.name,
        command.command,
        command.category,
        command.description,
      ].some((value) => value.toLocaleLowerCase().includes(needle));
    });
  }

  private card(command: QuickCommand): HTMLElement {
    // The card itself is a pointer-friendly surface; every keyboard action is
    // a real button, so nested controls never inherit the insert behavior.
    const card = el("article", "qs-snippet-card");

    const main = el("div", "qs-snippet-card-main");
    const titleRow = el("div", "qs-snippet-card-top", [
      el("span", "qs-snippet-name", [command.name]),
    ]);
    if (command.source === "builtin") {
      titleRow.append(el("span", "qs-snippet-source", ["内置"]));
    }
    titleRow.append(el("span", "qs-snippet-category", [command.category]));

    const code = el("code", "qs-snippet-command", [command.command]);
    code.title = command.command;
    main.append(titleRow, code);
    if (command.description) {
      main.append(el("p", "qs-snippet-desc", [command.description]));
    }

    const insert = this.actionButton(
      "qs-snippet-insert",
      "i-terminal",
      `填入 ${command.name}`,
    );
    const play = this.actionButton(
      "qs-snippet-play",
      "i-play",
      `执行 ${command.name}`,
    );
    if (command.requiresInput) {
      const label = "先填入并替换占位符后再执行";
      play.disabled = true;
      play.title = label;
      play.setAttribute("aria-label", label);
    }
    this.bindAction(insert, () => this.activate("insert", command));
    this.bindAction(play, () => this.activate("run", command));

    const actions = el("div", "qs-snippet-card-actions", [insert, play]);
    if (command.source === "builtin") {
      const copy = this.actionButton(
        "qs-snippet-copy",
        "i-copy",
        `复制 ${command.name}`,
      );
      this.bindAction(copy, () => this.openForm(null, command));
      actions.append(copy);
    } else {
      const edit = this.actionButton(
        "qs-snippet-edit",
        "i-pencil",
        `编辑 ${command.name}`,
      );
      const remove = this.actionButton(
        "qs-snippet-delete",
        "i-trash",
        `删除 ${command.name}`,
      );
      this.bindAction(edit, () => this.openForm(command));
      this.bindAction(remove, () => {
        void this.removeSnippet(command);
      });
      actions.append(edit, remove);
    }

    card.append(main, actions);
    card.addEventListener("click", (event) => {
      const target = event.target;
      if (target instanceof Element && target.closest("button")) {
        return;
      }
      this.activate("insert", command);
    });
    return card;
  }

  private activate(kind: "insert" | "run", command: QuickCommand): void {
    this.close();
    this.options.actions[kind](command);
  }

  private openForm(existing: QuickCommand | null, seed?: QuickCommand): void {
    const nameInput = el("input", "qs-input qs-snippet-form-name");
    nameInput.id = "snippet-name";
    nameInput.value = existing?.name ?? (seed ? `${seed.name}（副本）` : "");
    nameInput.placeholder = "例如：Nginx 实时日志";

    const categoryInput = el("input", "qs-input qs-snippet-form-category");
    categoryInput.id = "snippet-category";
    categoryInput.value = existing?.category ?? seed?.category ?? "其他";
    categoryInput.placeholder = "其他";

    const commandInput = el("textarea", "qs-textarea qs-snippet-form-command");
    commandInput.id = "snippet-command";
    commandInput.rows = 3;
    commandInput.value = existing?.command ?? seed?.command ?? "";
    commandInput.placeholder = "例如：tail -f /var/log/nginx/access.log";
    commandInput.spellcheck = false;

    const descriptionInput = el("input", "qs-input qs-snippet-form-description");
    descriptionInput.id = "snippet-description";
    descriptionInput.value = existing?.description ?? seed?.description ?? "";
    descriptionInput.placeholder = "可选，说明这条命令的用途";

    const error = el("div", "qs-snippet-form-error");
    error.hidden = true;
    error.setAttribute("role", "alert");

    const grid = el("div", "qs-form-grid", [
      createField({
        label: "名称",
        control: nameInput,
        controlId: nameInput.id,
        required: true,
      }).root,
      createField({
        label: "分类",
        control: categoryInput,
        controlId: categoryInput.id,
      }).root,
      createField({
        label: "命令",
        control: commandInput,
        controlId: commandInput.id,
        required: true,
        hint: "单行命令，插入后需手动回车",
        full: true,
      }).root,
      createField({
        label: "说明",
        control: descriptionInput,
        controlId: descriptionInput.id,
        full: true,
      }).root,
    ]);
    const form = el("form", "qs-snippet-form", [error, grid]);
    form.noValidate = true;

    const cancel = el("button", "qs-btn qs-btn-secondary qs-snippet-cancel", [
      "取消",
    ]);
    cancel.type = "button";
    const save = el("button", "qs-btn qs-btn-primary qs-snippet-save", ["保存"]);
    save.type = "button";
    const footer = el("div", "qs-dialog-foot", [cancel, save]);

    let dialog: DialogHandle;
    dialog = openDialog({
      title: existing
        ? "编辑快捷命令"
        : seed
          ? "复制为我的快捷命令"
          : "新建快捷命令",
      iconId: "i-zap",
      body: form,
      footer,
      initialFocus: nameInput,
      returnFocus: () => (this.opened ? this.searchInput : this.button),
    });

    const showError = (message: string): void => {
      error.textContent = message;
      error.hidden = false;
    };

    let saving = false;
    const submit = async (): Promise<void> => {
      if (saving) {
        return;
      }
      error.hidden = true;
      const fields: SnippetForm = {
        name: nameInput.value.trim(),
        command: commandInput.value.trim(),
        category: categoryInput.value.trim(),
        description: descriptionInput.value.trim(),
      };
      if (!fields.name) {
        showError("名称不能为空");
        nameInput.focus();
        return;
      }
      if (!fields.command) {
        showError("命令不能为空");
        commandInput.focus();
        return;
      }
      if (fields.command.includes("\n") || fields.command.includes("\r")) {
        showError("快捷命令必须是单行命令");
        commandInput.focus();
        return;
      }

      saving = true;
      save.disabled = true;
      save.textContent = "保存中…";
      try {
        if (existing) {
          await this.options.store.update(existing.id, fields);
        } else {
          await this.options.store.create(fields);
          this.tab = "mine";
          this.searches.mine = "";
          this.categories.mine = ALL_CATEGORIES;
          this.render();
        }
        dialog.close();
      } catch (caught) {
        showError(toIpcError(caught).message);
      } finally {
        saving = false;
        save.disabled = false;
        save.textContent = "保存";
      }
    };

    cancel.addEventListener("click", () => dialog.close());
    save.addEventListener("click", () => {
      void submit();
    });
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void submit();
    });
  }

  private async removeSnippet(command: QuickCommand): Promise<void> {
    const confirmed = await confirmDialog({
      title: "删除快捷命令",
      message: `确定删除“${command.name}”吗？`,
      detail: "删除后无法恢复。",
      danger: true,
      confirmLabel: "删除",
      returnFocus: () => (this.opened ? this.searchInput : this.button),
    });
    if (!confirmed) {
      return;
    }
    try {
      await this.options.store.remove(command.id);
    } catch (error) {
      this.options.onError?.(toIpcError(error).message);
    }
  }

  private empty(message: string, hint?: string): HTMLElement {
    const children = [el("div", "qs-snippet-empty-title", [message])];
    if (hint) {
      children.push(el("div", "qs-snippet-empty-hint", [hint]));
    }
    return el("div", "qs-snippet-empty", children);
  }

  private actionButton(
    className: string,
    iconId: string,
    label: string,
  ): HTMLButtonElement {
    const button = el("button", `qs-icon-btn ${className}`, [icon(iconId)]);
    button.type = "button";
    button.title = label;
    button.setAttribute("aria-label", label);
    return button;
  }

  /**
   * Wires a button for both pointer and keyboard activation. Handling Enter
   * and Space explicitly keeps the behavior consistent across nested cards
   * and test environments; `preventDefault` suppresses the native click.
   */
  private bindAction(button: HTMLButtonElement, run: () => void): void {
    const activate = (): void => {
      if (button.disabled) {
        return;
      }
      run();
    };
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      activate();
    });
    button.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      activate();
    });
  }
}
