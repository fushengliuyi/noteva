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
  can: () => { undo: () => boolean };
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
  it("hides fold anchors while a tab is hidden and resets folds to expanded when shown again", async () => {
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
    expect(document.querySelectorAll(".md-fold-hidden").length).toBeGreaterThan(0);

    renderEditor({ visible: false });
    await settle(60);
    expect(document.querySelector(".fold-anchor")).toBeNull();
    expect(document.querySelector(".block-handle")).toBeNull();

    // Switching back to the tab starts expanded again (folds never carry over
    // across tabs): no fold state, no hidden blocks and no persistent arrow.
    renderEditor({ visible: true });
    await settle(80);
    expect(isHeadingFolded(editor!.state, 0)).toBe(false);
    expect(document.querySelector(".md-fold-hidden")).toBeNull();
    expect(document.querySelector(".fold-anchor")).toBeNull();
    vi.restoreAllMocks();
  });

  it("resets folds on every hidden→visible switch without touching the document or history", async () => {
    renderEditor({ visible: true });
    await settle(40);
    const editor = devEditor();
    expect(editor).toBeDefined();
    const beforeDoc = editor!.state.doc;
    const canUndoBefore = editor!.can().undo();

    act(() => {
      toggleHeadingFold(editor!.view, 0);
    });
    expect(isHeadingFolded(editor!.state, 0)).toBe(true);

    // Tab switch away and back (component-level visible=false→true): folds
    // reset to expanded while the document and undo stack stay untouched.
    renderEditor({ visible: false });
    await settle(20);
    renderEditor({ visible: true });
    await settle(40);
    expect(isHeadingFolded(editor!.state, 0)).toBe(false);
    expect(document.querySelector(".md-fold-hidden")).toBeNull();
    expect(editor!.state.doc.eq(beforeDoc)).toBe(true);
    expect(editor!.can().undo()).toBe(canUndoBefore);

    // Folding within the visible tab still works after the reset.
    act(() => {
      toggleHeadingFold(editor!.view, 0);
    });
    expect(isHeadingFolded(editor!.state, 0)).toBe(true);

    // A second hide→show switch resets again (switching to another tab and back).
    renderEditor({ visible: false });
    await settle(20);
    renderEditor({ visible: true });
    await settle(40);
    expect(isHeadingFolded(editor!.state, 0)).toBe(false);
    expect(editor!.state.doc.eq(beforeDoc)).toBe(true);
    expect(editor!.can().undo()).toBe(canUndoBefore);
  });

  it("skips fold-hidden headings in the outline scroll-spy and keeps original outline indexes", async () => {
    const tops: Record<string, number> = { A: 10, B: 20, C: 30, D: 200 };
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        const text = (this.textContent ?? "").trim();
        // A folded heading carries its inline fold hint widget, so match by
        // the leading label instead of the full text.
        const label = text.charAt(0);
        if (/^H[1-6]$/.test(this.tagName) && label in tops) {
          return rect(0, tops[label]);
        }
        return rect(0, 0, 0, 0);
      },
    );
    const onActiveHeadingChange = vi.fn();
    renderEditor({
      docKey: "left::fold-visibility::v0::scroll-spy",
      initialContent: "# A\n\nx\n\n## B\n\n## C\n\n# D\n\nw",
      onActiveHeadingChange,
    });
    await settle(40);
    const editor = devEditor();
    expect(editor).toBeDefined();
    act(() => {
      setOutlinePanelVisible(true);
    });
    await settle(40);

    const scroll = () => {
      const wrap = document.querySelector<HTMLElement>(".md-editor-scroll");
      act(() => {
        wrap!.dispatchEvent(new Event("scroll"));
      });
    };

    // Unfolded baseline: A/B/C are above the 80px threshold (D is out of view),
    // so the last visible one, C, wins with its original index 2.
    onActiveHeadingChange.mockClear();
    scroll();
    await settle(60);
    expect(onActiveHeadingChange).toHaveBeenLastCalledWith(2);

    // Fold A: B and C become hidden. Scrolling to a point where only A and D
    // are above the threshold (D raised into view) must report D's original
    // outline index 3, never the hidden (1/2) or a renumbered one.
    tops.D = 70;
    onActiveHeadingChange.mockClear();
    act(() => {
      toggleHeadingFold(editor!.view, 0);
    });
    await settle(80);
    expect(onActiveHeadingChange).toHaveBeenLastCalledWith(3);
    expect(onActiveHeadingChange).not.toHaveBeenCalledWith(1);
    expect(onActiveHeadingChange).not.toHaveBeenCalledWith(2);

    // Folded: with D out of view, only A remains above the threshold.
    tops.D = 200;
    onActiveHeadingChange.mockClear();
    scroll();
    await settle(60);
    expect(onActiveHeadingChange).toHaveBeenLastCalledWith(0);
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

  it("lets Escape leave immersive focus in a read-only document while Delete stays guarded", async () => {
    // Large read-only files can combine readOnly (non-editable) with immersive
    // focus; the capture-phase fold guard must still let Escape exit focus.
    renderEditor({ readOnly: true, immersiveFocus: true });
    await settle(40);
    const editor = devEditor();
    expect(editor).toBeDefined();
    act(() => {
      toggleHeadingFold(editor!.view, 0);
    });
    expect(isHeadingFolded(editor!.state, 0)).toBe(true);

    const esc = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      editor!.view.dom.dispatchEvent(esc);
    });
    await settle(20);
    expect(esc.defaultPrevented).toBe(false);
    expect(isHeadingFolded(editor!.state, 0)).toBe(true);

    // Delete at the folded heading's text end is still guarded: it unfolds
    // the heading and swallows the key instead of editing hidden content.
    const { TextSelection } = await import("@tiptap/pm/state");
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
      editor!.view.dom.dispatchEvent(del);
    });
    expect(del.defaultPrevented).toBe(true);
    expect(isHeadingFolded(editor!.state, 0)).toBe(false);
  });
});
