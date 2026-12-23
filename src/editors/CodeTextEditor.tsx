import { useEffect, useRef } from "react";
import {
  EditorSelection,
  EditorState,
  type Extension,
} from "@codemirror/state";
import {
  crosshairCursor,
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  rectangularSelection,
} from "@codemirror/view";
import {
  addCursorAbove,
  addCursorBelow,
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
  simplifySelection,
} from "@codemirror/commands";
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  indentOnInput,
  HighlightStyle,
  syntaxHighlighting,
} from "@codemirror/language";
import {
  openSearchPanel,
  search,
  searchKeymap,
  selectNextOccurrence,
  selectSelectionMatches,
} from "@codemirror/search";
import { tags as t } from "@lezer/highlight";
import type { EditorKind } from "../types/document";
import {
  formatSelectionCount,
  planMultiCursorPaste,
  splitSelectionByLine,
  type TextRange,
} from "../core/multiCursor";

export interface CodeTextEditorProps {
  docKey: string;
  editorKind: EditorKind;
  language: string;
  initialContent: string;
  readOnly?: boolean;
  jumpToLine?: { line: number; seq: number } | null;
  /**
   * Anchor jump request addressed to this editor. Source/large-file views
   * cannot resolve heading anchors, so they consume it without acting.
   */
  jumpToAnchor?: { href: string; seq: number } | null;
  /** Navigation replay: restore reading scrollTop in an already open tab. */
  restoreScroll?: { top: number; seq: number } | null;
  /** Reports a consumed jump/restore request so the app clears it by seq. */
  onJumpConsumed?: (seq: number) => void;
  /** Reading scroll position (px) to restore after mounting this document. */
  initialScrollTop?: number;
  onScrollTopChange?: (scrollTop: number) => void;
  /** Live selected text, used by the status-bar word count. */
  onSelectionTextChange?: (text: string) => void;
  /** Index of the Markdown heading at the caret / viewport top. */
  onActiveHeadingChange?: (index: number) => void;
  /** False while an HTML preview covers this editor; true restores focus/measure. */
  visible?: boolean;
  onChange: (value: string) => void;
}

const MD_HEADING_RE = /^[ \t]{0,3}#{1,6}[ \t]+/;

function headingIndexAtLine(state: EditorState, lineNumber: number): number {
  let count = 0;
  for (let line = 1; line <= lineNumber; line += 1) {
    if (MD_HEADING_RE.test(state.doc.line(line).text)) count += 1;
  }
  return count - 1;
}

const notevaHighlightStyle = HighlightStyle.define([
  { tag: [t.keyword, t.controlKeyword, t.operatorKeyword, t.moduleKeyword], color: "var(--syn-keyword)", fontWeight: "600" },
  { tag: [t.string, t.special(t.string), t.regexp], color: "var(--syn-string)" },
  { tag: [t.number, t.integer, t.float, t.bool, t.null], color: "var(--syn-number)" },
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: "var(--syn-comment)", fontStyle: "italic" },
  { tag: [t.function(t.variableName), t.function(t.propertyName)], color: "var(--syn-function)" },
  { tag: [t.className, t.typeName, t.standard(t.typeName)], color: "var(--syn-type)", fontWeight: "500" },
  { tag: [t.definition(t.variableName), t.propertyName], color: "var(--syn-variable)" },
  { tag: [t.operator, t.compareOperator, t.logicOperator], color: "var(--syn-operator)" },
  { tag: [t.meta, t.annotation, t.attributeName], color: "var(--syn-meta)" },
  { tag: [t.punctuation, t.bracket, t.tagName], color: "var(--text-secondary)" },
]);

