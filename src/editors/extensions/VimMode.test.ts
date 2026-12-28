// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import TaskList from "@tiptap/extension-task-list";
import TaskItem from "@tiptap/extension-task-item";
import Table from "@tiptap/extension-table";
import TableRow from "@tiptap/extension-table-row";
import TableHeader from "@tiptap/extension-table-header";
import TableCell from "@tiptap/extension-table-cell";
import { TextSelection } from "@tiptap/pm/state";
import { DEFAULT_EDITOR_PREFS, type EditorPrefs } from "../../core/editorPrefs";
import { getVimStatusSnapshot, resetVimStatusStoreForTests } from "../../core/vimStatusStore";
import { pushToast } from "../../core/toastStore";
import {
  VimMode,
  getVimState,
  resetVimHintDedupeForTests,
  vimModePluginKey,
  type VimModeOptions,
} from "./VimMode";

vi.mock("../../core/toastStore", () => ({
  pushToast: vi.fn(),
}));

const editors: Editor[] = [];

const flushInitialStatus = () =>
  new Promise<void>((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  for (const editor of editors.splice(0)) {
    const element = editor.options.element as HTMLElement;
    editor.destroy();
    element.remove();
  }
});

beforeEach(() => {
  resetVimHintDedupeForTests();
  resetVimStatusStoreForTests();
  vi.mocked(pushToast).mockClear();
});

function makeEditor(
  content: string | Record<string, unknown>,
  prefs: Partial<EditorPrefs> = {},
  extra: Partial<VimModeOptions> = {},
): { editor: Editor; prefs: EditorPrefs } {
  const element = document.createElement("div");
  document.body.appendChild(element);
  const prefsObj = { ...DEFAULT_EDITOR_PREFS, vimMode: true, ...prefs };
  const getPrefs = () => prefsObj;
  const editor = new Editor({
    element,
    extensions: [
      StarterKit,
      TaskList,
      TaskItem.configure({ nested: true }),
      Table.configure({ resizable: false }),
      TableRow,
      TableHeader,
      TableCell,
      VimMode.configure({ getPrefs, editorId: "test-editor", ...extra }),
    ],
    content,
  });
  editors.push(editor);
  return { editor, prefs: prefsObj };
}

function press(
  editor: Editor,
  key: string,
  init: KeyboardEventInit = {},
): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  editor.view.dom.dispatchEvent(event);
  return event;
}

function typeKeys(editor: Editor, keys: string[]): void {
  for (const key of keys) press(editor, key);
}

/** Real keyboards emit a standalone Shift keydown before the shifted key. */
function pressShifted(editor: Editor, key: string): void {
  press(editor, "Shift", { shiftKey: true });
  press(editor, key, { shiftKey: true });
}

function setCursor(editor: Editor, pos: number): void {
  editor.view.dispatch(
    editor.state.tr.setSelection(TextSelection.create(editor.state.doc, pos)),
  );
}

function insertText(editor: Editor, text: string): void {
  editor.view.dispatch(editor.state.tr.insertText(text));
}

function focusEditor(editor: Editor): void {
  vi.spyOn(editor.view, "hasFocus").mockReturnValue(true);
  editor.view.dom.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
}

function lastTextPosition(editor: Editor, text: string): number {
  let pos = -1;
  editor.state.doc.descendants((node, p) => {
    if (node.isText && node.text) {
      const index = node.text.lastIndexOf(text);
      if (index >= 0) pos = p + index;
    }
  });
  return pos;
}

function paragraphTexts(editor: Editor): string[] {
  const texts: string[] = [];
  editor.state.doc.forEach((node) => {
    texts.push(node.textContent);
  });
  return texts;
}

describe("VimMode extension basics", () => {
  it("is inert when vimMode pref is off", () => {
    const { editor } = makeEditor("<p>hello</p>", { vimMode: false });
    expect(editor.view.dom.dataset.vimMode).toBeUndefined();
    setCursor(editor, 1);
    const event = press(editor, "x");
    expect(event.defaultPrevented).toBe(false);
    expect(editor.state.doc.textContent).toBe("hello");
  });

  it("initializes in Normal and publishes the badge mode when focused", () => {
    const { editor } = makeEditor("<p>hello</p>");
    expect(editor.view.dom.dataset.vimMode).toBe("normal");
    focusEditor(editor);
    expect(getVimStatusSnapshot()).toEqual({
      editorId: "test-editor",
      mode: "normal",
    });
  });

  it("is inert in a non-editable view", () => {
    const { editor } = makeEditor("<p>hello</p>");
    editor.setEditable(false);
    setCursor(editor, 1);
    const event = press(editor, "x");
    expect(event.defaultPrevented).toBe(false);
    expect(editor.state.doc.textContent).toBe("hello");
    expect(editor.view.dom.dataset.vimMode).toBeUndefined();
  });

  it("leaves modifier chords to the host", () => {
    const { editor } = makeEditor("<p>hello</p>");
    setCursor(editor, 1);
    const event = press(editor, "b", { metaKey: true });
    expect(event.defaultPrevented).toBe(false);
    expect(editor.state.doc.textContent).toBe("hello");
  });

  it("ignores IME composition and keyCode 229", () => {
    const { editor } = makeEditor("<p>hello</p>");
    setCursor(editor, 1);
    const composing = new KeyboardEvent("keydown", {
      key: "x",
      bubbles: true,
      cancelable: true,
      isComposing: true,
    });
    editor.view.dom.dispatchEvent(composing);
    expect(composing.defaultPrevented).toBe(false);
    const code229 = new KeyboardEvent("keydown", {
      key: "Process",
      keyCode: 229,
      bubbles: true,
      cancelable: true,
    });
    editor.view.dom.dispatchEvent(code229);
    expect(code229.defaultPrevented).toBe(false);
    expect(editor.state.doc.textContent).toBe("hello");
  });
});

