import { useEffect, type MutableRefObject } from "react";
import { TextSelection } from "@tiptap/pm/state";
import type { Node as PMNode } from "@tiptap/pm/model";
import { findRangesInSpans } from "../../core/find";
import type { FindSpan } from "../../core/find";
import { findHighlightKey, type FindRange } from "./extensions";
import {
  headingFoldKey,
  unfoldPositionsForRange,
} from "../extensions/HeadingFold";
import type { EditorInstance } from "./helpers";

export interface JumpToLineTarget {
  line: number;
  keyword?: string;
  seq: number;
}

function collectMatches(doc: PMNode, keyword: string): FindRange[] {
  const matches: FindRange[] = [];
  const needle = keyword.trim();
  if (!needle) return matches;
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    const spans: FindSpan[] = [];
    node.forEach((child, offset) => {
      if (child.isText && child.text) {
        spans.push({ text: child.text, docFrom: pos + 1 + offset });
      }
    });
    matches.push(...findRangesInSpans(spans, needle, false));
    return false;
  });
  return matches;
}

/** How many whole matches of `keyword` appear in `source` before `line`. */
export function matchOccurrenceBeforeLine(
  source: string,
  keyword: string,
  line: number,
): number {
  const needle = keyword.trim().toLowerCase();
  if (!needle || line <= 1) return 0;
  const head = source
    .split(/\r?\n/)
    .slice(0, line - 1)
    .join("\n")
    .toLowerCase();
  let count = 0;
  let index = head.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = head.indexOf(needle, index + needle.length);
  }
  return count;
}

function blockPosForLine(
  editor: EditorInstance,
  line: number,
  source: string,
): number {
  const doc = editor.state.doc;
  if (doc.childCount === 0) return 1;
  // Source line numbers and ProseMirror block indexes rarely map 1:1; pick the
  // proportionally nearest top-level block as a best-effort destination.
  const totalLines = source.split(/\r?\n/).length;
  const ratio =
    totalLines <= 1 ? 0 : (Math.max(1, line) - 1) / Math.max(1, totalLines - 1);
  const index = Math.max(
    0,
    Math.min(doc.childCount - 1, Math.round(ratio * (doc.childCount - 1))),
  );
  let pos = 0;
  for (let i = 0; i < index; i += 1) pos += doc.child(i).nodeSize;
  return Math.min(doc.content.size, pos + 1);
}

/**
 * Jump to a full-text search hit (or an outline line). In the rich editor the
 * source line is translated into the matching occurrence of the search keyword,
 * then the match is briefly highlighted and scrolled into view.
 */
export function useJumpToMatch(
  editorRef: MutableRefObject<EditorInstance | null>,
  sourceRef: MutableRefObject<string>,
  target: JumpToLineTarget | null | undefined,
  findOpenRef: MutableRefObject<{ open: boolean }>,
): void {
  const seq = target?.seq ?? null;
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor || !target) return;
    let highlightTimer: number | undefined;
    const tr = editor.state.tr;
    const matches = target.keyword
      ? collectMatches(editor.state.doc, target.keyword)
      : [];
    if (matches.length > 0) {
      const occurrence = matchOccurrenceBeforeLine(
        sourceRef.current,
        target.keyword ?? "",
        target.line,
      );
      const match = matches[Math.min(occurrence, matches.length - 1)];
      tr.setSelection(TextSelection.create(tr.doc, match.from, match.to));
      tr.setMeta(findHighlightKey, { matches: [match], activeIndex: 0 });
      const unfoldPositions = unfoldPositionsForRange(
        editor.state,
        match.from,
        match.to,
      );
      if (unfoldPositions.length > 0) {
        tr.setMeta(headingFoldKey, { unfoldPositions });
      }
      editor.view.dispatch(tr);
      // Scroll only after the unfold/highlight transaction updated the DOM.
      editor.view.dispatch(editor.state.tr.scrollIntoView());
      highlightTimer = window.setTimeout(() => {
        const current = editorRef.current;
        if (!current || findOpenRef.current.open) return;
        current.view.dispatch(
          current.state.tr.setMeta(findHighlightKey, {
            matches: [],
            activeIndex: 0,
          }),
        );
      }, 1800);
    } else {
      const pos = blockPosForLine(editor, target.line, sourceRef.current);
      tr.setSelection(TextSelection.near(tr.doc.resolve(pos), 1));
      const unfoldPositions = unfoldPositionsForRange(
        editor.state,
        tr.selection.from,
        tr.selection.to,
      );
      if (unfoldPositions.length > 0) {
        tr.setMeta(headingFoldKey, { unfoldPositions });
      }
      editor.view.dispatch(tr);
      editor.view.dispatch(editor.state.tr.scrollIntoView());
    }
    return () => {
      if (highlightTimer) window.clearTimeout(highlightTimer);
    };
    // The sequence number changes for every new jump; the target object itself
    // is recreated on each App render and must not restart the effect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seq]);
}
