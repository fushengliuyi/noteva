import { Extension } from "@tiptap/core";
import type { Node as ProseNode } from "@tiptap/pm/model";
import {
  Plugin,
  PluginKey,
  TextSelection,
  type EditorState,
  type Transaction,
} from "@tiptap/pm/state";
import { liftListItem, sinkListItem } from "@tiptap/pm/schema-list";
import type { EditorView } from "@tiptap/pm/view";
import { closeHistory, redo as pmRedo, undo as pmUndo } from "@tiptap/pm/history";
import { isKeyRecording } from "../../core/keyRecording";
import type { EditorPrefs } from "../../core/editorPrefs";
import { DEFAULT_EDITOR_PREFS } from "../../core/editorPrefs";
import { pushToast } from "../../core/toastStore";
import { indentText, outdentWidth } from "../../core/codeIndent";
import {
  clearVimModeStatus,
  setVimModeStatus,
} from "../../core/vimStatusStore";
import {
  buildVimBuffer,
  clampNormalPosition,
  firstNonBlank,
  lineAt,
  lineIndexAtPosition,
} from "../../core/vim/buffer";
import type {
  VimBuffer,
  VimEffect,
  VimLine,
  VimState,
} from "../../core/vim/types";
import { isModifierOnlyKey, normalizeVimKey } from "../../core/vim/keymap";
import {
  recordInsertText,
  reduceVimKey,
  type InsertSessionEdit,
} from "../../core/vim/reducer";
import { createInitialVimState } from "../../core/vim/types";
import { isVimRedoChord } from "../../core/vim/keymap";
import type { BlockSelectionApi } from "../markdown/useBlockSelection";

export interface VimFindActions {
  openFind: () => void;
  stepFind: (delta: 1 | -1) => void;
  getQuery?: () => string;
  setQuery?: (query: string) => void;
}

export interface VimModeOptions {
  getPrefs: () => EditorPrefs;
  subscribePrefs?: (listener: (prefs: EditorPrefs) => void) => () => void;
  findActions?: VimFindActions;
  editorId?: string;
  getBlockSelection?: () => BlockSelectionApi | null;
}

interface VimPluginState {
  vim: VimState;
  lastSearchQuery: string;
  /** Position after an accidental Normal/Visual IME commit (B-11). */
  autoInsertEnd?: number | null;
}

export const vimModePluginKey = new PluginKey<VimPluginState>("notevaVimMode");

let fallbackEditorSequence = 0;
let lastHint: { message: string; at: number } | null = null;

export function resetVimHintDedupeForTests(): void {
  lastHint = null;
}

function showVimHint(message: string): void {
  const now = Date.now();
  if (lastHint && lastHint.message === message && now - lastHint.at < 300) {
    return;
  }
  lastHint = { message, at: now };
  pushToast({ message, type: "info", duration: 1500 });
}

function clampDocPos(doc: ProseNode, pos: number): number {
  return Math.max(0, Math.min(pos, doc.content.size));
}

function isInlineDocPos(doc: ProseNode, pos: number): boolean {
  const clamped = clampDocPos(doc, pos);
  return doc.resolve(clamped).parent.inlineContent;
}

function textSelectionAt(doc: ProseNode, pos: number): TextSelection {
  const clamped = clampDocPos(doc, pos);
  if (!isInlineDocPos(doc, clamped)) {
    return TextSelection.near(doc.resolve(clamped), 1) as TextSelection;
  }
  try {
    return TextSelection.create(doc, clamped);
  } catch {
    return TextSelection.near(doc.resolve(clamped), 1) as TextSelection;
  }
}

function textSelectionBetween(
  doc: ProseNode,
  anchor: number,
  head: number,
): TextSelection {
  const a = clampDocPos(doc, anchor);
  const b = clampDocPos(doc, head);
  if (!isInlineDocPos(doc, a) || !isInlineDocPos(doc, b)) {
    return TextSelection.between(doc.resolve(a), doc.resolve(b), 1) as TextSelection;
  }
  try {
    return TextSelection.create(doc, a, b);
  } catch {
    return TextSelection.between(doc.resolve(a), doc.resolve(b), 1) as TextSelection;
  }
}

function currentBuffer(view: EditorView, state: VimState, prefs: EditorPrefs): VimBuffer {
  const sel = view.state.selection;
  let cursor: number;
  if (state.mode === "normal") {
    cursor = sel.empty ? sel.head : Math.min(sel.from, sel.head);
  } else if (state.mode === "insert") {
    cursor = sel.head;
  } else {
    // Visual selections include their head character; ProseMirror exposes
    // the forward head as an exclusive boundary, so step back one char.
    const forward = !sel.empty && sel.head > sel.anchor;
    cursor = forward ? Math.max(0, sel.head - 1) : sel.head;
  }
  return buildVimBuffer(view.state.doc, {
    cursor,
    selection: {
      from: sel.from,
      to: sel.to,
      anchor: sel.anchor,
      head: sel.head,
      empty: sel.empty,
    },
    editable: view.editable,
    codeIndent: prefs.codeBlockIndent,
  });
}

interface InsertStepCandidate {
  from?: number;
  to?: number;
  slice?: {
    content: {
      size: number;
      textBetween: (from: number, to: number, blockSep: string, leafText: string) => string;
    };
  };
}

interface InsertTransactionAnalysis {
  inserted: string;
  deleted: number;
  crossesStart: boolean;
  edits: InsertSessionEdit[];
  insertEnd: number | null;
}

/**
 * Collect the inserted text, the positional edits relative to the Insert
 * session start, and whether any deletion reaches before that start (§3.6).
 */
