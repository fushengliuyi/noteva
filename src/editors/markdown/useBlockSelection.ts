import {
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import { isKeyRecording } from "../../core/keyRecording";
import type { JSONContent } from "@tiptap/react";
import { DOMParser as PMDOMParser } from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import {
  NOTEVA_MARKDOWN_MIME,
  NOTEVA_MARKDOWN_MIME_WEB,
  buildBlockClipboardPayload,
  extractMarkdownCarrier,
  readNotevaMarkdownFromTransfer,
  selectedNodesToMarkdown,
  withMarkdownCarrier,
  type BlockClipboardPayload,
} from "../../core/blockClipboard";
import type { DocumentHeading } from "../../core/exportUtils";
import { normalizeClipboardHtml } from "../../core/clipboardHtml";
import {
  buildRenderedBodyHtmlFromMarkdown,
  preloadMathRenderer,
  renderMathInHtml,
  renderMathInHtmlSync,
} from "../../core/exportUtils";
import { markdownToHtml } from "../../core/markdownCodec";
import { looksLikeMarkdown } from "../../core/markdownPaste";
import {
  blockRangePositions,
  indexAtPosition,
  normalizeBlockRange,
  rangeFromHandleClick,
  selectAllBlocks,
  stepBlockRange,
  type BlockRange,
} from "../BlockRangeSelection";
import { imageOptionsForPath, type EditorInstance } from "./helpers";
import type { BlockAnchor, BlockSelectionRect } from "./types";

export interface BlockSelectionApi {
  selection: BlockRange | null;
  active: boolean;
  activeRef: MutableRefObject<boolean>;
  selectionRef: MutableRefObject<BlockRange | null>;
  overlayRects: BlockSelectionRect[];
  clear: () => void;
  copySelection: () => boolean;
  cutSelection: () => boolean;
  deleteSelection: () => boolean;
  copyEvent: (event: ClipboardEvent) => boolean;
  cutEvent: (event: ClipboardEvent) => boolean;
  handlePaste: (event: ClipboardEvent) => boolean;
  handleKeyDown: (view: EditorView, event: KeyboardEvent) => boolean;
  handleEditorBlur: (related: EventTarget | null) => void;
  handleGutterPointerDown: (event: React.PointerEvent<HTMLDivElement>) => boolean;
  handleGutterPointerMove: (event: React.PointerEvent<HTMLDivElement>) => void;
  handleGutterPointerUp: (event: React.PointerEvent<HTMLDivElement>) => void;
  handleGutterPointerCancel: (event: React.PointerEvent<HTMLDivElement>) => void;
  handleGutterLostPointerCapture: (
    event: React.PointerEvent<HTMLDivElement>,
  ) => void;
  isGutterGestureActive: () => boolean;
  handleHandleModifierClick: (
    clickedIndex: number,
    modifiers: { modifier: boolean; shift: boolean },
  ) => void;
  clearAndPlacePasteCursor: () => void;
}

interface UseBlockSelectionOptions {
  editor: EditorInstance | null;
  editorRef: MutableRefObject<EditorInstance | null>;
  scrollWrapRef: MutableRefObject<HTMLDivElement | null>;
  visible: boolean;
  docKey: string;
  isReadOnly: boolean;
  readingMode: boolean;
  immersiveFocus: boolean;
  docPathRef: MutableRefObject<string | null>;
  plainPasteRef: MutableRefObject<boolean>;
  focusDocEnd: () => void;
  setBlockMenu: Dispatch<SetStateAction<BlockAnchor | null>>;
  isBlockMenuOpen: () => boolean;
}

interface TopBlock {
  el: HTMLElement;
  pos: number;
  nodeSize: number;
  index: number;
}

interface GestureState {
  pointerId: number;
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  pending: boolean;
  active: boolean;
  anchorIndex: number;
}

interface CachedPayload {
  fromIndex: number;
  toIndex: number;
  doc: unknown;
  markdown: string;
  html: string;
}

const DRAG_THRESHOLD = 5;
const EDGE_SCROLL = 56;

function sameRange(a: BlockRange | null, b: BlockRange | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.anchorIndex === b.anchorIndex &&
    a.headIndex === b.headIndex &&
    a.fromIndex === b.fromIndex &&
    a.toIndex === b.toIndex
  );
}

function containsRange(range: BlockRange | null, index: number): boolean {
  return Boolean(
    range && index >= range.fromIndex && index <= range.toIndex,
  );
}

function prefersReducedMotion(): boolean {
  try {
    return (
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    );
  } catch {
    return false;
  }
}

function nodesContainMath(nodes: JSONContent[]): boolean {
  let found = false;
  const visit = (node: JSONContent) => {
    if (found) return;
    if (node.type === "mathInline" || node.type === "mathBlock") {
      found = true;
      return;
    }
    for (const child of node.content ?? []) visit(child);
  };
  nodes.forEach(visit);
  return found;
}

/** Top-level headings in the same shape/content the editor TOC renders. */
function documentHeadingsForDoc(
  doc: EditorInstance["state"]["doc"],
): DocumentHeading[] {
  const headings: DocumentHeading[] = [];
  doc.forEach((node) => {
    if (node.type.name !== "heading") return;
    const text = node.textContent.trim();
    if (!text) return;
    const rawLevel = Number(node.attrs.level ?? 1);
    const level = Math.min(6, Math.max(1, Math.trunc(rawLevel) || 1));
    headings.push({ level, text });
  });
  return headings;
}

