// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { NodeSelection, TextSelection } from "@tiptap/pm/state";
import { DEFAULT_EDITOR_PREFS, type EditorPrefs } from "../../core/editorPrefs";
import { SmoothCaret } from "./SmoothCaret";

interface FrameEntry {
  id: number;
  callback: FrameRequestCallback;
}

let frameQueue: FrameEntry[] = [];
let cancelledFrames = new Set<number>();
let nextFrameId = 1;

beforeEach(() => {
  frameQueue = [];
  cancelledFrames = new Set();
  nextFrameId = 1;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    const id = nextFrameId;
    nextFrameId += 1;
    frameQueue.push({ id, callback });
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    cancelledFrames.add(id);
  });
});

function flushFrame(): void {
  const batch = frameQueue.splice(0);
  for (const entry of batch) {
    if (cancelledFrames.has(entry.id)) continue;
    entry.callback(16);
  }
}

function flushAllFrames(limit = 8): void {
  let guard = 0;
  while (frameQueue.length > 0 && guard < limit) {
    flushFrame();
    guard += 1;
  }
}

interface Harness {
  editor: Editor;
  layer: HTMLDivElement;
  host: HTMLDivElement;
  prefs: EditorPrefs;
  listeners: Set<(prefs: EditorPrefs) => void>;
  unsubscribe: ReturnType<typeof vi.fn>;
  mediaListeners: Set<() => void>;
  setReducedMotion: (value: boolean) => void;
  coordsAtPos: ReturnType<typeof vi.fn>;
  setPrefs: (patch: Partial<EditorPrefs>) => void;
}

const editors: Editor[] = [];