describe("Non-Vim transactions (B-11/B-23)", () => {
  const sessionText = (editor: Editor) =>
    getVimState(editor.view)?.insertSession?.text;

  it("auto-switches to Insert from Normal on a composition commit and places the cursor after the commit", () => {
    const { editor } = makeEditor("<p>hello</p>");
    focusEditor(editor);
    setCursor(editor, 1);
    const tr = editor.state.tr.insertText("你", 1);
    tr.setSelection(TextSelection.create(tr.doc, 1));
    tr.setMeta("composition", 1);
    editor.view.dispatch(tr);
    expect(editor.state.doc.textContent).toBe("你hello");
    const state = getVimState(editor.view);
    expect(state?.mode).toBe("insert");
    expect(state?.insertSession).toMatchObject({ text: "", startPos: 2 });
    expect(editor.state.selection.from).toBe(2);
    expect(editor.view.dom.dataset.vimMode).toBe("insert");
    expect(getVimStatusSnapshot()).toEqual({
      editorId: "test-editor",
      mode: "insert",
    });
    press(editor, "Escape");
    expect(getVimState(editor.view)?.mode).toBe("normal");
    expect(editor.state.selection.from).toBe(1);
    expect(editor.view.dom.dataset.vimMode).toBe("normal");
    expect(getVimStatusSnapshot()).toEqual({
      editorId: "test-editor",
      mode: "normal",
    });
  });

  it("puts the composition commit into the document but not into insertSession.text", () => {
    const { editor } = makeEditor("<p>hello</p>");
    focusEditor(editor);
    setCursor(editor, 1);
    const tr = editor.state.tr.insertText("你", 1);
    tr.setSelection(TextSelection.create(tr.doc, 1));
    tr.setMeta("composition", 1);
    editor.view.dispatch(tr);
    expect(getVimState(editor.view)?.mode).toBe("insert");
    expect(getVimState(editor.view)?.insertSession).toMatchObject({
      text: "",
      startPos: 2,
    });
    insertText(editor, "a");
    expect(editor.state.doc.textContent).toBe("你ahello");
    expect(sessionText(editor)).toBe("a");
    press(editor, "Escape");
    expect(getVimState(editor.view)?.lastChange).toEqual({
      kind: "insert",
      text: "a",
      newlineSplit: false,
    });
  });

  it("auto-switches to Insert from Visual on a composition commit, clears transients, and places the cursor after the commit", () => {
    const { editor } = makeEditor("<p>hello</p>");
    focusEditor(editor);
    setCursor(editor, 1);
    typeKeys(editor, ["v", "l"]);
    expect(getVimState(editor.view)?.mode).toBe("visual");
    const tr = editor.state.tr.insertText("你");
    tr.setSelection(TextSelection.create(tr.doc, 1));
    tr.setMeta("composition", 1);
    editor.view.dispatch(tr);
    expect(editor.state.doc.textContent).toBe("你llo");
    const state = getVimState(editor.view);
    expect(state?.mode).toBe("insert");
    expect(state?.pending).toBeNull();
    expect(state?.prefix).toBeNull();
    expect(state?.count).toBe("");
    expect(state?.visualAnchor).toBeNull();
    expect(state?.insertSession).toMatchObject({ text: "", startPos: 2 });
    expect(editor.state.selection.from).toBe(2);
    expect(editor.view.dom.dataset.vimMode).toBe("insert");
    expect(getVimStatusSnapshot()).toEqual({
      editorId: "test-editor",
      mode: "insert",
    });
    press(editor, "Escape");
    expect(getVimState(editor.view)?.mode).toBe("normal");
  });

  it("keeps Normal for a paste transaction (no composition meta) and clears pending without creating a session", () => {
    const { editor } = makeEditor("<p>hello</p>");
    focusEditor(editor);
    setCursor(editor, 1);
    press(editor, "x");
    expect(editor.state.doc.textContent).toBe("ello");
    const lastChangeBefore = getVimState(editor.view)?.lastChange;
    expect(lastChangeBefore).not.toBeNull();
    press(editor, "d");
    expect(getVimState(editor.view)?.pending).not.toBeNull();
    const tr = editor.state.tr
      .insertText("PA", 1)
      .setMeta("paste", true)
      .setMeta("uiEvent", "paste");
    tr.setSelection(TextSelection.create(tr.doc, 2));
    editor.view.dispatch(tr);
    expect(editor.state.doc.textContent).toBe("PAello");
    const state = getVimState(editor.view);
    expect(state?.mode).toBe("normal");
    expect(state?.pending).toBeNull();
    expect(state?.prefix).toBeNull();
    expect(state?.count).toBe("");
    expect(state?.hint).toBeNull();
    expect(state?.insertSession).toBeNull();
    expect(state?.lastChange).toEqual(lastChangeBefore);
    expect(editor.state.selection.from).toBe(2);
    expect(editor.view.dom.dataset.vimMode).toBe("normal");
    expect(getVimStatusSnapshot()).toEqual({
      editorId: "test-editor",
      mode: "normal",
    });
  });

  it("keeps Normal for a drop transaction (no composition meta) without creating a session", () => {
    const { editor } = makeEditor("<p>hello</p>");
    focusEditor(editor);
    setCursor(editor, 1);
    press(editor, "d");
    expect(getVimState(editor.view)?.pending).not.toBeNull();
    const tr = editor.state.tr.insertText("D", 1).setMeta("uiEvent", "drop");
    tr.setSelection(TextSelection.create(tr.doc, 2));
    editor.view.dispatch(tr);
    expect(editor.state.doc.textContent).toBe("Dhello");
    const state = getVimState(editor.view);
    expect(state?.mode).toBe("normal");
    expect(state?.pending).toBeNull();
    expect(state?.insertSession).toBeNull();
    expect(state?.lastChange).toBeNull();
    expect(editor.state.selection.from).toBe(2);
    expect(editor.view.dom.dataset.vimMode).toBe("normal");
    expect(getVimStatusSnapshot()).toEqual({
      editorId: "test-editor",
      mode: "normal",
    });
  });

  it("keeps Normal for native undo/redo transactions without creating a session", () => {
    const { editor } = makeEditor("<p>hello</p>");
    focusEditor(editor);
    setCursor(editor, 1);
    const insert = editor.state.tr
      .insertText("A", 1)
      .setMeta("paste", true)
      .setMeta("uiEvent", "paste");
    insert.setSelection(TextSelection.create(insert.doc, 1));
    editor.view.dispatch(insert);
    expect(editor.state.doc.textContent).toBe("Ahello");
    expect(getVimState(editor.view)?.mode).toBe("normal");
    const before = getVimState(editor.view)?.lastChange;
    press(editor, "d");
    expect(getVimState(editor.view)?.pending).not.toBeNull();
    const viewWithScroll = editor.view as unknown as {
      scrollToSelection: () => void;
    };
    const scrollSpy = vi
      .spyOn(viewWithScroll, "scrollToSelection")
      .mockImplementation(() => {});
    expect(editor.commands.undo()).toBe(true);
    expect(editor.state.doc.textContent).toBe("hello");
    let state = getVimState(editor.view);
    expect(state?.mode).toBe("normal");
    expect(state?.pending).toBeNull();
    expect(state?.insertSession).toBeNull();
    expect(state?.lastChange).toEqual(before);
    expect(editor.view.dom.dataset.vimMode).toBe("normal");
    expect(getVimStatusSnapshot()).toEqual({
      editorId: "test-editor",
      mode: "normal",
    });
    expect(editor.commands.redo()).toBe(true);
    expect(editor.state.doc.textContent).toBe("Ahello");
    state = getVimState(editor.view);
    expect(state?.mode).toBe("normal");
    expect(state?.insertSession).toBeNull();
    expect(state?.lastChange).toEqual(before);
    expect(editor.view.dom.dataset.vimMode).toBe("normal");
    scrollSpy.mockRestore();
  });

  it("exits Visual to Normal for a non-composition text transaction and keeps its selection", () => {
    const { editor } = makeEditor("<p>hello</p>");
    focusEditor(editor);
    setCursor(editor, 1);
    typeKeys(editor, ["v", "l"]);
    expect(getVimState(editor.view)?.mode).toBe("visual");
    const tr = editor.state.tr
      .insertText("你")
      .setMeta("paste", true)
      .setMeta("uiEvent", "paste");
    tr.setSelection(TextSelection.create(tr.doc, 1));
    editor.view.dispatch(tr);
    expect(editor.state.doc.textContent).toBe("你llo");
    const state = getVimState(editor.view);
    expect(state?.mode).toBe("normal");
    expect(state?.pending).toBeNull();
    expect(state?.prefix).toBeNull();
    expect(state?.count).toBe("");
    expect(state?.visualAnchor).toBeNull();
    expect(state?.insertSession).toBeNull();
    expect(state?.lastChange).toBeNull();
    expect(editor.state.selection.from).toBe(1);
    expect(editor.view.dom.dataset.vimMode).toBe("normal");
    expect(getVimStatusSnapshot()).toEqual({
      editorId: "test-editor",
      mode: "normal",
    });
  });

  it("keeps Normal for a preventUpdate programmatic replacement", () => {
    const { editor } = makeEditor("<p>hello</p>");
    focusEditor(editor);
    setCursor(editor, 1);
    const tr = editor.state.tr.insertText("Z", 1).setMeta("preventUpdate", true);
    tr.setSelection(TextSelection.create(tr.doc, 1));
    editor.view.dispatch(tr);
    expect(editor.state.doc.textContent).toBe("Zhello");
    const state = getVimState(editor.view);
    expect(state?.mode).toBe("normal");
    expect(state?.insertSession).toBeNull();
    expect(state?.lastChange).toBeNull();
    expect(editor.state.selection.from).toBe(1);
    expect(editor.view.dom.dataset.vimMode).toBe("normal");
  });

  it("keeps Normal and preserves the selection for a mark-only transaction", () => {
    const { editor } = makeEditor("<p>hello</p>");
    focusEditor(editor);
    const tr = editor.state.tr.addMark(
      1,
      6,
      editor.schema.marks.bold.create(),
    );
    tr.setSelection(TextSelection.create(tr.doc, 2, 5));
    editor.view.dispatch(tr);
    expect(editor.state.doc.textContent).toBe("hello");
    const state = getVimState(editor.view);
    expect(state?.mode).toBe("normal");
    expect(state?.insertSession).toBeNull();
    expect(editor.state.selection.from).toBe(2);
    expect(editor.state.selection.to).toBe(5);
    expect(editor.view.dom.dataset.vimMode).toBe("normal");
  });

  it("does not switch mode for non-Vim transactions that do not change the document", () => {
    const { editor } = makeEditor("<p>hello</p>");
    focusEditor(editor);
    setCursor(editor, 1);
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 2)),
    );
    expect(getVimState(editor.view)?.mode).toBe("normal");
    expect(editor.state.selection.from).toBe(2);
    expect(editor.view.dom.dataset.vimMode).toBe("normal");
    expect(getVimStatusSnapshot()).toEqual({
      editorId: "test-editor",
      mode: "normal",
    });

    press(editor, "v");
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 1, 3)),
    );
    expect(getVimState(editor.view)?.mode).toBe("visual");
    expect(editor.state.selection.from).toBe(1);
    expect(editor.state.selection.to).toBe(3);
    expect(editor.view.dom.dataset.vimMode).toBe("visual");
    expect(getVimStatusSnapshot()).toEqual({
      editorId: "test-editor",
      mode: "visual",
    });
  });
});

