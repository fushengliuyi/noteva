import { Extension } from "@tiptap/core";
import type {
  Attrs,
  Mark,
  Node as PMNode,
  NodeType,
} from "@tiptap/pm/model";
import {
  Plugin,
  PluginKey,
  TextSelection,
  type EditorState,
  type PluginView,
  type Selection,
} from "@tiptap/pm/state";
import { canSplit, findWrapping, liftTarget } from "@tiptap/pm/transform";
import {
  Decoration,
  DecorationSet,
  type EditorView,
} from "@tiptap/pm/view";
import { DEFAULT_EDITOR_PREFS, type EditorPrefs } from "../../core/editorPrefs";
import { isKeyRecording } from "../../core/keyRecording";
import { formatSelectionCount } from "../../core/multiCursor";
import {
  MAX_MULTI_CURSORS,
  anchorsToRanges,
  collectLogicalLines,
  expandOccurrenceSelection,
  findAllOccurrences,
  logicalLineAt,
  normalizeAnchors,
  nextOccurrence,
  planBackspaceRanges,
  planBlockCommandTargets,
  planColumnRanges,
  planDeleteRanges,
  planEnterRanges,
  planInsertRanges,
  planPasteEdits,
  planToggleMarkTargets,
  normalizeClipboardText,
  layoutCopyText,
  splitLinesToCarets,
  type BlockCommand,
  type BlockInfo,
  type CursorAnchor,
  type DocRange,
  type MultiCursorPluginState,
  type TextBlock,
  type TextBlockKind,
  type TextDocument,
} from "../../core/multicursor/index";
import { clearMultiCursorStatus, setMultiCursorCount } from "../../core/multiCursorStatusStore";
import { pushToast } from "../../core/toastStore";

/* -------------------------------------------------------------------------- */
/*  Public options / plugin key                                               */
/* -------------------------------------------------------------------------- */

export interface MultiCursorOptions {
  getPrefs?: () => EditorPrefs;
  subscribePrefs?: (listener: (prefs: EditorPrefs) => void) => () => void;
  isComposingRef?: { current: boolean };
  editorId?: string;
  getEditable?: () => boolean;
}

interface ResolvedMultiCursorOptions {
  getPrefs: () => EditorPrefs;
  subscribePrefs?: (listener: (prefs: EditorPrefs) => void) => () => void;
  isComposingRef?: { current: boolean };
  editorId?: string;
  getEditable: () => boolean;
}

export const multiCursorKey = new PluginKey<MultiCursorPluginState>(
  "notevaMultiCursor",
);

const EMPTY_STATE: MultiCursorPluginState = { extras: [], goalColumnX: null };
const optionsByView = new WeakMap<EditorView, ResolvedMultiCursorOptions>();

function resolveOptions(options?: MultiCursorOptions): ResolvedMultiCursorOptions {
  return {
    getPrefs: options?.getPrefs ?? (() => DEFAULT_EDITOR_PREFS as EditorPrefs),
    subscribePrefs: options?.subscribePrefs,
    isComposingRef: options?.isComposingRef,
    editorId: options?.editorId,
    getEditable: options?.getEditable ?? (() => true),
  };
}

function viewOptions(view: EditorView): ResolvedMultiCursorOptions {
  return (
    optionsByView.get(view) ??
    resolveOptions({
      getPrefs: () => {
        try {
          return (view as unknown as { __mcPrefs?: () => EditorPrefs }).__mcPrefs?.() ?? (DEFAULT_EDITOR_PREFS as EditorPrefs);
        } catch {
          return DEFAULT_EDITOR_PREFS as EditorPrefs;
        }
      },
    })
  );
}

function isComposing(view: EditorView, opts: ResolvedMultiCursorOptions): boolean {
  return Boolean(view.composing || opts.isComposingRef?.current);
}

function isBaseLive(view: EditorView, opts: ResolvedMultiCursorOptions): boolean {
  return (
    view.editable &&
    opts.getEditable() &&
    !opts.getPrefs().vimMode &&
    !isComposing(view, opts)
  );
}

/** True while extras are present and multi-cursor input is allowed to act. */
function extrasOf(state: EditorState): readonly CursorAnchor[] {
  return getMultiCursorState(state).extras;
}

export function getMultiCursorState(state: EditorState): MultiCursorPluginState {
  try {
    return multiCursorKey.getState(state) ?? EMPTY_STATE;
  } catch {
    // Lightweight EditorState mocks in unit tests have no plugin config.
    return EMPTY_STATE;
  }
}

export function getMultiCursorExtras(view: EditorView): readonly CursorAnchor[] {
  return extrasOf(view.state);
}

export function hasMultiCursorExtras(view: EditorView): boolean {
  return extrasOf(view.state).length > 0;
}

/* -------------------------------------------------------------------------- */
/*  Toast throttling                                                          */
/* -------------------------------------------------------------------------- */

const TOAST_MESSAGES = {
  cap: "最多支持 200 个光标，已忽略超出部分。",
  noMore: "没有更多匹配项。",
  unsupportedBlock: "当前块不支持该格式。",
} as const;

const toastLastShown = new Map<string, number>();
const TOAST_THROTTLE_MS = 2000;

function notifyThrottled(message: string): void {
  const now = Date.now();
  const last = toastLastShown.get(message);
  if (last !== undefined && now - last < TOAST_THROTTLE_MS) return;
  toastLastShown.set(message, now);
  pushToast({ message, type: "info" });
}

export function resetMultiCursorToastThrottleForTests(): void {
  toastLastShown.clear();
}

/* -------------------------------------------------------------------------- */
/*  Position / DOM helpers                                                    */
/* -------------------------------------------------------------------------- */

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (max < min) return min;
  return Math.min(max, Math.max(min, value));
}

function rangeOfSelection(selection: { from: number; to: number }): DocRange {
  if (selection.from <= selection.to) {
    return { from: selection.from, to: selection.to };
  }
  return { from: selection.to, to: selection.from };
}

function validTextPos(doc: PMNode, pos: number): number {
  const max = Math.max(1, doc.content.size - 1);
  return clamp(pos, 1, max);
}

function isInlineAtom(node: PMNode): boolean {
  return node.isInline && !node.isText && node.type.name !== "hardBreak";
}

function inTable(doc: PMNode, pos: number): boolean {
  try {
    const $pos = doc.resolve(pos);
    for (let depth = $pos.depth; depth > 0; depth -= 1) {
      if ($pos.node(depth).type.name === "table") return true;
    }
    const nodeAt = doc.nodeAt(pos);
    if (nodeAt && nodeAt.type.name === "table") return true;
  } catch {
    // ignore
  }
  return false;
}

/** Whether a caret can be placed at `pos` for Alt+click / vertical arrows. */
export function isMultiCursorPlaceablePos(doc: PMNode, pos: number): boolean {
  if (!Number.isInteger(pos) || pos < 1 || pos > doc.content.size - 1) return false;
  try {
    const $pos = doc.resolve(pos);
    let depth = $pos.depth;
    while (depth > 0 && !$pos.node(depth).isTextblock) depth -= 1;
    if (depth === 0) return false;
    const nodeAt = doc.nodeAt(pos);
    if (nodeAt && isInlineAtom(nodeAt)) return false;
    return true;
  } catch {
    return false;
  }
}

const INTERACTIVE_TARGET_SELECTOR = [
  "input",
  "button",
  "select",
  "textarea",
  "img",
  "hr",
  ".noteva-codeblock-header",
  ".noteva-codeblock-lang",
  ".math-inline",
  ".math-block",
  ".raw-html-block",
  ".toc-block",
  ".note-embed",
  ".callout-header",
].join(", ");

function isInteractiveClickTarget(target: EventTarget | null): boolean {
  if (!target) return false;
  let el: Element | null = null;
  if (typeof Element !== "undefined" && target instanceof Element) {
    el = target;
  } else if (
    typeof target === "object" &&
    target !== null &&
    typeof (target as Element).closest === "function"
  ) {
    el = target as Element;
  }
  if (!el) return false;
  try {
    return Boolean(el.closest(INTERACTIVE_TARGET_SELECTOR));
  } catch {
    return false;
  }
}

/* -------------------------------------------------------------------------- */
/*  ProseMirror <-> core adapters                                             */
/* -------------------------------------------------------------------------- */

const ATOMIC_BLOCK_NAMES = new Set([
  "horizontalRule",
  "mathBlock",
  "rawHtmlBlock",
  "tocBlock",
  "noteEmbed",
  "image",
]);