function analyzeInsertTransaction(
  tr: Transaction,
  session: { startPos: number; text: string },
): InsertTransactionAnalysis {
  let start = session.startPos;
  let textLength = session.text.length;
  let inserted = "";
  let deleted = 0;
  let crossesStart = false;
  let insertEnd: number | null = null;
  const edits: InsertSessionEdit[] = [];
  const maps = tr.mapping.maps;
  for (let i = 0; i < tr.steps.length; i += 1) {
    const candidate = tr.steps[i] as unknown as InsertStepCandidate;
    let from: number | null = null;
    let to: number | null = null;
    let ins = "";
    let hasSlice = false;
    if (
      typeof candidate.from === "number" &&
      typeof candidate.to === "number" &&
      candidate.slice
    ) {
      from = candidate.from;
      to = candidate.to;
      hasSlice = true;
      const content = candidate.slice.content;
      ins = content.textBetween(0, content.size, "\n", "\uFFFC");
      inserted += ins;
      deleted += Math.max(0, to - from);
      if (to > from && from < start) {
        crossesStart = true;
      } else if (from >= start) {
        const offset = from - start;
        const delLen = Math.max(0, to - from);
        if (offset <= textLength) {
          if (delLen > 0 || ins) {
            edits.push({ offset, remove: delLen, insert: ins });
          }
          const removed = Math.min(delLen, Math.max(0, textLength - offset));
          textLength = textLength - removed + ins.length;
        } else if (ins) {
          edits.push({ offset: textLength, remove: 0, insert: ins });
          textLength += ins.length;
        }
      }
      let end = from + content.size;
      for (let j = i + 1; j < maps.length; j += 1) {
        end = maps[j].map(end, 1);
      }
      if (insertEnd === null || end > insertEnd) insertEnd = end;
    }
    const map = maps[i];
    if (map) {
      const insertionBeforeStart =
        hasSlice &&
        from !== null &&
        to !== null &&
        to === from &&
        from < start;
      start = map.map(start, insertionBeforeStart ? 1 : -1);
    }
  }
  return { inserted, deleted, crossesStart, edits, insertEnd };
}

function clearTransientState(state: VimState): VimState {
  if (
    !state.pending &&
    !state.prefix &&
    state.count === "" &&
    state.hint === null
  ) {
    return state;
  }
  return {
    ...state,
    pending: null,
    prefix: null,
    count: "",
    hint: null,
  };
}

function listItemAncestor(
  doc: ProseNode,
  pos: number,
): { depth: number; from: number; to: number; node: ProseNode } | null {
  const $pos = doc.resolve(clampDocPos(doc, pos));
  for (let d = $pos.depth; d >= 1; d -= 1) {
    const node = $pos.node(d);
    if (node.type.name === "listItem" || node.type.name === "taskItem") {
      return {
        depth: d,
        from: $pos.before(d),
        to: $pos.after(d),
        node,
      };
    }
  }
  return null;
}

function blockquoteAncestor(
  doc: ProseNode,
  pos: number,
): { depth: number; from: number; to: number; node: ProseNode } | null {
  const $pos = doc.resolve(clampDocPos(doc, pos));
  for (let d = 1; d <= $pos.depth; d += 1) {
    const node = $pos.node(d);
    if (node.type.name === "blockquote") {
      return {
        depth: d,
        from: $pos.before(d),
        to: $pos.after(d),
        node,
      };
    }
  }
  return null;
}

function selectionPosAfterDelete(
  tr: Transaction,
  cursor: number,
  from: number,
): number {
  if (cursor <= from) return cursor;
  return tr.mapping.map(cursor, -1);
}

function applyQuoteOp(
  tr: Transaction,
  buffer: VimBuffer,
  effect: Extract<VimEffect, { kind: "blockOp" }>,
  doc: ProseNode,
): { applied: boolean; cursor: number } {
  const lines = effect.lineIndexes
    .map((i) => buffer.lines[i])
    .filter((l): l is VimLine => Boolean(l))
    .filter((l) => l.kind !== "atom" && l.kind !== "table_cell" && !l.inListItem);
  if (lines.length === 0) return { applied: false, cursor: effect.from };
  const allQuoted = lines.every((l) => l.inBlockquote);
  if (allQuoted) {
    // Unwrap distinct blockquote ancestors bottom-up.
    const quotes = new Map<number, { from: number; to: number; content: ProseNode["content"] }>();
    for (const line of lines) {
      const quote = blockquoteAncestor(doc, line.from);
      if (quote && !quotes.has(quote.from)) {
        quotes.set(quote.from, {
          from: quote.from,
          to: quote.to,
          content: quote.node.content,
        });
      }
    }
    const ordered = [...quotes.values()].sort((a, b) => b.from - a.from);
    if (ordered.length === 0) return { applied: false, cursor: effect.from };
    for (const quote of ordered) {
      tr.replaceWith(quote.from, quote.to, quote.content);
    }
    const first = tr.mapping.map(lines[0].from, -1);
    return { applied: true, cursor: first };
  }
  if (effect.op === ">") {
    const unquoted = lines.filter((l) => !l.inBlockquote);
    const ranges = new Map<number, { from: number; to: number }>();
    for (const line of unquoted) {
      ranges.set(line.blockFrom, { from: line.blockFrom, to: line.blockTo });
    }
    const ordered = [...ranges.values()].sort((a, b) => b.from - a.from);
    let any = false;
    for (const range of ordered) {
      if (
        range.from < 0 ||
        range.to > doc.content.size ||
        range.to <= range.from
      ) {
        continue;
      }
      const $from = tr.doc.resolve(range.from);
      const $to = tr.doc.resolve(range.to);
      const blockRange = $from.blockRange($to);
      if (blockRange) {
        try {
          tr.wrap(blockRange, [
            { type: tr.doc.type.schema.nodes.blockquote },
          ]);
          any = true;
        } catch {
          // Skip blocks that cannot be wrapped (e.g. wrappers).
        }
      }
    }
    return {
      applied: any,
      cursor: any ? tr.mapping.map(lines[0].from, -1) : lines[0].from,
    };
  }
  // `<`: remove quote from quoted lines only.
  const quoted = lines.filter((l) => l.inBlockquote);
  const quotes = new Map<number, { from: number; to: number; content: ProseNode["content"] }>();
  for (const line of quoted) {
    const quote = blockquoteAncestor(doc, line.from);
    if (quote && !quotes.has(quote.from)) {
      quotes.set(quote.from, {
        from: quote.from,
        to: quote.to,
        content: quote.node.content,
      });
    }
  }
  const ordered = [...quotes.values()].sort((a, b) => b.from - a.from);
  if (ordered.length === 0) return { applied: false, cursor: effect.from };
  for (const quote of ordered) {
    tr.replaceWith(quote.from, quote.to, quote.content);
  }
  const first = tr.mapping.map(lines[0].from, -1);
  return { applied: true, cursor: first };
}

