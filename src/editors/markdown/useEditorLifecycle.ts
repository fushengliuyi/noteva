import {
  useEffect,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import {
  combineFrontmatter,
  extractFrontmatter,
} from "../../core/frontmatter";
import { markdownToHtml, tiptapJsonToMarkdown } from "../../core/markdownCodec";
import { findHeadingTargets } from "../../core/headingTarget";
import { resolveHeadingAnchor } from "../../core/headingAnchor";
import { imageOptionsForPath, type EditorInstance } from "./helpers";
import { resolveTableWheelScroll } from "./tableScroll";
import {
  headingFoldKey,
  resetHeadingFolds,
  unfoldPositionsForRange,
} from "../extensions/HeadingFold";
import { flashHeading } from "../extensions/HeadingHighlight";
import {
  createMultiCursorDevHook,
  type MultiCursorDevHook,
} from "../extensions/MultiCursor";
import type {
  BubbleState,
  ImageBarState,
} from "./types";

interface PendingImageInsert {
  src: string;
  mdSrc: string | null;
  alt: string;
  seq: number;
  docKey: string;
}

interface UseEditorLifecycleOptions {
  editor: EditorInstance | null;
  docKey: string;
  initialContent: string;
  readOnly: boolean;
  paragraphFocus: boolean;
  exposeDevHook: boolean;
  pendingImageInsert?: PendingImageInsert | null;
  jumpToHeadingText?: {
    text: string;
    occurrence: number;
    seq: number;
  } | null;
  jumpToAnchor?: { href: string; seq: number } | null;
  restoreScroll?: { top: number; seq: number } | null;
  onAnchorOutcomeRef: MutableRefObject<
    | ((outcome: {
        href: string;
        seq: number;
        target: { text: string; occurrence: number } | null;
      }) => void)
    | undefined
  >;
  /** Reports a consumed jump/restore request so the app clears it by seq. */
  onJumpConsumedRef: MutableRefObject<((seq: number) => void) | undefined>;
  scrollWrapRef: MutableRefObject<HTMLDivElement | null>;
  initialScrollTopRef: MutableRefObject<number>;
  onScrollTopChangeRef: MutableRefObject<
    ((scrollTop: number) => void) | undefined
  >;
  restoringScrollRef: MutableRefObject<boolean>;
  typewriterPausedRef: MutableRefObject<boolean>;
  lastEmittedRef: MutableRefObject<string>;
  loadedDocKeyRef: MutableRefObject<string>;
  frontmatterRef: MutableRefObject<string | null>;
  pendingImageSeqRef: MutableRefObject<number>;
  onPendingImageConsumedRef: MutableRefObject<
    (() => void) | undefined
  >;
  docPathRef: MutableRefObject<string | null>;
  setFrontmatter: Dispatch<SetStateAction<string | null>>;
  setFmExpanded: Dispatch<SetStateAction<boolean>>;
  setBlockHandle: (value: null) => void;
  setBubbleState: Dispatch<SetStateAction<BubbleState>>;
  setImageBar: Dispatch<SetStateAction<ImageBarState | null>>;
  syncBlockContext: (instance: EditorInstance) => void;
  closeSlash: () => void;
  resetFindForDoc: (instance: EditorInstance) => void;
}

export function useEditorLifecycle({
  editor,
  docKey,
  initialContent,
  readOnly,
  paragraphFocus,
  exposeDevHook,
  pendingImageInsert,
  jumpToHeadingText,
  jumpToAnchor,
  restoreScroll,
  onAnchorOutcomeRef,
  onJumpConsumedRef,
  scrollWrapRef,
  initialScrollTopRef,
  onScrollTopChangeRef,
  restoringScrollRef,
  typewriterPausedRef,
  lastEmittedRef,
  loadedDocKeyRef,
  frontmatterRef,
  pendingImageSeqRef,
  onPendingImageConsumedRef,
  docPathRef,
  setFrontmatter,
  setFmExpanded,
  setBlockHandle,
  setBubbleState,
  setImageBar,
  syncBlockContext,
  closeSlash,
  resetFindForDoc,
}: UseEditorLifecycleOptions) {
  // Paragraph focus lives in plugin state, so toggling it never rebuilds the
  // editor (selection, scroll and undo history all survive).
  useEffect(() => {
    if (!editor) return;
    editor.commands.setParagraphFocus(paragraphFocus);
  }, [editor, paragraphFocus]);

  // Restore the reading position remembered for this document/pane, smoothly
  // once the content has been laid out. Runs once per mounted editor instance.
  useEffect(() => {
    const wrap = scrollWrapRef.current;
    const target = initialScrollTopRef.current;
    if (!wrap || target <= 0) return;
    let cancelled = false;
    let raf = 0;
    let fallbackTimer: number | undefined;
    let releaseTimer: number | undefined;
    const release = () => {
      restoringScrollRef.current = false;
    };
    restoringScrollRef.current = true;
    raf = requestAnimationFrame(() => {
      if (cancelled) return;
      const start = wrap.scrollTop;
      if (typeof wrap.scrollTo === "function") {
        wrap.scrollTo({ top: target, behavior: "smooth" });
      } else {
        wrap.scrollTop = target;
      }
      // Some environments (including headless Chromium) skip smooth scrollTo
      // on nested scrollers; fall back to an instant jump when nothing moved.
      fallbackTimer = window.setTimeout(() => {
        if (cancelled) return;
        if (
          Math.abs(wrap.scrollTop - start) <= 1 &&
          Math.abs(wrap.scrollTop - target) > 1
        ) {
          wrap.scrollTop = target;
        }
      }, 120);
      wrap.addEventListener("scrollend", release, { once: true });
      releaseTimer = window.setTimeout(release, 800);
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      if (fallbackTimer !== undefined) window.clearTimeout(fallbackTimer);
      if (releaseTimer !== undefined) window.clearTimeout(releaseTimer);
      wrap.removeEventListener("scrollend", release);
      restoringScrollRef.current = false;
    };
    // The scroll container only exists once TipTap has created the editor
    // instance (before that the component renders null), so wait for it.
  }, [editor]);

  // Scrolling moves viewport-anchored overlays out from under their anchors:
  // hide the block handle, floating toolbar and image width bar, and pause
  // typewriter centring until the next keystroke.
  useEffect(() => {
    const wrap = scrollWrapRef.current;
    if (!wrap) return;
    const hideAnchoredOverlays = () => {
      setBlockHandle(null);
      setBubbleState((prev) => (prev.visible ? { ...prev, visible: false } : prev));
      setImageBar((prev) => (prev ? null : prev));
    };
    const onScroll = () => {
      if (!restoringScrollRef.current) {
        onScrollTopChangeRef.current?.(wrap.scrollTop);
      }
      hideAnchoredOverlays();
    };
    const onWheel = (event: WheelEvent) => {
      typewriterPausedRef.current = true;
      // Ctrl/Meta/Alt combos belong to browser zoom or horizontal gestures.
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target instanceof Element ? event.target : null;
      const wrapper = target?.closest(".tableWrapper");
      if (!(wrapper instanceof HTMLElement) || !wrap.contains(wrapper)) return;
      const decision = resolveTableWheelScroll({
        deltaX: event.deltaX,
        deltaY: event.deltaY,
        deltaMode: event.deltaMode,
        shiftKey: event.shiftKey,
        scrollLeft: wrapper.scrollLeft,
        scrollWidth: wrapper.scrollWidth,
        clientWidth: wrapper.clientWidth,
      });
      if (!decision.consume) return;
      // Shift+wheel over an overflowing table moves the table sideways instead
      // of scrolling the document vertically.
      event.preventDefault();
      if (decision.nextScrollLeft !== wrapper.scrollLeft) {
        wrapper.scrollLeft = decision.nextScrollLeft;
        // The wrapper scroll event does not bubble to the document scroller,
        // so hide viewport-anchored overlays here as well.
        hideAnchoredOverlays();
      }
    };
    wrap.addEventListener("scroll", onScroll, { passive: true });
    // Non-passive so Shift+wheel can suppress the document's vertical scroll.
    wrap.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      wrap.removeEventListener("scroll", onScroll);
      wrap.removeEventListener("wheel", onWheel);
    };
  }, [editor]);

  // Dev-only hook so automated browser E2E can drive the rich-text engine deterministically.
  useEffect(() => {
    const w = window as unknown as { __notevaEditor?: unknown };
    if (!import.meta.env.DEV || !editor || !exposeDevHook) return;
    const host = editor as unknown as { multiCursor?: MultiCursorDevHook };
    host.multiCursor = createMultiCursorDevHook(editor);
    w.__notevaEditor = editor;
    return () => {
      if (import.meta.env.DEV && w.__notevaEditor === editor) {
        if (host.multiCursor) delete host.multiCursor;
        delete w.__notevaEditor;
      }
    };
  }, [editor, exposeDevHook]);

  useEffect(() => {
    if (!editor) return;
    if (loadedDocKeyRef.current === docKey) return;
    loadedDocKeyRef.current = docKey;
    const split = extractFrontmatter(initialContent);
    lastEmittedRef.current = initialContent;
    setFrontmatter(split.frontmatter);
    frontmatterRef.current = split.frontmatter;
    setFmExpanded(false);
    editor.setEditable(!readOnly);
    // Node views are not re-run when only `editable` changes, so sync the
    // read-only chrome of already-mounted code blocks explicitly.
    editor.view.dom
      .querySelectorAll<HTMLSelectElement>(".noteva-codeblock-lang")
      .forEach((select) => {
        select.disabled = readOnly;
        select.title = readOnly
          ? "只读文档不能切换语言"
          : "切换代码块语言（影响语法高亮）";
      });
    editor.commands.setContent(
      markdownToHtml(split.body, imageOptionsForPath(docPathRef.current)),
      false,
    );
    syncBlockContext(editor);
    closeSlash();
    // A new document starts expanded: no fold positions carry over across tabs.
    resetHeadingFolds(editor.view);
    // A new document starts with a clean find state and no stale highlights.
    resetFindForDoc(editor);
  }, [docKey, initialContent, readOnly, editor]);

  // Keep two panes showing the same document in sync: another editor (or a
  // session update) changed the document text while our docKey stayed the
  // same. Apply it without stealing scroll position, selection or focus.
  useEffect(() => {
    if (!editor) return;
    if (loadedDocKeyRef.current !== docKey) return;
    if (initialContent === lastEmittedRef.current) return;
    const currentMd = combineFrontmatter(
      frontmatterRef.current,
      tiptapJsonToMarkdown(editor.getJSON()),
    );
    lastEmittedRef.current = initialContent;
    if (currentMd === initialContent) return;
    const split = extractFrontmatter(initialContent);
    if (split.frontmatter !== frontmatterRef.current) {
      setFrontmatter(split.frontmatter);
      frontmatterRef.current = split.frontmatter;
    }
    const wrap = scrollWrapRef.current;
    const prevTop = wrap?.scrollTop ?? 0;
    const { from, to } = editor.state.selection;
    editor.commands.setContent(
      markdownToHtml(split.body, imageOptionsForPath(docPathRef.current)),
      false,
    );
    if (wrap) {
      wrap.scrollTop = prevTop;
      requestAnimationFrame(() => {
        if (scrollWrapRef.current === wrap) wrap.scrollTop = prevTop;
      });
    }
    try {
      const size = editor.state.doc.content.size;
      const anchor = Math.min(from, size);
      const head = Math.min(to, size);
      editor.commands.setTextSelection({ from: anchor, to: head });
    } catch {
      // Selection cannot be mapped across a full replacement; leave default.
    }
  }, [initialContent, docKey, editor]);

  // Images dropped from the OS: App archived the file into assets/ and hands
  // the result here. `seq` makes the prop replayable without double-inserting
  // when the editor or document re-renders.
  useEffect(() => {
    if (!editor || readOnly) return;
    const pending = pendingImageInsert;
    if (!pending || pending.docKey !== docKey) return;
    if (pending.seq <= pendingImageSeqRef.current) return;
    pendingImageSeqRef.current = pending.seq;
    editor
      .chain()
      .focus()
      .insertContent({
        type: "image",
        attrs: { src: pending.src, alt: pending.alt, mdSrc: pending.mdSrc },
      })
      .run();
    onPendingImageConsumedRef.current?.();
  }, [editor, pendingImageInsert, readOnly, docKey]);

  // Smooth jump to heading when user clicks an item in the Outline drawer.
  useEffect(() => {
    if (!jumpToHeadingText || !scrollWrapRef.current) return;
    const label = jumpToHeadingText.text.trim().toLowerCase();
    if (editor) {
      // Headings may live inside blockquotes/lists: collect them at any depth
      // so outer folds hiding a nested target unfold before scrolling.
      const headingPositions = findHeadingTargets(editor.state.doc, label);
      const destination =
        headingPositions[jumpToHeadingText.occurrence] ?? headingPositions[0];
      if (destination) {
        const unfoldPositions = unfoldPositionsForRange(
          editor.state,
          destination.pos,
          destination.end,
        );
        if (unfoldPositions.length > 0) {
          const tr = editor.state.tr
            .setMeta(headingFoldKey, { unfoldPositions })
            .setMeta("addToHistory", false);
          editor.view.dispatch(tr);
        }
        flashHeading(editor, destination.pos);
      }
    }
    // Query DOM after the unfold dispatch so a previously hidden heading has
    // its layout box before scrolling into view.
    const matches = Array.from(
      scrollWrapRef.current.querySelectorAll("h1, h2, h3, h4, h5, h6"),
    ).filter(
      (el) =>
        (el.textContent ?? "").trim().toLowerCase() === label &&
        el.closest(".md-fold-hidden") === null,
    );
    const target = matches[jumpToHeadingText.occurrence] ?? matches[0];
    if (target) {
      target.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, [jumpToHeadingText, editor]);

  // Same-document `[text](#标题)` anchor jump. Resolves against the current
  // document, reports the outcome (found / missing) before scrolling so the app
  // can record history or toast a missing target, then unfolds and highlights.
  useEffect(() => {
    if (!jumpToAnchor || !editor) return;
    const target = resolveHeadingAnchor(editor.state.doc, jumpToAnchor.href);
    onAnchorOutcomeRef.current?.({
      href: jumpToAnchor.href,
      seq: jumpToAnchor.seq,
      target: target ? { text: target.text, occurrence: target.occurrence } : null,
    });
    // Consume the request in every outcome (found or missing) so it can never
    // replay later in another tab, pane or editing mode.
    onJumpConsumedRef.current?.(jumpToAnchor.seq);
    if (!target) return;
    const unfoldPositions = unfoldPositionsForRange(
      editor.state,
      target.pos,
      target.end,
    );
    if (unfoldPositions.length > 0) {
      editor.view.dispatch(
        editor.state.tr
          .setMeta(headingFoldKey, { unfoldPositions })
          .setMeta("addToHistory", false),
      );
    }
    flashHeading(editor, target.pos);
    const dom = editor.view.nodeDOM(target.pos);
    if (dom instanceof HTMLElement) {
      dom.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, [jumpToAnchor, editor]);

  // Navigation-history replay into an already open tab: restore its recorded
  // reading position once the editor is laid out. The smooth-scroll cleanup is
  // decoupled from this effect so consuming the request (which clears the prop
  // and re-runs the effect) does not cancel the animation mid-flight.
  const restoreCleanupRef = useRef<(() => void) | undefined>(undefined);
  useEffect(() => {
    return () => {
      restoreCleanupRef.current?.();
      restoreCleanupRef.current = undefined;
    };
  }, [editor, docKey]);

  useEffect(() => {
    if (!restoreScroll || !editor) return;
    const wrap = scrollWrapRef.current;
    if (!wrap) return;
    restoreCleanupRef.current?.();
    restoreCleanupRef.current = smoothScrollWrap(
      wrap,
      Math.max(0, restoreScroll.top),
      restoringScrollRef,
      true,
    );
    onJumpConsumedRef.current?.(restoreScroll.seq);
  }, [restoreScroll, editor]);
}

function smoothScrollWrap(
  wrap: HTMLElement,
  target: number,
  restoringScrollRef: MutableRefObject<boolean>,
  deferFrame: boolean,
): () => void {
  let cancelled = false;
  let raf = 0;
  let fallbackTimer: number | undefined;
  let releaseTimer: number | undefined;
  const release = () => {
    restoringScrollRef.current = false;
  };
  restoringScrollRef.current = true;
  const run = () => {
    if (cancelled) return;
    const start = wrap.scrollTop;
    if (typeof wrap.scrollTo === "function") {
      wrap.scrollTo({ top: target, behavior: "smooth" });
    } else {
      wrap.scrollTop = target;
    }
    // Some environments (including headless Chromium) skip smooth scrollTo on
    // nested scrollers; fall back to an instant jump when nothing moved.
    fallbackTimer = window.setTimeout(() => {
      if (cancelled) return;
      if (
        Math.abs(wrap.scrollTop - start) <= 1 &&
        Math.abs(wrap.scrollTop - target) > 1
      ) {
        wrap.scrollTop = target;
      }
    }, 120);
    wrap.addEventListener("scrollend", release, { once: true });
    releaseTimer = window.setTimeout(release, 800);
  };
  if (deferFrame) {
    raf = requestAnimationFrame(run);
  } else {
    run();
  }
  return () => {
    cancelled = true;
    cancelAnimationFrame(raf);
    if (fallbackTimer !== undefined) window.clearTimeout(fallbackTimer);
    if (releaseTimer !== undefined) window.clearTimeout(releaseTimer);
    wrap.removeEventListener("scrollend", release);
    restoringScrollRef.current = false;
  };
}
