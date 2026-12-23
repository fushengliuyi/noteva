import { useEffect, useMemo, useRef, useState } from "react";
import { EditorContent, useEditor } from "@tiptap/react";
import { TextSelection, type Transaction } from "@tiptap/pm/state";
import { Paintbrush } from "lucide-react";
import {
  combineFrontmatter,
  extractFrontmatter,
} from "../core/frontmatter";
import { tiptapJsonToMarkdown } from "../core/markdownCodec";
import {
  isOutlinePanelVisible,
  OUTLINE_PANEL_EVENT,
} from "../core/outline";
import { FLUSH_EDITORS_EVENT } from "../hooks/useAutoSave";
import { starterFrontmatter } from "../core/frontmatterProps";
import { tagAtTextOffset } from "../core/tags";
import { pushToast } from "../core/toastStore";
import type { WorkspaceNote } from "../types/workspace";
import { alignTableColumnTransaction } from "./tableAlign";
import {
  BLOCK_HANDLE_HALF,
  BUBBLE_WIDTH_EST,
  blockHandleLeft,
  firstLineCenter,
  isNonTextBlock,
  type EditorInstance,
} from "./markdown/helpers";
import { buildEditorConfig } from "./markdown/editorConfig";
import { useFindReplace } from "./markdown/useFindReplace";
import { useWikiMenu } from "./markdown/useWikiMenu";
import { useSlashCommands, useSlashMenuState } from "./markdown/useSlashMenu";
import { useImageOverlay } from "./markdown/useImageOverlay";
import { useHtmlBlockToolbar } from "./markdown/useHtmlBlockToolbar";
import { useSelectionBubble } from "./markdown/useSelectionBubble";
import { useBlockHandles } from "./markdown/useBlockHandles";
import {
  useBlockSelection,
  type BlockSelectionApi,
} from "./markdown/useBlockSelection";
import { useEditorLifecycle } from "./markdown/useEditorLifecycle";
import {
  useJumpToMatch,
  type JumpToLineTarget,
} from "./markdown/useJumpToMatch";
import { FindReplaceBar } from "./markdown/FindReplaceBar";
import { TableContextBar } from "./markdown/TableContextBar";
import { TableControlsOverlay } from "./markdown/TableControlsOverlay";
import {
  useTableControls,
  type TableControlsApi,
} from "./markdown/useTableControls";
import { FrontmatterCard } from "./markdown/FrontmatterCard";
import { FloatingToolbar } from "./markdown/FloatingToolbar";
import { SlashMenu } from "./markdown/SlashMenu";
import { WikiMenu } from "./markdown/WikiMenu";
import { BlockHandleOverlay } from "./markdown/BlockHandleOverlay";
import { BlockSelectionOverlay } from "./markdown/BlockSelectionOverlay";
import { ImageOverlay } from "./markdown/ImageOverlay";
import { HtmlBlockBar } from "./markdown/HtmlBlockBar";
import type { BlockAnchor, BlockDropLine } from "./markdown/types";
import { WORKSPACE_NOTES_CHANGED_EVENT } from "./extensions/NoteEmbed";
import { computeActiveHeadingIndex } from "./markdown/headingScrollSpy";
import {
  getFoldedHeadingInfos,
  handleHeadingFoldKey,
  headingFoldKey,
  resetHeadingFolds,
  toggleHeadingFold,
} from "./extensions/HeadingFold";
import {
  getDocInfoRowState,
  setDocInfoRowData,
} from "./extensions/DocInfoRow";

/**
 * Trailing debounce for serializing editor JSON to markdown. A typing burst or
 * structural edit sequence resets this timer, so no full-document serialize
 * runs per transaction; save/blur/tab-switch/close boundaries flush it
 * synchronously through `FLUSH_EDITORS_EVENT`.
 */
const EMIT_DEBOUNCE_MS = 120;
/** Shorter trailing delay while the outline drawer is visible (<=250 ms budget). */
const EMIT_DEBOUNCE_OUTLINE_OPEN_MS = 60;

export {
  MarkdownImage,
  NotevaHardBreak,
  NotevaTableCell,
  NotevaTableHeader,
} from "./markdown/extensions";
export { RawHtmlBlock, RawHtmlInline } from "./extensions/RawHtml";
export { FootnoteDef, FootnoteRef } from "./extensions/Footnote";
export { NoteEmbed } from "./extensions/NoteEmbed";