function applyCodeOp(
  tr: Transaction,
  buffer: VimBuffer,
  effect: Extract<VimEffect, { kind: "blockOp" }>,
  prefs: EditorPrefs,
): { applied: boolean; cursor: number } {
  const lines = effect.lineIndexes
    .map((i) => buffer.lines[i])
    .filter((l) => l && l.kind === "code_line");
  if (lines.length === 0) return { applied: false, cursor: effect.from };
  const unit = indentText(prefs.codeBlockIndent);
  let applied = false;
  const ordered = [...lines].sort((a, b) => b.from - a.from);
  for (const line of ordered) {
    if (effect.op === ">") {
      tr.insertText(unit, line.from);
      applied = true;
    } else {
      const remove = outdentWidth(line.text, 0, prefs.codeBlockIndent);
      if (remove > 0) {
        tr.delete(line.from, line.from + remove);
        applied = true;
      }
    }
  }
  const first = lines[0];
  const mapped = tr.mapping.map(firstNonBlank(first), effect.op === ">" ? 1 : -1);
  return { applied, cursor: mapped };
}

function applyListOp(
  tr: Transaction,
  buffer: VimBuffer,
  effect: Extract<VimEffect, { kind: "blockOp" }>,
  doc: ProseNode,
): { applied: boolean; cursor: number } {
  const lines = effect.lineIndexes
    .map((i) => buffer.lines[i])
    .filter(
      (l): l is VimLine =>
        Boolean(l) &&
        Boolean(l.inListItem) &&
        l.kind !== "code_line" &&
        l.kind !== "atom" &&
        !l.table,
    );
  if (lines.length === 0) return { applied: false, cursor: effect.from };
  // One command per distinct list item (the first covered line represents it).
  const seen = new Set<number>();
  const items: Array<{ lineIndex: number; itemFrom: number }> = [];
  for (const line of [...lines].sort((a, b) => a.from - b.from)) {
    const item = listItemAncestor(doc, line.from);
    if (!item || seen.has(item.from)) continue;
    seen.add(item.from);
    items.push({ lineIndex: line.index, itemFrom: item.from });
  }
  // Apply top-down (like repeated Tab/Shift+Tab). After each command the
  // paragraph line order is unchanged, so re-locate the next target by its
  // stable buffer line index instead of stale document coordinates.
  items.sort((a, b) => a.itemFrom - b.itemFrom);
  let applied = false;
  for (const target of items) {
    const current = buildVimBuffer(tr.doc, {
      cursor: 0,
      selection: { from: 0, to: 0, anchor: 0, head: 0, empty: true },
      editable: true,
      codeIndent: buffer.codeIndent,
    });
    const line = current.lines[target.lineIndex];
    if (!line) continue;
    const item = listItemAncestor(tr.doc, line.from);
    if (!item) continue;
    const selection = textSelectionAt(tr.doc, line.from);
    const facade = {
      doc: tr.doc,
      selection,
      schema: tr.doc.type.schema,
      tr,
    } as unknown as EditorState;
    const itemType = item.node.type;
    const command =
      effect.op === ">" ? sinkListItem(itemType) : liftListItem(itemType);
    let dispatched = false;
    const handled = command(facade, (dispatchedTr) => {
      if (dispatchedTr === tr) dispatched = true;
    });
    if (handled && dispatched) applied = true;
  }
  return { applied, cursor: effect.from };
}

function blockOpGroupMinFrom(
  buffer: VimBuffer,
  lineIndexes: number[],
): number {
  let min = Number.POSITIVE_INFINITY;
  for (const index of lineIndexes) {
    const line = buffer.lines[index];
    if (line && line.from < min) min = line.from;
  }
  return Number.isFinite(min) ? min : 0;
}

function applyBlockOpToTransaction(
  tr: Transaction,
  buffer: VimBuffer,
  effect: Extract<VimEffect, { kind: "blockOp" }>,
  prefs: EditorPrefs,
  doc: ProseNode,
): { applied: boolean; cursor: number } {
  // Partition the covered lines by block type (PRD §5.2/§5.3):
  // code lines indent by codeBlockIndent; list items sink/lift; remaining
  // quote/paragraph blocks toggle/remove blockquotes. Atoms/cells are skipped.
  const codeIndexes: number[] = [];
  const listIndexes: number[] = [];
  const quoteIndexes: number[] = [];
  for (const index of effect.lineIndexes) {
    const line = buffer.lines[index];
    if (!line || line.kind === "atom" || line.kind === "table_cell") continue;
    if (line.kind === "code_line") codeIndexes.push(index);
    else if (line.inListItem) listIndexes.push(index);
    else quoteIndexes.push(index);
  }
  const groups: Array<{ minFrom: number; run: () => { applied: boolean; cursor: number } }> = [];
  if (codeIndexes.length > 0) {
    groups.push({
      minFrom: blockOpGroupMinFrom(buffer, codeIndexes),
      run: () =>
        applyCodeOp(tr, buffer, { ...effect, lineIndexes: codeIndexes }, prefs),
    });
  }
  if (listIndexes.length > 0) {
    groups.push({
      minFrom: blockOpGroupMinFrom(buffer, listIndexes),
      run: () => applyListOp(tr, buffer, { ...effect, lineIndexes: listIndexes }, doc),
    });
  }
  if (quoteIndexes.length > 0) {
    groups.push({
      minFrom: blockOpGroupMinFrom(buffer, quoteIndexes),
      run: () => applyQuoteOp(tr, buffer, { ...effect, lineIndexes: quoteIndexes }, doc),
    });
  }
  // Apply bottom-up by document position so the original coordinates of the
  // remaining (earlier) groups stay valid in the shared transaction.
  groups.sort((a, b) => b.minFrom - a.minFrom);
  let applied = false;
  for (const group of groups) {
    const result = group.run();
    if (result.applied) applied = true;
  }
  if (!applied) return { applied: false, cursor: effect.from };
  // Unified §5.3 landing spot: first operable block in the coverage, at its
  // first non-blank character.
  const firstIndex = effect.lineIndexes.find((index) => {
    const line = buffer.lines[index];
    return Boolean(
      line &&
        line.kind !== "atom" &&
        line.kind !== "table_cell" &&
        !line.table,
    );
  });
  if (firstIndex === undefined) return { applied: true, cursor: effect.from };
  const rebuilt = buildVimBuffer(tr.doc, {
    cursor: 0,
    selection: { from: 0, to: 0, anchor: 0, head: 0, empty: true },
    editable: true,
    codeIndent: prefs.codeBlockIndent,
  });
  const firstLine = rebuilt.lines[firstIndex];
  if (!firstLine) return { applied: true, cursor: effect.from };
  return { applied: true, cursor: firstNonBlank(firstLine) };
}

