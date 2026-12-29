// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { setOutlinePanelVisible } from "../core/outline";
import { clearToasts, getToastsSnapshot } from "../core/toastStore";
import { FLUSH_EDITORS_EVENT } from "../hooks/useAutoSave";
import {
  DEFAULT_EDITOR_PREFS,
  type EditorPrefs,
  type EditorPrefsSource,
} from "../core/editorPrefs";
import {
  hasMultiCursorExtras,
  resetMultiCursorToastThrottleForTests,
} from "./extensions/MultiCursor";
import { MarkdownEditor } from "./MarkdownEditor";
import { moveBlockSelection } from "./markdown/helpers";
import type { EditorInstance } from "./markdown/helpers";

beforeAll(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  const emptyRects = (): DOMRectList =>
    Object.assign([], { item: () => null }) as unknown as DOMRectList;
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
  if (!Range.prototype.getBoundingClientRect) {
    Range.prototype.getBoundingClientRect = zeroRect;
  }
  if (!Element.prototype.getClientRects) Element.prototype.getClientRects = emptyRects;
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

interface DevEditor extends EditorInstance {
  commands: EditorInstance["commands"] & {
    undo: () => boolean;
    redo: () => boolean;
    setTextSelection: (position: number | { from: number; to: number }) => boolean;
    setParagraphFocus: (enabled: boolean) => boolean;
  };
  multiCursor: {
    getExtras: () => Array<{ from: number; to: number }>;
    setRanges: (ranges: Array<{ from: number; to: number }>) => void;
    runAction: (
      id:
        | "selectNextOccurrence"
        | "selectAllOccurrences"
        | "addCursorAbove"
        | "addCursorBelow"
        | "splitLinesIntoCarets",
    ) => boolean;
    clear: () => void;
  };
}

function makePrefsSource(initial: Partial<EditorPrefs> = {}) {
  let snapshot: EditorPrefs = { ...DEFAULT_EDITOR_PREFS, ...initial };
  const listeners = new Set<(prefs: EditorPrefs) => void>();
  const source: EditorPrefsSource = {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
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

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let docCounter = 0;

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  container?.remove();
  container = null;
  document.body.innerHTML = "";
  setOutlinePanelVisible(false);
  clearToasts();
  resetMultiCursorToastThrottleForTests();
});

async function settle(ms = 0) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function mountEditor(
  content: string,
  extra: {
    paragraphFocus?: boolean;
    editorPrefsStore?: EditorPrefsSource;
    exposeDevHook?: boolean;
  } = {},
) {
  const onChange = vi.fn();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  docCounter += 1;
  act(() => {
    root!.render(
      createElement(MarkdownEditor, {
        docKey: `left::C:/mc-${docCounter}.md::v0::rich`,
        initialContent: content,
        onChange,
        ...extra,
      }),
    );
  });
  await settle();
  const editor = (
    window as unknown as { __notevaEditor?: DevEditor }
  ).__notevaEditor;
  if (!editor) throw new Error("editor dev hook missing");
  return { editor, onChange, extra };
}

function setSelection(editor: DevEditor, from: number, to = from) {
  act(() => {
    editor.commands.setTextSelection({ from, to });
  });
}

function setExtras(editor: DevEditor, ranges: Array<{ from: number; to: number }>) {
  act(() => editor.multiCursor.setRanges(ranges));
}

function textPositions(editor: DevEditor, needle: string) {
  const hits: Array<{ from: number; to: number }> = [];
  editor.state.doc.descendants((node, pos) => {
    if (!node.isText || !node.text) return;
    let index = 0;
    while (true) {
      const at = node.text.indexOf(needle, index);
      if (at < 0) break;
      hits.push({ from: pos + at, to: pos + at + needle.length });
      index = at + needle.length;
    }
  });
  return hits;
}

function taskItemSnapshots(editor: DevEditor) {
  const hits: Array<{
    pos: number;
    depth: number;
    checked: boolean;
    paragraph: string;
    children: string[];
  }> = [];
  const visit = (
    node: EditorInstance["view"]["state"]["doc"],
    pos: number,
    depth: number,
  ) => {
    if (node.type.name === "taskItem") {
      hits.push({
        pos,
        depth,
        checked: Boolean(node.attrs.checked),
        paragraph: node.firstChild?.textContent ?? "",
        children: Array.from({ length: node.childCount }, (_, i) => node.child(i).type.name),
      });
    }
    node.forEach((child, offset) => {
      visit(child, pos + 1 + offset, depth + 1);
    });
  };
  editor.state.doc.forEach((child, offset) => {
    visit(child, offset, 1);
  });
  return hits;
}

function listItemSnapshots(editor: DevEditor) {
  const hits: Array<{
    pos: number;
    depth: number;
    paragraph: string;
  }> = [];
  const visit = (
    node: EditorInstance["view"]["state"]["doc"],
    pos: number,
    depth: number,
  ) => {
    if (node.type.name === "listItem") {
      hits.push({ pos, depth, paragraph: node.firstChild?.textContent ?? "" });
    }
    node.forEach((child, offset) => {
      visit(child, pos + 1 + offset, depth + 1);
    });
  };
  editor.state.doc.forEach((child, offset) => {
    visit(child, offset, 1);
  });
  return hits;
}

function typeText(editor: DevEditor, text: string, from?: number, to?: number) {
  let handled = false;
  const selection = editor.state.selection;
  const start = from ?? selection.from;
  const end = to ?? selection.to;
  act(() => {
    editor.view.someProp("handleTextInput", (handler) => {
      if (handled) return true;
      const run = handler as (
        view: EditorInstance["view"],
        from: number,
        to: number,
        text: string,
      ) => boolean;
      const result = run(editor.view, start, end, text);
      if (result) handled = true;
      return result;
    });
  });
  return handled;
}

function pressKey(
  editor: DevEditor,
  init: KeyboardEventInit & { keyCode?: number },
  options: { captured?: boolean; target?: EventTarget } = {},
) {
  const { keyCode, ...rest } = init;
  const event = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    ...rest,
  });
  if (keyCode !== undefined) {
    Object.defineProperty(event, "keyCode", { value: keyCode, configurable: true });
  }
  let handled = false;
  act(() => {
    if (options.captured) {
      (options.target ?? window).dispatchEvent(event);
      handled = event.defaultPrevented;
    } else {
      editor.view.someProp("handleKeyDown", (handler) => {
        if (handled) return true;
        const result = handler(editor.view, event);
        if (result) handled = true;
        return result;
      });
    }
  });
  return { event, handled };
}