const codeTheme = EditorView.theme({
  "&": {
    height: "100%",
    backgroundColor: "transparent",
    fontSize: "calc(13.5px * var(--editor-font-scale, 1))",
    color: "var(--text-primary)",
  },
  ".cm-scroller": {
    fontFamily: "var(--font-mono)",
    lineHeight: "1.7",
    padding: "20px 0 80px",
  },
  ".cm-content": { padding: "0 20px 0 8px" },
  ".cm-gutters": {
    backgroundColor: "transparent",
    borderRight: "1px solid var(--border-subtle)",
    color: "var(--text-muted)",
    paddingLeft: "8px",
    paddingRight: "10px",
    userSelect: "none",
  },
  ".cm-lineNumbers .cm-gutterElement": { minWidth: "28px", fontSize: "12px" },
  ".cm-activeLineGutter": {
    backgroundColor: "transparent",
    color: "var(--text-primary)",
    fontWeight: "600",
  },
  ".cm-activeLine": { backgroundColor: "var(--accent-soft)" },
  ".cm-selectionBackground, ::selection": {
    backgroundColor: "var(--selection-bg) !important",
  },
  ".cm-cursor": { borderLeftColor: "var(--accent)", borderLeftWidth: "2px" },
  "&.cm-focused": { outline: "none" },
});

const proseTextTheme = EditorView.theme({
  "&": {
    height: "100%",
    backgroundColor: "transparent",
    fontSize: "calc(15.5px * var(--editor-font-scale, 1))",
    color: "var(--text-primary)",
  },
  ".cm-scroller": {
    fontFamily: "var(--font-sans)",
    lineHeight: "1.85",
    padding: "36px 40px 100px",
  },
  ".cm-content": {
    maxWidth: "var(--editor-max-width, 780px)",
    margin: "0 auto",
    color: "var(--text-primary)",
  },
  ".cm-activeLine": { backgroundColor: "transparent" },
  ".cm-cursor": { borderLeftColor: "var(--accent)", borderLeftWidth: "2px" },
  "&.cm-focused": { outline: "none" },
});

/**
 * Language packs are code-split and imported on demand: opening a text file
 * must not pull every SQL/Python/JS parser into memory, and each grammar only
 * loads for the extension that needs it.
 */
const languageLoaders: Record<string, () => Promise<Extension>> = {
  sql: async () => (await import("@codemirror/lang-sql")).sql(),
  python: async () => (await import("@codemirror/lang-python")).python(),
  javascript: async () =>
    (await import("@codemirror/lang-javascript")).javascript({
      jsx: true,
      typescript: true,
    }),
  html: async () => (await import("@codemirror/lang-html")).html(),
  css: async () => (await import("@codemirror/lang-css")).css(),
};

async function loadLanguageExtension(
  language: string,
): Promise<Extension | null> {
  const loader = languageLoaders[language];
  if (!loader) return null;
  try {
    return await loader();
  } catch {
    // Highlighting is an enhancement; keep the editor usable without it.
    return null;
  }
}

function applyJumpToLine(
  view: EditorView,
  jump: { line: number; seq: number },
) {
  const clampedLine = Math.min(Math.max(jump.line, 1), view.state.doc.lines);
  const lineInfo = view.state.doc.line(clampedLine);
  view.dispatch({
    selection: { anchor: lineInfo.from },
    effects: EditorView.scrollIntoView(lineInfo.from, { y: "center" }),
  });
  view.focus();
}

/** Smoothly restore a CodeMirror scroller with the same 120/800ms fallbacks
 * used for initial mount positions; returns a cleanup for the listeners. */
function applyRestoreScroll(
  view: EditorView,
  top: number,
  restoringScrollRef: { current: boolean },
): () => void {
  const scrollDom = view.scrollDOM;
  const target = Math.max(0, top);
  let cancelled = false;
  restoringScrollRef.current = true;
  if (typeof scrollDom.scrollTo === "function") {
    scrollDom.scrollTo({ top: target, behavior: "smooth" });
  } else {
    scrollDom.scrollTop = target;
  }
  const fallbackTimer = window.setTimeout(() => {
    if (cancelled) return;
    if (Math.abs(scrollDom.scrollTop - target) > 1 && scrollDom.scrollTop === 0) {
      scrollDom.scrollTop = target;
    }
  }, 120);
  const release = () => {
    if (!cancelled) restoringScrollRef.current = false;
  };
  const releaseTimer = window.setTimeout(release, 800);
  scrollDom.addEventListener("scrollend", release, { once: true });
  return () => {
    cancelled = true;
    window.clearTimeout(fallbackTimer);
    window.clearTimeout(releaseTimer);
    scrollDom.removeEventListener("scrollend", release);
    restoringScrollRef.current = false;
  };
}