interface DispatchResult {
  lastSearchQuery?: string;
  hint?: string;
  undoCount?: number;
  redoCount?: number;
}

function dispatchVimEffects(
  view: EditorView,
  nextState: VimState,
  effects: VimEffect[],
  prefs: EditorPrefs,
  options: VimModeOptions,
  prevSearchQuery: string,
): DispatchResult {
  const tr = view.state.tr;
  const originalDoc = view.state.doc;
  const buffer = buildVimBuffer(view.state.doc, {
    cursor: view.state.selection.head,
    selection: {
      from: view.state.selection.from,
      to: view.state.selection.to,
      anchor: view.state.selection.anchor,
      head: view.state.selection.head,
      empty: view.state.selection.empty,
    },
    editable: view.editable,
    codeIndent: prefs.codeBlockIndent,
  });
  const schema = view.state.schema;
  let docChanged = false;
  let selectionApplied = false;
  let lastSearchQuery = prevSearchQuery;
  let hint: string | undefined;
  let undoCount = 0;
  let redoCount = 0;
  let finalCursor: number | null = null;
  let stateOverride: VimState = nextState;

  const setSelection = (sel: TextSelection) => {
    tr.setSelection(sel);
    selectionApplied = true;
  };

  for (const effect of effects) {
    switch (effect.kind) {
      case "moveTo": {
        setSelection(textSelectionAt(tr.doc, effect.pos));
        finalCursor = effect.pos;
        break;
      }
      case "exitVisual": {
        setSelection(textSelectionAt(tr.doc, effect.pos));
        finalCursor = effect.pos;
        break;
      }
      case "visualSelect":
      case "enterVisual": {
        if (effect.kind === "enterVisual") {
          options.getBlockSelection?.()?.clear();
        }
        const linewise =
          effect.kind === "enterVisual"
            ? effect.linewise
            : effect.linewise;
        const anchor = effect.kind === "enterVisual" ? effect.anchor : effect.anchor;
        const head = effect.kind === "enterVisual" ? effect.head : effect.head;
        if (linewise) {
          const aIdx = lineIndexAtPosition(buffer.lines, anchor);
          const hIdx = lineIndexAtPosition(buffer.lines, head);
          const lo = Math.max(0, Math.min(aIdx, hIdx));
          const hi = Math.max(lo, Math.max(aIdx, hIdx));
          const first = buffer.lines[lo];
          const last = buffer.lines[hi] ?? first;
          if (first && last) {
            setSelection(
              textSelectionBetween(tr.doc, first.from, Math.max(first.from, last.to)),
            );
          }
        } else {
          const lo = Math.min(anchor, head);
          const hi = Math.max(anchor, head);
          const line = lineAt(buffer.lines, hi);
          if (line.kind === "atom") {
            setSelection(textSelectionAt(tr.doc, line.from));
          } else {
            const end =
              hi >= line.to
                ? line.to
                : Math.min(line.to, hi + 1);
            if (anchor <= head) {
              setSelection(textSelectionBetween(tr.doc, lo, Math.max(lo, end)));
            } else {
              setSelection(textSelectionBetween(tr.doc, Math.max(lo, end), lo));
            }
          }
        }
        break;
      }
      case "enterInsert": {
        setSelection(textSelectionAt(tr.doc, effect.pos));
        finalCursor = effect.pos;
        break;
      }
      case "deleteRange": {
        if (effect.to <= effect.from) {
          setSelection(textSelectionAt(tr.doc, effect.cursor));
          finalCursor = effect.cursor;
          break;
        }
        const covered = buffer.lines.filter(
          (l) =>
            l.kind !== "atom" &&
            l.textblockFrom >= effect.from - 1 &&
            l.textblockTo <= effect.to + 1,
        );
        const wholeDoc =
          effect.linewise &&
          effect.from <= (buffer.lines[0]?.blockFrom ?? 0) &&
          effect.to >= originalDoc.content.size;
        if (wholeDoc) {
          const paragraph = schema.nodes.paragraph.create();
          tr.replaceWith(0, tr.doc.content.size, paragraph);
          docChanged = true;
          setSelection(textSelectionAt(tr.doc, 1));
          finalCursor = 1;
          break;
        }
        const isC = effect.enterInsert && effect.linewise;
        if (isC) {
          // cv/cc clears text inside the block(s) without deleting the first
          // paragraph node; extra blocks are removed.
          if (covered.length > 1) {
            const first = covered[0];
            const last = covered[covered.length - 1];
            tr.delete(first.from, last.textblockTo);
          } else {
            const line = covered[0] ?? lineAt(buffer.lines, effect.from);
            tr.delete(line.from, line.to);
          }
          docChanged = true;
          const target = covered[0]?.from ?? effect.cursor;
          const mapped = clampDocPos(tr.doc, target);
          setSelection(textSelectionAt(tr.doc, mapped));
          finalCursor = mapped;
          break;
        }
        tr.delete(effect.from, effect.to);
        docChanged = true;
        let mapped = selectionPosAfterDelete(tr, effect.cursor, effect.from);
        mapped = clampDocPos(tr.doc, mapped);
        setSelection(textSelectionAt(tr.doc, mapped));
        finalCursor = mapped;
        break;
      }
      case "replaceRange": {
        if (effect.linewise) {
          const firstIdx = lineIndexAtPosition(buffer.lines, effect.from);
          const lastIdx = lineIndexAtPosition(
            buffer.lines,
            Math.max(effect.from, effect.to - 1),
          );
          const first = buffer.lines[firstIdx];
          const last = buffer.lines[lastIdx] ?? first;
          if (first && last) {
            if (firstIdx === lastIdx) {
              tr.insertText(effect.text, first.from, Math.min(effect.to, first.to));
            } else {
              tr.delete(first.from, last.textblockTo);
              if (effect.text.length > 0) {
                const paragraph = schema.nodes.paragraph.create(
                  null,
                  schema.text(effect.text),
                );
                tr.insert(first.textblockFrom, paragraph);
              }
            }
            docChanged = true;
          }
        } else if (effect.to > effect.from) {
          tr.insertText(effect.text, effect.from, effect.to);
          docChanged = true;
        } else if (effect.text.length > 0) {
          tr.insertText(effect.text, effect.from);
          docChanged = true;
        }
        const mapped = clampDocPos(tr.doc, effect.cursor);
        setSelection(textSelectionAt(tr.doc, mapped));
        finalCursor = mapped;
        break;
      }
      case "blockOp": {
        const result = applyBlockOpToTransaction(
          tr,
          buffer,
          effect,
          prefs,
          originalDoc,
        );
        if (result.applied) {
          docChanged = true;
          const mapped = clampDocPos(tr.doc, result.cursor);
          setSelection(textSelectionAt(tr.doc, mapped));
          finalCursor = mapped;
        } else if (!hint) {
          hint = "当前块不支持该命令";
        }
        break;
      }
      case "joinLines": {
        const start = effect.lineIndex;
        const count = Math.min(effect.count, buffer.lines.length - start);
        if (count > 1) {
          for (let i = start + count - 2; i >= start; i -= 1) {
            const cur = buffer.lines[i];
            const next = buffer.lines[i + 1];
            if (!cur || !next || next.kind === "atom" || next.table) continue;
            tr.delete(cur.to, next.from);
            docChanged = true;
            if (
              effect.separator &&
              cur.text.length > 0 &&
              next.text.length > 0
            ) {
              tr.insertText(effect.separator, cur.to);
            }
          }
          const first = buffer.lines[start];
          if (first) {
            const mapped = clampDocPos(tr.doc, tr.mapping.map(first.from, -1));
            setSelection(textSelectionAt(tr.doc, mapped));
            finalCursor = mapped;
          }
        }
        break;
      }
      case "openLine": {
        const line = buffer.lines[effect.lineIndex];
        if (!line) break;
        let cursor = line.from;
        if (line.kind === "atom") {
          const paragraph = schema.nodes.paragraph.create();
          const insertPos =
            effect.direction === "below" ? line.blockTo : line.blockFrom;
          tr.insert(insertPos, paragraph);
          cursor = insertPos + 1;
          docChanged = true;
        } else if (line.kind === "code_line") {
          if (effect.direction === "below") {
            const insertion = "\n".repeat(Math.max(1, effect.count));
            tr.insertText(insertion, line.to);
            cursor = line.to + insertion.length;
          } else {
            const insertion = "\n".repeat(Math.max(1, effect.count));
            tr.insertText(insertion, line.from);
            cursor = line.from + Math.max(0, insertion.length - 1);
          }
          docChanged = true;
        } else if (line.inListItem) {
          const item = listItemAncestor(originalDoc, line.from);
          if (item) {
            const $pos = originalDoc.resolve(clampDocPos(originalDoc, line.from));
            const parentDepth = item.depth - 1;
            const listNode = $pos.node(parentDepth);
            const itemNode = originalDoc.nodeAt(item.from);
            const itemType = itemNode?.type ?? schema.nodes.listItem;
            const nodes = [];
            const repeats = Math.max(1, effect.count);
            for (let i = 0; i < repeats; i += 1) {
              nodes.push(
                itemType.create(
                  itemNode?.attrs ?? null,
                  schema.nodes.paragraph.create(),
                ),
              );
            }
            const insertPos =
              effect.direction === "below" ? item.to : item.from;
            tr.insert(insertPos, nodes);
            docChanged = true;
            cursor = insertPos + 1 + 1;
            void listNode;
          }
        } else {
          const insertPos =
            effect.direction === "below"
              ? line.inBlockquote && !line.inListItem
                ? line.textblockTo
                : line.blockTo
              : line.inBlockquote && !line.inListItem
                ? line.textblockFrom
                : line.blockFrom;
          const nodes = [];
          const repeats = Math.max(1, effect.count);
          for (let i = 0; i < repeats; i += 1) {
            nodes.push(schema.nodes.paragraph.create());
          }
          const before = tr.doc.childCount;
          const parentNode = originalDoc.resolve(insertPos);
          void parentNode;
          tr.insert(insertPos, nodes);
          docChanged = tr.doc.childCount !== before || true;
          cursor = insertPos + 1;
        }
        selectionApplied = true;
        finalCursor = cursor;
        stateOverride = {
          ...nextState,
          insertSession: nextState.insertSession
            ? { ...nextState.insertSession, startPos: cursor }
            : nextState.insertSession,
        };
        setSelection(textSelectionAt(tr.doc, cursor));
        break;
      }
      case "insertLines": {
        const line = buffer.lines[effect.lineIndex];
        if (!line) break;
        const text = effect.lines.join("\n");
        for (let i = 0; i < Math.max(1, effect.count); i += 1) {
          if (line.kind === "code_line") {
            if (effect.direction === "below") {
              tr.insertText(`\n${text}`, line.to);
            } else {
              tr.insertText(`${text}\n`, line.from);
            }
          } else {
            const insertPos =
              effect.direction === "below" ? line.blockTo : line.blockFrom;
            const nodes = effect.lines.map((segment) =>
              schema.nodes.paragraph.create(
                null,
                segment ? schema.text(segment) : null,
              ),
            );
            tr.insert(insertPos, nodes);
            setSelection(textSelectionAt(tr.doc, insertPos + 1));
            finalCursor = insertPos + 1;
          }
          docChanged = true;
        }
        break;
      }
      case "paste": {
        const line = buffer.lines[effect.lineIndex];
        if (!line) break;
        if (line.table || line.kind === "atom") {
          hint = "当前块不支持该命令";
          break;
        }
        const repeated = Array.from({ length: Math.max(1, effect.count) }, () => effect.text).join(effect.linewise ? "\n" : "");
        if (effect.linewise) {
          const segments = repeated.split("\n");
          if (line.kind === "code_line") {
            const text = segments.join("\n");
            if (effect.before) {
              const insertion = `${text}\n`;
              tr.insertText(insertion, line.from);
              setSelection(textSelectionAt(tr.doc, line.from));
              finalCursor = line.from;
            } else {
              const insertion = `\n${text}`;
              tr.insertText(insertion, line.to);
              setSelection(textSelectionAt(tr.doc, line.to + 1));
              finalCursor = line.to + 1;
            }
            docChanged = true;
          } else {
            const insertPos =
              effect.before
                ? line.inBlockquote && !line.inListItem
                  ? line.textblockFrom
                  : line.blockFrom
                : line.inBlockquote && !line.inListItem
                  ? line.textblockTo
                  : line.blockTo;
            const nodes = segments.map((segment) =>
              schema.nodes.paragraph.create(
                null,
                segment ? schema.text(segment) : null,
              ),
            );
            tr.insert(insertPos, nodes);
            docChanged = true;
            const cursor = insertPos + 1;
            setSelection(textSelectionAt(tr.doc, cursor));
            finalCursor = cursor;
          }
        } else {
          const text = effect.text.repeat(Math.max(1, effect.count));
          const insertPos = effect.before
            ? effect.cursor
            : line.to <= line.from
              ? line.from
              : Math.min(line.to, effect.cursor + 1);
          tr.insertText(text, insertPos);
          docChanged = true;
          const cursor = effect.before
            ? insertPos
            : clampNormalPosition(
                lineAt(buffer.lines, insertPos),
                insertPos + Math.max(0, text.length - 1),
              );
          const mapped = clampDocPos(tr.doc, tr.mapping.map(cursor, 1));
          setSelection(textSelectionAt(tr.doc, mapped));
          finalCursor = mapped;
        }
        break;
      }
      case "repeatInsertText": {
        const combined = Array.from(
          { length: Math.max(1, effect.count) },
          () => effect.text,
        ).join("");
        if (combined.length === 0) break;
        const lineIndex =
          buffer.lines.length > 0
            ? effect.lineIndex >= 0 && effect.lineIndex < buffer.lines.length
              ? effect.lineIndex
              : lineIndexAtPosition(buffer.lines, buffer.cursor)
            : -1;
        const line = lineIndex >= 0 ? buffer.lines[lineIndex] : undefined;
        if (!line || line.kind === "atom" || line.table) {
          hint = "当前块不支持该命令";
          break;
        }
        if (!combined.includes("\n")) {
          const pos = clampNormalPosition(line, line.from === line.to ? line.from : effect.lineIndex >= 0 ? line.from : buffer.cursor);
          // Replay at the current cursor position, not the line start.
          const at = clampDocPos(originalDoc, view.state.selection.head);
          tr.insertText(combined, at);
          docChanged = true;
          const cursor = clampDocPos(tr.doc, at + combined.length - 1);
          setSelection(textSelectionAt(tr.doc, cursor));
          finalCursor = cursor;
          void pos;
        } else {
          const parts = combined.split("\n");
          const at = clampDocPos(originalDoc, view.state.selection.head);
          tr.insertText(parts[0], at);
          // The first-line insertion may sit before the original block end, so
          // map the target position into the current document coordinates.
          const insertAfter = tr.mapping.map(
            line.inBlockquote && !line.inListItem
              ? line.textblockTo
              : line.blockTo,
            1,
          );
          const nodes = parts.slice(1).map((segment) =>
            schema.nodes.paragraph.create(
              null,
              segment ? schema.text(segment) : null,
            ),
          );
          if (nodes.length > 0) tr.insert(insertAfter, nodes);
          docChanged = true;
          const lastText = parts[parts.length - 1];
          let cursor: number;
          if (nodes.length > 0) {
            // Last inserted paragraph starts after every earlier inserted
            // paragraph; its content begins one position further.
            const lastBlockStart =
              insertAfter +
              1 +
              nodes
                .slice(0, -1)
                .reduce((sum, node) => sum + node.nodeSize, 0);
            cursor = clampDocPos(
              tr.doc,
              lastBlockStart + (lastText.length > 0 ? lastText.length - 1 : 0),
            );
          } else {
            cursor = clampDocPos(tr.doc, at + parts[0].length - 1);
          }
          setSelection(textSelectionAt(tr.doc, cursor));
          finalCursor = cursor;
        }
        break;
      }
      case "undo":
        undoCount += Math.max(1, effect.count);
        break;
      case "redo":
        redoCount += Math.max(1, effect.count);
        break;
      case "hint":
        hint = effect.message;
        break;
      case "inlineHint":
        hint = effect.message;
        break;
      case "openFind":
        options.findActions?.openFind();
        break;
      case "searchStep": {
        const current = options.findActions?.getQuery?.().trim() ?? "";
        if (current) lastSearchQuery = current;
        if (!current && lastSearchQuery) {
          options.findActions?.setQuery?.(lastSearchQuery);
        }
        if (current || lastSearchQuery) {
          options.findActions?.stepFind(effect.delta);
        } else if (!lastSearchQuery) {
          hint = "没有查找内容";
        }
        break;
      }
      case "yank":
      case "findChar":
      case "findRepeat":
      case "clearPending":
      case "passThrough":
      case "noop":
      case "repeat":
      case "insertText":
      case "backspace":
      case "deleteForward":
        break;
    }
  }

  if (hint) showVimHint(hint);
  if (docChanged) closeHistory(tr);
  if (effects.some((e) => e.kind === "undo")) {
    // Undo is handled by the history command below.
  }
  const hasMetaUpdate = effects.length > 0 || undoCount > 0 || redoCount > 0;
  if (docChanged || selectionApplied) {
    if (tr.selection instanceof TextSelection && finalCursor === null && selectionApplied) {
      // selection already set
    }
    view.dispatch(tr.setMeta(vimModePluginKey, {
      vim: stateOverride,
      lastSearchQuery,
    }));
  } else if (hasMetaUpdate && undoCount === 0 && redoCount === 0) {
    view.dispatch(
      view.state.tr.setMeta(vimModePluginKey, {
        vim: stateOverride,
        lastSearchQuery,
      }),
    );
  } else if (undoCount > 0 || redoCount > 0) {
    // Persist Normal mode before the history command dispatches its own tr.
    view.dispatch(
      view.state.tr.setMeta(vimModePluginKey, {
        vim: stateOverride,
        lastSearchQuery,
      }),
    );
    if (undoCount > 0) {
      for (let i = 0; i < undoCount; i += 1) {
        const ok = pmUndo(view.state, (historyTr) =>
          view.dispatch(
            historyTr.setMeta(vimModePluginKey, { lastSearchQuery }),
          ),
        );
        if (!ok) {
          if (i === 0) showVimHint("没有可撤销的操作");
          break;
        }
      }
    }
    if (redoCount > 0) {
      for (let i = 0; i < redoCount; i += 1) {
        const ok = pmRedo(view.state, (historyTr) =>
          view.dispatch(
            historyTr.setMeta(vimModePluginKey, { lastSearchQuery }),
          ),
        );
        if (!ok) {
          if (i === 0) showVimHint("没有可重做的操作");
          break;
        }
      }
    }
  } else if (hasMetaUpdate) {
    view.dispatch(
      view.state.tr.setMeta(vimModePluginKey, {
        vim: stateOverride,
        lastSearchQuery,
      }),
    );
  }
  return { lastSearchQuery, hint, undoCount, redoCount };
}