interface MarkdownEditorProps {
  /** Absolute path of the document, used to place pasted images beside it. */
  docPath?: string | null;
  docKey: string;
  initialContent: string;
  readOnly?: boolean;
  typewriterMode?: boolean;
  /** Dim all blocks except the one holding the caret (F8 / 段落专注). */
  paragraphFocus?: boolean;
  /** Preference: show the small document info row under the title. */
  showDocInfoRow?: boolean;
  /** Created/modified timestamps backing the info row. */
  docInfo?: {
    createdMs?: number | null;
    modifiedMs?: number | null;
    untitled?: boolean;
  } | null;
  /** Immersive focus hides every editing aid, block handles included. */
  immersiveFocus?: boolean;
  /** False while this editor sits in a hidden tab of its pane. */
  visible?: boolean;
  jumpToHeadingText?: {
    text: string;
    occurrence: number;
    seq: number;
  } | null;
  /** Full-text search / outline destination in source-line coordinates. */
  jumpToLine?: JumpToLineTarget | null;
  /** Same-document `[text](#标题)` anchor jump request. */
  jumpToAnchor?: { href: string; seq: number } | null;
  /** Navigation replay: restore reading scrollTop in an already open tab. */
  restoreScroll?: { top: number; seq: number } | null;
  /** Reports whether an anchor jump found its heading (for history + toast). */
  onAnchorOutcome?: (outcome: {
    href: string;
    seq: number;
    target: { text: string; occurrence: number } | null;
  }) => void;
  /** Reports that a jump/restore request identified by seq was consumed. */
  onJumpConsumed?: (seq: number) => void;
  /** An item in the in-document `[TOC]` block was clicked. */
  onTocJump?: (heading: { text: string; occurrence: number }) => void;
  /** Ctrl+click on a relative `.md` link; App resolves and opens the target. */
  onOpenLocalLink?: (href: string) => void;
  /** Markdown notes in the open folder, offered by `[[` completion. */
  workspaceNotes?: WorkspaceNote[];
  /** Ctrl+click on a `[[wiki-link]]`; App resolves and opens the target. */
  onOpenWikiLink?: (target: string, heading?: string | null) => void;
  /** Drag & drop asked for an archived image to be inserted at the caret. */
  pendingImageInsert?: {
    src: string;
    mdSrc: string | null;
    alt: string;
    seq: number;
    /** Editor instance the request was made for; stale keys are ignored. */
    docKey: string;
  } | null;
  onPendingImageConsumed?: () => void;
  /** Reading scroll position (px) to restore after mounting this document. */
  initialScrollTop?: number;
  onScrollTopChange?: (scrollTop: number) => void;
  /** Only the focused pane exposes window.__notevaEditor in dev builds. */
  exposeDevHook?: boolean;
  /** Reading mode: read-only rendering with zero editing chrome. */
  readingMode?: boolean;
  /** Incrementing token from the "添加文档属性" command. */
  addFrontmatterSeq?: number;
  onAddFrontmatterConsumed?: () => void;
  /** Document title used for the starter frontmatter property. */
  docTitle?: string;
  /** Clicking a tag in the property card or (Ctrl+click / reading) body. */
  onOpenTag?: (tag: string) => void;
  /** A typing/editing key was pressed while reading mode is active. */
  onReadingEditAttempt?: () => void;
  /** Live selected text, used by the status-bar word count. */
  onSelectionTextChange?: (text: string) => void;
  /** Index of the heading at the caret / viewport top (outline scroll-spy). */
  onActiveHeadingChange?: (index: number) => void;
  onChange: (markdown: string) => void;
}

