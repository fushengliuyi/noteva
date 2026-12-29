import { describe, expect, it } from "vitest";
import {
  ACTION_GROUPS,
  ACTIONS,
  DEFAULT_KEYMAP,
  FIXED_KEYBINDINGS,
  RESERVED_SYSTEM_CHORDS,
  applyOverride,
  buildResolvedKeymap,
  chordFromEvent,
  chordHasModifier,
  chordHasStrongModifier,
  classifyStatic,
  countCustomizations,
  defaultPlatform,
  findConflict,
  formatChord,
  getAction,
  getFixed,
  isReservedSystemChord,
  lockedFixedIdFor,
  lookupAction,
  matchesChord,
  parseChord,
  parseOverridesJson,
  restoreAction,
  restoreAll,
  sanitizeOverrides,
  serializeOverrides,
  type KeyboardEventLike,
} from "./keybindings";

function keyed(partial: KeyboardEventLike): KeyboardEventLike {
  return partial;
}

describe("registry invariants (AC-01, AC-02)", () => {
  it("has all 47 actions with unique ids and required fields", () => {
    expect(ACTIONS).toHaveLength(47);
    const ids = ACTIONS.map((a) => a.id);
    expect(new Set(ids).size).toBe(47);
    for (const action of ACTIONS) {
      expect(action.id).toMatch(/^[a-z][a-z0-9]*(\.[a-zA-Z0-9]+)+$/);
      expect(action.group).toBeTruthy();
      expect(action.label).toBeTruthy();
      expect(Array.isArray(action.keywords)).toBe(true);
      expect(action.keywords.length).toBeGreaterThan(0);
      expect(["global", "markdown"]).toContain(action.scope);
      expect(action.defaultChord).toBeTruthy();
    }
  });

  it("group counts are 6 / 3 / 10 / 2 / 3 / 23", () => {
    const counts: Record<string, number> = {};
    for (const action of ACTIONS) {
      counts[action.group] = (counts[action.group] ?? 0) + 1;
    }
    expect(counts).toEqual({
      file: 6,
      tabs: 3,
      view: 10,
      navigation: 2,
      edit: 3,
      writing: 23,
    });
    expect(ACTION_GROUPS.map((g) => g.id)).toEqual([
      "file",
      "tabs",
      "view",
      "navigation",
      "edit",
      "writing",
    ]);
  });

  it("registers edit.toggleVim on Mod+Alt+V without conflicts", () => {
    const action = getAction("edit.toggleVim");
    expect(action).toMatchObject({
      id: "edit.toggleVim",
      group: "edit",
      scope: "global",
      defaultChord: "Mod+Alt+V",
    });
    expect(findConflict(DEFAULT_KEYMAP, "edit.toggleVim", "Mod+Alt+V")).toBeNull();
    expect(isReservedSystemChord("Mod+Alt+V")).toBe(false);
    expect(
      matchesChord(
        "Mod+Alt+V",
        keyed({ key: "v", code: "KeyV", ctrlKey: true, altKey: true }),
      ),
    ).toBe(true);
  });

  it("has 17 fixed rows with no editable flag", () => {
    expect(FIXED_KEYBINDINGS).toHaveLength(17);
    for (const fixed of FIXED_KEYBINDINGS) {
      expect("editable" in fixed).toBe(false);
      expect(fixed.id).toBeTruthy();
      expect(fixed.label).toBeTruthy();
      expect(fixed.display).toBeTruthy();
      expect(fixed.reason).toBeTruthy();
    }
  });

  it("same-scope default mains + aliases are unique and no weak/reserved defaults", () => {
    const perScope: Record<string, string[]> = { global: [], markdown: [] };
    for (const action of ACTIONS) {
      perScope[action.scope].push(action.defaultChord, ...(action.extraChords ?? []));
    }
    expect(new Set(perScope.global).size).toBe(perScope.global.length);
    expect(new Set(perScope.markdown).size).toBe(perScope.markdown.length);
    for (const chord of [...perScope.global, ...perScope.markdown]) {
      expect(isReservedSystemChord(chord)).toBe(false);
    }
    for (const action of ACTIONS) {
      expect(classifyStatic(action.id, action.defaultChord)).toBeNull();
    }
  });

  it("reserved list has 29 entries and is disjoint from defaults", () => {
    expect(RESERVED_SYSTEM_CHORDS).toHaveLength(29);
    for (const chord of RESERVED_SYSTEM_CHORDS) {
      expect(isReservedSystemChord(chord)).toBe(true);
      for (const action of ACTIONS) {
        expect(action.defaultChord).not.toBe(chord);
        expect(action.extraChords ?? []).not.toContain(chord);
      }
    }
  });

  it("exposes lookups", () => {
    expect(getAction("file.save")?.label).toBe("保存");
    expect(getAction("nope")).toBeUndefined();
    expect(getFixed("fixed.enter")?.display).toBe("Enter");
    expect(getFixed("nope")).toBeUndefined();
  });

  it("registers the five WYSIWYG multi-cursor markdown actions", () => {
    const expected = [
      ["md.selectNextOccurrence", "Mod+D", "Cmd+D"],
      ["md.selectAllOccurrences", "Mod+Shift+L", "Cmd+Shift+L"],
      ["md.addCursorAbove", "Mod+Alt+ArrowUp", "Cmd+Alt+↑"],
      ["md.addCursorBelow", "Mod+Alt+ArrowDown", "Cmd+Alt+↓"],
      ["md.splitLinesIntoCarets", "Alt+Shift+I", "Alt+Shift+I"],
    ] as const;
    for (const [id, chord, macDisplay] of expected) {
      const action = getAction(id);
      expect(action).toMatchObject({
        id,
        group: "writing",
        scope: "markdown",
        defaultChord: chord,
      });
      expect(action?.label).toBeTruthy();
      expect(action?.description).toBeTruthy();
      expect(DEFAULT_KEYMAP.markdownIndex.get(chord)).toBe(id);
      expect(DEFAULT_KEYMAP.globalIndex.has(chord)).toBe(false);
      expect(isReservedSystemChord(chord)).toBe(false);
      expect(classifyStatic(id, chord)).toBeNull();
      expect(findConflict(DEFAULT_KEYMAP, id, chord)).toBeNull();
      expect(formatChord(chord, "macos")).toBe(macDisplay);
    }
    expect(getFixed("fixed.escLayers")?.description).toBe(
      "WYSIWYG 多光标下先收回主选区，浮层打开时先关浮层",
    );
    expect(getFixed("fixed.cmAltClick")).toMatchObject({
      label: "增删光标 / 矩形列选区",
      display: "Alt+点击增删光标 / Alt+拖动列选区（Shift 可加）",
    });
  });

  it("registers app.quit on Mod+Q without conflicts or reserved usage", () => {
    const quit = getAction("app.quit");
    expect(quit).toMatchObject({
      id: "app.quit",
      group: "file",
      label: "退出 Noteva",
      description: "保存所有文档与快照后彻底退出（含托盘常驻时）",
      keywords: ["quit", "exit", "退出", "关闭应用"],
      scope: "global",
      defaultChord: "Mod+Q",
    });
    expect(DEFAULT_KEYMAP.effective["app.quit"]).toBe("Mod+Q");
    expect(DEFAULT_KEYMAP.globalIndex.get("Mod+Q")).toBe("app.quit");
    expect(isReservedSystemChord("Mod+Q")).toBe(false);
    expect(RESERVED_SYSTEM_CHORDS).not.toContain("Mod+Q");
    expect(findConflict(DEFAULT_KEYMAP, "app.quit", "Mod+Q")).toBeNull();
  });
});