export interface VimKeyHandlerContext {
  options: VimModeOptions;
  getPluginState: (view: EditorView) => VimPluginState | undefined;
}

/**
 * Shared keydown entry. Returns true when Vim consumed the key. Modifier
 * shortcuts, IME composition, read-only views and a disabled preference all
 * return false so the host editor handles them unchanged.
 */
export function handleVimKeyDown(
  view: EditorView,
  event: KeyboardEvent,
  ctx: VimKeyHandlerContext,
): boolean {
  const prefs = ctx.options.getPrefs();
  if (!prefs.vimMode) return false;
  if (!view.editable) return false;
  if (event.isComposing || event.keyCode === 229) return false;
  if (isKeyRecording()) return false;

  const state = ctx.getPluginState(view);
  if (!state) return false;
  const current = state.vim;

  // Real keyboards emit a standalone Shift keydown before the shifted
  // character keydown. Leave it untouched so pending operators/counts survive
  // and no unknown-command hint is shown.
  if (isModifierOnlyKey(event.key)) return false;

  if (event.defaultPrevented) {
    const cleared = clearTransientState(current);
    if (cleared !== current) {
      view.dispatch(
        view.state.tr.setMeta(vimModePluginKey, {
          vim: cleared,
        }),
      );
    }
    return false;
  }

  if (current.mode === "insert" && event.key !== "Escape") {
    return false;
  }

  const key = normalizeVimKey(event);
  if (
    current.mode !== "insert" &&
    (key.ctrl || key.meta) &&
    !isVimRedoChord(key)
  ) {
    return false;
  }
  if (current.mode !== "insert" && key.alt && !isVimRedoChord(key)) {
    return false;
  }

  const buffer = currentBuffer(view, current, prefs);
  const reduced = reduceVimKey(current, key, buffer);
  const significant = reduced.effects.some(
    (effect) => effect.kind !== "passThrough",
  );
  if (!significant) return false;

  // If the input was consumed by Vim, block the host default.
  event.preventDefault();
  dispatchVimEffects(
    view,
    reduced.state,
    reduced.effects,
    prefs,
    ctx.options,
    state.lastSearchQuery,
  );
  return true;
}

