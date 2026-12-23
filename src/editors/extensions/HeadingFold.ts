import { Extension } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, TextSelection } from "@tiptap/pm/state";
import type { EditorState } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import type { EditorView } from "@tiptap/pm/view";

/** State carried by the fold plugin: top-level heading positions, sorted. */
export interface HeadingFoldState {
  folds: number[];
}

export interface HeadingFoldMeta {
  /** Toggle folding for a top-level heading at this position. */
  togglePos?: number | null;
  /** Unfold these heading positions (used by navigation and key guards). */
  unfoldPositions?: number[] | null;
  /** Drop every fold (document/tab switch defaults back to expanded). */
  reset?: boolean;
}

/** Resolved fold geometry for a top-level heading in the current document. */
export interface HeadingFoldInfo {
  /** Top-level heading block start position. */
  pos: number;
  level: number;
  /** Heading node end (start of the next block). */
  headingEnd: number;
  /** Content end inside the heading (caret position at the title end). */
  headingContentEnd: number;
  rangeStart: number;
  rangeEnd: number;
  /** Number of top-level blocks hidden by this fold. */
  blockCount: number;
}

export const headingFoldKey = new PluginKey<HeadingFoldState>("headingFold");

function headingLevel(node: PMNode): number {
  const level = Number(node.attrs.level ?? 0);
  return Number.isFinite(level) ? level : 0;
}

/**
 * Compute what a fold at `pos` would hide. Only top-level headings fold, and
 * everything after the heading up to (not including) the next heading with an
 * equal or higher rank is hidden. Returns null when there is nothing to hide.
 */
export function computeHeadingFold(
  doc: PMNode,
  pos: number,
): HeadingFoldInfo | null {
  let heading: PMNode | null = null;
  let offset = 0;
  for (let index = 0; index < doc.childCount; index += 1) {
    const node = doc.child(index);
    if (offset === pos) {
      heading = node;
      break;
    }
    offset += node.nodeSize;
  }
  if (heading === null || heading.type.name !== "heading") return null;
  const level = headingLevel(heading);
  if (level <= 0) return null;
  const headingEnd = pos + heading.nodeSize;
  let scan = headingEnd;
  let rangeEnd = headingEnd;
  let blockCount = 0;
  while (scan < doc.content.size) {
    const node = doc.nodeAt(scan);
    if (!node) break;
    if (node.type.name === "heading" && headingLevel(node) <= level) break;
    blockCount += 1;
    scan += node.nodeSize;
    rangeEnd = scan;
  }
  if (blockCount === 0) return null;
  return {
    pos,
    level,
    headingEnd,
    headingContentEnd: headingEnd - 1,
    rangeStart: headingEnd,
    rangeEnd,
    blockCount,
  };
}

export function getHeadingFoldState(state: EditorState): HeadingFoldState {
  return headingFoldKey.getState(state) ?? { folds: [] };
}

export function isHeadingFoldable(doc: PMNode, pos: number): boolean {
  return computeHeadingFold(doc, pos) !== null;
}

export function isHeadingFolded(state: EditorState, pos: number): boolean {
  return getHeadingFoldState(state).folds.includes(pos);
}

/** Valid, resolved fold descriptors for the current state. */
export function getFoldedHeadingInfos(state: EditorState): HeadingFoldInfo[] {
  const infos: HeadingFoldInfo[] = [];
  for (const pos of getHeadingFoldState(state).folds) {
    const info = computeHeadingFold(state.doc, pos);
    if (info) infos.push(info);
  }
  return infos;
}

/**
 * Fold positions whose hidden area (or folded heading block) overlaps the
 * requested document range. Used before jumping/finding so the target is
 * revealed before scrolling.
 */
export function unfoldPositionsForRange(
  state: EditorState,
  from: number,
  to: number,
): number[] {
  const start = Math.min(from, to);
  const end = Math.max(from, to);
  const out: number[] = [];
  for (const info of getFoldedHeadingInfos(state)) {
    if (start < info.rangeEnd && end > info.pos) out.push(info.pos);
  }
  return out;
}

