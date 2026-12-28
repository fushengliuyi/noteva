import { describe, expect, it } from "vitest";
import {
  DEFAULT_EDITOR_PREFS,
  EDITOR_PREFS_VERSION,
  isDefaultEditorPrefs,
  normalizeEditorPrefs,
} from "./editorPrefs";

describe("editorPrefs", () => {
  it("exposes frozen defaults matching the schema", () => {
    expect(EDITOR_PREFS_VERSION).toBe(1);
    expect(DEFAULT_EDITOR_PREFS).toEqual({
      version: 1,
      spellcheck: false,
      codeBlockLineNumbers: false,
      codeBlockWrap: false,
      codeBlockIndent: "2",
      autoPair: false,
      smoothCaret: false,
      inlineEval: false,
      vimMode: false,
    });
    expect(Object.isFrozen(DEFAULT_EDITOR_PREFS)).toBe(true);
  });

  it("returns defaults for non-object input", () => {
    for (const raw of [null, undefined, [], "x", 3, true]) {
      expect(normalizeEditorPrefs(raw)).toEqual(DEFAULT_EDITOR_PREFS);
    }
  });

  it("fills missing fields with defaults", () => {
    expect(normalizeEditorPrefs({})).toEqual(DEFAULT_EDITOR_PREFS);
    expect(normalizeEditorPrefs({ spellcheck: true })).toEqual({
      ...DEFAULT_EDITOR_PREFS,
      spellcheck: true,
    });
  });

  it("keeps valid fields when other fields have bad types", () => {
    const result = normalizeEditorPrefs({
      spellcheck: "yes",
      codeBlockLineNumbers: true,
      codeBlockWrap: 1,
      codeBlockIndent: "tab",
      autoPair: "true",
      smoothCaret: true,
      inlineEval: null,
    });
    expect(result).toEqual({
      version: 1,
      spellcheck: false,
      codeBlockLineNumbers: true,
      codeBlockWrap: false,
      codeBlockIndent: "tab",
      autoPair: false,
      smoothCaret: true,
      inlineEval: false,
      vimMode: false,
    });
  });

  it("accepts only the three exact indent values", () => {
    expect(normalizeEditorPrefs({ codeBlockIndent: "2" }).codeBlockIndent).toBe("2");
    expect(normalizeEditorPrefs({ codeBlockIndent: "4" }).codeBlockIndent).toBe("4");
    expect(normalizeEditorPrefs({ codeBlockIndent: "tab" }).codeBlockIndent).toBe("tab");
    for (const bad of [" 4 ", "TAB", 4, "", "2 ", null, "TAB"]) {
      expect(normalizeEditorPrefs({ codeBlockIndent: bad }).codeBlockIndent).toBe("2");
    }
  });

  it("ignores version input and drops unknown fields", () => {
    const result = normalizeEditorPrefs({
      version: 99,
      spellcheck: true,
      extra: "ignored",
    });
    expect(result.version).toBe(1);
    expect(result).toEqual({ ...DEFAULT_EDITOR_PREFS, spellcheck: true });
    expect(Object.keys(result).sort()).toEqual(
      [
        "autoPair",
        "codeBlockIndent",
        "codeBlockLineNumbers",
        "codeBlockWrap",
        "inlineEval",
        "smoothCaret",
        "spellcheck",
        "version",
        "vimMode",
      ].sort(),
    );
  });

  it("detects when all preferences equal defaults", () => {
    expect(isDefaultEditorPrefs({ ...DEFAULT_EDITOR_PREFS })).toBe(true);
    for (const patch of [
      { spellcheck: true },
      { codeBlockLineNumbers: true },
      { codeBlockWrap: true },
      { codeBlockIndent: "4" as const },
      { autoPair: true },
      { smoothCaret: true },
      { inlineEval: true },
      { vimMode: true },
    ]) {
      expect(isDefaultEditorPrefs({ ...DEFAULT_EDITOR_PREFS, ...patch })).toBe(false);
    }
  });
});