function pluginStateOf(view: EditorView): VimPluginState | undefined {
  return vimModePluginKey.getState(view.state);
}

class VimModePluginView {
  private readonly editorId: string;
  private unsubscribePrefs: (() => void) | null = null;
  private lastEnabled: boolean;
  private scheduledReset = false;
  private documentListenerRegistered = false;
  private readonly onFocusIn = () => {
    const query = this.options.findActions?.getQuery?.().trim() ?? "";
    const state = pluginStateOf(this.view);
    if (query && state && state.lastSearchQuery !== query) {
      this.view.dispatch(
        this.view.state.tr.setMeta(vimModePluginKey, {
          lastSearchQuery: query,
        }),
      );
    }
    this.syncDom();
  };
  private readonly onFocusOut = (event: FocusEvent) => {
    const related = event.relatedTarget as Node | null;
    if (related && this.view.dom.contains(related)) return;
    clearVimModeStatus(this.editorId);
    this.clearTransient();
  };
  private readonly onMouseDown = () => {
    this.clearTransient();
  };
  private readonly onKeyDownCapture = (event: KeyboardEvent) => {
    if (!event.defaultPrevented) return;
    if (!this.options.getPrefs().vimMode) return;
    this.clearTransient();
  };
  private readonly onDocumentKeyDownCapture = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    if (!this.options.getPrefs().vimMode) return;
    const query = this.options.findActions?.getQuery?.().trim() ?? "";
    if (!query) return;
    const state = pluginStateOf(this.view);
    if (!state || state.lastSearchQuery === query) return;
    this.view.dispatch(
      this.view.state.tr.setMeta(vimModePluginKey, {
        lastSearchQuery: query,
      }),
    );
  };

  constructor(
    private readonly view: EditorView,
    private readonly options: VimModeOptions,
  ) {
    this.editorId =
      options.editorId ?? `vim-editor-${++fallbackEditorSequence}`;
    this.lastEnabled = options.getPrefs().vimMode;
    this.unsubscribePrefs =
      options.subscribePrefs?.((prefs) => this.onPrefsChanged(prefs)) ?? null;
    view.dom.addEventListener("focusin", this.onFocusIn);
    view.dom.addEventListener("focusout", this.onFocusOut as EventListener);
    view.dom.addEventListener("mousedown", this.onMouseDown);
    view.dom.addEventListener("keydown", this.onKeyDownCapture, true);
    this.setDocumentListener(this.lastEnabled);
    this.syncDom();
  }

  /** B-18: only register the document-level capture listener while enabled. */
  private setDocumentListener(enabled: boolean): void {
    if (enabled === this.documentListenerRegistered) return;
    this.documentListenerRegistered = enabled;
    if (enabled) {
      document.addEventListener("keydown", this.onDocumentKeyDownCapture, true);
    } else {
      document.removeEventListener("keydown", this.onDocumentKeyDownCapture, true);
    }
  }

  private onPrefsChanged(prefs: EditorPrefs): void {
    const enabled = prefs.vimMode;
    if (enabled === this.lastEnabled) return;
    this.lastEnabled = enabled;
    this.setDocumentListener(enabled);
    const next = createInitialVimState("normal");
    const state = pluginStateOf(this.view);
    if (state) {
      this.view.dispatch(
        this.view.state.tr.setMeta(vimModePluginKey, {
          vim: next,
          lastSearchQuery: enabled ? state.lastSearchQuery : "",
        }),
      );
    }
    if (!enabled) {
      delete this.view.dom.dataset.vimMode;
      clearVimModeStatus(this.editorId);
    } else {
      this.syncDom();
    }
  }

  private clearTransient(): void {
    const state = pluginStateOf(this.view);
    if (!state) return;
    if (!this.options.getPrefs().vimMode) return;
    const cleared = clearTransientState(state.vim);
    if (cleared === state.vim) return;
    this.view.dispatch(
      this.view.state.tr.setMeta(vimModePluginKey, { vim: cleared }),
    );
  }

  private scheduleResetIfVisual(): void {
    if (this.scheduledReset) return;
    this.scheduledReset = true;
    queueMicrotask(() => {
      this.scheduledReset = false;
      if (this.view.isDestroyed) return;
      const state = pluginStateOf(this.view);
      if (!state) return;
      if (
        state.vim.mode === "visual" ||
        state.vim.mode === "visual-line"
      ) {
        this.view.dispatch(
          this.view.state.tr.setMeta(vimModePluginKey, {
            vim: {
              ...state.vim,
              mode: "normal",
              visualAnchor: null,
              pending: null,
              prefix: null,
              count: "",
            },
          }),
        );
      }
    });
  }

  syncDom(): void {
    if (this.view.isDestroyed) return;
    const enabled = this.options.getPrefs().vimMode && this.view.editable;
    const state = pluginStateOf(this.view)?.vim;
    if (!enabled || !state) {
      delete this.view.dom.dataset.vimMode;
      clearVimModeStatus(this.editorId);
      if (!enabled && this.view.editable) {
        const blockSel = this.options.getBlockSelection?.();
        if (blockSel?.activeRef.current) return;
      }
      return;
    }
    if (this.view.dom.dataset.vimMode !== state.mode) {
      this.view.dom.dataset.vimMode = state.mode;
    }
    const blockSel = this.options.getBlockSelection?.();
    if (blockSel?.activeRef.current && state.mode !== "normal") {
      this.scheduleResetIfVisual();
      return;
    }
    // B-17 / §6.3: only the focused pane publishes to the global badge.
    if (this.view.hasFocus()) {
      setVimModeStatus(this.editorId, state.mode);
    }
  }

  update(view: EditorView): void {
    if (view !== this.view) return;
    this.syncDom();
  }

  destroy(): void {
    this.unsubscribePrefs?.();
    this.unsubscribePrefs = null;
    this.view.dom.removeEventListener("focusin", this.onFocusIn);
    this.view.dom.removeEventListener("focusout", this.onFocusOut as EventListener);
    this.view.dom.removeEventListener("mousedown", this.onMouseDown);
    this.view.dom.removeEventListener("keydown", this.onKeyDownCapture, true);
    this.setDocumentListener(false);
    delete this.view.dom.dataset.vimMode;
    clearVimModeStatus(this.editorId);
  }
}

