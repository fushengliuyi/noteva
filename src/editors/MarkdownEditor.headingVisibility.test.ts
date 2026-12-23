// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { setOutlinePanelVisible } from "../core/outline";
import { toggleHeadingFold, isHeadingFolded } from "./extensions/HeadingFold";
import { MarkdownEditor } from "./MarkdownEditor";

beforeAll(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  const emptyRects = (): DOMRectList => {
    const list = Object.assign([], { item: () => null });
    return list as unknown as DOMRectList;
  };
  const zeroRect = (): DOMRect =>
    ({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      width: 0,
      height: 0,
      toJSON: () => ({}),
    }) as DOMRect;
  if (!Range.prototype.getClientRects) Range.prototype.getClientRects = emptyRects;
  if (!Range.prototype.getBoundingClientRect) Range.prototype.getBoundingClientRect = zeroRect;
  if (!Element.prototype.getClientRects) Element.prototype.getClientRects = emptyRects;
  if (!Element.prototype.getBoundingClientRect) Element.prototype.getBoundingClientRect = zeroRect;
  if (!HTMLElement.prototype.scrollIntoView) HTMLElement.prototype.scrollIntoView = () => {};
  if (typeof window.matchMedia !== "function") {
    window.matchMedia = (() =>
      ({
        matches: false,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }) as unknown as MediaQueryList) as typeof window.matchMedia;
  }
});

async function settle(ms = 0) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  container?.remove();
  container = null;
  vi.restoreAllMocks();
  setOutlinePanelVisible(false);
});

type DevEditor = {
  view: Parameters<typeof toggleHeadingFold>[0];
  state: Parameters<typeof isHeadingFolded>[0];
};

function devEditor(): DevEditor | undefined {
  return (
    window as unknown as { __notevaEditor?: DevEditor }
  ).__notevaEditor;
}

function rect(left: number, top: number, width = 100, height = 20): DOMRect {
  return {
    x: left,
    y: top,
    top,
    left,
    right: left + width,
    bottom: top + height,
    width,
    height,
    toJSON: () => ({}),
  } as DOMRect;
}

function renderEditor(props: Record<string, unknown>) {
  if (!root) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  }
  act(() => {
    root?.render(
      createElement(MarkdownEditor, {
        docKey: "left::fold-visibility::v0::rich",
        initialContent: "# A\n\nx\n\n# D\n\nw",
        onChange: vi.fn(),
        ...props,
      }),
    );
  });
}

describe("MarkdownEditor fold visibility and Esc ownership", () => {
  it("hides persistent fold anchors in hidden tabs and remeasures when shown again", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      () => rect(400, 60),
    );
    renderEditor({ visible: true });
    await settle(40);
    const editor = devEditor();
    expect(editor).toBeDefined();

    act(() => {
      toggleHeadingFold(editor!.view, 0);
    });
    await settle(80);
    const anchors = document.querySelectorAll<HTMLElement>(".fold-anchor");
    expect(anchors).toHaveLength(1);
    expect(anchors[0].style.left).toBe("337px");

    renderEditor({ visible: false });
    await settle(60);
    expect(document.querySelector(".fold-anchor")).toBeNull();
    expect(document.querySelector(".block-handle")).toBeNull();
    // The fold itself is view state and survives the hidden tab.
    expect(isHeadingFolded(editor!.state, 0)).toBe(true);

    // Becoming visible again triggers an immediate remeasure (no scroll or
    // transaction needed) and the persistent arrow returns.
    renderEditor({ visible: true });
    await settle(80);
    expect(document.querySelectorAll(".fold-anchor")).toHaveLength(1);
    expect(isHeadingFolded(editor!.state, 0)).toBe(true);
    vi.restoreAllMocks();
  });

  it("lets Escape leave reading mode instead of unfolding the heading under the caret", async () => {
    const onReadingEditAttempt = vi.fn();
    renderEditor({ readingMode: true, onReadingEditAttempt });
    await settle(40);
    const editor = devEditor();
    expect(editor).toBeDefined();
    act(() => {
      toggleHeadingFold(editor!.view, 0);
    });
    expect(isHeadingFolded(editor!.state, 0)).toBe(true);

    const event = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      editor!.view.dom.dispatchEvent(event);
    });
    await settle(20);
    expect(event.defaultPrevented).toBe(false);
    expect(isHeadingFolded(editor!.state, 0)).toBe(true);
    expect(onReadingEditAttempt).not.toHaveBeenCalled();

    // Modifier combos are ignored by the reading-mode fold capture branch:
    // they are not swallowed, do not unfold, and cannot edit hidden content.
    const beforeDoc = editor!.state.doc;
    for (const mod of [
      { ctrlKey: true },
      { altKey: true },
      { metaKey: true },
    ]) {
      for (const key of ["Delete", "Backspace", "Escape"]) {
        const modEvent = new KeyboardEvent("keydown", {
          key,
          bubbles: true,
          cancelable: true,
          ...mod,
        });
        act(() => {
          editor!.view.dom.dispatchEvent(modEvent);
        });
        expect(modEvent.defaultPrevented).toBe(false);
        expect(isHeadingFolded(editor!.state, 0)).toBe(true);
        expect(editor!.state.doc.eq(beforeDoc)).toBe(true);
      }
    }
    expect(onReadingEditAttempt).not.toHaveBeenCalled();

    // Delete/Backspace guards stay active in reading mode: place caret at
    // folded heading end via a reading selection and press Delete.
    const { TextSelection } = await import("@tiptap/pm/state");
    const dom = editor!.view.dom;
    act(() => {
      editor!.view.dispatch(
        editor!.state.tr.setSelection(
          TextSelection.create(editor!.state.doc, 2),
        ),
      );
    });
    const del = new KeyboardEvent("keydown", {
      key: "Delete",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      dom.dispatchEvent(del);
    });
    expect(del.defaultPrevented).toBe(true);
    expect(isHeadingFolded(editor!.state, 0)).toBe(false);
    expect(onReadingEditAttempt).not.toHaveBeenCalled();
  });

  it("lets Escape leave immersive focus instead of unfolding the heading under the caret", async () => {
    renderEditor({ immersiveFocus: true });
    await settle(40);
    const editor = devEditor();
    expect(editor).toBeDefined();
    act(() => {
      toggleHeadingFold(editor!.view, 0);
    });
    expect(isHeadingFolded(editor!.state, 0)).toBe(true);

    const event = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      editor!.view.dom.dispatchEvent(event);
    });
    await settle(20);
    expect(event.defaultPrevented).toBe(false);
    expect(isHeadingFolded(editor!.state, 0)).toBe(true);
  });
});
