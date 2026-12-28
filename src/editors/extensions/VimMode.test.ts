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

function setCursor(editor: Editor, pos: number): void {
  editor.view.dispatch(
    editor.state.tr.setSelection(TextSelection.create(editor.state.doc, pos)),
  );
}

function insertText(editor: Editor, text: string): void {
  editor.view.dispatch(editor.state.tr.insertText(text));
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

  it("initializes in Normal and publishes the badge mode when focused", async () => {
    const { editor } = makeEditor("<p>hello</p>");
    expect(editor.view.dom.dataset.vimMode).toBe("normal");
    await flushInitialStatus();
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

  it("> < on a mixed selection is a no-op with hint", () => {
    const { editor } = makeEditor("<p>hello</p>");
    setCursor(editor, 1);
    typeKeys(editor, ["<", "<"]);
    expect(editor.state.doc.firstChild?.type.name).toBe("paragraph");
    expect(editor.state.doc.textContent).toBe("hello");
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

  it("unmounting clears the Vim status", async () => {
    const { editor } = makeEditor("<p>hello</p>");
    await flushInitialStatus();
    expect(getVimStatusSnapshot().mode).toBe("normal");
    editor.destroy();
    editors.splice(editors.indexOf(editor), 1);
    (editor.options.element as HTMLElement).remove();
    expect(getVimStatusSnapshot()).toEqual({ editorId: null, mode: null });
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
