// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error Vitest runs on Node; this repo has no @types/node dependency.
import { readFileSync } from "node:fs";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import Table from "@tiptap/extension-table";
import TableRow from "@tiptap/extension-table-row";
import TableHeader from "@tiptap/extension-table-header";
import TableCell from "@tiptap/extension-table-cell";
import { TextSelection } from "@tiptap/pm/state";
import { collectLogicalLines } from "../../core/multicursor/lines";
import { DEFAULT_EDITOR_PREFS, type EditorPrefs } from "../../core/editorPrefs";
import { pushToast } from "../../core/toastStore";
import {
  getMultiCursorStatusSnapshot,
  resetMultiCursorStatusStoreForTests,
} from "../../core/multiCursorStatusStore";
import {
  MultiCursor,
  buildTextDocument,
  multiCursorKey,
  cleanupMultiCursorMouseForView,
  collapseMultiCursor,
  collectColumnGeometry,
  computeColumnDragRanges,
  createMultiCursorDevHook,
  getMultiCursorState,
  handleMultiCursorCopy,
  handleMultiCursorCut,
  handleMultiCursorEditKeyDown,
  handleMultiCursorMouseDown,
  handleMultiCursorPaste,
  handleMultiCursorSoftBreak,
  handleMultiCursorTextInput,
  resetMultiCursorToastThrottleForTests,
  runBlockCommandMultiCursor,
  runMultiCursorAction,
  setMultiCursorRanges,
  toggleMarkMultiCursor,
  type MultiCursorOptions,
} from "./MultiCursor";

vi.mock("../../core/toastStore", () => ({
  pushToast: vi.fn(),
}));

const editors: Editor[] = [];

beforeEach(() => {
  resetMultiCursorStatusStoreForTests();
  resetMultiCursorToastThrottleForTests();
  vi.mocked(pushToast).mockClear();
});

afterEach(() => {
  for (const editor of editors.splice(0)) {
    cleanupMultiCursorMouseForView(editor.view);
    const element = editor.options.element as HTMLElement;
    editor.destroy();
    element.remove();
  }
});

interface MakeEditorResult {
  editor: Editor;
  setPrefs: (patch: Partial<EditorPrefs>) => void;
}

function makeEditor(
  content: string,
  prefs: Partial<EditorPrefs> = {},
  extra: Partial<MultiCursorOptions> = {},
  withTable = false,
): MakeEditorResult {
  const element = document.createElement("div");
  document.body.appendChild(element);
  let prefsObj: EditorPrefs = { ...DEFAULT_EDITOR_PREFS, ...prefs };
  const listeners = new Set<(value: EditorPrefs) => void>();
  const subscribePrefs =
    extra.subscribePrefs ??
    ((listener: (value: EditorPrefs) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    });
  const editor = new Editor({
    element,
    extensions: [
      StarterKit,
      ...(withTable
        ? [
            Table.configure({ resizable: false }),
            TableRow,
            TableHeader,
            TableCell,
          ]
        : []),
      MultiCursor.configure({
        getPrefs: () => prefsObj,
        subscribePrefs,
        editorId: "test-editor",
        ...extra,
      }),
    ],
    content,
  });
  editors.push(editor);
  return {
    editor,
    setPrefs(patch) {
      prefsObj = { ...prefsObj, ...patch };
      for (const listener of listeners) listener(prefsObj);
    },
  };
}

function select(editor: Editor, from: number, to = from): void {
  editor.view.dispatch(
    editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from, to)),
  );
}

function extrasRanges(editor: Editor) {
  return getMultiCursorState(editor.view.state).extras.map((anchor) => ({
    from: Math.min(anchor.anchor, anchor.head),
    to: Math.max(anchor.anchor, anchor.head),
  }));
}

function occurrenceRanges(editor: Editor, query: string) {
  const ranges: Array<{ from: number; to: number }> = [];
  editor.state.doc.descendants((node, pos) => {
    if (!node.isText || !node.text) return;
    let index = 0;
    while (true) {
      const hit = node.text.indexOf(query, index);
      if (hit < 0) break;
      ranges.push({ from: pos + hit, to: pos + hit + query.length });
      index = hit + query.length;
    }
  });
  return ranges;
}

function serializeNode(node: {
  isText?: boolean;
  text?: string | null;
  type: { name: string };
  forEach?: (fn: (child: unknown) => void) => void;
}): string {
  if (node.isText) return node.text ?? "";
  if (node.type.name === "hardBreak") return "\n";
  let out = "";
  node.forEach?.((child) => {
    out += serializeNode(
      child as {
        isText?: boolean;
        text?: string | null;
        type: { name: string };
        forEach?: (fn: (child: unknown) => void) => void;
      },
    );
  });
  return out;
}

function docText(editor: Editor): string {
  return serializeNode(editor.state.doc as unknown as {
    type: { name: string };
    forEach?: (fn: (child: unknown) => void) => void;
  });
}

function fakeClipboard(initial: Record<string, string> = {}) {
  const store: Record<string, string> = { ...initial };
  const preventDefault = vi.fn();
  const event = {
    clipboardData: {
      files: [] as File[],
      getData: (type: string) => store[type] ?? "",
      setData: (type: string, value: string) => {
        store[type] = value;
      },
    },
    preventDefault,
  } as unknown as ClipboardEvent;
  return { event, store, preventDefault, storeData: store };
}

function mockVerticalGeometry(editor: Editor, positions: number[]) {
  const coords = new Map<number, { left: number; right: number; top: number; bottom: number }>();
  positions.forEach((pos, index) => {
    const top = index * 20;
    coords.set(pos, { left: 100, right: 102, top, bottom: top + 16 });
  });
  vi.spyOn(editor.view, "coordsAtPos").mockImplementation((pos: number) => {
    const value = coords.get(pos);
    if (!value) throw new Error(`no coords for ${pos}`);
    return value;
  });
  vi.spyOn(editor.view, "posAtCoords").mockImplementation(({ top }: { left: number; top: number }) => {
    const idx = Math.max(0, Math.min(positions.length - 1, Math.floor(Math.max(0, top) / 20)));
    return { pos: positions[idx], inside: idx, affinity: 0 as const };
  });
}

