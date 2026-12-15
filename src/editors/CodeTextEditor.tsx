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
  onChange: (value: string) => void;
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
  onChange,
}: CodeTextEditorProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const prevDocKeyRef = useRef<string>("");
  const pendingJumpRef = useRef<{ line: number; seq: number } | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  useEffect(() => {
    const parent = containerRef.current;
    if (!parent) return;
    let disposed = false;
    let view: EditorView | null = null;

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
          if (update.docChanged) onChangeRef.current(update.state.doc.toString());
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

      const currentDoc = viewRef.current?.state.doc.toString();
      const state = EditorState.create({
        doc:
          currentDoc !== undefined && docKey === prevDocKeyRef.current
            ? currentDoc
            : initialContent,
        extensions,
      });
      prevDocKeyRef.current = docKey;

      view = new EditorView({ state, parent });
      viewRef.current = view;
      const pending = pendingJumpRef.current;
      if (pending) {
        pendingJumpRef.current = null;
        applyJumpToLine(view, pending);
      }
    };
    void build();

    return () => {
      disposed = true;
      view?.destroy();
      if (viewRef.current === view) viewRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docKey, editorKind, language, readOnly]);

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

  return <div ref={containerRef} className="cm-host" />;
}