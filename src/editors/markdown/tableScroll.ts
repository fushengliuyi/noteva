/**
 * Shift+wheel horizontal scrolling for wide TipTap tables.
 *
 * A wide table lives inside its own `.tableWrapper` scroll container. These
 * pure helpers decide what a wheel event should do so the behaviour stays
 * predictable and unit-testable:
 *
 * - Only a horizontally overflowing wrapper is touched; narrow tables keep
 *   the browser's native document scroll.
 * - Native horizontal deltas (trackpad swipe, or platforms that map
 *   Shift+wheel to `deltaX`) are never intercepted or inverted.
 * - On an overflowing wrapper, a plain vertical wheel with Shift held scrolls
 *   the wrapper horizontally and blocks the page from jumping vertically.
 */

/** Pixels per line when `WheelEvent.deltaMode === 1` (DOM_DELTA_LINE). */
export const TABLE_WHEEL_LINE_PX = 40;
/** Pixels per page when `WheelEvent.deltaMode === 2` (DOM_DELTA_PAGE). */
export const TABLE_WHEEL_PAGE_PX = 800;
/** Sub-pixel tolerance: layout rounding can report a fractional overlap gap. */
export const TABLE_SCROLL_OVERFLOW_EPSILON_PX = 1;

export interface TableWheelScrollInput {
  deltaX: number;
  deltaY: number;
  /** `WheelEvent.deltaMode`: 0 = pixels, 1 = lines, 2 = pages. */
  deltaMode?: number;
  shiftKey: boolean;
  scrollLeft: number;
  scrollWidth: number;
  clientWidth: number;
}

export interface TableWheelScrollDecision {
  /** True when the caller should `preventDefault()` and apply `nextScrollLeft`. */
  consume: boolean;
  /** Signed horizontal distance in CSS pixels (0 when not consumed). */
  deltaPx: number;
  /** Clamped `scrollLeft` after applying `deltaPx`. */
  nextScrollLeft: number;
}

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function deltaToPixels(delta: number, deltaMode: number | undefined): number {
  if (!Number.isFinite(delta)) return 0;
  if (deltaMode === 1) return delta * TABLE_WHEEL_LINE_PX;
  if (deltaMode === 2) return delta * TABLE_WHEEL_PAGE_PX;
  return delta;
}

export function resolveTableWheelScroll(
  input: TableWheelScrollInput,
): TableWheelScrollDecision {
  const scrollWidth = Number.isFinite(input.scrollWidth)
    ? Math.max(0, input.scrollWidth)
    : 0;
  const clientWidth = Number.isFinite(input.clientWidth)
    ? Math.max(0, input.clientWidth)
    : 0;
  const maxScrollLeft = Math.max(0, scrollWidth - clientWidth);
  const currentScrollLeft = clamp(
    Number.isFinite(input.scrollLeft) ? input.scrollLeft : 0,
    0,
    maxScrollLeft,
  );
  const ignored: TableWheelScrollDecision = {
    consume: false,
    deltaPx: 0,
    nextScrollLeft: currentScrollLeft,
  };

  if (maxScrollLeft <= TABLE_SCROLL_OVERFLOW_EPSILON_PX) return ignored;

  const deltaX = deltaToPixels(input.deltaX, input.deltaMode);
  // Native horizontal input (trackpad swipe / Shift already mapped to deltaX)
  // scrolls the wrapper on its own — do not intercept or invert it.
  if (deltaX !== 0) return ignored;
  if (!input.shiftKey) return ignored;

  const deltaY = deltaToPixels(input.deltaY, input.deltaMode);
  if (deltaY === 0) return ignored;

  return {
    consume: true,
    deltaPx: deltaY,
    nextScrollLeft: clamp(currentScrollLeft + deltaY, 0, maxScrollLeft),
  };
}