describe("MultiCursor plugin state & decorations", () => {
  it("starts with no extras and no DOM cursors", () => {
    const { editor } = makeEditor("<p>hello world</p>");
    expect(getMultiCursorState(editor.state)).toEqual({
      extras: [],
      goalColumnX: null,
    });
    expect(editor.view.dom.getAttribute("data-multicursor-count")).toBeNull();
  });

  it("stores normalized extra ranges and publishes the count on the editor DOM", () => {
    const { editor } = makeEditor("<p>hello world</p>");
    select(editor, 4);
    setMultiCursorRanges(editor.view, [{ from: 1, to: 3 }, { from: 7, to: 7 }]);
    expect(extrasRanges(editor)).toEqual([
      { from: 1, to: 3 },
      { from: 7, to: 7 },
    ]);
    expect(editor.view.dom.getAttribute("data-multicursor-count")).toBe("3");
  });

  it("decorates non-empty extra ranges but never the primary selection", () => {
    const { editor } = makeEditor("<p>hello world</p>");
    select(editor, 1, 3);
    setMultiCursorRanges(editor.view, [{ from: 7, to: 11 }]);
    const html = editor.view.dom.innerHTML;
    expect(html).toContain("mc-selection");
    expect(html).toContain('data-mc-extra="1"');
  });

  it("renders empty extras as aria-hidden caret widgets and clears decorations on collapse", () => {
    const { editor } = makeEditor("<p>hello world</p>");
    select(editor, 3);
    setMultiCursorRanges(editor.view, [{ from: 7, to: 7 }]);
    const caret = editor.view.dom.querySelector(".mc-caret");
    expect(caret).not.toBeNull();
    expect(caret?.getAttribute("aria-hidden")).toBe("true");
    expect(collapseMultiCursor(editor.view)).toBe(true);
    expect(editor.view.dom.querySelector(".mc-caret")).toBeNull();
    expect(editor.view.dom.getAttribute("data-multicursor-count")).toBeNull();
  });

  it("does not decorate ranges crossing separate blocks", () => {
    const { editor } = makeEditor("<p>first</p><p>second</p>");
    select(editor, 1);
    setMultiCursorRanges(editor.view, [{ from: 3, to: 9 }]);
    const selections = editor.view.dom.querySelectorAll(".mc-selection");
    expect(selections.length).toBeGreaterThan(0);
    for (const el of Array.from(selections)) {
      expect(el.textContent).not.toContain("firstsecond");
    }
  });

  it("selection-only transactions do not emit update or create undo steps", () => {
    const { editor } = makeEditor("<p>hello world</p>");
    select(editor, 1);
    const onUpdate = vi.fn();
    editor.on("update", onUpdate);
    setMultiCursorRanges(editor.view, [{ from: 7, to: 7 }]);
    expect(onUpdate).not.toHaveBeenCalled();
    expect(editor.can().undo()).toBe(false);
  });

  it("collapses extras when an external selection-set transaction arrives", () => {
    const { editor } = makeEditor("<p>hello world</p>");
    select(editor, 1);
    setMultiCursorRanges(editor.view, [{ from: 7, to: 7 }]);
    select(editor, 4);
    expect(extrasRanges(editor)).toEqual([]);
  });

  it("maps extras through external document changes and drops deleted ranges", () => {
    const { editor } = makeEditor("<p>hello world</p>");
    select(editor, 1);
    setMultiCursorRanges(editor.view, [
      { from: 3, to: 5 },
      { from: 9, to: 11 },
    ]);
    editor.view.dispatch(editor.state.tr.insertText("XX", 1, 1));
    expect(extrasRanges(editor)).toEqual([
      { from: 5, to: 7 },
      { from: 11, to: 13 },
    ]);
    editor.view.dispatch(editor.state.tr.delete(5, 7));
    expect(extrasRanges(editor)).toEqual([{ from: 9, to: 11 }]);
  });
});

describe("MultiCursor lifecycle, Vim inertness and IME", () => {
  it("is inert while vimMode is enabled and collapses via prefs subscription", () => {
    const { editor, setPrefs } = makeEditor("<p>hello world</p>", {
      vimMode: false,
    });
    select(editor, 1);
    setMultiCursorRanges(editor.view, [{ from: 7, to: 7 }]);
    expect(extrasRanges(editor)).toEqual([{ from: 7, to: 7 }]);
    setPrefs({ vimMode: true });
    expect(extrasRanges(editor)).toEqual([]);
    expect(editor.view.dom.getAttribute("data-multicursor-count")).toBeNull();
    expect(
      runMultiCursorAction("md.selectNextOccurrence", editor.view),
    ).toBe(false);
    const clipboard = fakeClipboard();
    expect(handleMultiCursorCopy(editor.view, clipboard.event)).toBe(false);
  });

  it("ignores actions and edits when created with vimMode already on", () => {
    const { editor } = makeEditor("<p>foo foo</p>", { vimMode: true });
    select(editor, 1, 4);
    expect(
      runMultiCursorAction("md.selectNextOccurrence", editor.view),
    ).toBe(false);
    expect(extrasRanges(editor)).toEqual([]);
    const { event } = fakeClipboard({ "text/plain": "x" });
    expect(handleMultiCursorPaste(editor.view, event)).toBe(false);
  });

  it("collapses extras on blur", () => {
    const { editor } = makeEditor("<p>hello world</p>");
    select(editor, 1);
    setMultiCursorRanges(editor.view, [{ from: 7, to: 7 }]);
    editor.view.dom.dispatchEvent(new FocusEvent("blur"));
    expect(extrasRanges(editor)).toEqual([]);
  });

  it("collapses extras on compositionstart", () => {
    const { editor } = makeEditor("<p>hello world</p>");
    select(editor, 1);
    setMultiCursorRanges(editor.view, [{ from: 7, to: 7 }]);
    editor.view.dom.dispatchEvent(new Event("compositionstart"));
    expect(extrasRanges(editor)).toEqual([]);
  });

  it("clears extras when the editor turns non-editable", async () => {
    let editable = true;
    const { editor } = makeEditor("<p>hello world</p>", {}, {
      getEditable: () => editable,
    });
    select(editor, 1);
    setMultiCursorRanges(editor.view, [{ from: 7, to: 7 }]);
    expect(
      runMultiCursorAction("md.selectNextOccurrence", editor.view),
    ).toBe(true);
    editable = false;
    editor.view.dispatch(editor.state.tr.insertText("x", 1));
    expect(extrasRanges(editor)).toEqual([]);
    expect(
      runMultiCursorAction("md.selectNextOccurrence", editor.view),
    ).toBe(false);
    await Promise.resolve();
  });

  it("publishes status only while focused and clears on destroy", () => {
    const { editor } = makeEditor("<p>hello world</p>");
    vi.spyOn(editor.view, "hasFocus").mockReturnValue(true);
    select(editor, 1);
    setMultiCursorRanges(editor.view, [{ from: 7, to: 7 }]);
    expect(getMultiCursorStatusSnapshot()).toEqual({
      editorId: "test-editor",
      count: 2,
    });
    const live = editor.view.dom.parentElement?.querySelector<HTMLElement>(
      ".mc-aria-live",
    );
    expect(live?.textContent).toBe("多光标：2 个选区");
    expect(live?.className).toContain("mc-aria-live");
    // jsdom does not load editor.css into getComputedStyle, so assert the
    // stylesheet rule that makes the live region visually hidden (1px box,
    // absolute, clipped) while preserving its className and accessibility.
    const css = readFileSync("src/styles/editor.css", "utf8");
    const rule =
      /\.mc-aria-live\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toMatch(/position:\s*absolute/);
    expect(rule).toMatch(/width:\s*1px/);
    expect(rule).toMatch(/height:\s*1px/);
    expect(rule).toMatch(/overflow:\s*hidden/);
    expect(rule).toMatch(/clip:\s*rect\(0 0 0 0\)/);
    expect(rule).toMatch(/clip-path:\s*inset\(50%\)/);
    collapseMultiCursor(editor.view);
    expect(getMultiCursorStatusSnapshot()).toEqual({ editorId: null, count: 0 });
  });
});