export function MarkdownEditor({
  docPath,
  docKey,
  initialContent,
  readOnly = false,
  typewriterMode = false,
  paragraphFocus = false,
  showDocInfoRow = false,
  docInfo = null,
  immersiveFocus = false,
  visible = true,
  jumpToHeadingText,
  jumpToLine,
  jumpToAnchor,
  restoreScroll,
  onAnchorOutcome,
  onJumpConsumed,
  onTocJump,
  onOpenLocalLink,
  workspaceNotes,
  onOpenWikiLink,
  pendingImageInsert,
  onPendingImageConsumed,
  initialScrollTop = 0,
  onScrollTopChange,
  exposeDevHook = true,
  readingMode = false,
  addFrontmatterSeq = 0,
  onAddFrontmatterConsumed,
  docTitle,
  onOpenTag,
  onReadingEditAttempt,
  onSelectionTextChange,
  onActiveHeadingChange,
  onChange,
}: MarkdownEditorProps) {
  const initialSplit = useMemo(
    () => extractFrontmatter(initialContent),
    // Only recompute split when switching documents
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [docKey],
  );

  const [frontmatter, setFrontmatter] = useState<string | null>(
    initialSplit.frontmatter,
  );
  const [fmExpanded, setFmExpanded] = useState(false);
  const [inTable, setInTable] = useState(false);
  const [blockHandle, setBlockHandle] = useState<BlockAnchor | null>(null);
  const [blockMenu, setBlockMenu] = useState<BlockAnchor | null>(null);
  const blockMenuRef = useRef<BlockAnchor | null>(null);
  blockMenuRef.current = blockMenu;
  const [blockDropLine, setBlockDropLine] = useState<BlockDropLine | null>(
    null,
  );
  const [foldAnchors, setFoldAnchors] = useState<
    Array<{ pos: number; top: number; left: number }>
  >([]);

  const frontmatterRef = useRef<string | null>(initialSplit.frontmatter);
  frontmatterRef.current = frontmatter;
  const isComposingRef = useRef(false);
  // Set by Ctrl/Cmd+Shift+V so the next paste stays verbatim plain text.
  const plainPasteRef = useRef(false);
  const loadedDocKeyRef = useRef<string>(docKey);
  /**
   * Last markdown this editor pushed up to App. When the same document is open
   * in both split panes, the other editor's edits flow back through the session
   * as a new `initialContent`; comparing against this avoids echoing our own
   * change back into ProseMirror.
   */
  const lastEmittedRef = useRef<string>(initialContent);
  const emitTimerRef = useRef<number | null>(null);
  const emitDirtyRef = useRef(false);
  const editorRef = useRef<ReturnType<typeof useEditor>>(null);
  const blockSelectionRef = useRef<BlockSelectionApi | null>(null);
  const tableKeyDownRef = useRef<TableControlsApi["handleTableKeyDown"] | null>(
    null,
  );
  const onOpenTagRef = useRef(onOpenTag);
  onOpenTagRef.current = onOpenTag;
  const onReadingEditAttemptRef = useRef(onReadingEditAttempt);
  onReadingEditAttemptRef.current = onReadingEditAttempt;
  const readingModeRef = useRef(readingMode);
  readingModeRef.current = readingMode;
  const suppressFoldEscapeRef = useRef(false);
  suppressFoldEscapeRef.current = readingMode || immersiveFocus;
  /** Undo stack for structured property-card edits (one step per edit burst). */
  const fmUndoRef = useRef<Array<string | null>>([]);
  const fmLastEditAtRef = useRef(0);
  const isReadOnly = readOnly || readingMode;
  const onSelectionTextChangeRef = useRef(onSelectionTextChange);
  onSelectionTextChangeRef.current = onSelectionTextChange;
  const onActiveHeadingChangeRef = useRef(onActiveHeadingChange);
  onActiveHeadingChangeRef.current = onActiveHeadingChange;
  const docPathRef = useRef<string | null>(docPath ?? null);
  docPathRef.current = docPath ?? null;
  const onOpenLocalLinkRef = useRef(onOpenLocalLink);
  onOpenLocalLinkRef.current = onOpenLocalLink;
  const onTocJumpRef = useRef(onTocJump);
  onTocJumpRef.current = onTocJump;
  const onAnchorOutcomeRef = useRef(onAnchorOutcome);
  onAnchorOutcomeRef.current = onAnchorOutcome;
  const onJumpConsumedRef = useRef(onJumpConsumed);
  onJumpConsumedRef.current = onJumpConsumed;
  const onOpenWikiLinkRef = useRef(onOpenWikiLink);
  onOpenWikiLinkRef.current = onOpenWikiLink;
  const workspaceNotesRef = useRef<WorkspaceNote[]>(workspaceNotes ?? []);
  workspaceNotesRef.current = workspaceNotes ?? [];
  const onPendingImageConsumedRef = useRef(onPendingImageConsumed);
  onPendingImageConsumedRef.current = onPendingImageConsumed;
  /** Highest drag-drop image seq already inserted; the prop is replayable. */
  const pendingImageSeqRef = useRef(0);
  const scrollWrapRef = useRef<HTMLDivElement | null>(null);
  const initialScrollTopRef = useRef<number>(initialScrollTop);
  const onScrollTopChangeRef = useRef(onScrollTopChange);
  onScrollTopChangeRef.current = onScrollTopChange;
  // Suppress scroll-memory updates while a smooth restore animation is still
  // in flight, so intermediate frames don't overwrite the saved position.
  const restoringScrollRef = useRef(false);
  /** Typewriter centring only follows keyboard-driven caret moves. */
  const lastInputRef = useRef<"keyboard" | "mouse" | null>(null);
  /** Set after a wheel scroll so typing does not yank the view back mid-read. */
  const typewriterPausedRef = useRef(false);

  useEffect(() => {
    fmUndoRef.current = [];
    fmLastEditAtRef.current = 0;
  }, [docKey]);

  // NodeViews render outside React; notify them when metadata (folder opened,
  // tree refreshed, file renamed) changes without touching the document.
  useEffect(() => {
    window.dispatchEvent(new Event(WORKSPACE_NOTES_CHANGED_EVENT));
  }, [workspaceNotes]);

  // "添加文档属性" command: create a starter block (or expand the existing card).
  const lastAddSeqRef = useRef(0);
  const onAddFrontmatterConsumedRef = useRef(onAddFrontmatterConsumed);
  onAddFrontmatterConsumedRef.current = onAddFrontmatterConsumed;
  useEffect(() => {
    if (addFrontmatterSeq <= 0) {
      lastAddSeqRef.current = 0;
      return;
    }
    if (addFrontmatterSeq === lastAddSeqRef.current) return;
    lastAddSeqRef.current = addFrontmatterSeq;
    if (frontmatterRef.current === null) {
      applyFrontmatterValue(starterFrontmatter(docTitle), true);
      setFmExpanded(true);
      fmLastEditAtRef.current = 0;
      pushToast({
        message: "已添加文档属性",
        type: "success",
        detail: "在正文上方编辑属性，或切回 YAML 源码",
        action: {
          label: "撤销",
          onClick: () => {
            const previous = fmUndoRef.current.pop();
            if (previous === undefined) return;
            fmLastEditAtRef.current = 0;
            applyFrontmatterValue(previous, false);
          },
        },
      });
    } else {
      setFmExpanded(true);
    }
    onAddFrontmatterConsumedRef.current?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [addFrontmatterSeq]);

  const find = useFindReplace(editorRef, readOnly);
  const slash = useSlashMenuState();
  const wiki = useWikiMenu(editorRef, workspaceNotes, slash.closeSlash);
  const image = useImageOverlay(editorRef, docPath);
  const bubble = useSelectionBubble(editorRef);
  useJumpToMatch(editorRef, lastEmittedRef, jumpToLine, find.findUiRef);

  // Switching documents leaves the format painter and drops the copied format.
  useEffect(() => {
    bubble.resetFormatPainter();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docKey]);

  const cancelEmitTimer = () => {
    if (emitTimerRef.current !== null) {
      window.clearTimeout(emitTimerRef.current);
      emitTimerRef.current = null;
    }
  };

  const emitMarkdownNow = (instance: EditorInstance) => {
    cancelEmitTimer();
    emitDirtyRef.current = false;
    const bodyMd = tiptapJsonToMarkdown(instance.getJSON());
    const markdown = combineFrontmatter(frontmatterRef.current, bodyMd);
    lastEmittedRef.current = markdown;
    onChange(markdown);
  };

  const applyFrontmatterValue = (next: string | null, record: boolean) => {
    const instance = editorRef.current;
    if (!instance) return;
    const prev = frontmatterRef.current;
    if (prev === next) return;
    if (record) {
      fmUndoRef.current.push(prev);
      if (fmUndoRef.current.length > 50) fmUndoRef.current.shift();
    }
    setFrontmatter(next);
    frontmatterRef.current = next;
    // This path serializes immediately, superseding any deferred body emit.
    cancelEmitTimer();
    emitDirtyRef.current = false;
    const bodyMd = tiptapJsonToMarkdown(instance.getJSON());
    const markdown =
      next === null ? bodyMd : combineFrontmatter(next, bodyMd);
    lastEmittedRef.current = markdown;
    onChange(markdown);
  };

  /** Property-card edits: immediate write-back, burst-coalesced undo + toast. */
  const handleFrontmatterChange = (next: string | null) => {
    if (next === frontmatterRef.current) return;
    const now = Date.now();
    const isBurst = now - fmLastEditAtRef.current < 1200;
    fmLastEditAtRef.current = now;
    applyFrontmatterValue(next, !isBurst);
    if (!isBurst) {
      pushToast({
        message: "已更新文档属性",
        type: "success",
        duration: 5000,
        action: {
          label: "撤销",
          onClick: () => {
            const previous = fmUndoRef.current.pop();
            if (previous === undefined) return;
            fmLastEditAtRef.current = 0;
            applyFrontmatterValue(previous, false);
            pushToast({ message: "已撤销属性修改", type: "info" });
          },
        },
      });
    }
  };

  const handleFrontmatterRawChange = (next: string) => {
    fmLastEditAtRef.current = 0;
    applyFrontmatterValue(next, false);
  };

  /**
   * Defer propagating content to React until ProseMirror finishes its update
   * cycle (calling setState synchronously from onUpdate makes React flush inside
   * a lifecycle and can drop keystrokes on slower machines), and then coalesce
   * the full-document markdown serialize behind a trailing debounce.
   */
  const emitNowRef = useRef(emitMarkdownNow);
  emitNowRef.current = emitMarkdownNow;
  const scheduleEmit = (instance: EditorInstance) => {
    if (instance.isDestroyed) return;
    emitDirtyRef.current = true;
    cancelEmitTimer();
    const delay = isOutlinePanelVisible()
      ? EMIT_DEBOUNCE_OUTLINE_OPEN_MS
      : EMIT_DEBOUNCE_MS;
    emitTimerRef.current = window.setTimeout(() => {
      emitTimerRef.current = null;
      // Composition updates are emitted on compositionend instead of mid-IME.
      if (isComposingRef.current) return;
      if (!emitDirtyRef.current) return;
      const current = editorRef.current;
      if (!current || current.isDestroyed) return;
      emitNowRef.current(current);
    }, delay);
  };
  const emitRef = useRef(scheduleEmit);
  emitRef.current = scheduleEmit;

  /** Strong flush: emit deferred markdown now (save/blur/close/unmount/IME end). */
  const flushPendingEmit = () => {
    cancelEmitTimer();
    if (!emitDirtyRef.current) return;
    const instance = editorRef.current;
    if (!instance || instance.isDestroyed) return;
    emitNowRef.current(instance);
  };

  /**
   * Keep the table context bar in sync with the document. Inserting a table
   * does not necessarily move the selection, so `onSelectionUpdate` alone is
   * not enough. Code-block chrome now lives inside the node view itself.
   */
  const syncBlockContext = (instance: EditorInstance) => {
    setInTable(instance.isActive("table"));
  };

  /**
   * Typewriter mode: keep the caret's line near the scroll container's vertical
   * centre. Only follows keyboard-driven caret moves with an empty selection;
   * mouse clicks, IME composition and manual wheel scrolling are left alone.
   */
  const centerTypewriterCaret = (instance: EditorInstance) => {
    if (!typewriterMode || readOnly || isComposingRef.current) return;
    if (lastInputRef.current !== "keyboard" || typewriterPausedRef.current) {
      return;
    }
    const wrap = scrollWrapRef.current;
    if (!wrap) return;
    const { selection } = instance.state;
    if (!selection.empty) return;
    try {
      const coords = instance.view.coordsAtPos(selection.from);
      const wrapRect = wrap.getBoundingClientRect();
      const middle = wrapRect.top + wrapRect.height / 2;
      const caretMiddle = (coords.top + coords.bottom) / 2;
      const delta = caretMiddle - middle;
      if (Math.abs(delta) < 2) return;
      const nextTop = wrap.scrollTop + delta;
      if (typeof wrap.scrollTo === "function") {
        wrap.scrollTo({ top: nextTop, behavior: "smooth" });
      } else {
        wrap.scrollTop = nextTop;
      }
    } catch {
      // Layout not ready (e.g. the editor is being torn down): skip this tick.
    }
  };

  /**
   * Focus the editor with the caret at the end of the document, appending an
   * empty paragraph when the last block is not an editable text line (code
   * block, table, image, divider, quote…). Used by blank-canvas clicks.
   */
  const focusDocEnd = () => {
    const instance = editorRef.current;
    if (!instance || !instance.isEditable) return;
    const { state } = instance;
    const doc = state.doc;
    const last = doc.lastChild;
    const tr = state.tr;
    if (last && !isNonTextBlock(last)) {
      tr.setSelection(TextSelection.near(tr.doc.resolve(doc.content.size), -1));
    } else {
      const insertPos = doc.content.size;
      tr.insert(insertPos, state.schema.nodes.paragraph.create());
      tr.setSelection(TextSelection.near(tr.doc.resolve(insertPos + 1)));
    }
    instance.view.dispatch(tr.scrollIntoView());
    instance.commands.focus();
  };

  const editor = useEditor(
    buildEditorConfig({
      initialSplit,
      docPath,
      readOnly,
      readingModeRef,
      suppressFoldEscapeRef,
      editorRef,
      docPathRef,
      workspaceNotesRef,
      onOpenLocalLinkRef,
      onTocJumpRef,
      onOpenWikiLinkRef,
      isComposingRef,
      plainPasteRef,
      blockSelectionRef,
      handleTableKeyDownRef: tableKeyDownRef,
      lastInputRef,
      typewriterPausedRef,
      setBlockHandle,
      syncBlockContext,
      syncImageBar: image.syncImageBar,
      centerTypewriterCaret,
      focusDocEnd,
      flushPendingEmit,
      emitRef,
      find,
      bubble,
      image,
      slash,
      wiki: {
        closeWiki: wiki.closeWiki,
        syncWikiTrigger: wiki.syncWikiTrigger,
      },
    }),
  );

  editorRef.current = editor;

  const blockSelection = useBlockSelection({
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
    isBlockMenuOpen: () => blockMenuRef.current !== null,
  });
  blockSelectionRef.current = blockSelection;

  const tableControls = useTableControls({
    editor,
    editorRef,
    scrollWrapRef,
    visible,
    docKey,
    isReadOnly,
    readingMode,
    immersiveFocus,
    blocked:
      slash.slashState.open ||
      wiki.wikiState.open ||
      bubble.linkInputOpen ||
      find.findOpen ||
      blockMenu !== null ||
      blockSelection.active,
  });
  tableKeyDownRef.current = tableControls.handleTableKeyDown;

  // Table drag owns the pointer: the text selection toolbar must not hover over
  // the drag line, and it stays hidden after the drop until a new selection.
  useEffect(() => {
    if (tableControls.dragging) bubble.suppressBubble();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tableControls.dragging, bubble]);

  // Block selection owns the visible selection: the text toolbar stays hidden
  // while it is active, and while the block menu is open.
  useEffect(() => {
    if (!blockSelection.active) return;
    bubble.setLinkInputOpen(false);
    bubble.setBubbleState((prev) =>
      prev.visible ? { ...prev, visible: false } : prev,
    );
  }, [blockSelection.active, bubble]);

  useEffect(() => {
    if (!blockMenu) return;
    bubble.setBubbleState((prev) =>
      prev.visible ? { ...prev, visible: false } : prev,
    );
  }, [blockMenu, bubble]);

  // Outline / TOC / anchor jumps and entering the format painter dismiss any
  // transient block range (they are text-cursor actions or toolbar modes).
  useEffect(() => {
    if (jumpToHeadingText || jumpToAnchor || jumpToLine) {
      blockSelection.clear();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jumpToHeadingText, jumpToAnchor, jumpToLine]);

  useEffect(() => {
    if (bubble.painterMode !== "off") blockSelection.clear();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bubble.painterMode]);

  // Document info row: refresh through metadata-only transactions so the
  // document content, dirty state and undo history stay untouched.
  useEffect(() => {
    if (!editor) return;
    const desired = {
      show: showDocInfoRow,
      untitled: docInfo?.untitled ?? false,
      createdMs: docInfo?.createdMs ?? null,
      modifiedMs: docInfo?.modifiedMs ?? null,
    };
    const current = getDocInfoRowState(editor.state);
    if (
      current.show === desired.show &&
      current.untitled === desired.untitled &&
      current.createdMs === desired.createdMs &&
      current.modifiedMs === desired.modifiedMs
    ) {
      return;
    }
    setDocInfoRowData(editor.view, desired);
  }, [
    editor,
    showDocInfoRow,
    docInfo?.untitled,
    docInfo?.createdMs,
    docInfo?.modifiedMs,
  ]);

  // Folds never carry over across tabs: when a hidden tab is shown again its
  // editor resets to every heading expanded. Declared before the anchor
  // measuring effect below so the re-shown tab measures the reset state. The
  // reset is view-only (meta-only transaction, no history step, doc untouched).
  const wasVisibleRef = useRef(visible);
  useEffect(() => {
    const wasVisible = wasVisibleRef.current;
    wasVisibleRef.current = visible;
    if (!visible || wasVisible) return;
    const instance = editorRef.current;
    if (!instance || instance.isDestroyed) return;
    resetHeadingFolds(instance.view);
  }, [visible]);

  // Hidden tabs keep no fixed overlay state: clear hover handles and drop the
  // fold anchors so nothing lingers on the active tab's screen coordinates.
  useEffect(() => {
    if (visible) return;
    setBlockHandle((prev) => (prev ? null : prev));
    setBlockMenu((prev) => (prev ? null : prev));
    setBlockDropLine((prev) => (prev ? null : prev));
  }, [visible]);

  // Persistent fold arrows: resolve folded heading positions to viewport
  // coordinates and refresh after fold/doc transactions, scrolling and resize.
  useEffect(() => {
    if (!visible || !editor) {
      if (!visible) setFoldAnchors((prev) => (prev.length ? [] : prev));
      return;
    }
    let frame = 0;
    const measure = () => {
      const view = editor.view;
      if (!view) return;
      const dom = view.dom;
      const next: Array<{ pos: number; top: number; left: number }> = [];
      for (const info of getFoldedHeadingInfos(editor.state)) {
        const node = view.nodeDOM(info.pos);
        if (!(node instanceof HTMLElement) || !dom.contains(node)) continue;
        const rect = node.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) continue;
        next.push({
          pos: info.pos,
          top: Math.max(4, firstLineCenter(node) - BLOCK_HANDLE_HALF),
          left: blockHandleLeft(rect.left, true),
        });
      }
      setFoldAnchors((prev) => {
        if (prev.length === next.length) {
          const same = prev.every((anchor, index) => {
            const other = next[index];
            return (
              anchor.pos === other.pos &&
              Math.abs(anchor.top - other.top) < 1 &&
              Math.abs(anchor.left - other.left) < 1
            );
          });
          if (same) return prev;
        }
        return next;
      });
    };
    const schedule = () => {
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
    };
    const onTransaction = () => schedule();
    editor.on("transaction", onTransaction);
    const wrap = scrollWrapRef.current;
    wrap?.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    schedule();
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      editor.off("transaction", onTransaction);
      wrap?.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
    };
  }, [editor, visible]);

  // Reading mode: any typing/editing keystroke anywhere outside a text field
  // raises the "start editing" prompt, even when the document is not focused.
  useEffect(() => {
    if (!readingMode) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (document.querySelector(".modal-backdrop")) return;
      const target = e.target as HTMLElement | null;
      if (
        target?.closest("input, textarea, select, [contenteditable='true']")
      ) {
        return;
      }
      const isEditKey =
        e.key.length === 1 ||
        e.key === "Backspace" ||
        e.key === "Delete" ||
        e.key === "Enter" ||
        e.key === "Tab";
      if (!isEditKey) return;
      e.preventDefault();
      e.stopPropagation();
      onReadingEditAttemptRef.current?.();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [readingMode]);

  useEffect(() => {
    // Read-only and reading mode never keep the format painter armed.
    if (readOnly || readingMode) bubble.exitFormatPainter();
    if (!editor) return;
    const editable = !readOnly && !readingMode;
    if (editor.isEditable !== editable) editor.setEditable(editable);
    if (readingMode) {
      slash.closeSlash();
      bubble.setBubbleState((prev) =>
        prev.visible ? { ...prev, visible: false } : prev,
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, readOnly, readingMode]);

  useEffect(() => {
    if (!editor) return;
    const reportSelectionText = () => {
      const { from, to } = editor.state.selection;
      const text =
        from === to
          ? ""
          : editor.state.doc.textBetween(from, to, "\n", " ");
      onSelectionTextChangeRef.current?.(text);
    };

    // Outline closed: never traverse the document for the active heading.
    const reportActiveHeading = () => {
      const current = editorRef.current;
      if (!current || current.isDestroyed) return;
      if (!isOutlinePanelVisible()) return;
      const { from } = current.state.selection;
      let headings = 0;
      current.state.doc.nodesBetween(0, from, (node) => {
        if (node.type.name === "heading") headings += 1;
      });
      onActiveHeadingChangeRef.current?.(headings - 1);
    };

    let selectionFrame = 0;
    const scheduleSelectionHeading = () => {
      if (!isOutlinePanelVisible() || selectionFrame) return;
      selectionFrame = window.requestAnimationFrame(() => {
        selectionFrame = 0;
        reportActiveHeading();
      });
    };

    const report = () => {
      reportSelectionText();
      if (!isOutlinePanelVisible()) return;
      // Outline open: coalesce heading lookups to one per animation frame.
      scheduleSelectionHeading();
    };
    editor.on("selectionUpdate", report);

    // Wheel/trackpad reading without moving the caret: highlight the heading
    // at the top of the viewport. Only tracked while the outline is visible.
    const wrap = scrollWrapRef.current;
    let scrollFrame = 0;
    const computeScrollHeading = () => {
      const current = editorRef.current;
      const container = scrollWrapRef.current;
      if (!current || !container) return;
      const top = container.getBoundingClientRect().top + 80;
      const elements = current.view.dom.querySelectorAll(
        "h1, h2, h3, h4, h5, h6",
      );
      // Folded blocks and collapsed boxes never become the active heading;
      // surviving candidates keep their document-order outline index.
      onActiveHeadingChangeRef.current?.(
        computeActiveHeadingIndex(elements, top),
      );
    };
    const onScroll = () => {
      if (!isOutlinePanelVisible() || scrollFrame) return;
      scrollFrame = window.requestAnimationFrame(() => {
        scrollFrame = 0;
        if (!isOutlinePanelVisible()) return;
        computeScrollHeading();
      });
    };
    wrap?.addEventListener("scroll", onScroll, { passive: true });

    // Folding hides headings without scrolling: after a fold/unfold/reset
    // transaction renders its decorations, recompute on the next frame so the
    // outline never stays parked on a heading that just became hidden.
    let foldFrame = 0;
    const onFoldTransaction = (payload: { transaction: Transaction }) => {
      if (payload.transaction.getMeta(headingFoldKey) === undefined) return;
      if (!isOutlinePanelVisible() || foldFrame) return;
      foldFrame = window.requestAnimationFrame(() => {
        foldFrame = 0;
        if (!isOutlinePanelVisible()) return;
        computeScrollHeading();
      });
    };
    editor.on("transaction", onFoldTransaction);

    const onOutlineVisibility = () => {
      if (!isOutlinePanelVisible()) {
        if (selectionFrame) {
          window.cancelAnimationFrame(selectionFrame);
          selectionFrame = 0;
        }
        if (scrollFrame) {
          window.cancelAnimationFrame(scrollFrame);
          scrollFrame = 0;
        }
        if (foldFrame) {
          window.cancelAnimationFrame(foldFrame);
          foldFrame = 0;
        }
        return;
      }
      scheduleSelectionHeading();
    };
    window.addEventListener(OUTLINE_PANEL_EVENT, onOutlineVisibility);
    scheduleSelectionHeading();

    return () => {
      editor.off("selectionUpdate", report);
      editor.off("transaction", onFoldTransaction);
      wrap?.removeEventListener("scroll", onScroll);
      window.removeEventListener(OUTLINE_PANEL_EVENT, onOutlineVisibility);
      if (selectionFrame) window.cancelAnimationFrame(selectionFrame);
      if (scrollFrame) window.cancelAnimationFrame(scrollFrame);
      if (foldFrame) window.cancelAnimationFrame(foldFrame);
    };
  }, [editor]);

  // Strong flush boundaries for the deferred markdown emit: editor/window blur,
  // explicit save/close events from App, compositionend (via the config's
  // flushPendingEmit) and unmount.
  useEffect(() => {
    if (!editor) return;
    const markDirty = () => {
      emitDirtyRef.current = true;
    };
    const flush = () => {
      flushPendingEmit();
    };
    editor.on("update", markDirty);
    window.addEventListener("blur", flush);
    window.addEventListener(FLUSH_EDITORS_EVENT, flush);
    const dom = editor.view?.dom;
    dom?.addEventListener("blur", flush);
    return () => {
      editor.off("update", markDirty);
      window.removeEventListener("blur", flush);
      window.removeEventListener(FLUSH_EDITORS_EVENT, flush);
      dom?.removeEventListener("blur", flush);
      // The editor instance is still valid here (TipTap defers destroy by a
      // timer), so flush any parked edit before teardown.
      flushPendingEmit();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor]);

  const { filteredCommands, tableSizeHint, runSlashCommand } = useSlashCommands(
    editor,
    editorRef,
    slash,
    () => {
      const instance = editorRef.current;
      if (instance) wiki.openWikiEmbedPicker(instance);
    },
  );

  const block = useBlockHandles({
    editor,
    editorRef,
    readOnly: isReadOnly,
    immersiveFocus,
    visible,
    setSlashState: slash.setSlashState,
    focusDocEnd,
    blockHandle,
    setBlockHandle,
    blockMenu,
    setBlockMenu,
    blockDropLine,
    setBlockDropLine,
    blockSelection,
    suppressBlockHandle: tableControls.hoverVisible,
  });

  const htmlBlock = useHtmlBlockToolbar(editor, readingMode);

  useEditorLifecycle({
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
    setBubbleState: bubble.setBubbleState,
    setImageBar: image.setImageBar,
    syncBlockContext,
    closeSlash: slash.closeSlash,
    resetFindForDoc: find.resetFindForDoc,
  });

  if (!editor) return null;

  const bubbleWidth = bubble.toolbarWidth || BUBBLE_WIDTH_EST;
  const bubbleLeft = Math.max(
    12,
    Math.min(
      bubble.bubbleState.center - bubbleWidth / 2,
      window.innerWidth - bubbleWidth - 12,
    ),
  );

  /**
   * Apply a GFM column alignment to every cell in the current table column.
   * GFM stores alignment per column (delimiter row), so aligning a single cell
   * would otherwise be lost on save.
   */
  const setColumnAlign = (align: "left" | "center" | "right") => {
    const tr = alignTableColumnTransaction(editor.state, align);
    if (tr) {
      editor.view.dispatch(tr);
      editor.view.focus();
    }
  };

  const applyBubbleBlock = (
    kind: "paragraph" | "h1" | "h2" | "h3" | "bullet" | "task" | "quote",
  ) => {
    const chain = editor.chain().focus();
    switch (kind) {
      case "paragraph":
        chain.setParagraph().run();
        break;
      case "h1":
      case "h2":
      case "h3":
        chain.setHeading({ level: Number(kind[1]) as 1 | 2 | 3 }).run();
        break;
      case "bullet":
        chain.toggleBulletList().run();
        break;
      case "task":
        chain.toggleTaskList().run();
        break;
      case "quote":
        chain.toggleBlockquote().run();
        break;
    }
  };

  const clearFormatting = () => {
    editor.chain().focus().unsetAllMarks().clearNodes().run();
  };

  return (
    <div
      ref={scrollWrapRef}
      className={`md-editor-scroll ${typewriterMode ? "typewriter" : ""}${
        readOnly ? " is-readonly" : ""
      }${readingMode ? " is-reading" : ""}${
        immersiveFocus ? " is-immersive" : ""
      }${bubble.painterMode !== "off" ? " is-format-painting" : ""}${
        bubble.painterMode === "locked" ? " is-format-painter-locked" : ""
      }`}
      onMouseMove={block.handleBlockMouseMove}
      onMouseLeave={block.handleScrollMouseLeave}
      onMouseDown={block.handleScrollMouseDown}
      onPointerDown={(e) => {
        // React portals bubble synthetic events through the component tree;
        // ignore clicks on body-level overlays (handles/menus/folds) so the
        // active block range survives opening the batch menu.
        const target = e.target instanceof Element ? e.target : null;
        if (
          target?.closest(
            ".block-menu, .block-handle, .fold-anchor, .table-controls-layer, .table-drag-indicator",
          )
        ) {
          return;
        }
        if (blockSelection.handleGutterPointerDown(e)) return;
        if (blockSelection.activeRef.current) blockSelection.clear();
      }}
      onPointerMove={blockSelection.handleGutterPointerMove}
      onPointerUp={blockSelection.handleGutterPointerUp}
      onPointerCancel={blockSelection.handleGutterPointerCancel}
      onLostPointerCapture={blockSelection.handleGutterLostPointerCapture}
      onDragEnter={(e) => {
        const types = Array.from(e.dataTransfer?.types ?? []);
        if (types.includes("Files")) blockSelection.clear();
      }}
      onDragOver={block.handleEditorDragOver}
      onDrop={block.handleEditorDrop}
      onClickCapture={(e) => {
        if (!onOpenTagRef.current) return;
        const target = e.target as HTMLElement | null;
        if (!target || target.closest(".frontmatter-card")) return;
        const prose = editor.view.dom;
        if (!prose.contains(target)) return;
        const allow = readingMode || e.ctrlKey || e.metaKey;
        if (!allow || e.altKey) return;
        const selection = window.getSelection();
        if (selection && !selection.isCollapsed) return;
        const doc = document as Document & {
          caretPositionFromPoint?: (
            x: number,
            y: number,
          ) => { offsetNode: Node; offset: number } | null;
          caretRangeFromPoint?: (x: number, y: number) => Range | null;
        };
        let textNode: Text | null = null;
        let offset = 0;
        const position = doc.caretPositionFromPoint?.(e.clientX, e.clientY);
        if (position && position.offsetNode.nodeType === Node.TEXT_NODE) {
          textNode = position.offsetNode as Text;
          offset = position.offset;
        } else if (doc.caretRangeFromPoint) {
          const range = doc.caretRangeFromPoint(e.clientX, e.clientY);
          if (range && range.startContainer.nodeType === Node.TEXT_NODE) {
            textNode = range.startContainer as Text;
            offset = range.startOffset;
          }
        }
        if (!textNode || !textNode.data) return;
        if (textNode.parentElement?.closest("code, pre, a")) return;
        const tag = tagAtTextOffset(textNode.data, offset);
        if (!tag) return;
        e.preventDefault();
        e.stopPropagation();
        onOpenTagRef.current(tag);
      }}
      onKeyDownCapture={(e) => {
        if (!readingMode && !isReadOnly) return;
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        const target = e.target as HTMLElement | null;
        if (
          target?.closest(
            "input, textarea, select, [contenteditable='true']",
          )
        ) {
          return;
        }
        const blockView = editorRef.current?.view;
        if (
          blockView &&
          blockSelection.handleKeyDown(blockView, e.nativeEvent)
        ) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        // Fold controls work in read-only/reading mode too (the editor is not
        // editable there, so guard the keys here before the edit-attempt path).
        // Reading mode and immersive focus let Escape leave the mode instead of
        // unfolding first; Delete/Backspace guards stay active in both.
        const foldView = editorRef.current?.view;
        const foldKeyAllowed =
          e.key === "Delete" ||
          e.key === "Backspace" ||
          (e.key === "Escape" && !readingMode && !immersiveFocus);
        if (
          foldView &&
          foldKeyAllowed &&
          handleHeadingFoldKey(foldView, e.nativeEvent)
        ) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        if (!readingMode) return;
        const isEditKey =
          e.key.length === 1 ||
          e.key === "Backspace" ||
          e.key === "Delete" ||
          e.key === "Enter" ||
          e.key === "Tab";
        if (!isEditKey) return;
        e.preventDefault();
        e.stopPropagation();
        onReadingEditAttemptRef.current?.();
      }}
    >
      <FindReplaceBar find={find} readOnly={readOnly} />

      <TableContextBar
        editor={editor}
        visible={inTable && !readingMode}
        readOnly={isReadOnly}
        onSetColumnAlign={setColumnAlign}
      />

      <div className="md-editor-sheet">
        <FrontmatterCard
          frontmatter={frontmatter}
          expanded={fmExpanded}
          readOnly={isReadOnly}
          onToggle={() => setFmExpanded((v) => !v)}
          onChange={handleFrontmatterChange}
          onRawChange={handleFrontmatterRawChange}
          onOpenTag={onOpenTag}
        />

        <EditorContent editor={editor} />
      </div>

      {!readingMode && (
      <FloatingToolbar
        editor={editor}
        readOnly={isReadOnly}
        bubbleState={bubble.bubbleState}
        bubbleLeft={bubbleLeft}
        toolbarRef={bubble.toolbarRef}
        linkInputOpen={bubble.linkInputOpen}
        linkUrl={bubble.linkUrl}
        setLinkUrl={bubble.setLinkUrl}
        applyLink={bubble.applyLink}
        closeLinkPopover={bubble.closeLinkPopover}
        openLinkPopover={bubble.openLinkPopover}
        applyBubbleBlock={applyBubbleBlock}
        clearFormatting={clearFormatting}
        painterMode={bubble.painterMode}
        onPainterClick={bubble.handlePainterClick}
        tableDragActive={tableControls.dragging}
      />
      )}

      {!readingMode && !isReadOnly && bubble.painterMode === "locked" && (
        <div className="format-painter-indicator" role="status">
          <Paintbrush size={12} />
          格式刷常驻 · Esc 退出
        </div>
      )}

      {!readingMode && (
      <SlashMenu
        state={slash.slashState}
        commands={filteredCommands}
        menuRef={slash.slashMenuRef}
        tableSizeHint={tableSizeHint}
        onSelect={runSlashCommand}
      />
      )}

      {!readingMode && (
      <WikiMenu
        state={wiki.wikiState}
        notes={wiki.filteredWikiNotes}
        selectedIndex={wiki.wikiSelectedIndex}
        menuRef={wiki.wikiMenuRef}
        onAccept={wiki.acceptWikiNote}
        onQueryChange={wiki.setWikiQuery}
      />
      )}

      <BlockSelectionOverlay
        visible={visible && !immersiveFocus && blockSelection.active}
        rects={blockSelection.overlayRects}
      />

      <BlockHandleOverlay
        blockHandle={blockHandle}
        blockMenu={blockMenu}
        blockDropLine={blockDropLine}
        readOnly={isReadOnly}
        immersiveFocus={immersiveFocus}
        visible={visible}
        menuBlockIndex={block.menuBlockIndex}
        menuBlockCount={block.menuBlockCount}
        menuBlockIsTextblock={block.menuBlockIsTextblock}
        handleBlockIndex={block.handleBlockIndex}
        menuIsBatch={block.menuIsBatch}
        handleRangeSelected={block.handleRangeSelected}
        selectionCount={block.selectionCount}
        onRangeHandleClick={blockSelection.handleHandleModifierClick}
        onBatchCopy={() => {
          blockSelection.copySelection();
          setBlockMenu(null);
        }}
        onBatchCut={() => {
          blockSelection.cutSelection();
          setBlockMenu(null);
        }}
        onBatchDelete={() => {
          blockSelection.deleteSelection();
          setBlockMenu(null);
        }}
        onBatchClearSelection={() => {
          blockSelection.clear();
          setBlockMenu(null);
          editorRef.current?.view.focus();
        }}
        foldAnchors={foldAnchors}
        onToggleFold={(pos) => {
          const instance = editorRef.current;
          if (!instance) return;
          toggleHeadingFold(instance.view, pos);
          setBlockHandle(null);
        }}
        onBlockHandleLeave={block.handleBlockHandleLeave}
        onPlusClick={block.handlePlusClick}
        onOpenBlockMenu={block.openBlockMenu}
        onStartBlockDrag={block.startBlockDrag}
        onEndBlockDrag={block.endBlockDrag}
        convertBlock={block.convertBlock}
        insertBlockFromMenu={block.insertBlockFromMenu}
        duplicateBlock={block.duplicateBlock}
        moveBlockByMenu={block.moveBlockByMenu}
        insertParagraphBelow={block.insertParagraphBelow}
        copyBlockMarkdown={block.copyBlockMarkdown}
        deleteBlock={block.deleteBlock}
      />

      <ImageOverlay
        imageBar={image.imageBar}
        imageViewer={image.imageViewer}
        lightboxRef={image.lightboxRef}
        readOnly={isReadOnly}
        setImageWidth={image.setImageWidth}
        setImageViewer={image.setImageViewer}
        copyViewerImage={image.copyViewerImage}
      />

      {!readingMode && (
        <HtmlBlockBar bar={htmlBlock.bar} setView={htmlBlock.setView} />
      )}

      <TableControlsOverlay
        instanceId={tableControls.instanceId}
        rowHandle={tableControls.rowHandle}
        colHandle={tableControls.colHandle}
        plus={tableControls.plus}
        drag={tableControls.drag}
        indicator={tableControls.indicator}
        onHandlePointerDown={tableControls.handleHandlePointerDown}
        onInsertPlus={tableControls.handleInsertPlus}
      />
    </div>
  );
}
