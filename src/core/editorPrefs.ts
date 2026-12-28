export const EDITOR_PREFS_VERSION = 1 as const;

export type CodeBlockIndent = "2" | "4" | "tab";

export interface EditorPrefs {
  version: typeof EDITOR_PREFS_VERSION;
  spellcheck: boolean;
  codeBlockLineNumbers: boolean;
  codeBlockWrap: boolean;
  codeBlockIndent: CodeBlockIndent;
  vimMode: boolean;
  autoPair: boolean;
  smoothCaret: boolean;
  inlineEval: boolean;
}

export const DEFAULT_EDITOR_PREFS: Readonly<EditorPrefs> = Object.freeze({
  version: EDITOR_PREFS_VERSION,
  spellcheck: false,
  codeBlockLineNumbers: false,
  codeBlockWrap: false,
  codeBlockIndent: "2",
  vimMode: false,
  autoPair: false,
  smoothCaret: false,
  inlineEval: false,
});

export interface EditorPrefsSource {
  getSnapshot(): EditorPrefs;
  subscribe(listener: (prefs: EditorPrefs) => void): () => void;
}

export const DEFAULT_EDITOR_PREFS_SOURCE: EditorPrefsSource = {
  getSnapshot: () => DEFAULT_EDITOR_PREFS as EditorPrefs,
  subscribe: () => () => {},
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function readIndent(value: unknown): CodeBlockIndent {
  return value === "2" || value === "4" || value === "tab" ? value : "2";
}

/**
 * Field-level tolerant normalization: one bad field never discards the valid
 * ones. Anything that is not a plain object collapses to the defaults.
 */
export function normalizeEditorPrefs(raw: unknown): EditorPrefs {
  if (!isRecord(raw)) return { ...DEFAULT_EDITOR_PREFS };
  return {
    version: EDITOR_PREFS_VERSION,
    spellcheck: readBoolean(raw.spellcheck, DEFAULT_EDITOR_PREFS.spellcheck),
    codeBlockLineNumbers: readBoolean(
      raw.codeBlockLineNumbers,
      DEFAULT_EDITOR_PREFS.codeBlockLineNumbers,
    ),
    codeBlockWrap: readBoolean(raw.codeBlockWrap, DEFAULT_EDITOR_PREFS.codeBlockWrap),
    codeBlockIndent: readIndent(raw.codeBlockIndent),
    vimMode: readBoolean(raw.vimMode, DEFAULT_EDITOR_PREFS.vimMode),
    autoPair: readBoolean(raw.autoPair, DEFAULT_EDITOR_PREFS.autoPair),
    smoothCaret: readBoolean(raw.smoothCaret, DEFAULT_EDITOR_PREFS.smoothCaret),
    inlineEval: readBoolean(raw.inlineEval, DEFAULT_EDITOR_PREFS.inlineEval),
  };
}

export function isDefaultEditorPrefs(prefs: EditorPrefs): boolean {
  return (
    prefs.spellcheck === DEFAULT_EDITOR_PREFS.spellcheck &&
    prefs.codeBlockLineNumbers === DEFAULT_EDITOR_PREFS.codeBlockLineNumbers &&
    prefs.codeBlockWrap === DEFAULT_EDITOR_PREFS.codeBlockWrap &&
    prefs.codeBlockIndent === DEFAULT_EDITOR_PREFS.codeBlockIndent &&
    prefs.vimMode === DEFAULT_EDITOR_PREFS.vimMode &&
    prefs.autoPair === DEFAULT_EDITOR_PREFS.autoPair &&
    prefs.smoothCaret === DEFAULT_EDITOR_PREFS.smoothCaret &&
    prefs.inlineEval === DEFAULT_EDITOR_PREFS.inlineEval
  );
}
