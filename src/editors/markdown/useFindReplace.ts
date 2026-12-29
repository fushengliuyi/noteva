import { useEffect, useRef, useState, type MutableRefObject } from "react";
import {
  compileFindRegex,
  expandRegexReplacement,
  findRegexRangesInSpans,
  findRangesInSpans,
} from "../../core/find";
import type { FindSpan } from "../../core/find";
import {
  DEFAULT_KEYMAP,
  chordFromEvent,
  type ResolvedKeymap,
} from "../../core/keybindings";
import { isKeyRecording } from "../../core/keyRecording";
import type { EditorInstance } from "./helpers";
import { findHighlightKey, type FindRange } from "./extensions";
import {
  headingFoldKey,
  unfoldPositionsForRange,
} from "../extensions/HeadingFold";
import { collapseMultiCursor } from "../extensions/MultiCursor";

/**
 * Replace one match in a single transaction, also unfolding any fold hiding it.
 * The replacement stays one undo step; fold state is view-only metadata.
 */
export function replaceCurrentMatchInEditor(
  instance: EditorInstance,
  match: FindRange,
  replacement: string,
): void {
  const { tr } = instance.state;
  const unfoldPositions = unfoldPositionsForRange(
    instance.state,
    match.from,
    match.to,
  );
  if (unfoldPositions.length > 0) {
    tr.setMeta(headingFoldKey, { unfoldPositions });
  }
  tr.insertText(replacement, match.from, match.to);
  instance.view.dispatch(tr);
}

/**
 * Unfold every fold hiding any match first (meta-only, not in history), then
 * replace all matches backwards in one document transaction (single undo).
 */
export function replaceAllMatchesInEditor(
  instance: EditorInstance,
  matches: FindRange[],
  replacementFor: (match: FindRange) => string,
): void {
  const unfold = new Set<number>();
  for (const match of matches) {
    for (const pos of unfoldPositionsForRange(
      instance.state,
      match.from,
      match.to,
    )) {
      unfold.add(pos);
    }
  }
  if (unfold.size > 0) {
    const metaTr = instance.state.tr
      .setMeta(headingFoldKey, { unfoldPositions: [...unfold] })
      .setMeta("addToHistory", false);
    instance.view.dispatch(metaTr);
  }
  const { tr } = instance.state;
  // Walk backwards so earlier ranges stay valid as later text changes.
  for (let i = matches.length - 1; i >= 0; i--) {
    tr.insertText(
      replacementFor(matches[i]),
      matches[i].from,
      matches[i].to,
    );
  }
  instance.view.dispatch(tr);
}

export interface FindReplaceApi {
  findOpen: boolean;
  findReplaceOpen: boolean;
  setFindReplaceOpen: (open: boolean) => void;
  findQuery: string;
  setFindQuery: (query: string) => void;
  findCaseSensitive: boolean;
  setFindCaseSensitive: (value: boolean) => void;
  findRegex: boolean;
  setFindRegex: (value: boolean) => void;
  findRegexError: boolean;
  replaceText: string;
  setReplaceText: (value: string) => void;
  findIndex: number;
  findTotal: number;
  findInputRef: MutableRefObject<HTMLInputElement | null>;
  replaceInputRef: MutableRefObject<HTMLInputElement | null>;
  findUiRef: MutableRefObject<{
    open: boolean;
    query: string;
    caseSensitive: boolean;
    regex: boolean;
    index: number;
  }>;
  runFind: (
    query: string,
    caseSensitive: boolean,
    regex: boolean,
    target?: number,
  ) => void;
  stepFind: (delta: number) => void;
  replaceCurrentMatch: () => void;
  replaceAllMatches: () => void;
  openFind: (withReplace: boolean) => void;
  openFindRef: MutableRefObject<(withReplace: boolean) => void>;
  closeFind: () => void;
  refreshFind: (instance: EditorInstance, scrollActive: boolean) => void;
  resetFindForDoc: (instance: EditorInstance) => void;
}