afterEach(() => {
  for (const editor of editors.splice(0)) {
    const element = editor.options.element as HTMLElement;
    if (!editor.isDestroyed) editor.destroy();
    element.remove();
  }
  frameQueue = [];
  cancelledFrames = new Set();
  nextFrameId = 1;
  vi.restoreAllMocks();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

function makeHarness(
  content: string | Record<string, unknown>,
  initialPrefs: Partial<EditorPrefs> = { smoothCaret: true },
  initialReducedMotion = false,
): Harness {
  const element = document.createElement("div");
  const layer = document.createElement("div");
  layer.className = "noteva-smooth-caret-layer";
  const host = document.createElement("div");
  host.className = "md-editor-scroll";
  document.body.append(element, layer, host);

  const prefs: EditorPrefs = { ...DEFAULT_EDITOR_PREFS, ...initialPrefs };
  const listeners = new Set<(prefs: EditorPrefs) => void>();
  const unsubscribe = vi.fn((listener: (prefs: EditorPrefs) => void) => {
    listeners.delete(listener);
  });
  const subscribePrefs = vi.fn((listener: (prefs: EditorPrefs) => void) => {
    listeners.add(listener);
    return () => unsubscribe(listener);
  });

  let reducedMotion = initialReducedMotion;
  const mediaListeners = new Set<() => void>();
  window.matchMedia = vi.fn(() => ({
    get matches() {
      return reducedMotion;
    },
    media: "(prefers-reduced-motion: reduce)",
    addEventListener: (_type: string, listener: () => void) => {
      mediaListeners.add(listener);
    },
    removeEventListener: (_type: string, listener: () => void) => {
      mediaListeners.delete(listener);
    },
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;

  const editor = new Editor({
    element,
    extensions: [
      StarterKit,
      SmoothCaret.configure({
        getPrefs: () => prefs,
        getLayer: () => layer,
        getHost: () => host,
        subscribePrefs,
      }),
    ],
    content,
  });
  editors.push(editor);

  const coordsAtPos = vi.fn((_pos: number) => ({
    left: 10,
    top: 20,
    bottom: 36,
    right: 12,
  }));
  vi.spyOn(editor.view, "coordsAtPos").mockImplementation(
    (pos: number) =>
      coordsAtPos(pos) as ReturnType<Editor["view"]["coordsAtPos"]>,
  );
  vi.spyOn(editor.view, "hasFocus").mockReturnValue(true);

  return {
    editor,
    layer,
    host,
    prefs,
    listeners,
    unsubscribe,
    mediaListeners,
    setReducedMotion: (value: boolean) => {
      reducedMotion = value;
    },
    coordsAtPos,
    setPrefs: (patch: Partial<EditorPrefs>) => {
      Object.assign(prefs, patch);
      for (const listener of Array.from(listeners)) listener(prefs);
    },
  };
}

function caret(layer: HTMLElement): HTMLElement | null {
  return layer.querySelector<HTMLElement>(".noteva-smooth-caret");
}

describe("SmoothCaret extension", () => {
  it("renders a positioned overlay and marks the host when enabled", () => {
    const h = makeHarness("<p>hello</p>");
    expect(caret(h.layer)).toBeNull();
    flushFrame();
    const node = caret(h.layer);
    expect(node).not.toBeNull();
    expect(node?.classList.contains("is-hidden")).toBe(false);
    expect(node?.style.transform).toBe("translate3d(10px, 20px, 0)");
    expect(node?.style.height).toBe("16px");
    expect(h.host.classList.contains("noteva-smooth-caret-on")).toBe(true);
  });

  it("stays hidden when the preference is off", () => {
    const h = makeHarness("<p>hello</p>", { smoothCaret: false });
    flushAllFrames();
    const node = caret(h.layer);
    expect(node?.classList.contains("is-hidden") ?? true).toBe(true);
    expect(h.host.classList.contains("noteva-smooth-caret-on")).toBe(false);
  });

  it("toggles live when the preference changes", () => {
    const h = makeHarness("<p>hello</p>", { smoothCaret: false });
    flushAllFrames();
    h.setPrefs({ smoothCaret: true });
    flushFrame();
    expect(caret(h.layer)?.classList.contains("is-hidden")).toBe(false);
    expect(h.host.classList.contains("noteva-smooth-caret-on")).toBe(true);

    h.setPrefs({ smoothCaret: false });
    flushFrame();
    expect(caret(h.layer)?.classList.contains("is-hidden")).toBe(true);
    expect(h.host.classList.contains("noteva-smooth-caret-on")).toBe(false);
  });

  it("hides on blur and restores on focus without losing the overlay node", () => {
    const h = makeHarness("<p>hello</p>");
    flushFrame();
    const node = caret(h.layer);
    h.editor.view.dom.dispatchEvent(new FocusEvent("blur"));
    expect(node?.classList.contains("is-hidden")).toBe(true);
    expect(h.host.classList.contains("noteva-smooth-caret-on")).toBe(false);

    h.editor.view.dom.dispatchEvent(new FocusEvent("focus"));
    flushFrame();
    expect(caret(h.layer)).toBe(node);
    expect(node?.classList.contains("is-hidden")).toBe(false);
    expect(h.host.classList.contains("noteva-smooth-caret-on")).toBe(true);
  });

  it("hides for non-collapsed and node selections", () => {
    const h = makeHarness("<p>hello</p>");
    flushFrame();
    h.editor.view.dispatch(
      h.editor.state.tr.setSelection(
        TextSelection.create(h.editor.state.doc, 1, 4),
      ),
    );
    flushFrame();
    expect(caret(h.layer)?.classList.contains("is-hidden")).toBe(true);
    expect(h.host.classList.contains("noteva-smooth-caret-on")).toBe(false);

    const divider = makeHarness(
      {
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "a" }] },
          { type: "horizontalRule" },
          { type: "paragraph", content: [{ type: "text", text: "b" }] },
        ],
      },
      { smoothCaret: true },
    );
    flushAllFrames();
    expect(caret(divider.layer)?.classList.contains("is-hidden")).toBe(false);
    const hrPos = divider.editor.state.doc.child(0).nodeSize;
    divider.editor.view.dispatch(
      divider.editor.state.tr.setSelection(
        NodeSelection.create(divider.editor.state.doc, hrPos),
      ),
    );
    flushFrame();
    expect(caret(divider.layer)?.classList.contains("is-hidden")).toBe(true);
  });

  it("disables itself when prefers-reduced-motion is active and re-enables on change", () => {
    const h = makeHarness("<p>hello</p>", { smoothCaret: true }, true);
    flushAllFrames();
    expect(caret(h.layer)).toBeNull();
    expect(h.host.classList.contains("noteva-smooth-caret-on")).toBe(false);

    h.setReducedMotion(false);
    for (const listener of Array.from(h.mediaListeners)) listener();
    flushAllFrames();
    expect(caret(h.layer)?.classList.contains("is-hidden")).toBe(false);
    expect(h.host.classList.contains("noteva-smooth-caret-on")).toBe(true);
  });

  it("retries once when caret coordinates are not measurable yet", () => {
    const h = makeHarness("<p>hello</p>");
    h.coordsAtPos.mockImplementationOnce(() => {
      throw new Error("not laid out");
    });
    flushFrame();
    expect(caret(h.layer)?.classList.contains("is-hidden")).toBe(true);
    expect(frameQueue.length).toBe(1);
    flushFrame();
    expect(caret(h.layer)?.classList.contains("is-hidden")).toBe(false);
    expect(h.host.classList.contains("noteva-smooth-caret-on")).toBe(true);
  });

  it("stops retrying when coordinates stay invalid", () => {
    const h = makeHarness("<p>hello</p>");
    h.coordsAtPos.mockReturnValue({ left: 0, top: 0, bottom: 0, right: 0 });
    flushAllFrames(6);
    expect(caret(h.layer)?.classList.contains("is-hidden")).toBe(true);
    expect(h.host.classList.contains("noteva-smooth-caret-on")).toBe(false);
    expect(h.coordsAtPos).toHaveBeenCalledTimes(2);
  });

  it("suspends while composing and resumes afterwards", () => {
    const h = makeHarness("<p>hello</p>");
    flushFrame();
    h.editor.view.dom.dispatchEvent(new CompositionEvent("compositionstart"));
    expect(caret(h.layer)?.classList.contains("is-hidden")).toBe(true);
    h.editor.view.dom.dispatchEvent(new CompositionEvent("compositionend"));
    flushFrame();
    expect(caret(h.layer)?.classList.contains("is-hidden")).toBe(false);
  });

  it("uses the tracking class during scroll and clears it on the next frame", () => {
    const h = makeHarness("<p>hello</p>");
    flushFrame();
    window.dispatchEvent(new Event("scroll"));
    flushFrame();
    expect(caret(h.layer)?.classList.contains("is-tracking")).toBe(true);
    expect(frameQueue.length).toBe(1);
    flushAllFrames();
    expect(caret(h.layer)?.classList.contains("is-tracking")).toBe(false);
  });

  it("flags movement between positions and removes everything on destroy", () => {
    const h = makeHarness("<p>hello</p>");
    flushFrame();
    const node = caret(h.layer);
    h.coordsAtPos.mockReturnValue({ left: 48, top: 20, bottom: 36, right: 50 });
    h.editor.commands.setTextSelection(3);
    flushFrame();
    expect(node?.style.transform).toBe("translate3d(48px, 20px, 0)");
    expect(node?.classList.contains("is-moving")).toBe(true);

    h.editor.destroy();
    editors.pop();
    expect(caret(h.layer)).toBeNull();
    expect(h.host.classList.contains("noteva-smooth-caret-on")).toBe(false);
    expect(h.unsubscribe).toHaveBeenCalled();
    expect(h.mediaListeners.size).toBe(0);
  });
});
