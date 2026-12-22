// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { NodeSelection } from "@tiptap/pm/state";
import { Slice, type Node as PMNode } from "@tiptap/pm/model";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { setOutlinePanelVisible } from "../core/outline";
import { resetHtmlBlockSession } from "../core/htmlBlock";
import { FLUSH_EDITORS_EVENT } from "../hooks/useAutoSave";
import { MarkdownEditor } from "./MarkdownEditor";
import { createSlashCommands } from "./markdown/slashCommands";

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

async function settle(ms = 0) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

interface DevEditor {
  state: {
    doc: PMNode;
    selection: { from: number; to: number };
    tr: {
      setSelection: (selection: unknown) => unknown;
    };
  };
  view: {
    dispatch: (tr: unknown) => void;
    dom: HTMLElement;
    someProp: (
      prop: string,
      f: (prop: unknown) => unknown,
    ) => unknown;
  };
  chain: () => {
    focus: () => {
      setTextSelection: (pos: number) => { run: () => boolean };
      insertContent: (content: unknown) => { run: () => boolean };
    };
  };
  commands: {
    setTextSelection: (pos: number) => boolean;
  };
}

function getEditor(): DevEditor {
  const editor = (
    window as unknown as { __notevaEditor?: DevEditor }
  ).__notevaEditor;
  if (!editor) throw new Error("editor dev hook not exposed");
  return editor;
}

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
  resetHtmlBlockSession();
  vi.restoreAllMocks();
  setOutlinePanelVisible(false);
});

async function mount(initialContent: string, onChange = vi.fn()) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      createElement(MarkdownEditor, {
        docKey: `left::html-block::v0::rich::${Math.random()}`,
        initialContent,
        onChange,
      }),
    );
  });
  await settle(30);
  return onChange;
}

function pasteEvent(
  plain: string,
  options: { html?: string; types?: string[] } = {},
) {
  const html = options.html ?? "";
  const types =
    options.types ?? (html ? ["text/plain", "text/html"] : ["text/plain"]);
  return {
    preventDefault: vi.fn(),
    clipboardData: {
      types,
      getData: (type: string) => {
        if (type === "text/plain") return plain;
        if (type === "text/html") return html;
        return "";
      },
      items: [],
      files: [],
    },
  };
}

function dispatchPaste(editor: DevEditor, event: unknown): boolean {
  const result = editor.view.someProp("handlePaste", (handler) =>
    (handler as (view: unknown, ev: unknown, slice: unknown) => boolean)(
      editor.view,
      event,
      Slice.empty,
    ),
  );
  return Boolean(result);
}

interface JsonNode {
  type?: string;
  attrs?: Record<string, unknown>;
}

function topLevelNodes(editor: DevEditor): JsonNode[] {
  const json = editor.state.doc.toJSON() as { content?: JsonNode[] };
  return json.content ?? [];
}

function blockNodes(editor: DevEditor) {
  return topLevelNodes(editor).filter((n) => n.type === "rawHtmlBlock");
}