function blockRangesInFold(
  doc: PMNode,
  info: HeadingFoldInfo,
): Array<{ from: number; to: number }> {
  const ranges: Array<{ from: number; to: number }> = [];
  let offset = info.rangeStart;
  while (offset < info.rangeEnd) {
    const node = doc.nodeAt(offset);
    if (!node) break;
    ranges.push({ from: offset, to: offset + node.nodeSize });
    offset += node.nodeSize;
  }
  return ranges;
}

function buildFoldHint(view: EditorView, headingPos: number, count: number): HTMLElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "fold-hint";
  button.setAttribute("contenteditable", "false");
  button.contentEditable = "false";
  button.setAttribute("data-fold-hint", "true");
  button.setAttribute("aria-expanded", "false");
  button.title = "展开此标题";
  button.textContent = `已折叠 ${count} 块`;
  button.addEventListener("mousedown", (event) => {
    event.preventDefault();
    event.stopPropagation();
  });
  button.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    unfoldHeadingFold(view, headingPos);
  });
  return button;
}

function discoverFoldablePositions(doc: PMNode): number[] {
  const positions: number[] = [];
  doc.forEach((node, offset) => {
    if (node.type.name === "heading" && computeHeadingFold(doc, offset)) {
      positions.push(offset);
    }
  });
  return positions;
}

export interface HeadingFoldOptions {
  /**
   * Suppress the Escape-to-unfold branch (immersive focus / reading mode let
   * Esc exit the mode first). Other delete/backspace guards stay active.
   */
  suppressEscape?: () => boolean;
}

function createHeadingFoldPlugin(
  options: HeadingFoldOptions,
): Plugin<HeadingFoldState> {
  return new Plugin<HeadingFoldState>({
  key: headingFoldKey,
  state: {
    init: () => ({ folds: [] }),
    apply(tr, value) {
      let folds = [...value.folds];
      if (tr.docChanged) {
        // Track heading identity, not just offset: a fold whose heading was
        // deleted, merged, replaced, retyped or moved is dropped instead of
        // latching onto whichever block now sits at the mapped position.
        const mapped: number[] = [];
        for (const pos of folds) {
          const result = tr.mapping.mapResult(pos, 1);
          if (
            result.deleted ||
            result.deletedAfter ||
            result.deletedAcross
          ) {
            continue;
          }
          mapped.push(result.pos);
        }
        folds = mapped;
      }
      const meta = tr.getMeta(headingFoldKey) as HeadingFoldMeta | undefined;
      if (meta?.reset) {
        folds = [];
      } else if (meta) {
        if (meta.togglePos != null) {
          const target = meta.togglePos;
          if (folds.includes(target)) {
            folds = folds.filter((pos) => pos !== target);
          } else if (computeHeadingFold(tr.doc, target)) {
            folds.push(target);
          }
        }
        if (meta.unfoldPositions && meta.unfoldPositions.length > 0) {
          const drop = new Set(meta.unfoldPositions);
          folds = folds.filter((pos) => !drop.has(pos));
        }
      }
      // Validate every surviving fold against the (possibly edited) document.
      const seen = new Set<number>();
      const valid: number[] = [];
      for (const pos of folds) {
        if (seen.has(pos)) continue;
        seen.add(pos);
        if (computeHeadingFold(tr.doc, pos)) valid.push(pos);
      }
      valid.sort((a, b) => a - b);
      const unchanged =
        valid.length === value.folds.length &&
        valid.every((pos, index) => pos === value.folds[index]);
      return unchanged ? value : { folds: valid };
    },
  },
  appendTransaction(_transactions, _oldState, newState) {
    const infos = getFoldedHeadingInfos(newState);
    if (infos.length === 0) return null;
    const { from, to } = newState.selection;
    const drop = new Set<number>();
    // Any fold whose hidden range overlaps the selection (collapsed caret in a
    // hidden block or a selection spanning one) must unfold, so a caret or
    // selection can never remain inside hidden content. Nested folds that both
    // overlap unfold together in one appended transaction.
    for (const info of infos) {
      if (from < info.rangeEnd && to > info.rangeStart) drop.add(info.pos);
    }
    if (drop.size === 0) return null;
    return newState.tr.setMeta(headingFoldKey, {
      unfoldPositions: [...drop],
    } satisfies HeadingFoldMeta);
  },
  props: {
    decorations(state) {
      const infos = getFoldedHeadingInfos(state);
      if (infos.length === 0) return DecorationSet.empty;
      const decorations: Decoration[] = [];
      const hiddenSeen = new Set<string>();
      for (const info of infos) {
        for (const range of blockRangesInFold(state.doc, info)) {
          const key = `${range.from}:${range.to}`;
          if (hiddenSeen.has(key)) continue;
          hiddenSeen.add(key);
          decorations.push(
            Decoration.node(range.from, range.to, {
              class: "md-fold-hidden",
            }),
          );
        }
        decorations.push(
          Decoration.widget(
            info.headingContentEnd,
            (view) => buildFoldHint(view, info.pos, info.blockCount),
            {
              side: 1,
              key: `heading-fold-hint-${info.pos}-${info.blockCount}`,
              ignoreSelection: true,
            },
          ),
        );
      }
      decorations.sort((a, b) => a.from - b.from);
      return DecorationSet.create(state.doc, decorations);
    },
    handleKeyDown(view, event) {
      if (event.isComposing || event.keyCode === 229) return false;
      if (event.key !== "Escape" && event.key !== "Delete" && event.key !== "Backspace") {
        return false;
      }
      if (event.key === "Escape" && options.suppressEscape?.()) return false;
      const handled = handleHeadingFoldKey(view, event);
      if (handled) {
        event.preventDefault();
        event.stopPropagation();
      }
      return handled;
    },
  },
  });
}

