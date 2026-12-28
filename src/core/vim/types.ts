/**
 * Pure Vim state types — no DOM, no ProseMirror runtime calls. Everything here
 * is serializable so the state machine can be unit-tested on plain objects.
 */

export type VimMode = "normal" | "insert" | "visual" | "visual-line";

export type VimOperator = "d" | "c" | "y" | ">" | "<";

export type VimTextObjectKind =
  | "word-inner"
  | "word-a"
  | "quote-double"
  | "quote-single"
  | "paren"
  | "bracket"
  | "brace"
  | "para-inner"
  | "para-a";

export type VimTextObjectSpec = `${"i" | "a"}${"w" | '"' | "'" | "(" | "[" | "{" | "p"}`;

export interface VimKey {
  key: string;
  ctrl: boolean;
  meta: boolean;
  alt: boolean;
  shift: boolean;
}

export interface VimPending {
  op: VimOperator;
  count: number;
  textObject?: "i" | "a";
}

export interface VimLastChangeOperator {
  kind: "operator";
  op: VimOperator;
  target:
    | { type: "motion"; motion: VimMotionSpec }
    | { type: "textObject"; spec: VimTextObjectSpec }
    | { type: "same-line" };
  count: number;
  /** Net insert text for `c`, captured when Insert exits. */
  insertText?: string;
}

export interface VimLastChangeInsert {
  kind: "insert";
  text: string;
  newlineSplit: boolean;
}

export interface VimLastChangeSimple {
  kind: "simple";
  key: string;
  count: number;
  char?: string;
}

export type VimLastChange =
  | VimLastChangeOperator
  | VimLastChangeInsert
  | VimLastChangeSimple;

export type VimMotionSpec =
  | "h"
  | "j"
  | "k"
  | "l"
  | "w"
  | "W"
  | "b"
  | "B"
  | "e"
  | "E"
  | "0"
  | "^"
  | "$"
  | "gg"
  | "G"
  | "%"
  | "f"
  | "F"
  | "t"
  | "T"
  | "Enter"
  | "Backspace"
  | "Space"
  | "ArrowLeft"
  | "ArrowRight"
  | "ArrowUp"
  | "ArrowDown"
  | "Home"
  | "End";

export interface VimInsertSession {
  text: string;
  count: number;
  entry: "i" | "a" | "I" | "A" | "o" | "O" | "c";
  startPos: number;
}

export interface VimState {
  mode: VimMode;
  count: string;
  pending: null | VimPending;
  prefix:
    | null
    | "g"
    | "f"
    | "F"
    | "t"
    | "T"
    | "r"
    | "d"
    | "c"
    | "y"
    | ">"
    | "<"
    | "i"
    | "a";
  lastFind: null | { char: string; kind: "f" | "F" | "t" | "T" };
  register: { text: string; linewise: boolean };
  lastChange: null | VimLastChange;
  visualAnchor: number | null;
  hint: string | null;
  insertSession: null | VimInsertSession;
}

export interface VimBufferSelection {
  from: number;
  to: number;
  anchor: number;
  head: number;
  empty: boolean;
}

export type VimLineKind =
  | "paragraph"
  | "heading"
  | "code_line"
  | "list_para"
  | "quote_para"
  | "table_cell"
  | "atom";

export interface VimLine {
  /** Stable index within the buffer. */
  index: number;
  kind: VimLineKind;
  /** Text start / end positions in the ProseMirror document. */
  from: number;
  to: number;
  /** Line text; inline atoms appear as U+FFFC. */
  text: string;
  /** Full block node boundaries (outermost authoring block). */
  blockFrom: number;
  blockTo: number;
  /** Textblock node boundaries (paragraph/heading/cell paragraph/code block). */
  textblockFrom: number;
  textblockTo: number;
  /** Block type names useful to the renderer. */
  nodeType: string;
  inBlockquote: boolean;
  inListItem: boolean;
  listDepth: number;
  /** Code block metadata for logical lines. */
  code?: {
    nodeFrom: number;
    nodeTo: number;
    lineIndex: number;
    lineCount: number;
  };
  /** Table cell metadata. */
  table?: {
    tableFrom: number;
    tableTo: number;
    tableId: number;
    row: number;
    col: number;
    rowCount: number;
    colCount: number;
  };
  isEmpty: boolean;
  /** Whether the line can be deleted as a whole block (paragraph etc). */
  deletable: boolean;
}

export interface VimBuffer {
  lines: VimLine[];
  docSize: number;
  selection: VimBufferSelection;
  /** Cursor anchor/current position used by the reducer (Normal current char). */
  cursor: number;
  /** Optional current block node type for hints. */
  editable: boolean;
  /** Preferred indent unit for code blocks. */
  codeIndent?: string;
}