describe("chordFromEvent (AC-03, AC-04)", () => {
  it("normalizes code-based events", () => {
    expect(chordFromEvent(keyed({ ctrlKey: true, code: "KeyS" }))).toBe("Mod+S");
    expect(
      chordFromEvent(keyed({ ctrlKey: true, shiftKey: true, code: "Digit1" })),
    ).toBe("Mod+Shift+1");
    expect(chordFromEvent(keyed({ code: "NumpadAdd", ctrlKey: true }))).toBe("Mod+=");
    expect(chordFromEvent(keyed({ code: "ArrowLeft", altKey: true }))).toBe("Alt+ArrowLeft");
    expect(chordFromEvent(keyed({ code: "F8" }))).toBe("F8");
    expect(chordFromEvent(keyed({ code: "Backslash", ctrlKey: true }))).toBe("Mod+\\");
    expect(chordFromEvent(keyed({ code: "KeyA", shiftKey: true }))).toBe("Shift+A");
    expect(chordFromEvent(keyed({ code: "NumpadEnter", ctrlKey: true }))).toBe("Mod+Enter");
    expect(chordFromEvent(keyed({ code: "Period", ctrlKey: true }))).toBe("Mod+.");
  });

  it("falls back to event.key when code is absent", () => {
    expect(chordFromEvent(keyed({ ctrlKey: true, key: "s" }))).toBe("Mod+S");
    expect(chordFromEvent(keyed({ ctrlKey: true, shiftKey: true, key: "1" }))).toBe(
      "Mod+Shift+1",
    );
    expect(chordFromEvent(keyed({ key: " ", ctrlKey: true }))).toBe("Mod+Space");
    expect(chordFromEvent(keyed({ key: "ArrowUp", altKey: true }))).toBe("Alt+ArrowUp");
    expect(chordFromEvent(keyed({ key: "Escape" }))).toBe("Escape");
  });

  it("returns null for composing, AltGraph, meta on non-mac and bare-ish tokens", () => {
    expect(chordFromEvent(keyed({ ctrlKey: true, code: "KeyS", isComposing: true }))).toBeNull();
    expect(chordFromEvent(keyed({ ctrlKey: true, code: "KeyS", keyCode: 229 }))).toBeNull();
    expect(chordFromEvent(keyed({ ctrlKey: true, code: "KeyS", key: "Process" }))).toBeNull();
    expect(chordFromEvent(keyed({ key: "Control", code: "ControlLeft" }))).toBeNull();
    expect(
      chordFromEvent(
        keyed({
          ctrlKey: true,
          code: "KeyS",
          getModifierState: (k) => k === "AltGraph",
        }),
        "windows",
      ),
    ).toBeNull();
    expect(chordFromEvent(keyed({ metaKey: true, code: "KeyS" }), "windows")).toBeNull();
    expect(chordFromEvent(keyed({ code: "", key: "!" }))).toBeNull();
    expect(chordFromEvent(keyed({ code: "F13" }))).toBeNull();
    expect(chordFromEvent(keyed({ code: "Slash", shiftKey: true, key: "?" }))).toBe("Shift+/");
  });

  it("uses meta as Mod only on macOS", () => {
    expect(chordFromEvent(keyed({ metaKey: true, code: "KeyS" }), "macos")).toBe("Mod+S");
  });
});

