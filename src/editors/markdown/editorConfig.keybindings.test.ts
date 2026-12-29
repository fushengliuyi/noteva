// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { Editor, getSchema } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import type { Node as PMNode } from "@tiptap/pm/model";
import {
  buildResolvedKeymap,
  type ResolvedKeymap,
} from "../../core/keybindings";
import {
  beginKeyRecording,
  endKeyRecording,
  resetKeyRecordingForTests,
} from "../../core/keyRecording";
import {
  buildEditorConfig,
  type CommentShortcutTarget,
  type EditorConfigContext,
} from "./editorConfig";
import type { EditorInstance } from "./helpers";
import {
  MultiCursor,
  hasMultiCursorExtras,
  setMultiCursorRanges,
} from "../extensions/MultiCursor";

const schema = getSchema([
  StarterKit.configure({
    blockquote: false,
    hardBreak: false,
  }),
]);

const twoParagraphDoc = schema.node("doc", null, [
  schema.node("paragraph", null, [schema.text("Alpha")]),
  schema.node("paragraph", null, [schema.text("Beta")]),
]);

const codeBlockDoc = schema.node("doc", null, [
  schema.node("codeBlock", null, [schema.text("x")]),
]);

const trailingCodeBlockDoc = schema.node("doc", null, [
  schema.node("codeBlock", null, [schema.text("x\n")]),
]);

function ref<T>(value: T) {
  return { current: value };
}

function makeContext(options: {
  readOnly?: boolean;
  reading?: boolean;
  keymap?: ResolvedKeymap;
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
  const setHardBreak = vi.fn();
  const editorRef = ref({
    chain: () => chain,
    commands: { setHardBreak },
  } as unknown as EditorInstance);
  const bubble = {
    linkInputOpenRef: ref(false),
    setLinkInputOpen: vi.fn(),
    setBubbleState: vi.fn(),
    openLinkPopover: vi.fn(),
    copyFormatFromSelection: vi.fn(),
    applyCopiedFormat: vi.fn(),
  };
  const commentShortcutRef = ref<
    ((target: CommentShortcutTarget) => void) | null
  >(vi.fn());
  const commentsEnabledRef = ref(true);
  const readingModeRef = ref(options.reading ?? false);
  const plainPasteRef = ref(false);
  const keybindingsRef = options.keymap ? { current: options.keymap } : undefined;
  const ctx = {
    initialSplit: { body: "", frontmatter: null },
    docPath: "C:/docs/note.md",
    readOnly: options.readOnly ?? false,
    readingModeRef,
    suppressFoldEscapeRef: ref(false),
    editorRef,
    docPathRef: ref("C:/docs/note.md"),
    workspaceNotesRef: ref([]),
    onOpenLocalLinkRef: ref(undefined),
    onTocJumpRef: ref(undefined),
    onOpenWikiLinkRef: ref(undefined),
    isComposingRef: ref(false),
    plainPasteRef,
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
      findUiRef: ref({ open: false }),
      openFind: vi.fn(),
      refreshFind: vi.fn(),
    },
    bubble,
    image: { syncImageBar: vi.fn(), setImageViewer: vi.fn() },
    slash: {
      setSlashState: vi.fn(),
      closeSlash: vi.fn(),
      openSlashFromTrigger: vi.fn(),
    },
    wiki: { closeWiki: vi.fn(), syncWikiTrigger: vi.fn(() => false) },
    commentsEnabledRef,
    commentShortcutRef,
    keybindingsRef,
  } as unknown as EditorConfigContext;
  return {
    ctx,
    chain,
    setHardBreak,
    bubble,
    commentShortcutRef,
    commentsEnabledRef,
    readingModeRef,
    plainPasteRef,
  };
}

type KeyHandler = (
  view: EditorInstance["view"],
  event: KeyboardEvent,
) => boolean;

function getHandler(ctx: EditorConfigContext): KeyHandler {
  const config = buildEditorConfig(ctx);
  const props = config.editorProps as
    | { handleKeyDown?: KeyHandler }
    | undefined;
  if (!props?.handleKeyDown) throw new Error("handleKeyDown missing");
  return props.handleKeyDown;
}