export type VimBlockOpKind = "quote" | "list" | "code";

export type VimEffect =
  | { kind: "moveTo"; pos: number; extend?: boolean }
  | {
      kind: "visualSelect";
      anchor: number;
      head: number;
      linewise: boolean;
    }
  | { kind: "exitVisual"; pos: number }
  | {
      kind: "deleteRange";
      from: number;
      to: number;
      linewise: boolean;
      text: string;
      cursor: number;
      enterInsert?: boolean;
      count?: number;
    }
  | {
      kind: "replaceRange";
      from: number;
      to: number;
      text: string;
      cursor: number;
      linewise?: boolean;
      enterInsert?: boolean;
      count?: number;
    }
  | {
      kind: "blockOp";
      op: ">" | "<";
      from: number;
      to: number;
      lineIndexes: number[];
      kindHint: VimBlockOpKind | "mixed";
    }
  | {
      kind: "openLine";
      lineIndex: number;
      direction: "below" | "above";
      count: number;
    }
  | {
      kind: "insertLines";
      lineIndex: number;
      direction: "below" | "above";
      lines: string[];
      count: number;
    }
  | { kind: "enterInsert"; pos: number; entry: VimInsertSession["entry"] }
  | { kind: "enterVisual"; linewise: boolean; anchor: number; head: number }
  | { kind: "yank"; text: string; linewise: boolean }
  | { kind: "undo"; count: number }
  | { kind: "redo"; count: number }
  | {
      kind: "paste";
      text: string;
      linewise: boolean;
      count: number;
      before: boolean;
      lineIndex: number;
      cursor: number;
    }
  | { kind: "repeat"; count?: number }
  | {
      kind: "repeatInsertText";
      text: string;
      count: number;
      lineIndex: number;
      newlineSplit: boolean;
    }
  | {
      kind: "joinLines";
      lineIndex: number;
      count: number;
      separator: string;
    }
  | { kind: "insertText"; text: string }
  | { kind: "backspace" }
  | { kind: "deleteForward" }
  | { kind: "passThrough" }
  | { kind: "openFind" }
  | { kind: "searchStep"; delta: 1 | -1 }
  | { kind: "hint"; message: string; dedupeKey?: string }
  | { kind: "inlineHint"; message: string }
  | { kind: "findChar"; char: string; findKind: "f" | "F" | "t" | "T"; count: number }
  | { kind: "findRepeat"; reverse: boolean; count: number }
  | { kind: "clearPending" }
  | { kind: "noop" };

export interface VimReducerResult {
  state: VimState;
  effects: VimEffect[];
}

export const VIM_COUNT_CAP = 100000;
export const VIM_HINT_MAX_KEY_LEN = 8;

export const VIM_HINTS = {
  countTextObject: "暂不支持计数与文本对象组合",
  emptyRegister: "寄存器为空",
  noFindQuery: "没有查找内容",
  noUndo: "没有可撤销的操作",
  noRedo: "没有可重做的操作",
  tableO: "表格单元格内不支持 o/O",
  unsupportedBlock: "当前块不支持该命令",
  noTextObject: "未找到匹配的文本对象",
  noBracket: "未找到匹配的括号",
} as const;

export function hintUnknownCommand(keys: string): string {
  return `未识别的 Vim 命令：${keys.slice(0, VIM_HINT_MAX_KEY_LEN)}`;
}

export function hintFindCharMiss(char: string): string {
  return `未找到字符 "${char}"`;
}

export function hintColonCommand(saveChordLabel: string): string {
  return `暂不支持 : 命令，请用 ${saveChordLabel} 保存`;
}

export function createInitialVimState(mode: VimMode = "normal"): VimState {
  return {
    mode,
    count: "",
    pending: null,
    prefix: null,
    lastFind: null,
    register: { text: "", linewise: false },
    lastChange: null,
    visualAnchor: null,
    hint: null,
    insertSession: null,
  };
}

export function cloneVimState(state: VimState): VimState {
  return {
    mode: state.mode,
    count: state.count,
    pending: state.pending ? { ...state.pending } : null,
    prefix: state.prefix,
    lastFind: state.lastFind ? { ...state.lastFind } : null,
    register: { ...state.register },
    lastChange: state.lastChange
      ? cloneLastChange(state.lastChange)
      : null,
    visualAnchor: state.visualAnchor,
    hint: state.hint,
    insertSession: state.insertSession ? { ...state.insertSession } : null,
  };
}

export function cloneLastChange(change: VimLastChange): VimLastChange {
  if (change.kind === "operator") {
    return {
      ...change,
      target:
        change.target.type === "motion"
          ? { type: "motion", motion: change.target.motion }
          : { ...change.target },
    };
  }
  return { ...change };
}
