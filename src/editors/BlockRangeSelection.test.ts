import { describe, expect, it } from "vitest";
import {
  blockRangeFromPositions,
  blockRangePositions,
  clampBlockIndex,
  extendBlockRange,
  indexAtPosition,
  normalizeBlockRange,
  rangeFromHandleClick,
  selectAllBlocks,
  selectedBlockIndices,
  stepBlockRange,
  type BlockDocLike,
} from "./BlockRangeSelection";

function docOf(sizes: number[]): BlockDocLike {
  return {
    childCount: sizes.length,
    child: (index: number) => ({ nodeSize: sizes[index] }),
  };
}

describe("BlockRangeSelection", () => {
  it("normalizes single-block, downward and upward ranges", () => {
    expect(normalizeBlockRange(2, 2, 5)).toEqual({
      anchorIndex: 2,
      headIndex: 2,
      fromIndex: 2,
      toIndex: 2,
    });
    expect(normalizeBlockRange(1, 3, 5)).toEqual({
      anchorIndex: 1,
      headIndex: 3,
      fromIndex: 1,
      toIndex: 3,
    });
    // Dragging upward keeps anchor/head direction but normalizes the span.
    expect(normalizeBlockRange(3, 1, 5)).toEqual({
      anchorIndex: 3,
      headIndex: 1,
      fromIndex: 1,
      toIndex: 3,
    });
    // Dragging back to the anchor collapses to a single block.
    expect(normalizeBlockRange(2, 2, 5)?.fromIndex).toBe(2);
    expect(normalizeBlockRange(2, 2, 5)?.toIndex).toBe(2);
  });

  it("handles an empty document and clamps indices at the edges", () => {
    expect(normalizeBlockRange(0, 0, 0)).toBeNull();
    expect(selectAllBlocks(docOf([]))).toBeNull();
    expect(clampBlockIndex(-3, 4)).toBe(0);
    expect(clampBlockIndex(99, 4)).toBe(3);
    expect(clampBlockIndex(Number.NaN, 4)).toBe(0);
    expect(clampBlockIndex(2, 0)).toBe(0);
    expect(normalizeBlockRange(-1, 99, 4)).toEqual({
      anchorIndex: 0,
      headIndex: 3,
      fromIndex: 0,
      toIndex: 3,
    });
  });

  it("converts ranges to ProseMirror child offsets and back", () => {
    const doc = docOf([3, 2, 4]);
    expect(blockRangePositions(doc, normalizeBlockRange(1, 1, 3)!)).toEqual({
      fromPos: 3,
      toPos: 5,
    });
    expect(blockRangePositions(doc, normalizeBlockRange(0, 2, 3)!)).toEqual({
      fromPos: 0,
      toPos: 9,
    });
    expect(blockRangeFromPositions(doc, 3, 6)).toEqual({
      anchorIndex: 1,
      headIndex: 2,
      fromIndex: 1,
      toIndex: 2,
    });
    expect(blockRangeFromPositions(doc, 9, 0)).toEqual({
      anchorIndex: 2,
      headIndex: 0,
      fromIndex: 0,
      toIndex: 2,
    });
    // Boundaries belong to the following block; document end belongs to last.
    expect(indexAtPosition(docOf([5, 5, 5]), 0)).toBe(0);
    expect(indexAtPosition(docOf([5, 5, 5]), 4)).toBe(0);
    expect(indexAtPosition(docOf([5, 5, 5]), 5)).toBe(1);
    expect(indexAtPosition(docOf([5, 5, 5]), 10)).toBe(2);
    expect(indexAtPosition(docOf([5, 5, 5]), 15)).toBe(2);
    expect(indexAtPosition(docOf([]), 0)).toBeNull();
    expect(indexAtPosition(docOf([5]), 99)).toBeNull();
    expect(blockRangeFromPositions(docOf([]), 0, 0)).toBeNull();
  });

  it("steps the head, clamps at edges and flips direction past the anchor", () => {
    const single = normalizeBlockRange(2, 2, 5)!;
    const down = stepBlockRange(single, 1, 5);
    expect(down).toEqual({
      anchorIndex: 2,
      headIndex: 3,
      fromIndex: 2,
      toIndex: 3,
    });
    // Head moves back through the anchor and past it without moving anchor.
    const up = stepBlockRange(single, -1, 5);
    expect(up).toEqual({
      anchorIndex: 2,
      headIndex: 1,
      fromIndex: 1,
      toIndex: 2,
    });
    const top = normalizeBlockRange(0, 0, 5)!;
    expect(stepBlockRange(top, -1, 5)).toEqual(top);
    const bottom = normalizeBlockRange(4, 4, 5)!;
    expect(stepBlockRange(bottom, 1, 5)).toEqual(bottom);
    // Non-single ranges keep the anchor fixed while head shrinks.
    const range = normalizeBlockRange(1, 3, 5)!;
    expect(stepBlockRange(range, -1, 5)).toEqual({
      anchorIndex: 1,
      headIndex: 2,
      fromIndex: 1,
      toIndex: 2,
    });
    expect(extendBlockRange(range, 4, 5)).toEqual({
      anchorIndex: 1,
      headIndex: 4,
      fromIndex: 1,
      toIndex: 4,
    });
    expect(extendBlockRange(normalizeBlockRange(3, 3, 5)!, 1, 5)).toEqual({
      anchorIndex: 3,
      headIndex: 1,
      fromIndex: 1,
      toIndex: 3,
    });
  });

  it("builds ranges from handle clicks with anchor, cursor and toggle-off", () => {
    const doc = docOf([3, 3, 3, 3]);
    expect(rangeFromHandleClick(doc, 2, { anchorIndex: null })).toEqual({
      anchorIndex: 2,
      headIndex: 2,
      fromIndex: 2,
      toIndex: 2,
    });
    expect(rangeFromHandleClick(doc, 3, { anchorIndex: 1 })).toEqual({
      anchorIndex: 1,
      headIndex: 3,
      fromIndex: 1,
      toIndex: 3,
    });
    expect(rangeFromHandleClick(doc, 0, { anchorIndex: 2 })).toEqual({
      anchorIndex: 2,
      headIndex: 0,
      fromIndex: 0,
      toIndex: 2,
    });
    // Existing single-block selection toggles off when clicked again.
    expect(
      rangeFromHandleClick(doc, 2, { anchorIndex: 2, toggleOff: true }),
    ).toBeNull();
    // Without a selection, anchor comes from the caret position.
    expect(
      rangeFromHandleClick(doc, 1, { anchorIndex: null, anchorPos: 4 }),
    ).toEqual({
      anchorIndex: 1,
      headIndex: 1,
      fromIndex: 1,
      toIndex: 1,
    });
    expect(
      rangeFromHandleClick(doc, 2, { anchorIndex: null, anchorPos: 1 }),
    ).toEqual({
      anchorIndex: 0,
      headIndex: 2,
      fromIndex: 0,
      toIndex: 2,
    });
    expect(rangeFromHandleClick(docOf([]), 0, { anchorIndex: null })).toBeNull();
  });

  it("selects all blocks and lists selected indices", () => {
    expect(selectAllBlocks(docOf([3, 3, 3]))).toEqual({
      anchorIndex: 0,
      headIndex: 2,
      fromIndex: 0,
      toIndex: 2,
    });
    expect(selectAllBlocks(docOf([3]))).toEqual({
      anchorIndex: 0,
      headIndex: 0,
      fromIndex: 0,
      toIndex: 0,
    });
    expect(
      selectedBlockIndices(normalizeBlockRange(3, 1, 6)!),
    ).toEqual([1, 2, 3]);
    expect(
      selectedBlockIndices(normalizeBlockRange(2, 2, 6)!),
    ).toEqual([2]);
  });
});