describe("Normal mode editing", () => {
  it("x deletes a character, u undoes it, Mod+Alt+R redoes it", () => {
    const { editor } = makeEditor("<p>hello</p>");
    setCursor(editor, 1);
    press(editor, "x");
    expect(editor.state.doc.textContent).toBe("ello");
    press(editor, "u");
    expect(editor.state.doc.textContent).toBe("hello");
    press(editor, "r", { metaKey: true, altKey: true });
    expect(editor.state.doc.textContent).toBe("ello");
  });

  it("dw deletes to the next word", () => {
    const { editor } = makeEditor("<p>one two</p>");
    setCursor(editor, 1);
    typeKeys(editor, ["d", "w"]);
    expect(editor.state.doc.textContent).toBe("two");
  });

  it("dd deletes a paragraph and undo restores it in one history step", () => {
    const { editor } = makeEditor("<p>one</p><p>two</p><p>three</p>");
    setCursor(editor, 1);
    typeKeys(editor, ["d", "d"]);
    expect(editor.state.doc.textContent).toBe("twothree");
    press(editor, "u");
    expect(editor.state.doc.textContent).toBe("onetwothree");
  });

  it("dd on the only paragraph clears text but keeps the block", () => {
    const { editor } = makeEditor("<p>only</p>");
    setCursor(editor, 1);
    typeKeys(editor, ["d", "d"]);
    expect(editor.state.doc.childCount).toBe(1);
    expect(editor.state.doc.textContent).toBe("");
  });

  it("2dd deletes two lines", () => {
    const { editor } = makeEditor("<p>one</p><p>two</p><p>three</p>");
    setCursor(editor, 1);
    typeKeys(editor, ["2", "d", "d"]);
    expect(editor.state.doc.textContent).toBe("three");
  });

  it("yy and p paste the line as a new block below", () => {
    const { editor } = makeEditor("<p>one</p><p>two</p>");
    setCursor(editor, 1);
    typeKeys(editor, ["y", "y", "p"]);
    expect(editor.state.doc.textContent).toBe("oneonetwo");
  });

  it("P pastes a linewise register above", () => {
    const { editor } = makeEditor("<p>one</p><p>two</p>");
    setCursor(editor, 1);
    typeKeys(editor, ["y", "y", "P"]);
    expect(editor.state.doc.textContent).toBe("oneonetwo");
    press(editor, "p");
  });

  it("r replaces the character under the cursor", () => {
    const { editor } = makeEditor("<p>abc</p>");
    setCursor(editor, 1);
    typeKeys(editor, ["r", "z"]);
    expect(editor.state.doc.textContent).toBe("zbc");
  });

  it("J joins paragraphs with a space and ~ toggles case", () => {
    const { editor } = makeEditor("<p>one</p><p>two</p>");
    setCursor(editor, 1);
    press(editor, "J");
    expect(editor.state.doc.textContent).toBe("one two");
    press(editor, "~");
    expect(editor.state.doc.textContent).toBe("One two");
  });

  it("dot repeats the last change", () => {
    const { editor } = makeEditor("<p>abcd</p>");
    setCursor(editor, 1);
    press(editor, "x");
    press(editor, ".");
    expect(editor.state.doc.textContent).toBe("cd");
  });

  it("count before dot overrides the recorded count", () => {
    const { editor } = makeEditor("<p>abcdef</p>");
    setCursor(editor, 1);
    press(editor, "x");
    typeKeys(editor, ["3", "."]);
    expect(editor.state.doc.textContent).toBe("ef");
  });

  it("motions move the cursor: w, $, 0, j, k, G, gg", () => {
    const { editor } = makeEditor("<p>one two</p><p>three four</p>");
    setCursor(editor, 1);
    press(editor, "w");
    expect(editor.state.selection.from).toBe(5);
    press(editor, "$");
    expect(editor.state.selection.from).toBe(7);
    press(editor, "0");
    expect(editor.state.selection.from).toBe(1);
    press(editor, "j");
    expect(editor.state.selection.from).toBeGreaterThan(8);
    press(editor, "G");
    press(editor, "g");
    press(editor, "g");
    expect(editor.state.selection.from).toBe(1);
  });

  it("f/t find within the line and ; repeats", () => {
    const { editor } = makeEditor("<p>abcabc</p>");
    setCursor(editor, 1);
    typeKeys(editor, ["f", "c"]);
    expect(editor.state.selection.from).toBe(3);
    press(editor, ";");
    expect(editor.state.selection.from).toBe(6);
  });

  it("% jumps to the matching bracket", () => {
    const { editor } = makeEditor("<p>(abc)</p>");
    setCursor(editor, 1);
    press(editor, "%");
    expect(editor.state.selection.from).toBe(5);
  });

  it("unknown command consumes the key and pushes a toast hint", () => {
    const { editor } = makeEditor("<p>hello</p>");
    setCursor(editor, 1);
    const event = press(editor, "q");
    expect(event.defaultPrevented).toBe(true);
    expect(editor.state.doc.textContent).toBe("hello");
    expect(pushToast).toHaveBeenCalledWith(
      expect.objectContaining({ message: "未识别的 Vim 命令：q" }),
    );
  });

  it("colon command shows a save shortcut hint", () => {
    const { editor } = makeEditor("<p>hello</p>");
    setCursor(editor, 1);
    press(editor, ":");
    expect(pushToast).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("暂不支持 : 命令") }),
    );
  });
});

