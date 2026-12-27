import {
  formatChord,
  type ResolvedKeymap,
} from "../core/keybindings";

/** Platform display text for an action's current effective chord, or null. */
export function shortcutLabelFor(
  keymap: ResolvedKeymap,
  actionId: string,
): string | null {
  const chord = keymap.effective[actionId];
  return chord ? formatChord(chord) : null;
}

/** Append a shortcut hint in full-width-free parentheses when present. */
export function labelWithShortcut(text: string, shortcut: string | null): string {
  return shortcut ? `${text} (${shortcut})` : text;
}

/**
 * Command-palette entries that show a shortcut badge. Order matches the
 * palette definitions in App.tsx; every other parity command stays badge-free.
 */
export const PALETTE_ACTION_MAP: Readonly<Record<string, string>> =
  Object.freeze({
    "palette.new": "file.new",
    "palette.open-file": "file.open",
    "palette.open-folder": "file.openFolder",
    "palette.quick-open": "view.quickOpen",
    "palette.nav-back": "nav.back",
    "palette.nav-forward": "nav.forward",
    "palette.full-text": "view.fullTextSearch",
    "palette.zoom-reset": "view.resetZoom",
    "palette.source": "view.toggleSource",
    "palette.focus": "view.toggleFocus",
    "palette.reading": "view.toggleReading",
    "palette.paragraph-focus": "view.paragraphFocus",
  });

export interface BadgeCommand {
  id: string;
  keywords?: string[];
  shortcut?: string;
}

/**
 * Recompute palette shortcut badges from the effective keymap and add the
 * current chord (display + canonical) to search keywords.
 */
export function applyKeybindingBadges<T extends BadgeCommand>(
  commands: readonly T[],
  keymap: Pick<ResolvedKeymap, "effective">,
): T[] {
  return commands.map((cmd) => {
    const actionId = PALETTE_ACTION_MAP[cmd.id];
    if (!actionId) return cmd;
    const chord = keymap.effective[actionId] ?? null;
    const shortcut = chord ? formatChord(chord) : undefined;
    const keywords = [
      ...(cmd.keywords ?? []),
      ...(chord
        ? [formatChord(chord).toLowerCase(), chord.toLowerCase()]
        : []),
    ];
    return { ...cmd, shortcut, keywords };
  });
}
