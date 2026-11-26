/**
 * Topbar quick-command button and popover.
 *
 * Lists saved single-line commands with search and category filters. Clicking
 * a card inserts the command into the active terminal; the play button runs it.
 * Create/edit/delete use the shared dialog components and the SnippetStore.
 */

import { confirmDialog } from "../components/confirm-dialog";
import { openDialog, type DialogHandle } from "../components/dialog";
import { createField } from "../components/field";
import { toIpcError } from "../ipc/errors";
import type { Snippet, SnippetForm } from "../ipc/types";
import { el, icon } from "../lib/dom";
import { fromUserSnippet, type QuickCommand } from "./quick-command";
import type { SnippetStore } from "./snippet-store";

export interface SnippetActions {
  insert(command: QuickCommand): void;
  run(command: QuickCommand): void;
}

export interface SnippetPopoverOptions {
  store: SnippetStore;
  actions: SnippetActions;
  /** Reports delete failures (defaults to silence in tests). */
  onError?: (message: string) => void;
}

const ALL_CATEGORIES = "全部";

let sequence = 0;

export class SnippetPopover {
  readonly button: HTMLButtonElement;
  readonly element: HTMLElement;

  private readonly options: SnippetPopoverOptions;
  private readonly popoverId: string;
  private readonly searchInput: HTMLInputElement;
  private readonly count: HTMLElement;
  private readonly chips: HTMLElement;
  private readonly list: HTMLElement;
  private readonly unsubscribeStore: () => void;
  private opened = false;
  private hadFocus = false;
  private search = "";
  private category = ALL_CATEGORIES;

  constructor(options: SnippetPopoverOptions) {
    this.options = options;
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

    this.searchInput = el("input", "qs-snippet-search-input");
    this.searchInput.type = "text";
    this.searchInput.placeholder = "搜索快捷命令…";
    this.searchInput.setAttribute("aria-label", "搜索快捷命令");
    this.searchInput.autocomplete = "off";
    this.searchInput.spellcheck = false;
    this.searchInput.addEventListener("input", () => {
      this.search = this.searchInput.value;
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
    this.count.textContent = String(this.options.store.snapshot().snippets.length);
    this.renderChips();
    this.renderList();
  }

  private renderChips(): void {
    const snippets = this.options.store.snapshot().snippets;
    const categories = [
      ALL_CATEGORIES,
      ...new Set(snippets.map((snippet) => snippet.category)),
    ];
    if (!categories.includes(this.category)) {
      this.category = ALL_CATEGORIES;
    }
    this.chips.replaceChildren(
      ...categories.map((category) => {
        const chip = el("button", "qs-snippet-chip", [category]);
        chip.type = "button";
        chip.dataset.category = category;
        const active = category === this.category;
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
    this.category = category;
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
    const state = this.options.store.snapshot();
    this.list.replaceChildren();

    if (state.snippets.length === 0) {
      this.list.append(
        this.empty(
          state.loading ? "正在加载快捷命令…" : "还没有快捷命令，点击右上角 + 新建一条。",
        ),
      );
      return;
    }

    const snippets = this.visibleSnippets();
    if (snippets.length === 0) {
      this.list.append(this.empty("没有匹配的快捷命令"));
      return;
    }
    this.list.append(...snippets.map((snippet) => this.card(snippet)));
  }

  private visibleSnippets(): Snippet[] {
    const needle = this.search.trim().toLocaleLowerCase();
    return this.options.store.snapshot().snippets.filter((snippet) => {
      if (this.category !== ALL_CATEGORIES && snippet.category !== this.category) {
        return false;
      }
      if (!needle) {
        return true;
      }
      return [snippet.name, snippet.command, snippet.category, snippet.description]
        .some((value) => value.toLocaleLowerCase().includes(needle));
    });
  }

  private card(snippet: Snippet): HTMLElement {
    // The card itself is a pointer-friendly surface; every keyboard action is
    // a real button, so nested controls never inherit the insert behavior.
    const card = el("article", "qs-snippet-card");

    const main = el("div", "qs-snippet-card-main");
    const titleRow = el("div", "qs-snippet-card-top", [
      el("span", "qs-snippet-name", [snippet.name]),
      el("span", "qs-snippet-category", [snippet.category]),
    ]);
    const command = el("code", "qs-snippet-command", [snippet.command]);
    command.title = snippet.command;
    main.append(titleRow, command);
    if (snippet.description) {
      main.append(el("p", "qs-snippet-desc", [snippet.description]));
    }

    const insert = this.actionButton(
      "qs-snippet-insert",
      "i-terminal",
      `填入 ${snippet.name}`,
    );
    const play = this.actionButton(
      "qs-snippet-play",
      "i-play",
      `执行 ${snippet.name}`,
    );
    const edit = this.actionButton(
      "qs-snippet-edit",
      "i-pencil",
      `编辑 ${snippet.name}`,
    );
    const remove = this.actionButton(
      "qs-snippet-delete",
      "i-trash",
      `删除 ${snippet.name}`,
    );
    this.bindAction(insert, () => this.activate("insert", snippet));
    this.bindAction(play, () => this.activate("run", snippet));
    this.bindAction(edit, () => this.openForm(snippet));
    this.bindAction(remove, () => {
      void this.removeSnippet(snippet);
    });

    const actions = el("div", "qs-snippet-card-actions", [
      insert,
      play,
      edit,
      remove,
    ]);
    card.append(main, actions);
    card.addEventListener("click", (event) => {
      const target = event.target;
      if (target instanceof Element && target.closest("button")) {
        return;
      }
      this.activate("insert", snippet);
    });
    return card;
  }

  private activate(kind: "insert" | "run", snippet: Snippet): void {
    this.close();
    this.options.actions[kind](fromUserSnippet(snippet));
  }

  private openForm(existing: Snippet | null): void {
    const nameInput = el("input", "qs-input qs-snippet-form-name");
    nameInput.id = "snippet-name";
    nameInput.value = existing?.name ?? "";
    nameInput.placeholder = "例如：Nginx 实时日志";

    const categoryInput = el("input", "qs-input qs-snippet-form-category");
    categoryInput.id = "snippet-category";
    categoryInput.value = existing?.category ?? "其他";
    categoryInput.placeholder = "其他";

    const commandInput = el("textarea", "qs-textarea qs-snippet-form-command");
    commandInput.id = "snippet-command";
    commandInput.rows = 3;
    commandInput.value = existing?.command ?? "";
    commandInput.placeholder = "例如：tail -f /var/log/nginx/access.log";
    commandInput.spellcheck = false;

    const descriptionInput = el("input", "qs-input qs-snippet-form-description");
    descriptionInput.id = "snippet-description";
    descriptionInput.value = existing?.description ?? "";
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
      title: existing ? "编辑快捷命令" : "新建快捷命令",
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

  private async removeSnippet(snippet: Snippet): Promise<void> {
    const confirmed = await confirmDialog({
      title: "删除快捷命令",
      message: `确定删除“${snippet.name}”吗？`,
      detail: "删除后无法恢复。",
      danger: true,
      confirmLabel: "删除",
      returnFocus: () => (this.opened ? this.searchInput : this.button),
    });
    if (!confirmed) {
      return;
    }
    try {
      await this.options.store.remove(snippet.id);
    } catch (error) {
      this.options.onError?.(toIpcError(error).message);
    }
  }

  private empty(message: string): HTMLElement {
    return el("div", "qs-snippet-empty", [message]);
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
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      run();
    });
    button.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      run();
    });
  }
}