describe("MultiCursor occurrence and vertical actions", () => {
  it("selects the word on first Mod+D press, then adds next occurrences and wraps", () => {
    const { editor } = makeEditor("<p>foo bar foo baz foo</p>");
    const matches = occurrenceRanges(editor, "foo");
    expect(matches.length).toBe(3);
    select(editor, 2);
    runMultiCursorAction("md.selectNextOccurrence", editor.view);
    expect(editor.state.selection.from).toBe(matches[0].from);
    expect(editor.state.selection.to).toBe(matches[0].to);
    expect(extrasRanges(editor)).toEqual([]);

    runMultiCursorAction("md.selectNextOccurrence", editor.view);
    expect(editor.state.selection.from).toBe(matches[1].from);
    expect(editor.state.selection.to).toBe(matches[1].to);
    expect(extrasRanges(editor)).toEqual([matches[0]]);

    runMultiCursorAction("md.selectNextOccurrence", editor.view);
    expect(editor.state.selection.from).toBe(matches[2].from);
    expect(extrasRanges(editor)).toEqual([matches[0], matches[1]]);

    runMultiCursorAction("md.selectNextOccurrence", editor.view);
    expect(editor.state.selection.from).toBe(matches[2].from);
    expect(extrasRanges(editor)).toEqual([matches[0], matches[1]]);
    expect(vi.mocked(pushToast)).toHaveBeenCalledWith(
      expect.objectContaining({ message: "没有更多匹配项。" }),
    );
  });

  it("shows the no-more-matches toast when nothing remains", () => {
    const { editor } = makeEditor("<p>foo foo</p>", {}, {}, false);
    const matches = occurrenceRanges(editor, "foo");
    select(editor, matches[0].from, matches[0].to);
    setMultiCursorRanges(editor.view, [matches[1]]);
    runMultiCursorAction("md.selectNextOccurrence", editor.view);
    expect(vi.mocked(pushToast)).toHaveBeenCalledWith(
      expect.objectContaining({ message: "没有更多匹配项。" }),
    );
  });

  it("selectAllOccurrences expands an empty caret and adds every other match", () => {
    const { editor } = makeEditor("<p>cat dog cat bird cat</p>");
    const matches = occurrenceRanges(editor, "cat");
    select(editor, 2);
    runMultiCursorAction("md.selectAllOccurrences", editor.view);
    expect(editor.state.selection.from).toBe(matches[0].from);
    expect(editor.state.selection.to).toBe(matches[0].to);
    expect(extrasRanges(editor)).toEqual([matches[1], matches[2]]);
  });

  it("selectAllOccurrences toasts when the word appears only once", () => {
    const { editor } = makeEditor("<p>unique word</p>");
    select(editor, 3);
    runMultiCursorAction("md.selectAllOccurrences", editor.view);
    expect(editor.state.selection.from).toBe(1);
    expect(editor.state.selection.to).toBe(7);
    expect(vi.mocked(pushToast)).toHaveBeenCalledWith(
      expect.objectContaining({ message: "没有更多匹配项。" }),
    );
  });

  it("adds cursors above/below along the goal column and rejects duplicates", () => {
    const { editor } = makeEditor("<p>first</p><p>secon</p><p>third</p>");
    const p2 = editor.state.doc.child(1);
    const pos2 = editor.state.doc.child(0).nodeSize + 3;
    expect(p2.textContent).toBe("secon");
    const pos1 = 3;
    const pos3 = editor.state.doc.child(0).nodeSize + editor.state.doc.child(1).nodeSize + 3;
    mockVerticalGeometry(editor, [pos1, pos2, pos3]);
    select(editor, pos2);
    runMultiCursorAction("md.addCursorBelow", editor.view);
    expect(extrasRanges(editor)).toEqual([{ from: pos3, to: pos3 }]);
    expect(getMultiCursorState(editor.state).goalColumnX).toBe(101);
    runMultiCursorAction("md.addCursorBelow", editor.view);
    expect(extrasRanges(editor)).toEqual([{ from: pos3, to: pos3 }]);
    runMultiCursorAction("md.addCursorAbove", editor.view);
    expect(extrasRanges(editor)).toEqual([
      { from: pos1, to: pos1 },
      { from: pos3, to: pos3 },
    ]);
  });

  it("probes across paragraph gaps when vertical targets land on block boundaries", () => {
    const { editor } = makeEditor("<p>first</p><p>secon</p><p>third</p>");
    const pos1 = 3;
    const pos2 = editor.state.doc.child(0).nodeSize + 3;
    const pos3 = editor.state.doc.child(0).nodeSize + editor.state.doc.child(1).nodeSize + 3;
    vi.spyOn(editor.view, "coordsAtPos").mockImplementation((pos: number) => {
      if (pos === pos2) return { left: 100, right: 102, top: 100, bottom: 121 };
      if (pos === pos3) return { left: 100, right: 102, top: 150, bottom: 171 };
      return { left: 100, right: 102, top: 40, bottom: 61 };
    });
    vi.spyOn(editor.view, "posAtCoords").mockImplementation(({ top }: { left: number; top: number }) => {
      if (top < 70) return { pos: pos1, inside: 0, affinity: 0 as const };
      if (top >= 140) return { pos: pos3, inside: 2, affinity: 0 as const };
      return { pos: 0, inside: 0, affinity: 0 as const };
    });
    select(editor, pos2);
    runMultiCursorAction("md.addCursorAbove", editor.view);
    expect(extrasRanges(editor)).toEqual([{ from: pos1, to: pos1 }]);
  });

  it("splits selected lines into one caret each, with a caret at every line end", () => {
    const { editor } = makeEditor("<p>one<br>two</p>");
    select(editor, 1, 8);
    runMultiCursorAction("md.splitLinesIntoCarets", editor.view);
    expect(editor.state.selection.empty).toBe(true);
    expect(editor.state.selection.from).toBe(4);
    expect(extrasRanges(editor)).toEqual([{ from: 8, to: 8 }]);
  });
});