function collectNode(
  node: PMNode,
  pos: number,
  chain: readonly string[],
  blocks: TextBlock[],
  blockInfos: BlockInfo[],
): void {
  const name = node.type.name;
  if (name === "table") {
    blockInfos.push({
      pos,
      size: node.nodeSize,
      from: pos + 1,
      to: pos + node.nodeSize - 1,
      type: "table",
    });
    node.forEach((row, rowOffset) => {
      const rowPos = pos + 1 + rowOffset;
      row.forEach((cell, cellOffset) => {
        const cellPos = rowPos + 1 + cellOffset;
        cell.forEach((child, childOffset) => {
          collectNode(
            child,
            cellPos + 1 + childOffset,
            [...chain, "table"],
            blocks,
            blockInfos,
          );
        });
      });
    });
    return;
  }
  if (name === "codeBlock") {
    blockInfos.push({
      pos,
      size: node.nodeSize,
      from: pos + 1,
      to: pos + node.nodeSize - 1,
      type: "codeBlock",
    });
    blocks.push({
      from: pos + 1,
      text: node.textContent,
      kind: "code",
    });
    return;
  }
  if (node.isTextblock) {
    const kind: TextBlockKind = chain.includes("table") ? "table" : "text";
    let text = "";
    node.forEach((child) => {
      if (child.isText) {
        text += child.text ?? "";
      } else if (child.type.name === "hardBreak") {
        text += "\n";
      } else {
        text += "\uFFFC".repeat(Math.max(1, child.nodeSize));
      }
    });
    blocks.push({ from: pos + 1, text, kind });
    const inTableChain = chain.includes("table");
    const isHeading = name === "heading";
    blockInfos.push({
      pos,
      size: node.nodeSize,
      from: pos + 1,
      to: pos + node.nodeSize - 1,
      type: inTableChain ? "table" : isHeading ? "heading" : "paragraph",
      headingLevel: isHeading && !inTableChain ? Number(node.attrs.level) : undefined,
      inBlockquote: chain.includes("blockquote"),
    });
    return;
  }
  if (node.isLeaf || node.isAtom || ATOMIC_BLOCK_NAMES.has(name)) {
    blockInfos.push({
      pos,
      size: node.nodeSize,
      from: pos + 1,
      to: pos + node.nodeSize - 1,
      type: "atomic",
    });
    return;
  }
  // Container block (blockquote, lists, task lists, callouts...).
  const childChain = name === "blockquote" ? [...chain, "blockquote"] : chain;
  node.forEach((child, offset) => {
    collectNode(child, pos + 1 + offset, childChain, blocks, blockInfos);
  });
}

/** Convert a ProseMirror document to the pure core's text model. */
export function buildTextDocument(doc: PMNode): TextDocument {
  const blocks: TextBlock[] = [];
  const infos: BlockInfo[] = [];
  doc.forEach((child, offset) => {
    collectNode(child, offset, [], blocks, infos);
  });
  blocks.sort((a, b) => a.from - b.from);
  return { blocks };
}

function buildBlockInfos(doc: PMNode): BlockInfo[] {
  const blocks: TextBlock[] = [];
  const infos: BlockInfo[] = [];
  doc.forEach((child, offset) => {
    collectNode(child, offset, [], blocks, infos);
  });
  infos.sort((a, b) => a.pos - b.pos);
  return infos;
}

/* -------------------------------------------------------------------------- */
/*  Decorations                                                               */
/* -------------------------------------------------------------------------- */

function buildDecorations(
  doc: PMNode,
  extras: readonly CursorAnchor[],
): DecorationSet | null {
  if (!extras.length || typeof document === "undefined") return null;
  const decorations: Decoration[] = [];
  for (const cursor of extras) {
    const from = Math.min(cursor.anchor, cursor.head);
    const to = Math.max(cursor.anchor, cursor.head);
    if (from < 0 || to > doc.content.size) continue;
    if (from === to) {
      decorations.push(
        Decoration.widget(
          from,
          () => {
            const span = document.createElement("span");
            span.className = "mc-caret";
            span.setAttribute("aria-hidden", "true");
            return span;
          },
          { key: `mc-caret-${from}`, side: -1, ignoreSelection: true },
        ),
      );
      continue;
    }
    doc.nodesBetween(from, to, (node, pos) => {
      if (node.isText) {
        const segFrom = Math.max(from, pos);
        const segTo = Math.min(to, pos + node.nodeSize);
        if (segTo > segFrom) {
          decorations.push(
            Decoration.inline(
              segFrom,
              segTo,
              { class: "mc-selection", "data-mc-extra": "1" },
              { inclusiveStart: false, inclusiveEnd: false },
            ),
          );
        }
        return false;
      }
      if (node.isInline && !node.isText && node.type.name !== "hardBreak") {
        const nFrom = Math.max(from, pos);
        const nTo = Math.min(to, pos + node.nodeSize);
        if (nTo > nFrom) {
          decorations.push(
            Decoration.node(nFrom, nTo, { class: "mc-node-selected" }),
          );
        }
        return false;
      }
      return true;
    });
  }
  return decorations.length ? DecorationSet.create(doc, decorations) : null;
}

/* -------------------------------------------------------------------------- */
/*  State helpers / selection-only transactions                               */
/* -------------------------------------------------------------------------- */

function equalAnchors(a: readonly CursorAnchor[], b: readonly CursorAnchor[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].anchor !== b[i].anchor || a[i].head !== b[i].head) return false;
  }
  return true;
}

interface ApplySelectionOptions {
  primary?: DocRange;
  goalColumnX?: number | null;
  force?: boolean;
}

interface ApplySelectionResult {
  overflow: boolean;
  changed: boolean;
}

/**
 * Dispatch a selection-only transaction that updates the primary selection,
 * the extra anchors and the goal column. Never records history and never
 * triggers document updates.
 */
function applySelectionOnly(
  view: EditorView,
  extras: readonly CursorAnchor[],
  options: ApplySelectionOptions = {},
): ApplySelectionResult {
  const state = view.state;
  const docSize = state.doc.content.size;
  let targetSelection: Selection | null = null;
  let mainRange: DocRange;

  if (options.primary) {
    const from = clamp(
      Math.min(options.primary.from, options.primary.to),
      Math.min(1, docSize),
      Math.max(1, docSize - 1),
    );
    const to = clamp(
      Math.max(options.primary.from, options.primary.to),
      Math.min(1, docSize),
      Math.max(1, docSize - 1),
    );
    const current = state.selection;
    const matchesCurrent =
      current.from === from &&
      current.to === to &&
      current.empty === (from === to);
    let candidate: Selection | null = null;
    if (!matchesCurrent) {
      try {
        candidate = TextSelection.create(state.doc, from, to);
      } catch {
        candidate = null;
      }
    }
    targetSelection = candidate;
    mainRange = { from, to };
  } else {
    mainRange = rangeOfSelection(state.selection);
  }

  const normalized = normalizeAnchors(extras, mainRange, { docLength: docSize });
  const goalX = normalized.anchors.length
    ? (options.goalColumnX ?? null)
    : null;
  const prev = getMultiCursorState(state);
  const sameExtras =
    equalAnchors(prev.extras, normalized.anchors) &&
    prev.goalColumnX === goalX;

  if (!options.force && !targetSelection && sameExtras) {
    return { overflow: normalized.overflow, changed: false };
  }

  const tr = state.tr;
  if (targetSelection) tr.setSelection(targetSelection);
  tr.setMeta(multiCursorKey, {
    extras: normalized.anchors,
    goalColumnX: goalX,
  });
  tr.setMeta("addToHistory", false);
  view.dispatch(tr);
  return { overflow: normalized.overflow, changed: true };
}

export function collapseMultiCursor(view: EditorView): boolean {
  const state = getMultiCursorState(view.state);
  if (!state.extras.length && state.goalColumnX === null) return false;
  const tr = view.state.tr;
  tr.setMeta(multiCursorKey, { extras: [], goalColumnX: null });
  tr.setMeta("addToHistory", false);
  view.dispatch(tr);
  return true;
}

/** Replace extra cursors with `ranges` (normalized against the primary). */
export function setMultiCursorRanges(
  view: EditorView,
  ranges: readonly DocRange[],
  options?: MultiCursorOptions,
): ApplySelectionResult {
  const opts = options ? resolveOptions(options) : viewOptions(view);
  if (!isBaseLive(view, opts)) return { overflow: false, changed: false };
  const anchors = ranges.map((range) => ({
    anchor: Math.min(range.from, range.to),
    head: Math.max(range.from, range.to),
  }));
  return applySelectionOnly(view, anchors, { goalColumnX: null });
}