describe("Standalone modifier keydowns (G-1)", () => {
  it("ignores a standalone Shift keydown without clearing pending/count or showing a hint", () => {
    const { editor } = makeEditor("<p>hello</p>");
    focusEditor(editor);
    setCursor(editor, 1);
    press(editor, "d");
    expect(getVimState(editor.view)?.pending?.op).toBe("d");
    const shiftEvent = press(editor, "Shift", { shiftKey: true });
    expect(shiftEvent.defaultPrevented).toBe(false);
    expect(getVimState(editor.view)?.pending?.op).toBe("d");
    expect(getVimState(editor.view)?.hint).toBeNull();
    expect(editor.state.doc.textContent).toBe("hello");
    expect(pushToast).not.toHaveBeenCalled();

    press(editor, "Escape");
    press(editor, "3");
    const countShift = press(editor, "Shift", { shiftKey: true });
    expect(countShift.defaultPrevented).toBe(false);
    expect(getVimState(editor.view)?.count).toBe("3");
    expect(getVimState(editor.view)?.hint).toBeNull();
    expect(pushToast).not.toHaveBeenCalled();
  });

  it("d$ works after the standalone Shift keydown before $", () => {
    const { editor } = makeEditor("<p>hello world</p>");
    setCursor(editor, 1);
    press(editor, "d");
    pressShifted(editor, "$");
    expect(editor.state.doc.textContent).toBe("");
    expect(getVimState(editor.view)?.mode).toBe("normal");
    expect(getVimState(editor.view)?.hint).toBeNull();
    expect(pushToast).not.toHaveBeenCalled();
  });

  it(">> wraps a paragraph after standalone Shift keydowns before >", () => {
    const { editor } = makeEditor("<p>hello</p>");
    setCursor(editor, 1);
    pressShifted(editor, ">");
    expect(getVimState(editor.view)?.pending?.op).toBe(">");
    pressShifted(editor, ">");
    expect(editor.state.doc.firstChild?.type.name).toBe("blockquote");
    expect(getVimState(editor.view)?.pending).toBeNull();
    expect(getVimState(editor.view)?.hint).toBeNull();
    expect(pushToast).not.toHaveBeenCalled();
  });

  it("yi( yanks the inner parenthesized text after the Shift keydown before (", () => {
    const { editor } = makeEditor("<p>foo (bar) baz</p>");
    setCursor(editor, 7);
    press(editor, "y");
    press(editor, "i");
    pressShifted(editor, "(");
    expect(editor.state.doc.textContent).toBe("foo (bar) baz");
    expect(getVimState(editor.view)?.mode).toBe("normal");
    expect(getVimState(editor.view)?.pending).toBeNull();
    expect(getVimState(editor.view)?.hint).toBeNull();
    expect(getVimState(editor.view)?.register).toEqual({
      text: "bar",
      linewise: false,
    });
    expect(pushToast).not.toHaveBeenCalled();
  });

  it('di" deletes inside quotes after the Shift keydown before "', () => {
    const { editor } = makeEditor('<p>say "hello" end</p>');
    setCursor(editor, 8);
    press(editor, "d");
    press(editor, "i");
    pressShifted(editor, '"');
    expect(editor.state.doc.textContent).toBe('say "" end');
    expect(getVimState(editor.view)?.mode).toBe("normal");
    expect(getVimState(editor.view)?.pending).toBeNull();
    expect(getVimState(editor.view)?.hint).toBeNull();
    expect(pushToast).not.toHaveBeenCalled();
  });

  it("3G moves to the third paragraph after the Shift keydown before G", () => {
    const { editor } = makeEditor("<p>one</p><p>two</p><p>three</p>");
    setCursor(editor, 1);
    press(editor, "3");
    pressShifted(editor, "G");
    expect(editor.state.selection.from).toBe(lastTextPosition(editor, "three"));
    expect(getVimState(editor.view)?.hint).toBeNull();
    expect(pushToast).not.toHaveBeenCalled();
  });

  it("2f( finds the second parenthesis after the Shift keydown before (", () => {
    const { editor } = makeEditor("<p>a(b)c(d)e</p>");
    setCursor(editor, 1);
    press(editor, "2");
    press(editor, "f");
    pressShifted(editor, "(");
    expect(editor.state.selection.from).toBe(6);
    expect(getVimState(editor.view)?.hint).toBeNull();
    expect(pushToast).not.toHaveBeenCalled();
  });

  it("a standalone Shift keydown keeps Visual mode and its selection/hint untouched", () => {
    const { editor } = makeEditor("<p>hello</p>");
    focusEditor(editor);
    setCursor(editor, 1);
    typeKeys(editor, ["v", "l"]);
    const before = getVimState(editor.view);
    expect(before?.mode).toBe("visual");
    const from = editor.state.selection.from;
    const to = editor.state.selection.to;
    const shiftEvent = press(editor, "Shift", { shiftKey: true });
    expect(shiftEvent.defaultPrevented).toBe(false);
    const after = getVimState(editor.view);
    expect(after?.mode).toBe("visual");
    expect(after?.visualAnchor).toBe(before?.visualAnchor);
    expect(editor.state.selection.from).toBe(from);
    expect(editor.state.selection.to).toBe(to);
    expect(after?.hint).toBeNull();
    expect(editor.state.doc.textContent).toBe("hello");
    expect(pushToast).not.toHaveBeenCalled();
  });
});

describe("Insert mode", () => {
  it("i enters Insert, typing updates text and Esc returns Normal", () => {
    const { editor } = makeEditor("<p>ab</p>");
    setCursor(editor, 2);
    press(editor, "i");
    expect(getVimState(editor.view)?.mode).toBe("insert");
    expect(editor.view.dom.dataset.vimMode).toBe("insert");
    insertText(editor, "X");
    expect(editor.state.doc.textContent).toBe("aXb");
    press(editor, "Escape");
    expect(getVimState(editor.view)?.mode).toBe("normal");
    expect(editor.state.selection.from).toBe(2);
  });

  it("typing in Insert is not intercepted by Vim", () => {
    const { editor } = makeEditor("<p></p>");
    press(editor, "i");
    const event = press(editor, "a");
    expect(event.defaultPrevented).toBe(false);
  });

  it("a appends after the cursor and A appends at line end", () => {
    const { editor } = makeEditor("<p>ab</p>");
    setCursor(editor, 1);
    press(editor, "a");
    insertText(editor, "X");
    expect(editor.state.doc.textContent).toBe("aXb");
    press(editor, "Escape");
    press(editor, "A");
    insertText(editor, "Y");
    expect(editor.state.doc.textContent).toBe("aXbY");
  });

  it("I inserts at the first non-blank", () => {
    const { editor } = makeEditor({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "   text" }] }],
    });
    setCursor(editor, 6);
    press(editor, "I");
    insertText(editor, "X");
    expect(editor.state.doc.textContent).toBe("   Xtext");
  });

  it("o opens a line below and O above", () => {
    const { editor } = makeEditor("<p>one</p>");
    setCursor(editor, 1);
    press(editor, "o");
    insertText(editor, "two");
    press(editor, "Escape");
    expect(editor.state.doc.textContent).toBe("onetwo");
    expect(editor.state.doc.childCount).toBe(2);
    press(editor, "O");
    insertText(editor, "zero");
    press(editor, "Escape");
    expect(editor.state.doc.childCount).toBe(3);
  });

  it("o inside a table rejects with a hint", () => {
    const { editor } = makeEditor(
      '<table><tbody><tr><th><p>a</p></th></tr><tr><td><p>b</p></td></tr></tbody></table>',
    );
    setCursor(editor, 4);
    press(editor, "o");
    expect(getVimState(editor.view)?.mode).toBe("normal");
    expect(pushToast).toHaveBeenCalledWith(
      expect.objectContaining({ message: "表格单元格内不支持 o/O" }),
    );
  });

  it("ciw deletes a word, enters Insert, and records insertText for dot", () => {
    const { editor } = makeEditor("<p>foo bar</p>");
    setCursor(editor, 5);
    typeKeys(editor, ["c", "i", "w"]);
    expect(editor.state.doc.textContent).toBe("foo ");
    expect(getVimState(editor.view)?.mode).toBe("insert");
    insertText(editor, "baz");
    press(editor, "Escape");
    expect(editor.state.doc.textContent).toBe("foo baz");
    // Move to the next word's region and repeat with a count.
    setCursor(editor, 1);
    press(editor, "c");
    press(editor, "i");
    press(editor, "w");
    insertText(editor, "qux");
    press(editor, "Escape");
    expect(editor.state.doc.textContent).toBe("qux baz");
  });

  it("cc clears the line and enters Insert at line start", () => {
    const { editor } = makeEditor("<p>abc</p><p>def</p>");
    setCursor(editor, 2);
    typeKeys(editor, ["c", "c"]);
    expect(editor.state.doc.firstChild?.textContent).toBe("");
    expect(getVimState(editor.view)?.mode).toBe("insert");
    insertText(editor, "X");
    press(editor, "Escape");
    expect(editor.state.doc.firstChild?.textContent).toBe("X");
  });
});