describe("parseChord / formatChord (AC-05)", () => {
  it("parses canonical and loose input", () => {
    expect(parseChord("shift+mod+s")).toBe("Mod+Shift+S");
    expect(parseChord("Ctrl+S")).toBeNull();
    expect(parseChord("Mod+Mod+S")).toBeNull();
    expect(parseChord("Mod+Shift")).toBeNull();
    expect(parseChord("")).toBeNull();
    expect(parseChord("S")).toBe("S");
    expect(parseChord("alt+arrowleft")).toBe("Alt+ArrowLeft");
    expect(parseChord("Mod+Shift+=")).toBe("Mod+Shift+=");
  });

  it("formats per platform", () => {
    expect(formatChord("Mod+Shift+S", "windows")).toBe("Ctrl+Shift+S");
    expect(formatChord("Mod+Shift+S", "linux")).toBe("Ctrl+Shift+S");
    expect(formatChord("Mod+Shift+S", "macos")).toBe("Cmd+Shift+S");
    expect(formatChord("Mod+Alt+ArrowLeft", "macos")).toBe("Cmd+Alt+←");
    expect(formatChord("Mod+Alt+ArrowLeft", "windows")).toBe("Ctrl+Alt+←");
    expect(formatChord("Mod+=", "windows")).toBe("Ctrl+=");
    expect(formatChord("Mod+Shift+Backspace", "windows")).toBe("Ctrl+Shift+Backspace");
    expect(formatChord("Escape", "windows")).toBe("Esc");
    if (defaultPlatform() === "windows") {
      expect(formatChord("Mod+=")).toBe("Ctrl+=");
    }
  });

  it("detects modifiers and strong modifiers", () => {
    expect(chordHasModifier("F8")).toBe(false);
    expect(chordHasModifier("Shift+A")).toBe(true);
    expect(chordHasStrongModifier("F8")).toBe(true);
    expect(chordHasStrongModifier("Shift+A")).toBe(false);
    expect(chordHasStrongModifier("Alt+Q")).toBe(true);
    expect(chordHasStrongModifier("Mod+S")).toBe(true);
  });
});

