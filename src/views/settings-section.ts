/** Shared building blocks for the settings dialog and its sub-panels. */

import { el, icon } from "../lib/dom";

export function settingsSection(title: string, children: Node[]): HTMLElement {
  return el("section", "qs-settings-section", [
    el("div", "qs-settings-section__title", [title]),
    ...children,
  ]);
}

export function settingsNote(iconId: string, text: string): HTMLElement {
  return el("div", "qs-settings-note", [
    icon(iconId),
    el("span", undefined, [text]),
  ]);
}

export function textInput(
  id: string,
  value: string,
  placeholder: string,
): HTMLInputElement {
  const input = document.createElement("input");
  input.id = id;
  input.className = "qs-input";
  input.type = "text";
  input.value = value;
  input.placeholder = placeholder;
  input.spellcheck = false;
  return input;
}

export function selectInput(id: string): HTMLSelectElement {
  const select = document.createElement("select");
  select.id = id;
  select.className = "qs-select";
  return select;
}

export function checkRow(
  id: string,
  checked: boolean,
  label: string,
  description: string,
): { root: HTMLLabelElement; input: HTMLInputElement } {
  const input = document.createElement("input");
  input.type = "checkbox";
  input.id = id;
  input.checked = checked;
  const root = el("label", "qs-settings-check", [
    input,
    el("span", undefined, [label, el("small", undefined, [description])]),
  ]);
  return { root, input };
}