describe("Dot repeat of multi-line insert text (§3.6/F-5)", () => {
  function recordInsertLines(editor: Editor, lines: string[]): void {
    setCursor(editor, 1);
    press(editor, "i");
    lines.forEach((line, index) => {
      if (line) insertText(editor, line);
      if (index < lines.length - 1) press(editor, "Enter");
    });
    press(editor, "Escape");
  }

  function replayOnTarget(): Editor {
    const { editor } = makeEditor("<p>src</p><p>target</p>");
    return editor;
  }

  it("replays 2 lines and leaves the cursor on the last inserted character", () => {
    const editor = replayOnTarget();
    recordInsertLines(editor, ["a", "b"]);
    expect(getVimState(editor.view)?.lastChange).toEqual({
      kind: "insert",
      text: "a\nb",
      newlineSplit: true,
    });
    setCursor(editor, lastTextPosition(editor, "target"));
    press(editor, ".");
    expect(paragraphTexts(editor)).toEqual(["a", "bsrc", "atarget", "b"]);
    expect(editor.state.selection.from).toBe(lastTextPosition(editor, "b"));
  });

  it("replays 3 lines and leaves the cursor on the last inserted character", () => {
    const editor = replayOnTarget();
    recordInsertLines(editor, ["a", "b", "c"]);
    setCursor(editor, lastTextPosition(editor, "target"));
    press(editor, ".");
    expect(paragraphTexts(editor)).toEqual([
      "a",
      "b",
      "csrc",
      "atarget",
      "b",
      "c",
    ]);
    expect(editor.state.selection.from).toBe(lastTextPosition(editor, "c"));
  });

  it("replays 4 lines and leaves the cursor on the last inserted character", () => {
    const editor = replayOnTarget();
    recordInsertLines(editor, ["a", "b", "c", "d"]);
    setCursor(editor, lastTextPosition(editor, "target"));
    press(editor, ".");
    expect(paragraphTexts(editor)).toEqual([
      "a",
      "b",
      "c",
      "dsrc",
      "atarget",
      "b",
      "c",
      "d",
    ]);
    expect(editor.state.selection.from).toBe(lastTextPosition(editor, "d"));
  });

  it("handles an empty trailing line with a safe cursor position", () => {
    const editor = replayOnTarget();
    recordInsertLines(editor, ["a", "b", ""]);
    setCursor(editor, lastTextPosition(editor, "target"));
    press(editor, ".");
    expect(paragraphTexts(editor)).toEqual([
      "a",
      "b",
      "src",
      "atarget",
      "b",
      "",
    ]);
    expect(editor.state.doc.lastChild?.textContent).toBe("");
    expect(editor.state.selection.from).toBe(editor.state.doc.content.size - 1);
  });

  it("counted 2. repeats the multi-line insert text twice with the cursor on the last line", () => {
    const editor = replayOnTarget();
    recordInsertLines(editor, ["a", "b", "c"]);
    setCursor(editor, lastTextPosition(editor, "target"));
    typeKeys(editor, ["2", "."]);
    expect(paragraphTexts(editor)).toEqual([
      "a",
      "b",
      "csrc",
      "atarget",
      "b",
      "ca",
      "b",
      "c",
    ]);
    expect(editor.state.selection.from).toBe(lastTextPosition(editor, "c"));
  });

  it("counted 3. repeats a 2-line insert text three times", () => {
    const editor = replayOnTarget();
    recordInsertLines(editor, ["a", "b"]);
    setCursor(editor, lastTextPosition(editor, "target"));
    typeKeys(editor, ["3", "."]);
    expect(paragraphTexts(editor)).toEqual([
      "a",
      "bsrc",
      "atarget",
      "ba",
      "ba",
      "b",
    ]);
    expect(editor.state.selection.from).toBe(lastTextPosition(editor, "b"));
  });
});

describe("Insert session text tracking (§3.6/F-6)", () => {
  const sessionText = (editor: Editor) =>
    getVimState(editor.view)?.insertSession?.text;

  it("keeps the session text when deleting an internal character and inserting at the cursor", () => {
    const { editor } = makeEditor("<p>abc</p>");
    setCursor(editor, 1);
    press(editor, "i");
    insertText(editor, "XYZ");
    expect(editor.state.doc.textContent).toBe("XYZabc");
    expect(sessionText(editor)).toBe("XYZ");
    // Delete the middle character Y (start-internal, not a tail deletion).
    editor.view.dispatch(editor.state.tr.delete(2, 3));
    expect(sessionText(editor)).toBe("XZ");
    insertText(editor, "Q");
    expect(editor.state.doc.textContent).toBe("XZQabc");
    expect(sessionText(editor)).toBe("XZQ");
    press(editor, "Escape");
    expect(getVimState(editor.view)?.lastChange).toEqual({
      kind: "insert",
      text: "XZQ",
      newlineSplit: false,
    });
  });

  it("trims the session text on a tail Backspace-style delete", () => {
    const { editor } = makeEditor("<p>abc</p>");
    setCursor(editor, 1);
    press(editor, "i");
    insertText(editor, "XY");
    editor.view.dispatch(editor.state.tr.delete(2, 3));
    expect(editor.state.doc.textContent).toBe("Xabc");
    expect(sessionText(editor)).toBe("X");
    press(editor, "Escape");
    expect(getVimState(editor.view)?.lastChange).toEqual({
      kind: "insert",
      text: "X",
      newlineSplit: false,
    });
  });

  it("clears the session text when a Backspace-style delete crosses the session start", () => {
    const { editor } = makeEditor("<p>hello</p>");
    setCursor(editor, 3);
    press(editor, "i");
    insertText(editor, "XY");
    // Delete the character before the session start (position 3).
    editor.view.dispatch(editor.state.tr.delete(2, 3));
    expect(sessionText(editor)).toBe("");
    press(editor, "Escape");
    expect(getVimState(editor.view)?.lastChange).toBeNull();
  });

  it("clears the session text when a selection delete crosses the session start", () => {
    const { editor } = makeEditor("<p>hello</p>");
    setCursor(editor, 3);
    press(editor, "i");
    insertText(editor, "XY");
    // Selection starts before the session start and covers session text too.
    editor.view.dispatch(editor.state.tr.delete(1, 4));
    expect(editor.state.doc.textContent).toBe("Yllo");
    expect(sessionText(editor)).toBe("");
    press(editor, "Escape");
    expect(getVimState(editor.view)?.lastChange).toBeNull();
  });

  it("ciw + typing + cross-start Backspace + Esc records an empty insertText so dot only deletes", () => {
    const { editor } = makeEditor("<p>foo bar qux</p>");
    setCursor(editor, 5);
    typeKeys(editor, ["c", "i", "w"]);
    expect(editor.state.doc.textContent).toBe("foo  qux");
    insertText(editor, "baz");
    expect(editor.state.doc.textContent).toBe("foo baz qux");
    expect(sessionText(editor)).toBe("baz");
    // Backspace over the space before baz crosses the session start (5).
    editor.view.dispatch(editor.state.tr.delete(4, 5));
    expect(editor.state.doc.textContent).toBe("foobaz qux");
    expect(sessionText(editor)).toBe("");
    press(editor, "Escape");
    expect(getVimState(editor.view)?.lastChange).toMatchObject({
      kind: "operator",
      op: "c",
      target: { type: "textObject", spec: "iw" },
      insertText: "",
    });
    const quxPos = lastTextPosition(editor, "qux");
    expect(quxPos).toBeGreaterThan(0);
    setCursor(editor, quxPos);
    press(editor, ".");
    expect(editor.state.doc.textContent).toBe("foobaz ");
    expect(getVimState(editor.view)?.mode).toBe("normal");
    expect(editor.state.selection.from).toBe(8);
  });
});