describe("MultiCursor editing, marks and block commands", () => {
  it("inserts text at every cursor in one transaction mapped after all edits", () => {
    const { editor } = makeEditor("<p>abc def ghi</p>");
    const onUpdate = vi.fn();
    editor.on("update", onUpdate);
    select(editor, 2);
    setMultiCursorRanges(editor.view, [{ from: 6, to: 6 }, { from: 10, to: 10 }]);
    expect(handleMultiCursorTextInput(editor.view, 2, 2, "X")).toBe(true);
    expect(docText(editor)).toBe("aXbc dXef gXhi");
    expect(onUpdate).toHaveBeenCalledTimes(1);
    const extras = extrasRanges(editor);
    expect(editor.state.selection.from).toBe(3);
    expect(extras.map((range) => range.from)).toEqual([8, 13]);
  });

  it("deletes the previous code point at every cursor", () => {
    const { editor } = makeEditor("<p>alpha</p><p>beta</p>");
    const second = editor.state.doc.child(0).nodeSize + 1;
    select(editor, 6);
    setMultiCursorRanges(editor.view, [{ from: second + 2, to: second + 2 }]);
    expect(handleMultiCursorEditKeyDown(
      editor.view,
      new KeyboardEvent("keydown", { key: "Backspace" }),
    )).toBe(true);
    expect(docText(editor)).toBe("alphbta");
  });

  it("joins backward when a cursor sits at the start of a non-first block", () => {
    const { editor } = makeEditor("<p>alpha</p><p>beta</p>");
    const second = editor.state.doc.child(0).nodeSize + 1;
    select(editor, 2);
    setMultiCursorRanges(editor.view, [{ from: second, to: second }]);
    handleMultiCursorEditKeyDown(
      editor.view,
      new KeyboardEvent("keydown", { key: "Backspace" }),
    );
    expect(docText(editor)).toBe("lphabeta");
    expect(editor.state.selection.from).toBe(1);
    expect(extrasRanges(editor)).toEqual([{ from: 5, to: 5 }]);
  });

  it("deletes forward at every cursor and joins forward at block ends", () => {
    const { editor } = makeEditor("<p>alpha</p><p>beta</p>");
    const p1End = 6;
    select(editor, 1);
    setMultiCursorRanges(editor.view, [{ from: p1End, to: p1End }]);
    handleMultiCursorEditKeyDown(
      editor.view,
      new KeyboardEvent("keydown", { key: "Delete" }),
    );
    expect(docText(editor)).toBe("lphabeta");
    expect(editor.state.selection.from).toBe(1);
  });

  it("splits paragraphs on Enter at every cursor and inserts newline in code blocks", () => {
    const { editor } = makeEditor("<p>abcd</p><pre><code>xy</code></pre>");
    const codeStart = editor.state.doc.child(0).nodeSize + 1;
    select(editor, 2);
    setMultiCursorRanges(editor.view, [{ from: codeStart + 1, to: codeStart + 1 }]);
    handleMultiCursorEditKeyDown(
      editor.view,
      new KeyboardEvent("keydown", { key: "Enter" }),
    );
    expect(docText(editor)).toBe("abcdx\ny");
    expect(editor.state.selection.from).toBe(4);
    expect(extrasRanges(editor)).toEqual([{ from: 11, to: 11 }]);
  });

  it("inserts hard breaks on Shift+Enter for each cursor", () => {
    const { editor } = makeEditor("<p>abcd</p>");
    select(editor, 2);
    setMultiCursorRanges(editor.view, [{ from: 4, to: 4 }]);
    expect(handleMultiCursorSoftBreak(editor.view)).toBe(true);
    expect(docText(editor)).toBe("a\nbc\nd");
    expect(extrasRanges(editor)).toEqual([{ from: 6, to: 6 }]);
  });

  it("toggles marks all-or-nothing across extra ranges", () => {
    const { editor } = makeEditor("<p>one two</p>");
    select(editor, 1, 4);
    setMultiCursorRanges(editor.view, [{ from: 5, to: 8 }]);
    expect(toggleMarkMultiCursor(editor.view, "bold")).toBe(true);
    expect(editor.state.doc.rangeHasMark(1, 4, editor.schema.marks.bold)).toBe(true);
    expect(editor.state.doc.rangeHasMark(5, 8, editor.schema.marks.bold)).toBe(true);
    expect(toggleMarkMultiCursor(editor.view, "bold")).toBe(true);
    expect(editor.state.doc.rangeHasMark(1, 4, editor.schema.marks.bold)).toBe(false);
  });

  it("intercepts Mod+B for multi-cursor marks and consumes the event", () => {
    const { editor } = makeEditor("<p>one two</p>");
    select(editor, 1, 4);
    setMultiCursorRanges(editor.view, [{ from: 5, to: 8 }]);
    const event = new KeyboardEvent("keydown", {
      key: "b",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    expect(handleMultiCursorEditKeyDown(editor.view, event)).toBe(true);
    expect(event.defaultPrevented).toBe(true);
    expect(editor.state.doc.rangeHasMark(1, 4, editor.schema.marks.bold)).toBe(true);
    expect(editor.state.doc.rangeHasMark(5, 8, editor.schema.marks.bold)).toBe(true);
  });

  it("applies and toggles block commands across all covered text blocks", () => {
    const { editor } = makeEditor("<p>one</p><p>two</p>");
    const secondPara = 1 + 4; // p size = 3 + 2
    select(editor, 1);
    setMultiCursorRanges(editor.view, [{ from: secondPara + 1, to: secondPara + 1 }]);
    expect(runBlockCommandMultiCursor(editor.view, "heading2")).toBe(true);
    expect(editor.state.doc.child(0).type.name).toBe("heading");
    expect(editor.state.doc.child(0).attrs.level).toBe(2);
    expect(editor.state.doc.child(1).type.name).toBe("heading");
    expect(runBlockCommandMultiCursor(editor.view, "heading2")).toBe(true);
    expect(editor.state.doc.child(0).type.name).toBe("paragraph");
    expect(editor.state.doc.child(1).type.name).toBe("paragraph");
  });

  it("wraps and lifts blockquotes across multiple cursors", () => {
    const { editor } = makeEditor("<p>one</p><p>two</p>");
    const secondPara = 5;
    select(editor, 1);
    setMultiCursorRanges(editor.view, [{ from: secondPara + 1, to: secondPara + 1 }]);
    expect(runBlockCommandMultiCursor(editor.view, "blockquote")).toBe(true);
    expect(editor.state.doc.child(0).type.name).toBe("blockquote");
    expect(editor.state.doc.child(1).type.name).toBe("blockquote");
    select(editor, 2);
    setMultiCursorRanges(editor.view, [{ from: secondPara + 3, to: secondPara + 3 }]);
    expect(runBlockCommandMultiCursor(editor.view, "blockquote")).toBe(true);
    expect(editor.state.doc.child(0).type.name).toBe("paragraph");
  });

  it("toasts the unsupported-block message for table cells and code blocks", () => {
    const { editor } = makeEditor(
      "<table><tbody><tr><td><p>cell</p></td><td><p>two</p></td></tr></tbody></table>",
      {},
      {},
      true,
    );
    const cellPos: number[] = [];
    editor.state.doc.descendants((node, pos) => {
      if (node.isText && (node.text === "cell" || node.text === "two")) {
        cellPos.push(pos);
      }
    });
    expect(cellPos.length).toBe(2);
    select(editor, cellPos[0]);
    setMultiCursorRanges(editor.view, [{ from: cellPos[1], to: cellPos[1] }]);
    expect(runBlockCommandMultiCursor(editor.view, "heading2")).toBe(true);
    expect(vi.mocked(pushToast)).toHaveBeenCalledWith(
      expect.objectContaining({ message: "当前块不支持该格式。" }),
    );

    resetMultiCursorToastThrottleForTests();
    vi.mocked(pushToast).mockClear();
    const codeEditor = makeEditor("<pre><code>code</code></pre>");
    select(codeEditor.editor, 3);
    setMultiCursorRanges(codeEditor.editor.view, [{ from: 4, to: 4 }]);
    expect(runBlockCommandMultiCursor(codeEditor.editor.view, "heading2")).toBe(true);
    expect(vi.mocked(pushToast)).toHaveBeenCalledWith(
      expect.objectContaining({ message: "当前块不支持该格式。" }),
    );
  });
});

describe("MultiCursor clipboard", () => {
  it("copies each extra range and empty caret line as newline-joined text", () => {
    const { editor } = makeEditor("<p>one two</p><p>three</p>");
    select(editor, 5);
    setMultiCursorRanges(editor.view, [{ from: 1, to: 4 }]);
    const clip = fakeClipboard();
    expect(handleMultiCursorCopy(editor.view, clip.event)).toBe(true);
    expect(clip.store["text/plain"]).toBe("one\none two");
    expect(clip.preventDefault).toHaveBeenCalled();
  });

  it("cuts all ranges and whole lines in a single transaction", () => {
    const { editor } = makeEditor("<p>one two</p><p>three</p>");
    const onUpdate = vi.fn();
    editor.on("update", onUpdate);
    select(editor, 5, 7);
    setMultiCursorRanges(editor.view, [{ from: 1, to: 1 }]);
    const clip = fakeClipboard();
    expect(handleMultiCursorCut(editor.view, clip.event)).toBe(true);
    expect(clip.store["text/plain"]).toBe("one two\ntw");
    // The whole-line delete overlaps the primary range: union deletes once.
    expect(docText(editor)).toBe("three");
    expect(onUpdate).toHaveBeenCalledTimes(1);
  });

  it("pastes one line per cursor when the line count matches", () => {
    const { editor } = makeEditor("<p>a b</p><p>c</p>");
    const second = editor.state.doc.child(0).nodeSize + 1;
    select(editor, 1);
    setMultiCursorRanges(editor.view, [{ from: second, to: second }]);
    const clip = fakeClipboard({ "text/plain": "X\nY\n" });
    expect(handleMultiCursorPaste(editor.view, clip.event)).toBe(true);
    expect(docText(editor)).toBe("Xa bYc");
  });

  it("inserts whole multiline clipboard text at every cursor with hard breaks", () => {
    const { editor } = makeEditor("<p>a b</p>");
    select(editor, 1);
    setMultiCursorRanges(editor.view, [{ from: 3, to: 3 }]);
    const clip = fakeClipboard({ "text/plain": "X\nY\nZ" });
    expect(handleMultiCursorPaste(editor.view, clip.event)).toBe(true);
    expect(docText(editor)).toBe("X\nY\nZa X\nY\nZb");
  });

  it("falls back to the single-cursor path for rich HTML or files and collapses extras", () => {
    const { editor } = makeEditor("<p>one two</p>");
    select(editor, 1);
    setMultiCursorRanges(editor.view, [{ from: 5, to: 5 }]);
    const html = fakeClipboard({ "text/plain": "x", "text/html": "<b>x</b>" });
    expect(handleMultiCursorPaste(editor.view, html.event)).toBe(false);
    expect(extrasRanges(editor)).toEqual([]);
    select(editor, 1);
    setMultiCursorRanges(editor.view, [{ from: 5, to: 5 }]);
    const files = fakeClipboard({ "text/plain": "x" });
    (files.event.clipboardData as unknown as { files: File[] }).files = [
      new File(["a"], "a.png"),
    ];
    expect(handleMultiCursorPaste(editor.view, files.event)).toBe(false);
    expect(extrasRanges(editor)).toEqual([]);
  });

  it("falls back and collapses when the clipboard text is empty", () => {
    const { editor } = makeEditor("<p>one two</p>");
    select(editor, 1);
    setMultiCursorRanges(editor.view, [{ from: 5, to: 5 }]);
    const clip = fakeClipboard({ "text/plain": "\n" });
    expect(handleMultiCursorPaste(editor.view, clip.event)).toBe(false);
    expect(extrasRanges(editor)).toEqual([]);
  });

  it("keeps per-range marks when pasting one line per range across bold and plain", () => {
    const { editor } = makeEditor("<p><strong>alpha</strong></p><p>beta</p>");
    const bold = editor.schema.marks.bold;
    const [alpha] = occurrenceRanges(editor, "alpha");
    const [beta] = occurrenceRanges(editor, "beta");
    select(editor, alpha.from, alpha.to);
    setMultiCursorRanges(editor.view, [{ from: beta.from, to: beta.from }]);
    const clip = fakeClipboard({ "text/plain": "ONE\nTWO" });
    expect(handleMultiCursorPaste(editor.view, clip.event)).toBe(true);
    expect(docText(editor)).toBe("ONETWObeta");
    const [one] = occurrenceRanges(editor, "ONE");
    const [two] = occurrenceRanges(editor, "TWO");
    expect(editor.state.doc.rangeHasMark(one.from, one.to, bold)).toBe(true);
    expect(editor.state.doc.rangeHasMark(two.from, two.to, bold)).toBe(false);
    editor.commands.undo();
    expect(docText(editor)).toBe("alphabeta");
    const [alphaAgain] = occurrenceRanges(editor, "alpha");
    expect(editor.state.doc.rangeHasMark(alphaAgain.from, alphaAgain.to, bold)).toBe(true);
  });

  it("keeps per-range marks for whole-text paste into bold and italic targets", () => {
    const { editor } = makeEditor(
      "<p><strong>alpha</strong> <em>beta</em> gamma</p>",
    );
    const bold = editor.schema.marks.bold;
    const italic = editor.schema.marks.italic;
    const [alpha] = occurrenceRanges(editor, "alpha");
    const [beta] = occurrenceRanges(editor, "beta");
    select(editor, alpha.from, alpha.to);
    setMultiCursorRanges(editor.view, [{ from: beta.from + 1, to: beta.from + 1 }]);
    const clip = fakeClipboard({ "text/plain": "ONE" });
    expect(handleMultiCursorPaste(editor.view, clip.event)).toBe(true);
    expect(docText(editor)).toBe("ONE bONEeta gamma");
    const ones = occurrenceRanges(editor, "ONE");
    expect(ones).toHaveLength(2);
    expect(editor.state.doc.rangeHasMark(ones[0].from, ones[0].to, bold)).toBe(true);
    expect(editor.state.doc.rangeHasMark(ones[0].from, ones[0].to, italic)).toBe(false);
    expect(editor.state.doc.rangeHasMark(ones[1].from, ones[1].to, italic)).toBe(true);
    expect(editor.state.doc.rangeHasMark(ones[1].from, ones[1].to, bold)).toBe(false);
    editor.commands.undo();
    expect(docText(editor)).toBe("alpha beta gamma");
    const [alphaAgain] = occurrenceRanges(editor, "alpha");
    const [betaAgain] = occurrenceRanges(editor, "beta");
    expect(editor.state.doc.rangeHasMark(alphaAgain.from, alphaAgain.to, bold)).toBe(true);
    expect(editor.state.doc.rangeHasMark(betaAgain.from, betaAgain.to, italic)).toBe(true);
  });

  it("keeps mixed bold/italic/plain marks for three ranges and restores them on undo", () => {
    const { editor } = makeEditor(
      "<p><strong>alpha</strong> <em>beta</em> gamma</p>",
    );
    const bold = editor.schema.marks.bold;
    const italic = editor.schema.marks.italic;
    let updates = 0;
    editor.on("update", () => {
      updates += 1;
    });
    const [alpha] = occurrenceRanges(editor, "alpha");
    const [beta] = occurrenceRanges(editor, "beta");
    const [gamma] = occurrenceRanges(editor, "gamma");
    // Primary caret is in the plain third range; extras are bold and italic.
    select(editor, gamma.from + 1);
    setMultiCursorRanges(editor.view, [
      { from: alpha.from + 1, to: alpha.from + 1 },
      { from: beta.from + 1, to: beta.from + 1 },
    ]);
    const clip = fakeClipboard({ "text/plain": "ONE\nTWO\nTHREE" });
    expect(handleMultiCursorPaste(editor.view, clip.event)).toBe(true);
    expect(updates).toBe(1);
    expect(docText(editor)).toBe("aONElpha bTWOeta gTHREEamma");
    const [one] = occurrenceRanges(editor, "ONE");
    const [two] = occurrenceRanges(editor, "TWO");
    const [three] = occurrenceRanges(editor, "THREE");
    expect(editor.state.doc.rangeHasMark(one.from, one.to, bold)).toBe(true);
    expect(editor.state.doc.rangeHasMark(one.from, one.to, italic)).toBe(false);
    expect(editor.state.doc.rangeHasMark(two.from, two.to, italic)).toBe(true);
    expect(editor.state.doc.rangeHasMark(two.from, two.to, bold)).toBe(false);
    expect(editor.state.doc.rangeHasMark(three.from, three.to, bold)).toBe(false);
    expect(editor.state.doc.rangeHasMark(three.from, three.to, italic)).toBe(false);
    editor.commands.undo();
    expect(docText(editor)).toBe("alpha beta gamma");
    const [alphaAgain] = occurrenceRanges(editor, "alpha");
    const [betaAgain] = occurrenceRanges(editor, "beta");
    expect(editor.state.doc.rangeHasMark(alphaAgain.from, alphaAgain.to, bold)).toBe(true);
    expect(editor.state.doc.rangeHasMark(betaAgain.from, betaAgain.to, italic)).toBe(true);
  });

  it("falls back to storedMarks only for the primary paste target", () => {
    const { editor } = makeEditor("<p>alpha beta</p>");
    const bold = editor.schema.marks.bold;
    const [beta] = occurrenceRanges(editor, "beta");
    select(editor, 1);
    setMultiCursorRanges(editor.view, [{ from: beta.from + 1, to: beta.from + 1 }]);
    editor.view.dispatch(
      editor.state.tr.setStoredMarks([bold.create()]),
    );
    const clip = fakeClipboard({ "text/plain": "X\nY" });
    expect(handleMultiCursorPaste(editor.view, clip.event)).toBe(true);
    const [x] = occurrenceRanges(editor, "X");
    const [y] = occurrenceRanges(editor, "Y");
    expect(editor.state.doc.rangeHasMark(x.from, x.to, bold)).toBe(true);
    expect(editor.state.doc.rangeHasMark(y.from, y.to, bold)).toBe(false);
    editor.commands.undo();
    expect(docText(editor)).toBe("alpha beta");
  });
});

describe("MultiCursor mouse, dev hook and status", () => {
  it("adds, ignores primary and removes extras with Alt+click", () => {
    const { editor } = makeEditor("<p>hello world</p>");
    select(editor, 1, 4);
    setMultiCursorRanges(editor.view, [{ from: 7, to: 7 }]);
    const posMap: Record<number, number> = { 0: 2, 12: 10, 10: 10, 7: 9 };
    vi.spyOn(editor.view, "posAtCoords").mockImplementation(({ left }) => ({
      pos: posMap[left] ?? 9,
      inside: 0,
      affinity: 0 as const,
    }));
    const down = (x: number, extra: MouseEventInit = {}) =>
      handleMultiCursorMouseDown(
        editor.view,
        new MouseEvent("mousedown", {
          button: 0,
          altKey: true,
          clientX: x,
          clientY: 0,
          bubbles: true,
          cancelable: true,
          ...extra,
        }),
      );
    expect(down(12)).toBe(true);
    window.dispatchEvent(new MouseEvent("mouseup", { clientX: 12, clientY: 0 }));
    expect(extrasRanges(editor)).toEqual([
      { from: 7, to: 7 },
      { from: 10, to: 10 },
    ]);
    expect(down(0)).toBe(true);
    window.dispatchEvent(new MouseEvent("mouseup", { clientX: 0, clientY: 0 }));
    expect(extrasRanges(editor)).toEqual([
      { from: 7, to: 7 },
      { from: 10, to: 10 },
    ]);
    expect(down(10)).toBe(true);
    window.dispatchEvent(new MouseEvent("mouseup", { clientX: 10, clientY: 0 }));
    expect(extrasRanges(editor)).toEqual([{ from: 7, to: 7 }]);
  });

  it("removes an extra cursor when Alt+clicking its exact position", () => {
    const { editor } = makeEditor("<p>hello world</p>");
    select(editor, 1, 3);
    setMultiCursorRanges(editor.view, [{ from: 7, to: 7 }, { from: 10, to: 10 }]);
    vi.spyOn(editor.view, "posAtCoords").mockImplementation(({ left }) => ({
      pos: left,
      inside: 0,
      affinity: 0 as const,
    }));
    handleMultiCursorMouseDown(
      editor.view,
      new MouseEvent("mousedown", {
        button: 0,
        altKey: true,
        clientX: 7,
        clientY: 0,
        bubbles: true,
        cancelable: true,
      }),
    );
    window.dispatchEvent(new MouseEvent("mouseup", { clientX: 7, clientY: 0 }));
    expect(extrasRanges(editor)).toEqual([{ from: 10, to: 10 }]);
  });

  it("ignores Alt+click on interactive targets and inline atoms", () => {
    const { editor } = makeEditor("<p>hello world</p>");
    select(editor, 1);
    vi.spyOn(editor.view, "posAtCoords").mockReturnValue({ pos: 7, inside: 0, affinity: 0 });
    const button = document.createElement("button");
    editor.view.dom.appendChild(button);
    const event = new MouseEvent("mousedown", {
      button: 0,
      altKey: true,
      clientX: 20,
      clientY: 0,
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(event, "target", { value: button });
    handleMultiCursorMouseDown(editor.view, event);
    window.dispatchEvent(new MouseEvent("mouseup", { clientX: 20, clientY: 0 }));
    expect(extrasRanges(editor)).toEqual([]);
  });

  it("creates a rectangular column selection on Alt+Shift+drag and restores on Escape", () => {
    const { editor } = makeEditor("<p>abcd</p><p>efgh</p>");
    const p2 = editor.state.doc.child(0).nodeSize + 1;
    const coords = (pos: number) => ({ left: (pos % 10) * 10, right: (pos % 10) * 10 + 10, top: 0, bottom: 16 });
    vi.spyOn(editor.view, "coordsAtPos").mockImplementation((pos: number) => coords(pos));
    vi.spyOn(editor.view, "posAtCoords").mockImplementation(({ top }: { left: number; top: number }) => ({
      pos: top >= 20 ? p2 : 1,
      inside: 0,
      affinity: 0 as const,
    }));
    select(editor, 1);
    const down = new MouseEvent("mousedown", {
      button: 0,
      altKey: true,
      shiftKey: true,
      clientX: 5,
      clientY: 4,
      bubbles: true,
      cancelable: true,
    });
    expect(handleMultiCursorMouseDown(editor.view, down)).toBe(true);
    window.dispatchEvent(
      new MouseEvent("mousemove", { clientX: 25, clientY: 24, bubbles: true }),
    );
    expect(extrasRanges(editor).length).toBeGreaterThanOrEqual(1);
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    expect(extrasRanges(editor)).toEqual([]);
    expect(editor.state.selection.from).toBe(1);
  });

  it("finishes a column drag on mouseup and commits multiple ranges", () => {
    const { editor } = makeEditor("<p>abcd</p><p>efgh</p>");
    const p2 = editor.state.doc.child(0).nodeSize + 1;
    const coords = (pos: number) => ({ left: (pos % 10) * 10, right: (pos % 10) * 10 + 10, top: 0, bottom: 16 });
    vi.spyOn(editor.view, "coordsAtPos").mockImplementation((pos: number) => coords(pos));
    vi.spyOn(editor.view, "posAtCoords").mockImplementation(({ top }: { left: number; top: number }) => ({
      pos: top >= 20 ? p2 : 1,
      inside: 0,
      affinity: 0 as const,
    }));
    select(editor, 1);
    handleMultiCursorMouseDown(
      editor.view,
      new MouseEvent("mousedown", {
        button: 0,
        altKey: true,
        shiftKey: true,
        clientX: 5,
        clientY: 4,
        bubbles: true,
        cancelable: true,
      }),
    );
    window.dispatchEvent(
      new MouseEvent("mouseup", { clientX: 25, clientY: 24, bubbles: true }),
    );
    expect(extrasRanges(editor).length).toBeGreaterThanOrEqual(1);
    expect(editor.state.selection.from).toBe(1);
  });

  it("exposes the dev hook getExtras / setRanges / runAction / clear", () => {
    const { editor } = makeEditor("<p>foo bar foo</p>");
    const matches = occurrenceRanges(editor, "foo");
    select(editor, matches[0].from, matches[0].to);
    const hook = createMultiCursorDevHook(editor);
    hook.setRanges([matches[1]]);
    expect(hook.getExtras()).toEqual([matches[1]]);
    hook.clear();
    expect(hook.getExtras()).toEqual([]);
    expect(hook.runAction("selectNextOccurrence")).toBe(true);
    expect(hook.getExtras().length).toBe(1);
  });

  it("cleans mouse listeners when the view is destroyed", () => {
    const { editor } = makeEditor("<p>hello world</p>");
    select(editor, 1);
    vi.spyOn(editor.view, "posAtCoords").mockReturnValue({ pos: 4, inside: 0, affinity: 0 });
    handleMultiCursorMouseDown(
      editor.view,
      new MouseEvent("mousedown", {
        button: 0,
        altKey: true,
        clientX: 10,
        clientY: 0,
        bubbles: true,
        cancelable: true,
      }),
    );
    cleanupMultiCursorMouseForView(editor.view);
    window.dispatchEvent(new MouseEvent("mouseup", { clientX: 10, clientY: 0 }));
    expect(extrasRanges(editor)).toEqual([]);
  });
});

describe("MultiCursor S7 regression hardening", () => {
  it("returns null decorations without extras and while Vim or non-editable guards apply", () => {
    const { editor, setPrefs } = makeEditor("<p>hello world</p>");
    const plugin = editor.state.plugins.find(
      (candidate) => candidate.spec.key === multiCursorKey,
    );
    expect(plugin).toBeTruthy();
    const decorations = () =>
      plugin!.props.decorations!.call(plugin!, editor.state);
    expect(decorations()).toBeNull();
    select(editor, 1);
    setMultiCursorRanges(editor.view, [{ from: 7, to: 7 }]);
    expect(decorations()).not.toBeNull();
    setPrefs({ vimMode: true });
    expect(decorations()).toBeNull();
    setPrefs({ vimMode: false });
    const readOnly = makeEditor("<p>hello</p>", {}, { getEditable: () => false });
    select(readOnly.editor, 1);
    const readOnlyPlugin = readOnly.editor.state.plugins.find(
      (candidate) => candidate.spec.key === multiCursorKey,
    );
    // Even a stale plugin state cannot decorate while the editor is non-editable.
    expect(getMultiCursorState(readOnly.editor.state).extras).toEqual([]);
    expect(
      readOnlyPlugin!.props.decorations!.call(
        readOnlyPlugin!,
        readOnly.editor.state,
      ),
    ).toBeNull();
  });

  it("keeps every multi-cursor entry point inert in Vim mode and restores after disabling", () => {
    const { editor, setPrefs } = makeEditor("<p>foo bar foo</p>", {
      vimMode: false,
    });
    const matches = occurrenceRanges(editor, "foo");
    vi.spyOn(editor.view, "hasFocus").mockReturnValue(true);
    select(editor, matches[0].from, matches[0].to);
    setMultiCursorRanges(editor.view, [matches[1]]);
    expect(extrasRanges(editor)).toEqual([matches[1]]);
    setPrefs({ vimMode: true });
    expect(extrasRanges(editor)).toEqual([]);
    expect(editor.view.dom.getAttribute("data-multicursor-count")).toBeNull();
    expect(getMultiCursorStatusSnapshot()).toEqual({ editorId: null, count: 0 });
    expect(
      handleMultiCursorTextInput(editor.view, matches[0].from, matches[1].to, "x"),
    ).toBe(false);
    expect(
      handleMultiCursorEditKeyDown(
        editor.view,
        new KeyboardEvent("keydown", { key: "Backspace" }),
      ),
    ).toBe(false);
    expect(runMultiCursorAction("md.selectNextOccurrence", editor.view)).toBe(false);
    const clip = fakeClipboard({ "text/plain": "x" });
    expect(handleMultiCursorPaste(editor.view, clip.event)).toBe(false);
    vi.spyOn(editor.view, "posAtCoords").mockReturnValue({
      pos: matches[1].from,
      inside: 0,
      affinity: 0 as const,
    });
    expect(
      handleMultiCursorMouseDown(
        editor.view,
        new MouseEvent("mousedown", {
          button: 0,
          altKey: true,
          clientX: 10,
          clientY: 0,
          bubbles: true,
          cancelable: true,
        }),
      ),
    ).toBe(false);
    setPrefs({ vimMode: false });
    select(editor, matches[0].from, matches[0].to);
    expect(runMultiCursorAction("md.selectNextOccurrence", editor.view)).toBe(true);
    expect(extrasRanges(editor)).toEqual([matches[0]]);
    expect(getMultiCursorStatusSnapshot()).toEqual({
      editorId: "test-editor",
      count: 2,
    });
  });

  it("throttles the 200-cursor cap toast for select-all occurrences", () => {
    const words = Array.from({ length: 250 }, () => "x").join(" ");
    const { editor } = makeEditor(`<p>${words}</p>`);
    select(editor, 1);
    runMultiCursorAction("md.selectAllOccurrences", editor.view);
    expect(vi.mocked(pushToast)).toHaveBeenCalledWith(
      expect.objectContaining({ message: "最多支持 200 个光标，已忽略超出部分。" }),
    );
    expect(getMultiCursorState(editor.state).extras.length).toBe(199);
    vi.mocked(pushToast).mockClear();
    runMultiCursorAction("md.selectAllOccurrences", editor.view);
    expect(vi.mocked(pushToast)).not.toHaveBeenCalled();
  });

  it("handles a per-cursor edit over a 20k-char document with 200 ranges in one bounded transaction", () => {
    const text = "word ".repeat(4000).slice(0, 20000);
    expect(text.length).toBe(20000);
    const { editor } = makeEditor(`<p>${text}</p>`);
    select(editor, 1);
    const extras = Array.from({ length: 199 }, (_unused, index) => {
      const pos = 2 + index * 100;
      return { from: pos, to: pos };
    });
    setMultiCursorRanges(editor.view, extras);
    expect(extrasRanges(editor).length).toBe(199);
    const onUpdate = vi.fn();
    editor.on("update", onUpdate);
    const started = performance.now();
    expect(handleMultiCursorTextInput(editor.view, 1, 1, "Z")).toBe(true);
    const elapsed = performance.now() - started;
    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect(editor.state.doc.content.size).toBeGreaterThan(20000);
    expect(elapsed).toBeLessThan(2500);
  });
});

describe("MultiCursor mouse geometry adapters", () => {
  it("collects per-character cells and computes rectangular ranges across rows", () => {
    const { editor } = makeEditor("<p>ab</p><p>cd</p>");
    const model = buildTextDocument(editor.state.doc);
    const lines = collectLogicalLines(model);
    expect(lines.length).toBe(2);
    const leftByPos: Record<number, number> = {
      1: 0,
      2: 10,
      3: 20,
      5: 0,
      6: 10,
      7: 20,
    };
    vi.spyOn(editor.view, "coordsAtPos").mockImplementation((pos: number) => {
      const left = leftByPos[pos] ?? 0;
      const top = pos >= 5 ? 20 : 0;
      return { left, right: left + 10, top, bottom: top + 16 };
    });
    const rows = collectColumnGeometry(editor.view, model, 1, 7);
    expect(rows).toHaveLength(2);
    expect(rows[0].cells.map((cell) => cell.from)).toEqual([1, 2]);
    expect(rows[1].cells.map((cell) => cell.centreX)).toEqual([5, 15]);
    vi.spyOn(editor.view, "posAtCoords").mockImplementation(
      ({ top }: { left: number; top: number }) => ({
        pos: top >= 20 ? 5 : 1,
        inside: 0,
        affinity: 0 as const,
      }),
    );
    expect(computeColumnDragRanges(editor.view, 0, 4, 25, 24)).toEqual([
      { from: 1, to: 3 },
      { from: 5, to: 7 },
    ]);
  });

  it("skips table and atomic rows while collecting column geometry", () => {
    const { editor } = makeEditor(
      "<p>ab</p><table><tbody><tr><td>cd</td></tr></tbody></table><p>ef</p>",
      {},
      {},
      true,
    );
    const model = buildTextDocument(editor.state.doc);
    expect(
      model.blocks.some((block) => block.kind === "table"),
    ).toBe(true);
    vi.spyOn(editor.view, "coordsAtPos").mockImplementation((pos: number) => ({
      left: pos * 10,
      right: pos * 10 + 10,
      top: 0,
      bottom: 16,
    }));
    const rows = collectColumnGeometry(
      editor.view,
      model,
      1,
      editor.state.doc.content.size - 1,
    );
    const expectedRows = collectLogicalLines(model).filter(
      (line) => line.kind !== "table" && line.kind !== "atomic",
    ).length;
    expect(rows).toHaveLength(expectedRows);
  });

  it("degrades an Alt+Shift drag on a single valid row to one primary selection", () => {
    const { editor } = makeEditor("<p>abcd</p>");
    const leftByPos: Record<number, number> = {
      1: 0,
      2: 10,
      3: 20,
      4: 30,
      5: 40,
    };
    vi.spyOn(editor.view, "coordsAtPos").mockImplementation((pos: number) => ({
      left: leftByPos[pos] ?? 0,
      right: (leftByPos[pos] ?? 0) + 10,
      top: 0,
      bottom: 16,
    }));
    vi.spyOn(editor.view, "posAtCoords").mockReturnValue({
      pos: 1,
      inside: 0,
      affinity: 0 as const,
    });
    select(editor, 1);
    handleMultiCursorMouseDown(
      editor.view,
      new MouseEvent("mousedown", {
        button: 0,
        altKey: true,
        shiftKey: true,
        clientX: 0,
        clientY: 4,
        bubbles: true,
        cancelable: true,
      }),
    );
    window.dispatchEvent(
      new MouseEvent("mouseup", { clientX: 25, clientY: 4, bubbles: true }),
    );
    expect(extrasRanges(editor)).toEqual([]);
    expect(editor.state.selection.from).toBe(1);
    expect(editor.state.selection.to).toBe(4);
  });

  it("uses a 4px click/drag tolerance before committing an Alt+click", () => {
    const { editor } = makeEditor("<p>hello world</p>");
    select(editor, 1);
    vi.spyOn(editor.view, "posAtCoords").mockReturnValue({
      pos: 7,
      inside: 0,
      affinity: 0 as const,
    });
    const down = (x: number) =>
      handleMultiCursorMouseDown(
        editor.view,
        new MouseEvent("mousedown", {
          button: 0,
          altKey: true,
          clientX: x,
          clientY: 10,
          bubbles: true,
          cancelable: true,
        }),
      );
    expect(down(20)).toBe(true);
    window.dispatchEvent(
      new MouseEvent("mouseup", { clientX: 25, clientY: 13 }),
    );
    expect(extrasRanges(editor)).toEqual([]);
    expect(down(20)).toBe(true);
    window.dispatchEvent(
      new MouseEvent("mouseup", { clientX: 23, clientY: 12 }),
    );
    expect(extrasRanges(editor)).toEqual([{ from: 7, to: 7 }]);
  });

  it("ignores unplaceable Alt+click targets such as the gap before the first block", () => {
    const { editor } = makeEditor("<p>hello</p>");
    select(editor, 1);
    vi.spyOn(editor.view, "posAtCoords").mockReturnValue({
      pos: 0,
      inside: 0,
      affinity: 0 as const,
    });
    handleMultiCursorMouseDown(
      editor.view,
      new MouseEvent("mousedown", {
        button: 0,
        altKey: true,
        clientX: 5,
        clientY: 0,
        bubbles: true,
        cancelable: true,
      }),
    );
    window.dispatchEvent(new MouseEvent("mouseup", { clientX: 5, clientY: 0 }));
    expect(extrasRanges(editor)).toEqual([]);
  });

  it("lets non-left, non-Alt, prevented, read-only and Vim mouse events through", () => {
    const { editor, setPrefs } = makeEditor("<p>hello</p>");
    select(editor, 1);
    vi.spyOn(editor.view, "posAtCoords").mockReturnValue({
      pos: 4,
      inside: 0,
      affinity: 0 as const,
    });
    const makeDown = (init: MouseEventInit) =>
      new MouseEvent("mousedown", {
        button: 0,
        altKey: true,
        clientX: 10,
        clientY: 0,
        bubbles: true,
        cancelable: true,
        ...init,
      });
    expect(handleMultiCursorMouseDown(editor.view, makeDown({ button: 2 }))).toBe(false);
    expect(handleMultiCursorMouseDown(editor.view, makeDown({ altKey: false }))).toBe(false);
    expect(
      handleMultiCursorMouseDown(
        editor.view,
        makeDown({ altKey: false, ctrlKey: true }),
      ),
    ).toBe(false);
    const prevented = makeDown({});
    prevented.preventDefault();
    expect(handleMultiCursorMouseDown(editor.view, prevented)).toBe(false);
    setPrefs({ vimMode: true });
    expect(handleMultiCursorMouseDown(editor.view, makeDown({}))).toBe(false);
    setPrefs({ vimMode: false });
    const readOnlyEditor = makeEditor("<p>hello</p>", {}, { getEditable: () => false });
    expect(
      handleMultiCursorMouseDown(readOnlyEditor.editor.view, makeDown({})),
    ).toBe(false);
  });
});