/** Finalize a doc-changing transaction: one caret per original range. */
function finalizeEditTransaction(
  view: EditorView,
  tr: EditorState["tr"],
  primary: DocRange,
  extraRanges: readonly DocRange[],
  opts: { scroll?: boolean } = {},
): void {
  const docSize = tr.doc.content.size;
  const primaryCaret = validTextPos(tr.doc, tr.mapping.map(primary.to, 1));
  const extraAnchors: CursorAnchor[] = [];
  for (const range of extraRanges) {
    const pos = validTextPos(tr.doc, tr.mapping.map(range.to, 1));
    extraAnchors.push({ anchor: pos, head: pos });
  }
  try {
    tr.setSelection(TextSelection.create(tr.doc, primaryCaret));
  } catch {
    // leave mapped selection when a caret cannot be created
  }
  const normalized = normalizeAnchors(
    extraAnchors,
    { from: primaryCaret, to: primaryCaret },
    { docLength: docSize },
  );
  tr.setMeta(multiCursorKey, {
    extras: normalized.anchors,
    goalColumnX: null,
  });
  if (opts.scroll && typeof tr.scrollIntoView === "function") {
    view.dispatch(tr.scrollIntoView());
  } else {
    view.dispatch(tr);
  }
}

/* -------------------------------------------------------------------------- */
/*  Text input / edit keys                                                    */
/* -------------------------------------------------------------------------- */

export function handleMultiCursorTextInput(
  view: EditorView,
  from: number,
  to: number,
  text: string,
  options?: MultiCursorOptions,
): boolean {
  const opts = options ? resolveOptions(options) : viewOptions(view);
  if (!isBaseLive(view, opts)) return false;
  if (isKeyRecording()) return false;
  const extras = extrasOf(view.state);
  if (!extras.length) return false;

  const state = view.state;
  const primary: DocRange = { from: Math.min(from, to), to: Math.max(from, to) };
  const extraRanges = anchorsToRanges(extras);
  const ordered = [
    ...extraRanges.map((range) => ({ range, isPrimary: false })),
    { range: primary, isPrimary: true },
  ].sort((a, b) => a.range.from - b.range.from || a.range.to - b.range.to);
  const primaryIdx = ordered.findIndex((entry) => entry.isPrimary);

  const plan = planInsertRanges(
    ordered.map((entry) => entry.range),
    text,
  );
  const tr = state.tr;
  const storedMarks = state.storedMarks;
  for (let i = plan.edits.length - 1; i >= 0; i -= 1) {
    const edit = plan.edits[i];
    try {
      if (storedMarks !== null && storedMarks !== undefined) {
        // Single-cursor storedMarks belong to the primary caret only; extra
        // carets keep the marks resolved at their own original positions.
        let marks: readonly Mark[] | null = storedMarks;
        if (!(edit.from === primary.from && edit.to === primary.to)) {
          const $from = state.doc.resolve(edit.from);
          marks =
            edit.from === edit.to
              ? $from.marks()
              : $from.marksAcross(state.doc.resolve(edit.to));
        }
        tr.replaceRangeWith(
          edit.from,
          edit.to,
          state.schema.text(
            edit.insert,
            marks && marks.length ? marks : undefined,
          ),
        );
      } else {
        tr.insertText(edit.insert, edit.from, edit.to);
      }
    } catch {
      // skip invalid ranges
    }
  }
  if (!tr.docChanged) return true;

  const docSize = tr.doc.content.size;
  const mainIndex = primaryIdx >= 0 ? primaryIdx : ordered.length - 1;
  const primaryCaret = validTextPos(
    tr.doc,
    tr.mapping.map(ordered[mainIndex].range.to, 1),
  );
  const extraAnchors: CursorAnchor[] = [];
  for (let i = 0; i < ordered.length; i += 1) {
    if (i === mainIndex) continue;
    const pos = validTextPos(tr.doc, tr.mapping.map(ordered[i].range.to, 1));
    extraAnchors.push({ anchor: pos, head: pos });
  }
  try {
    tr.setSelection(TextSelection.create(tr.doc, primaryCaret));
  } catch {
    // ignore
  }
  const normalized = normalizeAnchors(
    extraAnchors,
    { from: primaryCaret, to: primaryCaret },
    { docLength: docSize },
  );
  tr.setMeta(multiCursorKey, {
    extras: normalized.anchors,
    goalColumnX: null,
  });
  view.dispatch(tr.scrollIntoView());
  return true;
}

function applyEditActions(
  view: EditorView,
  actions: ReturnType<typeof planBackspaceRanges>,
): boolean {
  const state = view.state;
  const primary = rangeOfSelection(state.selection);
  const extraRanges = anchorsToRanges(extrasOf(state));
  const tr = state.tr;
  for (const action of actions) {
    try {
      if (action.kind === "delete") {
        tr.delete(action.from, action.to);
      } else if (action.kind === "joinBackward") {
        tr.join(action.pos - 1, 1);
      } else {
        tr.join(action.pos + 1, 1);
      }
    } catch {
      // leave the other edits intact
    }
  }
  if (!tr.docChanged) return true;
  finalizeEditTransaction(view, tr, primary, extraRanges);
  return true;
}

function handleBackspaceMulti(view: EditorView): boolean {
  const state = view.state;
  const model = buildTextDocument(state.doc);
  const ranges = [rangeOfSelection(state.selection), ...anchorsToRanges(extrasOf(state))];
  return applyEditActions(view, planBackspaceRanges(model, ranges));
}

function handleDeleteMulti(view: EditorView): boolean {
  const state = view.state;
  const model = buildTextDocument(state.doc);
  const ranges = [rangeOfSelection(state.selection), ...anchorsToRanges(extrasOf(state))];
  return applyEditActions(view, planDeleteRanges(model, ranges));
}

function handleEnterMulti(view: EditorView): boolean {
  const state = view.state;
  const model = buildTextDocument(state.doc);
  const primary = rangeOfSelection(state.selection);
  const extraRanges = anchorsToRanges(extrasOf(state));
  const actions = planEnterRanges(model, [primary, ...extraRanges]);
  const tr = state.tr;

  for (const action of actions) {
    if (action.kind === "insertText") {
      try {
        tr.insertText(action.text, action.from, action.to);
      } catch {
        // ignore
      }
      continue;
    }
    if (action.kind === "split") {
      try {
        if (action.from < action.to) tr.delete(action.from, action.to);
        const pos = action.from;
        const $pos = tr.doc.resolve(pos);
        // Split the nearest list item ancestor (regular or task item), not a
        // fixed depth: nested lists must split only their innermost item.
        let listDepth = 0;
        for (let d = $pos.depth; d > 0; d -= 1) {
          const name = $pos.node(d).type.name;
          if (name === "listItem" || name === "taskItem") {
            listDepth = d;
            break;
          }
        }
        const depth = listDepth > 0 ? $pos.depth - listDepth + 1 : 1;
        let typesAfter:
          | Array<null | { type: NodeType; attrs?: Attrs | null }>
          | undefined;
        if (listDepth > 0) {
          const listNode = $pos.node(listDepth);
          if (listNode.type.name === "taskItem") {
            // Tiptap TaskItem keeps `checked` off the split copy
            // (keepOnSplit: false); the original item keeps its own state.
            typesAfter = new Array(depth).fill(null);
            typesAfter[0] = {
              type: listNode.type,
              attrs: { ...listNode.attrs, checked: false },
            };
          }
        }
        if (canSplit(tr.doc, pos, depth)) {
          tr.split(pos, depth, typesAfter);
        } else if (canSplit(tr.doc, pos, 1)) {
          tr.split(pos, 1);
        }
      } catch {
        // ignore
      }
    }
  }
  if (!tr.docChanged) return true;
  finalizeEditTransaction(view, tr, primary, extraRanges);
  return true;
}

function applySoftBreakRanges(
  view: EditorView,
): boolean {
  const state = view.state;
  const primary = rangeOfSelection(state.selection);
  const extraRanges = anchorsToRanges(extrasOf(state));
  const ordered = [primary, ...extraRanges].sort(
    (a, b) => b.from - a.from || b.to - a.to,
  );
  const tr = state.tr;
  const hardBreak = state.schema.nodes.hardBreak;
  for (const range of ordered) {
    try {
      if (range.from === range.to) {
        const $pos = tr.doc.resolve(range.from);
        if ($pos.parent.type.name === "codeBlock") {
          tr.insertText("\n", range.from, range.to);
        } else if (hardBreak) {
          tr.insert(range.from, hardBreak.create());
        } else {
          tr.insertText("\n", range.from, range.to);
        }
      } else if (tr.doc.resolve(range.from).parent.type.name === "codeBlock") {
        tr.insertText("\n", range.from, range.to);
      } else {
        tr.delete(range.from, range.to);
        if (hardBreak) {
          tr.insert(range.from, hardBreak.create());
        } else {
          tr.insertText("\n", range.from);
        }
      }
    } catch {
      // ignore
    }
  }
  if (!tr.docChanged) return true;
  finalizeEditTransaction(view, tr, primary, extraRanges, { scroll: true });
  return true;
}