export function useFindReplace(
  editorRef: MutableRefObject<EditorInstance | null>,
  readOnly: boolean,
  keybindingsRef?: MutableRefObject<ResolvedKeymap>,
): FindReplaceApi {
  const [findOpen, setFindOpen] = useState(false);
  const [findReplaceOpen, setFindReplaceOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findCaseSensitive, setFindCaseSensitive] = useState(false);
  const [findRegex, setFindRegex] = useState(false);
  const [findRegexError, setFindRegexError] = useState(false);
  const [replaceText, setReplaceText] = useState("");
  const [findIndex, setFindIndex] = useState(0);
  const [findTotal, setFindTotal] = useState(0);
  /** Bumped on every find shortcut so the focus effect re-runs even when the bar stays open. */
  const [findFocusSeq, setFindFocusSeq] = useState(0);
  const findFocusTargetRef = useRef<"query" | "replace">("query");
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const replaceInputRef = useRef<HTMLInputElement | null>(null);
  const findUiRef = useRef({
    open: false,
    query: "",
    caseSensitive: false,
    regex: false,
    index: 0,
  });
  findUiRef.current = {
    open: findOpen,
    query: findQuery,
    caseSensitive: findCaseSensitive,
    regex: findRegex,
    index: findIndex,
  };

  /** All non-overlapping matches of `query` inside the current document. */
  const collectFindMatches = (
    instance: EditorInstance,
    query: string,
    caseSensitive: boolean,
    regex = false,
  ): FindRange[] => {
    const matches: FindRange[] = [];
    if (!query) {
      setFindRegexError(false);
      return matches;
    }
    if (regex && !compileFindRegex(query, caseSensitive)) {
      setFindRegexError(true);
      return matches;
    }
    setFindRegexError(false);
    instance.state.doc.descendants((node, pos) => {
      if (!node.isTextblock) return true;
      // Gather the block's inline text nodes in order: marks (bold, italic,
      // links, inline code, highlight) split them while document positions
      // stay contiguous, so a phrase crossing those boundaries still matches.
      const spans: FindSpan[] = [];
      node.forEach((child, offset) => {
        if (child.isText && child.text) {
          spans.push({ text: child.text, docFrom: pos + 1 + offset });
        }
      });
      matches.push(
        ...(regex
          ? findRegexRangesInSpans(spans, query, caseSensitive)
          : findRangesInSpans(spans, query, caseSensitive)),
      );
      return false; // the whole textblock is covered; skip its inline children
    });
    return matches;
  };

  const applyFindDecorations = (
    instance: EditorInstance,
    matches: FindRange[],
    activeIndex: number,
    scrollActive: boolean,
  ) => {
    const { tr } = instance.state;
    tr.setMeta(findHighlightKey, { matches, activeIndex });
    if (matches.length > 0) {
      const target = Math.min(Math.max(activeIndex, 0), matches.length - 1);
      // A hit inside a folded heading's hidden blocks must be revealed in the
      // same transaction; scroll only after the fold decorations are removed.
      const unfoldPositions = unfoldPositionsForRange(
        instance.state,
        matches[target].from,
        matches[target].to,
      );
      if (unfoldPositions.length > 0) {
        tr.setMeta(headingFoldKey, { unfoldPositions });
      }
    }
    instance.view.dispatch(tr);
    if (scrollActive && matches.length > 0) {
      const target = Math.min(Math.max(activeIndex, 0), matches.length - 1);
      try {
        const domAt = instance.view.domAtPos(matches[target].from);
        const el =
          domAt.node.nodeType === Node.TEXT_NODE
            ? domAt.node.parentElement
            : (domAt.node as HTMLElement);
        el?.scrollIntoView({ block: "center" });
      } catch {
        // A stale position during a concurrent edit is harmless: the next
        // refresh scrolls again.
      }
    }
  };

  /** Recompute highlights for the current query, clamping the active index. */
  const refreshFind = (instance: EditorInstance, scrollActive: boolean) => {
    const { query, caseSensitive, regex, index } = findUiRef.current;
    const matches = collectFindMatches(instance, query, caseSensitive, regex);
    const total = matches.length;
    const active = total === 0 ? 0 : Math.min(index, total - 1);
    applyFindDecorations(instance, matches, active, scrollActive);
    setFindTotal(total);
    setFindIndex(active);
  };

  const runFind = (
    query: string,
    caseSensitive: boolean,
    regex: boolean,
    target = 0,
  ) => {
    const instance = editorRef.current;
    if (!instance) return;
    const matches = collectFindMatches(instance, query, caseSensitive, regex);
    const total = matches.length;
    if (total === 0) {
      applyFindDecorations(instance, [], 0, false);
      setFindTotal(0);
      setFindIndex(0);
      return;
    }
    const active = ((target % total) + total) % total;
    applyFindDecorations(instance, matches, active, true);
    setFindTotal(total);
    setFindIndex(active);
  };

  /** Enter / Shift+Enter in the find input: next / previous match, wrapping. */
  const stepFind = (delta: number) => {
    const instance = editorRef.current;
    if (!instance) return;
    const { query, caseSensitive, regex, index } = findUiRef.current;
    const matches = collectFindMatches(instance, query, caseSensitive, regex);
    const total = matches.length;
    if (total === 0) {
      applyFindDecorations(instance, [], 0, false);
      setFindTotal(0);
      setFindIndex(0);
      return;
    }
    const active = (index + delta + total) % total;
    applyFindDecorations(instance, matches, active, true);
    setFindTotal(total);
    setFindIndex(active);
  };

  /**
   * Replace the active match in one transaction so Ctrl+Z reverts exactly one
   * replacement, then re-run the query to keep the highlights truthful.
   */
  const replaceCurrentMatch = () => {
    const instance = editorRef.current;
    if (!instance || readOnly) return;
    const { query, caseSensitive, regex, index } = findUiRef.current;
    const matches = collectFindMatches(instance, query, caseSensitive, regex);
    if (matches.length === 0) return;
    const active = Math.min(index, matches.length - 1);
    const replacement = regex
      ? expandRegexReplacement(matches[active].groups ?? [], replaceText)
      : replaceText;
    replaceCurrentMatchInEditor(instance, matches[active], replacement);
    const remaining = collectFindMatches(instance, query, caseSensitive, regex);
    const next =
      remaining.length === 0 ? 0 : Math.min(active, remaining.length - 1);
    applyFindDecorations(instance, remaining, next, remaining.length > 0);
    setFindTotal(remaining.length);
    setFindIndex(next);
  };

  /** Replace every match in one transaction (a single undo step). */
  const replaceAllMatches = () => {
    const instance = editorRef.current;
    if (!instance || readOnly) return;
    const { query, caseSensitive, regex } = findUiRef.current;
    const matches = collectFindMatches(instance, query, caseSensitive, regex);
    if (matches.length === 0) return;
    replaceAllMatchesInEditor(instance, matches, (match) =>
      regex
        ? expandRegexReplacement(match.groups ?? [], replaceText)
        : replaceText,
    );
    const remaining = collectFindMatches(instance, query, caseSensitive, regex);
    applyFindDecorations(instance, remaining, 0, remaining.length > 0);
    setFindTotal(remaining.length);
    setFindIndex(0);
  };

  const openFind = (withReplace: boolean) => {
    const instance = editorRef.current;
    // Opening fresh with document text selected starts from that selection.
    let prefill: string | null = null;
    if (instance && !findUiRef.current.open) {
      // Find is a single-selection surface: collapse extra cursors first so
      // the prefill and step navigation read only the primary range.
      collapseMultiCursor(instance.view);
      const { from, to, empty } = instance.state.selection;
      if (!empty) {
        const selected = instance.state.doc
          .textBetween(from, to, "\n")
          .trim();
        if (selected) prefill = selected.slice(0, 200);
      }
    }
    setFindOpen(true);
    if (withReplace) setFindReplaceOpen(true);
    if (prefill !== null) {
      setFindQuery(prefill);
      runFind(prefill, findUiRef.current.caseSensitive, findUiRef.current.regex, 0);
    }
    // Ctrl+H with a query goes straight to the replace field; with an empty
    // query (or plain Ctrl+F) focus stays in the query field.
    const effectiveQuery = prefill ?? findUiRef.current.query;
    findFocusTargetRef.current =
      withReplace && effectiveQuery !== "" ? "replace" : "query";
    setFindFocusSeq((seq) => seq + 1);
  };
  const openFindRef = useRef(openFind);
  openFindRef.current = openFind;

  const closeFind = () => {
    setFindOpen(false);
    setFindReplaceOpen(false);
    setFindQuery("");
    setFindTotal(0);
    setFindIndex(0);
    const instance = editorRef.current;
    if (instance) {
      const { tr } = instance.state;
      tr.setMeta(findHighlightKey, { matches: [], activeIndex: 0 });
      instance.view.dispatch(tr);
      if (!readOnly) instance.commands.focus();
    }
  };

  const resetFindForDoc = (instance: EditorInstance) => {
    setFindOpen(false);
    setFindReplaceOpen(false);
    setFindQuery("");
    setFindTotal(0);
    setFindIndex(0);
    const clearFindTr = instance.state.tr;
    clearFindTr.setMeta(findHighlightKey, { matches: [], activeIndex: 0 });
    instance.view.dispatch(clearFindTr);
  };

  // One deterministic focus step per shortcut: the intent recorded by
  // openFind() decides between the query and replace fields, and the sequence
  // counter re-runs it when the same shortcut fires while the bar is open.
  useEffect(() => {
    if (!findOpen) return;
    const timer = window.setTimeout(() => {
      const wantReplace =
        findFocusTargetRef.current === "replace" && findReplaceOpen;
      const target = wantReplace
        ? replaceInputRef.current
        : findInputRef.current;
      target?.focus();
      if (!wantReplace) target?.select();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [findOpen, findReplaceOpen, findFocusSeq]);

  // Window-level find shortcuts: with focus outside the ProseMirror surface
  // (sidebar, tab bar, the find bar itself) WebView2 would run its own find
  // dialog, so the in-app find bar wins instead. CodeMirror keeps its own
  // search panel, and form controls are never hijacked.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (isKeyRecording()) return;
      const chord = chordFromEvent(event);
      if (!chord) return;
      const km = keybindingsRef?.current ?? DEFAULT_KEYMAP;
      const hit = km.globalIndex.get(chord);
      if (hit !== "edit.find" && hit !== "edit.replace") return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target?.closest(".cm-editor")) return;
      // Split panes each register a window capture listener. Only the editor
      // that owns the event target (or holds focus for surfaces outside any
      // ProseMirror) may handle the chord; other instances must not fan out.
      const pm = target?.closest(".ProseMirror") ?? null;
      const insideFindBar = Boolean(target?.closest(".editor-find-bar"));
      const ownView = editorRef.current?.view ?? null;
      if (ownView) {
        if (pm) {
          if (pm !== ownView.dom) return;
        } else if (insideFindBar) {
          const ownBar =
            findInputRef.current?.closest(".editor-find-bar") ?? null;
          if (!ownBar || !target || !ownBar.contains(target)) return;
        } else {
          let hasFocus = false;
          try {
            hasFocus = ownView.hasFocus();
          } catch {
            hasFocus = false;
          }
          if (!hasFocus) {
            // Preserve the single-editor global fallback (sidebar/tab bar),
            // but never let an unfocused pane handle keys in a split layout.
            const pmCount =
              typeof document === "undefined"
                ? 1
                : document.querySelectorAll(".ProseMirror").length;
            if (pmCount > 1) return;
          }
        }
      }
      // Inside the ProseMirror surface, the editor owns any chord mapped in the
      // Markdown scope; global find chords still open the in-app find bar.
      const insideProseMirror = Boolean(pm);
      if (insideProseMirror && km.markdownIndex.has(chord)) return;
      if (!insideFindBar && target) {
        const tag = target.tagName.toLowerCase();
        if (
          tag === "input" ||
          tag === "textarea" ||
          tag === "select" ||
          (target.isContentEditable && !insideProseMirror)
        ) {
          return;
        }
      }
      event.preventDefault();
      event.stopPropagation();
      openFindRef.current(hit === "edit.replace");
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  return {
    findOpen,
    findReplaceOpen,
    setFindReplaceOpen,
    findQuery,
    setFindQuery,
    findCaseSensitive,
    setFindCaseSensitive,
    findRegex,
    setFindRegex,
    findRegexError,
    replaceText,
    setReplaceText,
    findIndex,
    findTotal,
    findInputRef,
    replaceInputRef,
    findUiRef,
    runFind,
    stepFind,
    replaceCurrentMatch,
    replaceAllMatches,
    openFind,
    openFindRef,
    closeFind,
    refreshFind,
    resetFindForDoc,
  };
}
