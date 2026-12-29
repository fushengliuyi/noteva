// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import Highlight from "@tiptap/extension-highlight";
import { TextSelection } from "@tiptap/pm/state";
import {
  MultiCursor,
  getMultiCursorState,
  hasMultiCursorExtras,
  resetMultiCursorToastThrottleForTests,
  setMultiCursorRanges,
} from "../extensions/MultiCursor";
import type { EditorInstance } from "./helpers";
import { FloatingToolbar } from "./FloatingToolbar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let editor: Editor | null = null;

afterEach(async () => {
  if (root) {
    const current = root;
    await act(async () => current.unmount());
    root = null;
  }
  container?.remove();
  container = null;
  if (editor) {
    const element = editor.options.element as HTMLElement;
    editor.destroy();
    element.remove();
    editor = null;
  }
  document.body.innerHTML = "";
  resetMultiCursorToastThrottleForTests();
});

function positionsOf(ed: Editor, needle: string) {
  const hits: Array<{ from: number; to: number }> = [];
  ed.state.doc.descendants((node, pos) => {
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

function select(ed: Editor, from: number, to = from) {
  ed.view.dispatch(
    ed.state.tr.setSelection(TextSelection.create(ed.state.doc, from, to)),
  );
}

function makeEditor(content = "<p>alpha alpha</p>") {
  const element = document.createElement("div");
  document.body.appendChild(element);
  editor = new Editor({
    element,
    extensions: [
      StarterKit,
      Highlight,
      MultiCursor.configure({ editorId: "toolbar-test" }),
    ],
    content,
  });
  return editor;
}

function renderToolbar(
  ed: Editor,
  overrides: Partial<Parameters<typeof FloatingToolbar>[0]> = {},
) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const props: Parameters<typeof FloatingToolbar>[0] = {
    editor: ed as unknown as EditorInstance,
    readOnly: false,
    bubbleState: { visible: true, top: 30, center: 120 },
    bubbleLeft: 60,
    toolbarRef: { current: null },
    linkInputOpen: false,
    linkUrl: "",
    setLinkUrl: vi.fn(),
    applyLink: vi.fn(),
    closeLinkPopover: vi.fn(),
    openLinkPopover: vi.fn(),
    applyBubbleBlock: vi.fn(),
    clearFormatting: vi.fn(),
    painterMode: "off",
    onPainterClick: vi.fn(),
    ...overrides,
  };
  act(() => root!.render(createElement(FloatingToolbar, props)));
  return props;
}

function clickButton(title: string) {
  const button = document.querySelector<HTMLButtonElement>(
    `button[title="${title}"]`,
  );
  if (!button) throw new Error(`button not found: ${title}`);
  act(() => button.click());
  return button;
}

describe("FloatingToolbar multi-cursor wiring", () => {
  it("applies every inline format button across all non-empty ranges in one transaction", () => {
    const ed = makeEditor("<p>alpha alpha</p>");
    renderToolbar(ed);
    const [first, second] = positionsOf(ed, "alpha");
    const cases: Array<[string, string]> = [
      ["加粗", "bold"],
      ["斜体", "italic"],
      ["删除线", "strike"],
      ["文本高亮", "highlight"],
      ["行内代码", "code"],
    ];
    for (const [title, mark] of cases) {
      select(ed, first.from, first.to);
      act(() => setMultiCursorRanges(ed.view, [second]));
      const updates = vi.fn();
      const listener = () => updates();
      ed.on("update", listener);
      clickButton(title);
      ed.off("update", listener);
      expect(updates, title).toHaveBeenCalledTimes(1);
      const markType = ed.schema.marks[mark];
      expect(ed.state.doc.rangeHasMark(first.from, first.to, markType), title).toBe(true);
      expect(ed.state.doc.rangeHasMark(second.from, second.to, markType), title).toBe(true);
    }
  });

  it("collapses extras before opening the link popover and before the comment action", () => {
    const ed = makeEditor("<p>alpha alpha</p>");
    const [first, second] = positionsOf(ed, "alpha");
    const props = renderToolbar(ed, {
      commentMode: "add",
      onCommentAction: vi.fn(),
    });
    select(ed, first.from, first.to);
    act(() => setMultiCursorRanges(ed.view, [second]));
    expect(hasMultiCursorExtras(ed.view)).toBe(true);
    clickButton("插入或编辑超链接");
    expect(getMultiCursorState(ed.state).extras).toEqual([]);
    expect(props.openLinkPopover).toHaveBeenCalledTimes(1);

    // Comment button lives in the rendered toolbar with commentMode "add".
    const commentBtn = document.querySelector<HTMLButtonElement>(
      ".comment-toolbar-btn",
    );
    expect(commentBtn).not.toBeNull();
    select(ed, first.from, first.to);
    act(() => setMultiCursorRanges(ed.view, [second]));
    expect(hasMultiCursorExtras(ed.view)).toBe(true);
    act(() => commentBtn!.click());
    expect(getMultiCursorState(ed.state).extras).toEqual([]);
    expect(props.onCommentAction).toHaveBeenCalledTimes(1);
  });

  it("routes the blockquote toolbar button through the applyBubbleBlock callback", () => {
    const ed = makeEditor("<p>alpha alpha</p>");
    const props = renderToolbar(ed);
    clickButton("引用");
    expect(props.applyBubbleBlock).toHaveBeenCalledWith("quote");
  });
});