export function handleMultiCursorSoftBreak(
  view: EditorView,
  options?: MultiCursorOptions,
): boolean {
  const opts = options ? resolveOptions(options) : viewOptions(view);
  if (!isBaseLive(view, opts) || isKeyRecording()) return false;
  if (!extrasOf(view.state).length) return false;
  return applySoftBreakRanges(view);
}

export function handleMultiCursorEditKeyDown(
  view: EditorView,
  event: KeyboardEvent,
  options?: MultiCursorOptions,
): boolean {
  if (event.defaultPrevented) return false;
  const opts = options ? resolveOptions(options) : viewOptions(view);
  if (!isBaseLive(view, opts) || isKeyRecording()) return false;
  if (event.isComposing || event.keyCode === 229) return false;
  const extras = extrasOf(view.state);
  if (!extras.length) return false;

  const mod = event.ctrlKey || event.metaKey;
  if (event.altKey) return false;

  if (mod) {
    if (event.shiftKey) return false;
    const key = event.key.toLowerCase();
    const markName =
      key === "b" ? "bold" : key === "i" ? "italic" : key === "e" ? "code" : null;
    if (!markName) return false;
    const handled = toggleMarkMultiCursor(view, markName, opts);
    if (!handled) return false;
    event.preventDefault();
    event.stopPropagation();
    return true;
  }

  if (event.key === "Backspace") {
    const handled = handleBackspaceMulti(view);
    if (handled) {
      event.preventDefault();
      event.stopPropagation();
    }
    return handled;
  }
  if (event.key === "Delete") {
    const handled = handleDeleteMulti(view);
    if (handled) {
      event.preventDefault();
      event.stopPropagation();
    }
    return handled;
  }
  if (event.key === "Enter") {
    const handled = event.shiftKey
      ? applySoftBreakRanges(view)
      : handleEnterMulti(view);
    if (handled) {
      event.preventDefault();
      event.stopPropagation();
    }
    return handled;
  }
  return false;
}

/* -------------------------------------------------------------------------- */
/*  Marks / block commands                                                    */
/* -------------------------------------------------------------------------- */

export type MultiCursorMarkName = "bold" | "italic" | "code" | "strike" | "highlight";

export function toggleMarkMultiCursor(
  view: EditorView,
  markName: MultiCursorMarkName,
  options?: MultiCursorOptions,
): boolean {
  const opts = options ? resolveOptions(options) : viewOptions(view);
  if (!isBaseLive(view, opts)) return false;
  const state = view.state;
  if (!extrasOf(state).length) return false;
  const markType = state.schema.marks[markName];
  if (!markType) return false;

  const primary = rangeOfSelection(state.selection);
  const ranges = [primary, ...anchorsToRanges(extrasOf(state))];
  const states = ranges.map((range) => ({
    from: range.from,
    to: range.to,
    empty: range.from === range.to,
    hasMark:
      range.from < range.to
        ? state.doc.rangeHasMark(range.from, range.to, markType)
        : false,
  }));
  const plan = planToggleMarkTargets(states);
  if (plan.mode === "noop" || !plan.targets.length) return false;

  const tr = state.tr;
  for (const target of plan.targets) {
    try {
      if (plan.mode === "remove") {
        tr.removeMark(target.from, target.to, markType);
      } else {
        tr.addMark(target.from, target.to, markType.create());
      }
    } catch {
      // ignore invalid marks
    }
  }
  if (!tr.steps.length) return false;
  view.dispatch(tr);
  return true;
}

export function runBlockCommandMultiCursor(
  view: EditorView,
  command: BlockCommand,
  options?: MultiCursorOptions,
): boolean {
  const opts = options ? resolveOptions(options) : viewOptions(view);
  if (!isBaseLive(view, opts)) return false;
  const state = view.state;
  if (!extrasOf(state).length) return false;

  const infos = buildBlockInfos(state.doc);
  const ranges = [
    rangeOfSelection(state.selection),
    ...anchorsToRanges(extrasOf(state)),
  ];
  const plan = planBlockCommandTargets(infos, ranges, command);
  if (plan.allUnsupported) {
    notifyThrottled(TOAST_MESSAGES.unsupportedBlock);
    return true;
  }
  let targets = plan.targets;
  if (command === "codeBlock") {
    targets = targets.filter((target) => !target.inBlockquote);
    if (!targets.length && plan.targets.length) {
      notifyThrottled(TOAST_MESSAGES.unsupportedBlock);
      return true;
    }
  }
  if (!targets.length) return true;

  const tr = state.tr;
  const schema = state.schema;
  const sorted = [...targets].sort((a, b) => b.pos - a.pos);

  if (/^heading[1-6]$/.test(command)) {
    const level = Number(command.slice(-1));
    const headingType = schema.nodes.heading;
    const paragraphType = schema.nodes.paragraph;
    if (!headingType || !paragraphType) return true;
    const allSame = targets.every(
      (target) => target.type === "heading" && target.headingLevel === level,
    );
    for (const target of sorted) {
      try {
        if (allSame) {
          tr.setBlockType(target.from, target.to, paragraphType, {});
        } else {
          tr.setBlockType(target.from, target.to, headingType, { level });
        }
      } catch {
        // ignore
      }
    }
  } else if (command === "paragraph") {
    const paragraphType = schema.nodes.paragraph;
    if (!paragraphType) return true;
    for (const target of sorted) {
      try {
        tr.setBlockType(target.from, target.to, paragraphType, {});
      } catch {
        // ignore
      }
    }
  } else if (command === "codeBlock") {
    const codeType = schema.nodes.codeBlock;
    if (!codeType) return true;
    for (const target of sorted) {
      try {
        tr.setBlockType(target.from, target.to, codeType, {});
      } catch {
        // ignore
      }
    }
  } else if (command === "blockquote") {
    const quoteType = schema.nodes.blockquote;
    if (!quoteType) return true;
    for (const target of sorted) {
      try {
        const $from = tr.doc.resolve(target.from);
        const $to = tr.doc.resolve(target.to);
        const range = $from.blockRange($to);
        if (!range) continue;
        if (target.inBlockquote) {
          const lift = liftTarget(range);
          if (lift != null) tr.lift(range, lift);
        } else {
          const wrapping = findWrapping(range, quoteType);
          if (wrapping) tr.wrap(range, wrapping);
        }
      } catch {
        // ignore
      }
    }
  }

  if (!tr.steps.length) return true;
  view.dispatch(tr);
  return true;
}

/* -------------------------------------------------------------------------- */
/*  Occurrence / vertical / line-splitting actions                            */
/* -------------------------------------------------------------------------- */

function selectNextOccurrenceImpl(
  view: EditorView,
  opts: ResolvedMultiCursorOptions,
): boolean {
  if (!isBaseLive(view, opts)) return false;
  const state = view.state;
  const model = buildTextDocument(state.doc);
  const rawPrimary = rangeOfSelection(state.selection);
  const base = expandOccurrenceSelection(model, rawPrimary);
  if (!base) return true;
  const extras = extrasOf(state);
  const covered = anchorsToRanges(extras);
  const wasEmpty = rawPrimary.from === rawPrimary.to;
  const next = nextOccurrence(model, base, { covered });

  if (wasEmpty && !extras.length) {
    applySelectionOnly(view, [], { primary: base, goalColumnX: null });
    if (!next) notifyThrottled(TOAST_MESSAGES.noMore);
    return true;
  }

  if (!next) {
    notifyThrottled(TOAST_MESSAGES.noMore);
    return true;
  }
  const newAnchors: CursorAnchor[] = [
    ...extras,
    { anchor: base.from, head: base.to },
  ];
  const result = applySelectionOnly(view, newAnchors, {
    primary: next,
    goalColumnX: null,
  });
  if (result.overflow) notifyThrottled(TOAST_MESSAGES.cap);
  return true;
}

function selectAllOccurrencesImpl(
  view: EditorView,
  opts: ResolvedMultiCursorOptions,
): boolean {
  if (!isBaseLive(view, opts)) return false;
  const state = view.state;
  const model = buildTextDocument(state.doc);
  const rawPrimary = rangeOfSelection(state.selection);
  const base = expandOccurrenceSelection(model, rawPrimary);
  if (!base) return true;
  const extras = extrasOf(state);
  const covered = anchorsToRanges(extras);
  const wasEmpty = rawPrimary.from === rawPrimary.to;
  const found = findAllOccurrences(model, base, {
    covered,
    limit: MAX_MULTI_CURSORS,
  });

  if (!found.length) {
    if (wasEmpty) {
      applySelectionOnly(view, extras, { primary: base, goalColumnX: null });
    }
    notifyThrottled(TOAST_MESSAGES.noMore);
    return true;
  }

  const newAnchors: CursorAnchor[] = [
    ...extras,
    ...found.map((range) => ({ anchor: range.from, head: range.to })),
  ];
  const result = applySelectionOnly(view, newAnchors, {
    primary: base,
    goalColumnX: null,
  });
  if (result.overflow) notifyThrottled(TOAST_MESSAGES.cap);
  return true;
}

