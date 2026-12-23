import { describe, expect, it } from "vitest";
import {
  computeActiveHeadingIndex,
  FOLD_HIDDEN_SELECTOR,
  type ScrollSpyHeading,
} from "./headingScrollSpy";

function rect(top: number, width = 100, height = 20): DOMRect {
  return {
    x: 0,
    y: top,
    top,
    left: 0,
    right: width,
    bottom: top + height,
    width,
    height,
    toJSON: () => ({}),
  } as DOMRect;
}

function heading(
  top: number,
  options: { hidden?: boolean; width?: number; height?: number } = {},
): ScrollSpyHeading {
  const box = rect(top, options.width ?? 100, options.height ?? 20);
  return {
    closest: (selector: string) =>
      options.hidden && selector === FOLD_HIDDEN_SELECTOR
        ? ({} as Element)
        : null,
    getBoundingClientRect: () => box,
  };
}

describe("computeActiveHeadingIndex", () => {
  it("skips headings hidden by a fold (including ancestors) and keeps document-order indexes", () => {
    const elements = [
      heading(10),
      heading(20, { hidden: true }),
      heading(30, { hidden: true }),
      heading(40),
    ];
    // Top threshold past every heading: the last *visible* heading wins and
    // reports its original outline index (3), not its filtered position (1).
    expect(computeActiveHeadingIndex(elements, 80)).toBe(3);
    expect(computeActiveHeadingIndex(elements, 15)).toBe(0);
    // A hidden heading below the threshold never advances the active index.
    expect(computeActiveHeadingIndex([heading(10), heading(30, { hidden: true })], 80)).toBe(0);
  });

  it("returns -1 when every heading is fold-hidden", () => {
    const elements = [
      heading(10, { hidden: true }),
      heading(20, { hidden: true }),
    ];
    expect(computeActiveHeadingIndex(elements, 80)).toBe(-1);
  });

  it("skips headings that collapsed to a zero-size box", () => {
    const elements = [
      heading(10),
      heading(20),
      heading(30, { width: 0, height: 0 }),
    ];
    expect(computeActiveHeadingIndex(elements, 80)).toBe(1);
    // Only a fully collapsed box is skipped: one nonzero dimension still counts.
    const partiallySized = [
      heading(10),
      heading(20, { width: 0, height: 20 }),
      heading(30, { width: 100, height: 0 }),
    ];
    expect(computeActiveHeadingIndex(partiallySized, 80)).toBe(2);
  });

  it("reports 3 after folding the first heading when scrolled onto the last one", () => {
    // A(0) folded: B(1) and C(2) are hidden, D(3) is still visible above the
    // threshold. Must report D's original index 3, never 1 or 2.
    const elements = [
      heading(10),
      heading(20, { hidden: true }),
      heading(30, { hidden: true }),
      heading(40),
    ];
    const index = computeActiveHeadingIndex(elements, 45);
    expect(index).toBe(3);
    expect(index).not.toBe(1);
  });

  it("matches the old top-most-above-threshold logic when nothing is folded", () => {
    const elements = [heading(10), heading(60), heading(200)];
    expect(computeActiveHeadingIndex(elements, 5)).toBe(-1);
    expect(computeActiveHeadingIndex(elements, 10)).toBe(0);
    expect(computeActiveHeadingIndex(elements, 60)).toBe(1);
    expect(computeActiveHeadingIndex(elements, 260)).toBe(2);
  });
});
