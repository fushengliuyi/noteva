// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  MAX_MULTI_CURSORS,
  normalizeAnchors,
  normalizeRanges,
  rangesToAnchors,
} from "./index";

const r = (from: number, to: number) => ({ from, to });

describe("normalizeRanges", () => {
  it("sorts by from and dedupes identical ranges", () => {
    const out = normalizeRanges([r(8, 10), r(2, 4), r(8, 10), r(2, 4)]);
    expect(out.ranges).toEqual([r(2, 4), r(8, 10)]);
    expect(out.overflow).toBe(false);
  });

  it("collapses same-position empty cursors to one", () => {
    const out = normalizeRanges([r(5, 5), r(5, 5), r(3, 3)]);
    expect(out.ranges).toEqual([r(3, 3), r(5, 5)]);
  });

  it("merges overlapping ranges", () => {
    expect(normalizeRanges([r(2, 7), r(4, 9)]).ranges).toEqual([r(2, 9)]);
  });

  it("merges touching non-empty ranges", () => {
    expect(normalizeRanges([r(2, 5), r(5, 8)]).ranges).toEqual([r(2, 8)]);
  });

  it("keeps distinct empty cursors separate", () => {
    expect(normalizeRanges([r(1, 1), r(4, 4)]).ranges).toEqual([r(1, 1), r(4, 4)]);
  });

  it("absorbs an empty cursor touching a non-empty range", () => {
    expect(normalizeRanges([r(2, 5), r(5, 5)]).ranges).toEqual([r(2, 5)]);
    expect(normalizeRanges([r(2, 2), r(2, 5)]).ranges).toEqual([r(2, 5)]);
  });

  it("filters invalid positions", () => {
    const out = normalizeRanges(
      [r(-1, 2), r(5, 3), { from: 1.5, to: 2 }, { from: 1, to: 2.2 }, r(0, 4), r(4, 20)],
      undefined,
      { docLength: 10 },
    );
    expect(out.ranges).toEqual([r(0, 4)]);
  });

  it("accepts to equal to docLength boundary", () => {
    expect(
      normalizeRanges([r(8, 10)], undefined, { docLength: 10 }).ranges,
    ).toEqual([r(8, 10)]);
  });

  it("drops extras overlapping a non-empty main selection", () => {
    const out = normalizeRanges([r(2, 6), r(8, 10)], r(4, 8));
    expect(out.ranges).toEqual([r(8, 10)]);
  });

  it("drops an extra that contains the main selection", () => {
    const out = normalizeRanges([r(0, 20), r(3, 3)], r(5, 7));
    expect(out.ranges).toEqual([]);
  });

  it("drops an extra identical to the main selection", () => {
    expect(normalizeRanges([r(5, 7)], r(5, 7)).ranges).toEqual([]);
  });

  it("drops an empty extra inside the main selection", () => {
    expect(normalizeRanges([r(6, 6), r(12, 12)], r(5, 7)).ranges).toEqual([
      r(12, 12),
    ]);
  });

  it("keeps an extra outside the main selection", () => {
    expect(normalizeRanges([r(0, 2), r(9, 11)], r(4, 6)).ranges).toEqual([
      r(0, 2),
      r(9, 11),
    ]);
  });

  it("truncates to MAX_MULTI_CURSORS - 1 extras and flags overflow", () => {
    const input = Array.from({ length: MAX_MULTI_CURSORS + 5 }, (_, i) =>
      r(i * 2, i * 2),
    );
    const out = normalizeRanges(input);
    expect(out.ranges).toHaveLength(MAX_MULTI_CURSORS - 1);
    expect(out.overflow).toBe(true);
    expect(out.ranges[0]).toEqual(r(0, 0));
  });

  it("does not flag overflow at exactly the cap", () => {
    const input = Array.from({ length: MAX_MULTI_CURSORS - 1 }, (_, i) =>
      r(i * 2, i * 2),
    );
    const out = normalizeRanges(input);
    expect(out.ranges).toHaveLength(MAX_MULTI_CURSORS - 1);
    expect(out.overflow).toBe(false);
  });

  it("honours a custom maxExtras", () => {
    const out = normalizeRanges([r(0, 0), r(2, 2), r(4, 4)], undefined, {
      maxExtras: 2,
    });
    expect(out.ranges).toEqual([r(0, 0), r(2, 2)]);
    expect(out.overflow).toBe(true);
  });

  it("returns empty for empty input", () => {
    expect(normalizeRanges([])).toEqual({ ranges: [], overflow: false, total: 0 });
  });

  it("round-trips anchors and normalizes them", () => {
    expect(rangesToAnchors([r(1, 3)])).toEqual([{ anchor: 1, head: 3 }]);
    const out = normalizeAnchors(
      [{ anchor: 3, head: 1 }, { anchor: 1, head: 3 }, { anchor: 9, head: 9 }],
      r(0, 0),
    );
    expect(out.anchors).toEqual([{ anchor: 1, head: 3 }, { anchor: 9, head: 9 }]);
    expect(out.overflow).toBe(false);
  });
});
