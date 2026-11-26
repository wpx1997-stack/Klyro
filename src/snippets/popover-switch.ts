/**
 * Topbar popover coordination.
 *
 * The command palette is keyboard-driven, so no pointerdown fires to dismiss
 * the quick-command popover before "打开传输面板" runs. Close it explicitly so
 * the transfer popover is never hidden underneath the snippet panel.
 */

export interface CloseablePopover {
  close(): void;
}

export interface OpenablePopover {
  open(): void;
}

export function openTransfersPanel(
  snippetPopover: CloseablePopover,
  transferPopover: OpenablePopover,
): void {
  snippetPopover.close();
  transferPopover.open();
}
