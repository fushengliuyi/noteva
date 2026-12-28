// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { TextSelection } from "@tiptap/pm/state";
import { DEFAULT_EDITOR_PREFS, type EditorPrefs } from "../../core/editorPrefs";
import { AutoPair } from "./AutoPair";

const editors: Editor[] = [];

afterEach(() => {
  for (const editor of editors.splice(0)) {
    const element = editor.options.element as HTMLElement;
    editor.destroy();
    element.remove();
  }
});

function makeEditor(
  content: string | Record<string, unknown>,
  prefs: Partial<EditorPrefs> = {},
  composingRef?: { current: boolean },
): Editor {
  const element = document.createElement("div");
  document.body.appendChild(element);
  const getPrefs = () => ({ ...DEFAULT_EDITOR_PREFS, ...prefs });
  const editor = new Editor({
    element,
    extensions: [
      StarterKit,
      AutoPair.configure({ getPrefs, isComposingRef: composingRef }),
    ],
    content,
  });
  editors.push(editor);
  return editor;
}

function setCursor(editor: Editor, pos: number): void {
  editor.view.dispatch(
    editor.state.tr.setSelection(
      TextSelection.create(editor.state.doc, pos),
    ),
  );
}

function setSelection(editor: Editor, from: number, to: number): void {
  editor.view.dispatch(
    editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from, to)),
  );
}

function autoPairPlugin(editor: Editor) {
  const plugin = editor.state.plugins.find((candidate) =>
    String((candidate as unknown as { key?: string }).key).startsWith(
      "notevaAutoPair",
    ),
  );
  if (!plugin) throw new Error("AutoPair plugin not registered");
  return plugin;
}

function input(
  editor: Editor,
  from: number,
  to: number,
  text: string,
): boolean {
  const plugin = autoPairPlugin(editor);
  const handler = plugin.props.handleTextInput;
  return Boolean(
    handler?.call(
      plugin,
      editor.view,
      from,
      to,
      text,
      () => editor.state.tr,
    ),
  );
}

function pressBackspace(editor: Editor, init: KeyboardEventInit = {}): boolean {
  const event = new KeyboardEvent("keydown", {
    key: "Backspace",
    bubbles: true,
    cancelable: true,
    ...init,
  });
  const handler = autoPairPlugin(editor).props.handleKeyDown;
  return Boolean(handler?.call(autoPairPlugin(editor), editor.view, event));
}

