// @vitest-environment node
import { describe, expect, it } from "vitest";
import { planColumnRanges, positionAtColumnX, type ColumnRowGeometry } from "./index";

function row(
  start: number,
  text: string,
  x0 = 0,
  width = 10,
  extra: Partial<ColumnRowGeometry> = {},
): ColumnRowGeometry {
  const cells = Array.from(text).map((_, i) => ({
    centreX: x0 + i * width + width / 2,
    from: start + i,
    to: start + i + 1,
  }));
  return { from: start, to: start + text.length, cells, ...extra };
}

describe("planColumnRanges", () => {
  it("covers chars whose visual centre lies in [minX, maxX] on one row", () => {
    // centres: 5, 15, 25, 35, 45
    const out = planColumnRanges([row(1, "abcde")], 10, 40);
    expect(out).toEqual({
      ranges: [{ from: 2, to: 5 }], // chars b(15), c(25), d(35)
      degenerate: true,
    });
  });

  it("produces one range per row across multiple rows", () => {
    const rows = [row(1, "abcde"), row(10, "fghij"), row(20, "klmno")];
    const out = planColumnRanges(rows, 10, 30);
    expect(out.ranges).toEqual([
      { from: 2, to: 4 },
      { from: 11, to: 13 },
      { from: 21, to: 23 },
    ]);
    expect(out.degenerate).toBe(false);
  });

  it("puts an empty caret on empty rows", () => {
    const rows = [row(1, "abc"), { from: 8, to: 8, cells: [] }, row(12, "def")];
    const out = planColumnRanges(rows, 0, 25);
    expect(out.ranges).toEqual([
      { from: 1, to: 4 },
      { from: 8, to: 8 },
      { from: 12, to: 15 },
    ]);
  });

  it("skips rows marked skipped (tables, atomic blocks, hidden folds)", () => {
    const rows = [
      row(1, "abc"),
      row(8, "xyz", 0, 10, { skipped: true }),
      row(15, "def"),
    ];
    const out = planColumnRanges(rows, 0, 25);
    expect(out.ranges).toEqual([
      { from: 1, to: 4 },
      { from: 15, to: 18 },
    ]);
  });

  it("omits a row when no char centre falls inside the column", () => {
    const rows = [
      row(1, "abc"),
      row(8, "xyz", 100, 10), // centres 105..125, outside 0..25
      row(15, "def"),
    ];
    const out = planColumnRanges(rows, 0, 25);
    expect(out.ranges).toEqual([
      { from: 1, to: 4 },
      { from: 15, to: 18 },
    ]);
  });

  it("returns no range when the column starts after the row end", () => {
    const out = planColumnRanges([row(1, "abc")], 100, 120);
    expect(out.ranges).toEqual([]);
    expect(out.degenerate).toBe(true);
  });

  it("includes chars when the column starts before the first char", () => {
    const out = planColumnRanges([row(1, "abcde"), row(10, "fghij")], -50, 15);
    expect(out.ranges).toEqual([
      { from: 1, to: 3 },
      { from: 10, to: 12 },
    ]);
  });

  it("ends at the last char when the column extends beyond the row", () => {
    const out = planColumnRanges([row(1, "abcde"), row(10, "fghij")], 30, 500);
    expect(out.ranges).toEqual([
      { from: 4, to: 6 },
      { from: 13, to: 15 },
    ]);
  });

  it("flags degenerate when only one range results", () => {
    expect(planColumnRanges([row(1, "abc")], 0, 25).degenerate).toBe(true);
  });

  it("is not degenerate with two ranges", () => {
    expect(
      planColumnRanges([row(1, "ab"), row(10, "cd")], 0, 20).degenerate,
    ).toBe(false);
  });

  it("sorts ranges by document position", () => {
    const rows = [row(30, "abc"), row(5, "def")];
    expect(planColumnRanges(rows, 0, 20).ranges).toEqual([
      { from: 5, to: 7 },
      { from: 30, to: 32 },
    ]);
  });

  it("accepts minX/maxX in reversed order", () => {
    const out = planColumnRanges([row(1, "abcde")], 40, 10);
    expect(out.ranges).toEqual([{ from: 2, to: 5 }]);
  });

  it("treats a swapped geometry range as the same rectangle", () => {
    const a = planColumnRanges([row(1, "abcde"), row(8, "fghij")], 10, 40);
    const b = planColumnRanges([row(1, "abcde"), row(8, "fghij")], 40, 10);
    expect(a).toEqual(b);
  });

  it("returns empty for empty rows", () => {
    expect(planColumnRanges([], 0, 10)).toEqual({ ranges: [], degenerate: true });
  });

  it("positionAtColumnX picks the first cell at or after the target", () => {
    const r = row(1, "abcde");
    expect(positionAtColumnX(r, 14)).toBe(2); // centre 15 -> char b
    expect(positionAtColumnX(r, -10)).toBe(1);
    expect(positionAtColumnX(r, 999)).toBe(5); // closest fallback
    expect(positionAtColumnX({ from: 9, to: 9, cells: [] }, 5)).toBe(9);
    expect(positionAtColumnX({ ...r, skipped: true }, 5)).toBeNull();
  });
});