function addCursorVerticalImpl(
  view: EditorView,
  direction: -1 | 1,
  opts: ResolvedMultiCursorOptions,
): boolean {
  if (!isBaseLive(view, opts)) return false;
  const state = view.state;
  const pluginState = getMultiCursorState(state);
  const extras = pluginState.extras;
  const primary = rangeOfSelection(state.selection);

  let goalX = pluginState.goalColumnX;
  if (goalX === null || !Number.isFinite(goalX)) {
    try {
      const coords = view.coordsAtPos(state.selection.head);
      if (coords && Number.isFinite(coords.left) && Number.isFinite(coords.right)) {
        goalX = (coords.left + coords.right) / 2;
      }
    } catch {
      goalX = null;
    }
  }
  if (goalX === null || !Number.isFinite(goalX)) return true;

  const heads = [state.selection.head, ...extras.map((extra) => extra.head)];
  let refCoords: { top: number; bottom: number } | null = null;
  for (const head of heads) {
    try {
      const coords = view.coordsAtPos(head);
      if (
        !coords ||
        !Number.isFinite(coords.top) ||
        !Number.isFinite(coords.bottom)
      ) {
        continue;
      }
      if (
        !refCoords ||
        (direction < 0 ? coords.top < refCoords.top : coords.bottom > refCoords.bottom)
      ) {
        refCoords = { top: coords.top, bottom: coords.bottom };
      }
    } catch {
      // ignore
    }
  }
  if (!refCoords) return true;

  const lineHeight = Math.max(8, refCoords.bottom - refCoords.top);
  // Paragraph margins can leave a visual gap larger than half a line, so the
  // first probe may land on an unplaceable block boundary (or an atomic node).
  // Probe outward in half-line steps until a placeable text position is found.
  const allRanges = [primary, ...anchorsToRanges(extras)];
  const usable = (candidate: number): boolean => {
    if (!isMultiCursorPlaceablePos(state.doc, candidate) || inTable(state.doc, candidate)) {
      return false;
    }
    return !allRanges.some((range) =>
      range.from === range.to
        ? range.from === candidate
        : candidate >= range.from && candidate <= range.to,
    );
  };
  const probe = (y: number): number | null => {
    try {
      const candidate = view.posAtCoords({ left: goalX, top: y });
      if (candidate && usable(candidate.pos)) return candidate.pos;
    } catch {
      // ignore
    }
    return null;
  };
  const targetY =
    direction < 0 ? refCoords.top - lineHeight / 2 : refCoords.bottom + lineHeight / 2;
  let pos = probe(targetY);
  if (pos === null) {
    const step = Math.max(2, lineHeight / 2);
    let minY = targetY - step * 400;
    let maxY = targetY + step * 400;
    try {
      const rect = view.dom.getBoundingClientRect();
      if (rect && Number.isFinite(rect.top) && rect.bottom > rect.top) {
        minY = rect.top - step;
        maxY = rect.bottom + step;
      }
    } catch {
      // keep fallback bounds
    }
    for (let stepIndex = 1; stepIndex <= 400; stepIndex += 1) {
      const y = targetY + (direction < 0 ? -1 : 1) * step * stepIndex;
      if (direction < 0 ? y < minY : y > maxY) break;
      pos = probe(y);
      if (pos !== null) break;
    }
  }
  if (pos === null) return true;

  const result = applySelectionOnly(
    view,
    [...extras, { anchor: pos, head: pos }],
    { goalColumnX: goalX },
  );
  if (result.overflow) notifyThrottled(TOAST_MESSAGES.cap);
  return true;
}

function splitLinesIntoCaretsImpl(
  view: EditorView,
  opts: ResolvedMultiCursorOptions,
): boolean {
  if (!isBaseLive(view, opts)) return false;
  const state = view.state;
  const model = buildTextDocument(state.doc);
  const primary = rangeOfSelection(state.selection);
  const extras = extrasOf(state);
  const ranges = [primary, ...anchorsToRanges(extras)];
  const carets = splitLinesToCarets(model, ranges);
  if (!carets.length) return true;

  const primaryEmpty = primary.from === primary.to;
  let newPrimary: DocRange;
  let extraPositions: number[];
  if (!primaryEmpty) {
    const chosen =
      carets.find((pos) => pos >= primary.from) ?? carets[0];
    newPrimary = { from: chosen, to: chosen };
    extraPositions = carets.filter((pos) => pos !== chosen);
  } else {
    newPrimary = primary;
    extraPositions = carets.filter((pos) => pos !== primary.from);
  }
  applySelectionOnly(
    view,
    extraPositions.map((pos) => ({ anchor: pos, head: pos })),
    { primary: newPrimary, goalColumnX: null, force: !primaryEmpty },
  );
  return true;
}

const MULTI_ACTION_IDS = new Set([
  "md.selectNextOccurrence",
  "md.selectAllOccurrences",
  "md.addCursorAbove",
  "md.addCursorBelow",
  "md.splitLinesIntoCarets",
]);

export function isMultiCursorActionId(actionId: string): boolean {
  return MULTI_ACTION_IDS.has(actionId);
}

export function runMultiCursorAction(
  actionId: string,
  view: EditorView,
  options?: MultiCursorOptions,
): boolean {
  if (!MULTI_ACTION_IDS.has(actionId)) return false;
  const opts = options ? resolveOptions(options) : viewOptions(view);
  if (!isBaseLive(view, opts) || isKeyRecording()) return false;
  switch (actionId) {
    case "md.selectNextOccurrence":
      return selectNextOccurrenceImpl(view, opts);
    case "md.selectAllOccurrences":
      return selectAllOccurrencesImpl(view, opts);
    case "md.addCursorAbove":
      return addCursorVerticalImpl(view, -1, opts);
    case "md.addCursorBelow":
      return addCursorVerticalImpl(view, 1, opts);
    case "md.splitLinesIntoCarets":
      return splitLinesIntoCaretsImpl(view, opts);
    default:
      return false;
  }
}

/* -------------------------------------------------------------------------- */
/*  Clipboard                                                                 */
/* -------------------------------------------------------------------------- */

function cleanClipboardText(text: string): string {
  return text.replace(/\uFFFC/g, "");
}

export function handleMultiCursorCopy(
  view: EditorView,
  event: ClipboardEvent,
  options?: MultiCursorOptions,
): boolean {
  const opts = options ? resolveOptions(options) : viewOptions(view);
  if (!isBaseLive(view, opts)) return false;
  const state = view.state;
  const extras = extrasOf(state);
  if (!extras.length) return false;
  if (!event.clipboardData) return false;

  const ranges = [rangeOfSelection(state.selection), ...anchorsToRanges(extras)];
  const text = cleanClipboardText(layoutCopyText(buildTextDocument(state.doc), ranges));
  event.clipboardData.setData("text/plain", text);
  event.preventDefault();
  return true;
}

function nextCodePoint(text: string, local: number): number {
  if (local >= text.length) return text.length;
  let end = local + 1;
  const code = text.charCodeAt(local);
  if (
    code >= 0xd800 &&
    code <= 0xdbff &&
    end < text.length
  ) {
    const low = text.charCodeAt(end);
    if (low >= 0xdc00 && low <= 0xdfff) end += 1;
  }
  return end;
}

