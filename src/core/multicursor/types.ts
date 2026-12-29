/**
 * Shared types for the WYSIWYG multi-cursor core (issue #72, stage 2).
 *
 * All functions in this folder are pure and DOM-free so the document model can
 * be exercised without ProseMirror or jsdom.
 */

export interface DocRange {
  from: number;
  to: number;
}

export interface CursorAnchor {
  anchor: number;
  head: number;
}

export interface MultiCursorPluginState {
  /** Normalized, non-overlapping extras sorted by document position; excludes the primary selection. */
  extras: readonly CursorAnchor[];
  /** Visual x column kept while `Mod+Alt+ArrowUp/Down` repeats; cleared when extras collapse. */
  goalColumnX: number | null;
}

/** Total cursor cap, including the primary selection. */
export const MAX_MULTI_CURSORS = 200;

export type TextBlockKind = "text" | "code" | "table" | "atomic";

/**
 * A contiguous run of document text. `from` is the ProseMirror position of
 * `text[0]`. Inline hard breaks are encoded as `"\n"` (a single position, like
 * the ProseMirror `hardBreak` node), code block newlines as `"\n"` characters.
 */
export interface TextBlock {
  from: number;
  text: string;
  kind?: TextBlockKind;
}

export interface TextDocument {
  blocks: readonly TextBlock[];
}

export interface ColumnCharCell {
  /** Visual centre x of the character (or inline atom). */
  centreX: number;
  /** Document position before the cell. */
  from: number;
  /** Document position after the cell. */
  to: number;
}

export interface ColumnRowGeometry {
  /** Logical line start (used for empty rows). */
  from: number;
  /** Logical line end. */
  to: number;
  cells: readonly ColumnCharCell[];
  /** Tables, atomic blocks, hidden folds and unsupported blocks are skipped. */
  skipped?: boolean;
}

export interface ColumnPlan {
  ranges: DocRange[];
  /** Fewer than two valid ranges: callers fall back to a normal single selection. */
  degenerate: boolean;
}

export interface PasteEdit {
  from: number;
  to: number;
  /** Replacement text; `"\n"` is turned into `hardBreak` by the editor adapter. */
  insert: string;
}

export interface PastePlan {
  kind: "lines" | "whole" | "fallback";
  edits: PasteEdit[];
}

export interface RangeEdit {
  from: number;
  to: number;
  insert: string;
}

export interface EditInsertPlan {
  edits: RangeEdit[];
  /** Caret positions in the final document, one per edit (document order). */
  carets: number[];
}

export type EditAction =
  | { kind: "delete"; from: number; to: number }
  | { kind: "joinBackward"; pos: number }
  | { kind: "joinForward"; pos: number };

export type EnterAction =
  | { kind: "insertText"; from: number; to: number; text: string }
  | { kind: "split"; from: number; to: number; blockIndex: number }
  | { kind: "skip"; from: number; to: number };

export interface MarkRangeState {
  from: number;
  to: number;
  empty: boolean;
  hasMark: boolean;
}

export interface ToggleMarkPlan {
  mode: "add" | "remove" | "noop";
  targets: DocRange[];
}

export type BlockCommand =
  | "heading1"
  | "heading2"
  | "heading3"
  | "heading4"
  | "heading5"
  | "heading6"
  | "paragraph"
  | "blockquote"
  | "codeBlock";

export interface BlockInfo {
  /** Node position (before the block's opening token). */
  pos: number;
  /** Node size including tokens. */
  size: number;
  /** Content start (pos + 1). */
  from: number;
  /** Content end (pos + size - 1). */
  to: number;
  type:
    | "paragraph"
    | "heading"
    | "blockquote"
    | "codeBlock"
    | "table"
    | "list"
    | "atomic"
    | "other";
  headingLevel?: number;
  /** True when the block sits inside a blockquote. */
  inBlockquote?: boolean;
}

export interface BlockCommandPlan {
  targets: BlockInfo[];
  /** Blocks that were covered by the ranges but cannot take the command. */
  unsupported: BlockInfo[];
  allUnsupported: boolean;
}
