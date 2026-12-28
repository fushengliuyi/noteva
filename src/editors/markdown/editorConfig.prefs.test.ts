// @vitest-environment jsdom
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Editor, getSchema } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import type { Node as PMNode } from "@tiptap/pm/model";
import {
  DEFAULT_EDITOR_PREFS,
  type EditorPrefs,
  type EditorPrefsSource,
} from "../../core/editorPrefs";
import { EditorPrefsStore } from "../../core/editorPrefsStore";
import { tiptapJsonToMarkdown } from "../../core/markdownCodec";
import {
  getVimStatusSnapshot,
  resetVimStatusStoreForTests,
} from "../../core/vimStatusStore";
import {
  buildEditorConfig,
  type EditorConfigContext,
} from "./editorConfig";
import {
  beginKeyRecording,
  endKeyRecording,
  resetKeyRecordingForTests,
} from "../../core/keyRecording";
import type { EditorInstance } from "./helpers";

const schema = getSchema([
  StarterKit.configure({ blockquote: false, hardBreak: false }),
]);

function ref<T>(value: T) {
  return { current: value };
}

function makePrefsSource(initial: Partial<EditorPrefs> = {}) {
  let current: EditorPrefs = { ...DEFAULT_EDITOR_PREFS, ...initial };
  return {
    source: {
      getSnapshot: () => current,
      subscribe: () => () => {},
    } satisfies EditorPrefsSource,
    set(patch: Partial<EditorPrefs>) {
      current = { ...current, ...patch };
    },
  };
}

function makeContext(options: {
  body?: string;
  prefs?: EditorPrefsSource;
} = {}) {
  const chain: Record<string, ReturnType<typeof vi.fn>> = {};
  for (const method of [
    "focus",
    "toggleHeading",
    "setParagraph",
    "toggleCodeBlock",
    "toggleBlockquote",
    "toggleStrike",
    "toggleHighlight",
  ]) {
    chain[method] = vi.fn(() => chain);
  }
  chain.run = vi.fn(() => true);
  const editorRef = ref({
    chain: () => chain,
    commands: { setHardBreak: vi.fn() },
  } as unknown as EditorInstance);
  const ctx: EditorConfigContext = {
    initialSplit: { body: options.body ?? "", frontmatter: null },
    docPath: "C:/docs/note.md",
    readOnly: false,
    readingModeRef: ref(false),
    suppressFoldEscapeRef: ref(false),
    editorRef,
    docPathRef: ref("C:/docs/note.md"),
    workspaceNotesRef: ref([]),
    onOpenLocalLinkRef: ref(undefined),
    onTocJumpRef: ref(undefined),
    onOpenWikiLinkRef: ref(undefined),
    isComposingRef: ref(false),
    plainPasteRef: ref(false),
    blockSelectionRef: ref(null),
    handleTableKeyDownRef: ref(null),
    lastInputRef: ref(null),
    typewriterPausedRef: ref(false),
    setBlockHandle: vi.fn(),
    syncBlockContext: vi.fn(),
    syncImageBar: vi.fn(),
    centerTypewriterCaret: vi.fn(),
    focusDocEnd: vi.fn(),
    flushPendingEmit: vi.fn(),
    emitRef: ref(vi.fn()),
    find: {
      findUiRef: ref({
        open: false,
        query: "",
        caseSensitive: false,
        regex: false,
        index: 0,
      }),
      openFind: vi.fn(),
      refreshFind: vi.fn(),
    },
    bubble: {
      linkInputOpenRef: ref(false),
      setLinkInputOpen: vi.fn(),
      setBubbleState: vi.fn(),
      openLinkPopover: vi.fn(),
      copyFormatFromSelection: vi.fn(),
      applyCopiedFormat: vi.fn(),
    },
    image: { syncImageBar: vi.fn(), setImageViewer: vi.fn() },
    slash: {
      setSlashState: vi.fn(),
      closeSlash: vi.fn(),
      openSlashFromTrigger: vi.fn(),
    },
    wiki: { closeWiki: vi.fn(), syncWikiTrigger: vi.fn(() => false) },
    commentsEnabledRef: ref(true),
    commentShortcutRef: ref(null),
    ...(options.prefs ? { editorPrefs: options.prefs } : {}),
  };
  return { ctx, editorRef, chain };
}