export function handleMultiCursorCut(
  view: EditorView,
  event: ClipboardEvent,
  options?: MultiCursorOptions,
): boolean {
  const opts = options ? resolveOptions(options) : viewOptions(view);
  if (!isBaseLive(view, opts)) return false;
  const state = view.state;
  const extras = extrasOf(state);
  if (!extras.length) return false;
  if (!event.clipboardData) return false;

  const primary = rangeOfSelection(state.selection);
  const extraRanges = anchorsToRanges(extras);
  const model = buildTextDocument(state.doc);
  const ranges = [primary, ...extraRanges];
  const text = cleanClipboardText(layoutCopyText(model, ranges));
  event.clipboardData.setData("text/plain", text);
  event.preventDefault();

  const lines = collectLogicalLines(model);
  const deleteRanges: DocRange[] = [];
  const seen = new Set<string>();
  const addDelete = (from: number, to: number) => {
    if (to <= from) return;
    const key = `${from}:${to}`;
    if (seen.has(key)) return;
    seen.add(key);
    deleteRanges.push({ from, to });
  };

  for (const range of ranges) {
    if (range.from !== range.to) {
      addDelete(range.from, range.to);
      continue;
    }
    const line = logicalLineAt(lines, range.from);
    if (!line) continue;
    const block = model.blocks[line.blockIndex];
    if (!block) continue;
    const blockEndPos = block.from + block.text.length;
    const hasBreak = line.to < blockEndPos;
    if (hasBreak) addDelete(line.from, line.to + 1);
    else addDelete(line.from, line.to);
  }
  deleteRanges.sort((a, b) => a.from - b.from || a.to - b.to);
  const mergedRanges: DocRange[] = [];
  for (const range of deleteRanges) {
    const last = mergedRanges[mergedRanges.length - 1];
    if (last && range.from <= last.to) {
      last.to = Math.max(last.to, range.to);
    } else {
      mergedRanges.push({ from: range.from, to: range.to });
    }
  }
  mergedRanges.sort((a, b) => b.from - a.from || b.to - a.to);

  const tr = state.tr;
  for (const range of mergedRanges) {
    try {
      tr.delete(range.from, range.to);
    } catch {
      // ignore
    }
  }

  if (tr.docChanged) {
    const docSize = tr.doc.content.size;
    const mappedPrimaryResult = tr.mapping.mapResult(primary.from, -1);
    const newPrimary = validTextPos(
      tr.doc,
      mappedPrimaryResult.deleted ? 1 : mappedPrimaryResult.pos,
    );
    const mappedAnchors: CursorAnchor[] = [];
    for (const range of extraRanges) {
      const aRes = tr.mapping.mapResult(range.from, -1);
      const hRes = tr.mapping.mapResult(range.to, 1);
      if (aRes.deleted || hRes.deleted) continue;
      mappedAnchors.push({ anchor: aRes.pos, head: hRes.pos });
    }
    try {
      tr.setSelection(TextSelection.create(tr.doc, newPrimary));
    } catch {
      // ignore
    }
    const normalized = normalizeAnchors(
      mappedAnchors,
      { from: newPrimary, to: newPrimary },
      { docLength: docSize },
    );
    tr.setMeta(multiCursorKey, {
      extras: normalized.anchors,
      goalColumnX: null,
    });
    view.dispatch(tr);
  }
  return true;
}

export function handleMultiCursorPaste(
  view: EditorView,
  event: ClipboardEvent,
  options?: MultiCursorOptions,
  plainPaste = false,
): boolean {
  const opts = options ? resolveOptions(options) : viewOptions(view);
  if (!isBaseLive(view, opts) || isKeyRecording()) return false;
  const state = view.state;
  const extras = extrasOf(state);
  if (!extras.length) return false;
  const data = event.clipboardData;
  if (!data) return false;

  const files = data.files;
  if (files && files.length > 0) {
    collapseMultiCursor(view);
    return false;
  }
  if (!plainPaste && typeof data.getData === "function") {
    const html = data.getData("text/html") ?? "";
    if (html && html.trim().length > 0) {
      collapseMultiCursor(view);
      return false;
    }
  }
  const plain = typeof data.getData === "function" ? (data.getData("text/plain") ?? "") : "";
  if (!normalizeClipboardText(plain).length) {
    collapseMultiCursor(view);
    return false;
  }

  const primary = rangeOfSelection(state.selection);
  const extraRanges = anchorsToRanges(extras);
  const ranges = [primary, ...extraRanges];
  const model = buildTextDocument(state.doc);
  const plan = planPasteEdits(model, ranges, plain);
  if (plan.kind === "fallback" || !plan.edits.length) {
    collapseMultiCursor(view);
    return false;
  }

  const tr = state.tr;
  const schema = state.schema;
  const hardBreak = schema.nodes.hardBreak;
  const edits = [...plan.edits].sort((a, b) => b.from - a.from || b.to - a.to);
  const storedMarks = state.storedMarks ?? null;
  const primaryFrom = Math.min(primary.from, primary.to);
  const primaryTo = Math.max(primary.from, primary.to);
  for (const edit of edits) {
    const insert = edit.insert;
    try {
      let parentName = "";
      try {
        parentName = tr.doc.resolve(edit.from).parent.type.name;
      } catch {
        parentName = "";
      }
      if (parentName === "codeBlock") {
        tr.insertText(insert, edit.from, edit.to);
        continue;
      }
      // Resolve marks per edit from the original document before deleting.
      // Non-empty ranges follow Transaction.insertText (marksAcross); empty
      // ranges use the caret's local marks. Only the primary range may fall
      // back to the single-cursor storedMarks.
      let marks: readonly Mark[] | null = null;
      try {
        const $from = state.doc.resolve(edit.from);
        marks =
          edit.from === edit.to
            ? $from.marks()
            : $from.marksAcross(state.doc.resolve(edit.to));
      } catch {
        marks = null;
      }
      if (
        (!marks || marks.length === 0) &&
        edit.from === primaryFrom &&
        edit.to === primaryTo &&
        storedMarks?.length
      ) {
        marks = storedMarks;
      }
      if (edit.from < edit.to) tr.delete(edit.from, edit.to);
      let pos = edit.from;
      const segments = insert.split("\n");
      for (let i = 0; i < segments.length; i += 1) {
        const segment = segments[i];
        if (segment.length) {
          tr.insert(
            pos,
            schema.text(segment, marks && marks.length ? marks : undefined),
          );
          pos += segment.length;
        }
        if (i < segments.length - 1) {
          if (hardBreak) {
            tr.insert(pos, hardBreak.create());
            pos += 1;
          } else {
            tr.insertText("\n", pos);
            pos += 1;
          }
        }
      }
    } catch {
      // ignore invalid edit
    }
  }
  if (!tr.docChanged) return true;

  const docSize = tr.doc.content.size;
  const primaryCaret = validTextPos(tr.doc, tr.mapping.map(primary.to, 1));
  const extraAnchors: CursorAnchor[] = [];
  for (const range of extraRanges) {
    const pos = validTextPos(tr.doc, tr.mapping.map(range.to, 1));
    extraAnchors.push({ anchor: pos, head: pos });
  }
  try {
    tr.setSelection(TextSelection.create(tr.doc, primaryCaret));
  } catch {
    // ignore
  }
  const normalized = normalizeAnchors(
    extraAnchors,
    { from: primaryCaret, to: primaryCaret },
    { docLength: docSize },
  );
  tr.setMeta(multiCursorKey, {
    extras: normalized.anchors,
    goalColumnX: null,
  });
  view.dispatch(tr.scrollIntoView());
  event.preventDefault();
  return true;
}

/* -------------------------------------------------------------------------- */
/*  Mouse: Alt+click and Alt+Shift+drag column selection                      */
/* -------------------------------------------------------------------------- */

interface AltClickState {
  startX: number;
  startY: number;
  pos: number;
  valid: boolean;
  primaryHit: boolean;
  removalIndex: number | null;
  onUp: (event: MouseEvent) => void;
}

interface ColumnDragState {
  startX: number;
  startY: number;
  snapshot: {
    selection: Selection;
    extras: CursorAnchor[];
    goalColumnX: number | null;
  };
  onMove: (event: MouseEvent) => void;
  onUp: (event: MouseEvent) => void;
  onKey: (event: KeyboardEvent) => void;
}

interface ViewMouseSession {
  altClick: AltClickState | null;
  drag: ColumnDragState | null;
}

const mouseSessions = new WeakMap<EditorView, ViewMouseSession>();

function getMouseSession(view: EditorView): ViewMouseSession {
  let session = mouseSessions.get(view);
  if (!session) {
    session = { altClick: null, drag: null };
    mouseSessions.set(view, session);
  }
  return session;
}

function cleanupAltClick(view: EditorView): void {
  const session = getMouseSession(view);
  if (session.altClick) {
    window.removeEventListener("mouseup", session.altClick.onUp);
    session.altClick = null;
  }
}

function cleanupDrag(view: EditorView): void {
  const session = getMouseSession(view);
  if (session.drag) {
    window.removeEventListener("mousemove", session.drag.onMove);
    window.removeEventListener("mouseup", session.drag.onUp);
    window.removeEventListener("keydown", session.drag.onKey, true);
    session.drag = null;
  }
}

export function cleanupMultiCursorMouseForView(view: EditorView): void {
  cleanupAltClick(view);
  cleanupDrag(view);
  mouseSessions.delete(view);
}

interface AltHitInfo {
  valid: boolean;
  primaryHit: boolean;
  removalIndex: number | null;
}

function classifyAltHit(
  doc: PMNode,
  pos: number,
  extras: readonly CursorAnchor[],
  primary: DocRange,
): AltHitInfo {
  if (!isMultiCursorPlaceablePos(doc, pos)) {
    return { valid: false, primaryHit: false, removalIndex: null };
  }
  for (let i = 0; i < extras.length; i += 1) {
    const from = Math.min(extras[i].anchor, extras[i].head);
    const to = Math.max(extras[i].anchor, extras[i].head);
    const hit =
      from === to
        ? pos === from
        : pos >= from && pos <= to;
    if (hit) {
      return { valid: true, primaryHit: false, removalIndex: i };
    }
  }
  const inPrimary =
    primary.from === primary.to
      ? pos === primary.from
      : pos >= primary.from && pos <= primary.to;
  if (inPrimary) {
    return { valid: true, primaryHit: true, removalIndex: null };
  }
  return { valid: true, primaryHit: false, removalIndex: null };
}

