// @vitest-environment jsdom
import { act, createElement, type ComponentProps } from "react";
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

type OverlayProps = ComponentProps<typeof BlockHandleOverlay>;

function renderOverlay(visible: boolean, overrides: Partial<OverlayProps> = {}) {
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
        ...overrides,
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

  it("renders the batch menu for a multi-block selection and highlights the handle", () => {
    const copy = vi.fn();
    const cut = vi.fn();
    const remove = vi.fn();
    const clear = vi.fn();
    renderOverlay(true, {
      blockHandle: { pos: 6, top: 120, left: 337 },
      blockMenu: { pos: 6, top: 120, left: 400 },
      menuBlockIndex: 1,
      menuIsBatch: true,
      handleBlockIndex: 1,
      handleRangeSelected: true,
      selectionCount: 3,
      onBatchCopy: copy,
      onBatchCut: cut,
      onBatchDelete: remove,
      onBatchClearSelection: clear,
    });
    expect(document.querySelector(".block-handle")?.classList.contains("is-range-selected")).toBe(true);
    expect(document.querySelector(".block-menu-header")?.textContent?.trim()).toBe(
      "已选择 3 个块",
    );
    const menu = document.querySelector(".block-menu");
    const labels = Array.from(menu?.querySelectorAll("button") ?? []).map(
      (button) => button.textContent?.trim(),
    );
    expect(labels).toEqual(["复制", "剪切", "删除", "取消选择"]);
    expect(menu?.textContent).not.toContain("转换为");
    const buttons = Array.from(menu?.querySelectorAll("button") ?? []);
    act(() => {
      buttons[0].click();
      buttons[1].click();
      buttons[2].click();
      buttons[3].click();
    });
    expect(copy).toHaveBeenCalledTimes(1);
    expect(cut).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it("disables cut and delete in the batch menu when read-only", () => {
    renderOverlay(true, {
      readOnly: true,
      blockHandle: { pos: 6, top: 120, left: 337 },
      blockMenu: { pos: 6, top: 120, left: 400 },
      menuBlockIndex: 1,
      menuIsBatch: true,
      selectionCount: 2,
    });
    const buttons = Array.from(
      document.querySelectorAll(".block-menu button"),
    ) as HTMLButtonElement[];
    expect(buttons.map((button) => button.textContent?.trim())).toEqual([
      "复制",
      "剪切",
      "删除",
      "取消选择",
    ]);
    expect(buttons[0].disabled).toBe(false);
    expect(buttons[1].disabled).toBe(true);
    expect(buttons[1].title).toBe("只读模式不可用");
    expect(buttons[2].disabled).toBe(true);
    expect(buttons[3].disabled).toBe(false);
  });
});
