/**
 * Fixed shortcut action catalogue and defaults.
 *
 * `Mod` is Ctrl on Windows/Linux and Cmd on macOS. Only the actions listed here
 * participate in customization; dialog navigation and terminal control keys are
 * deliberately not part of the keymap.
 */

export type ShortcutActionId =
  | "palette"
  | "search"
  | "copy"
  | "paste"
  | "nextTab"
  | "previousTab"
  | "closeTab"
  | "toggleFiles"
  | "transfers"
  | "sessionLog"
  | "splitRight"
  | "splitDown";

export type ShortcutGroup = "应用" | "终端" | "工作区";

export interface ShortcutDefinition {
  id: ShortcutActionId;
  label: string;
  group: ShortcutGroup;
  defaultChord: string;
}

export const SHORTCUT_ACTIONS: readonly ShortcutDefinition[] = [
  { id: "palette", label: "命令面板", group: "应用", defaultChord: "Mod+K" },
  { id: "search", label: "终端搜索", group: "终端", defaultChord: "Mod+F" },
  {
    id: "copy",
    label: "复制终端选区",
    group: "终端",
    defaultChord: "Mod+Shift+C",
  },
  {
    id: "paste",
    label: "粘贴到终端",
    group: "终端",
    defaultChord: "Mod+Shift+V",
  },
  {
    id: "nextTab",
    label: "下一个标签页",
    group: "工作区",
    defaultChord: "Mod+Tab",
  },
  {
    id: "previousTab",
    label: "上一个标签页",
    group: "工作区",
    defaultChord: "Mod+Shift+Tab",
  },
  {
    id: "closeTab",
    label: "关闭当前标签页",
    group: "工作区",
    defaultChord: "Mod+Shift+W",
  },
  {
    id: "toggleFiles",
    label: "显示/隐藏文件树",
    group: "工作区",
    defaultChord: "Mod+Shift+B",
  },
  {
    id: "transfers",
    label: "打开传输面板",
    group: "工作区",
    defaultChord: "Mod+Shift+J",
  },
  {
    id: "sessionLog",
    label: "打开会话日志",
    group: "工作区",
    defaultChord: "Mod+Shift+L",
  },
  {
    id: "splitRight",
    label: "向右分屏查看日志",
    group: "工作区",
    defaultChord: "Mod+Shift+\\",
  },
  {
    id: "splitDown",
    label: "向下分屏查看日志",
    group: "工作区",
    defaultChord: "Mod+Shift+-",
  },
];

export const DEFAULT_SHORTCUTS: Record<ShortcutActionId, string> =
  SHORTCUT_ACTIONS.reduce(
    (defaults, action) => {
      defaults[action.id] = action.defaultChord;
      return defaults;
    },
    {} as Record<ShortcutActionId, string>,
  );

/**
 * Chords the application already owns. `Mod+V` stays with the SFTP file panel's
 * "paste files to upload" handler; custom actions may not swallow it.
 */
export const RESERVED_CHORDS: Readonly<Record<string, string>> = {
  "Mod+C": "该快捷键保留给终端",
  "Mod+D": "该快捷键保留给终端",
  "Mod+Z": "该快捷键保留给终端",
  "Mod+V": "该快捷键保留给文件区粘贴上传",
};

export function actionLabel(id: ShortcutActionId): string {
  return (
    SHORTCUT_ACTIONS.find((action) => action.id === id)?.label ?? id
  );
}