describe("HTML block inside MarkdownEditor", () => {
  const fullHtml =
    '<!doctype html><html><head><title>T</title></head><body><h1>Hi</h1><p>Body</p></body></html>';

  it("renders a full HTML document as a preview block and switches views without emitting changes", async () => {
    const onChange = await mount(`${fullHtml}\n\n正文`);
    const block = container!.querySelector(
      ".noteva-html-block",
    ) as HTMLElement | null;
    expect(block).not.toBeNull();
    expect(block!.getAttribute("data-html-view")).toBe("preview");
    const frame = block!.querySelector(
      ".noteva-html-block-frame",
    ) as HTMLIFrameElement;
    expect(frame.getAttribute("sandbox")).toBe("");
    expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(frame.getAttribute("srcdoc")).toContain("Content-Security-Policy");
    expect(frame.getAttribute("srcdoc")).not.toContain("<script");

    const editor = getEditor();
    const before = JSON.stringify(editor.state.doc.toJSON());
    act(() => {
      editor.view.dispatch(
        editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, 0)),
      );
    });
    await settle(20);
    const bar = document.body.querySelector(".html-block-bar") as HTMLElement;
    expect(bar).not.toBeNull();
    const labels = Array.from(bar.querySelectorAll("button")).map(
      (b) => b.textContent,
    );
    expect(labels).toEqual(["链接", "卡片", "预览", "源码"]);

    const click = (label: string) => {
      const button = Array.from(bar.querySelectorAll("button")).find(
        (b) => b.textContent === label,
      ) as HTMLButtonElement;
      act(() => {
        button.click();
      });
    };

    click("链接");
    await settle(10);
    expect(block!.getAttribute("data-html-view")).toBe("link");
    expect(block!.querySelector(".noteva-html-block-link")).not.toBeNull();

    click("卡片");
    await settle(10);
    expect(block!.getAttribute("data-html-view")).toBe("card");
    expect(block!.querySelector(".noteva-html-block-card")).not.toBeNull();

    click("源码");
    await settle(10);
    expect(block!.getAttribute("data-html-view")).toBe("source");
    const input = block!.querySelector(
      ".noteva-html-block-source-input",
    ) as HTMLTextAreaElement;
    expect(input.value).toBe(fullHtml);

    click("预览");
    await settle(10);
    expect(block!.getAttribute("data-html-view")).toBe("preview");
    expect(onChange).not.toHaveBeenCalled();
    expect(JSON.stringify(editor.state.doc.toJSON())).toBe(before);
  });

  it("inserts an empty HTML block from the slash command and does not persist it", async () => {
    const onChange = await mount("正文");
    const editor = getEditor();
    act(() => {
      editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    });
    const slashQuery = { current: "" };
    const setState = vi.fn();
    const items = createSlashCommands(
      editor as unknown as Parameters<typeof createSlashCommands>[0],
      slashQuery,
      setState as unknown as Parameters<typeof createSlashCommands>[2],
    );
    const htmlItem = items.find((item) => item.id === "html");
    expect(htmlItem).toBeDefined();
    expect(htmlItem!.label).toBe("HTML 块");
    expect(htmlItem!.keywords).toContain("html");
    expect(htmlItem!.keywords).toContain("网页");

    act(() => {
      htmlItem!.run();
    });
    await settle(20);
    const block = container!.querySelector(".noteva-html-block") as HTMLElement;
    expect(block).not.toBeNull();
    expect(block.classList.contains("is-empty")).toBe(true);
    expect(block.textContent).toContain("空 HTML 块");

    act(() => {
      window.dispatchEvent(new Event(FLUSH_EDITORS_EVENT));
    });
    expect(onChange).toHaveBeenCalledTimes(1);
    const emitted = String(onChange.mock.calls[0][0]);
    expect(emitted).not.toContain("<!");
    expect(emitted).not.toContain("noteva-html-block");
    expect(emitted.trim()).toBe("正文");
  });

  it("turns a plain-text HTML paste into an HTML block and keeps it verbatim", async () => {
    const onChange = await mount("正文");
    const editor = getEditor();
    act(() => {
      editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    });
    const snippet = '<section class="note"><h2>卡片</h2><p>内容</p></section>';
    const event = pasteEvent(snippet);
    let handled = false;
    act(() => {
      handled = dispatchPaste(editor, event);
    });
    await settle(20);
    expect(handled).toBe(true);
    expect(event.preventDefault).toHaveBeenCalled();
    expect(editor.state.doc.textContent).toContain("正文");
    const blocks = blockNodes(editor);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].attrs?.source).toBe(snippet);
    const block = container!.querySelector(".noteva-html-block") as HTMLElement;
    expect(block).not.toBeNull();
    expect(block.getAttribute("data-html-view")).toBe("preview");
    expect(block.querySelector(".noteva-html-block-frame")).not.toBeNull();

    act(() => {
      window.dispatchEvent(new Event(FLUSH_EDITORS_EVENT));
    });
    const emitted = String(onChange.mock.calls[0][0]);
    expect(emitted).toContain(snippet);
  });

  it("fills a selected empty HTML block instead of inserting a second one", async () => {
    await mount("正文");
    const editor = getEditor();
    act(() => {
      editor.chain()
        .focus()
        .insertContent({
          type: "rawHtmlBlock",
          attrs: { source: "", kind: "fallback" },
        })
        .run();
    });
    await settle(20);
    let pos = -1;
    editor.state.doc.descendants((node, p) => {
      if (node.type.name === "rawHtmlBlock") pos = p;
    });
    expect(pos).toBeGreaterThanOrEqual(0);
    act(() => {
      editor.view.dispatch(
        editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, pos)),
      );
    });
    await settle(10);
    const snippet = "<div><strong>填充</strong></div>";
    const event = pasteEvent(snippet);
    let handled = false;
    act(() => {
      handled = dispatchPaste(editor, event);
    });
    await settle(20);
    expect(handled).toBe(true);
    const blocks = blockNodes(editor);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].attrs?.source).toBe(snippet);
  });

  it("leaves rich clipboard HTML, Markdown and Ctrl+Shift+V pastes on their original paths", async () => {
    await mount("正文");
    const editor = getEditor();

    // Rich text/html wins over the plain-text HTML branch.
    act(() => {
      editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    });
    const rich = pasteEvent("hello world", {
      html: "<p>hello <strong>world</strong></p>",
    });
    let handled = false;
    act(() => {
      handled = dispatchPaste(editor, rich);
    });
    await settle(20);
    expect(handled).toBe(true);
    expect(blockNodes(editor)).toHaveLength(0);
    expect(editor.state.doc.textContent).toContain("hello world");

    // Plain Markdown keeps its own branch.
    act(() => {
      editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    });
    const markdown = pasteEvent("# 标题\n\n段落");
    act(() => {
      handled = dispatchPaste(editor, markdown);
    });
    await settle(20);
    expect(handled).toBe(true);
    expect(blockNodes(editor)).toHaveLength(0);
    expect(topLevelNodes(editor).some((n) => n.type === "heading")).toBe(true);

    // Ctrl+Shift+V plain-text escape hatch bypasses HTML-block recognition.
    act(() => {
      editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    });
    const keyEvent = {
      key: "v",
      code: "KeyV",
      ctrlKey: true,
      metaKey: false,
      shiftKey: true,
      altKey: false,
      isComposing: false,
      keyCode: 86,
      preventDefault: vi.fn(),
    };
    act(() => {
      editor.view.someProp("handleKeyDown", (handler) =>
        (handler as (view: unknown, ev: unknown) => boolean)(
          editor.view,
          keyEvent,
        ),
      );
    });
    const plainHtml = pasteEvent("<div><em>原样</em></div>");
    act(() => {
      handled = dispatchPaste(editor, plainHtml);
    });
    await settle(20);
    expect(handled).toBe(false);
    expect(plainHtml.preventDefault).not.toHaveBeenCalled();
    expect(blockNodes(editor)).toHaveLength(0);
  });

  it("does not recognise plain-text HTML inside a code block", async () => {
    await mount("正文\n\n```\ncode\n```");
    const editor = getEditor();
    let codePos = -1;
    editor.state.doc.descendants((node, p) => {
      if (node.type.name === "codeBlock" && codePos < 0) codePos = p;
    });
    expect(codePos).toBeGreaterThanOrEqual(0);
    act(() => {
      editor.commands.setTextSelection(codePos + 3);
    });
    const event = pasteEvent("<div><span>不应成为块</span></div>");
    let handled = false;
    act(() => {
      handled = dispatchPaste(editor, event);
    });
    await settle(20);
    expect(handled).toBe(false);
    expect(blockNodes(editor)).toHaveLength(0);
  });

  it("does not recognise plain-text HTML inside an inline code mark", async () => {
    await mount("正文 `inline`");
    const editor = getEditor();
    let inlinePos = -1;
    editor.state.doc.descendants((node, p) => {
      if (
        node.type.name === "text" &&
        node.marks?.some((m) => m.type.name === "code") &&
        inlinePos < 0
      ) {
        inlinePos = p;
      }
    });
    expect(inlinePos).toBeGreaterThanOrEqual(0);
    act(() => {
      editor.commands.setTextSelection(inlinePos + 2);
    });
    const event = pasteEvent("<div><span>不应成为块</span></div>");
    let handled = false;
    act(() => {
      handled = dispatchPaste(editor, event);
    });
    await settle(20);
    expect(handled).toBe(false);
    expect(blockNodes(editor)).toHaveLength(0);
  });
});