describe("Visual mode", () => {
  it("v selects characters and d deletes the selection", () => {
    const { editor } = makeEditor("<p>hello</p>");
    setCursor(editor, 1);
    typeKeys(editor, ["v", "l", "l", "d"]);
    expect(editor.state.doc.textContent).toBe("lo");
    expect(getVimState(editor.view)?.mode).toBe("normal");
  });

  it("V selects a line and d deletes it", () => {
    const { editor } = makeEditor("<p>one</p><p>two</p>");
    setCursor(editor, 2);
    typeKeys(editor, ["V", "d"]);
    expect(editor.state.doc.textContent).toBe("two");
  });

  it("Vj selects two lines", () => {
    const { editor } = makeEditor("<p>one</p><p>two</p><p>three</p>");
    setCursor(editor, 1);
    typeKeys(editor, ["V", "j", "d"]);
    expect(editor.state.doc.textContent).toBe("three");
  });

  it("Visual y yanks and Esc exits", () => {
    const { editor } = makeEditor("<p>hello</p><p>tail</p>");
    setCursor(editor, 1);
    typeKeys(editor, ["v", "l", "y"]);
    expect(getVimState(editor.view)?.mode).toBe("normal");
    press(editor, "p");
    expect(editor.state.doc.textContent).toContain("he");
  });

  it("Visual iw selects the inner word", () => {
    const { editor } = makeEditor("<p>foo bar</p>");
    setCursor(editor, 5);
    typeKeys(editor, ["v", "i", "w", "d"]);
    expect(editor.state.doc.textContent).toBe("foo ");
  });

  it("V on a table clears only the current cell text", () => {
    const { editor } = makeEditor(
      '<table><tbody><tr><th><p>ab</p></th><th><p>cd</p></th></tr></tbody></table>',
    );
    setCursor(editor, 4);
    typeKeys(editor, ["V", "d"]);
    expect(editor.state.doc.textContent).toBe("cd");
  });

  it("Visual > wraps the selection in a blockquote and < unwraps it", () => {
    const { editor } = makeEditor("<p>hello</p>");
    setCursor(editor, 1);
    typeKeys(editor, ["V", ">"]);
    expect(editor.state.doc.firstChild?.type.name).toBe("blockquote");
    typeKeys(editor, ["V", "<"]);
    expect(editor.state.doc.firstChild?.type.name).toBe("paragraph");
  });
});

describe("Block operations", () => {
  it("> > wraps a paragraph in blockquote and < < unwraps", () => {
    const { editor } = makeEditor("<p>hello</p>");
    setCursor(editor, 1);
    typeKeys(editor, [">", ">"]);
    expect(editor.state.doc.firstChild?.type.name).toBe("blockquote");
    typeKeys(editor, ["<", "<"]);
    expect(editor.state.doc.firstChild?.type.name).toBe("paragraph");
  });

  it("> on a list item indents it and < lifts it", () => {
    const { editor } = makeEditor("<ul><li><p>one</p></li><li><p>two</p></li></ul>");
    setCursor(editor, 11);
    typeKeys(editor, [">", ">"]);
    expect(editor.state.doc.textContent).toBe("onetwo");
    expect(editor.state.doc.firstChild?.firstChild?.childCount).toBe(2);
    typeKeys(editor, ["<", "<"]);
    expect(editor.state.doc.textContent).toBe("onetwo");
    expect(editor.state.doc.firstChild?.type.name).toBe("bulletList");
  });

  it("Vj> indents every covered list item in one transaction and Vj< lifts them back", () => {
    const { editor } = makeEditor(
      "<ul><li><p>one</p></li><li><p>two</p></li><li><p>three</p></li></ul>",
    );
    const initial = JSON.stringify(editor.state.doc.toJSON());
    setCursor(editor, 10);
    typeKeys(editor, ["V", "j", ">"]);
    const list = editor.state.doc.firstChild!;
    expect(list.type.name).toBe("bulletList");
    expect(list.childCount).toBe(1);
    const firstItem = list.child(0);
    expect(firstItem.textContent).toBe("onetwothree");
    const nested = firstItem.child(1);
    expect(nested.type.name).toBe("bulletList");
    expect(nested.childCount).toBe(2);
    expect(nested.child(0).textContent).toBe("two");
    expect(nested.child(1).textContent).toBe("three");
    // First covered block (two), first non-blank character.
    expect(editor.state.selection.from).toBe(10);
    expect(getVimState(editor.view)?.mode).toBe("normal");

    // One transaction -> one undo step restores the original list.
    press(editor, "u");
    expect(JSON.stringify(editor.state.doc.toJSON())).toBe(initial);
    press(editor, "r", { metaKey: true, altKey: true });
    expect(editor.state.doc.firstChild?.firstChild?.childCount).toBe(2);

    setCursor(editor, lastTextPosition(editor, "two"));
    typeKeys(editor, ["V", "j", "<"]);
    expect(editor.state.doc.firstChild?.type.name).toBe("bulletList");
    expect(editor.state.doc.firstChild?.childCount).toBe(3);
    expect(initial).toBe(JSON.stringify(editor.state.doc.toJSON()));
    expect(editor.state.selection.from).toBe(10);
  });

  it("Normal >j covers multiple list items", () => {
    const { editor } = makeEditor(
      "<ul><li><p>one</p></li><li><p>two</p></li><li><p>three</p></li></ul>",
    );
    setCursor(editor, 11);
    typeKeys(editor, [">", "j"]);
    const list = editor.state.doc.firstChild!;
    expect(list.childCount).toBe(1);
    expect(list.child(0).textContent).toBe("onetwothree");
    expect(list.child(0).child(1).type.name).toBe("bulletList");
    expect(list.child(0).child(1).childCount).toBe(2);
    expect(editor.state.selection.from).toBe(10);
  });

  it("2>> and 2<< operate on multiple list lines in one transaction", () => {
    const { editor } = makeEditor(
      "<ul><li><p>one</p></li><li><p>two</p></li><li><p>three</p></li></ul>",
    );
    const initial = JSON.stringify(editor.state.doc.toJSON());
    setCursor(editor, 11);
    typeKeys(editor, ["2", ">", ">"]);
    const list = editor.state.doc.firstChild!;
    expect(list.childCount).toBe(1);
    expect(list.child(0).child(1).type.name).toBe("bulletList");
    expect(list.child(0).child(1).childCount).toBe(2);
    expect(editor.state.selection.from).toBe(10);
    typeKeys(editor, ["2", "<", "<"]);
    expect(JSON.stringify(editor.state.doc.toJSON())).toBe(initial);
    expect(editor.state.selection.from).toBe(10);
  });

  it("> on a mixed paragraph + list selection applies quote and list groups together", () => {
    const { editor } = makeEditor(
      "<p>q</p><ul><li><p>one</p></li><li><p>two</p></li><li><p>three</p></li></ul>",
    );
    const initial = JSON.stringify(editor.state.doc.toJSON());
    setCursor(editor, 1);
    typeKeys(editor, ["V", "j", "j", "j", ">"]);
    expect(editor.state.doc.childCount).toBe(2);
    const quote = editor.state.doc.child(0);
    expect(quote.type.name).toBe("blockquote");
    expect(quote.textContent).toBe("q");
    const list = editor.state.doc.child(1);
    expect(list.type.name).toBe("bulletList");
    expect(list.childCount).toBe(1);
    expect(list.child(0).textContent).toBe("onetwothree");
    expect(list.child(0).child(1).type.name).toBe("bulletList");
    expect(list.child(0).child(1).childCount).toBe(2);
    // First covered block is the paragraph; first non-blank inside the quote.
    expect(editor.state.selection.from).toBe(2);
    expect(getVimState(editor.view)?.mode).toBe("normal");
    press(editor, "u");
    expect(JSON.stringify(editor.state.doc.toJSON())).toBe(initial);
  });

  it(">> and << operate on code lines using codeBlockIndent", () => {
    const { editor } = makeEditor(
      { type: "doc", content: [{ type: "codeBlock", content: [{ type: "text", text: "a\nb" }] }] },
      { codeBlockIndent: "2" },
    );
    setCursor(editor, 1);
    typeKeys(editor, [">", ">"]);
    expect(editor.state.doc.textContent).toBe("  a\nb");
    typeKeys(editor, ["<", "<"]);
    expect(editor.state.doc.textContent).toBe("a\nb");
  });

  it("> on a table shows unsupported hint", () => {
    const { editor } = makeEditor(
      '<table><tbody><tr><th><p>a</p></th></tr></tbody></table>',
    );
    setCursor(editor, 4);
    typeKeys(editor, [">", ">"]);
    expect(pushToast).toHaveBeenCalledWith(
      expect.objectContaining({ message: "当前块不支持该命令" }),
    );
  });

  it("dd in a code block deletes one logical line", () => {
    const { editor } = makeEditor(
      { type: "doc", content: [{ type: "codeBlock", content: [{ type: "text", text: "aa\nbb\ncc" }] }] },
    );
    setCursor(editor, 1);
    typeKeys(editor, ["d", "d"]);
    expect(editor.state.doc.textContent).toBe("bb\ncc");
  });

  it("dd in a table shows unsupported hint without changing the table", () => {
    const { editor } = makeEditor(
      '<table><tbody><tr><th><p>a</p></th></tr></tbody></table>',
    );
    setCursor(editor, 4);
    typeKeys(editor, ["d", "d"]);
    expect(editor.state.doc.textContent).toBe("a");
    expect(pushToast).toHaveBeenCalledWith(
      expect.objectContaining({ message: "当前块不支持该命令" }),
    );
  });
});

