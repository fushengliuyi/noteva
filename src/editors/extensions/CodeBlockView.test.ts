// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error Vitest runs on Node; this repo has no @types/node dependency.
import { readFileSync } from "node:fs";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import {
  DEFAULT_EDITOR_PREFS,
  type EditorPrefs,
  type EditorPrefsSource,
} from "../../core/editorPrefs";
import { NotevaCodeBlock } from "./CodeBlockView";
import { mdLowlight } from "./lowlight";

const OriginalMutationObserver = globalThis.MutationObserver;
const observed: Array<{ target: Node; options?: MutationObserverInit }> = [];
const instances: Array<{ disconnected: boolean }> = [];

class CapturingMutationObserver extends OriginalMutationObserver {
  private record = { disconnected: false };

  constructor(callback: MutationCallback) {
    super(callback);
    instances.push(this.record);
  }

  observe(target: Node, options?: MutationObserverInit): void {
    observed.push({ target, options });
    super.observe(target, options);
  }

  disconnect(): void {
    this.record.disconnected = true;
    super.disconnect();
  }
}

const editors: Editor[] = [];

afterEach(() => {
  for (const editor of editors.splice(0)) {
    const element = editor.options.element as HTMLElement;
    editor.destroy();
    element.remove();
  }
  observed.length = 0;
  instances.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (navigator as unknown as { clipboard?: unknown }).clipboard;
});

describe("NotevaCodeBlock theme observer (AC-50)", () => {
  it("watches data-theme and data-color-scheme on documentElement and disconnects on destroy", () => {
    vi.stubGlobal("MutationObserver", CapturingMutationObserver);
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
        NotevaCodeBlock.configure({
          lowlight: mdLowlight,
          defaultLanguage: null,
        }),
      ],
      content: {
        type: "doc",
        content: [
          {
            type: "codeBlock",
            attrs: { language: "javascript" },
            content: [{ type: "text", text: "const a = 1;" }],
          },
        ],
      },
    });
    editors.push(editor);

    const themeCalls = observed.filter((entry) =>
      entry.options?.attributeFilter?.includes("data-theme"),
    );
    expect(themeCalls).toHaveLength(1);
    expect(themeCalls[0].target).toBe(document.documentElement);
    expect(themeCalls[0].options).toEqual({
      attributes: true,
      attributeFilter: ["data-theme", "data-color-scheme"],
    });
    // The node view observer must not watch only the legacy data-theme attr.
    expect(
      observed.some(
        (entry) =>
          entry.options?.attributeFilter?.length === 1 &&
          entry.options.attributeFilter[0] === "data-theme",
      ),
    ).toBe(false);
    expect(instances.length).toBeGreaterThan(0);
    expect(instances.at(-1)?.disconnected).toBe(false);

    editor.destroy();
    editors.splice(editors.indexOf(editor), 1);
    expect(instances.at(-1)?.disconnected).toBe(true);
  });
});

function makePrefsSource(initial: Partial<EditorPrefs> = {}) {
  let current: EditorPrefs = { ...DEFAULT_EDITOR_PREFS, ...initial };
  const listeners = new Set<(prefs: EditorPrefs) => void>();
  const unsubscribeSpy = vi.fn();
  const source: EditorPrefsSource = {
    getSnapshot: () => current,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        unsubscribeSpy(listener);
      };
    },
  };
  return {
    source,
    listeners,
    unsubscribeSpy,
    emit(patch: Partial<EditorPrefs>) {
      current = { ...current, ...patch };
      for (const listener of Array.from(listeners)) listener(current);
    },
  };
}

function makeCodeEditor(
  content: string | Record<string, unknown>,
  prefsSource?: EditorPrefsSource,
): Editor {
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
      NotevaCodeBlock.configure({
        lowlight: mdLowlight,
        defaultLanguage: null,
        ...(prefsSource ? { editorPrefs: prefsSource } : {}),
      }),
    ],
    content,
  });
  editors.push(editor);
  return editor;
}

function codeBlock(
  text: string,
  language: string | null = "javascript",
): Record<string, unknown> {
  return {
    type: "doc",
    content: [
      {
        type: "codeBlock",
        attrs: { language },
        content: text.length > 0 ? [{ type: "text", text }] : [],
      },
    ],
  };
}

function settle(ms = 40): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function gutterSpans(editor: Editor): HTMLElement[] {
  return Array.from(
    editor.view.dom.querySelectorAll<HTMLElement>(".noteva-codeblock-ln"),
  );
}

function destroyEditor(editor: Editor): void {
  const index = editors.indexOf(editor);
  if (index >= 0) editors.splice(index, 1);
  const element = editor.options.element as HTMLElement;
  editor.destroy();
  element.remove();
}