describe("classifyStatic / lockedFixedIdFor (AC-06, AC-12)", () => {
  it("classifies in invalid -> system -> locked -> weak order", () => {
    expect(classifyStatic("file.save", "Mod+Shift+S")).toBeNull();
    expect(classifyStatic("file.save", "Mod+C")).toEqual({
      code: "system",
      chord: "Mod+C",
    });
    expect(classifyStatic("file.save", "S")).toEqual({ code: "weak" });
    expect(classifyStatic("file.save", "Shift+A")).toEqual({ code: "weak" });
    expect(classifyStatic("file.save", "Alt+Q")).toBeNull();
    expect(classifyStatic("file.save", "F8")).toBeNull();
    expect(classifyStatic("file.save", "Ctrl+S")).toEqual({ code: "invalid" });
    for (const chord of ["Enter", "Escape", "Tab", "Shift+Enter", "Mod+Shift+V", "Alt+3", "Mod+Shift+B"]) {
      const result = classifyStatic("file.save", chord);
      expect(result?.code).toBe("locked");
      expect(result && "fixedId" in result ? result.fixedId : "").toBeTruthy();
    }
  });

  it("maps locked chords to fixed/alias ids", () => {
    expect(lockedFixedIdFor("Mod+Shift+V")).toBe("fixed.plainPaste");
    expect(lockedFixedIdFor("Alt+5")).toBe("fixed.tabs.jump");
    expect(lockedFixedIdFor("Enter")).toBe("fixed.enter");
    expect(lockedFixedIdFor("Shift+Enter")).toBe("fixed.hardBreak");
    expect(lockedFixedIdFor("Tab")).toBe("fixed.listIndent");
    expect(lockedFixedIdFor("Shift+Tab")).toBe("fixed.listIndent");
    expect(lockedFixedIdFor("Mod+Shift+B")).toBe("alias.md.blockquote");
    expect(lockedFixedIdFor("Mod+[")).toBe("alias.nav.back");
    expect(lockedFixedIdFor("Mod+]")).toBe("alias.nav.forward");
    expect(lockedFixedIdFor("Mod+Shift+Tab")).toBe("alias.tabs.cycle");
    expect(lockedFixedIdFor("Mod+Shift+ArrowUp")).toBeNull();
  });
});

describe("findConflict (AC-07)", () => {
  it("finds same-scope, cross-scope, and ignores self/reserved", () => {
    expect(findConflict(DEFAULT_KEYMAP, "file.save", "Mod+Shift+S")).toMatchObject({
      kind: "same-scope",
      otherId: "file.saveAs",
      otherScope: "global",
    });
    expect(findConflict(DEFAULT_KEYMAP, "file.save", "Mod+P")).toMatchObject({
      kind: "same-scope",
      otherId: "view.quickOpen",
    });
    expect(findConflict(DEFAULT_KEYMAP, "md.link", "Mod+P")).toMatchObject({
      kind: "cross-scope",
      otherId: "view.quickOpen",
      otherScope: "global",
    });
    expect(findConflict(DEFAULT_KEYMAP, "file.save", "Mod+1")).toMatchObject({
      kind: "cross-scope",
      otherId: "md.heading1",
      otherScope: "markdown",
    });
    expect(findConflict(DEFAULT_KEYMAP, "file.save", "Mod+S")).toBeNull();
    expect(findConflict(DEFAULT_KEYMAP, "file.save", "Mod+C")).toBeNull();
    expect(findConflict(DEFAULT_KEYMAP, "file.save", "Mod+Alt+Q")).toBeNull();
  });

  it("detects alias conflicts", () => {
    expect(findConflict(DEFAULT_KEYMAP, "file.save", "Mod+Shift+B")).toMatchObject({
      kind: "cross-scope",
      otherId: "md.blockquote",
    });
    expect(findConflict(DEFAULT_KEYMAP, "tabs.close", "Mod+Shift+Tab")).toMatchObject({
      kind: "same-scope",
      otherId: "tabs.cycle",
    });
  });
});