function fakeClipboard(text = "") {
  const store: Record<string, string> = text ? { "text/plain": text } : {};
  return {
    store,
    data: {
      files: [] as File[],
      items: [] as DataTransferItem[],
      types: ["text/plain"],
      getData: (type: string) => store[type] ?? "",
      setData: (type: string, value: string) => {
        store[type] = value;
      },
    },
  };
}

function dispatchDomEvent(
  editor: DevEditor,
  type: "copy" | "cut" | "paste" | "mousedown" | "mousemove" | "mouseup",
  init: MouseEventInit & { clipboard?: ReturnType<typeof fakeClipboard> } = {},
) {
  const { clipboard, ...rest } = init;
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(event, rest);
  if (clipboard) {
    Object.defineProperty(event, "clipboardData", {
      value: clipboard.data,
      configurable: true,
    });
  }
  act(() => {
    editor.view.dom.dispatchEvent(event);
  });
  return event;
}

function flushAndExpectOnChange(onChange: ReturnType<typeof vi.fn>) {
  act(() => {
    window.dispatchEvent(new Event(FLUSH_EDITORS_EVENT));
  });
  expect(onChange).toHaveBeenCalledTimes(1);
}

describe("MarkdownEditor WYSIWYG multi-cursor S4 transaction wiring", () => {
  it("types into every range in one update and one undo step", async () => {
    const { editor, onChange } = await mountEditor("alpha alpha\n\nbeta");
    const [first, second] = textPositions(editor, "alpha");
    setSelection(editor, first.from, first.to);
    setExtras(editor, [second]);
    onChange.mockClear();
    let updates = 0;
    editor.on("update", () => {
      updates += 1;
    });
    expect(typeText(editor, "x")).toBe(true);
    await settle();
    expect(editor.state.doc.textContent).toBe("x xbeta");
    expect(editor.state.doc.child(1).textContent).toBe("beta");
    expect(updates).toBe(1);
    flushAndExpectOnChange(onChange);
    act(() => {
      editor.commands.undo();
    });
    expect(editor.state.doc.child(0).textContent).toBe("alpha alpha");
  });

  it("deletes backwards at every cursor in one update and one undo step", async () => {
    const { editor, onChange } = await mountEditor("alpha alpha");
    const [first, second] = textPositions(editor, "alpha");
    setSelection(editor, first.to);
    setExtras(editor, [{ from: second.to, to: second.to }]);
    onChange.mockClear();
    let updates = 0;
    editor.on("update", () => { updates += 1; });
    const { event, handled } = pressKey(editor, { key: "Backspace", code: "Backspace" });
    expect(handled).toBe(true);
    expect(event.defaultPrevented).toBe(true);
    await settle();
    expect(editor.state.doc.textContent).toBe("alph alph");
    expect(updates).toBe(1);
    flushAndExpectOnChange(onChange);
    act(() => { editor.commands.undo(); });
    expect(editor.state.doc.textContent).toBe("alpha alpha");
  });

  it("deletes forwards at every cursor in one update and one undo step", async () => {
    const { editor, onChange } = await mountEditor("alpha alpha");
    const [first, second] = textPositions(editor, "alpha");
    setSelection(editor, first.from);
    setExtras(editor, [{ from: second.from, to: second.from }]);
    onChange.mockClear();
    let updates = 0;
    editor.on("update", () => { updates += 1; });
    const { handled } = pressKey(editor, { key: "Delete", code: "Delete" });
    expect(handled).toBe(true);
    await settle();
    expect(editor.state.doc.textContent).toBe("lpha lpha");
    expect(updates).toBe(1);
    flushAndExpectOnChange(onChange);
    act(() => { editor.commands.undo(); });
    expect(editor.state.doc.textContent).toBe("alpha alpha");
  });

  it("splits paragraphs with Enter at every cursor in one update and undo", async () => {
    const { editor, onChange } = await mountEditor("abcdef");
    setSelection(editor, 3);
    setExtras(editor, [{ from: 5, to: 5 }]);
    onChange.mockClear();
    let updates = 0;
    editor.on("update", () => { updates += 1; });
    const { handled } = pressKey(editor, { key: "Enter", code: "Enter" });
    expect(handled).toBe(true);
    await settle();
    expect(editor.state.doc.childCount).toBe(3);
    expect(updates).toBe(1);
    flushAndExpectOnChange(onChange);
    act(() => { editor.commands.undo(); });
    expect(editor.state.doc.childCount).toBe(1);
    expect(editor.state.doc.textContent).toBe("abcdef");
  });

  it("inserts hard breaks with Shift+Enter at every cursor in one update and undo", async () => {
    const { editor, onChange } = await mountEditor("abcdef");
    setSelection(editor, 3);
    setExtras(editor, [{ from: 5, to: 5 }]);
    onChange.mockClear();
    let updates = 0;
    editor.on("update", () => { updates += 1; });
    const { handled } = pressKey(editor, {
      key: "Enter",
      code: "Enter",
      shiftKey: true,
    });
    expect(handled).toBe(true);
    await settle();
    expect(editor.state.doc.childCount).toBe(1);
    expect(editor.state.doc.textContent).toBe("abcdef");
    expect(editor.state.doc.firstChild?.childCount).toBe(5);
    expect(updates).toBe(1);
    flushAndExpectOnChange(onChange);
    act(() => { editor.commands.undo(); });
    expect(editor.state.doc.textContent).toBe("abcdef");
  });

  it("toggles inline marks on every non-empty range through Mod+B in one update", async () => {
    const { editor, onChange } = await mountEditor("alpha alpha");
    const [first, second] = textPositions(editor, "alpha");
    setSelection(editor, first.from, first.to);
    setExtras(editor, [second]);
    onChange.mockClear();
    let updates = 0;
    editor.on("update", () => { updates += 1; });
    const { handled } = pressKey(editor, { key: "b", code: "KeyB", ctrlKey: true });
    expect(handled).toBe(true);
    await settle();
    expect(updates).toBe(1);
    let boldCount = 0;
    editor.state.doc.descendants((node) => {
      if (node.marks.some((mark) => mark.type.name === "bold")) boldCount += 1;
    });
    expect(boldCount).toBeGreaterThanOrEqual(2);
    flushAndExpectOnChange(onChange);
    act(() => { editor.commands.undo(); });
    let afterUndo = 0;
    editor.state.doc.descendants((node) => {
      if (node.marks.some((mark) => mark.type.name === "bold")) afterUndo += 1;
    });
    expect(afterUndo).toBe(0);
  });

  it("applies heading and blockquote commands to every covered block in one transaction", async () => {
    const { editor, onChange } = await mountEditor("alpha\n\nbeta");
    setSelection(editor, 1);
    setExtras(editor, [{ from: 8, to: 8 }]);
    onChange.mockClear();
    let updates = 0;
    editor.on("update", () => { updates += 1; });
    const heading = pressKey(editor, { key: "1", code: "Digit1", ctrlKey: true });
    expect(heading.handled).toBe(true);
    await settle();
    expect(updates).toBe(1);
    expect(editor.state.doc.child(0).type.name).toBe("heading");
    expect(editor.state.doc.child(0).attrs.level).toBe(1);
    expect(editor.state.doc.child(1).type.name).toBe("heading");
    flushAndExpectOnChange(onChange);
    act(() => { editor.commands.undo(); });
    expect(editor.state.doc.child(0).type.name).toBe("paragraph");

    act(() => { editor.commands.setTextSelection(1); });
    setExtras(editor, [{ from: 8, to: 8 }]);
    onChange.mockClear();
    updates = 0;
    const quote = pressKey(editor, {
      key: "q",
      code: "KeyQ",
      ctrlKey: true,
      shiftKey: true,
    });
    expect(quote.handled).toBe(true);
    await settle();
    expect(updates).toBe(1);
    expect(editor.state.doc.child(0).type.name).toBe("blockquote");
    expect(editor.state.doc.child(1).type.name).toBe("blockquote");
  });

  it("copies and cuts all ranges through DOM events with one update for cut and undo", async () => {
    const { editor, onChange } = await mountEditor("alpha beta gamma");
    const [first] = textPositions(editor, "alpha");
    const [second] = textPositions(editor, "gamma");
    setSelection(editor, first.from, first.to);
    setExtras(editor, [second]);
    onChange.mockClear();
    let updates = 0;
    editor.on("update", () => { updates += 1; });
    const copyClipboard = fakeClipboard();
    const copyEvent = dispatchDomEvent(editor, "copy", { clipboard: copyClipboard });
    expect(copyEvent.defaultPrevented).toBe(true);
    expect(copyClipboard.store["text/plain"]).toBe("alpha\ngamma");
    expect(updates).toBe(0);

    const cutClipboard = fakeClipboard();
    const cutEvent = dispatchDomEvent(editor, "cut", { clipboard: cutClipboard });
    expect(cutEvent.defaultPrevented).toBe(true);
    expect(cutClipboard.store["text/plain"]).toBe("alpha\ngamma");
    await settle();
    expect(updates).toBe(1);
    expect(editor.state.doc.textContent).toBe(" beta ");
    flushAndExpectOnChange(onChange);
    act(() => { editor.commands.undo(); });
    expect(editor.state.doc.textContent).toBe("alpha beta gamma");
  });

  it("pastes one line per range through handlePaste in one update and undo", async () => {
    const { editor, onChange } = await mountEditor("alpha alpha");
    const [first, second] = textPositions(editor, "alpha");
    setSelection(editor, first.from, first.to);
    setExtras(editor, [second]);
    onChange.mockClear();
    let updates = 0;
    editor.on("update", () => { updates += 1; });
    const clipboard = fakeClipboard("one\ntwo");
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: clipboard.data, configurable: true });
    let handled = false;
    act(() => {
      editor.view.someProp("handlePaste", (handler) => {
        if (handled) return true;
        const run = handler as (
          view: EditorInstance["view"],
          pasteEvent: Event,
        ) => boolean;
        const result = run(editor.view, event);
        if (result) handled = true;
        return result;
      });
    });
    expect(handled).toBe(true);
    await settle();
    expect(editor.state.doc.textContent).toBe("one two");
    expect(updates).toBe(1);
    flushAndExpectOnChange(onChange);
    act(() => { editor.commands.undo(); });
    expect(editor.state.doc.textContent).toBe("alpha alpha");
  });

  it("keeps selection-only actions off update/onChange/undo history", async () => {
    const { editor, onChange } = await mountEditor("alpha alpha");
    const [first, second] = textPositions(editor, "alpha");
    setSelection(editor, first.from, first.to);
    onChange.mockClear();
    let updates = 0;
    editor.on("update", () => { updates += 1; });
    let ran = false;
    act(() => {
      ran = editor.multiCursor.runAction("selectNextOccurrence");
    });
    expect(ran).toBe(true);
    await settle();
    expect(editor.multiCursor.getExtras()).toEqual([first]);
    expect(editor.state.selection.from).toBe(second.from);
    expect(editor.state.selection.to).toBe(second.to);
    expect(updates).toBe(0);
    expect(onChange).not.toHaveBeenCalled();
    // Run a real edit, then make sure the selection-only step did not consume
    // the single undo slot.
    expect(typeText(editor, "z")).toBe(true);
    await settle();
    expect(editor.state.doc.textContent).toBe("z z");
    expect(updates).toBe(1);
    act(() => { editor.commands.undo(); });
    expect(editor.state.doc.textContent).toBe("alpha alpha");
  });

  it("collapses on Escape only when extras exist and never consumes plain Escape without extras", async () => {
    const { editor } = await mountEditor("alpha beta");
    setSelection(editor, 1);
    const baseline = pressKey(editor, { key: "Escape", code: "Escape" });
    expect(baseline.handled).toBe(false);
    expect(baseline.event.defaultPrevented).toBe(false);

    setExtras(editor, [{ from: 8, to: 8 }]);
    expect(hasMultiCursorExtras(editor.view)).toBe(true);
    const withExtras = pressKey(editor, { key: "Escape", code: "Escape" });
    expect(withExtras.handled).toBe(true);
    expect(withExtras.event.defaultPrevented).toBe(true);
    expect(withExtras.event.cancelBubble).toBe(true);
    expect(hasMultiCursorExtras(editor.view)).toBe(false);
    expect(editor.state.selection.from).toBe(1);
  });

  it("wires strike and highlight markdown actions to every non-empty range in one update", async () => {
    const { editor, onChange } = await mountEditor("alpha alpha");
    const [first, second] = textPositions(editor, "alpha");
    setSelection(editor, first.from, first.to);
    setExtras(editor, [second]);
    onChange.mockClear();
    let updates = 0;
    editor.on("update", () => { updates += 1; });
    const strike = pressKey(editor, {
      key: "x",
      code: "KeyX",
      ctrlKey: true,
      shiftKey: true,
    });
    expect(strike.handled).toBe(true);
    await settle();
    expect(updates).toBe(1);
    expect(editor.state.doc.rangeHasMark(first.from, first.to, editor.schema.marks.strike)).toBe(true);
    expect(editor.state.doc.rangeHasMark(second.from, second.to, editor.schema.marks.strike)).toBe(true);
    flushAndExpectOnChange(onChange);
    act(() => { editor.commands.undo(); });
    expect(editor.state.doc.rangeHasMark(first.from, first.to, editor.schema.marks.strike)).toBe(false);

    setSelection(editor, first.from, first.to);
    setExtras(editor, [second]);
    onChange.mockClear();
    updates = 0;
    const highlight = pressKey(editor, {
      key: "h",
      code: "KeyH",
      ctrlKey: true,
      shiftKey: true,
    });
    expect(highlight.handled).toBe(true);
    await settle();
    expect(updates).toBe(1);
    expect(editor.state.doc.rangeHasMark(first.from, first.to, editor.schema.marks.highlight)).toBe(true);
    expect(editor.state.doc.rangeHasMark(second.from, second.to, editor.schema.marks.highlight)).toBe(true);
  });

  it("opens the slash menu on a plain single-cursor slash trigger as the guard baseline", async () => {
    const { editor } = await mountEditor("a\n\nb");
    setSelection(editor, 1);
    act(() => {
      editor.view.dispatch(editor.state.tr.insertText("/", 1, 1));
    });
    await settle(60);
    expect(document.querySelector(".slash-menu")).not.toBeNull();
  });

  it("keeps the slash menu closed while extra cursors are active", async () => {
    const { editor } = await mountEditor("a\n\nb");
    const secondParagraph = editor.state.doc.child(0).nodeSize + 1;
    setSelection(editor, 1);
    setExtras(editor, [{ from: secondParagraph, to: secondParagraph }]);
    expect(typeText(editor, "/")).toBe(true);
    await settle(50);
    expect(editor.state.doc.textContent).toContain("/");
    expect(document.querySelector(".slash-menu")).toBeNull();
  });

  it("collapses extras on compositionstart and when Vim mode turns on, resuming when it turns off", async () => {
    const prefs = makePrefsSource({ vimMode: false });
    const { editor } = await mountEditor("foo bar foo", {
      editorPrefsStore: prefs.source,
    });
    const [first, second] = textPositions(editor, "foo");
    setSelection(editor, first.from, first.to);
    setExtras(editor, [second]);
    act(() => {
      editor.view.dom.dispatchEvent(new CompositionEvent("compositionstart"));
    });
    expect(hasMultiCursorExtras(editor.view)).toBe(false);
    expect(editor.multiCursor.getExtras()).toEqual([]);
    act(() => {
      editor.view.dom.dispatchEvent(new CompositionEvent("compositionend"));
    });
    await settle();

    setSelection(editor, first.from, first.to);
    setExtras(editor, [second]);
    expect(hasMultiCursorExtras(editor.view)).toBe(true);
    act(() => prefs.emit({ vimMode: true }));
    await settle();
    expect(hasMultiCursorExtras(editor.view)).toBe(false);
    expect(editor.multiCursor.getExtras()).toEqual([]);
    let ranWhileVim = true;
    act(() => {
      ranWhileVim = editor.multiCursor.runAction("selectNextOccurrence");
    });
    expect(ranWhileVim).toBe(false);
    act(() => prefs.emit({ vimMode: false }));
    await settle();
    let ranAfterVim = false;
    act(() => {
      ranAfterVim = editor.multiCursor.runAction("selectNextOccurrence");
    });
    expect(ranAfterVim).toBe(true);
  });

  it("collapses extras before opening find and leaves the find bar usable", async () => {
    const { editor } = await mountEditor("alpha beta alpha");
    const [first, second] = textPositions(editor, "alpha");
    setSelection(editor, first.from, first.to);
    setExtras(editor, [second]);
    expect(hasMultiCursorExtras(editor.view)).toBe(true);
    const event = new KeyboardEvent("keydown", {
      key: "f",
      code: "KeyF",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      window.dispatchEvent(event);
    });
    await settle(20);
    expect(event.defaultPrevented).toBe(true);
    expect(hasMultiCursorExtras(editor.view)).toBe(false);
    expect(document.querySelector(".find-bar, .find-replace-bar, input[placeholder*='查找']")).not.toBeNull();
  });

  it("maps or collapses extras when a block move transaction runs", async () => {
    const { editor } = await mountEditor("alpha\n\nbeta");
    const [beta] = textPositions(editor, "beta");
    setSelection(editor, beta.from);
    setExtras(editor, [{ from: beta.from + 1, to: beta.from + 1 }]);
    act(() => {
      moveBlockSelection(editor.view, -1);
    });
    await settle();
    expect(editor.state.doc.child(0).textContent).toBe("beta");
    expect(editor.state.doc.child(1).textContent).toBe("alpha");
    expect(hasMultiCursorExtras(editor.view)).toBe(false);
    expect(editor.multiCursor.getExtras()).toEqual([]);
  });

  it("routes the floating toolbar blockquote button through the multi-cursor block wrapper", async () => {
    const { editor } = await mountEditor("alpha\n\nbeta");
    const [beta] = textPositions(editor, "beta");
    setSelection(editor, 1, 6);
    setExtras(editor, [beta]);
    await settle(30);
    const quoteBtn = document.querySelector<HTMLButtonElement>(
      'button[title="引用"]',
    );
    expect(quoteBtn).not.toBeNull();
    act(() => quoteBtn!.click());
    await settle();
    expect(editor.state.doc.child(0).type.name).toBe("blockquote");
    expect(editor.state.doc.child(1).type.name).toBe("blockquote");
  });

  it("keeps paragraph focus decorations and multi-cursor typing working together", async () => {
    const { editor } = await mountEditor("alpha\n\nbeta\n\ngamma");
    setSelection(editor, 1);
    const [beta] = textPositions(editor, "beta");
    setExtras(editor, [{ from: beta.from, to: beta.from }]);
    expect(editor.multiCursor.getExtras()).toEqual([{ from: beta.from, to: beta.from }]);
    act(() => {
      editor.commands.setParagraphFocus(true);
    });
    await settle();
    expect(document.querySelectorAll(".is-dimmed-block").length).toBeGreaterThan(0);
    expect(hasMultiCursorExtras(editor.view)).toBe(true);
    expect(typeText(editor, "X")).toBe(true);
    await settle();
    expect(editor.state.selection.from).toBeDefined();
    expect(editor.state.doc.textContent).toContain("X");
  });

  it("lets block commands reach usable targets when primary is in a code block", async () => {
    const { editor } = await mountEditor("```\ncode\n```\n\nplain");
    expect(editor.state.doc.child(0).type.name).toBe("codeBlock");
    expect(editor.state.doc.child(1).type.name).toBe("paragraph");
    const [code] = textPositions(editor, "code");
    const [plain] = textPositions(editor, "plain");
    setSelection(editor, code.from);
    setExtras(editor, [{ from: plain.from, to: plain.from }]);
    const heading = pressKey(editor, { key: "1", code: "Digit1", ctrlKey: true });
    expect(heading.handled).toBe(true);
    await settle();
    expect(editor.state.doc.child(0).type.name).toBe("codeBlock");
    expect(editor.state.doc.child(1).type.name).toBe("heading");
    expect(editor.state.doc.child(1).attrs.level).toBe(1);
    expect(
      getToastsSnapshot().filter((toast) => toast.message === "当前块不支持该格式。"),
    ).toHaveLength(0);

    act(() => { editor.commands.undo(); });
    setSelection(editor, code.from);
    setExtras(editor, [{ from: plain.from, to: plain.from }]);
    const quote = pressKey(editor, {
      key: "q",
      code: "KeyQ",
      ctrlKey: true,
      shiftKey: true,
    });
    expect(quote.handled).toBe(true);
    await settle();
    expect(editor.state.doc.child(0).type.name).toBe("codeBlock");
    expect(editor.state.doc.child(1).type.name).toBe("blockquote");
    expect(
      getToastsSnapshot().filter((toast) => toast.message === "当前块不支持该格式。"),
    ).toHaveLength(0);
  });

  it("lets block commands reach usable targets when primary is in a plain paragraph", async () => {
    const { editor } = await mountEditor("```\ncode\n```\n\nplain");
    const [code] = textPositions(editor, "code");
    const [plain] = textPositions(editor, "plain");
    setSelection(editor, plain.from);
    setExtras(editor, [{ from: code.from, to: code.from }]);
    const heading = pressKey(editor, { key: "2", code: "Digit2", ctrlKey: true });
    expect(heading.handled).toBe(true);
    await settle();
    expect(editor.state.doc.child(0).type.name).toBe("codeBlock");
    expect(editor.state.doc.child(1).type.name).toBe("heading");
    expect(editor.state.doc.child(1).attrs.level).toBe(2);
    expect(
      getToastsSnapshot().filter((toast) => toast.message === "当前块不支持该格式。"),
    ).toHaveLength(0);

    act(() => { editor.commands.undo(); });
    setSelection(editor, plain.from);
    setExtras(editor, [{ from: code.from, to: code.from }]);
    const quote = pressKey(editor, {
      key: "q",
      code: "KeyQ",
      ctrlKey: true,
      shiftKey: true,
    });
    expect(quote.handled).toBe(true);
    await settle();
    expect(editor.state.doc.child(0).type.name).toBe("codeBlock");
    expect(editor.state.doc.child(1).type.name).toBe("blockquote");
    expect(
      getToastsSnapshot().filter((toast) => toast.message === "当前块不支持该格式。"),
    ).toHaveLength(0);
  });

  it("toasts once and leaves the document unchanged when every target block is unsupported", async () => {
    const { editor } = await mountEditor("```\na\n```\n\n```\nb\n```");
    const [a] = textPositions(editor, "a");
    const [b] = textPositions(editor, "b");
    expect(editor.state.doc.child(0).type.name).toBe("codeBlock");
    expect(editor.state.doc.child(1).type.name).toBe("codeBlock");
    setSelection(editor, a.from);
    setExtras(editor, [{ from: b.from, to: b.from }]);
    const heading = pressKey(editor, { key: "1", code: "Digit1", ctrlKey: true });
    expect(heading.handled).toBe(true);
    await settle();
    expect(editor.state.doc.child(0).type.name).toBe("codeBlock");
    expect(editor.state.doc.child(1).type.name).toBe("codeBlock");
    expect(
      getToastsSnapshot().filter((toast) => toast.message === "当前块不支持该格式。"),
    ).toHaveLength(1);
    expect(pressKey(editor, { key: "1", code: "Digit1", ctrlKey: true }).handled).toBe(true);
    await settle();
    expect(
      getToastsSnapshot().filter((toast) => toast.message === "当前块不支持该格式。"),
    ).toHaveLength(1);
  });

  it("toggles primary storedMarks for strike when every cursor is empty", async () => {
    const { editor } = await mountEditor("alpha beta");
    const [beta] = textPositions(editor, "beta");
    const strike = editor.schema.marks.strike;
    setSelection(editor, 1);
    setExtras(editor, [{ from: beta.from + 1, to: beta.from + 1 }]);
    const toggle = pressKey(editor, {
      key: "x",
      code: "KeyX",
      ctrlKey: true,
      shiftKey: true,
    });
    expect(toggle.handled).toBe(true);
    await settle();
    expect(hasMultiCursorExtras(editor.view)).toBe(true);
    expect(
      editor.state.storedMarks?.some((mark) => mark.type === strike),
    ).toBe(true);
    expect(typeText(editor, "Z")).toBe(true);
    await settle();
    const zs = textPositions(editor, "Z");
    expect(zs).toHaveLength(2);
    expect(editor.state.doc.rangeHasMark(zs[0].from, zs[0].to, strike)).toBe(true);
    expect(editor.state.doc.rangeHasMark(zs[1].from, zs[1].to, strike)).toBe(false);

    const off = pressKey(editor, {
      key: "x",
      code: "KeyX",
      ctrlKey: true,
      shiftKey: true,
    });
    expect(off.handled).toBe(true);
    await settle();
    expect(typeText(editor, "Y")).toBe(true);
    await settle();
    const ys = textPositions(editor, "Y");
    expect(ys).toHaveLength(2);
    expect(editor.state.doc.rangeHasMark(ys[0].from, ys[0].to, strike)).toBe(false);
    expect(editor.state.doc.rangeHasMark(ys[1].from, ys[1].to, strike)).toBe(false);
  });

  it("splits unchecked task items into an unchecked item alongside plain paragraphs", async () => {
    const { editor } = await mountEditor("- [ ] alpha\n\nplain");
    const [alpha] = textPositions(editor, "alpha");
    const [plain] = textPositions(editor, "plain");
    expect(editor.state.doc.child(0).type.name).toBe("taskList");
    expect(editor.state.doc.child(1).type.name).toBe("paragraph");
    const before = editor.state.doc.toJSON();
    const beforeItems = taskItemSnapshots(editor);
    expect(beforeItems).toHaveLength(1);
    expect(beforeItems[0]).toMatchObject({ checked: false, paragraph: "alpha" });

    setSelection(editor, plain.from + 2);
    setExtras(editor, [{ from: alpha.from + 2, to: alpha.from + 2 }]);
    let updates = 0;
    editor.on("update", () => { updates += 1; });
    const { handled } = pressKey(editor, { key: "Enter", code: "Enter" });
    expect(handled).toBe(true);
    await settle();

    expect(updates).toBe(1);
    expect(editor.state.doc.child(0).type.name).toBe("taskList");
    const items = taskItemSnapshots(editor);
    expect(items.map((item) => ({ checked: item.checked, paragraph: item.paragraph }))).toEqual([
      { checked: false, paragraph: "al" },
      { checked: false, paragraph: "pha" },
    ]);
    expect(editor.state.doc.child(0).childCount).toBe(2);
    const topParagraphs = Array.from(
      { length: editor.state.doc.childCount },
      (_, i) => editor.state.doc.child(i),
    )
      .filter((node) => node.type.name === "paragraph")
      .map((node) => node.textContent);
    expect(topParagraphs).toEqual(["pl", "ain"]);
    const [ain] = textPositions(editor, "ain");
    const [pha] = textPositions(editor, "pha");
    expect(editor.state.selection.from).toBe(ain.from);
    expect(editor.multiCursor.getExtras()).toEqual([{ from: pha.from, to: pha.from }]);

    act(() => { editor.commands.undo(); });
    expect(editor.state.doc.toJSON()).toEqual(before);
  });

  it("keeps the original checked state while splitting a checked task item", async () => {
    const { editor } = await mountEditor("- [x] done\n\nplain");
    const [done] = textPositions(editor, "done");
    const [plain] = textPositions(editor, "plain");
    const before = editor.state.doc.toJSON();
    expect(taskItemSnapshots(editor)[0]).toMatchObject({ checked: true, paragraph: "done" });
    setSelection(editor, plain.from + 2);
    setExtras(editor, [{ from: done.from + 2, to: done.from + 2 }]);
    const { handled } = pressKey(editor, { key: "Enter", code: "Enter" });
    expect(handled).toBe(true);
    await settle();
    expect(
      taskItemSnapshots(editor).map((item) => ({
        checked: item.checked,
        paragraph: item.paragraph,
      })),
    ).toEqual([
      { checked: true, paragraph: "do" },
      { checked: false, paragraph: "ne" },
    ]);
    act(() => { editor.commands.undo(); });
    expect(editor.state.doc.toJSON()).toEqual(before);
  });

  it("splits the nearest task item in nested task lists without breaking the outer item", async () => {
    const { editor } = await mountEditor("- [ ] parent\n  - [x] child\n\nplain");
    const [child] = textPositions(editor, "child");
    const [plain] = textPositions(editor, "plain");
    const before = editor.state.doc.toJSON();
    const [outer] = taskItemSnapshots(editor);
    expect(outer).toMatchObject({ checked: false, paragraph: "parent" });
    expect(editor.state.doc.child(0).type.name).toBe("taskList");
    expect(outer.children).toEqual(["paragraph", "taskList"]);

    setSelection(editor, plain.from + 2);
    setExtras(editor, [{ from: child.from + 2, to: child.from + 2 }]);
    const { handled } = pressKey(editor, { key: "Enter", code: "Enter" });
    expect(handled).toBe(true);
    await settle();

    const items = taskItemSnapshots(editor);
    expect(items.filter((item) => item.depth === 2)).toHaveLength(1);
    expect(items.filter((item) => item.depth === 4)).toEqual([
      expect.objectContaining({ checked: true, paragraph: "ch" }),
      expect.objectContaining({ checked: false, paragraph: "ild" }),
    ]);
    expect(editor.state.doc.child(0).type.name).toBe("taskList");
    expect(editor.state.doc.child(0).childCount).toBe(1);
    const outerTask = editor.state.doc.child(0).child(0);
    expect(outerTask.firstChild?.textContent).toBe("parent");
    expect(outerTask.child(1).type.name).toBe("taskList");
    expect(outerTask.child(1).childCount).toBe(2);
    const [ild] = textPositions(editor, "ild");
    expect(editor.multiCursor.getExtras()).toEqual([{ from: ild.from, to: ild.from }]);

    act(() => { editor.commands.undo(); });
    expect(editor.state.doc.toJSON()).toEqual(before);
  });

  it("leaves single-cursor Enter in task items to the native Tiptap command", async () => {
    const { editor } = await mountEditor("- [ ] alpha\n\nplain");
    const [alpha] = textPositions(editor, "alpha");
    const before = editor.state.doc.toJSON();
    setSelection(editor, alpha.from + 2);
    expect(hasMultiCursorExtras(editor.view)).toBe(false);
    const { handled } = pressKey(editor, { key: "Enter", code: "Enter" });
    expect(handled).toBe(true);
    await settle();
    expect(
      taskItemSnapshots(editor).map((item) => ({
        checked: item.checked,
        paragraph: item.paragraph,
      })),
    ).toEqual([
      { checked: false, paragraph: "al" },
      { checked: false, paragraph: "pha" },
    ]);
    expect(editor.state.doc.child(1).textContent).toBe("plain");
    act(() => { editor.commands.undo(); });
    expect(editor.state.doc.toJSON()).toEqual(before);
  });

  it("keeps unordered, ordered and empty list item splitting on Enter", async () => {
    const { editor } = await mountEditor("- alpha\n\n1. beta\n\nplain");
    const [alpha] = textPositions(editor, "alpha");
    const [beta] = textPositions(editor, "beta");
    const [plain] = textPositions(editor, "plain");
    expect(editor.state.doc.child(0).type.name).toBe("bulletList");
    expect(editor.state.doc.child(1).type.name).toBe("orderedList");
    const before = editor.state.doc.toJSON();
    setSelection(editor, plain.from + 2);
    setExtras(editor, [
      { from: alpha.from + 2, to: alpha.from + 2 },
      { from: beta.from + 2, to: beta.from + 2 },
    ]);
    const { handled } = pressKey(editor, { key: "Enter", code: "Enter" });
    expect(handled).toBe(true);
    await settle();
    expect(
      listItemSnapshots(editor).map((item) => ({
        depth: item.depth,
        paragraph: item.paragraph,
      })),
    ).toEqual([
      { depth: 2, paragraph: "al" },
      { depth: 2, paragraph: "pha" },
      { depth: 2, paragraph: "be" },
      { depth: 2, paragraph: "ta" },
    ]);
    expect(editor.state.doc.child(0).type.name).toBe("bulletList");
    expect(editor.state.doc.child(0).childCount).toBe(2);
    expect(editor.state.doc.child(1).type.name).toBe("orderedList");
    expect(editor.state.doc.child(1).childCount).toBe(2);
    act(() => { editor.commands.undo(); });
    expect(editor.state.doc.toJSON()).toEqual(before);

    // Pressing Enter in an empty list item must split an empty item, not lift out.
    const [alpha2] = textPositions(editor, "alpha");
    const [plain2] = textPositions(editor, "plain");
    setSelection(editor, plain2.from + 2);
    setExtras(editor, [{ from: alpha2.to, to: alpha2.to }]);
    expect(pressKey(editor, { key: "Enter", code: "Enter" }).handled).toBe(true);
    await settle();
    expect(listItemSnapshots(editor).map((item) => item.paragraph)).toEqual(["alpha", "", "beta"]);
    const empty = listItemSnapshots(editor)[1];
    const emptyParagraphPos = empty.pos + 2;
    setExtras(editor, [{ from: emptyParagraphPos, to: emptyParagraphPos }]);
    expect(pressKey(editor, { key: "Enter", code: "Enter" }).handled).toBe(true);
    await settle();
    expect(editor.state.doc.child(0).type.name).toBe("bulletList");
    expect(listItemSnapshots(editor).map((item) => item.paragraph)).toEqual([
      "alpha",
      "",
      "",
      "beta",
    ]);
  });

  it("toggles primary storedMarks for highlight when every cursor is empty", async () => {
    const { editor } = await mountEditor("alpha beta");
    const [beta] = textPositions(editor, "beta");
    const highlight = editor.schema.marks.highlight;
    setSelection(editor, 1);
    setExtras(editor, [{ from: beta.from + 1, to: beta.from + 1 }]);
    const toggle = pressKey(editor, {
      key: "h",
      code: "KeyH",
      ctrlKey: true,
      shiftKey: true,
    });
    expect(toggle.handled).toBe(true);
    await settle();
    expect(hasMultiCursorExtras(editor.view)).toBe(true);
    expect(
      editor.state.storedMarks?.some((mark) => mark.type === highlight),
    ).toBe(true);
    expect(typeText(editor, "H")).toBe(true);
    await settle();
    const hs = textPositions(editor, "H");
    expect(hs).toHaveLength(2);
    expect(editor.state.doc.rangeHasMark(hs[0].from, hs[0].to, highlight)).toBe(true);
    expect(editor.state.doc.rangeHasMark(hs[1].from, hs[1].to, highlight)).toBe(false);

    const off = pressKey(editor, {
      key: "h",
      code: "KeyH",
      ctrlKey: true,
      shiftKey: true,
    });
    expect(off.handled).toBe(true);
    await settle();
    expect(typeText(editor, "J")).toBe(true);
    await settle();
    const js = textPositions(editor, "J");
    expect(js).toHaveLength(2);
    expect(editor.state.doc.rangeHasMark(js[0].from, js[0].to, highlight)).toBe(false);
    expect(editor.state.doc.rangeHasMark(js[1].from, js[1].to, highlight)).toBe(false);
  });
});