describe("NotevaCodeBlock line numbers, wrap and language labels (#35)", () => {
  it("builds header/body/preview with a dormant gutter by default", () => {
    const editor = makeCodeEditor(codeBlock("const a = 1;\nconst b = 2;"));
    const wrapper = editor.view.dom.querySelector<HTMLElement>(
      ".noteva-codeblock",
    )!;
    expect(Array.from(wrapper.children).map((child) => child.className)).toEqual(
      ["noteva-codeblock-header", "noteva-codeblock-body", "noteva-mermaid-preview"],
    );
    const body = wrapper.querySelector<HTMLElement>(".noteva-codeblock-body")!;
    expect(Array.from(body.children).map((child) => child.tagName)).toEqual([
      "DIV",
      "PRE",
    ]);
    const gutter = wrapper.querySelector<HTMLElement>(".noteva-codeblock-gutter")!;
    expect(gutter.getAttribute("contenteditable")).toBe("false");
    expect(gutter.getAttribute("aria-hidden")).toBe("true");
    expect(gutter.childElementCount).toBe(0);
    expect(gutter.textContent).toBe("");
    expect(wrapper.classList.contains("has-line-numbers")).toBe(false);
    expect(wrapper.classList.contains("is-wrap")).toBe(false);
    for (const node of [
      wrapper,
      wrapper.querySelector("pre")!,
      wrapper.querySelector("code")!,
      gutter,
    ]) {
      expect(node.getAttribute("spellcheck")).toBe("false");
    }
  });

  it("creates one empty text-free span per logical line when enabled", () => {
    const prefs = makePrefsSource({ codeBlockLineNumbers: true });
    const editor = makeCodeEditor(codeBlock("a\nb\nc"), prefs.source);
    const wrapper = editor.view.dom.querySelector<HTMLElement>(".noteva-codeblock")!;
    expect(wrapper.classList.contains("has-line-numbers")).toBe(true);
    const spans = gutterSpans(editor);
    expect(spans.map((span) => span.dataset.lineno)).toEqual(["1", "2", "3"]);
    expect(spans.every((span) => span.className === "noteva-codeblock-ln")).toBe(true);
    expect(spans.every((span) => span.textContent === "")).toBe(true);
    expect(
      wrapper.querySelector(".noteva-codeblock-gutter")!.textContent,
    ).toBe("");
  });

  it("renders a single line number for an empty code block", () => {
    const prefs = makePrefsSource({ codeBlockLineNumbers: true });
    const editor = makeCodeEditor(codeBlock(""), prefs.source);
    const spans = gutterSpans(editor);
    expect(spans).toHaveLength(1);
    expect(spans[0].dataset.lineno).toBe("1");
  });

  it("toggles classes and gutter contents live from the preference source", () => {
    const prefs = makePrefsSource();
    const editor = makeCodeEditor(codeBlock("x\ny"), prefs.source);
    const wrapper = editor.view.dom.querySelector<HTMLElement>(".noteva-codeblock")!;
    expect(gutterSpans(editor)).toHaveLength(0);

    prefs.emit({ codeBlockLineNumbers: true });
    expect(wrapper.classList.contains("has-line-numbers")).toBe(true);
    expect(gutterSpans(editor)).toHaveLength(2);

    prefs.emit({ codeBlockWrap: true });
    expect(wrapper.classList.contains("is-wrap")).toBe(true);

    prefs.emit({ codeBlockLineNumbers: false });
    expect(wrapper.classList.contains("has-line-numbers")).toBe(false);
    expect(gutterSpans(editor)).toHaveLength(0);
    expect(
      wrapper.querySelector(".noteva-codeblock-gutter")!.childElementCount,
    ).toBe(0);

    destroyEditor(editor);
    expect(prefs.unsubscribeSpy).toHaveBeenCalledTimes(1);
  });

  it("keeps spans when the line count is unchanged and rebuilds when it grows", async () => {
    const prefs = makePrefsSource({ codeBlockLineNumbers: true });
    const editor = makeCodeEditor(codeBlock("a"), prefs.source);
    const first = gutterSpans(editor);
    expect(first).toHaveLength(1);
    const firstSpan = first[0];

    // Insert "b" at the end of the code block (doc position 2).
    editor.view.dispatch(editor.state.tr.insertText("b", 2));
    await settle();
    const sameCount = gutterSpans(editor);
    expect(sameCount).toHaveLength(1);
    expect(sameCount[0]).toBe(firstSpan);

    editor.view.dispatch(editor.state.tr.insertText("\nc", 3));
    await settle();
    const grown = gutterSpans(editor);
    expect(grown).toHaveLength(2);
    expect(grown.map((span) => span.dataset.lineno)).toEqual(["1", "2"]);
    expect(editor.state.doc.textContent).toBe("ab\nc");
  });

  it("shows plain-text aliases and unknown languages honestly in the selector", () => {
    const textEditor = makeCodeEditor(codeBlock("hello", "text"));
    const textSelect = textEditor.view.dom.querySelector<HTMLSelectElement>(
      ".noteva-codeblock-lang",
    )!;
    const textOption = Array.from(textSelect.options).find(
      (option) => option.value === "text",
    );
    expect(textOption?.textContent).toBe("纯文本");
    expect(textSelect.value).toBe("text");
    const textWrapper = textEditor.view.dom.querySelector<HTMLElement>(
      ".noteva-codeblock",
    )!;
    expect(textWrapper.dataset.language).toBe("text");
    expect(textWrapper.querySelector("code")!.className).toBe(
      "hljs language-text",
    );

    const rustEditor = makeCodeEditor(codeBlock("fn main() {}", "rust"));
    const rustSelect = rustEditor.view.dom.querySelector<HTMLSelectElement>(
      ".noteva-codeblock-lang",
    )!;
    const rustOption = Array.from(rustSelect.options).find(
      (option) => option.value === "rust",
    );
    expect(rustOption?.textContent).toBe("rust");
    expect(rustSelect.value).toBe("rust");

    const sqlEditor = makeCodeEditor(codeBlock("select 1", "sql"));
    const sqlOptions = Array.from(
      sqlEditor.view.dom.querySelectorAll<HTMLOptionElement>(
        ".noteva-codeblock-lang option",
      ),
    ).filter((option) => option.value === "sql");
    expect(sqlOptions).toHaveLength(1);
    expect(sqlOptions[0].textContent).toBe("SQL");
  });

  it("copies only the source text without line numbers", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const prefs = makePrefsSource({ codeBlockLineNumbers: true });
    const editor = makeCodeEditor(
      codeBlock("const a = 1;\nconst b = 2;"),
      prefs.source,
    );
    const copy = editor.view.dom.querySelector<HTMLButtonElement>(
      ".noteva-codeblock-copy",
    )!;
    copy.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith("const a = 1;\nconst b = 2;");
    expect(copy.textContent).toBe("已复制");
  });

  it("measures wrapped line heights when layout rects are available", () => {
    const original = Object.getOwnPropertyDescriptor(
      Range.prototype,
      "getClientRects",
    );
    const rect = (top: number, bottom: number) =>
      ({
        x: 0,
        y: top,
        top,
        bottom,
        left: 0,
        right: 10,
        width: 10,
        height: bottom - top,
        toJSON: () => ({}),
      }) as DOMRect;
    Object.defineProperty(Range.prototype, "getClientRects", {
      configurable: true,
      writable: true,
      value: () => [rect(0, 40)],
    });
    try {
      const wrapped = makePrefsSource({
        codeBlockLineNumbers: true,
        codeBlockWrap: true,
      });
      const editor = makeCodeEditor(codeBlock("a\n\nb"), wrapped.source);
      const pre = editor.view.dom.querySelector<HTMLPreElement>(
        ".noteva-codeblock pre",
      )!;
      pre.getClientRects = () =>
        [rect(0, 80)] as unknown as DOMRectList;
      // Re-measure after giving the pre a non-zero layout box.
      wrapped.emit({ codeBlockWrap: true });
      const spans = gutterSpans(editor);
      expect(spans.map((span) => span.style.height)).toEqual([
        "40px",
        "20px",
        "40px",
      ]);
      destroyEditor(editor);
    } finally {
      if (original) {
        Object.defineProperty(Range.prototype, "getClientRects", original);
      } else {
        delete (Range.prototype as unknown as { getClientRects?: unknown })
          .getClientRects;
      }
    }

    const unwrapped = makePrefsSource({ codeBlockLineNumbers: true });
    const plain = makeCodeEditor(codeBlock("a\n\nb"), unwrapped.source);
    expect(gutterSpans(plain).every((span) => span.style.height === "")).toBe(
      true,
    );
  });

  it("tracks full line-box height per wrapped row and clears inline heights when wrap turns off", () => {
    const original = Object.getOwnPropertyDescriptor(
      Range.prototype,
      "getClientRects",
    );
    const lineHeight = 29.12;
    const rect = (top: number, bottom: number) =>
      ({
        x: 0,
        y: top,
        top,
        bottom,
        left: 0,
        right: 10,
        width: 10,
        height: bottom - top,
        toJSON: () => ({}),
      }) as DOMRect;
    const single = [rect(0, 15.5)];
    const wrapped = Array.from({ length: 5 }, (_, index) =>
      rect(index * lineHeight, index * lineHeight + 15.5),
    );
    Object.defineProperty(Range.prototype, "getClientRects", {
      configurable: true,
      writable: true,
      value(this: Range) {
        const text = this.toString();
        return text.length > 20 ? wrapped : single;
      },
    });
    try {
      const prefs = makePrefsSource({
        codeBlockLineNumbers: true,
        codeBlockWrap: true,
      });
      const editor = makeCodeEditor(
        codeBlock(`short\n${"x".repeat(400)}\nend`),
        prefs.source,
      );
      const pre = editor.view.dom.querySelector<HTMLPreElement>(
        ".noteva-codeblock pre",
      )!;
      pre.style.lineHeight = `${lineHeight}px`;
      pre.getClientRects = () =>
        [rect(0, 200)] as unknown as DOMRectList;
      // Re-measure after giving the pre a layout box and computed line height.
      prefs.emit({ codeBlockWrap: true });

      const spans = gutterSpans(editor);
      expect(spans.map((span) => span.style.height)).toEqual([
        "29.12px",
        "145.6px",
        "29.12px",
      ]);

      prefs.emit({ codeBlockWrap: false });
      expect(
        editor.view.dom
          .querySelector<HTMLElement>(".noteva-codeblock")!
          .classList.contains("is-wrap"),
      ).toBe(false);
      expect(gutterSpans(editor).map((span) => span.style.height)).toEqual([
        "",
        "",
        "",
      ]);

      prefs.emit({ codeBlockWrap: true });
      expect(spans.map((span) => span.style.height)).toEqual([
        "29.12px",
        "145.6px",
        "29.12px",
      ]);
      destroyEditor(editor);
    } finally {
      if (original) {
        Object.defineProperty(Range.prototype, "getClientRects", original);
      } else {
        delete (Range.prototype as unknown as { getClientRects?: unknown })
          .getClientRects;
      }
    }
  });

  it("observes the pre element with ResizeObserver when available", () => {
    let observedTarget: Element | null = null;
    let disconnected = false;
    class FakeResizeObserver {
      constructor(_callback: ResizeObserverCallback) {}
      observe(target: Element) {
        observedTarget = target;
      }
      unobserve() {}
      disconnect() {
        disconnected = true;
      }
    }
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
    const prefs = makePrefsSource({
      codeBlockLineNumbers: true,
      codeBlockWrap: true,
    });
    const editor = makeCodeEditor(codeBlock("a\nb"), prefs.source);
    const pre = editor.view.dom.querySelector(".noteva-codeblock pre");
    expect(observedTarget).toBe(pre);
    destroyEditor(editor);
    expect(disconnected).toBe(true);
  });
});