const mounted: Array<{ editor: Editor; element: HTMLDivElement }> = [];

function mountConfigEditor(ctx: EditorConfigContext, content?: string): Editor {
  const config = buildEditorConfig(ctx);
  const element = document.createElement("div");
  document.body.appendChild(element);
  const editor = new Editor({
    element,
    extensions: config.extensions,
    editable: config.editable,
    editorProps: config.editorProps,
    onUpdate: config.onUpdate,
    content: content ?? config.content,
  });
  mounted.push({ editor, element });
  return editor;
}

beforeAll(() => {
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

afterEach(() => {
  for (const entry of mounted.splice(0)) {
    entry.editor.destroy();
    entry.element.remove();
  }
});

afterAll(() => {
  vi.restoreAllMocks();
});

type TabHandler = (
  view: EditorInstance["view"],
  event: KeyboardEvent,
) => boolean;

function getHandleKeyDown(ctx: EditorConfigContext): TabHandler {
  const config = buildEditorConfig(ctx);
  const props = config.editorProps as
    | { handleKeyDown?: TabHandler }
    | undefined;
  if (!props?.handleKeyDown) throw new Error("handleKeyDown missing");
  return props.handleKeyDown;
}

function tabView(text: string, pos: number) {
  const doc: PMNode = schema.node("doc", null, [
    schema.node("codeBlock", null, [schema.text(text)]),
  ]);
  const state = EditorState.create({
    schema,
    doc,
    selection: TextSelection.create(doc, pos),
  });
  const dom = document.createElement("div");
  document.body.appendChild(dom);
  const dispatch = vi.fn();
  const view = {
    state,
    dom,
    dispatch,
    editable: true,
  } as unknown as EditorInstance["view"];
  return { view, dispatch, dom };
}

function tabEvent(shiftKey = false): KeyboardEvent {
  return new KeyboardEvent("keydown", {
    key: "Tab",
    bubbles: true,
    cancelable: true,
    shiftKey,
  });
}

describe("editorConfig preference pipeline (#35)", () => {
  it("keeps spellcheck off by default and turns it on from preferences", () => {
    const offConfig = buildEditorConfig(makeContext().ctx);
    expect(
      (offConfig.editorProps as { attributes?: Record<string, string> })
        .attributes?.spellcheck,
    ).toBe("false");

    const prefs = makePrefsSource({ spellcheck: true });
    const onConfig = buildEditorConfig(makeContext({ prefs: prefs.source }).ctx);
    expect(
      (onConfig.editorProps as { attributes?: Record<string, string> })
        .attributes?.spellcheck,
    ).toBe("true");
  });

  it("renders the prose root with the initial spellcheck attribute and marks inline code as unchecked", () => {
    const offEditor = mountConfigEditor(makeContext({ body: "`x`" }).ctx);
    expect(offEditor.view.dom.getAttribute("spellcheck")).toBe("false");
    expect(offEditor.view.dom.querySelector("code")?.getAttribute("spellcheck")).toBe(
      "false",
    );

    const prefs = makePrefsSource({ spellcheck: true });
    const onEditor = mountConfigEditor(
      makeContext({ body: "`x`", prefs: prefs.source }).ctx,
    );
    expect(onEditor.view.dom.getAttribute("spellcheck")).toBe("true");
    expect(onEditor.view.dom.querySelector("code")?.getAttribute("spellcheck")).toBe(
      "false",
    );
  });

  it("feeds code block line-number and wrap preferences into the node view", () => {
    const prefs = makePrefsSource({
      codeBlockLineNumbers: true,
      codeBlockWrap: true,
    });
    const editor = mountConfigEditor(
      makeContext({
        body: "```javascript\nconst a = 1;\nconst b = 2;\n```",
        prefs: prefs.source,
      }).ctx,
    );
    const wrapper = editor.view.dom.querySelector<HTMLElement>(
      ".noteva-codeblock",
    );
    expect(wrapper).not.toBeNull();
    expect(wrapper?.classList.contains("has-line-numbers")).toBe(true);
    expect(wrapper?.classList.contains("is-wrap")).toBe(true);
    // The fenced block keeps its trailing newline, so it counts three lines.
    expect(
      wrapper?.querySelectorAll(".noteva-codeblock-ln"),
    ).toHaveLength(3);
  });

  it("registers the AutoPair, InlineEval and SmoothCaret plugins", () => {
    const editor = mountConfigEditor(makeContext({ body: "hello" }).ctx);
    const keys = editor.state.plugins.map((plugin) =>
      String((plugin as unknown as { key?: string }).key),
    );
    expect(keys.some((key) => key.startsWith("notevaAutoPair"))).toBe(true);
    expect(keys.some((key) => key.startsWith("notevaInlineEval"))).toBe(true);
    expect(keys.some((key) => key.startsWith("notevaSmoothCaret"))).toBe(true);
  });

  it("indents code blocks with two spaces by default", () => {
    const { view, dispatch, dom } = tabView("x", 2);
    const handler = getHandleKeyDown(makeContext().ctx);
    const event = tabEvent();
    expect(handler(view, event)).toBe(true);
    expect(event.defaultPrevented).toBe(true);
    expect(dispatch).toHaveBeenCalledTimes(1);
    const tr = dispatch.mock.calls[0][0];
    expect(tr.doc.textContent).toBe("x  ");
    dom.remove();
  });

  it("honours 4-space and Tab indentation units and outdents accordingly", () => {
    const four = makePrefsSource({ codeBlockIndent: "4" });
    const fourView = tabView("x", 2);
    const fourHandler = getHandleKeyDown(makeContext({ prefs: four.source }).ctx);
    expect(fourHandler(fourView.view, tabEvent())).toBe(true);
    expect(fourView.dispatch.mock.calls[0][0].doc.textContent).toBe("x    ");
    fourView.dom.remove();

    const tab = makePrefsSource({ codeBlockIndent: "tab" });
    const tabTabView = tabView("x", 2);
    const tabHandler = getHandleKeyDown(makeContext({ prefs: tab.source }).ctx);
    expect(tabHandler(tabTabView.view, tabEvent())).toBe(true);
    expect(tabTabView.dispatch.mock.calls[0][0].doc.textContent).toBe("x\t");
    tabTabView.dom.remove();

    const outdentView = tabView("    x", 2);
    expect(fourHandler(outdentView.view, tabEvent(true))).toBe(true);
    expect(outdentView.dispatch.mock.calls[0][0].doc.textContent).toBe("x");
    outdentView.dom.remove();

    const shifted = makePrefsSource({ codeBlockIndent: "tab" });
    const shiftedView = tabView("\tx", 2);
    const shiftedHandler = getHandleKeyDown(
      makeContext({ prefs: shifted.source }).ctx,
    );
    expect(shiftedHandler(shiftedView.view, tabEvent(true))).toBe(true);
    expect(shiftedView.dispatch.mock.calls[0][0].doc.textContent).toBe("x");
    shiftedView.dom.remove();
  });
});

describe("editorConfig Vim mode integration (#49)", () => {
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

  function setCursor(editor: Editor, pos: number): void {
    editor.view.dispatch(
      editor.view.state.tr.setSelection(TextSelection.create(editor.view.state.doc, pos)),
    );
  }

  it("does not intercept keys or publish a badge when the pref is off", () => {
    const prefs = makePrefsSource({ vimMode: false });
    const context = makeContext({ body: "hello", prefs: prefs.source });
    const editor = mountConfigEditor(context.ctx);
    setCursor(editor, 1);
    const x = press(editor, "x");
    expect(x.defaultPrevented).toBe(false);
    expect(editor.state.doc.textContent).toBe("hello");
    expect(editor.view.dom.dataset.vimMode).toBeUndefined();
    press(editor, "/");
    expect(context.ctx.find.openFind).not.toHaveBeenCalled();
  });

  it("handles Normal keys, passes modifier chords, and publishes the badge when on", () => {
    const prefs = makePrefsSource({ vimMode: true });
    const context = makeContext({ body: "hello", prefs: prefs.source });
    const editor = mountConfigEditor(context.ctx);
    expect(editor.view.dom.dataset.vimMode).toBe("normal");
    setCursor(editor, 1);
    const chord = press(editor, "k", { key: "k", code: "KeyK", ctrlKey: true, altKey: true });
    expect(chord.defaultPrevented).toBe(false);
    expect(editor.state.doc.textContent).toBe("hello");
    const x = press(editor, "x");
    expect(x.defaultPrevented).toBe(true);
    expect(editor.state.doc.textContent).toBe("ello");
  });

  it("keeps IME and shortcut recording ahead of Vim handling", () => {
    const prefs = makePrefsSource({ vimMode: true });
    const context = makeContext({ body: "hello", prefs: prefs.source });
    const editor = mountConfigEditor(context.ctx);
    setCursor(editor, 1);
    const ime = press(editor, "x", { isComposing: true });
    expect(ime.defaultPrevented).toBe(false);
    expect(editor.state.doc.textContent).toBe("hello");
    beginKeyRecording();
    try {
      const recording = press(editor, "x");
      expect(recording.defaultPrevented).toBe(false);
      expect(editor.state.doc.textContent).toBe("hello");
    } finally {
      endKeyRecording();
      resetKeyRecordingForTests();
    }
  });

  it("lets block selection consume a key before Vim", () => {
    const prefs = makePrefsSource({ vimMode: true });
    const context = makeContext({ body: "hello", prefs: prefs.source });
    const handleKeyDown = vi.fn(() => true);
    context.ctx.blockSelectionRef.current = {
      activeRef: { current: false },
      handleKeyDown,
    } as unknown as NonNullable<EditorConfigContext["blockSelectionRef"]["current"]>;
    const editor = mountConfigEditor(context.ctx);
    setCursor(editor, 1);
    const x = press(editor, "x");
    expect(x.defaultPrevented).toBe(true);
    expect(handleKeyDown).toHaveBeenCalledTimes(1);
    expect(editor.state.doc.textContent).toBe("hello");
  });

  it("wires / to the find bar and n/N to stepFind with the current query", () => {
    const prefs = makePrefsSource({ vimMode: true });
    const context = makeContext({ body: "hello", prefs: prefs.source });
    const stepFind = vi.fn();
    Object.assign(context.ctx.find, { stepFind });
    const editor = mountConfigEditor(context.ctx);
    setCursor(editor, 1);
    press(editor, "/");
    expect(context.ctx.find.openFind).toHaveBeenCalledWith(false);

    context.ctx.find.findUiRef.current.query = "hello";
    press(editor, "n");
    press(editor, "N");
    expect(stepFind.mock.calls).toEqual([[1], [-1]]);
  });

  it("steps find without a visible query when no query was ever captured", () => {
    const prefs = makePrefsSource({ vimMode: true });
    const context = makeContext({ body: "hello", prefs: prefs.source });
    const stepFind = vi.fn();
    Object.assign(context.ctx.find, { stepFind });
    const editor = mountConfigEditor(context.ctx);
    setCursor(editor, 1);
    press(editor, "n");
    expect(stepFind).not.toHaveBeenCalled();
    expect(editor.state.doc.textContent).toBe("hello");
  });
});

describe("editorConfig Vim format and structural key routing (#49)", () => {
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

  function setSelection(editor: Editor, from: number, to: number): void {
    editor.view.dispatch(
      editor.view.state.tr.setSelection(TextSelection.create(editor.view.state.doc, from, to)),
    );
  }

  it("passes Mod+B, Mod+I and Mod+K to the host in Normal mode", () => {
    const prefs = makePrefsSource({ vimMode: true });
    const context = makeContext({ body: "hello", prefs: prefs.source });
    const editor = mountConfigEditor(context.ctx);
    setSelection(editor, 1, 6);
    press(editor, "b", { code: "KeyB", ctrlKey: true });
    expect(editor.getHTML()).toContain("<strong>hello</strong>");
    press(editor, "b", { code: "KeyB", ctrlKey: true });
    expect(editor.getHTML()).not.toContain("<strong>");

    press(editor, "i", { code: "KeyI", ctrlKey: true });
    expect(editor.getHTML()).toContain("<em>hello</em>");
    press(editor, "i", { code: "KeyI", ctrlKey: true });
    expect(editor.getHTML()).not.toContain("<em>");

    press(editor, "k", { code: "KeyK", ctrlKey: true });
    expect(context.ctx.bubble.openLinkPopover).toHaveBeenCalledTimes(1);
  });

  it("passes Mod+B, Mod+I and Mod+K to the host in Visual mode", () => {
    const prefs = makePrefsSource({ vimMode: true });
    const context = makeContext({ body: "hello", prefs: prefs.source });
    const editor = mountConfigEditor(context.ctx);
    setSelection(editor, 1, 6);
    press(editor, "v");
    expect(editor.view.dom.dataset.vimMode).toBe("visual");
    for (let i = 0; i < 4; i += 1) press(editor, "l");
    press(editor, "b", { code: "KeyB", ctrlKey: true });
    expect(editor.getHTML()).toContain("<strong>hello</strong>");
    press(editor, "b", { code: "KeyB", ctrlKey: true });
    press(editor, "i", { code: "KeyI", ctrlKey: true });
    expect(editor.getHTML()).toContain("<em>hello</em>");
    press(editor, "i", { code: "KeyI", ctrlKey: true });
    press(editor, "k", { code: "KeyK", ctrlKey: true });
    expect(context.ctx.bubble.openLinkPopover).toHaveBeenCalledTimes(1);
  });

  it("keeps Normal Enter/Tab away from code block exit and indent while Insert preserves them", () => {
    const trailingCodeBlock = {
      type: "doc",
      content: [
        {
          type: "codeBlock",
          content: [{ type: "text", text: "x\n" }],
        },
      ],
    };
    const prefs = makePrefsSource({ vimMode: true });
    const context = makeContext({ prefs: prefs.source });
    const editor = mountConfigEditor(context.ctx);
    editor.commands.setContent(trailingCodeBlock);
    const end = editor.state.doc.firstChild!.nodeSize - 1;
    setSelection(editor, end, end);
    const normalEnter = press(editor, "Enter");
    expect(normalEnter.defaultPrevented).toBe(true);
    expect(editor.state.doc.childCount).toBe(1);
    expect(editor.state.doc.firstChild?.type.name).toBe("codeBlock");

    const normalTab = press(editor, "Tab");
    expect(normalTab.defaultPrevented).toBe(true);
    expect(editor.state.doc.firstChild?.textContent).toBe("x\n");

    press(editor, "i");
    expect(editor.view.dom.dataset.vimMode).toBe("insert");
    const insertEnter = press(editor, "Enter");
    expect(insertEnter.defaultPrevented).toBe(true);
    expect(editor.state.doc.childCount).toBe(2);
    expect(editor.state.doc.child(1).type.name).toBe("paragraph");

    editor.commands.setContent({
      type: "doc",
      content: [
        {
          type: "codeBlock",
          content: [{ type: "text", text: "x" }],
        },
      ],
    });
    setSelection(editor, 2, 2);
    press(editor, "i");
    const insertTab = press(editor, "Tab");
    expect(insertTab.defaultPrevented).toBe(true);
    expect(editor.state.doc.firstChild?.textContent).toBe("x  ");
  });

  it("routes / to Vim find in Normal and leaves slash to the host in Insert", () => {
    const prefs = makePrefsSource({ vimMode: true });
    const context = makeContext({ body: "hello", prefs: prefs.source });
    const editor = mountConfigEditor(context.ctx);
    setSelection(editor, 1, 1);
    const normalSlash = press(editor, "/");
    expect(normalSlash.defaultPrevented).toBe(true);
    expect(context.ctx.find.openFind).toHaveBeenCalledWith(false);
    expect(context.ctx.slash.openSlashFromTrigger).not.toHaveBeenCalled();
    expect(editor.state.doc.textContent).toBe("hello");

    press(editor, "i");
    expect(editor.view.dom.dataset.vimMode).toBe("insert");
    const insertSlash = press(editor, "/");
    expect(insertSlash.defaultPrevented).toBe(false);
    editor.view.dispatch(editor.view.state.tr.insertText("/"));
    expect(editor.state.doc.textContent).toBe("/hello");
    expect(context.ctx.slash.openSlashFromTrigger).toHaveBeenCalled();
  });

  it("AC-12: toggling vimMode on and off keeps serialized Markdown bytes and dirty state unchanged", async () => {
    resetVimStatusStoreForTests();
    let persisted: EditorPrefs = { ...DEFAULT_EDITOR_PREFS, vimMode: false };
    const store = new EditorPrefsStore({
      initialPrefs: persisted,
      io: {
        getPrefs: async () => persisted,
        setPrefs: async (prefs) => {
          persisted = prefs;
          return prefs;
        },
      },
      onChange: () => {},
    });
    const context = makeContext({
      body: "# Title\n\n- one\n- two\n\n> quote",
      prefs: store,
    });
    context.ctx.editorId = "ac12-editor";
    let dirty = false;
    const emit = vi.fn(() => {
      dirty = true;
    });
    context.ctx.emitRef.current = emit;
    const editor = mountConfigEditor(context.ctx);
    await Promise.resolve();
    const before = tiptapJsonToMarkdown(editor.getJSON());
    const dirtyBefore = dirty;
    const emitBefore = emit.mock.calls.length;
    expect(editor.view.dom.dataset.vimMode).toBeUndefined();
    expect(getVimStatusSnapshot()).toEqual({ editorId: null, mode: null });

    vi.spyOn(editor.view, "hasFocus").mockReturnValue(true);
    editor.view.dom.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    await store.update({ vimMode: true });
    expect(editor.view.dom.dataset.vimMode).toBe("normal");
    expect(getVimStatusSnapshot()).toEqual({
      editorId: "ac12-editor",
      mode: "normal",
    });

    // Moves and mode changes that do not modify the document.
    editor.view.dispatch(
      editor.view.state.tr.setSelection(
        TextSelection.create(editor.view.state.doc, 1),
      ),
    );
    press(editor, "l");
    press(editor, "v");
    press(editor, "l");
    press(editor, "Escape");
    expect(tiptapJsonToMarkdown(editor.getJSON())).toBe(before);
    expect(dirty).toBe(dirtyBefore);
    expect(emit.mock.calls.length).toBe(emitBefore);

    await store.update({ vimMode: false });
    expect(editor.view.dom.dataset.vimMode).toBeUndefined();
    expect(getVimStatusSnapshot()).toEqual({ editorId: null, mode: null });
    expect(tiptapJsonToMarkdown(editor.getJSON())).toBe(before);
    expect(dirty).toBe(dirtyBefore);
    expect(emit.mock.calls.length).toBe(emitBefore);
  });
});
