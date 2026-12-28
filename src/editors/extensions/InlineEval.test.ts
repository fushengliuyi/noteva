// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import Link from "@tiptap/extension-link";
import { TextSelection } from "@tiptap/pm/state";
import { DEFAULT_EDITOR_PREFS, type EditorPrefs } from "../../core/editorPrefs";
import { beginKeyRecording, endKeyRecording } from "../../core/keyRecording";
import { InlineEval } from "./InlineEval";

const editors: Editor[] = [];

afterEach(() => {
  endKeyRecording();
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
      Link.configure({ openOnClick: false }),
      InlineEval.configure({ getPrefs, isComposingRef: composingRef }),
    ],
    content,
  });
  editors.push(editor);
  return editor;
}

function inlineEvalPlugin(editor: Editor) {
  const plugin = editor.state.plugins.find((candidate) =>
    String((candidate as unknown as { key?: string }).key).startsWith(
      "notevaInlineEval",
    ),
  );
  if (!plugin) throw new Error("InlineEval plugin not registered");
  return plugin;
}

function typeEquals(editor: Editor, from: number, to = from): boolean {
  const plugin = inlineEvalPlugin(editor);
  const handler = plugin.props.handleTextInput;
  return Boolean(
    handler?.call(plugin, editor.view, from, to, "=", () => editor.state.tr),
  );
}

function setCursor(editor: Editor, pos: number): void {
  editor.view.dispatch(
    editor.state.tr.setSelection(TextSelection.create(editor.state.doc, pos)),
  );
}

describe("InlineEval extension", () => {
  it("is inert when the inlineEval preference is off", () => {
    const editor = makeEditor("<p>2+3</p>");
    expect(typeEquals(editor, 4)).toBe(false);
    expect(editor.state.doc.textContent).toBe("2+3");
  });

  it("appends the result when '=' is typed after a paragraph expression", () => {
    const editor = makeEditor("<p>2+3</p>", { inlineEval: true });
    expect(typeEquals(editor, 4)).toBe(true);
    expect(editor.state.doc.textContent).toBe("2+3 = 5");
    expect(editor.state.selection.from).toBe(8);
  });

  it("does not double the space when the prefix already ends with whitespace", () => {
    const editor = makeEditor(
      {
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "2+3 " }] },
        ],
      },
      { inlineEval: true },
    );
    expect(typeEquals(editor, 5)).toBe(true);
    expect(editor.state.doc.textContent).toBe("2+3 = 5");
  });

  it("evaluates precedence, decimals and fractional powers", () => {
    const editor = makeEditor("<p>3.14*2.5+144^0.5</p>", { inlineEval: true });
    expect(typeEquals(editor, 17)).toBe(true);
    expect(editor.state.doc.textContent).toBe("3.14*2.5+144^0.5 = 19.85");
  });

  it("leaves an empty prefix or an expression already holding '=' alone", () => {
    const empty = makeEditor("<p></p>", { inlineEval: true });
    expect(typeEquals(empty, 1)).toBe(false);

    const done = makeEditor("<p>2+3 = 5</p>", { inlineEval: true });
    expect(typeEquals(done, 8)).toBe(false);
    expect(done.state.doc.textContent).toBe("2+3 = 5");
  });

  it("leaves invalid expressions as plain input", () => {
    const editor = makeEditor("<p>2+</p>", { inlineEval: true });
    expect(typeEquals(editor, 3)).toBe(false);
    expect(editor.state.doc.textContent).toBe("2+");

    const divideByZero = makeEditor("<p>1/0</p>", { inlineEval: true });
    expect(typeEquals(divideByZero, 4)).toBe(false);
  });

  it("only triggers in paragraphs, not headings or code blocks", () => {
    const heading = makeEditor(
      { type: "doc", content: [{ type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: "2+3" }] }] },
      { inlineEval: true },
    );
    expect(typeEquals(heading, 4)).toBe(false);

    const code = makeEditor(
      {
        type: "doc",
        content: [
          {
            type: "codeBlock",
            content: [{ type: "text", text: "2+3" }],
          },
        ],
      },
      { inlineEval: true },
    );
    expect(typeEquals(code, 4)).toBe(false);
  });

  it("does not trigger inside inline code or link marks", () => {
    const code = makeEditor(
      {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "2+3", marks: [{ type: "code" }] },
            ],
          },
        ],
      },
      { inlineEval: true },
    );
    expect(typeEquals(code, 4)).toBe(false);

    const link = makeEditor(
      {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              {
                type: "text",
                text: "2+3",
                marks: [{ type: "link", attrs: { href: "https://example.com" } }],
              },
            ],
          },
        ],
      },
      { inlineEval: true },
    );
    expect(typeEquals(link, 4)).toBe(false);
  });

  it("bails out when the prefix holds an inline atomic node", () => {
    const editor = makeEditor(
      {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "a" },
              { type: "hardBreak" },
              { type: "text", text: "2+3" },
            ],
          },
        ],
      },
      { inlineEval: true },
    );
    const end = editor.state.doc.firstChild!.content.size + 1;
    expect(typeEquals(editor, end)).toBe(false);
  });

  it("ignores non-collapsed selections", () => {
    const editor = makeEditor("<p>2+3</p>", { inlineEval: true });
    expect(typeEquals(editor, 1, 4)).toBe(false);
    expect(editor.state.doc.textContent).toBe("2+3");
  });

  it("ignores input while composing or recording a shortcut", () => {
    const composingRef = { current: true };
    const editor = makeEditor("<p>2+3</p>", { inlineEval: true }, composingRef);
    expect(typeEquals(editor, 4)).toBe(false);
    composingRef.current = false;

    beginKeyRecording();
    expect(typeEquals(editor, 4)).toBe(false);
    endKeyRecording();

    expect(typeEquals(editor, 4)).toBe(true);
    expect(editor.state.doc.textContent).toBe("2+3 = 5");
  });

  it("inserts the result without inheriting the surrounding mark", () => {
    const editor = makeEditor(
      {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [{ type: "text", text: "2+3", marks: [{ type: "bold" }] }],
          },
        ],
      },
      { inlineEval: true },
    );
    expect(typeEquals(editor, 4)).toBe(true);
    const paragraph = editor.state.doc.firstChild!;
    const last = paragraph.child(paragraph.childCount - 1);
    expect(last.text).toBe(" = 5");
    expect(last.marks.length).toBe(0);
  });

  it("is undone as a single step", () => {
    const editor = makeEditor("<p></p>", { inlineEval: true });
    editor.commands.insertContent("2+3");
    setCursor(editor, 4);
    expect(typeEquals(editor, 4)).toBe(true);
    expect(editor.state.doc.textContent).toBe("2+3 = 5");
    editor.commands.undo();
    expect(editor.state.doc.textContent).toBe("2+3");
  });
});