/**
 * `Alt+Shift+I`: turn the current selection(s) into one caret at the end of
 * every touched line (issue #72, stage 1). Selection-only transaction, so it
 * never dirties a read-only document or adds an undo step.
 */
function splitSelectionIntoLines(view: EditorView): boolean {
  const { state } = view;
  const ranges: TextRange[] = state.selection.ranges.map((range) => ({
    from: range.from,
    to: range.to,
  }));
  const positions = splitSelectionByLine(state.doc.toString(), ranges);
  if (!positions.length) return false;
  const selection = EditorSelection.create(
    positions.map((position) => EditorSelection.cursor(position)),
    positions.length - 1,
  );
  if (selection.eq(state.selection)) return true;
  view.dispatch({ selection, userEvent: "select" });
  return true;
}

const ALT_CLICK_DRAG_TOLERANCE_PX = 4;

interface PendingAltClick {
  position: number;
  x: number;
  y: number;
  onExistingCursor: boolean;
}

const pendingAltClicks = new WeakMap<EditorView, PendingAltClick>();

function isCursorAt(
  range: { empty: boolean; from: number },
  position: number,
): boolean {
  return range.empty && range.from === position;
}

/**
 * `Alt+click` adds a cursor through CodeMirror's `clickAddsSelectionRange` +
 * `rectangularSelection`. Clicking exactly on an existing cursor would just
 * merge into that cursor, so the matching mouseup removes it after
 * CodeMirror's own selection update (yielding toggle behavior).
 */
const altClickToggleHandlers = EditorView.domEventHandlers({
  mousedown(event, view) {
    if (event.button !== 0 || !event.altKey || event.shiftKey) {
      pendingAltClicks.delete(view);
      return false;
    }
    const position = view.posAtCoords({ x: event.clientX, y: event.clientY });
    if (position === null) {
      pendingAltClicks.delete(view);
      return false;
    }
    pendingAltClicks.set(view, {
      position,
      x: event.clientX,
      y: event.clientY,
      onExistingCursor: view.state.selection.ranges.some((range) =>
        isCursorAt(range, position),
      ),
    });
    return false;
  },
  mouseup(event, view) {
    const pending = pendingAltClicks.get(view);
    if (!pending) return false;
    pendingAltClicks.delete(view);
    if (!pending.onExistingCursor) return false;
    const moved =
      Math.abs(event.clientX - pending.x) > ALT_CLICK_DRAG_TOLERANCE_PX ||
      Math.abs(event.clientY - pending.y) > ALT_CLICK_DRAG_TOLERANCE_PX;
    if (moved) {
      // Alt+drag is a rectangular selection, never a cursor toggle.
      return false;
    }
    queueMicrotask(() => {
      const selection = view.state.selection;
      const clicked = selection.ranges.findIndex((range) =>
        isCursorAt(range, pending.position),
      );
      if (clicked < 0 || selection.ranges.length <= 1) return;
      const mainRange = selection.ranges[selection.mainIndex];
      const remaining = selection.ranges.filter(
        (_, index) => index !== clicked,
      );
      let mainIndex = remaining.indexOf(mainRange);
      if (mainIndex < 0) mainIndex = Math.min(clicked, remaining.length - 1);
      view.dispatch({
        selection: EditorSelection.create(remaining, mainIndex),
        userEvent: "select.pointer",
      });
    });
    return false;
  },
});

/**
 * Multi-cursor paste: when the clipboard holds one line per cursor, insert one
 * line at each cursor in document order (single transaction). Every other
 * case (single cursor, mismatched line count, read-only) falls through to
 * CodeMirror's native paste handler.
 */
