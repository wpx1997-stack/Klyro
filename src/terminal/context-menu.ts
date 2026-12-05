/**
 * Terminal right-click menu.
 *
 * The terminal host suppresses the WebView2 default menu and opens this one
 * instead. Entries mirror the shortcuts in `shortcuts/definitions.ts`; hints
 * are passed in already formatted so this module stays platform-agnostic.
 */

import { openMenu, type MenuEntry, type MenuHandle } from "../components/menu";

export interface TerminalContextMenuOptions {
  /** Viewport coordinates from the `contextmenu` event. */
  x: number;
  y: number;
  /** Whether the terminal currently holds a non-empty selection. */
  hasSelection: boolean;
  /** Display forms such as `Ctrl+Shift+C`; omitted when unavailable. */
  hints?: {
    copy?: string;
    paste?: string;
    search?: string;
  };
  onCopy(): void;
  onPaste(): void;
  onPasteSelection(): void;
  onSearch(): void;
  onClear(): void;
  onClose?(): void;
}

export function openTerminalContextMenu(
  options: TerminalContextMenuOptions,
): MenuHandle {
  const entries: MenuEntry[] = [
    {
      label: "复制",
      iconId: "i-copy",
      disabled: !options.hasSelection,
      hint: options.hints?.copy,
      onSelect: options.onCopy,
    },
    {
      label: "粘贴",
      iconId: "i-clipboard-paste",
      disabled: false,
      hint: options.hints?.paste,
      onSelect: options.onPaste,
    },
    {
      label: "粘贴选中",
      iconId: "i-text-cursor",
      disabled: !options.hasSelection,
      onSelect: options.onPasteSelection,
    },
    {
      label: "查找",
      iconId: "i-search",
      disabled: false,
      hint: options.hints?.search,
      onSelect: options.onSearch,
    },
    { separator: true },
    {
      label: "清空",
      iconId: "i-trash",
      disabled: false,
      onSelect: options.onClear,
    },
  ];

  return openMenu({
    entries,
    x: options.x,
    y: options.y,
    ariaLabel: "终端操作",
    onClose: options.onClose,
  });
}
