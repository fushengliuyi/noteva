// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { getSchema } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import {
  buildEditorConfig,
  type CommentShortcutTarget,
  type EditorConfigContext,
} from "./editorConfig";
import type { EditorInstance } from "./helpers";

const schema = getSchema([StarterKit.configure({ codeBlock: false })]);
const doc = schema.node("doc", null, [
  schema.node("paragraph", null, [schema.text("Alpha")]),
  schema.node("paragraph", null, [schema.text("Beta")]),
]);

function ref<T>(value: T) {
  return { current: value };
}

function makeContext(overrides: { readOnly?: boolean } = {}) {
  const readingModeRef = ref(false);
  const commentsEnabledRef = ref(true);
  const commentShortcutRef = ref<
    ((target: CommentShortcutTarget) => void) | null
  >(vi.fn());
  const ctx = {
    initialSplit: { body: "", frontmatter: null },
    docPath: "C:/docs/note.md",
    readOnly: overrides.readOnly ?? false,
    readingModeRef,
    suppressFoldEscapeRef: ref(false),
    editorRef: ref(null),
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
      findUiRef: ref({ open: false }),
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
    commentsEnabledRef,
    commentShortcutRef,
  };
  return {
    ctx: ctx as unknown as EditorConfigContext,
    commentShortcutRef,
    commentsEnabledRef,
    readingModeRef,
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
});

function makeView(selection: { empty: boolean; from: number; to: number }) {
  editorDom = document.createElement("div");
  editorDom.className = "ProseMirror";
  document.body.appendChild(editorDom);
  return {
    state: { doc, selection },
    dom: editorDom,
  } as unknown as EditorInstance["view"];
}

interface EventOptions {
  key?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  altGraph?: boolean;
}

function makeEvent(target: Element, options: EventOptions = {}): KeyboardEvent {
  const {
    keyCode,
    altGraph = false,
    ctrlKey = true,
    altKey = true,
    ...init
  } = options;
  const event = new KeyboardEvent("keydown", {
    key: "m",
    ctrlKey,
    altKey,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  Object.defineProperty(event, "target", { value: target, configurable: true });
  if (keyCode !== undefined) {
    Object.defineProperty(event, "keyCode", { value: keyCode, configurable: true });
  }
  if (altGraph) {
    Object.defineProperty(event, "getModifierState", {
      value: (key: string) => key === "AltGraph",
      configurable: true,
    });
  }
  return event;
}

describe("Ctrl+Alt+M comment shortcut", () => {
  it("creates a selection comment even while the floating toolbar is displayed", () => {
    const view = makeView({ empty: false, from: 1, to: 6 });
    const toolbar = document.createElement("div");
    toolbar.className = "floating-toolbar";
    document.body.appendChild(toolbar);
    const target = document.createElement("span");
    view.dom.appendChild(target);
    const { ctx, commentShortcutRef } = makeContext();
    const handler = getHandler(ctx);
    const event = makeEvent(target);

    expect(handler(view, event)).toBe(true);
    expect(event.defaultPrevented).toBe(true);
    expect(commentShortcutRef.current).toHaveBeenCalledWith({
      kind: "selection",
      from: 1,
      to: 6,
    });
  });

  it("creates a block comment for a collapsed cursor in the current top-level block", () => {
    const view = makeView({ empty: true, from: 9, to: 9 });
    const { ctx, commentShortcutRef } = makeContext();
    const handler = getHandler(ctx);
    const event = makeEvent(view.dom);

    expect(handler(view, event)).toBe(true);
    expect(commentShortcutRef.current).toHaveBeenCalledWith({
      kind: "block",
      blockOrdinal: 1,
    });
  });

  it("ignores IME composition, keyCode 229 and AltGraph", () => {
    const view = makeView({ empty: false, from: 1, to: 6 });
    const { ctx, commentShortcutRef } = makeContext();
    const handler = getHandler(ctx);

    const composing = makeEvent(view.dom, { isComposing: true });
    expect(handler(view, composing)).toBe(false);
    expect(composing.defaultPrevented).toBe(false);

    const imeKeyCode = makeEvent(view.dom, { keyCode: 229 });
    expect(handler(view, imeKeyCode)).toBe(false);
    expect(imeKeyCode.defaultPrevented).toBe(false);

    const altGraph = makeEvent(view.dom, { altGraph: true });
    expect(handler(view, altGraph)).toBe(false);
    expect(altGraph.defaultPrevented).toBe(false);

    expect(commentShortcutRef.current).not.toHaveBeenCalled();
  });

  it("returns false without intercepting when read-only, reading or comments are disabled", () => {
    const view = makeView({ empty: false, from: 1, to: 6 });

    const readOnly = makeContext({ readOnly: true });
    let event = makeEvent(view.dom);
    expect(getHandler(readOnly.ctx)(view, event)).toBe(false);
    expect(event.defaultPrevented).toBe(false);
    expect(readOnly.commentShortcutRef.current).not.toHaveBeenCalled();

    const reading = makeContext();
    reading.readingModeRef.current = true;
    event = makeEvent(view.dom);
    expect(getHandler(reading.ctx)(view, event)).toBe(false);
    expect(event.defaultPrevented).toBe(false);

    const disabled = makeContext();
    disabled.commentsEnabledRef.current = false;
    event = makeEvent(view.dom);
    expect(getHandler(disabled.ctx)(view, event)).toBe(false);
    expect(event.defaultPrevented).toBe(false);

    const noAction = makeContext();
    noAction.commentShortcutRef.current = null;
    event = makeEvent(view.dom);
    expect(getHandler(noAction.ctx)(view, event)).toBe(false);
    expect(event.defaultPrevented).toBe(false);
  });

  it("does not intercept inside overlays or non-editor form targets", () => {
    const view = makeView({ empty: false, from: 1, to: 6 });
    const { ctx, commentShortcutRef } = makeContext();
    const handler = getHandler(ctx);

    const menu = document.createElement("div");
    menu.className = "block-menu";
    const menuButton = document.createElement("button");
    menu.appendChild(menuButton);
    document.body.appendChild(menu);
    let event = makeEvent(menuButton);
    expect(handler(view, event)).toBe(false);
    expect(event.defaultPrevented).toBe(false);

    const modal = document.createElement("div");
    modal.className = "modal-backdrop";
    const modalButton = document.createElement("button");
    modal.appendChild(modalButton);
    document.body.appendChild(modal);
    event = makeEvent(modalButton);
    expect(handler(view, event)).toBe(false);

    const input = document.createElement("input");
    view.dom.appendChild(input);
    event = makeEvent(input);
    expect(handler(view, event)).toBe(false);
    expect(event.defaultPrevented).toBe(false);
    expect(commentShortcutRef.current).not.toHaveBeenCalled();
  });
});