describe("overrides and keymap building (AC-08, AC-09, AC-10)", () => {
  it("applies, restores and clears overrides", () => {
    const first = applyOverride({}, "file.save", "Mod+Alt+S");
    expect(first).toEqual({ "file.save": "Mod+Alt+S" });
    expect(applyOverride(first, "file.save", "Mod+S")).toEqual({});
    expect(applyOverride({}, "tabs.close", null)).toEqual({ "tabs.close": null });
    expect(restoreAction(first, "file.save")).toEqual({});
    expect(restoreAll()).toEqual({});
  });

  it("builds effective/extras/indexes/ghost and version changes", () => {
    const custom = buildResolvedKeymap({ "file.save": "Mod+Alt+S" });
    expect(custom.effective["file.save"]).toBe("Mod+Alt+S");
    expect(custom.globalIndex.has("Mod+S")).toBe(false);
    expect(custom.globalIndex.get("Mod+Alt+S")).toBe("file.save");
    expect(custom.ghostBlocked.has("Mod+S")).toBe(true);
    expect(custom.extras["md.blockquote"]).toEqual(["Mod+Shift+B"]);

    const closed = buildResolvedKeymap({ "tabs.close": null });
    expect(closed.effective["tabs.close"]).toBeNull();
    expect(closed.globalIndex.has("Mod+W")).toBe(false);
    expect(closed.ghostBlocked.has("Mod+W")).toBe(true);

    const clearedAlias = buildResolvedKeymap({ "md.blockquote": null });
    expect(clearedAlias.extras["md.blockquote"]).toEqual([]);
    expect(clearedAlias.markdownIndex.has("Mod+Shift+B")).toBe(false);
    expect(clearedAlias.ghostBlocked.has("Mod+Shift+B")).toBe(true);

    const actionIds = new Set(ACTIONS.map((a) => a.id));
    for (const id of custom.globalIndex.values()) expect(actionIds.has(id)).toBe(true);
    for (const id of custom.markdownIndex.values()) expect(actionIds.has(id)).toBe(true);

    expect(custom.version).not.toBe(closed.version);
    expect(custom.version).not.toBe(DEFAULT_KEYMAP.version);
    expect(buildResolvedKeymap({}, 7).version).toBe(7);
    expect(countCustomizations(custom)).toBe(1);
    expect(countCustomizations(DEFAULT_KEYMAP)).toBe(0);
  });

  it("lookupAction filters stage, returns ghost, and applies allowRepeat", () => {
    expect(
      lookupAction(DEFAULT_KEYMAP, keyed({ ctrlKey: true, code: "KeyS" }), "global", {
        stage: "bubble",
      }),
    ).toEqual({ actionId: "file.save", allowRepeat: false });
    expect(
      lookupAction(DEFAULT_KEYMAP, keyed({ ctrlKey: true, code: "KeyF" }), "global", {
        stage: "bubble",
      }),
    ).toBeNull();
    expect(
      lookupAction(DEFAULT_KEYMAP, keyed({ ctrlKey: true, code: "KeyF" }), "global", {
        stage: "capture",
      }),
    ).toEqual({ actionId: "edit.find", allowRepeat: false });
    expect(
      lookupAction(DEFAULT_KEYMAP, keyed({ ctrlKey: true, code: "Equal" }), "global", {
        stage: "bubble",
      }),
    ).toEqual({ actionId: "view.zoomIn", allowRepeat: true });
    expect(
      lookupAction(
        buildResolvedKeymap({ "file.save": "Mod+Alt+S" }),
        keyed({ ctrlKey: true, code: "KeyS" }),
        "global",
      ),
    ).toEqual({ ghost: true });
    expect(matchesChord("Mod+S", keyed({ ctrlKey: true, code: "KeyS" }))).toBe(true);
  });

  it("sanitizes bad data and resolves phase-order cases", () => {
    expect(sanitizeOverrides(null)).toEqual({});
    expect(sanitizeOverrides([])).toEqual({});
    expect(sanitizeOverrides({})).toEqual({});
    expect(sanitizeOverrides({ v: 2, overrides: {} })).toEqual({});
    expect(sanitizeOverrides({ v: 1, overrides: [] })).toEqual({});
    expect(sanitizeOverrides({ v: 1, overrides: { "file.save": 123 } })).toEqual({});
    expect(
      sanitizeOverrides({
        v: 1,
        overrides: { nope: "Mod+Q", "file.save": "Mod+Alt+S" },
      }),
    ).toEqual({ "file.save": "Mod+Alt+S" });
    expect(
      sanitizeOverrides({ v: 1, overrides: { "file.save": "Mod+Shift+S" } }),
    ).toEqual({});
    expect(sanitizeOverrides({ v: 1, overrides: { "file.save": "Mod+C" } })).toEqual({});
    expect(
      sanitizeOverrides({ v: 1, overrides: { "file.save": "Mod+Shift+V" } }),
    ).toEqual({});
    expect(
      sanitizeOverrides({
        v: 1,
        overrides: { "tabs.close": null, "view.toggleFocus": "Mod+W" },
      }),
    ).toEqual({ "tabs.close": null, "view.toggleFocus": "Mod+W" });
    expect(sanitizeOverrides({ v: 1, overrides: { "file.save": "Mod+S" } })).toEqual({});
    // Cross-scope duplicates are allowed and stay.
    expect(sanitizeOverrides({ v: 1, overrides: { "md.heading1": "Mod+Shift+O" } })).toEqual({
      "md.heading1": "Mod+Shift+O",
    });
    // Atomic "clear the other and apply" takes over the other action's default.
    expect(
      sanitizeOverrides({
        v: 1,
        overrides: { "file.save": "Mod+Shift+S", "file.saveAs": null },
      }),
    ).toEqual({ "file.save": "Mod+Shift+S", "file.saveAs": null });
    const atomic = buildResolvedKeymap({
      "file.save": "Mod+Shift+S",
      "file.saveAs": null,
    });
    expect(atomic.effective["file.save"]).toBe("Mod+Shift+S");
    expect(atomic.effective["file.saveAs"]).toBeNull();
    expect(atomic.globalIndex.get("Mod+Shift+S")).toBe("file.save");
  });

  it("parseOverridesJson falls back safely", () => {
    expect(parseOverridesJson(null)).toEqual({});
    expect(parseOverridesJson("{bad")).toEqual({});
    expect(parseOverridesJson(undefined)).toEqual({});
    expect(
      parseOverridesJson(
        JSON.stringify({ v: 1, overrides: { "file.save": "Mod+Alt+S", nope: "Mod+Q" } }),
      ),
    ).toEqual({ "file.save": "Mod+Alt+S" });
  });

  it("serializes sorted deviations and round-trips", () => {
    const serialized = serializeOverrides({
      "view.toggleSource": null,
      "file.save": "Mod+Alt+S",
    });
    expect(serialized).toBe(
      '{"v":1,"overrides":{"file.save":"Mod+Alt+S","view.toggleSource":null}}',
    );
    expect(serializeOverrides({})).toBe('{"v":1,"overrides":{}}');
    const overrides = { "file.save": "Mod+Alt+S", "view.toggleSource": null };
    expect(parseOverridesJson(serializeOverrides(overrides))).toEqual(
      sanitizeOverrides({ v: 1, overrides }),
    );
    expect(serializeOverrides({ "file.save": "Mod+S" })).toBe('{"v":1,"overrides":{}}');
  });
});
