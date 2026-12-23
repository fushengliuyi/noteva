// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { TextSelection } from "@tiptap/pm/state";
import { HeadingNumbering } from "./HeadingNumbering";

const editors: Editor[] = [];

function makeEditor(html: string): Editor {
  const element = document.createElement("div");
  document.body.appendChild(element);
  const editor = new Editor({
    element,
    extensions: [
      StarterKit.configure({
        heading: { levels: [1, 2, 3, 4, 5, 6] },
        blockquote: false,
        codeBlock: false,
        listItem: false,
        bulletList: false,
        orderedList: false,
        hardBreak: false,
      }),
      HeadingNumbering,
    ],
    content: html,
  });
  editors.push(editor);
  return editor;
}

afterEach(() => {
  for (const editor of editors.splice(0)) {
    const element = editor.options.element as HTMLElement;
    editor.destroy();
    element.remove();
  }
});

function headingInfo(editor: Editor, index = 0) {
  let offset = 0;
  let seen = 0;
  for (let i = 0; i < editor.state.doc.childCount; i += 1) {
    const node = editor.state.doc.child(i);
    if (node.type.name === "heading") {
      if (seen === index) {
        return {
          pos: offset,
          end: offset + node.nodeSize,
          contentEnd: offset + node.nodeSize - 1,
          text: node.textContent,
          level: Number(node.attrs.level),
        };
      }
      seen += 1;
    }
    offset += node.nodeSize;
  }
  return null;
}

function placeCaret(editor: Editor, pos: number) {
  editor.view.dispatch(
    editor.state.tr.setSelection(TextSelection.create(editor.state.doc, pos)),
  );
}

function pressEnter(
  editor: Editor,
  options: { isComposing?: boolean; keyCode?: number; key?: string; shiftKey?: boolean } = {},
) {
  const init: KeyboardEventInit = {
    key: options.key ?? "Enter",
    bubbles: true,
    cancelable: true,
    shiftKey: options.shiftKey ?? false,
  };
  if (options.isComposing) init.isComposing = true;
  const event = new KeyboardEvent("keydown", init);
  if (options.keyCode != null) {
    Object.defineProperty(event, "keyCode", { value: options.keyCode });
  }
  const handled = Boolean(
    editor.view.someProp("handleKeyDown", (handler) =>
      handler(editor.view, event),
    ),
  );
  return { handled, event };
}

function headingTexts(editor: Editor): string[] {
  const texts: string[] = [];
  for (let i = 0; i < editor.state.doc.childCount; i += 1) {
    const node = editor.state.doc.child(i);
    if (node.type.name === "heading") texts.push(node.textContent);
  }
  return texts;
}

