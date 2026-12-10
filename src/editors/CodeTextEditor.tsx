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
import { tags as t } from "@lezer/highlight";
import { python } from "@codemirror/lang-python";
import { sql } from "@codemirror/lang-sql";
import { javascript } from "@codemirror/lang-javascript";
import { html } from "@codemirror/lang-html";
import { css } from "@codemirror/lang-css";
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
    fontSize: "13.5px",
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
    fontSize: "15.5px",
    color: "var(--text-primary)",
  },
  ".cm-scroller": {
    fontFamily: "var(--font-sans)",
    lineHeight: "1.85",
    padding: "36px 40px 100px",
  },
  ".cm-content": {
    maxWidth: "780px",
    margin: "0 auto",
    color: "var(--text-primary)",
  },
  ".cm-activeLine": { backgroundColor: "transparent" },
  ".cm-cursor": { borderLeftColor: "var(--accent)", borderLeftWidth: "2px" },
  "&.cm-focused": { outline: "none" },
});

function languageExtension(language: string): Extension | null {
  if (language === "sql") return sql();
  if (language === "python") return python();
  if (language === "javascript") return javascript({ jsx: true, typescript: true });
  if (language === "html") return html();
  if (language === "css") return css();
  return null;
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
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  useEffect(() => {
    const parent = containerRef.current;
    if (!parent) return;

    const extensions: Extension[] = [
      history(),
      drawSelection(),
      EditorView.lineWrapping,
      keymap.of([...defaultKeymap, ...historyKeymap, ...foldKeymap, indentWithTab]),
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
      const lang = languageExtension(language);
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

    const view = new EditorView({ state, parent });
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docKey, editorKind, language, readOnly]);

  useEffect(() => {
    if (!jumpToLine || !viewRef.current) return;
    const view = viewRef.current;
    const clampedLine = Math.min(Math.max(jumpToLine.line, 1), view.state.doc.lines);
    const lineInfo = view.state.doc.line(clampedLine);
    view.dispatch({
      selection: { anchor: lineInfo.from },
      effects: EditorView.scrollIntoView(lineInfo.from, { y: "center" }),
    });
    view.focus();
  }, [jumpToLine]);

  return <div ref={containerRef} className="cm-host" />;
}