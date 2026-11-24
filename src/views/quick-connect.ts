/**
 * Quick-connect dialog.
 *
 * Parses `user@host[:port]`, collects a password or key credential in memory,
 * and runs a real `test_connection`. "保存为会话" closes this dialog and opens
 * the session editor prefilled (it never saves directly); the secret is carried
 * only as in-memory editor state.
 */

import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import { openDialog, type DialogFocusTarget } from "../components/dialog";
import { createField } from "../components/field";
import { api } from "../ipc/commands";
import { toIpcError } from "../ipc/errors";
import type { AuthType } from "../ipc/types";
import { runConnectionTest } from "../lib/connection-flow";
import { el, icon, showToast } from "../lib/dom";
import { RequestGeneration } from "../lib/request-generation";
import {
  isQuickConnectTarget,
  parseQuickConnect,
  toQuickConnectRequest,
  type QuickConnectInput,
  type QuickConnectTarget,
} from "../lib/quick-connect";
import { confirmUnknownHostKey } from "./host-key-dialog";
import { openSessionEditor } from "./session-editor";

export interface OpenQuickConnectOptions {
  returnFocus?: DialogFocusTarget;
}

function textInput(
  id: string,
  placeholder: string,
  type: "text" | "password" = "text",
): HTMLInputElement {
  const input = document.createElement("input");
  input.id = id;
  input.className = "qs-input";
  input.type = type;
  input.placeholder = placeholder;
  return input;
}

function secretInput(
  id: string,
  placeholder: string,
): { control: HTMLElement; input: HTMLInputElement } {
  const input = textInput(id, placeholder, "password");
  input.autocomplete = "new-password";
  const toggle = el("button", "qs-icon-btn qs-input-affix__btn", [icon("i-eye")]);
  toggle.type = "button";
  toggle.setAttribute("aria-label", "显示或隐藏内容");
  toggle.addEventListener("click", () => {
    const visible = input.type === "password";
    input.type = visible ? "text" : "password";
    toggle.replaceChildren(icon(visible ? "i-eye-off" : "i-eye"));
    toggle.setAttribute("aria-label", visible ? "隐藏内容" : "显示内容");
  });
  return { control: el("div", "qs-input-affix", [input, toggle]), input };
}

function segmentedButton(auth: AuthType, label: string, iconId: string): HTMLButtonElement {
  const button = el("button", "qs-segmented__btn", [icon(iconId), label]);
  button.type = "button";
  button.dataset.auth = auth;
  return button;
}

/**
 * Opens the quick-connect dialog. The dialog owns its DOM and disposes typed
 * secrets when it closes; the caller must not persist them.
 */