describe("HeadingNumbering", () => {
  it("continues a numbered heading at the end with a same-level sibling", () => {
    const editor = makeEditor("<h2>1.1 安装</h2><p>后面</p>");
    const first = headingInfo(editor, 0)!;
    placeCaret(editor, first.contentEnd);

    const { handled, event } = pressEnter(editor);
    expect(handled).toBe(true);
    expect(event.defaultPrevented).toBe(true);
    expect(editor.state.doc.childCount).toBe(3);
    expect(headingTexts(editor)).toEqual(["1.1 安装", "1.2 "]);
    const second = headingInfo(editor, 1)!;
    expect(second.level).toBe(2);
    expect(second.text).toBe("1.2 ");
    // Caret sits after the number and its trailing space.
    expect(editor.state.selection.empty).toBe(true);
    expect(editor.state.selection.from).toBe(second.contentEnd);
    // Original heading is untouched.
    expect(editor.state.doc.child(0).textContent).toBe("1.1 安装");
  });

  it("keeps trailing-dot style, zero padding and deep segments", () => {
    const cases: Array<[string, string, number]> = [
      ["1. 概述", "2. ", 1],
      ["1.2.1 依赖", "1.2.2 ", 3],
      ["1.1.1.1 项", "1.1.1.2 ", 4],
      ["09. 结语", "10. ", 2],
      ["1.1. 安装", "1.2. ", 2],
      ["1.概述", "2. ", 1],
    ];
    for (const [source, expected, level] of cases) {
      const editor = makeEditor(`<h${level}>${source}</h${level}>`);
      const first = headingInfo(editor, 0)!;
      placeCaret(editor, first.contentEnd);
      expect(pressEnter(editor).handled).toBe(true);
      expect(headingTexts(editor)).toEqual([source, expected]);
    }
  });

  it("continues a number-only heading and blocks shift-enter", () => {
    const editor = makeEditor("<h2></h2>");
    placeCaret(editor, headingInfo(editor, 0)!.contentEnd);
    editor.view.dispatch(editor.state.tr.insertText("1. ", 1));
    placeCaret(editor, headingInfo(editor, 0)!.contentEnd);
    expect(pressEnter(editor).handled).toBe(true);
    expect(headingTexts(editor)).toEqual(["1. ", "2. "]);

    const editor2 = makeEditor("<h2>1.1 安装</h2>");
    placeCaret(editor2, headingInfo(editor2, 0)!.contentEnd);
    const shift = pressEnter(editor2, { shiftKey: true });
    expect(shift.handled).toBe(false);
    expect(headingTexts(editor2)).toEqual(["1.1 安装"]);
  });

  it("does not continue in the middle of a heading, unnumbered or empty headings", () => {
    // Middle of a numbered heading: default split happens, no auto-numbering.
    const middle = makeEditor("<h2>1.1 安装</h2>");
    placeCaret(middle, headingInfo(middle, 0)!.pos + 4);
    pressEnter(middle);
    expect(headingTexts(middle).some((text) => text.startsWith("1.2"))).toBe(false);

    const unnumbered = makeEditor("<h2>安装</h2>");
    placeCaret(unnumbered, headingInfo(unnumbered, 0)!.contentEnd);
    pressEnter(unnumbered);
    expect(headingTexts(unnumbered)).toEqual(["安装"]);

    const empty = makeEditor("<h2></h2>");
    placeCaret(empty, headingInfo(empty, 0)!.contentEnd);
    pressEnter(empty);
    expect(headingTexts(empty)).toEqual([""]);

    // Non-collapsed selection never triggers continuation.
    const selected = makeEditor("<h2>1.1 安装</h2>");
    editorSelectRange(selected, 1, 4);
    pressEnter(selected);
    expect(headingTexts(selected).some((text) => text.startsWith("1.2"))).toBe(false);
  });

  it("ignores IME composition events and view.composing", () => {
    const editor = makeEditor("<h2>1.1 安装</h2>");
    placeCaret(editor, headingInfo(editor, 0)!.contentEnd);
    pressEnter(editor, { isComposing: true });
    expect(headingTexts(editor).some((text) => text.startsWith("1.2"))).toBe(false);

    pressEnter(editor, { keyCode: 229 });
    expect(headingTexts(editor).some((text) => text.startsWith("1.2"))).toBe(false);

    const view = editor.view as unknown as { composing: boolean };
    const original = Object.getOwnPropertyDescriptor(view, "composing");
    Object.defineProperty(view, "composing", {
      value: true,
      configurable: true,
    });
    try {
      pressEnter(editor);
      expect(headingTexts(editor).some((text) => text.startsWith("1.2"))).toBe(false);
    } finally {
      if (original) Object.defineProperty(view, "composing", original);
      else delete (view as { composing?: boolean }).composing;
    }
  });

  it("treats the automatic sibling heading as one independent undo step", () => {
    const editor = makeEditor("<h1>1. 概述</h1>");
    const first = headingInfo(editor, 0)!;

    // Simulate the typing right before Enter, then the Enter continuation.
    placeCaret(editor, first.contentEnd);
    editor.commands.insertContent("A");
    expect(headingInfo(editor, 0)!.text).toBe("1. 概述A");
    expect(pressEnter(editor).handled).toBe(true);
    expect(headingTexts(editor)).toEqual(["1. 概述A", "2. "]);
    expect(editor.state.doc.childCount).toBe(2);

    // One undo removes only the automatic sibling heading.
    expect(editor.commands.undo()).toBe(true);
    expect(editor.state.doc.childCount).toBe(1);
    expect(headingTexts(editor)).toEqual(["1. 概述A"]);

    // A second undo returns to the text before typing.
    expect(editor.commands.undo()).toBe(true);
    expect(headingTexts(editor)).toEqual(["1. 概述"]);
  });
});

function editorSelectRange(editor: Editor, from: number, to: number) {
  editor.view.dispatch(
    editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from, to)),
  );
}
