import { useEffect, useRef } from "react";
import { EditorState, type Extension } from "@codemirror/state";
import {
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
} from "@codemirror/commands";
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  indentOnInput,
  HighlightStyle,
  syntaxHighlighting,
} from "@codemirror/language";
import { openSearchPanel, search, searchKeymap } from "@codemirror/search";
import { tags as t } from "@lezer/highlight";
import type { EditorKind } from "../types/document";

export interface CodeTextEditorProps {
  docKey: string;
  editorKind: EditorKind;
  language: string;
  initialContent: string;
  readOnly?: boolean;
  jumpToLine?: { line: number; seq: number } | null;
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

export function CodeTextEditor({
  docKey,
  editorKind,
  language,
  initialContent,
  readOnly = false,
  jumpToLine,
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
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onScrollTopChangeRef = useRef(onScrollTopChange);
  onScrollTopChangeRef.current = onScrollTopChange;
  const onSelectionTextChangeRef = useRef(onSelectionTextChange);
  onSelectionTextChangeRef.current = onSelectionTextChange;
  const onActiveHeadingChangeRef = useRef(onActiveHeadingChange);
  onActiveHeadingChangeRef.current = onActiveHeadingChange;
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
        search({ top: true }),
        keymap.of([
          // Ctrl+H opens the same panel, which carries the replace controls.
          { key: "Mod-h", run: openSearchPanel },
          ...defaultKeymap,
          ...historyKeymap,
          ...foldKeymap,
          indentWithTab,
          ...searchKeymap,
        ]),
        EditorState.readOnly.of(readOnly),
        EditorView.updateListener.of((update) => {
          if (update.selectionSet || update.docChanged) {
            const { from, to } = update.state.selection.main;
            onSelectionTextChangeRef.current?.(
              from === to ? "" : update.state.sliceDoc(from, to),
            );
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
      const pending = pendingJumpRef.current;
      if (pending) {
        pendingJumpRef.current = null;
        applyJumpToLine(view, pending);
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
      if (scrollDom) scrollDom.removeEventListener("scroll", onScroll);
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
