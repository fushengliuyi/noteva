// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { BlockHandleOverlay } from "./BlockHandleOverlay";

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
  document.querySelectorAll(".block-handle, .fold-anchor").forEach((el) => el.remove());
});

function renderOverlay(visible: boolean) {
  if (!root) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  }
  const noop = vi.fn();
  act(() => {
    root?.render(
      createElement(BlockHandleOverlay, {
        blockHandle: {
          pos: 0,
          top: 50,
          left: 337,
          fold: { pos: 0, folded: true },
        },
        blockMenu: null,
        blockDropLine: null,
        readOnly: false,
        immersiveFocus: false,
        visible,
        menuBlockIndex: 0,
        menuBlockCount: 2,
        menuBlockIsTextblock: true,
        foldAnchors: [{ pos: 6, top: 100, left: 337 }],
        onToggleFold: noop,
        onBlockHandleLeave: noop,
        onPlusClick: noop,
        onOpenBlockMenu: noop,
        onStartBlockDrag: noop,
        onEndBlockDrag: noop,
        convertBlock: noop,
        insertBlockFromMenu: noop,
        duplicateBlock: noop,
        moveBlockByMenu: noop,
        insertParagraphBelow: noop,
        copyBlockMarkdown: vi.fn(async () => {}),
        deleteBlock: noop,
      }),
    );
  });
}

describe("BlockHandleOverlay visibility gating", () => {
  it("renders no hover handle or persistent fold portal while hidden and restores them when visible", () => {
    renderOverlay(false);
    expect(document.querySelector(".block-handle")).toBeNull();
    expect(document.querySelector(".fold-anchor")).toBeNull();

    // Background-tab portals must not exist at all (no stale fixed arrows).
    expect(document.body.querySelector(".fold-toggle-btn")).toBeNull();

    renderOverlay(true);
    expect(document.querySelector(".block-handle")).not.toBeNull();
    expect(document.querySelector(".fold-anchor")).not.toBeNull();
    expect(document.querySelectorAll(".fold-anchor")).toHaveLength(1);

    renderOverlay(false);
    expect(document.querySelector(".block-handle")).toBeNull();
    expect(document.querySelector(".fold-anchor")).toBeNull();
  });
});