export function useBlockSelection({
  editor,
  editorRef,
  scrollWrapRef,
  visible,
  docKey,
  isReadOnly,
  readingMode,
  immersiveFocus,
  docPathRef,
  plainPasteRef,
  focusDocEnd,
  setBlockMenu,
  isBlockMenuOpen,
}: UseBlockSelectionOptions): BlockSelectionApi {
  const [selection, setSelectionState] = useState<BlockRange | null>(null);
  const selectionRef = useRef<BlockRange | null>(null);
  const activeRef = useRef(false);
  const [overlayRects, setOverlayRects] = useState<BlockSelectionRect[]>([]);
  const scheduleOverlayRef = useRef<() => void>(() => {});

  const gestureRef = useRef<GestureState | null>(null);
  const gutterPointerActiveRef = useRef(false);
  const portalPointerDownRef = useRef(false);
  const clipboardEventHandledRef = useRef(false);
  const clipboardBridgeRef = useRef(false);
  const autoScrollRafRef = useRef<number | null>(null);
  const autoScrollLastFrameRef = useRef(0);
  const autoScrollReducedLastRef = useRef(0);
  const autoScrollAccumRef = useRef(0);
  const payloadCacheRef = useRef<CachedPayload | null>(null);

  const topBlocks = (): TopBlock[] => {
    const instance = editorRef.current;
    if (!instance || instance.isDestroyed) return [];
    const blocks: TopBlock[] = [];
    instance.state.doc.forEach((node, offset, index) => {
      let dom: Node | null = null;
      try {
        dom = instance.view.nodeDOM(offset);
      } catch {
        dom = null;
      }
      if (dom instanceof HTMLElement) {
        blocks.push({
          el: dom,
          pos: offset,
          nodeSize: node.nodeSize,
          index,
        });
      }
    });
    return blocks;
  };

  const blockIndexAtPoint = (clientY: number): number | null => {
    const instance = editorRef.current;
    if (!instance || instance.isDestroyed) return null;
    const blocks = topBlocks();
    if (blocks.length === 0) {
      return instance.state.doc.childCount > 0 ? 0 : null;
    }
    let best: { index: number; dist: number; top: number } | null = null;
    for (const block of blocks) {
      const rect = block.el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      const dist =
        clientY < rect.top
          ? rect.top - clientY
          : clientY > rect.bottom
            ? clientY - rect.bottom
            : 0;
      if (
        best === null ||
        dist < best.dist - 0.001 ||
        (Math.abs(dist - best.dist) <= 0.001 && rect.top < best.top)
      ) {
        best = { index: block.index, dist, top: rect.top };
      }
    }
    if (best) return best.index;
    return instance.state.doc.childCount > 0 ? 0 : null;
  };

  const computeOverlayRects = (range: BlockRange): BlockSelectionRect[] => {
    const instance = editorRef.current;
    const scroll = scrollWrapRef.current;
    if (!instance || instance.isDestroyed || !scroll) return [];
    const doc = instance.state.doc;
    if (
      range.fromIndex < 0 ||
      range.toIndex >= doc.childCount ||
      range.toIndex < range.fromIndex
    ) {
      return [];
    }
    const scrollRect = scroll.getBoundingClientRect();
    const proseRect = instance.view.dom.getBoundingClientRect();
    const left = Math.max(scrollRect.left, proseRect.left - 6);
    const right = Math.min(scrollRect.right, proseRect.right + 6);
    if (right <= left) return [];
    const blocks = topBlocks();
    const byIndex = new Map<number, TopBlock>();
    blocks.forEach((block) => byIndex.set(block.index, block));
    const rects: BlockSelectionRect[] = [];
    for (let index = range.fromIndex; index <= range.toIndex; index += 1) {
      const block = byIndex.get(index);
      if (!block) continue;
      const rect = block.el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      const node = doc.child(index);
      const emptyParagraph =
        node.type.name === "paragraph" && node.content.size === 0;
      const horizontalRule = node.type.name === "horizontalRule";
      let top = rect.top - 3;
      let bottom = rect.bottom + 3;
      if (emptyParagraph) {
        // Empty paragraphs render as a quiet 20px strip around rect.top.
        top = rect.top - 10;
        bottom = rect.top + 10;
      } else if (horizontalRule) {
        top = rect.top - 4;
        bottom = rect.bottom + 4;
        if (bottom - top < 20) {
          top = rect.top - 10;
          bottom = rect.top + 10;
        }
      }
      // Clip vertically to the scroll viewport so a partially scrolled block
      // never paints its highlight over the tab bar / chrome.
      top = Math.max(top, scrollRect.top);
      bottom = Math.min(bottom, scrollRect.bottom);
      if (bottom - top <= 0) continue;
      rects.push({
        index,
        pos: block.pos,
        left,
        top,
        width: right - left,
        height: bottom - top,
      });
    }
    return rects;
  };

  const clearSelectingClass = () => {
    scrollWrapRef.current?.classList.remove("is-block-selecting");
  };

  const stopAutoScroll = () => {
    if (autoScrollRafRef.current !== null) {
      window.cancelAnimationFrame(autoScrollRafRef.current);
      autoScrollRafRef.current = null;
    }
    autoScrollLastFrameRef.current = 0;
    autoScrollReducedLastRef.current = 0;
    autoScrollAccumRef.current = 0;
  };

  const releaseCapture = (pointerId: number) => {
    const el = scrollWrapRef.current;
    if (!el) return;
    try {
      if (el.hasPointerCapture?.(pointerId)) el.releasePointerCapture(pointerId);
    } catch {
      // Capture may already be gone after pointercancel.
    }
  };

  const cancelGesture = () => {
    const gesture = gestureRef.current;
    if (gesture) releaseCapture(gesture.pointerId);
    gestureRef.current = null;
    gutterPointerActiveRef.current = false;
    stopAutoScroll();
    clearSelectingClass();
  };

  const focusEditor = () => {
    const instance = editorRef.current;
    if (!instance || instance.isDestroyed) return;
    try {
      instance.view.focus();
    } catch {
      // Detached views ignore focus.
    }
  };

  const emitSelectionUpdate = () => {
    const instance = editorRef.current;
    if (!instance || instance.isDestroyed) return;
    try {
      instance.emit("selectionUpdate", {
        editor: instance,
        transaction: instance.state.tr,
      });
    } catch {
      // Non-TipTap test views do not implement emit.
    }
  };

  const clear = () => {
    const hadSelection = selectionRef.current !== null;
    cancelGesture();
    stopAutoScroll();
    payloadCacheRef.current = null;
    selectionRef.current = null;
    activeRef.current = false;
    setSelectionState(null);
    setOverlayRects((prev) => (prev.length ? [] : prev));
    if (!hadSelection) return;
    setBlockMenu(null);
    // Restore the text toolbar if the unchanged PM selection is non-empty.
    queueMicrotask(() => {
      if (selectionRef.current) return;
      if (isBlockMenuOpen()) return;
      emitSelectionUpdate();
    });
  };

  const updateRange = (next: BlockRange | null) => {
    const prev = selectionRef.current;
    if (sameRange(prev, next)) return;
    selectionRef.current = next;
    activeRef.current = next !== null;
    if (next === null) payloadCacheRef.current = null;
    setSelectionState(next);
  };

  // --- Overlay rectangles: rAF-coalesced recompute on scroll/resize/folds ---
  useEffect(() => {
    if (!editor || !visible) {
      scheduleOverlayRef.current = () => {};
      return;
    }
    let frame = 0;
    const schedule = () => {
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        const range = selectionRef.current;
        if (!range) {
          setOverlayRects((prev) => (prev.length ? [] : prev));
          return;
        }
        const next = computeOverlayRects(range);
        setOverlayRects((prev) => {
          if (prev.length === next.length) {
            const same = prev.every((rect, index) => {
              const other = next[index];
              return (
                rect.index === other.index &&
                rect.pos === other.pos &&
                Math.abs(rect.left - other.left) < 0.5 &&
                Math.abs(rect.top - other.top) < 0.5 &&
                Math.abs(rect.width - other.width) < 0.5 &&
                Math.abs(rect.height - other.height) < 0.5
              );
            });
            if (same) return prev;
          }
          return next;
        });
      });
    };
    scheduleOverlayRef.current = schedule;
    const wrap = scrollWrapRef.current;
    wrap?.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    const observer =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
    if (observer && wrap) {
      observer.observe(wrap);
      const sheet = wrap.querySelector(".md-editor-sheet");
      if (sheet instanceof HTMLElement) observer.observe(sheet);
      if (editor.view.dom instanceof HTMLElement) observer.observe(editor.view.dom);
    }
    const onTransaction = () => schedule();
    editor.on("transaction", onTransaction);
    const fonts = (document as Document & { fonts?: FontFaceSet }).fonts;
    if (fonts?.ready?.then) {
      void fonts.ready.then(() => schedule()).catch(() => {});
    }
    schedule();
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      wrap?.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      observer?.disconnect();
      editor.off("transaction", onTransaction);
      scheduleOverlayRef.current = () => {};
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, visible]);

  useEffect(() => {
    scheduleOverlayRef.current();
  }, [selection]);

  // Any document change invalidates index ranges immediately.
  useEffect(() => {
    if (!editor) return;
    const onTransaction = (payload: { transaction: { docChanged: boolean } }) => {
      if (payload.transaction.docChanged) clear();
    };
    editor.on("transaction", onTransaction);
    return () => {
      editor.off("transaction", onTransaction);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor]);

  // Mode / tab / visibility boundaries always drop the transient selection.
  useEffect(() => {
    clear();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docKey]);

  useEffect(() => {
    if (!visible) clear();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]);

  useEffect(() => {
    clear();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isReadOnly, readingMode, immersiveFocus]);

  // Unmount: stop any in-flight drag/auto-scroll loop and strip the cursor
  // class so switching to source view never leaves a ghost listener behind.
  useEffect(
    () => () => {
      cancelGesture();
      stopAutoScroll();
      clearSelectingClass();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  useEffect(() => {
    const onWindowBlur = () => {
      if (selectionRef.current) clear();
    };
    window.addEventListener("blur", onWindowBlur);
    return () => window.removeEventListener("blur", onWindowBlur);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const releasePortalPointer = () => {
      portalPointerDownRef.current = false;
    };
    const onDocPointerDown = (event: PointerEvent) => {
      portalPointerDownRef.current = false;
      const target = event.target;
      const element =
        target instanceof Element
          ? target
          : target instanceof Node
            ? target.parentElement
            : null;
      if (
        element?.closest(
          ".block-menu, .block-handle, .fold-anchor, .table-controls-layer, .table-drag-indicator, .comment-hover-card, .comment-margin-layer, .comment-margin-marker",
        )
      ) {
        // Keep the range alive across the focus shift that follows a click on
        // the portal handle/menu (onBlur may report a null relatedTarget).
        portalPointerDownRef.current = true;
        return;
      }
      if (!selectionRef.current) return;
      const wrap = scrollWrapRef.current;
      if (wrap && target instanceof Node && wrap.contains(target)) return;
      clear();
    };
    document.addEventListener("pointerdown", onDocPointerDown, true);
    document.addEventListener("pointerup", releasePortalPointer, true);
    document.addEventListener("pointercancel", releasePortalPointer, true);
    return () => {
      document.removeEventListener("pointerdown", onDocPointerDown, true);
      document.removeEventListener("pointerup", releasePortalPointer, true);
      document.removeEventListener("pointercancel", releasePortalPointer, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Warm KaTeX once when the document contains math so synchronous copy can
  // render MathML on the first attempt.
  useEffect(() => {
    if (!editor) return;
    let hasMath = false;
    editor.state.doc.descendants((node) => {
      if (node.type.name === "mathInline" || node.type.name === "mathBlock") {
        hasMath = true;
        return false;
      }
      return true;
    });
    if (hasMath) void preloadMathRenderer();
  }, [editor]);

  // Prepare a math-rendered payload asynchronously for the active selection;
  // `copy`/`cut` events use it if KaTeX has not loaded yet.
  useEffect(() => {
    const instance = editorRef.current;
    if (!selection || !instance || instance.isDestroyed) {
      payloadCacheRef.current = null;
      return;
    }
    const doc = instance.state.doc;
    if (
      selection.toIndex >= doc.childCount ||
      selection.fromIndex < 0
    ) {
      payloadCacheRef.current = null;
      return;
    }
    const nodes: JSONContent[] = [];
    for (let i = selection.fromIndex; i <= selection.toIndex; i += 1) {
      nodes.push(doc.child(i).toJSON());
    }
    if (!nodesContainMath(nodes)) {
      payloadCacheRef.current = null;
      return;
    }
    let cancelled = false;
    const fromIndex = selection.fromIndex;
    const toIndex = selection.toIndex;
    void (async () => {
      try {
            const markdown = selectedNodesToMarkdown(nodes);
        const base = buildRenderedBodyHtmlFromMarkdown(
          markdown,
          documentHeadingsForDoc(doc),
        );
        const html = await renderMathInHtml(base);
        if (cancelled) return;
        const current = selectionRef.current;
        if (
          current &&
          current.fromIndex === fromIndex &&
          current.toIndex === toIndex &&
          editorRef.current?.state.doc === doc
        ) {
          payloadCacheRef.current = {
            fromIndex,
            toIndex,
            doc,
            markdown,
            html,
          };
        }
      } catch {
        // Keep the synchronous placeholder fallback.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [selection, editorRef]);

  const selectedNodesForRange = (
    instance: EditorInstance,
    range: BlockRange,
  ): JSONContent[] | null => {
    const doc = instance.state.doc;
    if (
      range.fromIndex < 0 ||
      range.toIndex >= doc.childCount ||
      range.toIndex < range.fromIndex
    ) {
      return null;
    }
    const nodes: JSONContent[] = [];
    for (let i = range.fromIndex; i <= range.toIndex; i += 1) {
      nodes.push(doc.child(i).toJSON());
    }
    return nodes;
  };

  const buildPayloadForRange = (
    instance: EditorInstance,
    range: BlockRange,
  ): BlockClipboardPayload | null => {
    const nodes = selectedNodesForRange(instance, range);
    if (!nodes) return null;
    const doc = instance.state.doc;
    const documentHeadings = documentHeadingsForDoc(doc);
    return buildBlockClipboardPayload(
      nodes,
      (markdown) => {
        const base = buildRenderedBodyHtmlFromMarkdown(markdown, documentHeadings);
        const sync = renderMathInHtmlSync(base);
        if (sync !== null) return sync;
        const cached = payloadCacheRef.current;
        if (
          cached &&
          cached.fromIndex === range.fromIndex &&
          cached.toIndex === range.toIndex &&
          cached.doc === doc &&
          cached.markdown === markdown
        ) {
          return cached.html;
        }
        return base;
      },
      { documentHeadings },
    );
  };

  const writePayloadToTransfer = (
    transfer: DataTransfer,
    payload: BlockClipboardPayload,
  ) => {
    const write = (type: string, value: string) => {
      try {
        transfer.setData(type, value);
      } catch {
        // Unsupported MIME type on this platform; the others still write.
      }
    };
    write("text/plain", payload.text);
    write("text/html", payload.html);
    write(NOTEVA_MARKDOWN_MIME, payload.markdown);
    write(NOTEVA_MARKDOWN_MIME_WEB, payload.markdown);
    let readBack = "";
    try {
      readBack =
        transfer.getData(NOTEVA_MARKDOWN_MIME) ||
        transfer.getData(NOTEVA_MARKDOWN_MIME_WEB) ||
        "";
    } catch {
      readBack = "";
    }
    if (readBack !== payload.markdown) {
      write("text/html", withMarkdownCarrier(payload.html, payload.markdown));
    }
  };

  const copyEvent = (event: ClipboardEvent): boolean => {
    const instance = editorRef.current;
    const range = selectionRef.current;
    if (!instance || !range) return false;
    const payload = buildPayloadForRange(instance, range);
    if (!payload) return false;
    event.preventDefault();
    const transfer = event.clipboardData;
    if (transfer) writePayloadToTransfer(transfer, payload);
    clipboardEventHandledRef.current = true;
    return true;
  };

  const deleteRange = (range: BlockRange): boolean => {
    const instance = editorRef.current;
    if (!instance || instance.isDestroyed) return false;
    if (isReadOnly || readingMode || !instance.isEditable) return false;
    const doc = instance.state.doc;
    if (
      range.fromIndex < 0 ||
      range.toIndex >= doc.childCount ||
      range.toIndex < range.fromIndex
    ) {
      clear();
      return false;
    }
    const { fromPos, toPos } = blockRangePositions(doc, range);
    const { tr } = instance.state;
    tr.delete(fromPos, toPos);
    if (tr.doc.childCount === 0) {
      tr.insert(0, instance.state.schema.nodes.paragraph.create());
    }
    const target = Math.min(fromPos, tr.doc.content.size);
    tr.setSelection(TextSelection.near(tr.doc.resolve(target)));
    tr.scrollIntoView();
    instance.view.dispatch(tr);
    clear();
    focusEditor();
    return true;
  };

  const cutEvent = (event: ClipboardEvent): boolean => {
    const instance = editorRef.current;
    const range = selectionRef.current;
    if (!instance || !range) return false;
    const payload = buildPayloadForRange(instance, range);
    if (!payload) return false;
    event.preventDefault();
    const transfer = event.clipboardData;
    if (transfer) writePayloadToTransfer(transfer, payload);
    clipboardEventHandledRef.current = true;
    if (isReadOnly || readingMode) {
      // Read-only / reading: Ctrl+X behaves as copy; the document is untouched.
      focusEditor();
      return true;
    }
    deleteRange(range);
    return true;
  };

  const deleteSelection = (): boolean => {
    const range = selectionRef.current;
    if (!range) return false;
    return deleteRange(range);
  };

  /**
   * Trigger the browser `copy`/`cut` event through execCommand. If the editor
   * is not focusable (read-only/reading) and no event fires, borrow a temporary
   * offscreen textarea just long enough to dispatch the same clipboard event;
   * the document-level fallback still owns the payload write.
   */
  const triggerExecCopy = (kind: "copy" | "cut"): boolean => {
    if (!selectionRef.current) return false;
    focusEditor();
    try {
      if (typeof document.execCommand === "function") {
        clipboardEventHandledRef.current = false;
        document.execCommand(kind);
        if (clipboardEventHandledRef.current) return true;
      }
    } catch {
      // Ignore unsupported execCommand; try the bridge below.
    }
    const bridge = document.createElement("textarea");
    bridge.setAttribute("data-noteva-copy-bridge", "1");
    bridge.setAttribute("aria-hidden", "true");
    bridge.tabIndex = -1;
    bridge.value = " ";
    bridge.style.position = "fixed";
    bridge.style.left = "-9999px";
    bridge.style.top = "0";
    bridge.style.width = "1px";
    bridge.style.height = "1px";
    bridge.style.opacity = "0";
    bridge.style.pointerEvents = "none";
    clipboardBridgeRef.current = true;
    document.body.appendChild(bridge);
    try {
      bridge.focus({ preventScroll: true });
      bridge.select();
      clipboardEventHandledRef.current = false;
      document.execCommand(kind);
      return clipboardEventHandledRef.current;
    } catch {
      return false;
    } finally {
      bridge.remove();
      clipboardBridgeRef.current = false;
    }
  };

  const copySelection = (): boolean => triggerExecCopy("copy");
  const cutSelection = (): boolean => {
    if (!selectionRef.current) return false;
    if (isReadOnly || readingMode) return triggerExecCopy("copy");
    return triggerExecCopy("cut");
  };

  // Document-level fallback for non-editable / body-focused copy & cut.
  useEffect(() => {
    const isForeignFormField = (target: EventTarget | null) => {
      if (!(target instanceof Element)) return false;
      if (!target.closest("input, textarea, select")) return false;
      return !target.closest("[data-noteva-copy-bridge]");
    };
    const onCopy = (event: ClipboardEvent) => {
      if (event.defaultPrevented || !selectionRef.current) return;
      if (isForeignFormField(event.target)) return;
      copyEvent(event);
    };
    const onCut = (event: ClipboardEvent) => {
      if (event.defaultPrevented || !selectionRef.current) return;
      if (isForeignFormField(event.target)) return;
      cutEvent(event);
    };
    document.addEventListener("copy", onCopy);
    document.addEventListener("cut", onCut);
    return () => {
      document.removeEventListener("copy", onCopy);
      document.removeEventListener("cut", onCut);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const plainTextToParagraphNodes = (text: string) => {
    const instance = editorRef.current;
    if (!instance) return [];
    const schema = instance.state.schema;
    const paragraph = schema.nodes.paragraph;
    return text.split(/\r?\n/).map((line) =>
      line.length > 0
        ? paragraph.create(null, schema.text(line))
        : paragraph.create(),
    );
  };

  const replaceRangeWithContent = (
    range: BlockRange,
    content: ReturnType<typeof plainTextToParagraphNodes> | ReturnType<PMDOMParser["parse"]>["content"],
  ): boolean => {
    const instance = editorRef.current;
    if (!instance || instance.isDestroyed) return false;
    if (isReadOnly || readingMode || !instance.isEditable) return false;
    const doc = instance.state.doc;
    if (
      range.fromIndex < 0 ||
      range.toIndex >= doc.childCount ||
      range.toIndex < range.fromIndex
    ) {
      clear();
      return false;
    }
    const fragment = "toJSON" in content
      ? content
      : // Array of ProseMirror nodes → Fragment (nodeSize preserved).
        (() => {
          const nodes = content as ReturnType<typeof plainTextToParagraphNodes>;
          if (nodes.length === 0) return null;
          let json = { type: "doc", content: nodes.map((node) => node.toJSON()) };
          return instance.state.schema.nodeFromJSON(json).content;
        })();
    if (!fragment || fragment.size === 0) return false;
    const { fromPos, toPos } = blockRangePositions(doc, range);
    const insertedSize = fragment.size;
    const { tr } = instance.state;
    tr.replaceWith(fromPos, toPos, fragment);
    if (tr.doc.childCount === 0) {
      tr.insert(0, instance.state.schema.nodes.paragraph.create());
    }
    const target = Math.min(fromPos + insertedSize, tr.doc.content.size);
    tr.setSelection(TextSelection.near(tr.doc.resolve(target)));
    tr.scrollIntoView();
    instance.view.dispatch(tr);
    clear();
    focusEditor();
    return true;
  };

  const parseHtmlToContent = (html: string) => {
    const instance = editorRef.current;
    if (!instance) return null;
    const dom = document.createElement("div");
    dom.innerHTML = html;
    try {
      const parser = PMDOMParser.fromSchema(instance.state.schema);
      const parsed = parser.parse(dom);
      return parsed.content;
    } catch {
      return null;
    }
  };

  const handlePaste = (event: ClipboardEvent): boolean => {
    const instance = editorRef.current;
    const range = selectionRef.current;
    if (!instance || !range) return false;
    event.preventDefault();
    if (isReadOnly || readingMode) return true;
    const transfer = event.clipboardData;
    if (!transfer) return true;
    const plainPaste = plainPasteRef.current;
    plainPasteRef.current = false;
    const plain = transfer.getData("text/plain") ?? "";

    if (plainPaste) {
      if (!plain) return true;
      const nodes = plainTextToParagraphNodes(plain);
      replaceRangeWithContent(range, nodes);
      return true;
    }

    const types = Array.from(transfer.types ?? []);
    const customMarkdown = readNotevaMarkdownFromTransfer(
      (type) => transfer.getData(type) ?? "",
      types,
    );
    if (customMarkdown) {
      const html = markdownToHtml(
        customMarkdown,
        imageOptionsForPath(docPathRef.current),
      );
      const content = parseHtmlToContent(html);
      if (content && content.size > 0) {
        replaceRangeWithContent(range, content);
        return true;
      }
    }

    const html = transfer.getData("text/html") ?? "";
    if (html.trim()) {
      const extracted = extractMarkdownCarrier(html);
      if (extracted.markdown) {
        const mdHtml = markdownToHtml(
          extracted.markdown,
          imageOptionsForPath(docPathRef.current),
        );
        const content = parseHtmlToContent(mdHtml);
        if (content && content.size > 0) {
          replaceRangeWithContent(range, content);
          return true;
        }
      }
      const fallbackHtml = extracted.htmlWithoutCarrier;
      const normalized = normalizeClipboardHtml(fallbackHtml);
      if (normalized && normalized.trim()) {
        const content = parseHtmlToContent(normalized);
        if (content && content.size > 0) {
          replaceRangeWithContent(range, content);
          return true;
        }
      }
    }

    if (plain.trim()) {
      if (looksLikeMarkdown(plain)) {
        const mdHtml = markdownToHtml(
          plain,
          imageOptionsForPath(docPathRef.current),
        );
        const content = parseHtmlToContent(mdHtml);
        if (content && content.size > 0) {
          replaceRangeWithContent(range, content);
          return true;
        }
      }
      const nodes = plainTextToParagraphNodes(plain);
      replaceRangeWithContent(range, nodes);
      return true;
    }
    // Empty clipboard: keep the block selection untouched.
    return true;
  };

  const clearAndPlacePasteCursor = () => {
    const instance = editorRef.current;
    const range = selectionRef.current;
    if (!instance || !range) return;
    const doc = instance.state.doc;
    if (range.toIndex >= doc.childCount) {
      clear();
      return;
    }
    const { fromPos } = blockRangePositions(doc, range);
    clear();
    const pos = Math.min(fromPos, instance.state.doc.content.size);
    const tr = instance.state.tr.setSelection(
      TextSelection.near(instance.state.doc.resolve(pos)),
    );
    instance.view.dispatch(tr);
    focusEditor();
  };

  const handleEditorBlur = (related: EventTarget | null) => {
    if (selectionRef.current === null) return;
    if (
      isBlockMenuOpen() ||
      portalPointerDownRef.current ||
      clipboardBridgeRef.current
    ) {
      return;
    }
    const element = related instanceof Element ? related : null;
    if (
      element?.closest(
        ".block-menu, .block-handle, .fold-anchor, .comment-hover-card, .comment-margin-layer, .comment-margin-marker",
      )
    ) {
      return;
    }
    clear();
  };

  // --- Keyboard handling (called from editor keydown for editable, capture
  // for read-only/reading) ---
  const handleKeyDown = (view: EditorView, event: KeyboardEvent): boolean => {
    const instance = editorRef.current;
    if (!instance) return false;
    if (immersiveFocus) {
      if (selectionRef.current) clear();
      return false;
    }
    const mod = event.ctrlKey || event.metaKey;
    const key = event.key;
    const lower = key.toLowerCase();
    const range = selectionRef.current;

    if (!range) {
      if (
        mod &&
        event.shiftKey &&
        !event.altKey &&
        (key === "ArrowUp" || key === "ArrowDown")
      ) {
        const doc = view.state.doc;
        if (doc.childCount === 0) return false;
        const start = indexAtPosition(doc, view.state.selection.from) ?? 0;
        const base = normalizeBlockRange(start, start, doc.childCount);
        if (!base) return false;
        const next = stepBlockRange(
          base,
          key === "ArrowUp" ? -1 : 1,
          doc.childCount,
        );
        event.preventDefault();
        event.stopPropagation();
        updateRange(next);
        focusEditor();
        return true;
      }
      return false;
    }

    if (key === "Escape") {
      if (isBlockMenuOpen()) return false; // menu closes first, keep selection
      event.preventDefault();
      event.stopPropagation();
      clear();
      return true;
    }

    if (!event.altKey && event.shiftKey && (key === "ArrowUp" || key === "ArrowDown")) {
      const doc = view.state.doc;
      const next = stepBlockRange(
        range,
        key === "ArrowUp" ? -1 : 1,
        doc.childCount,
      );
      event.preventDefault();
      event.stopPropagation();
      updateRange(next);
      focusEditor();
      return true;
    }

    if (mod && !event.altKey && !event.shiftKey && lower === "a") {
      const all = selectAllBlocks(view.state.doc);
      if (all) {
        event.preventDefault();
        event.stopPropagation();
        updateRange(all);
        focusEditor();
        return true;
      }
      clear();
      return false;
    }

    if (key === "Backspace" || key === "Delete") {
      event.preventDefault();
      event.stopPropagation();
      if (!isReadOnly && !readingMode) deleteSelection();
      return true;
    }

    if (mod && !event.altKey && !event.shiftKey && lower === "c") {
      event.preventDefault();
      event.stopPropagation();
      triggerExecCopy("copy");
      return true;
    }

    if (mod && !event.altKey && !event.shiftKey && lower === "x") {
      event.preventDefault();
      event.stopPropagation();
      if (isReadOnly || readingMode) triggerExecCopy("copy");
      else triggerExecCopy("cut");
      return true;
    }

    // Paste: leave the key to the browser so the paste event keeps the range.
    if (mod && !event.altKey && lower === "v") {
      return false;
    }

    if (
      key === "Shift" ||
      key === "Control" ||
      key === "Meta" ||
      key === "Alt" ||
      key === "CapsLock" ||
      key === "Dead"
    ) {
      return false;
    }

    // Any other editing/navigation key clears the block selection and falls
    // through to the normal ProseMirror/application handling.
    clear();
    return false;
  };

  // Read-only / reading mode: the editor is not focusable, so the range may be
  // driven while focus sits on body (e.g. after a status-bar menu click). A
  // window capture listener consumes block keys before global shortcuts such as
  // Escape-leaves-reading, while the editor's own capture branch handles the
  // focused-inside-scroll path.
  useEffect(() => {
    if (!isReadOnly && !readingMode) return;
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (isKeyRecording()) return;
      if (event.isComposing || event.keyCode === 229) return;
      if (event.defaultPrevented) return;
      const target = event.target;
      const element =
        target instanceof Element
          ? target
          : target instanceof Node
            ? target.parentElement
            : null;
      if (
        element?.closest(
          "input, textarea, select, [contenteditable='true'], .comment-hover-card, .comment-margin-layer, .comment-margin-marker",
        )
      ) {
        return;
      }
      const view = editorRef.current?.view;
      if (!view || view.isDestroyed) return;
      if (handleKeyDown(view, event)) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    window.addEventListener("keydown", onWindowKeyDown, true);
    return () =>
      window.removeEventListener("keydown", onWindowKeyDown, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isReadOnly, readingMode]);

  // --- Pointer gesture machine for the blank gutter ---
  const gutterTarget = (target: EventTarget | null): Element | null => {
    if (target instanceof Element) return target;
    if (target instanceof Node) return target.parentElement;
    return null;
  };

  const isGutterPoint = (target: EventTarget | null): boolean => {
    const element = gutterTarget(target);
    if (!element) return false;
    if (
      element.closest(
        ".noteva-prose, .frontmatter-card, button, a, input, textarea, select, .block-handle, .fold-anchor, .block-menu, .block-drop-indicator, .block-selection-layer, .floating-toolbar, .slash-menu, .wiki-menu, .find-replace-bar, .editor-find-bar, .table-context-bar, .image-width-bar, .html-block-bar, .table-controls-layer, .table-drag-indicator, .comment-hover-card, .comment-margin-layer, .comment-margin-marker",
      )
    ) {
      return false;
    }
    return true;
  };

  const currentEdgeState = (): { dir: -1 | 1; t: number } | null => {
    const gesture = gestureRef.current;
    const scroll = scrollWrapRef.current;
    if (!gesture || !gesture.active || !scroll) return null;
    const rect = scroll.getBoundingClientRect();
    const height = scroll.clientHeight || rect.height;
    if (height <= 0) return null;
    const edge = height < 160 ? Math.min(EDGE_SCROLL, height * 0.2) : EDGE_SCROLL;
    if (edge <= 0) return null;
    const y = gesture.lastY;
    const topDistance = y < rect.top ? rect.top - y : y - rect.top;
    if (y <= rect.top + edge && topDistance <= edge) {
      const t =
        y < rect.top
          ? 1 - Math.min(topDistance, edge) / edge
          : 1 - Math.min(topDistance, edge) / edge;
      return { dir: -1, t };
    }
    const bottomDistance = y > rect.bottom ? y - rect.bottom : rect.bottom - y;
    if (y >= rect.bottom - edge && bottomDistance <= edge) {
      return { dir: 1, t: 1 - Math.min(bottomDistance, edge) / edge };
    }
    return null;
  };

  const updateHeadFromPointer = () => {
    const gesture = gestureRef.current;
    const instance = editorRef.current;
    if (!gesture || !gesture.active || !instance || instance.isDestroyed) return;
    const doc = instance.state.doc;
    const head = blockIndexAtPoint(gesture.lastY);
    if (head === null) return;
    const next = normalizeBlockRange(gesture.anchorIndex, head, doc.childCount);
    if (next) updateRange(next);
  };

  const autoScrollTick = (now: number) => {
    autoScrollRafRef.current = null;
    const gesture = gestureRef.current;
    const scroll = scrollWrapRef.current;
    if (!gesture?.active || !scroll) {
      stopAutoScroll();
      return;
    }
    const edge = currentEdgeState();
    if (!edge) {
      stopAutoScroll();
      return;
    }
    const reduced = prefersReducedMotion();
    let delta = 0;
    if (reduced) {
      if (autoScrollReducedLastRef.current === 0) {
        autoScrollReducedLastRef.current = now;
      }
      if (now - autoScrollReducedLastRef.current >= 120) {
        autoScrollReducedLastRef.current = now;
        delta = edge.dir * 32;
      }
    } else {
      if (autoScrollLastFrameRef.current === 0) {
        autoScrollLastFrameRef.current = now;
      }
      const dt = Math.min(now - autoScrollLastFrameRef.current, 100);
      autoScrollLastFrameRef.current = now;
      const speed = 2 + 22 * edge.t * edge.t;
      autoScrollAccumRef.current += edge.dir * speed * (dt / 16.67);
      const step = Math.trunc(autoScrollAccumRef.current);
      if (step !== 0) {
        autoScrollAccumRef.current -= step;
        delta = step;
      }
    }
    let stopped = false;
    if (delta !== 0) {
      const prev = scroll.scrollTop;
      const max = Math.max(0, scroll.scrollHeight - scroll.clientHeight);
      const next = Math.max(0, Math.min(max, prev + delta));
      if (next !== prev) scroll.scrollTop = next;
      updateHeadFromPointer();
      if (scroll.scrollTop === prev) {
        stopped = true;
      }
    }
    if (!stopped && gestureRef.current?.active) {
      autoScrollRafRef.current = window.requestAnimationFrame(autoScrollTick);
    } else {
      stopAutoScroll();
    }
  };

  const ensureAutoScrollLoop = () => {
    const gesture = gestureRef.current;
    if (!gesture?.active) return;
    if (autoScrollRafRef.current !== null) return;
    autoScrollLastFrameRef.current = 0;
    autoScrollReducedLastRef.current = 0;
    autoScrollAccumRef.current = 0;
    autoScrollRafRef.current = window.requestAnimationFrame(autoScrollTick);
  };

  const handleGutterPointerDown = (
    event: React.PointerEvent<HTMLDivElement>,
  ): boolean => {
    if (event.button !== 0) return false;
    if (event.pointerType === "touch") return false;
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) {
      return false;
    }
    if (immersiveFocus) return false;
    if (!visible) return false;
    if (!isGutterPoint(event.target)) return false;
    if (gestureRef.current) return true;
    event.preventDefault();
    gutterPointerActiveRef.current = true;
    setBlockMenu(null);
    const pointerId = event.pointerId;
    try {
      event.currentTarget.setPointerCapture?.(pointerId);
    } catch {
      // jsdom or detached targets do not implement capture.
    }
    gestureRef.current = {
      pointerId,
      startX: event.clientX,
      startY: event.clientY,
      lastX: event.clientX,
      lastY: event.clientY,
      pending: true,
      active: false,
      anchorIndex: 0,
    };
    return true;
  };

  const handleGutterPointerMove = (
    event: React.PointerEvent<HTMLDivElement>,
  ): void => {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    gesture.lastX = event.clientX;
    gesture.lastY = event.clientY;
    if (gesture.pending) {
      const dx = event.clientX - gesture.startX;
      const dy = event.clientY - gesture.startY;
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
      const instance = editorRef.current;
      if (!instance || instance.isDestroyed) return;
      event.preventDefault();
      const doc = instance.state.doc;
      const anchor = blockIndexAtPoint(gesture.startY) ?? 0;
      gesture.pending = false;
      gesture.active = true;
      gesture.anchorIndex = anchor;
      scrollWrapRef.current?.classList.add("is-block-selecting");
      setBlockMenu(null);
      const head = blockIndexAtPoint(event.clientY) ?? anchor;
      const next = normalizeBlockRange(anchor, head, doc.childCount);
      if (next) updateRange(next);
      focusEditor();
      ensureAutoScrollLoop();
      return;
    }
    if (!gesture.active) return;
    event.preventDefault();
    updateHeadFromPointer();
    ensureAutoScrollLoop();
  };

  const handleGutterPointerUp = (
    event: React.PointerEvent<HTMLDivElement>,
  ): void => {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    const wasActive = gesture.active;
    if (wasActive) {
      gesture.lastY = event.clientY;
      updateHeadFromPointer();
    }
    gestureRef.current = null;
    gutterPointerActiveRef.current = false;
    releaseCapture(gesture.pointerId);
    stopAutoScroll();
    clearSelectingClass();
    if (wasActive) {
      event.preventDefault();
      focusEditor();
      return;
    }
    // Plain blank-canvas click (#26): clear any block selection, then focus the
    // document end in editable mode only (read-only/reading do not focus).
    clear();
    if (!isReadOnly && !readingMode) {
      event.preventDefault();
      focusDocEnd();
    }
  };

  const handleGutterPointerCancel = (
    event: React.PointerEvent<HTMLDivElement>,
  ): void => {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    gestureRef.current = null;
    gutterPointerActiveRef.current = false;
    releaseCapture(gesture.pointerId);
    stopAutoScroll();
    clearSelectingClass();
    if (gesture.active) {
      // Cancelling during a drag keeps the current range (per PRD §4.2).
      focusEditor();
      return;
    }
    // Cancelling before the drag threshold is a blank-canvas click.
    clear();
    if (!isReadOnly && !readingMode) {
      event.preventDefault();
      focusDocEnd();
    }
  };

  const handleGutterLostPointerCapture = (
    event: React.PointerEvent<HTMLDivElement>,
  ): void => {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    const wasActive = gesture.active;
    gestureRef.current = null;
    gutterPointerActiveRef.current = false;
    stopAutoScroll();
    clearSelectingClass();
    if (wasActive) focusEditor();
  };

  const isGutterGestureActive = (): boolean =>
    gutterPointerActiveRef.current || gestureRef.current !== null;

  const handleHandleModifierClick = (
    clickedIndex: number,
    modifiers: { modifier: boolean; shift: boolean },
  ): void => {
    const instance = editorRef.current;
    if (!instance || instance.isDestroyed) return;
    if (immersiveFocus) return;
    const doc = instance.state.doc;
    if (doc.childCount === 0) return;
    const current = selectionRef.current;
    const clicked = Math.min(
      doc.childCount - 1,
      Math.max(0, Math.trunc(clickedIndex)),
    );
    const view = instance.view;
    const editorHasFocus =
      typeof view.hasFocus === "function"
        ? view.hasFocus()
        : document.activeElement === view.dom ||
          view.dom.contains(document.activeElement);
    const anchorPos = editorHasFocus ? instance.state.selection.from : null;
    let next: BlockRange | null = null;
    if (modifiers.shift && !modifiers.modifier) {
      next = rangeFromHandleClick(doc, clicked, {
        anchorIndex: current ? current.anchorIndex : null,
        anchorPos: current ? null : anchorPos,
      });
    } else if (modifiers.modifier) {
      if (current) {
        const inRange = containsRange(current, clicked);
        const single = current.fromIndex === current.toIndex;
        if (inRange && single) {
          next = null;
        } else {
          next = normalizeBlockRange(current.anchorIndex, clicked, doc.childCount);
        }
      } else {
        next = rangeFromHandleClick(doc, clicked, {
          anchorIndex: null,
          anchorPos,
        });
      }
    } else if (modifiers.shift) {
      next = rangeFromHandleClick(doc, clicked, {
        anchorIndex: current ? current.anchorIndex : null,
        anchorPos: current ? null : anchorPos,
      });
    }
    if (next === null) {
      clear();
      focusEditor();
      return;
    }
    setBlockMenu(null);
    updateRange(next);
    focusEditor();
  };

  return {
    selection,
    active: selection !== null,
    activeRef,
    selectionRef,
    overlayRects,
    clear,
    copySelection,
    cutSelection,
    deleteSelection,
    copyEvent,
    cutEvent,
    handlePaste,
    handleKeyDown,
    handleEditorBlur,
    handleGutterPointerDown,
    handleGutterPointerMove,
    handleGutterPointerUp,
    handleGutterPointerCancel,
    handleGutterLostPointerCapture,
    isGutterGestureActive,
    handleHandleModifierClick,
    clearAndPlacePasteCursor,
  };
}
