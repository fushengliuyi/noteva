// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { BlockSelectionOverlay } from "./BlockSelectionOverlay";

beforeAll(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  container?.remove();
  container = null;
  document.querySelectorAll(".block-selection-layer").forEach((el) => el.remove());
});

function renderOverlay(visible: boolean) {
  if (!root) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  }
  act(() => {
    root?.render(
      createElement(BlockSelectionOverlay, {
        visible,
        rects: [
          {
            index: 0,
            pos: 0,
            left: 120,
            top: 80,
            width: 400,
            height: 42,
          },
          {
            index: 2,
            pos: 12,
            left: 120,
            top: 170,
            width: 400,
            height: 20,
          },
        ],
      }),
    );
  });
}

describe("BlockSelectionOverlay", () => {
  it("renders selected block rectangles through a body portal", () => {
    renderOverlay(true);
    const layer = document.querySelector(".block-selection-layer");
    expect(layer).not.toBeNull();
    expect(layer?.parentElement).toBe(document.body);
    expect(layer?.getAttribute("aria-hidden")).toBe("true");
    const rects = document.querySelectorAll(".block-selection-rect");
    expect(rects).toHaveLength(2);
    expect(rects[0].getAttribute("data-pos")).toBe("0");
    expect(rects[1].getAttribute("data-pos")).toBe("12");
    const style = (rects[1] as HTMLElement).style;
    expect(style.left).toBe("120px");
    expect(style.top).toBe("170px");
    expect(style.width).toBe("400px");
    expect(style.height).toBe("20px");
  });

  it("renders nothing when hidden", () => {
    renderOverlay(false);
    expect(document.querySelector(".block-selection-layer")).toBeNull();
    expect(document.querySelector(".block-selection-rect")).toBeNull();
  });
});