/** Compute per-row character cells for a column drag over `[startPos, endPos]`. */
export function collectColumnGeometry(
  view: EditorView,
  model: TextDocument,
  startPos: number,
  endPos: number,
): Array<{
  from: number;
  to: number;
  cells: Array<{ centreX: number; from: number; to: number }>;
}> {
  const minPos = Math.min(startPos, endPos);
  const maxPos = Math.max(startPos, endPos);
  const lines = collectLogicalLines(model).filter(
    (line) =>
      line.kind !== "table" &&
      line.kind !== "atomic" &&
      line.to >= minPos &&
      line.from <= maxPos,
  );
  const rows: Array<{
    from: number;
    to: number;
    cells: Array<{ centreX: number; from: number; to: number }>;
  }> = [];
  for (const line of lines) {
    const block = model.blocks[line.blockIndex];
    if (!block) continue;
    const cells: Array<{ centreX: number; from: number; to: number }> = [];
    const localStart = line.from - block.from;
    const localEnd = line.to - block.from;
    let local = localStart;
    while (local < localEnd) {
      const nextLocal = nextCodePoint(block.text, local);
      const from = block.from + local;
      const to = block.from + nextLocal;
      try {
        const c1 = view.coordsAtPos(from);
        const c2 = view.coordsAtPos(to);
        if (c1 && c2) {
          const left = Number(c1.left);
          const right = Number(c2.left);
          if (Number.isFinite(left) && Number.isFinite(right)) {
            const width = right > left ? right - left : 8;
            const centreX = Math.abs(right - left) < 0.01 ? left + width / 2 : (left + right) / 2;
            cells.push({ centreX, from, to });
          }
        }
      } catch {
        // ignore cell
      }
      local = nextLocal;
    }
    rows.push({ from: line.from, to: line.to, cells });
  }
  return rows;
}

/** Pure geometry pass for a column drag rectangle (exported for tests). */
export function computeColumnDragRanges(
  view: EditorView,
  startX: number,
  startY: number,
  endX: number,
  endY: number,
): DocRange[] {
  let startHit: { pos: number } | null = null;
  let endHit: { pos: number } | null = null;
  try {
    startHit = view.posAtCoords({ left: startX, top: startY });
    endHit = view.posAtCoords({ left: endX, top: endY });
  } catch {
    return [];
  }
  if (!startHit || !endHit) return [];
  const model = buildTextDocument(view.state.doc);
  const rows = collectColumnGeometry(view, model, startHit.pos, endHit.pos);
  return planColumnRanges(rows, Math.min(startX, endX), Math.max(startX, endX)).ranges;
}

export function handleMultiCursorMouseDown(
  view: EditorView,
  event: MouseEvent,
  options?: MultiCursorOptions,
): boolean {
  const opts = options ? resolveOptions(options) : viewOptions(view);
  if (event.defaultPrevented) return false;
  if (!isBaseLive(view, opts) || isKeyRecording()) return false;
  if (event.button !== 0 || !event.altKey) return false;

  if (event.shiftKey) {
    event.preventDefault();
    event.stopPropagation();
    cleanupDrag(view);
    cleanupAltClick(view);
    try {
      view.focus();
    } catch {
      // ignore
    }
    const state = view.state;
    const pluginState = getMultiCursorState(state);
    const drag: ColumnDragState = {
      startX: event.clientX,
      startY: event.clientY,
      snapshot: {
        selection: state.selection,
        extras: [...pluginState.extras],
        goalColumnX: pluginState.goalColumnX,
      },
      onMove: (moveEvent: MouseEvent) => {
        moveEvent.preventDefault();
        applyColumnDrag(
          view,
          drag,
          moveEvent.clientX,
          moveEvent.clientY,
          false,
        );
      },
      onUp: (upEvent: MouseEvent) => {
        upEvent.preventDefault();
        applyColumnDrag(view, drag, upEvent.clientX, upEvent.clientY, true);
        cleanupDrag(view);
      },
      onKey: (keyEvent: KeyboardEvent) => {
        if (keyEvent.key !== "Escape") return;
        keyEvent.preventDefault();
        keyEvent.stopPropagation();
        const tr = view.state.tr;
        try {
          tr.setSelection(drag.snapshot.selection);
        } catch {
          // ignore
        }
        tr.setMeta(multiCursorKey, {
          extras: drag.snapshot.extras,
          goalColumnX: drag.snapshot.goalColumnX,
        });
        tr.setMeta("addToHistory", false);
        view.dispatch(tr);
        cleanupDrag(view);
      },
    };
    getMouseSession(view).drag = drag;
    window.addEventListener("mousemove", drag.onMove);
    window.addEventListener("mouseup", drag.onUp);
    window.addEventListener("keydown", drag.onKey, true);
    return true;
  }

  event.preventDefault();
  event.stopPropagation();
  cleanupAltClick(view);
  try {
    view.focus();
  } catch {
    // ignore
  }

  const state = view.state;
  const extras = extrasOf(state);
  const primary = rangeOfSelection(state.selection);
  let pos: number | null = null;
  if (!isInteractiveClickTarget(event.target)) {
    try {
      const hit = view.posAtCoords({ left: event.clientX, top: event.clientY });
      if (hit && Number.isFinite(hit.pos)) pos = hit.pos;
    } catch {
      pos = null;
    }
  }
  const hitInfo: AltHitInfo =
    pos === null
      ? { valid: false, primaryHit: false, removalIndex: null }
      : classifyAltHit(state.doc, pos, extras, primary);

  const altClick: AltClickState = {
    startX: event.clientX,
    startY: event.clientY,
    pos: pos ?? 0,
    valid: hitInfo.valid,
    primaryHit: hitInfo.primaryHit,
    removalIndex: hitInfo.removalIndex,
    onUp: (upEvent: MouseEvent) => {
      cleanupAltClick(view);
      const dx = upEvent.clientX - altClick.startX;
      const dy = upEvent.clientY - altClick.startY;
      if (Math.hypot(dx, dy) > 4) return;
      if (!altClick.valid || altClick.primaryHit) return;
      const current = view.state;
      const currentExtras = extrasOf(current);
      if (altClick.removalIndex !== null) {
        if (altClick.removalIndex >= currentExtras.length) return;
        const remaining = currentExtras.filter(
          (_item, index) => index !== altClick.removalIndex,
        );
        applySelectionOnly(view, remaining, {});
        return;
      }
      const anchor = altClick.pos;
      const occupied = currentExtras.some((extra) => {
        const from = Math.min(extra.anchor, extra.head);
        const to = Math.max(extra.anchor, extra.head);
        return from === to
          ? anchor === from
          : anchor >= from && anchor <= to;
      });
      if (occupied) return;
      const prev = getMultiCursorState(current);
      const result = applySelectionOnly(
        view,
        [...currentExtras, { anchor, head: anchor }],
        { goalColumnX: prev.goalColumnX },
      );
      if (result.overflow) notifyThrottled(TOAST_MESSAGES.cap);
    },
  };
  getMouseSession(view).altClick = altClick;
  window.addEventListener("mouseup", altClick.onUp);
  return true;
}

function applyColumnDrag(
  view: EditorView,
  drag: ColumnDragState,
  clientX: number,
  clientY: number,
  final: boolean,
): void {
  const ranges = computeColumnDragRanges(
    view,
    drag.startX,
    drag.startY,
    clientX,
    clientY,
  );
  if (ranges.length >= 2) {
    const [first, ...rest] = ranges;
    applySelectionOnly(
      view,
      rest.map((range) => ({ anchor: range.from, head: range.to })),
      {
        primary: { from: first.from, to: first.to },
        goalColumnX: null,
        force: final,
      },
    );
    return;
  }
  if (ranges.length === 1) {
    applySelectionOnly(view, [], {
      primary: { from: ranges[0].from, to: ranges[0].to },
      goalColumnX: null,
      force: final,
    });
    return;
  }
  if (final) {
    const tr = view.state.tr;
    try {
      tr.setSelection(drag.snapshot.selection);
    } catch {
      // ignore
    }
    tr.setMeta(multiCursorKey, {
      extras: drag.snapshot.extras,
      goalColumnX: drag.snapshot.goalColumnX,
    });
    tr.setMeta("addToHistory", false);
    view.dispatch(tr);
  }
}

/* -------------------------------------------------------------------------- */
/*  Dev hook                                                                  */
/* -------------------------------------------------------------------------- */

export interface MultiCursorDevHook {
  getExtras: () => DocRange[];
  setRanges: (ranges: readonly DocRange[]) => void;
  runAction: (id: string) => boolean;
  clear: () => void;
}

