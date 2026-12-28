import type { PaletteCommand } from "../components/CommandPalette";

export function createQuickNotePaletteCommand(
  summary: string,
  openQuickNoteSettings: () => void,
): PaletteCommand {
  return {
    id: "palette.quick-note",
    title: "速记设置…",
    keywords: [
      "速记",
      "快记",
      "全局快捷键",
      "速记窗口",
      "quick note",
      "quicknote",
      "suji",
      "kuaiji",
    ],
    state: summary,
    run: openQuickNoteSettings,
  };
}