describe("AutoPair extension", () => {
  it("is inert when the autoPair preference is off", () => {
    const editor = makeEditor("<p></p>");
    expect(input(editor, 1, 1, "(")).toBe(false);
    expect(editor.state.doc.textContent).toBe("");
  });

  it("inserts a bracket pair and keeps the caret between them", () => {
    const editor = makeEditor("<p>ab</p>", { autoPair: true });
    setCursor(editor, 3);
    expect(input(editor, 3, 3, "(")).toBe(true);
    expect(editor.state.doc.textContent).toBe("ab()");
    expect(editor.state.selection.from).toBe(4);
    expect(editor.state.selection.to).toBe(4);
  });

  it("pairs square brackets, braces and both quote characters", () => {
    for (const [open, expected] of [
      ["[", "[]"],
      ["{", "{}"],
      ['"', '""'],
      ["'", "''"],
    ] as const) {
      const editor = makeEditor("<p></p>", { autoPair: true });
      expect(input(editor, 1, 1, open)).toBe(true);
      expect(editor.state.doc.textContent).toBe(expected);
      expect(editor.state.selection.from).toBe(2);
    }
  });

  it("skips over a closing bracket that is already right after the caret", () => {
    const editor = makeEditor("<p>(x)</p>", { autoPair: true });
    setCursor(editor, 3);
    const before = editor.state.doc;
    expect(input(editor, 3, 3, ")")).toBe(true);
    expect(editor.state.doc).toBe(before);
    expect(editor.state.selection.from).toBe(4);
  });

  it("skips over an identical closing quote and treats an unpaired closer as plain text", () => {
    const quoteEditor = makeEditor("<p>\"x\"</p>", { autoPair: true });
    setCursor(quoteEditor, 2);
    expect(input(quoteEditor, 2, 2, '"')).toBe(true);
    expect(quoteEditor.state.selection.from).toBe(3);

    const plainEditor = makeEditor("<p>abc</p>", { autoPair: true });
    setCursor(plainEditor, 2);
    expect(input(plainEditor, 2, 2, ")")).toBe(false);
  });

  it("wraps a single-block selection and keeps the selected text highlighted", () => {
    const editor = makeEditor("<p>hello</p>", { autoPair: true });
    setSelection(editor, 1, 6);
    expect(input(editor, 1, 6, "[")).toBe(true);
    expect(editor.state.doc.textContent).toBe("[hello]");
    expect(editor.state.selection.from).toBe(2);
    expect(editor.state.selection.to).toBe(7);
  });

  it("wraps a selection with quotes", () => {
    const editor = makeEditor("<p>hello</p>", { autoPair: true });
    setSelection(editor, 1, 6);
    expect(input(editor, 1, 6, '"')).toBe(true);
    expect(editor.state.doc.textContent).toBe('"hello"');
    expect(editor.state.selection.from).toBe(2);
    expect(editor.state.selection.to).toBe(7);
  });

  it("leaves apostrophes inside words alone", () => {
    const editor = makeEditor("<p>dont</p>", { autoPair: true });
    setCursor(editor, 4);
    expect(input(editor, 4, 4, "'")).toBe(false);
  });

  it("ignores inputs longer than one character", () => {
    const editor = makeEditor("<p></p>", { autoPair: true });
    expect(input(editor, 1, 1, "ab")).toBe(false);
  });

  it("does not pair inside a code block", () => {
    const editor = makeEditor(
      {
        type: "doc",
        content: [
          {
            type: "codeBlock",
            content: [{ type: "text", text: "code" }],
          },
        ],
      },
      { autoPair: true },
    );
    expect(input(editor, 5, 5, "(")).toBe(false);
    expect(editor.state.doc.textContent).toBe("code");
  });

  it("does not pair inside inline code marks", () => {
    const editor = makeEditor(
      {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              {
                type: "text",
                text: "abc",
                marks: [{ type: "code" }],
              },
            ],
          },
        ],
      },
      { autoPair: true },
    );
    setCursor(editor, 4);
    expect(input(editor, 4, 4, "(")).toBe(false);
    expect(editor.state.doc.textContent).toBe("abc");
  });

  it("does not pair while composing", () => {
    const composingRef = { current: true };
    const editor = makeEditor("<p></p>", { autoPair: true }, composingRef);
    expect(input(editor, 1, 1, "(")).toBe(false);
    composingRef.current = false;
    expect(input(editor, 1, 1, "(")).toBe(true);
  });

  it("removes both halves on backspace between a freshly typed pair", () => {
    const editor = makeEditor("<p></p>", { autoPair: true });
    expect(input(editor, 1, 1, "(")).toBe(true);
    expect(editor.state.doc.textContent).toBe("()");
    expect(pressBackspace(editor)).toBe(true);
    expect(editor.state.doc.textContent).toBe("");
  });

  it("removes both quote halves on backspace", () => {
    const editor = makeEditor("<p></p>", { autoPair: true });
    expect(input(editor, 1, 1, '"')).toBe(true);
    expect(pressBackspace(editor)).toBe(true);
    expect(editor.state.doc.textContent).toBe("");
  });

  it("leaves backspace plain when the neighbours are not a pair", () => {
    const editor = makeEditor("<p>(x)</p>", { autoPair: true });
    setCursor(editor, 3);
    expect(pressBackspace(editor)).toBe(false);
    expect(editor.state.doc.textContent).toBe("(x)");
  });

  it("does not delete pairs on backspace with modifiers or in code blocks", () => {
    const editor = makeEditor("<p>()</p>", { autoPair: true });
    setCursor(editor, 2);
    expect(pressBackspace(editor, { ctrlKey: true })).toBe(false);
    expect(editor.state.doc.textContent).toBe("()");

    const codeEditor = makeEditor(
      {
        type: "doc",
        content: [
          {
            type: "codeBlock",
            content: [{ type: "text", text: "()" }],
          },
        ],
      },
      { autoPair: true },
    );
    setCursor(codeEditor, 2);
    expect(pressBackspace(codeEditor)).toBe(false);
    expect(codeEditor.state.doc.textContent).toBe("()");
  });

  it("does not intercept backspace with a non-empty selection", () => {
    const editor = makeEditor("<p>()</p>", { autoPair: true });
    setSelection(editor, 1, 3);
    expect(pressBackspace(editor)).toBe(false);
  });

  it("undo removes the inserted pair as a single step", () => {
    const editor = makeEditor("<p></p>", { autoPair: true });
    editor.commands.insertContent("a");
    setCursor(editor, 2);
    expect(input(editor, 2, 2, "(")).toBe(true);
    expect(editor.state.doc.textContent).toBe("a()");
    editor.commands.undo();
    expect(editor.state.doc.textContent).toBe("a");
  });
});