const DEV_ACTION_MAP: Record<string, string> = {
  selectNextOccurrence: "md.selectNextOccurrence",
  selectAllOccurrences: "md.selectAllOccurrences",
  addCursorAbove: "md.addCursorAbove",
  addCursorBelow: "md.addCursorBelow",
  splitLinesIntoCarets: "md.splitLinesIntoCarets",
  "md.selectNextOccurrence": "md.selectNextOccurrence",
  "md.selectAllOccurrences": "md.selectAllOccurrences",
  "md.addCursorAbove": "md.addCursorAbove",
  "md.addCursorBelow": "md.addCursorBelow",
  "md.splitLinesIntoCarets": "md.splitLinesIntoCarets",
};

export function createMultiCursorDevHook(editor: { view: EditorView }): MultiCursorDevHook {
  return {
    getExtras() {
      const anchors = extrasOf(editor.view.state);
      return anchorsToRanges(anchors)
        .map((range) => ({ from: range.from, to: range.to }))
        .sort((a, b) => a.from - b.from || a.to - b.to);
    },
    setRanges(ranges) {
      setMultiCursorRanges(editor.view, ranges);
    },
    runAction(id) {
      const actionId = DEV_ACTION_MAP[id] ?? id;
      return runMultiCursorAction(actionId, editor.view);
    },
    clear() {
      collapseMultiCursor(editor.view);
    },
  };
}

/* -------------------------------------------------------------------------- */
/*  Plugin view                                                               */
/* -------------------------------------------------------------------------- */

class MultiCursorView implements PluginView {
  private readonly view: EditorView;
  private readonly options: ResolvedMultiCursorOptions;
  private ariaLive: HTMLSpanElement | null = null;
  private unsubscribePrefs: (() => void) | null = null;
  private destroyed = false;

  constructor(view: EditorView, options: ResolvedMultiCursorOptions) {
    this.view = view;
    this.options = options;
    optionsByView.set(view, options);

    if (typeof document !== "undefined") {
      this.ariaLive = document.createElement("span");
      this.ariaLive.className = "mc-aria-live";
      this.ariaLive.setAttribute("aria-live", "polite");
      this.ariaLive.setAttribute("aria-atomic", "true");
      const host = view.dom.parentElement ?? view.dom;
      host.appendChild(this.ariaLive);
    }

    view.dom.addEventListener("blur", this.handleBlur);
    view.dom.addEventListener("focus", this.handleFocus);
    view.dom.addEventListener("compositionstart", this.handleCompositionStart);

    this.unsubscribePrefs = options.subscribePrefs
      ? options.subscribePrefs(this.handlePrefs)
      : null;
    this.sync();
  }

  private handleBlur = (): void => {
    if (this.destroyed) return;
    if (extrasOf(this.view.state).length) collapseMultiCursor(this.view);
    cleanupMultiCursorMouseForView(this.view);
    this.sync();
  };

  private handleFocus = (): void => {
    if (this.destroyed) return;
    this.sync();
  };

  private handleCompositionStart = (): void => {
    if (this.destroyed) return;
    if (extrasOf(this.view.state).length) collapseMultiCursor(this.view);
    this.sync();
  };

  private handlePrefs = (prefs: EditorPrefs): void => {
    if (this.destroyed) return;
    if (prefs.vimMode && extrasOf(this.view.state).length) {
      collapseMultiCursor(this.view);
    }
    this.sync();
  };

  private sync(): void {
    if (this.destroyed) return;
    const state = this.view.state;
    const live =
      this.view.editable &&
      this.options.getEditable() &&
      !this.options.getPrefs().vimMode;
    const count = live && extrasOf(state).length ? extrasOf(state).length + 1 : 1;
    if (count >= 2) {
      this.view.dom.setAttribute("data-multicursor-count", String(count));
    } else {
      this.view.dom.removeAttribute("data-multicursor-count");
    }
    if (this.ariaLive) {
      this.ariaLive.textContent = count >= 2 ? formatSelectionCount(count) : "";
    }
    if (this.options.editorId) {
      let focused = false;
      try {
        focused = this.view.hasFocus();
      } catch {
        focused = false;
      }
      if (count >= 2 && focused) {
        setMultiCursorCount(this.options.editorId, count);
      } else {
        clearMultiCursorStatus(this.options.editorId);
      }
    }
  }

  update(view: EditorView, _prevState: EditorState): void {
    this.sync();
    if (!view.editable && extrasOf(view.state).length) {
      queueMicrotask(() => {
        if (this.destroyed) return;
        if (!this.view.editable && extrasOf(this.view.state).length) {
          collapseMultiCursor(this.view);
        }
      });
    }
  }

  destroy(): void {
    this.destroyed = true;
    this.unsubscribePrefs?.();
    this.unsubscribePrefs = null;
    this.view.dom.removeEventListener("blur", this.handleBlur);
    this.view.dom.removeEventListener("focus", this.handleFocus);
    this.view.dom.removeEventListener("compositionstart", this.handleCompositionStart);
    cleanupMultiCursorMouseForView(this.view);
    this.ariaLive?.remove();
    this.ariaLive = null;
    this.view.dom.removeAttribute("data-multicursor-count");
    if (this.options.editorId) {
      clearMultiCursorStatus(this.options.editorId);
    }
    optionsByView.delete(this.view);
  }
}

/* -------------------------------------------------------------------------- */
/*  Plugin state apply                                                        */
/* -------------------------------------------------------------------------- */

function applyState(
  tr: EditorState["tr"],
  prev: MultiCursorPluginState,
  newState: EditorState,
  opts: ResolvedMultiCursorOptions,
): MultiCursorPluginState {
  const meta = tr.getMeta(multiCursorKey) as
    | { extras?: readonly CursorAnchor[]; goalColumnX?: number | null }
    | undefined;

  if (meta) {
    const main = rangeOfSelection(newState.selection);
    const normalized = normalizeAnchors(meta.extras ?? [], main, {
      docLength: newState.doc.content.size,
    });
    const goal = normalized.anchors.length ? (meta.goalColumnX ?? null) : null;
    if (equalAnchors(prev.extras, normalized.anchors) && prev.goalColumnX === goal) {
      return prev;
    }
    return { extras: normalized.anchors, goalColumnX: goal };
  }

  const live = opts.getEditable() && !opts.getPrefs().vimMode;
  if (!live) {
    if (!prev.extras.length && prev.goalColumnX === null) return prev;
    return EMPTY_STATE;
  }

  if (!tr.docChanged && !tr.selectionSet) return prev;

  let extras = prev.extras;
  let goal = prev.goalColumnX;

  if (tr.docChanged && extras.length) {
    const mapped: CursorAnchor[] = [];
    for (const cursor of extras) {
      const empty = cursor.anchor === cursor.head;
      const aRes = tr.mapping.mapResult(cursor.anchor, empty ? 1 : -1);
      const hRes = tr.mapping.mapResult(cursor.head, empty ? 1 : 1);
      if (aRes.deleted || hRes.deleted) continue;
      if (!empty && aRes.pos >= hRes.pos) continue;
      mapped.push({ anchor: aRes.pos, head: hRes.pos });
    }
    const main = rangeOfSelection(newState.selection);
    extras = normalizeAnchors(mapped, main, {
      docLength: newState.doc.content.size,
    }).anchors;
  }

  if (tr.selectionSet && extras.length) {
    extras = [];
  }
  if (!extras.length) goal = null;

  if (equalAnchors(prev.extras, extras) && prev.goalColumnX === goal) {
    return prev;
  }
  return { extras, goalColumnX: goal };
}

/* -------------------------------------------------------------------------- */
/*  Extension                                                                 */
/* -------------------------------------------------------------------------- */

export const MultiCursor = Extension.create<MultiCursorOptions>({
  name: "notevaMultiCursor",

  addOptions() {
    return {
      getPrefs: () => DEFAULT_EDITOR_PREFS as EditorPrefs,
      getEditable: () => true,
    };
  },

  addProseMirrorPlugins() {
    const opts = resolveOptions(this.options);
    return [
      new Plugin<MultiCursorPluginState>({
        key: multiCursorKey,
        state: {
          init: () => EMPTY_STATE,
          apply(tr, prev, _oldState, newState) {
            return applyState(tr, prev, newState, opts);
          },
        },
        props: {
          decorations(state) {
            const pluginState = getMultiCursorState(state);
            if (!pluginState.extras.length) return null;
            if (!opts.getEditable() || opts.getPrefs().vimMode) return null;
            return buildDecorations(state.doc, pluginState.extras);
          },
          handleTextInput(view, from, to, text) {
            return handleMultiCursorTextInput(view, from, to, text, opts);
          },
        },
        view(view) {
          return new MultiCursorView(view, opts);
        },
      }),
    ];
  },
});
