/**
 * Form field component: label, required marker, optional hint, inline error
 * text and the caller-provided control.
 */

import { el } from "../lib/dom";

export interface FieldOptions {
  label: string;
  control: HTMLElement;
  /** Value for the label's `for` attribute; defaults to the control id. */
  controlId?: string;
  required?: boolean;
  hint?: string;
  /** Spans both columns in a `.qs-form-grid`. */
  full?: boolean;
}

export interface FieldHandle {
  readonly root: HTMLElement;
  setError(message?: string): void;
  setHint(message?: string): void;
}

let fieldSeq = 0;

export function createField(options: FieldOptions): FieldHandle {
  const controlId = options.controlId ?? options.control.id;
  const errorId = `${controlId || `qs-field-${++fieldSeq}`}-error`;

  const label = el("label", "qs-field-label", [options.label]);
  if (options.required) {
    label.append(el("span", "qs-field-required", ["*"]));
  }
  if (controlId) {
    label.htmlFor = controlId;
  }

  const hint = el("div", "qs-field-hint", [options.hint ?? ""]);
  hint.hidden = !options.hint;

  const error = el("div", "qs-field-error");
  error.id = errorId;
  error.setAttribute("role", "alert");

  const root = el("div", options.full ? "qs-field qs-field--full" : "qs-field", [
    label,
    options.control,
    hint,
    error,
  ]);

  function setError(message?: string): void {
    const hasError = Boolean(message);
    root.classList.toggle("is-invalid", hasError);
    error.textContent = message ?? "";
    options.control.setAttribute("aria-invalid", String(hasError));
    if (hasError) {
      options.control.setAttribute("aria-describedby", errorId);
    } else {
      options.control.removeAttribute("aria-describedby");
    }
  }

  function setHint(message?: string): void {
    hint.textContent = message ?? "";
    hint.hidden = !message;
  }

  return { root, setError, setHint };
}