export function openQuickConnect(options: OpenQuickConnectOptions = {}): void {
  let authType: AuthType = "password";
  let isOpen = true;
  let testing = false;
  const testGeneration = new RequestGeneration();

  // ---- Target ----
  const rawInput = textInput("qs-quick-raw", "deploy@10.0.0.5:22");
  rawInput.dataset.autofocus = "true";
  rawInput.autocomplete = "off";
  rawInput.spellcheck = false;
  const rawField = createField({
    label: "目标",
    control: rawInput,
    controlId: "qs-quick-raw",
    required: true,
    hint: "端口省略时默认 22；IPv6 请使用 [::1] 形式。",
    full: true,
  });

  const parsedTarget = el("div", "qs-quick-connect__parsed");
  parsedTarget.hidden = true;

  // ---- Authentication ----
  const authToggle = el("div", "qs-segmented", [
    segmentedButton("password", "密码", "i-lock"),
    segmentedButton("key", "公钥", "i-key"),
  ]);

  const passwordSecret = secretInput("qs-quick-password", "输入密码");
  const passwordField = createField({
    label: "密码",
    control: passwordSecret.control,
    controlId: "qs-quick-password",
    required: true,
    full: true,
  });
  const passwordPanel = el("div", "qs-auth-panel", [passwordField.root]);

  const keyPathInput = textInput("qs-quick-key", "C:\\Users\\you\\.ssh\\id_ed25519");
  const browseButton = el("button", "qs-btn qs-btn-secondary qs-btn-sm", [
    icon("i-folder-open"),
    "选择",
  ]);
  browseButton.type = "button";
  const keyRow = el("div", "qs-input-row", [keyPathInput, browseButton]);
  const keyField = createField({
    label: "私钥文件",
    control: keyRow,
    controlId: "qs-quick-key",
    required: true,
    hint: "仅保存路径，不解析密钥内容。",
    full: true,
  });

  const passphraseSecret = secretInput("qs-quick-passphrase", "如果私钥有口令");
  const passphraseField = createField({
    label: "私钥口令（可选）",
    control: passphraseSecret.control,
    controlId: "qs-quick-passphrase",
    full: true,
  });
  const keyPanel = el("div", "qs-auth-panel", [keyField.root, passphraseField.root]);

  const authPanels = el("div", "qs-quick-connect__auth-panels", [passwordPanel, keyPanel]);

  // ---- Status + note ----
  const status = el("div", "qs-quick-connect__status");
  status.setAttribute("role", "alert");
  status.hidden = true;

  const note = el("div", "qs-inline-note", [
    icon("i-info"),
    el("span", undefined, ["M2 的快速连接仅用于测试和保存会话；保存后从会话卡片“打开终端”进入真实终端。"]),
  ]);

  const body = el("div", "qs-quick-connect", [
    rawField.root,
    parsedTarget,
    el("div", "qs-form-section-title", ["认证"]),
    authToggle,
    authPanels,
    note,
    status,
  ]);

  // ---- Footer ----
  const cancelButton = el("button", "qs-btn qs-btn-secondary", ["取消"]);
  cancelButton.type = "button";
  const saveButton = el("button", "qs-btn qs-btn-secondary", [icon("i-plus"), "保存为会话"]);
  saveButton.type = "button";
  const testButton = el("button", "qs-btn qs-btn-primary", [icon("i-zap"), "测试连接"]);
  testButton.type = "button";
  const footer = el("div", "qs-dialog-foot qs-quick-connect__foot", [
    cancelButton,
    saveButton,
    testButton,
  ]);

  const dialog = openDialog({
    title: "快速连接",
    description: "输入 user@host:port，测试真实的 SSH 连接。",
    iconId: "i-zap",
    body,
    footer,
    initialFocus: rawInput,
    returnFocus: options.returnFocus,
    onClose: () => {
      isOpen = false;
      testGeneration.invalidate();
      // Drop typed secrets as soon as the dialog is gone.
      passwordSecret.input.value = "";
      passphraseSecret.input.value = "";
      keyPathInput.value = "";
    },
  });

  function setStatus(message: string | undefined, kind: "error" | "success"): void {
    status.hidden = !message;
    status.textContent = message ?? "";
    status.classList.toggle("is-error", Boolean(message) && kind === "error");
    status.classList.toggle("is-success", Boolean(message) && kind === "success");
  }

  /**
   * Invalidates any in-flight test and drops a visible result. Inputs remain
   * editable during a test, so a result for the previous configuration must
   * never be shown after the user changes it.
   */
  function invalidateResult(): void {
    testGeneration.invalidate();
    setStatus(undefined, "error");
  }

  function setTesting(busy: boolean): void {
    testing = busy;
    testButton.disabled = busy;
    saveButton.disabled = busy;
    testButton.replaceChildren(
      icon(busy ? "i-refresh" : "i-zap"),
      busy ? "测试中…" : "测试连接",
    );
  }

  function currentTarget(): QuickConnectTarget | null {
    const result = parseQuickConnect(rawInput.value);
    if (!isQuickConnectTarget(result)) {
      rawField.setError(result.error);
      return null;
    }
    rawField.setError(undefined);
    return result;
  }

  function syncParsedTarget(): void {
    if (rawInput.value.trim() === "") {
      rawField.setError(undefined);
      parsedTarget.hidden = true;
      parsedTarget.replaceChildren();
      return;
    }
    const result = parseQuickConnect(rawInput.value);
    if (!isQuickConnectTarget(result)) {
      rawField.setError(result.error);
      parsedTarget.hidden = true;
      parsedTarget.replaceChildren();
      return;
    }
    rawField.setError(undefined);
    parsedTarget.hidden = false;
    parsedTarget.replaceChildren(
      icon("i-server"),
      el("span", "qs-quick-connect__endpoint", [`${result.user}@${result.host}:${result.port}`]),
    );
  }

  function syncAuthPanels(): void {
    passwordPanel.hidden = authType !== "password";
    keyPanel.hidden = authType !== "key";
    for (const button of authToggle.querySelectorAll<HTMLButtonElement>("button")) {
      const active = button.dataset.auth === authType;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", String(active));
    }
  }

  function validateAuth(): boolean {
    if (authType === "password") {
      if (passwordSecret.input.value === "") {
        passwordField.setError("请输入密码");
        passwordSecret.input.focus();
        return false;
      }
      passwordField.setError(undefined);
      return true;
    }
    if (keyPathInput.value.trim() === "") {
      keyField.setError("请选择或输入私钥路径");
      keyPathInput.focus();
      return false;
    }
    keyField.setError(undefined);
    return true;
  }

  function currentInput(target: QuickConnectTarget): QuickConnectInput {
    return {
      raw: rawInput.value.trim(),
      ...target,
      authType,
      password: passwordSecret.input.value,
      keyPath: keyPathInput.value,
      passphrase: passphraseSecret.input.value,
    };
  }

  async function test(): Promise<void> {
    if (testing) {
      return;
    }
    setStatus(undefined, "error");
    const target = currentTarget();
    if (!target || !validateAuth()) {
      return;
    }

    const input = currentInput(target);
    const currentRun = testGeneration.begin();
    setTesting(true);
    try {
      const result = await runConnectionTest(toQuickConnectRequest(input), {
        test: (request) => api.testConnection(request),
        confirmHostKey: (info) => confirmUnknownHostKey(info, saveButton),
      });
      if (!isOpen || !testGeneration.accepts(currentRun)) {
        return;
      }
      setStatus(
        `测试连接成功（${result.latencyMs} ms）。保存后可从会话卡片打开终端。`,
        "success",
      );
      showToast(
        "success",
        `测试连接成功（${result.latencyMs} ms）`,
        "保存后从会话卡片打开终端",
      );
    } catch (error) {
      if (!isOpen || !testGeneration.accepts(currentRun)) {
        return;
      }
      setStatus(toIpcError(error).message, "error");
    } finally {
      // Re-enable the actions when this request settles; a stale result was
      // already discarded by the generation check above.
      if (isOpen) {
        setTesting(false);
      }
    }
  }

  function saveAsSession(): void {
    if (testing) {
      return;
    }
    setStatus(undefined, "error");
    const target = currentTarget();
    if (!target || !validateAuth()) {
      return;
    }

    // Build the prefill first: closing the dialog discards its typed secrets.
    const prefill = {
      name: `${target.user}@${target.host}`,
      host: target.host,
      port: String(target.port),
      user: target.user,
      authType,
      password: authType === "password" ? passwordSecret.input.value : "",
      keyPath: authType === "key" ? keyPathInput.value.trim() : "",
      passphrase: authType === "key" ? passphraseSecret.input.value : "",
    };

    const returnFocus =
      typeof options.returnFocus === "function"
        ? options.returnFocus()
        : options.returnFocus;

    dialog.close();
    openSessionEditor({
      mode: "create",
      prefill,
      returnFocus: returnFocus ?? undefined,
    });
  }

  rawInput.addEventListener("input", () => {
    syncParsedTarget();
    invalidateResult();
  });
  passwordSecret.input.addEventListener("input", () => {
    passwordField.setError(undefined);
    invalidateResult();
  });
  keyPathInput.addEventListener("input", () => {
    keyField.setError(undefined);
    invalidateResult();
  });
  passphraseSecret.input.addEventListener("input", invalidateResult);

  for (const button of authToggle.querySelectorAll<HTMLButtonElement>("button")) {
    button.addEventListener("click", () => {
      authType = button.dataset.auth === "key" ? "key" : "password";
      passwordField.setError(undefined);
      keyField.setError(undefined);
      invalidateResult();
      syncAuthPanels();
    });
  }

  browseButton.addEventListener("click", async () => {
    try {
      const selected = await openFileDialog({
        multiple: false,
        directory: false,
        title: "选择私钥文件",
      });
      if (typeof selected === "string" && selected !== "") {
        keyPathInput.value = selected;
        keyField.setError(undefined);
        invalidateResult();
      }
    } catch (error) {
      setStatus(toIpcError(error).message, "error");
    }
  });

  cancelButton.addEventListener("click", () => dialog.close());
  testButton.addEventListener("click", () => void test());
  saveButton.addEventListener("click", saveAsSession);

  syncAuthPanels();
}