let editorDom: HTMLDivElement | null = null;

afterEach(() => {
  editorDom?.remove();
  editorDom = null;
  document
    .querySelectorAll(".floating-toolbar, .block-menu, .modal-backdrop")
    .forEach((el) => el.remove());
  resetKeyRecordingForTests();
});

interface ViewOptions {
  doc?: PMNode;
  from: number;
  to?: number;
  editable?: boolean;
}

function makeView(options: ViewOptions) {
  const doc = options.doc ?? twoParagraphDoc;
  const selection =
    options.to === undefined
      ? TextSelection.create(doc, options.from)
      : TextSelection.create(doc, options.from, options.to);
  const state = EditorState.create({ schema, doc, selection });
  editorDom = document.createElement("div");
  editorDom.className = "ProseMirror";
  document.body.appendChild(editorDom);
  const dispatch = vi.fn();
  const view = {
    state,
    dom: editorDom,
    dispatch,
    editable: options.editable ?? true,
  } as unknown as EditorInstance["view"];
  return { view, dispatch };
}

interface KeyInit {
  key: string;
  code: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  target?: Element;
}

function makeEvent(
  target: Element,
  init: KeyInit,
): KeyboardEvent {
  const { keyCode, target: targetOverride, ...rest } = init;
  const event = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    ...rest,
  });
  Object.defineProperty(event, "target", {
    value: targetOverride ?? target,
    configurable: true,
  });
  if (keyCode !== undefined) {
    Object.defineProperty(event, "keyCode", {
      value: keyCode,
      configurable: true,
    });
  }
  return event;
}

const MOD_KEY_CODES: Array<{
  id: string;
  level: number;
  init: KeyInit;
}> = [
  { id: "md.heading1", level: 1, init: { key: "1", code: "Digit1", ctrlKey: true } },
  { id: "md.heading2", level: 2, init: { key: "2", code: "Digit2", ctrlKey: true } },
  { id: "md.heading3", level: 3, init: { key: "3", code: "Digit3", ctrlKey: true } },
  { id: "md.heading4", level: 4, init: { key: "4", code: "Digit4", ctrlKey: true } },
  { id: "md.heading5", level: 5, init: { key: "5", code: "Digit5", ctrlKey: true } },
  { id: "md.heading6", level: 6, init: { key: "6", code: "Digit6", ctrlKey: true } },
];