describe("quiet writing stylesheets (#35)", () => {
  const editorCss: string = readFileSync("src/styles/editor.css", "utf8");
  const printCss: string = readFileSync("src/styles/print.css", "utf8");

  it("hides the gutter by default, shows it with line numbers and hides it in mermaid preview", () => {
    expect(editorCss).toMatch(
      /\.noteva-codeblock-gutter\s*\{[^}]*display:\s*none/,
    );
    expect(editorCss).toMatch(
      /\.noteva-codeblock\.has-line-numbers\s+\.noteva-codeblock-gutter\s*\{[^}]*display:\s*block/,
    );
    expect(editorCss).toMatch(
      /\.noteva-codeblock\.is-mermaid-preview\s+\.noteva-codeblock-gutter\s*\{[^}]*display:\s*none/,
    );
    expect(editorCss).toMatch(
      /\.noteva-codeblock-ln::before\s*\{[^}]*content:\s*attr\(data-lineno\)/,
    );
    const lineNumber = editorCss.match(/\.noteva-codeblock-ln\s*\{([^}]*)\}/);
    expect(lineNumber).not.toBeNull();
    expect(lineNumber![1]).toMatch(
      /height:\s*calc\(16px\s*\*\s*var\(--editor-font-scale,\s*1\)\s*\*\s*1\.82\)/,
    );
  });

  it("wraps long lines only when is-wrap is set", () => {
    const base = editorCss.match(
      /\.noteva-prose\s+\.noteva-codeblock\s+pre\s*\{([^}]*)\}/,
    );
    expect(base).not.toBeNull();
    expect(base![1]).toMatch(/white-space:\s*pre\s*;/);
    expect(base![1]).toMatch(/overflow-wrap:\s*normal\s*;/);
    expect(base![1]).toMatch(/overflow-x:\s*auto\s*;/);

    const wrap = editorCss.match(
      /\.noteva-prose\s+\.noteva-codeblock\.is-wrap\s+pre\s*\{([^}]*)\}/,
    );
    expect(wrap).not.toBeNull();
    expect(wrap![1]).toMatch(/white-space:\s*pre-wrap\s*;/);
    expect(wrap![1]).toMatch(/overflow-wrap:\s*anywhere\s*;/);
    expect(wrap![1]).toMatch(/overflow-x:\s*hidden\s*;/);
    expect(printCss).toMatch(/\.noteva-codeblock-gutter/);
  });
});