export const VimMode = Extension.create<VimModeOptions>({
  name: "notevaVimMode",

  addOptions() {
    return {
      getPrefs: () => DEFAULT_EDITOR_PREFS as EditorPrefs,
    };
  },

  addProseMirrorPlugins() {
    const options = this.options;
    const plugin = new Plugin<VimPluginState>({
      key: vimModePluginKey,
      state: {
        init: () => ({
          vim: createInitialVimState("normal"),
          lastSearchQuery: "",
          autoInsertEnd: null,
        }),
        apply(tr, prev) {
          let next = prev;
          const meta = tr.getMeta(vimModePluginKey) as
            | Partial<VimPluginState>
            | undefined;
          if (meta) {
            next = { ...prev, ...meta };
          }
          if (tr.docChanged && !meta) {
            if (options.getPrefs().vimMode) {
              const vim = next.vim;
              if (vim.mode === "insert") {
                if (vim.insertSession) {
                  const analysis = analyzeInsertTransaction(tr, vim.insertSession);
                  if (
                    analysis.inserted ||
                    analysis.deleted > 0 ||
                    analysis.crossesStart
                  ) {
                    next = {
                      ...next,
                      vim: recordInsertText(
                        vim,
                        analysis.inserted,
                        analysis.deleted,
                        {
                          crossesStart: analysis.crossesStart,
                          edits: analysis.edits,
                        },
                      ),
                    };
                  }
                }
              } else {
                const analysis = analyzeInsertTransaction(tr, {
                  startPos: tr.selection.from,
                  text: "",
                });
                const hasTextChange =
                  analysis.inserted.length > 0 || analysis.deleted > 0;
                // B-11: only a real IME composition commit (ProseMirror's
                // composition transaction meta) while Normal/Visual switches
                // to Insert with the cursor after the committed text.
                // Paste/drop/cut, native undo/redo, toolbar commands and
                // preventUpdate replacements have no composition meta and
                // stay on B-23 rule 2 (clear pending, Visual exits to Normal,
                // keep the operation's selection).
                const isCompositionCommit = Boolean(tr.getMeta("composition"));
                if (hasTextChange && isCompositionCommit) {
                  const cleared = clearTransientState(vim);
                  const commitEnd = clampDocPos(
                    tr.doc,
                    Math.max(tr.selection.from, analysis.insertEnd ?? 0),
                  );
                  next = {
                    ...next,
                    autoInsertEnd: commitEnd,
                    vim: {
                      ...cleared,
                      mode: "insert",
                      pending: null,
                      prefix: null,
                      count: "",
                      visualAnchor: null,
                      hint: null,
                      insertSession: {
                        text: "",
                        count: 1,
                        entry: vim.insertSession?.entry ?? "i",
                        startPos: commitEnd,
                      },
                    },
                  };
                } else {
                  const cleared = clearTransientState(vim);
                  const visual =
                    cleared.mode === "visual" ||
                    cleared.mode === "visual-line";
                  next = {
                    ...next,
                    vim: {
                      ...cleared,
                      mode: visual ? "normal" : cleared.mode,
                      visualAnchor: visual ? null : cleared.visualAnchor,
                    },
                  };
                }
              }
            }
          }
          return next;
        },
      },
      appendTransaction(_trs, _oldState, newState) {
        // B-11: the auto-switch marks the position after the committed text;
        // make sure the selection lands there even if the foreign transaction
        // did not map its selection to the insertion end.
        const state = vimModePluginKey.getState(newState);
        const target = state?.autoInsertEnd;
        if (target === null || target === undefined) return null;
        const clamped = clampDocPos(newState.doc, target);
        const clear = newState.tr.setMeta(vimModePluginKey, {
          autoInsertEnd: null,
        });
        if (!newState.selection.empty || newState.selection.from !== clamped) {
          return clear.setSelection(textSelectionAt(newState.doc, clamped));
        }
        return clear;
      },
      view(editorView) {
        return new VimModePluginView(editorView, options);
      },
      props: {
        handleKeyDown(view, event) {
          return handleVimKeyDown(view, event, {
            options,
            getPluginState: pluginStateOf,
          });
        },
      },
    });
    return [plugin];
  },
});

export function getVimState(view: EditorView): VimState | null {
  return vimModePluginKey.getState(view.state)?.vim ?? null;
}
