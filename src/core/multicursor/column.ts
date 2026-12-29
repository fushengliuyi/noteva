import type { ColumnPlan, ColumnRowGeometry, DocRange } from "./types";

/**
 * Plan a rectangular column selection from per-row visual geometry.
 *
 * Each row contributes `[first char whose centre >= minX, last char whose
 * centre <= maxX]`. Empty rows contribute a caret at the row position; skipped
 * rows (tables, atomic blocks, hidden folds) contribute nothing; rows with no
 * char inside the column also contribute nothing. Ranges are returned in
 * document order and `degenerate` is true when fewer than two ranges result
 * (the caller then falls back to a normal single selection).
 */
export function planColumnRanges(
  rows: readonly ColumnRowGeometry[],
  minX: number,
  maxX: number,
): ColumnPlan {
  const left = Math.min(minX, maxX);
  const right = Math.max(minX, maxX);
  const ranges: DocRange[] = [];
  for (const row of rows) {
    if (row.skipped) continue;
    if (row.cells.length === 0) {
      ranges.push({ from: row.from, to: row.from });
      continue;
    }
    let first = -1;
    let last = -1;
    for (let i = 0; i < row.cells.length; i += 1) {
      const centre = row.cells[i].centreX;
      if (first < 0 && centre >= left) first = i;
      if (centre <= right) last = i;
    }
    if (first < 0 || last < 0 || first > last) continue;
    const from = row.cells[first].from;
    const to = row.cells[last].to;
    ranges.push({ from, to });
  }
  ranges.sort((a, b) => a.from - b.from || a.to - b.to);
  return { ranges, degenerate: ranges.length < 2 };
}

/**
 * Pick the document position closest to a target visual x inside one row's
 * geometry. Used by `Mod+Alt+ArrowUp/Down` after the adapter builds char cells.
 */
export function positionAtColumnX(
  row: ColumnRowGeometry,
  targetX: number,
): number | null {
  if (row.skipped) return null;
  if (row.cells.length === 0) return row.from;
  let best = row.cells[0].from;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const cell of row.cells) {
    const distance = Math.abs(cell.centreX - targetX);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = cell.from;
    }
    if (cell.centreX >= targetX) return cell.from;
  }
  return best;
}
