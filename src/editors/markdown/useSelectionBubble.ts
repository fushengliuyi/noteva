import { isKeyRecording } from "../../core/keyRecording";
import {
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import {
  BUBBLE_TOP_SAFE,
  normalizeLinkUrl,
  type EditorInstance,
} from "./helpers";
import {
  applyPaintPlan,
  isCodeBlockRange,
  paintFormat,
  pickFormat,
  type FormatSnapshot,
} from "../../core/formatPainter";
import { pushToast } from "../../core/toastStore";
import type { BubbleState } from "./types";

/**
 * `off` — inactive. `once` — armed by a single click on the paintbrush button
 * and consumed by the next target selection. `locked` — persistent (double
 * click), stays active until Esc, another click on the button or a document
 * switch. Both active states survive editor blur.
 */
export type FormatPainterMode = "off" | "once" | "locked";

/** Delay used to tell a single click from a double click on the paintbrush. */
export const PAINTER_DOUBLE_CLICK_MS = 220;

export interface SelectionBubbleApi {
  linkInputOpen: boolean;
  setLinkInputOpen: Dispatch<SetStateAction<boolean>>;
  linkUrl: string;
  setLinkUrl: Dispatch<SetStateAction<string>>;
  linkInputOpenRef: MutableRefObject<boolean>;
  bubbleState: BubbleState;
  setBubbleState: Dispatch<SetStateAction<BubbleState>>;
  toolbarWidth: number;
  toolbarRef: MutableRefObject<HTMLDivElement | null>;
  openLinkPopover: () => void;
  closeLinkPopover: () => void;
  applyLink: () => void;
  painterMode: FormatPainterMode;
  handlePainterClick: (detail: number) => void;
  exitFormatPainter: () => void;
  resetFormatPainter: () => void;
  copyFormatFromSelection: () => boolean;
  applyCopiedFormat: () => boolean;
  /** Hide the text toolbar (and link popover) while a table drag owns the pointer. */
  suppressBubble: () => void;
}

function snapshotFromSelection(
  instance: EditorInstance | null,
): FormatSnapshot | null {
  if (!instance || !instance.isEditable) return null;
  const { state } = instance;
  const { from, to } = state.selection;
  if (isCodeBlockRange(state.doc, from, to)) return null;
  return pickFormat(state.doc, from, to);
}

/**
 * Paint `snapshot` over the editor's current selection in a single ProseMirror
 * transaction (one Ctrl+Z step). Returns false when nothing changes.
 */
function paintSelection(
  instance: EditorInstance,
  snapshot: FormatSnapshot,
): boolean {
  if (!instance.isEditable) return false;
  const { state } = instance;
  const { from, to } = state.selection;
  const plan = paintFormat(state.doc, from, to, snapshot);
  if (!plan) return false;
  const tr = state.tr;
  applyPaintPlan(tr, plan, state.schema);
  instance.view.dispatch(tr);
  return true;
}

export function useSelectionBubble(
  editorRef: MutableRefObject<EditorInstance | null>,
): SelectionBubbleApi {
  const [linkInputOpen, setLinkInputOpen] = useState(false);
  const [linkUrl, setLinkUrl] = useState("");
  /**
   * True while the URL popover is open. The popover's input takes DOM focus
   * away from ProseMirror, which fires the editor's `onBlur`; without this
   * guard the bubble toolbar would unmount itself the instant it opened.
   */
  const linkInputOpenRef = useRef(false);
  linkInputOpenRef.current = linkInputOpen;
  const [bubbleState, setBubbleState] = useState<BubbleState>({
    visible: false,
    top: 0,
    center: 0,
  });
  const [toolbarWidth, setToolbarWidth] = useState(0);
  const toolbarRef = useRef<HTMLDivElement | null>(null);

  // Format painter state lives in session memory only (never disk, never the
  // system clipboard). The refs mirror the state so DOM listeners read fresh
  // values without re-subscribing on every render.
  const [painterMode, setPainterMode] = useState<FormatPainterMode>("off");
  const painterModeRef = useRef<FormatPainterMode>("off");
  const painterSnapshotRef = useRef<FormatSnapshot | null>(null);
  const pendingPainterRef = useRef<FormatSnapshot | null>(null);
  const painterTimerRef = useRef<number | null>(null);
  const armedAtRef = useRef(0);
  const copiedFormatRef = useRef<FormatSnapshot | null>(null);

  const clearPainterTimer = () => {
    if (painterTimerRef.current !== null) {
      window.clearTimeout(painterTimerRef.current);
      painterTimerRef.current = null;
    }
  };

  const enterPainter = (
    mode: Exclude<FormatPainterMode, "off">,
    snapshot: FormatSnapshot,
  ) => {
    painterSnapshotRef.current = snapshot;
    painterModeRef.current = mode;
    if (mode === "once") armedAtRef.current = Date.now();
    setPainterMode(mode);
    if (mode === "locked") {
      pushToast({
        message: "格式刷已常驻",
        detail: "选择目标文字即可连续套用，按 Esc 或再次点击画笔退出",
        type: "info",
        duration: 2400,
      });
    }
  };

  /** Leave painter mode; the copied format stays available for Ctrl+Alt+Shift+V. */
  const exitFormatPainter = () => {
    clearPainterTimer();
    pendingPainterRef.current = null;
    painterSnapshotRef.current = null;
    if (painterModeRef.current === "off") return;
    painterModeRef.current = "off";
    setPainterMode("off");
  };

  /** Document switch: leave painter mode and forget the copied format. */
  const resetFormatPainter = () => {
    copiedFormatRef.current = null;
    exitFormatPainter();
  };

  /**
   * Paintbrush button. Single click arms a one-shot painter; double click
   * locks it on. A single click waits briefly so the second click of a double
   * click is not mistaken for a toggle-off.
   */
  const handlePainterClick = (detail: number) => {
    clearPainterTimer();
    if (detail >= 2) {
      // A slow double click can arrive after the first click already armed the
      // one-shot painter: upgrade that just-armed painter to persistent mode.
      if (
        painterModeRef.current === "once" &&
        painterSnapshotRef.current &&
        Date.now() - armedAtRef.current <= 700
      ) {
        enterPainter("locked", painterSnapshotRef.current);
        return;
      }
      if (painterModeRef.current !== "off") {
        exitFormatPainter();
        return;
      }
      const snapshot = pendingPainterRef.current ?? snapshotFromSelection(editorRef.current);
      pendingPainterRef.current = null;
      if (!snapshot) return;
      copiedFormatRef.current = snapshot;
      enterPainter("locked", snapshot);
      return;
    }
    if (painterModeRef.current !== "off") {
      // Re-clicking the button exits, after the double-click window so a
      // double click on an active button doesn't bounce back on.
      painterTimerRef.current = window.setTimeout(() => {
        painterTimerRef.current = null;
        exitFormatPainter();
      }, PAINTER_DOUBLE_CLICK_MS);
      return;
    }
    const snapshot = snapshotFromSelection(editorRef.current);
    if (!snapshot) return;
    pendingPainterRef.current = snapshot;
    painterTimerRef.current = window.setTimeout(() => {
      painterTimerRef.current = null;
      const pending = pendingPainterRef.current;
      pendingPainterRef.current = null;
      if (!pending) return;
      copiedFormatRef.current = pending;
      enterPainter("once", pending);
    }, PAINTER_DOUBLE_CLICK_MS);
  };

  /** Ctrl/Cmd+Alt+Shift+C: remember the format at the current selection. */
  const copyFormatFromSelection = () => {
    const snapshot = snapshotFromSelection(editorRef.current);
    if (!snapshot) return false;
    copiedFormatRef.current = snapshot;
    pushToast({ message: "已复制格式", type: "success", duration: 1600 });
    return true;
  };

  /** Ctrl/Cmd+Alt+Shift+V: apply the remembered format to the current selection. */
  const applyCopiedFormat = () => {
    const snapshot = copiedFormatRef.current;
    const instance = editorRef.current;
    if (!snapshot || !instance) return false;
    if (!paintSelection(instance, snapshot)) {
      const { state } = instance;
      if (!instance.isEditable) return false;
      if (isCodeBlockRange(state.doc, state.selection.from, state.selection.to)) {
        return false;
      }
      pushToast({ message: "没有可套用的格式变化", type: "info", duration: 1400 });
      return false;
    }
    return true;
  };

  // While the painter is armed, the next completed selection (mouseup inside
  // the editor) is the paint target. Listening on `document` keeps working
  // even after the editor lost focus; blur itself never disarms the painter.
  useEffect(() => {
    if (painterMode === "off") return;
    const onMouseUp = (event: MouseEvent) => {
      if (event.button !== 0) return;
      const instance = editorRef.current;
      if (!instance) return;
      const target = event.target instanceof Node ? event.target : null;
      if (!target || !instance.view.dom.contains(target)) return;
      // Defer until ProseMirror has applied its own mouseup selection update.
      window.setTimeout(() => {
        if (painterModeRef.current === "off") return;
        const snapshot = painterSnapshotRef.current;
        const current = editorRef.current;
        if (!snapshot || !current || !current.isEditable) return;
        const { state } = current;
        const { from, to } = state.selection;
        if (isCodeBlockRange(state.doc, from, to)) return;
        paintSelection(current, snapshot);
        // A one-shot painter is consumed by the first target interaction, even
        // when the target already had that format.
        if (painterModeRef.current === "once") exitFormatPainter();
      }, 0);
    };
    document.addEventListener("mouseup", onMouseUp);
    return () => document.removeEventListener("mouseup", onMouseUp);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [painterMode]);

  // Esc leaves the painter (one-shot or locked).
  useEffect(() => {
    if (painterMode === "off") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (isKeyRecording()) return;
      if (event.key === "Escape") exitFormatPainter();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [painterMode]);

  useEffect(() => {
    return () => clearPainterTimer();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * Open the link URL popover (toolbar button or Ctrl+K). Anchors it at the
   * current selection even when the selection is empty, so Ctrl+K works
   * without a text selection; an existing link's URL is prefilled.
   */
  const openLinkPopover = () => {
    const instance = editorRef.current;
    if (!instance) return;
    const { from, to } = instance.state.selection;
    setLinkUrl(String(instance.getAttributes("link").href ?? ""));
    try {
      const start = instance.view.coordsAtPos(from);
      const end = instance.view.coordsAtPos(to);
      const top = Math.max(
        BUBBLE_TOP_SAFE,
        Math.min(start.top, end.top) - 46,
      );
      const center = (start.left + end.right) / 2;
      setBubbleState({ visible: true, top, center });
    } catch {
      setBubbleState({ visible: true, top: 96, center: 240 });
    }
    setLinkInputOpen(true);
  };

  /** Close the link popover; a bare caret must not leave the toolbar behind. */
  const closeLinkPopover = () => {
    setLinkInputOpen(false);
    const instance = editorRef.current;
    if (instance?.state.selection.empty) {
      setBubbleState((prev) => (prev.visible ? { ...prev, visible: false } : prev));
    }
  };

  const applyLink = () => {
    const instance = editorRef.current;
    if (!instance) return;
    const trimmed = linkUrl.trim();
    const { selection } = instance.state;
    if (!trimmed) {
      if (instance.isActive("link")) {
        instance.chain().focus().extendMarkRange("link").unsetLink().run();
      }
      closeLinkPopover();
      return;
    }
    const href = normalizeLinkUrl(trimmed);
    if (selection.empty && !instance.isActive("link")) {
      // Ctrl+K with a bare caret: insert the address itself as linked text.
      instance
        .chain()
        .focus()
        .insertContent({
          type: "text",
          text: trimmed,
          marks: [{ type: "link", attrs: { href } }],
        })
        .run();
    } else {
      instance.chain().focus().extendMarkRange("link").setLink({ href }).run();
    }
    closeLinkPopover();
    setLinkUrl("");
  };

  // Measure the floating toolbar's real width so narrow windows clamp it inside
  // the viewport instead of relying on a fixed guess.
  useEffect(() => {
    const el = toolbarRef.current;
    if (!bubbleState.visible || !el) return;
    const measure = () => {
      const width = el.offsetWidth;
      if (width > 0) setToolbarWidth(width);
    };
    measure();
    const observer =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    observer?.observe(el);
    return () => observer?.disconnect();
  }, [bubbleState.visible, linkInputOpen]);

  const suppressBubble = () => {
    setLinkInputOpen(false);
    setBubbleState((prev) =>
      prev.visible ? { ...prev, visible: false } : prev,
    );
  };

  return {
    linkInputOpen,
    setLinkInputOpen,
    linkUrl,
    setLinkUrl,
    linkInputOpenRef,
    bubbleState,
    setBubbleState,
    toolbarWidth,
    toolbarRef,
    openLinkPopover,
    closeLinkPopover,
    applyLink,
    painterMode,
    handlePainterClick,
    exitFormatPainter,
    resetFormatPainter,
    copyFormatFromSelection,
    applyCopiedFormat,
    suppressBubble,
  };
}
