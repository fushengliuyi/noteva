/**
 * Geometry for swapping one block with its immediate sibling (Alt+↑/↓).
 *
 * The editor command deletes the block first and then reinserts it, so every
 * position here is expressed in the transaction's coordinates *after* that
 * deletion: `insertPos` and `caret` already account for the shift.
 */
export interface SiblingMovePlan {
  /** Range of the moved block (before-coordinates: the block itself). */
  from: number;
  to: number;
  /** Start of the reinserted block once it has been deleted. */
  insertPos: number;
  /** Caret position after the move, preserving the offset inside the block. */
  caret: number;
}

export interface SiblingMoveInput {
  /** Index of the moving block among its parent's children. */
  index: number;
  /** The parent's child count. */
  count: number;
  /** -1 moves up (before the previous sibling), 1 moves down. */
  delta: -1 | 1;
  /** Document position just before the moving block. */
  nodeStart: number;
  /** The moving block's `nodeSize`. */
  nodeSize: number;
  /** Caret offset measured from `nodeStart`. */
  offsetInNode: number;
  /** `nodeSize` of the previous sibling (only needed when delta is -1). */
  prevSize?: number;
  /** `nodeSize` of the next sibling (only needed when delta is 1). */
  nextSize?: number;
}

/**
 * Plan a sibling swap, or null when the block sits at the edge (first block
 * moving up, last block moving down) or the inputs are inconsistent.
 */
export function planSiblingMove(input: SiblingMoveInput): SiblingMovePlan | null {
  const { index, count, delta, nodeStart, nodeSize, offsetInNode } = input;
  if (!Number.isInteger(index) || !Number.isInteger(count)) return null;
  if (count <= 0 || index < 0 || index >= count) return null;
  if (delta !== -1 && delta !== 1) return null;
  const target = index + delta;
  if (target < 0 || target >= count) return null;

  const from = nodeStart;
  const to = from + nodeSize;
  let insertPos: number;
  if (delta < 0) {
    const prevSize = input.prevSize ?? 0;
    if (prevSize <= 0) return null;
    // The previous sibling now starts the pair: insert at its old start.
    insertPos = from - prevSize;
  } else {
    const nextSize = input.nextSize ?? 0;
    if (nextSize <= 0) return null;
    // After deletion the next sibling starts at `from`; insert after it.
    insertPos = from + nextSize;
  }
  return { from, to, insertPos, caret: insertPos + offsetInNode };
}