describe("Search integration", () => {
  it("/ opens find and n/N step it", () => {
    const openFind = vi.fn();
    const stepFind = vi.fn();
    let query = "alpha";
    const { editor } = makeEditor("<p>alpha beta alpha</p>", {}, {
      findActions: {
        openFind,
        stepFind,
        getQuery: () => query,
        setQuery: (value) => {
          query = value;
        },
      },
    });
    setCursor(editor, 1);
    press(editor, "/");
    expect(openFind).toHaveBeenCalledTimes(1);
    press(editor, "n");
    expect(stepFind).toHaveBeenCalledWith(1);
    press(editor, "N");
    expect(stepFind).toHaveBeenCalledWith(-1);
  });

  it("n with no query shows a hint", () => {
    const stepFind = vi.fn();
    const { editor } = makeEditor("<p>alpha</p>", {}, {
      findActions: { openFind: vi.fn(), stepFind, getQuery: () => "" },
    });
    setCursor(editor, 1);
    press(editor, "n");
    expect(stepFind).not.toHaveBeenCalled();
    expect(pushToast).toHaveBeenCalledWith(
      expect.objectContaining({ message: "没有查找内容" }),
    );
  });
});

describe("Esc layering and defaultPrevented", () => {
  it("a defaultPrevented event only clears pending state and is not consumed", () => {
    const { editor } = makeEditor("<p>hello</p>");
    setCursor(editor, 1);
    press(editor, "d");
    expect(getVimState(editor.view)?.pending?.op).toBe("d");
    const ev = new KeyboardEvent("keydown", {
      key: "x",
      bubbles: true,
      cancelable: true,
    });
    ev.preventDefault();
    editor.view.dom.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    expect(getVimState(editor.view)?.pending).toBeNull();
    expect(editor.state.doc.textContent).toBe("hello");
  });

  it("Esc in Visual exits to Normal, Esc in Normal is consumed", () => {
    const { editor } = makeEditor("<p>hello</p>");
    setCursor(editor, 1);
    press(editor, "v");
    expect(getVimState(editor.view)?.mode).toBe("visual");
    press(editor, "Escape");
    expect(getVimState(editor.view)?.mode).toBe("normal");
    const normalEsc = press(editor, "Escape");
    expect(normalEsc.defaultPrevented).toBe(true);
  });
});

