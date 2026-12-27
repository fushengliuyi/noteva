import { describe, expect, it } from "vitest";
import {
  DEFAULT_KEYMAP,
  buildResolvedKeymap,
  formatChord,
} from "../core/keybindings";
import {
  PALETTE_ACTION_MAP,
  applyKeybindingBadges,
  labelWithShortcut,
  shortcutLabelFor,
  type BadgeCommand,
} from "./keybindingHints";

describe("keybindingHints", () => {
  it("returns the effective chord display or null when cleared", () => {
    expect(shortcutLabelFor(DEFAULT_KEYMAP, "file.save")).toBe("Ctrl+S");
    expect(shortcutLabelFor(DEFAULT_KEYMAP, "file.open")).toBe("Ctrl+O");
    const cleared = buildResolvedKeymap({ "file.save": null });
    expect(shortcutLabelFor(cleared, "file.save")).toBeNull();
  });

  it("reflects overrides immediately", () => {
    const custom = buildResolvedKeymap({ "file.save": "Mod+Alt+S" });
    expect(shortcutLabelFor(custom, "file.save")).toBe("Ctrl+Alt+S");
  });

  it("appends the shortcut only when present", () => {
    expect(labelWithShortcut("新建文档", "Ctrl+N")).toBe("新建文档 (Ctrl+N)");
    expect(labelWithShortcut("新建文档", null)).toBe("新建文档");
  });

  it("maps exactly the 12 palette commands to registry actions", () => {
    const entries = Object.entries(PALETTE_ACTION_MAP);
    expect(entries).toHaveLength(12);
    const commands: BadgeCommand[] = [
      ...entries.map(([id]) => ({ id, keywords: ["base"], shortcut: "STALE" })),
      { id: "palette.new-from-template", keywords: ["template"] },
    ];
    const result = applyKeybindingBadges(commands, DEFAULT_KEYMAP);
    for (const [index, [, actionId]] of entries.entries()) {
      const chord = DEFAULT_KEYMAP.effective[actionId];
      expect(chord).toBeTruthy();
      expect(result[index].shortcut).toBe(formatChord(chord!));
      expect(result[index].keywords).toContain("base");
    }
    expect(result[0].shortcut).toBe("Ctrl+N");
    expect(result[4].shortcut).toBe("Alt+←");
    expect(result[11].shortcut).toBe("F8");
    const unmapped = result[12];
    expect(unmapped).toEqual({
      id: "palette.new-from-template",
      keywords: ["template"],
    });
    expect("shortcut" in unmapped).toBe(false);
  });

  it("updates badges, clears them and extends keywords with display + canonical chord", () => {
    const custom = buildResolvedKeymap({ "file.new": "Mod+Alt+N" });
    const commands: BadgeCommand[] = [
      { id: "palette.new", keywords: ["new", "ctrl+n"] },
    ];
    const customResult = applyKeybindingBadges(commands, custom);
    expect(customResult[0].shortcut).toBe("Ctrl+Alt+N");
    expect(customResult[0].keywords).toEqual([
      "new",
      "ctrl+n",
      "ctrl+alt+n",
      "mod+alt+n",
    ]);

    const cleared = buildResolvedKeymap({ "file.new": null });
    const clearedResult = applyKeybindingBadges(commands, cleared);
    expect(clearedResult[0].shortcut).toBeUndefined();
    expect(clearedResult[0].keywords).toEqual(["new", "ctrl+n"]);
  });
});
