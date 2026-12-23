/**
 * Pure helpers for top-level block range selection (issue #50).
 *
 * A block range is a closed interval of top-level document children
 * (`doc.child(0..childCount-1)`). Indices always refer to real document
 * children, so folded/hidden blocks stay in the range and Frontmatter (which
 * is not a ProseMirror node) is never part of it.
 */

export interface BlockRange {
  anchorIndex: number;
  headIndex: number;
  fromIndex: number;
  toIndex: number;
}

export interface BlockPositions {
  fromPos: number;
  toPos: number;
}

/** Minimal structural shape shared by ProseMirror nodes and test stubs. */
export interface BlockDocLike {
  childCount: number;
  child(index: number): { nodeSize: number };
}

export function clampBlockIndex(index: number, childCount: number): number {
  if (childCount <= 0) return 0;
  if (!Number.isFinite(index)) return 0;
  return Math.min(childCount - 1, Math.max(0, Math.trunc(index)));
}

export function normalizeBlockRange(
  anchorIndex: number,
  headIndex: number,
  childCount: number,
): BlockRange | null {
  if (childCount <= 0) return null;
  const anchor = clampBlockIndex(anchorIndex, childCount);
  const head = clampBlockIndex(headIndex, childCount);
  return {
    anchorIndex: anchor,
    headIndex: head,
    fromIndex: Math.min(anchor, head),
    toIndex: Math.max(anchor, head),
  };
}

/**
 * Top-level block offsets use ProseMirror's content positions: the first
 * child starts at offset 0, and child `i` spans
 * `[sum(nodeSize(0..i-1)), sum(nodeSize(0..i)))` — the same convention as
 * `domTopLevelBlocks` / block deletion.
 */
export function blockRangePositions(
  doc: BlockDocLike,
  range: BlockRange,
): BlockPositions {
  const count = doc.childCount;
  if (count <= 0) return { fromPos: 0, toPos: 0 };
  let fromIndex = clampBlockIndex(range.fromIndex, count);
  let toIndex = clampBlockIndex(range.toIndex, count);
  if (fromIndex > toIndex) {
    const swap = fromIndex;
    fromIndex = toIndex;
    toIndex = swap;
  }
  let offset = 0;
  for (let i = 0; i < fromIndex; i += 1) offset += doc.child(i).nodeSize;
  const fromPos = offset;
  for (let i = fromIndex; i <= toIndex; i += 1) {
    offset += doc.child(i).nodeSize;
  }
  return { fromPos, toPos: offset };
}

/**
 * Map a document position to its top-level child index. Boundaries belong to
 * the following block; the very end of the document belongs to the last
 * block. Returns null for an empty document or out-of-document positions.
 */
export function indexAtPosition(doc: BlockDocLike, pos: number): number | null {
  const count = doc.childCount;
  if (count <= 0 || !Number.isFinite(pos)) return null;
  if (pos <= 0) return 0;
  let offset = 0;
  for (let i = 0; i < count; i += 1) {
    const size = doc.child(i).nodeSize;
    if (pos < offset + size) return i;
    offset += size;
  }
  // `pos === doc.content.size` (and the +1 end-of-document convention) sits
  // at the tail of the last child.
  if (pos <= offset + 1) return count - 1;
  return null;
}

export function blockRangeFromPositions(
  doc: BlockDocLike,
  anchorPos: number,
  headPos: number,
): BlockRange | null {
  const anchor = indexAtPosition(doc, anchorPos);
  const head = indexAtPosition(doc, headPos);
  if (anchor === null || head === null) return null;
  return normalizeBlockRange(anchor, head, doc.childCount);
}

export function extendBlockRange(
  range: BlockRange,
  headIndex: number,
  childCount: number,
): BlockRange {
  const next = normalizeBlockRange(range.anchorIndex, headIndex, childCount);
  if (next) return next;
  return normalizeBlockRange(range.anchorIndex, range.headIndex, childCount) ?? {
    anchorIndex: 0,
    headIndex: 0,
    fromIndex: 0,
    toIndex: 0,
  };
}

export function stepBlockRange(
  range: BlockRange,
  delta: -1 | 1,
  childCount: number,
): BlockRange {
  if (childCount <= 0) {
    return {
      anchorIndex: 0,
      headIndex: 0,
      fromIndex: 0,
      toIndex: 0,
    };
  }
  const head = clampBlockIndex(range.headIndex + delta, childCount);
  const next = normalizeBlockRange(range.anchorIndex, head, childCount);
  return (
    next ?? {
      anchorIndex: range.anchorIndex,
      headIndex: range.headIndex,
      fromIndex: range.fromIndex,
      toIndex: range.toIndex,
    }
  );
}

export function rangeFromHandleClick(
  doc: BlockDocLike,
  clickedIndex: number,
  opts: {
    anchorIndex: number | null;
    anchorPos?: number | null;
    toggleOff?: boolean;
  },
): BlockRange | null {
  const count = doc.childCount;
  if (count <= 0) return null;
  const clicked = clampBlockIndex(clickedIndex, count);
  let anchor = opts.anchorIndex;
  if (anchor === null || anchor === undefined) {
    anchor =
      opts.anchorPos !== null && opts.anchorPos !== undefined
        ? indexAtPosition(doc, opts.anchorPos)
        : null;
  }
  if (anchor === null) anchor = clicked;
  else anchor = clampBlockIndex(anchor, count);
  if (opts.toggleOff && anchor === clicked) return null;
  return normalizeBlockRange(anchor, clicked, count);
}

export function selectAllBlocks(doc: BlockDocLike): BlockRange | null {
  const count = doc.childCount;
  if (count <= 0) return null;
  return normalizeBlockRange(0, count - 1, count);
}

export function selectedBlockIndices(range: BlockRange): number[] {
  const from = Math.min(range.fromIndex, range.toIndex);
  const to = Math.max(range.fromIndex, range.toIndex);
  const indices: number[] = [];
  for (let i = from; i <= to; i += 1) indices.push(i);
  return indices;
}
