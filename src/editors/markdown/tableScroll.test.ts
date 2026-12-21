import { describe, expect, it } from "vitest";
import {
  TABLE_WHEEL_LINE_PX,
  TABLE_WHEEL_PAGE_PX,
  resolveTableWheelScroll,
  type TableWheelScrollInput,
} from "./tableScroll";

const overflowingTable: TableWheelScrollInput = {
  deltaX: 0,
  deltaY: 120,
  deltaMode: 0,
  shiftKey: true,
  scrollLeft: 100,
  scrollWidth: 900,
  clientWidth: 600,
};

describe("resolveTableWheelScroll", () => {
  it("scrolls an overflowing table horizontally on Shift + vertical wheel", () => {
    expect(resolveTableWheelScroll(overflowingTable)).toEqual({
      consume: true,
      deltaPx: 120,
      nextScrollLeft: 220,
    });
  });

  it("scrolls left on negative vertical deltas", () => {
    expect(
      resolveTableWheelScroll({
        ...overflowingTable,
        deltaY: -80,
        scrollLeft: 200,
      }),
    ).toEqual({
      consume: true,
      deltaPx: -80,
      nextScrollLeft: 120,
    });
  });

  it("clamps the result to the scrollable range", () => {
    // maxScrollLeft = 900 - 600 = 300
    expect(
      resolveTableWheelScroll({ ...overflowingTable, deltaY: 500 }),
    ).toEqual({
      consume: true,
      deltaPx: 500,
      nextScrollLeft: 300,
    });
    expect(
      resolveTableWheelScroll({
        ...overflowingTable,
        deltaY: -500,
        scrollLeft: 50,
      }),
    ).toEqual({
      consume: true,
      deltaPx: -500,
      nextScrollLeft: 0,
    });
  });

  it("still consumes Shift + wheel at either scroll boundary", () => {
    // At the right edge the table cannot move further, but the page must not
    // jump vertically while the pointer hovers the horizontally scrolled table.
    expect(
      resolveTableWheelScroll({
        ...overflowingTable,
        deltaY: 120,
        scrollLeft: 300,
      }),
    ).toEqual({ consume: true, deltaPx: 120, nextScrollLeft: 300 });
    expect(
      resolveTableWheelScroll({
        ...overflowingTable,
        deltaY: -120,
        scrollLeft: 0,
      }),
    ).toEqual({ consume: true, deltaPx: -120, nextScrollLeft: 0 });
  });

  it("ignores narrow tables that do not overflow", () => {
    expect(
      resolveTableWheelScroll({
        ...overflowingTable,
        scrollLeft: 0,
        scrollWidth: 600,
        clientWidth: 600,
      }),
    ).toEqual({ consume: false, deltaPx: 0, nextScrollLeft: 0 });
  });

  it("treats sub-pixel overflow within the tolerance as non-overflowing", () => {
    expect(
      resolveTableWheelScroll({
        ...overflowingTable,
        scrollLeft: 0,
        scrollWidth: 600.75,
        clientWidth: 600,
      }).consume,
    ).toBe(false);
    // A real 2px overflow is still scrollable.
    expect(
      resolveTableWheelScroll({
        ...overflowingTable,
        scrollLeft: 0,
        scrollWidth: 602,
        clientWidth: 600,
      }),
    ).toEqual({ consume: true, deltaPx: 120, nextScrollLeft: 2 });
  });

  it("leaves ordinary vertical wheel scrolling to the document", () => {
    expect(
      resolveTableWheelScroll({ ...overflowingTable, shiftKey: false }),
    ).toEqual({ consume: false, deltaPx: 0, nextScrollLeft: 100 });
  });

  it("never intercepts native horizontal deltas (trackpad swipe)", () => {
    expect(
      resolveTableWheelScroll({
        ...overflowingTable,
        deltaX: -60,
        deltaY: 120,
        shiftKey: false,
      }),
    ).toEqual({ consume: false, deltaPx: 0, nextScrollLeft: 100 });
    // Platforms that already map Shift+wheel to deltaX rely on native scroll;
    // intercepting here would double-scroll or invert the gesture.
    expect(
      resolveTableWheelScroll({
        ...overflowingTable,
        deltaX: 60,
        deltaY: 0,
        shiftKey: true,
      }),
    ).toEqual({ consume: false, deltaPx: 0, nextScrollLeft: 100 });
  });

  it("ignores Shift + a wheel event with no vertical delta", () => {
    expect(
      resolveTableWheelScroll({ ...overflowingTable, deltaY: 0 }),
    ).toEqual({ consume: false, deltaPx: 0, nextScrollLeft: 100 });
  });

  it("normalizes line and page delta modes to pixels", () => {
    expect(
      resolveTableWheelScroll({
        ...overflowingTable,
        deltaY: 2,
        deltaMode: 1,
      }),
    ).toEqual({
      consume: true,
      deltaPx: 2 * TABLE_WHEEL_LINE_PX,
      nextScrollLeft: 100 + 2 * TABLE_WHEEL_LINE_PX,
    });
    expect(
      resolveTableWheelScroll({
        ...overflowingTable,
        deltaY: 1,
        deltaMode: 2,
      }),
    ).toEqual({
      consume: true,
      deltaPx: TABLE_WHEEL_PAGE_PX,
      nextScrollLeft: 300,
    });
  });

  it("ignores non-finite deltas and measurements without throwing", () => {
    expect(
      resolveTableWheelScroll({ ...overflowingTable, deltaY: Number.NaN })
        .consume,
    ).toBe(false);
    expect(
      resolveTableWheelScroll({ ...overflowingTable, deltaY: Infinity }).consume,
    ).toBe(false);
    expect(
      resolveTableWheelScroll({
        ...overflowingTable,
        scrollWidth: Number.NaN,
      }).consume,
    ).toBe(false);
  });

  it("normalizes a stale or fractional scrollLeft before applying the delta", () => {
    expect(
      resolveTableWheelScroll({
        ...overflowingTable,
        scrollLeft: 9999,
        deltaY: -50,
      }),
    ).toEqual({ consume: true, deltaPx: -50, nextScrollLeft: 250 });
    expect(
      resolveTableWheelScroll({
        ...overflowingTable,
        scrollLeft: 100.5,
        deltaY: 40.25,
      }),
    ).toEqual({ consume: true, deltaPx: 40.25, nextScrollLeft: 140.75 });
  });
});