function dispatchFoldMeta(
  view: EditorView,
  meta: HeadingFoldMeta,
  selection?: { from: number; to?: number },
): void {
  const tr = view.state.tr;
  if (selection) {
    tr.setSelection(TextSelection.create(tr.doc, selection.from, selection.to ?? selection.from));
  }
  tr.setMeta(headingFoldKey, meta);
  tr.setMeta("addToHistory", false);
  view.dispatch(tr);
}

/** Fold or unfold the top-level heading at `pos`. View-layer only. */
export function toggleHeadingFold(view: EditorView, pos: number): void {
  const state = view.state;
  if (!isHeadingFoldable(state.doc, pos)) return;
  const folded = isHeadingFolded(state, pos);
  if (folded) {
    dispatchFoldMeta(view, { togglePos: pos });
    return;
  }
  const info = computeHeadingFold(state.doc, pos);
  if (!info) return;
  const sel = state.selection;
  const insideHidden = sel.from < info.rangeEnd && sel.to > info.rangeStart;
  // Moving the caret to the heading end while folding keeps selection out of
  // the hidden range in the same transaction.
  if (insideHidden) {
    dispatchFoldMeta(view, { togglePos: pos }, { from: info.headingContentEnd });
  } else {
    dispatchFoldMeta(view, { togglePos: pos });
  }
}

/** Drop all folds, e.g. when switching to another document/tab. */
export function resetHeadingFolds(view: EditorView): void {
  if (view.state && headingFoldKey.getState(view.state)?.folds.length === 0) {
    return;
  }
  const tr = view.state.tr.setMeta(headingFoldKey, { reset: true });
  tr.setMeta("addToHistory", false);
  view.dispatch(tr);
}

/** Unfold the single top-level heading fold at `pos`. */
export function unfoldHeadingFold(view: EditorView, pos: number): void {
  if (!isHeadingFolded(view.state, pos)) return;
  dispatchFoldMeta(view, { unfoldPositions: [pos] });
}

