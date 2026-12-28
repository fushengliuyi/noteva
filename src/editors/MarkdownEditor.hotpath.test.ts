// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { setOutlinePanelVisible } from "../core/outline";
import {
  DEFAULT_EDITOR_PREFS,
  type EditorPrefs,
  type EditorPrefsSource,
} from "../core/editorPrefs";
import { FLUSH_EDITORS_EVENT } from "../hooks/useAutoSave";
import { MarkdownEditor } from "./MarkdownEditor";

beforeAll(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  // ProseMirror touches layout geometry that jsdom does not implement.
  const emptyRects = (): DOMRectList => {
    const list = Object.assign([], {
      item: () => null,
    });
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
  if (!Range.prototype.getClientRects) {
    Range.prototype.getClientRects = emptyRects;
  }
  if (!Range.prototype.getBoundingClientRect) {
    Range.prototype.getBoundingClientRect = zeroRect;
  }
  if (!Element.prototype.getClientRects) {
    Element.prototype.getClientRects = emptyRects;
  }
  if (!Element.prototype.getBoundingClientRect) {
    Element.prototype.getBoundingClientRect = zeroRect;
  }
  if (!HTMLElement.prototype.scrollIntoView) {
    HTMLElement.prototype.scrollIntoView = () => {};
  }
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

function getEditor(): {
  state: { doc: { content: { size: number }; textContent: string } };
  view: { dispatch: (tr: unknown) => void; dom: HTMLElement };
  commands: {
    insertContent: (content: string) => boolean;
    setTextSelection: (pos: number) => boolean;
  };
} {
  const editor = (
    window as unknown as {
      __notevaEditor?: {
        state: { doc: { content: { size: number }; textContent: string } };
        view: { dispatch: (tr: unknown) => void; dom: HTMLElement };
        commands: {
          insertContent: (content: string) => boolean;
          setTextSelection: (pos: number) => boolean;
        };
      };
    }
  ).__notevaEditor;
  if (!editor) throw new Error("editor dev hook not exposed");
  return editor;
}

async function settle(ms = 0) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

function mountEditor(
  onChange: (markdown: string) => void,
  extra: {
    onActiveHeadingChange?: (index: number) => void;
    onSelectionTextChange?: (text: string) => void;
    editorPrefsStore?: EditorPrefsSource;
  } = {},
) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root: Root = createRoot(container);
  act(() => {
    root.render(
      createElement(MarkdownEditor, {
        docKey: "left::C:/notes/hot.md::v0::rich",
        initialContent: "# Title\n\nhello",
        onChange,
        ...extra,
      }),
    );
  });
  return { root, container };
}

function makePrefsSource(initial: Partial<EditorPrefs> = {}) {
  let snapshot: EditorPrefs = { ...DEFAULT_EDITOR_PREFS, ...initial };
  const listeners = new Set<(prefs: EditorPrefs) => void>();
  const source: EditorPrefsSource = {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return {
    source,
    emit(patch: Partial<EditorPrefs>) {
      snapshot = { ...snapshot, ...patch };
      listeners.forEach((listener) => listener(snapshot));
    },
  };
}

describe("MarkdownEditor deferred emit and strong flush", () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    container?.remove();
    container = null;
    document.body.innerHTML = "";
    setOutlinePanelVisible(false);
  });

  it("skips heading traversal while the outline drawer is closed and reports once opened", async () => {
    const onChange = vi.fn();
    const onActiveHeadingChange = vi.fn();
    const onSelectionTextChange = vi.fn();
    const mounted = mountEditor(onChange, {
      onActiveHeadingChange,
      onSelectionTextChange,
    });
    root = mounted.root;
    container = mounted.container;
    await settle();
    onActiveHeadingChange.mockClear();
    onSelectionTextChange.mockClear();

    let editor = getEditor();
    act(() => {
      editor.commands.setTextSelection(editor.state.doc.content.size - 2);
    });
    await settle(30);
    // Selection text is reported, but the heading traversal is skipped while
    // the drawer is closed.
    expect(onSelectionTextChange).toHaveBeenCalled();
    expect(onActiveHeadingChange).not.toHaveBeenCalled();

    act(() => {
      setOutlinePanelVisible(true);
    });
    await settle(40);
    expect(onActiveHeadingChange).toHaveBeenCalledWith(0);

    onActiveHeadingChange.mockClear();
    act(() => {
      editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    });
    await settle(40);
    expect(onActiveHeadingChange).toHaveBeenCalledWith(0);

    act(() => {
      setOutlinePanelVisible(false);
    });
    onActiveHeadingChange.mockClear();
    act(() => {
      editor.commands.setTextSelection(1);
    });
    await settle(30);
    expect(onActiveHeadingChange).not.toHaveBeenCalled();
  });

  it("defers serialize during edits and flushes on event/blur/unmount, skipping composition mid-IME", async () => {
    const onChange = vi.fn();
    const mounted = mountEditor(onChange);
    root = mounted.root;
    container = mounted.container;
    await settle();

    let editor = getEditor();
    expect(editor.state.doc.textContent).toContain("hello");

    // A burst of transactions: no synchronous serialize per transaction.
    act(() => {
      editor.commands.setTextSelection(editor.state.doc.content.size - 1);
      editor.commands.insertContent("a");
      editor.commands.insertContent("b");
      editor.commands.insertContent("c");
    });
    expect(onChange).not.toHaveBeenCalled();

    // Strong flush event emits the latest full content synchronously.
    act(() => {
      window.dispatchEvent(new Event(FLUSH_EDITORS_EVENT));
    });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0]).toContain("helloabc");

    // Another edit flushes on window blur.
    onChange.mockClear();
    act(() => {
      editor.commands.insertContent("d");
    });
    expect(onChange).not.toHaveBeenCalled();
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0]).toContain("helloabcd");

    // Trailing debounce eventually emits without any explicit boundary.
    onChange.mockClear();
    act(() => {
      editor.commands.insertContent("e");
    });
    expect(onChange).not.toHaveBeenCalled();
    await settle(180);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0]).toContain("helloabcde");

    // Mid-composition updates stay parked until compositionend flushes them.
    onChange.mockClear();
    act(() => {
      editor.view.dom.dispatchEvent(new CompositionEvent("compositionstart"));
      editor.commands.insertContent("拼");
    });
    await settle(180);
    expect(onChange).not.toHaveBeenCalled();
    await act(async () => {
      editor.view.dom.dispatchEvent(new CompositionEvent("compositionend"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0]).toContain("拼");

    // Unmount flushes a still-parked edit.
    onChange.mockClear();
    act(() => {
      editor.commands.insertContent("z");
    });
    expect(onChange).not.toHaveBeenCalled();
    act(() => {
      root?.unmount();
    });
    root = null;
    expect(onChange).toHaveBeenCalled();
    expect(onChange.mock.calls.at(-1)?.[0]).toContain("z");
  });

  it("applies editor preference changes to the live view without emitting a document change", async () => {
    const onChange = vi.fn();
    const prefs = makePrefsSource();
    const mounted = mountEditor(onChange, { editorPrefsStore: prefs.source });
    root = mounted.root;
    container = mounted.container;
    await settle();
    const editor = getEditor();
    onChange.mockClear();

    expect(editor.view.dom.getAttribute("spellcheck")).toBe("false");
    expect(
      document.body.querySelector(".noteva-smooth-caret-layer"),
    ).not.toBeNull();
    expect(
      container.querySelector(".md-editor-scroll")?.classList.contains(
        "noteva-smooth-caret-on",
      ),
    ).toBe(false);

    act(() => {
      prefs.emit({ spellcheck: true });
    });
    expect(editor.view.dom.getAttribute("spellcheck")).toBe("true");

    const view = editor.view as unknown as {
      hasFocus: () => boolean;
      coordsAtPos: (pos: number) => {
        left: number;
        right: number;
        top: number;
        bottom: number;
      };
    };
    vi.spyOn(view, "hasFocus").mockReturnValue(true);
    vi.spyOn(view, "coordsAtPos").mockReturnValue({
      left: 24,
      right: 26,
      top: 40,
      bottom: 58,
    });
    act(() => {
      prefs.emit({ smoothCaret: true });
      editor.commands.setTextSelection(1);
    });
    await settle(60);
    const host = container.querySelector(".md-editor-scroll")!;
    expect(host.classList.contains("noteva-smooth-caret-on")).toBe(true);
    const caret = document.body.querySelector<HTMLElement>(
      ".noteva-smooth-caret-layer .noteva-smooth-caret",
    );
    expect(caret).not.toBeNull();
    expect(caret!.style.transform).toContain("translate3d(24px, 40px, 0)");
    expect(caret!.style.height).toBe("18px");

    act(() => {
      prefs.emit({ smoothCaret: false });
    });
    await settle(20);
    expect(host.classList.contains("noteva-smooth-caret-on")).toBe(false);
    expect(caret!.classList.contains("is-hidden")).toBe(true);
    expect(onChange).not.toHaveBeenCalled();
  });
});