const multiCursorPasteHandlers = EditorView.domEventHandlers({
  paste(event, view) {
    if (view.state.readOnly) return false;
    const { state } = view;
    const ranges = state.selection.ranges;
    if (ranges.length < 2) return false;
    const data = event.clipboardData;
    if (!data) return false;
    const plan = planMultiCursorPaste(
      ranges.map((range) => ({ from: range.from, to: range.to })),
      data.getData("text/plain"),
      state.selection.mainIndex,
    );
    if (!plan) return false;
    view.dispatch({
      changes: state.changes(plan.edits),
      selection: EditorSelection.create(
        plan.carets.map((position) => EditorSelection.cursor(position)),
        plan.mainIndex,
      ),
      userEvent: "input.paste",
      scrollIntoView: true,
    });
    return true;
  },
});

export function CodeTextEditor({
  docKey,
  editorKind,
  language,
  initialContent,
  readOnly = false,
  jumpToLine,
  jumpToAnchor,
  restoreScroll,
  onJumpConsumed,
  initialScrollTop = 0,
  onScrollTopChange,
  onSelectionTextChange,
  onActiveHeadingChange,
  visible = true,
  onChange,
}: CodeTextEditorProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const prevDocKeyRef = useRef<string>("");
  const pendingJumpRef = useRef<{ line: number; seq: number } | null>(null);
  const pendingRestoreScrollRef = useRef<{ top: number; seq: number } | null>(
    null,
  );
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onScrollTopChangeRef = useRef(onScrollTopChange);
  onScrollTopChangeRef.current = onScrollTopChange;
  const onSelectionTextChangeRef = useRef(onSelectionTextChange);
  onSelectionTextChangeRef.current = onSelectionTextChange;
  const onActiveHeadingChangeRef = useRef(onActiveHeadingChange);
  onActiveHeadingChangeRef.current = onActiveHeadingChange;
  const onJumpConsumedRef = useRef(onJumpConsumed);
  onJumpConsumedRef.current = onJumpConsumed;
  /** Cleanup for the in-flight smooth scroll restore (decoupled from state). */
  const restoreCleanupRef = useRef<(() => void) | undefined>(undefined);
  const initialScrollTopRef = useRef(initialScrollTop);
  const initialContentRef = useRef(initialContent);
  initialContentRef.current = initialContent;
  /** Last text emitted by this editor (or accepted from the session). */
  const lastEmittedRef = useRef(initialContent);
  /** True during a programmatic sync from the other split pane. */
  const applyingExternalRef = useRef(false);
  const restoringScrollRef = useRef(false);
  const wasVisibleRef = useRef(visible);

  useEffect(() => {
    const parent = containerRef.current;
    if (!parent) return;
    let disposed = false;
    let view: EditorView | null = null;
    let scrollDom: HTMLElement | null = null;
    let releaseTimer: number | undefined;
    let fallbackTimer: number | undefined;
    let liveRegion: HTMLDivElement | null = null;
    let lastSelectionAnnouncement = "";

    let headingFrame = 0;
    const reportScrollHeading = () => {
      const current = viewRef.current;
      if (!current) return;
      const rect = current.scrollDOM.getBoundingClientRect();
      const pos = current.posAtCoords({
        x: rect.left + 40,
        y: Math.min(rect.bottom - 2, rect.top + 60),
      });
      if (pos === null) return;
      const line = current.state.doc.lineAt(pos).number;
      onActiveHeadingChangeRef.current?.(
        headingIndexAtLine(current.state, line),
      );
    };
    const onScroll = () => {
      if (!scrollDom) return;
      if (!restoringScrollRef.current) {
        onScrollTopChangeRef.current?.(scrollDom.scrollTop);
      }
      if (!headingFrame) {
        headingFrame = window.requestAnimationFrame(() => {
          headingFrame = 0;
          reportScrollHeading();
        });
      }
    };

    const build = async () => {
      const lang =
        editorKind === "text" ? null : await loadLanguageExtension(language);
      if (disposed) return;

      const extensions: Extension[] = [
        history(),
        drawSelection(),
        EditorView.lineWrapping,
        // Multi-cursor editing (issue #72, stage 1): reuse CodeMirror's own
        // multi-selection support instead of a custom layer.
        EditorState.allowMultipleSelections.of(true),
        EditorView.clickAddsSelectionRange.of(
          (event) => event.altKey && !event.shiftKey,
        ),
        rectangularSelection(),
        crosshairCursor(),
        search({ top: true }),
        altClickToggleHandlers,
        multiCursorPasteHandlers,
        keymap.of([
          // Ctrl+H opens the same panel, which carries the replace controls.
          { key: "Mod-h", run: openSearchPanel },
          // Multi-cursor shortcuts are listed explicitly so they stay ahead
          // of the default/search keymaps.
          { key: "Mod-d", run: selectNextOccurrence, preventDefault: true },
          { key: "Mod-Shift-l", run: selectSelectionMatches },
          { key: "Mod-Alt-ArrowUp", run: addCursorAbove },
          { key: "Mod-Alt-ArrowDown", run: addCursorBelow },
          { key: "Alt-Shift-i", run: splitSelectionIntoLines },
          { key: "Escape", run: simplifySelection },
          ...defaultKeymap,
          ...historyKeymap,
          ...foldKeymap,
          indentWithTab,
          ...searchKeymap,
        ]),
        EditorState.readOnly.of(readOnly),
        EditorView.updateListener.of((update) => {
          if (update.selectionSet || update.docChanged) {
            const selection = update.state.selection;
            const { from, to } = selection.main;
            onSelectionTextChangeRef.current?.(
              from === to ? "" : update.state.sliceDoc(from, to),
            );
            if (liveRegion) {
              const announcement = formatSelectionCount(
                selection.ranges.length,
              );
              if (announcement !== lastSelectionAnnouncement) {
                lastSelectionAnnouncement = announcement;
                liveRegion.textContent = announcement;
              }
            }
            if (update.selectionSet) {
              const line = update.state.doc.lineAt(from).number;
              onActiveHeadingChangeRef.current?.(
                headingIndexAtLine(update.state, line),
              );
            }
          }
          if (!update.docChanged) return;
          const next = update.state.doc.toString();
          if (applyingExternalRef.current) return;
          lastEmittedRef.current = next;
          onChangeRef.current(next);
        }),
      ];

      if (editorKind === "text") {
        extensions.push(proseTextTheme);
      } else {
        extensions.push(
          lineNumbers(),
          highlightActiveLine(),
          highlightActiveLineGutter(),
          foldGutter(),
          bracketMatching(),
          indentOnInput(),
          syntaxHighlighting(notevaHighlightStyle, { fallback: true }),
          codeTheme,
        );
        if (lang) extensions.push(lang);
      }

      const sameDocKey = docKey === prevDocKeyRef.current;
      const currentDoc = viewRef.current?.state.doc.toString();
      const doc =
        currentDoc !== undefined && sameDocKey
          ? currentDoc
          : initialContentRef.current;
      if (!sameDocKey) lastEmittedRef.current = doc;
      const state = EditorState.create({ doc, extensions });
      prevDocKeyRef.current = docKey;

      view = new EditorView({ state, parent });
      viewRef.current = view;
      // Screen-reader hint for multi-cursor editing; visually hidden and
      // removed together with the view.
      liveRegion = document.createElement("div");
      liveRegion.setAttribute("aria-live", "polite");
      liveRegion.setAttribute("aria-atomic", "true");
      liveRegion.style.cssText =
        "position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0;";
      parent.appendChild(liveRegion);
      const pending = pendingJumpRef.current;
      const pendingRestore = pendingRestoreScrollRef.current;
      if (pending) {
        pendingJumpRef.current = null;
        pendingRestoreScrollRef.current = null;
        if (pendingRestore) onJumpConsumedRef.current?.(pendingRestore.seq);
        applyJumpToLine(view, pending);
      } else if (pendingRestore) {
        pendingRestoreScrollRef.current = null;
        restoreCleanupRef.current?.();
        restoreCleanupRef.current = applyRestoreScroll(
          view,
          pendingRestore.top,
          restoringScrollRef,
        );
        onJumpConsumedRef.current?.(pendingRestore.seq);
      } else {
        const target = initialScrollTopRef.current;
        if (target > 0) {
          scrollDom = view.scrollDOM;
          restoringScrollRef.current = true;
          scrollDom.addEventListener("scroll", onScroll, { passive: true });
          if (typeof scrollDom.scrollTo === "function") {
            scrollDom.scrollTo({ top: target, behavior: "smooth" });
          } else {
            scrollDom.scrollTop = target;
          }
          fallbackTimer = window.setTimeout(() => {
            if (disposed) return;
            if (
              scrollDom &&
              Math.abs(scrollDom.scrollTop - target) > 1 &&
              scrollDom.scrollTop === 0
            ) {
              scrollDom.scrollTop = target;
            }
          }, 120);
          releaseTimer = window.setTimeout(() => {
            restoringScrollRef.current = false;
          }, 800);
        }
      }
      if (scrollDom === null) {
        scrollDom = view.scrollDOM;
        scrollDom.addEventListener("scroll", onScroll, { passive: true });
      }
    };
    void build();

    return () => {
      disposed = true;
      if (headingFrame) window.cancelAnimationFrame(headingFrame);
      if (releaseTimer !== undefined) window.clearTimeout(releaseTimer);
      if (fallbackTimer !== undefined) window.clearTimeout(fallbackTimer);
      restoreCleanupRef.current?.();
      restoreCleanupRef.current = undefined;
      if (scrollDom) scrollDom.removeEventListener("scroll", onScroll);
      liveRegion?.remove();
      liveRegion = null;
      lastSelectionAnnouncement = "";
      view?.destroy();
      if (viewRef.current === view) viewRef.current = null;
      restoringScrollRef.current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docKey, editorKind, language, readOnly]);

  // External content sync for the same document shown in the other split pane.
  useEffect(() => {
    const view = viewRef.current;
    if (!view || prevDocKeyRef.current !== docKey) return;
    if (initialContent === lastEmittedRef.current) return;
    lastEmittedRef.current = initialContent;
    const current = view.state.doc.toString();
    if (current === initialContent) return;
    const scrollTop = view.scrollDOM.scrollTop;
    applyingExternalRef.current = true;
    try {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: initialContent },
      });
    } finally {
      applyingExternalRef.current = false;
    }
    view.scrollDOM.scrollTop = scrollTop;
  }, [initialContent, docKey]);

  useEffect(() => {
    if (!jumpToLine) return;
    const view = viewRef.current;
    if (!view) {
      // The language chunk is still loading; jump once the editor exists.
      pendingJumpRef.current = jumpToLine;
      return;
    }
    applyJumpToLine(view, jumpToLine);
  }, [jumpToLine]);

  // Navigation-history replay into an already open tab: restore its recorded
  // reading position; defer until the view exists while a grammar loads. The
  // scroll cleanup lives in a ref so consuming the request (clearing the prop
  // upstream) does not cancel the smooth scroll mid-flight.
  useEffect(() => {
    if (!restoreScroll) return;
    const view = viewRef.current;
    if (!view) {
      pendingRestoreScrollRef.current = restoreScroll;
      return;
    }
    restoreCleanupRef.current?.();
    restoreCleanupRef.current = applyRestoreScroll(
      view,
      restoreScroll.top,
      restoringScrollRef,
    );
    onJumpConsumedRef.current?.(restoreScroll.seq);
  }, [restoreScroll]);

  // Markdown source view / large read-only files have no heading anchors to
  // resolve; consume the request so it cannot linger until another pane or
  // WYSIWYG mode later becomes the active target.
  useEffect(() => {
    if (!jumpToAnchor) return;
    onJumpConsumedRef.current?.(jumpToAnchor.seq);
  }, [jumpToAnchor]);

  useEffect(() => {
    const becameVisible = visible && !wasVisibleRef.current;
    wasVisibleRef.current = visible;
    if (!becameVisible) return;
    const frame = window.requestAnimationFrame(() => {
      const view = viewRef.current;
      if (!view) return;
      view.requestMeasure();
      view.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [visible]);

  return <div ref={containerRef} className="cm-host" />;
}