describe("editorConfig markdown keybinding dispatch", () => {
  it("dispatches every markdown registry action from its default chord", () => {
    for (const { level, init } of MOD_KEY_CODES) {
      const context = makeContext();
      const { view } = makeView({ from: 1 });
      const event = makeEvent(view.dom, init);
      expect(getHandler(context.ctx)(view, event)).toBe(true);
      expect(event.defaultPrevented).toBe(true);
      expect(event.cancelBubble).toBe(true);
      expect(context.chain.toggleHeading).toHaveBeenCalledTimes(1);
      expect(context.chain.toggleHeading).toHaveBeenCalledWith({ level });
    }

    const cases: Array<{
      id: string;
      init: KeyInit;
      method: string;
      args?: unknown[];
      target?: KeyInit["target"];
    }> = [
      { id: "md.paragraph", init: { key: "0", code: "Digit0", ctrlKey: true }, method: "setParagraph" },
      { id: "md.link", init: { key: "k", code: "KeyK", ctrlKey: true }, method: "__bubbleLink" },
      { id: "md.codeBlock", init: { key: "k", code: "KeyK", ctrlKey: true, shiftKey: true }, method: "toggleCodeBlock" },
      { id: "md.blockquote", init: { key: "q", code: "KeyQ", ctrlKey: true, shiftKey: true }, method: "toggleBlockquote" },
      { id: "md.strike", init: { key: "x", code: "KeyX", ctrlKey: true, shiftKey: true }, method: "toggleStrike" },
      { id: "md.highlight", init: { key: "h", code: "KeyH", ctrlKey: true, shiftKey: true }, method: "toggleHighlight" },
      { id: "md.copyFormat", init: { key: "c", code: "KeyC", ctrlKey: true, altKey: true, shiftKey: true }, method: "__copyFormat" },
      { id: "md.pasteFormat", init: { key: "v", code: "KeyV", ctrlKey: true, altKey: true, shiftKey: true }, method: "__pasteFormat" },
      { id: "md.softBreak", init: { key: "Enter", code: "Enter", ctrlKey: true }, method: "__hardBreak" },
    ];
    for (const entry of cases) {
      const context = makeContext();
      const { view } = makeView({ from: 1 });
      const event = makeEvent(view.dom, entry.init);
      expect(getHandler(context.ctx)(view, event), entry.id).toBe(true);
      expect(event.defaultPrevented, entry.id).toBe(true);
      expect(event.cancelBubble, entry.id).toBe(true);
      if (entry.method === "__bubbleLink") {
        expect(context.bubble.openLinkPopover).toHaveBeenCalledTimes(1);
      } else if (entry.method === "__copyFormat") {
        expect(context.bubble.copyFormatFromSelection).toHaveBeenCalledTimes(1);
      } else if (entry.method === "__pasteFormat") {
        expect(context.bubble.applyCopiedFormat).toHaveBeenCalledTimes(1);
      } else if (entry.method === "__hardBreak") {
        expect(context.setHardBreak).toHaveBeenCalledTimes(1);
      } else {
        expect(context.chain[entry.method], entry.id).toHaveBeenCalledTimes(1);
        expect(context.chain.run, entry.id).toHaveBeenCalledTimes(1);
      }
    }

    // md.comment with a non-collapsed selection.
    {
      const context = makeContext();
      const { view } = makeView({ from: 1, to: 6 });
      const event = makeEvent(view.dom, {
        key: "m",
        code: "KeyM",
        ctrlKey: true,
        altKey: true,
      });
      expect(getHandler(context.ctx)(view, event)).toBe(true);
      expect(event.defaultPrevented).toBe(true);
      expect(context.commentShortcutRef.current).toHaveBeenCalledWith({
        kind: "selection",
        from: 1,
        to: 6,
      });
    }

    // md.moveBlockDown from the first block succeeds and moves the block.
    {
      const context = makeContext();
      const { view, dispatch } = makeView({ from: 1 });
      const event = makeEvent(view.dom, {
        key: "ArrowDown",
        code: "ArrowDown",
        altKey: true,
      });
      expect(getHandler(context.ctx)(view, event)).toBe(true);
      expect(event.defaultPrevented).toBe(true);
      expect(dispatch).toHaveBeenCalledTimes(1);
      const tr = dispatch.mock.calls[0][0] as { doc: PMNode };
      expect(tr.doc.textContent).toBe("BetaAlpha");
    }

    // md.moveBlockUp is the 18th action; moving the first block up returns
    // false without preventDefault, while the second block moves up.
    {
      const context = makeContext();
      const { view, dispatch } = makeView({ from: 1 });
      const event = makeEvent(view.dom, {
        key: "ArrowUp",
        code: "ArrowUp",
        altKey: true,
      });
      expect(getHandler(context.ctx)(view, event)).toBe(false);
      expect(event.defaultPrevented).toBe(false);
      expect(dispatch).not.toHaveBeenCalled();
    }
    {
      const context = makeContext();
      const { view, dispatch } = makeView({ from: 9 });
      const event = makeEvent(view.dom, {
        key: "ArrowUp",
        code: "ArrowUp",
        altKey: true,
      });
      expect(getHandler(context.ctx)(view, event)).toBe(true);
      expect(event.defaultPrevented).toBe(true);
      expect(dispatch).toHaveBeenCalledTimes(1);
      const tr = dispatch.mock.calls[0][0] as { doc: PMNode };
      expect(tr.doc.textContent).toBe("BetaAlpha");
    }
  });

  it("rebinds md.comment; the old Ctrl+Alt+M no longer creates comments", () => {
    const context = makeContext({
      keymap: buildResolvedKeymap({ "md.comment": "Mod+Alt+Shift+M" }),
    });
    const handler = getHandler(context.ctx);
    const { view } = makeView({ from: 1, to: 6 });
    const oldEvent = makeEvent(view.dom, {
      key: "m",
      code: "KeyM",
      ctrlKey: true,
      altKey: true,
    });
    expect(handler(view, oldEvent)).toBe(false);
    expect(oldEvent.defaultPrevented).toBe(false);
    expect(context.commentShortcutRef.current).not.toHaveBeenCalled();

    const newEvent = makeEvent(view.dom, {
      key: "m",
      code: "KeyM",
      ctrlKey: true,
      altKey: true,
      shiftKey: true,
    });
    expect(handler(view, newEvent)).toBe(true);
    expect(newEvent.defaultPrevented).toBe(true);
    expect(context.commentShortcutRef.current).toHaveBeenCalledWith({
      kind: "selection",
      from: 1,
      to: 6,
    });
  });

  it("keeps the fixed Mod+Shift+B alias on md.blockquote and drops it when cleared", () => {
    {
      const context = makeContext();
      const { view } = makeView({ from: 1 });
      const event = makeEvent(view.dom, {
        key: "b",
        code: "KeyB",
        ctrlKey: true,
        shiftKey: true,
      });
      expect(getHandler(context.ctx)(view, event)).toBe(true);
      expect(event.defaultPrevented).toBe(true);
      expect(context.chain.toggleBlockquote).toHaveBeenCalledTimes(1);
    }
    {
      const context = makeContext({
        keymap: buildResolvedKeymap({ "md.blockquote": null }),
      });
      const { view } = makeView({ from: 1 });
      const event = makeEvent(view.dom, {
        key: "b",
        code: "KeyB",
        ctrlKey: true,
        shiftKey: true,
      });
      expect(getHandler(context.ctx)(view, event)).toBe(false);
      expect(event.defaultPrevented).toBe(false);
      expect(context.chain.toggleBlockquote).not.toHaveBeenCalled();
    }
  });

  it("rebinds md.highlight and md.strike; the old chord stops matching", () => {
    {
      const context = makeContext({
        keymap: buildResolvedKeymap({ "md.highlight": "Mod+Alt+H" }),
      });
      const handler = getHandler(context.ctx);
      const { view } = makeView({ from: 1 });
      const oldEvent = makeEvent(view.dom, {
        key: "h",
        code: "KeyH",
        ctrlKey: true,
        shiftKey: true,
      });
      expect(handler(view, oldEvent)).toBe(false);
      expect(oldEvent.defaultPrevented).toBe(false);
      expect(context.chain.toggleHighlight).not.toHaveBeenCalled();

      const newEvent = makeEvent(view.dom, {
        key: "h",
        code: "KeyH",
        ctrlKey: true,
        altKey: true,
      });
      expect(handler(view, newEvent)).toBe(true);
      expect(newEvent.defaultPrevented).toBe(true);
      expect(newEvent.cancelBubble).toBe(true);
      expect(context.chain.toggleHighlight).toHaveBeenCalledTimes(1);
      expect(context.chain.run).toHaveBeenCalledTimes(1);
    }
    {
      const context = makeContext({
        keymap: buildResolvedKeymap({ "md.strike": "Mod+Alt+X" }),
      });
      const handler = getHandler(context.ctx);
      const { view } = makeView({ from: 1 });
      const oldEvent = makeEvent(view.dom, {
        key: "x",
        code: "KeyX",
        ctrlKey: true,
        shiftKey: true,
      });
      expect(handler(view, oldEvent)).toBe(false);
      expect(context.chain.toggleStrike).not.toHaveBeenCalled();
      const newEvent = makeEvent(view.dom, {
        key: "x",
        code: "KeyX",
        ctrlKey: true,
        altKey: true,
      });
      expect(handler(view, newEvent)).toBe(true);
      expect(context.chain.toggleStrike).toHaveBeenCalledTimes(1);
    }
  });

  it("rebinds md.moveBlockUp and blocks the old chord", () => {
    const context = makeContext({
      keymap: buildResolvedKeymap({
        "md.moveBlockUp": "Mod+Alt+Shift+ArrowUp",
      }),
    });
    const handler = getHandler(context.ctx);
    const { view, dispatch } = makeView({ from: 9 });
    const oldEvent = makeEvent(view.dom, {
      key: "ArrowUp",
      code: "ArrowUp",
      altKey: true,
    });
    expect(handler(view, oldEvent)).toBe(false);
    expect(oldEvent.defaultPrevented).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();

    const newEvent = makeEvent(view.dom, {
      key: "ArrowUp",
      code: "ArrowUp",
      ctrlKey: true,
      altKey: true,
      shiftKey: true,
    });
    expect(handler(view, newEvent)).toBe(true);
    expect(newEvent.defaultPrevented).toBe(true);
    expect(dispatch).toHaveBeenCalledTimes(1);
    const tr = dispatch.mock.calls[0][0] as { doc: PMNode };
    expect(tr.doc.textContent).toBe("BetaAlpha");
  });

  it("prefers md.link over the global quick-open chord inside ProseMirror when rebound to Mod+P", () => {
    const context = makeContext({
      keymap: buildResolvedKeymap({ "md.link": "Mod+P" }),
    });
    const handler = getHandler(context.ctx);
    const { view } = makeView({ from: 1 });
    const event = makeEvent(view.dom, {
      key: "p",
      code: "KeyP",
      ctrlKey: true,
    });
    expect(handler(view, event)).toBe(true);
    expect(event.defaultPrevented).toBe(true);
    expect(event.cancelBubble).toBe(true);
    expect(context.bubble.openLinkPopover).toHaveBeenCalledTimes(1);
  });

  it("handles md.softBreak default and rebound code-block/body semantics", () => {
    {
      const context = makeContext({
        keymap: buildResolvedKeymap({ "md.softBreak": "Alt+Enter" }),
      });
      const handler = getHandler(context.ctx);
      const body = makeView({ from: 1 });
      const oldBody = makeEvent(body.view.dom, {
        key: "Enter",
        code: "Enter",
        ctrlKey: true,
      });
      expect(handler(body.view, oldBody)).toBe(false);
      expect(oldBody.defaultPrevented).toBe(false);
      expect(context.setHardBreak).not.toHaveBeenCalled();

      const newBody = makeEvent(body.view.dom, {
        key: "Enter",
        code: "Enter",
        altKey: true,
      });
      expect(handler(body.view, newBody)).toBe(true);
      expect(newBody.defaultPrevented).toBe(true);
      expect(newBody.cancelBubble).toBe(true);
      expect(context.setHardBreak).toHaveBeenCalledTimes(1);

      const selectedBody = makeView({ from: 1, to: 4 });
      const selectedAlt = makeEvent(selectedBody.view.dom, {
        key: "Enter",
        code: "Enter",
        altKey: true,
      });
      expect(handler(selectedBody.view, selectedAlt)).toBe(true);
      expect(selectedAlt.defaultPrevented).toBe(true);
      expect(selectedAlt.cancelBubble).toBe(true);
      expect(context.setHardBreak).toHaveBeenCalledTimes(2);

      const code = makeView({ doc: codeBlockDoc, from: 2 });
      const oldCode = makeEvent(code.view.dom, {
        key: "Enter",
        code: "Enter",
        ctrlKey: true,
      });
      expect(handler(code.view, oldCode)).toBe(false);
      expect(oldCode.defaultPrevented).toBe(false);
      expect(code.dispatch).not.toHaveBeenCalled();

      const newCode = makeEvent(code.view.dom, {
        key: "Enter",
        code: "Enter",
        altKey: true,
      });
      expect(handler(code.view, newCode)).toBe(true);
      expect(newCode.defaultPrevented).toBe(true);
      expect(code.dispatch).toHaveBeenCalledTimes(1);
      const tr = code.dispatch.mock.calls[0][0] as { doc: PMNode };
      expect(tr.doc.childCount).toBe(2);
      expect(tr.doc.child(0).type.name).toBe("codeBlock");
      expect(tr.doc.child(1).type.name).toBe("paragraph");
    }

    // Default table: Ctrl+Enter is a hard break in body, and non-empty body
    // selections outside escape blocks also soft-break (baseline behavior).
    {
      const context = makeContext();
      const handler = getHandler(context.ctx);
      const body = makeView({ from: 1 });
      const event = makeEvent(body.view.dom, {
        key: "Enter",
        code: "Enter",
        ctrlKey: true,
      });
      expect(handler(body.view, event)).toBe(true);
      expect(event.defaultPrevented).toBe(true);
      expect(context.setHardBreak).toHaveBeenCalledTimes(1);

      const selected = makeView({ from: 1, to: 4 });
      const selectedEvent = makeEvent(selected.view.dom, {
        key: "Enter",
        code: "Enter",
        ctrlKey: true,
      });
      expect(handler(selected.view, selectedEvent)).toBe(true);
      expect(selectedEvent.defaultPrevented).toBe(true);
      expect(selectedEvent.cancelBubble).toBe(true);
      expect(context.setHardBreak).toHaveBeenCalledTimes(2);
    }

    // Non-collapsed selections inside escape blocks also hard-break instead
    // of calling insertParagraphAfterBlock.
    {
      const context = makeContext();
      const handler = getHandler(context.ctx);
      const selectedCode = makeView({ doc: codeBlockDoc, from: 1, to: 2 });
      const codeEvent = makeEvent(selectedCode.view.dom, {
        key: "Enter",
        code: "Enter",
        ctrlKey: true,
      });
      expect(handler(selectedCode.view, codeEvent)).toBe(true);
      expect(codeEvent.defaultPrevented).toBe(true);
      expect(codeEvent.cancelBubble).toBe(true);
      expect(context.setHardBreak).toHaveBeenCalledTimes(1);
      expect(selectedCode.dispatch).not.toHaveBeenCalled();

      const specialBlocks: Array<{ names: string[]; depth: number }> = [
        { names: ["doc", "table", "tableRow", "tableCell", "paragraph"], depth: 4 },
        { names: ["doc", "blockquote", "paragraph"], depth: 2 },
      ];
      for (const block of specialBlocks) {
        const specialContext = makeContext();
        const specialHandler = getHandler(specialContext.ctx);
        editorDom = document.createElement("div");
        editorDom.className = "ProseMirror";
        document.body.appendChild(editorDom);
        const $from = {
          depth: block.depth,
          parent: { type: { name: "paragraph" } },
          node: (depth: number) => ({
            type: { name: block.names[depth] },
          }),
        };
        const dispatch = vi.fn();
        const view = {
          state: {
            doc: twoParagraphDoc,
            selection: { empty: false, from: 1, to: 2, $from },
          },
          dom: editorDom,
          dispatch,
        } as unknown as EditorInstance["view"];
        const specialEvent = makeEvent(view.dom, {
          key: "Enter",
          code: "Enter",
          ctrlKey: true,
        });
        expect(specialHandler(view, specialEvent)).toBe(true);
        expect(specialEvent.defaultPrevented).toBe(true);
        expect(specialEvent.cancelBubble).toBe(true);
        expect(specialContext.setHardBreak).toHaveBeenCalledTimes(1);
        expect(dispatch).not.toHaveBeenCalled();
      }
    }
  });

  it("returns false without preventDefault for all 18 actions when read-only or reading", () => {
    const initList: KeyInit[] = [
      ...MOD_KEY_CODES.map((entry) => entry.init),
      { key: "0", code: "Digit0", ctrlKey: true },
      { key: "k", code: "KeyK", ctrlKey: true },
      { key: "k", code: "KeyK", ctrlKey: true, shiftKey: true },
      { key: "q", code: "KeyQ", ctrlKey: true, shiftKey: true },
      { key: "x", code: "KeyX", ctrlKey: true, shiftKey: true },
      { key: "h", code: "KeyH", ctrlKey: true, shiftKey: true },
      { key: "c", code: "KeyC", ctrlKey: true, altKey: true, shiftKey: true },
      { key: "v", code: "KeyV", ctrlKey: true, altKey: true, shiftKey: true },
      { key: "m", code: "KeyM", ctrlKey: true, altKey: true },
      { key: "Enter", code: "Enter", ctrlKey: true },
      { key: "ArrowUp", code: "ArrowUp", altKey: true },
      { key: "ArrowDown", code: "ArrowDown", altKey: true },
    ];
    expect(initList).toHaveLength(18);
    for (const mode of ["readOnly", "reading"] as const) {
      for (const init of initList) {
        const context = makeContext(
          mode === "readOnly" ? { readOnly: true } : { reading: true },
        );
        const { view, dispatch } = makeView({ from: 1, to: 3 });
        const event = makeEvent(view.dom, init);
        expect(getHandler(context.ctx)(view, event), `${mode}:${init.code}`).toBe(
          false,
        );
        expect(event.defaultPrevented, `${mode}:${init.code}`).toBe(false);
        expect(context.chain.run, `${mode}:${init.code}`).not.toHaveBeenCalled();
        expect(context.setHardBreak).not.toHaveBeenCalled();
        expect(context.bubble.openLinkPopover).not.toHaveBeenCalled();
        expect(context.bubble.copyFormatFromSelection).not.toHaveBeenCalled();
        expect(context.bubble.applyCopiedFormat).not.toHaveBeenCalled();
        expect(context.commentShortcutRef.current).not.toHaveBeenCalled();
        expect(dispatch).not.toHaveBeenCalled();
      }
    }
  });

  it("rejects structural-guard contexts without preventDefault (code block and table)", () => {
    function fakeView(parentName: string, table: boolean) {
      editorDom = document.createElement("div");
      editorDom.className = "ProseMirror";
      document.body.appendChild(editorDom);
      const $from = {
        parent: { type: { name: parentName } },
        depth: 2,
        node: (depth: number) => ({
          type: { name: depth === 1 ? (table ? "tableCell" : "doc") : parentName },
        }),
      };
      return {
        state: {
          doc: twoParagraphDoc,
          selection: { empty: true, from: 1, to: 1, $from },
        },
        dom: editorDom,
      } as unknown as EditorInstance["view"];
    }

    {
      const context = makeContext();
      const handler = getHandler(context.ctx);
      for (const [init, chainKey] of [
        [{ key: "1", code: "Digit1", ctrlKey: true }, "toggleHeading"],
        [{ key: "k", code: "KeyK", ctrlKey: true }, "openLink"],
        [{ key: "q", code: "KeyQ", ctrlKey: true, shiftKey: true }, "toggleBlockquote"],
      ] as Array<[KeyInit, string]>) {
        const view = fakeView("codeBlock", false);
        const event = makeEvent(view.dom, init);
        expect(handler(view, event)).toBe(false);
        expect(event.defaultPrevented).toBe(false);
        if (chainKey === "openLink") {
          expect(context.bubble.openLinkPopover).not.toHaveBeenCalled();
        } else {
          expect(context.chain[chainKey]).not.toHaveBeenCalled();
        }
      }
    }
    {
      const context = makeContext();
      const handler = getHandler(context.ctx);
      const view = fakeView("paragraph", true);
      const event = makeEvent(view.dom, {
        key: "1",
        code: "Digit1",
        ctrlKey: true,
      });
      expect(handler(view, event)).toBe(false);
      expect(event.defaultPrevented).toBe(false);
      expect(context.chain.toggleHeading).not.toHaveBeenCalled();
    }
  });

  it("orders Escape across block selection, multi-cursor extras and no-extras fallthrough", () => {
    const element = document.createElement("div");
    document.body.appendChild(element);
    const editor = new Editor({
      element,
      extensions: [StarterKit.configure({ blockquote: false, hardBreak: false }), MultiCursor],
      content: "<p>foo bar foo</p>",
    });
    try {
      const context = makeContext();
      const handler = getHandler(context.ctx);
      const blockHandler = vi.fn(
        (_view: EditorInstance["view"], event: KeyboardEvent) => {
          event.preventDefault();
          event.stopPropagation();
          return true;
        },
      );
      (
        context.ctx.blockSelectionRef as unknown as {
          current: { handleKeyDown: typeof blockHandler } | null;
        }
      ).current = { handleKeyDown: blockHandler };
      editor.view.dispatch(
        editor.state.tr.setSelection(
          TextSelection.create(editor.state.doc, 1, 4),
        ),
      );
      setMultiCursorRanges(editor.view, [{ from: 9, to: 12 }]);
      expect(hasMultiCursorExtras(editor.view)).toBe(true);

      const first = makeEvent(
        editor.view.dom as unknown as Element,
        { key: "Escape", code: "Escape" },
      );
      expect(handler(editor.view as unknown as EditorInstance["view"], first)).toBe(true);
      expect(blockHandler).toHaveBeenCalledTimes(1);
      expect(hasMultiCursorExtras(editor.view)).toBe(true);

      (
        context.ctx.blockSelectionRef as unknown as {
          current: unknown;
        }
      ).current = null;
      const second = makeEvent(
        editor.view.dom as unknown as Element,
        { key: "Escape", code: "Escape" },
      );
      expect(handler(editor.view as unknown as EditorInstance["view"], second)).toBe(true);
      expect(second.defaultPrevented).toBe(true);
      expect(second.cancelBubble).toBe(true);
      expect(hasMultiCursorExtras(editor.view)).toBe(false);

      const third = makeEvent(
        editor.view.dom as unknown as Element,
        { key: "Escape", code: "Escape" },
      );
      expect(handler(editor.view as unknown as EditorInstance["view"], third)).toBe(false);
      expect(third.defaultPrevented).toBe(false);
    } finally {
      editor.destroy();
      element.remove();
    }
  });

  it("keeps plain paste flag, Tab indent and trailing code-block Enter working after registry branches", () => {
    {
      const context = makeContext();
      const { view } = makeView({ from: 1 });
      const event = makeEvent(view.dom, {
        key: "v",
        code: "KeyV",
        ctrlKey: true,
        shiftKey: true,
      });
      expect(getHandler(context.ctx)(view, event)).toBe(false);
      expect(event.defaultPrevented).toBe(false);
      expect(context.plainPasteRef.current).toBe(true);
    }
    {
      const context = makeContext();
      const { view, dispatch } = makeView({ doc: codeBlockDoc, from: 1 });
      const event = makeEvent(view.dom, {
        key: "Tab",
        code: "Tab",
      });
      expect(getHandler(context.ctx)(view, event)).toBe(true);
      expect(event.defaultPrevented).toBe(true);
      expect(dispatch).toHaveBeenCalledTimes(1);
    }
    {
      const context = makeContext();
      const { view, dispatch } = makeView({
        doc: trailingCodeBlockDoc,
        from: 3,
      });
      const event = makeEvent(view.dom, {
        key: "Enter",
        code: "Enter",
      });
      expect(getHandler(context.ctx)(view, event)).toBe(true);
      expect(event.defaultPrevented).toBe(true);
      expect(dispatch).toHaveBeenCalledTimes(1);
      const tr = dispatch.mock.calls[0][0] as { doc: PMNode };
      expect(tr.doc.childCount).toBe(2);
      expect(tr.doc.child(0).type.name).toBe("codeBlock");
      expect(tr.doc.child(1).type.name).toBe("paragraph");
    }
  });

  it("pauses all markdown dispatch while key recording is active and ignores IME", () => {
    beginKeyRecording();
    const context = makeContext();
    const { view } = makeView({ from: 1 });
    let event = makeEvent(view.dom, {
      key: "h",
      code: "KeyH",
      ctrlKey: true,
      shiftKey: true,
    });
    expect(getHandler(context.ctx)(view, event)).toBe(false);
    expect(event.defaultPrevented).toBe(false);
    expect(context.chain.toggleHighlight).not.toHaveBeenCalled();
    endKeyRecording();

    event = makeEvent(view.dom, {
      key: "h",
      code: "KeyH",
      ctrlKey: true,
      shiftKey: true,
    });
    expect(getHandler(context.ctx)(view, event)).toBe(true);
    expect(context.chain.toggleHighlight).toHaveBeenCalledTimes(1);

    const composing = makeEvent(view.dom, {
      key: "h",
      code: "KeyH",
      ctrlKey: true,
      shiftKey: true,
      isComposing: true,
    });
    expect(getHandler(context.ctx)(view, composing)).toBe(false);
    expect(composing.defaultPrevented).toBe(false);
    const ime = makeEvent(view.dom, {
      key: "h",
      code: "KeyH",
      ctrlKey: true,
      shiftKey: true,
      keyCode: 229,
    });
    expect(getHandler(context.ctx)(view, ime)).toBe(false);
    expect(ime.defaultPrevented).toBe(false);
    expect(context.chain.toggleHighlight).toHaveBeenCalledTimes(1);
  });
});