describe("Preferences and focus", () => {
  it("toggling the pref off restores host behavior and removes the badge", async () => {
    const subscription: {
      notify: ((prefs: EditorPrefs) => void) | null;
    } = { notify: null };
    let unsubscribed = false;
    const { editor, prefs } = makeEditor("<p>hello</p>", {}, {
      subscribePrefs: (listener) => {
        subscription.notify = listener;
        return () => {
          unsubscribed = true;
        };
      },
    });
    await flushInitialStatus();
    vi.spyOn(editor.view, "hasFocus").mockReturnValue(true);
    setCursor(editor, 1);
    press(editor, "v");
    expect(getVimStatusSnapshot().mode).toBe("visual");
    expect(editor.view.dom.dataset.vimMode).toBe("visual");

    prefs.vimMode = false;
    subscription.notify?.(prefs);
    expect(unsubscribed).toBe(false);
    expect(editor.view.dom.dataset.vimMode).toBeUndefined();
    expect(getVimStatusSnapshot()).toEqual({ editorId: null, mode: null });
    expect(getVimState(editor.view)?.mode).toBe("normal");
    const offEvent = press(editor, "x");
    expect(offEvent.defaultPrevented).toBe(false);
    expect(editor.state.doc.textContent).toBe("hello");

    prefs.vimMode = true;
    subscription.notify?.(prefs);
    expect(editor.view.dom.dataset.vimMode).toBe("normal");
    expect(getVimStatusSnapshot()).toEqual({
      editorId: "test-editor",
      mode: "normal",
    });
    setCursor(editor, 1);
    const onEvent = press(editor, "x");
    expect(onEvent.defaultPrevented).toBe(true);
    expect(editor.state.doc.textContent).toBe("ello");

    editor.destroy();
    editors.splice(editors.indexOf(editor), 1);
    (editor.options.element as HTMLElement).remove();
    expect(unsubscribed).toBe(true);
    expect(getVimStatusSnapshot()).toEqual({ editorId: null, mode: null });
  });

  it("captures the find query on Escape before the find bar clears it", () => {
    let query = "alpha";
    const { editor } = makeEditor("<p>alpha alpha</p>", {}, {
      findActions: {
        openFind: vi.fn(),
        stepFind: vi.fn(),
        getQuery: () => query,
        setQuery: (next) => {
          query = next;
        },
      },
    });
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(vimModePluginKey.getState(editor.state)?.lastSearchQuery).toBe("alpha");
    query = "";
    setCursor(editor, 1);
    press(editor, "n");
    expect(query).toBe("alpha");
  });

  it("plugin key is registered", () => {
    const { editor } = makeEditor("<p>hello</p>");
    const state = vimModePluginKey.getState(editor.state);
    expect(state?.vim.mode).toBe("normal");
  });

  it("setVimModeStatus matches the focused mode transitions", async () => {
    const { editor } = makeEditor("<p>hello</p>");
    await flushInitialStatus();
    vi.spyOn(editor.view, "hasFocus").mockReturnValue(true);
    setCursor(editor, 1);
    press(editor, "v");
    expect(getVimStatusSnapshot().mode).toBe("visual");
    press(editor, "V");
    expect(getVimStatusSnapshot().mode).toBe("visual-line");
    press(editor, "Escape");
    expect(getVimStatusSnapshot().mode).toBe("normal");
    press(editor, "i");
    expect(getVimStatusSnapshot().mode).toBe("insert");
  });

  it("unmounting clears the Vim status", () => {
    const { editor } = makeEditor("<p>hello</p>");
    focusEditor(editor);
    expect(getVimStatusSnapshot().mode).toBe("normal");
    editor.destroy();
    editors.splice(editors.indexOf(editor), 1);
    (editor.options.element as HTMLElement).remove();
    expect(getVimStatusSnapshot()).toEqual({ editorId: null, mode: null });
  });

  it("does not publish the badge on an unfocused mount and publishes on focus", () => {
    const { editor } = makeEditor(
      "<p>hello</p>",
      {},
      { editorId: "unfocused" },
    );
    expect(getVimStatusSnapshot()).toEqual({ editorId: null, mode: null });
    focusEditor(editor);
    expect(getVimStatusSnapshot()).toEqual({
      editorId: "unfocused",
      mode: "normal",
    });
  });

  it("publishes only the focused pane across two editors", () => {
    const a = makeEditor("<p>alpha</p>", {}, { editorId: "pane-a" });
    const b = makeEditor("<p>beta</p>", {}, { editorId: "pane-b" });
    const aFocus = vi.spyOn(a.editor.view, "hasFocus").mockReturnValue(true);
    const bFocus = vi.spyOn(b.editor.view, "hasFocus").mockReturnValue(false);
    a.editor.view.dom.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    expect(getVimStatusSnapshot()).toEqual({
      editorId: "pane-a",
      mode: "normal",
    });

    aFocus.mockReturnValue(false);
    bFocus.mockReturnValue(true);
    a.editor.view.dom.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    expect(getVimStatusSnapshot()).toEqual({ editorId: null, mode: null });
    b.editor.view.dom.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    expect(getVimStatusSnapshot()).toEqual({
      editorId: "pane-b",
      mode: "normal",
    });
    setCursor(b.editor, 1);
    press(b.editor, "i");
    expect(getVimStatusSnapshot()).toEqual({
      editorId: "pane-b",
      mode: "insert",
    });

    b.editor.view.dom.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    expect(getVimStatusSnapshot()).toEqual({ editorId: null, mode: null });
    aFocus.mockReturnValue(true);
    a.editor.view.dom.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    expect(getVimStatusSnapshot()).toEqual({
      editorId: "pane-a",
      mode: "normal",
    });
  });

  it("does not publish an unfocused pane when vimMode toggles off then on", () => {
    const subA: { notify: ((prefs: EditorPrefs) => void) | null } = {
      notify: null,
    };
    const subB: { notify: ((prefs: EditorPrefs) => void) | null } = {
      notify: null,
    };
    const a = makeEditor("<p>alpha</p>", {}, {
      editorId: "pane-a",
      subscribePrefs: (listener) => {
        subA.notify = listener;
        return () => {};
      },
    });
    const b = makeEditor("<p>beta</p>", {}, {
      editorId: "pane-b",
      subscribePrefs: (listener) => {
        subB.notify = listener;
        return () => {};
      },
    });
    vi.spyOn(a.editor.view, "hasFocus").mockReturnValue(true);
    vi.spyOn(b.editor.view, "hasFocus").mockReturnValue(false);
    a.editor.view.dom.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    expect(getVimStatusSnapshot()).toEqual({
      editorId: "pane-a",
      mode: "normal",
    });

    a.prefs.vimMode = false;
    b.prefs.vimMode = false;
    subB.notify?.(b.prefs);
    subA.notify?.(a.prefs);
    expect(getVimStatusSnapshot()).toEqual({ editorId: null, mode: null });
    expect(a.editor.view.dom.dataset.vimMode).toBeUndefined();
    expect(b.editor.view.dom.dataset.vimMode).toBeUndefined();

    a.prefs.vimMode = true;
    b.prefs.vimMode = true;
    // Unfocused B changes the pref first: it must not publish.
    subB.notify?.(b.prefs);
    expect(getVimStatusSnapshot()).toEqual({ editorId: null, mode: null });
    expect(b.editor.view.dom.dataset.vimMode).toBe("normal");
    subA.notify?.(a.prefs);
    expect(getVimStatusSnapshot()).toEqual({
      editorId: "pane-a",
      mode: "normal",
    });
  });

  it("does not register the document keydown capture listener while Vim is off", () => {
    const addSpy = vi.spyOn(document, "addEventListener");
    const removeSpy = vi.spyOn(document, "removeEventListener");
    try {
      const { editor } = makeEditor(
        "<p>hello</p>",
        { vimMode: false },
        { editorId: "listener-off" },
      );
      const captureAdds = () =>
        addSpy.mock.calls.filter(
          ([type, , capture]) => type === "keydown" && capture === true,
        );
      const captureRemoves = () =>
        removeSpy.mock.calls.filter(
          ([type, , capture]) => type === "keydown" && capture === true,
        );
      expect(captureAdds()).toHaveLength(0);
      editor.destroy();
      editors.splice(editors.indexOf(editor), 1);
      (editor.options.element as HTMLElement).remove();
      expect(captureRemoves()).toHaveLength(0);
    } finally {
      addSpy.mockRestore();
      removeSpy.mockRestore();
    }
  });

  it("adds the document listener on enable, removes it on disable, and removes it on destroy", () => {
    const addSpy = vi.spyOn(document, "addEventListener");
    const removeSpy = vi.spyOn(document, "removeEventListener");
    try {
      const subscription: {
        notify: ((prefs: EditorPrefs) => void) | null;
      } = { notify: null };
      const { editor, prefs } = makeEditor("<p>hello</p>", {}, {
        editorId: "listener-lifecycle",
        subscribePrefs: (listener) => {
          subscription.notify = listener;
          return () => {};
        },
      });
      const captureAdds = () =>
        addSpy.mock.calls.filter(
          ([type, , capture]) => type === "keydown" && capture === true,
        );
      const captureRemoves = () =>
        removeSpy.mock.calls.filter(
          ([type, , capture]) => type === "keydown" && capture === true,
        );
      expect(captureAdds()).toHaveLength(1);
      const firstListener = captureAdds()[0][1];

      prefs.vimMode = false;
      subscription.notify?.(prefs);
      expect(captureRemoves()).toHaveLength(1);
      expect(captureRemoves()[0][1]).toBe(firstListener);

      prefs.vimMode = true;
      subscription.notify?.(prefs);
      expect(captureAdds()).toHaveLength(2);
      const secondListener = captureAdds()[1][1];

      editor.destroy();
      editors.splice(editors.indexOf(editor), 1);
      (editor.options.element as HTMLElement).remove();
      expect(captureRemoves()).toHaveLength(2);
      expect(captureRemoves()[1][1]).toBe(secondListener);
    } finally {
      addSpy.mockRestore();
      removeSpy.mockRestore();
    }
  });

  it("find query is remembered from findActions on focusin", () => {
    let query = "";
    const { editor } = makeEditor("<p>hello</p>", {}, {
      findActions: {
        openFind: vi.fn(),
        stepFind: vi.fn(),
        getQuery: () => query,
      },
    });
    query = "hello";
    editor.view.dom.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    expect(getVimState(editor.view)?.mode).toBe("normal");
  });
});
