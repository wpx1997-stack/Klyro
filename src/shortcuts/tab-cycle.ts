/** Pure terminal-tab cycling used by the global shortcut dispatcher. */
export function nextTerminalTabId(
  tabs: readonly { id: string }[],
  activeTabId: string,
  direction: 1 | -1,
): string | null {
  if (tabs.length === 0) {
    return null;
  }
  const index = tabs.findIndex((tab) => tab.id === activeTabId);
  if (index === -1) {
    return direction === 1 ? tabs[0].id : tabs[tabs.length - 1].id;
  }
  const next = (index + direction + tabs.length) % tabs.length;
  return tabs[next].id;
}