/** Unfold every fold overlapping [from, to], revealing the target range. */
export function unfoldHeadingFoldsForRange(
  view: EditorView,
  from: number,
  to: number,
): boolean {
  const positions = unfoldPositionsForRange(view.state, from, to);
  if (positions.length === 0) return false;
  dispatchFoldMeta(view, { unfoldPositions: positions });
  return true;
}

function headingPosForEndOfCaret(state: EditorState): number | null {
  const { selection } = state;
  if (!selection.empty) return null;
  const $from = selection.$from;
  if ($from.parent.type.name !== "heading") return null;
  if ($from.parentOffset !== $from.parent.content.size) return null;
  if ($from.depth !== 1) return null;
  return $from.before(1);
}

/**
 * Content start of the first textblock inside the top-level node at
 * `blockPos`. A list's first item paragraph counts as the block start; the
 * second item or any deeper nested later block does not.
 */
function firstTextblockContentStart(doc: PMNode, blockPos: number): number | null {
  let node: PMNode | null = doc.nodeAt(blockPos);
  let pos = blockPos;
  while (node && !node.isTextblock) {
    const first = node.firstChild;
    if (!first) return null;
    pos += 1;
    node = first;
  }
  return node ? pos + 1 : null;
}

/**
 * Shared key guard for folded headings. Handles Escape (unfold innermost
 * heading fold), Delete at a folded heading's text end, and Backspace at the
 * start of the first visible block right after a hidden range. The handled key
 * is swallowed so the document is never modified.
 */
export function handleHeadingFoldKey(
  view: EditorView,
  event: KeyboardEvent,
): boolean {
  // Mod+Delete/Mod+Backspace are bound by ProseMirror to block deletion and
  // joining; keep them guarded so folded/hidden blocks can never be edited
  // invisibly. Mod+Escape belongs to other shortcuts and is left alone.
  if (
    event.key === "Escape" &&
    (event.ctrlKey || event.metaKey || event.altKey)
  ) {
    return false;
  }
  const state = view.state;
  const infos = getFoldedHeadingInfos(state);
  if (infos.length === 0) return false;

  if (event.key === "Escape") {
    const { from, to } = state.selection;
    let innermost: HeadingFoldInfo | null = null;
    for (const info of infos) {
      const insideHeading = from >= info.pos && to <= info.headingEnd;
      if (!insideHeading) continue;
      if (!innermost || info.pos > innermost.pos) innermost = info;
    }
    if (!innermost) return false;
    dispatchFoldMeta(view, { unfoldPositions: [innermost.pos] });
    return true;
  }

  if (event.key === "Delete") {
    const headingPos = headingPosForEndOfCaret(state);
    if (headingPos == null) return false;
    if (!infos.some((info) => info.pos === headingPos)) return false;
    dispatchFoldMeta(view, { unfoldPositions: [headingPos] });
    return true;
  }

  if (event.key === "Backspace") {
    if (!state.selection.empty) return false;
    const caret = state.selection.from;
    const adjacent = infos
      .filter(
        (info) => firstTextblockContentStart(state.doc, info.rangeEnd) === caret,
      )
      .map((info) => info.pos);
    if (adjacent.length === 0) return false;
    dispatchFoldMeta(view, { unfoldPositions: adjacent });
    return true;
  }

  return false;
}

/** Small helper used by tests and block handles to know if a block is foldable. */
export function foldableHeadingInfos(doc: PMNode): HeadingFoldInfo[] {
  const infos: HeadingFoldInfo[] = [];
  for (const pos of discoverFoldablePositions(doc)) {
    const info = computeHeadingFold(doc, pos);
    if (info) infos.push(info);
  }
  return infos;
}

export const HeadingFold = Extension.create<HeadingFoldOptions>({
  name: "headingFold",
  // Run before StarterKit's base keymap so Delete/Backspace/Escape guards win.
  priority: 1000,
  addOptions() {
    return { suppressEscape: () => false };
  },
  addProseMirrorPlugins() {
    return [createHeadingFoldPlugin(this.options)];
  },
});
