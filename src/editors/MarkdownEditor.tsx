import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from "react";
import { EditorContent, useEditor } from "@tiptap/react";
import { createPortal } from "react-dom";
import { TextSelection, type Transaction } from "@tiptap/pm/state";
import { DecorationSet } from "@tiptap/pm/view";
import { Paintbrush } from "lucide-react";
import {
  extractBlockAnchor,
  extractSelectionAnchor,
  type AnchorResolution,
  type CommentAnchor,
  type CommentKind,
} from "../core/commentAnchor";
import { buildCommentThreads } from "../core/commentThreads";
import type { CommentRecord } from "../ipc/commands";
import { CommentHoverCard, type HoverAnchorRect } from "../components/CommentHoverCard";
import { CommentMarginOverlay } from "./markdown/CommentMarginOverlay";
import {
  buildCommentDecorationModel,
  commentDecorationsKey,
  type CommentDecorationModel,
  type LocatedCommentEntry,
} from "./markdown/commentDecorations";
import {
  buildCommentPositionSnapshot,
  pmRangeToTextRange,
  topLevelBlockAtPos,
  type CommentPositionSnapshot,
} from "./markdown/commentPositions";
import {
  combineFrontmatter,
  extractFrontmatter,
} from "../core/frontmatter";
import { tiptapJsonToMarkdown } from "../core/markdownCodec";
import type { ResolvedKeymap } from "../core/keybindings";
import { isKeyRecording } from "../core/keyRecording";
import {
  isOutlinePanelVisible,
  OUTLINE_PANEL_EVENT,
} from "../core/outline";
import { FLUSH_EDITORS_EVENT } from "../hooks/useAutoSave";
import { starterFrontmatter } from "../core/frontmatterProps";
import { tagAtTextOffset } from "../core/tags";
import { pushToast } from "../core/toastStore";
import {
  DEFAULT_EDITOR_PREFS_SOURCE,
  type EditorPrefs,
  type EditorPrefsSource,
} from "../core/editorPrefs";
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
import {
  buildEditorConfig,
  type CommentShortcutTarget,
} from "./markdown/editorConfig";
import {
  hasMultiCursorExtras,
  runBlockCommandMultiCursor,
} from "./extensions/MultiCursor";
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
  unfoldHeadingFoldsForRange,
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
const COMMENT_RECALC_DEBOUNCE_MS = 120;
const COMMENT_HOVER_SHOW_DELAY_MS = 180;
const COMMENT_HOVER_HIDE_DELAY_MS = 220;
const EMPTY_COMMENTS: CommentRecord[] = [];

export interface EditorCommentCreatePayload {
  kind: CommentKind;
  anchor: CommentAnchor;
  preview: string;
}

const COMMENT_BLOCK_TYPE_LABELS: Record<string, string> = {
  paragraph: "空段落",
  heading: "标题",
  image: "图片",
  horizontalRule: "分隔线",
  table: "表格",
  codeBlock: "代码块",
  blockquote: "引用块",
  bulletList: "无序列表",
  orderedList: "有序列表",
  taskList: "待办列表",
  mathBlock: "公式块",
  rawHtmlBlock: "HTML 块",
};

function describeBlockCommentPreview(
  snapshot: CommentPositionSnapshot,
  ordinal: number,
): string {
  const block = snapshot.topBlocks[ordinal];
  if (!block) return "块评论";
  const text = block.text.trim();
  if (text.length > 0) {
    return text.length > 240 ? `${text.slice(0, 240)}…` : text;
  }
  return COMMENT_BLOCK_TYPE_LABELS[block.type] ?? "空块";
}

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
  /** All comment records (roots + replies) for this document. */
  comments?: CommentRecord[];
  /** True for a saved Markdown document that is not in large-file protection. */
  commentsEnabled?: boolean;
  /** Why comment creation is unavailable (unsaved doc, reading mode, …). */
  commentCreateDisabledReason?: string | null;
  activeCommentId?: string | null;
  relocatingCommentId?: string | null;
  commentsPanelOpen?: boolean;
  commentsOnDemand?: boolean;
  pendingCommentFocus?: { commentId: string; seq: number } | null;
  onPendingCommentFocusConsumed?: (seq: number) => void;
  onCreateComment?: (payload: EditorCommentCreatePayload) => void;
  onRelocateComment?: (id: string, anchor: CommentAnchor) => void;
  onReplyComment?: (
    rootId: string,
    body: string,
  ) => Promise<boolean> | boolean;
  onResolveComment?: (
    id: string,
    resolved: boolean,
  ) => Promise<boolean> | boolean;
  onOpenComment?: (id: string) => void;
  onResolutionsReported?: (resolutions: Map<string, AnchorResolution>) => void;
  /** Shared resolved keymap for the markdown action registry. */
  keybindingsRef?: MutableRefObject<ResolvedKeymap>;
  /** Quiet writing preferences source shared by every WYSIWYG editor. */
  editorPrefsStore?: EditorPrefsSource;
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
  comments = EMPTY_COMMENTS,
  commentsEnabled = false,
  commentCreateDisabledReason = null,
  activeCommentId = null,
  relocatingCommentId = null,
  commentsPanelOpen = false,
  commentsOnDemand = false,
  pendingCommentFocus = null,
  onPendingCommentFocusConsumed,
  onCreateComment,
  onRelocateComment,
  onReplyComment,
  onResolveComment,
  onOpenComment,
  onResolutionsReported,
  keybindingsRef,
  editorPrefsStore,
  onChange,
}: MarkdownEditorProps) {
  const editorPrefs = editorPrefsStore ?? DEFAULT_EDITOR_PREFS_SOURCE;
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
  const smoothCaretLayerRef = useRef<HTMLDivElement | null>(null);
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

  // ----- Document comments (v0.6.8 #51) -----
  const commentsRef = useRef<CommentRecord[]>(comments);
  commentsRef.current = comments;
  const activeCommentIdRef = useRef<string | null>(activeCommentId);
  activeCommentIdRef.current = activeCommentId;
  const relocatingCommentIdRef = useRef<string | null>(relocatingCommentId);
  relocatingCommentIdRef.current = relocatingCommentId;
  const commentsOnDemandRef = useRef(commentsOnDemand);
  commentsOnDemandRef.current = commentsOnDemand;
  const commentsPanelOpenRef = useRef(commentsPanelOpen);
  commentsPanelOpenRef.current = commentsPanelOpen;
  const commentsAvailable = commentsEnabled && !readOnly;
  const commentsShowMarks =
    commentsAvailable && !immersiveFocus && visible;
  const commentsEnabledRef = useRef(false);
  commentsEnabledRef.current =
    commentsAvailable &&
    !readingMode &&
    !immersiveFocus &&
    !commentCreateDisabledReason;
  const commentShortcutRef = useRef<
    ((target: CommentShortcutTarget) => void) | null
  >(null);
  const onCreateCommentRef = useRef(onCreateComment);
  onCreateCommentRef.current = onCreateComment;
  const onRelocateCommentRef = useRef(onRelocateComment);
  onRelocateCommentRef.current = onRelocateComment;
  const onReplyCommentRef = useRef(onReplyComment);
  onReplyCommentRef.current = onReplyComment;
  const onResolveCommentRef = useRef(onResolveComment);
  onResolveCommentRef.current = onResolveComment;
  const onOpenCommentRef = useRef(onOpenComment);
  onOpenCommentRef.current = onOpenComment;
  const onResolutionsReportedRef = useRef(onResolutionsReported);
  onResolutionsReportedRef.current = onResolutionsReported;
  const onPendingCommentFocusConsumedRef = useRef(
    onPendingCommentFocusConsumed,
  );
  onPendingCommentFocusConsumedRef.current = onPendingCommentFocusConsumed;
  const [commentModel, setCommentModel] =
    useState<CommentDecorationModel | null>(null);
  const commentModelRef = useRef<CommentDecorationModel | null>(null);
  commentModelRef.current = commentModel;
  const [hoverComment, setHoverComment] = useState<{
    commentId: string;
    rect: HoverAnchorRect;
  } | null>(null);
  const hoverCommentRef = useRef(hoverComment);
  hoverCommentRef.current = hoverComment;
  const hoverShowTimerRef = useRef<number | null>(null);
  const hoverHideTimerRef = useRef<number | null>(null);
  // Set by explicit dismissals (Esc, outside click, scroll, palette/modal).
  // Removing the card under a stationary pointer makes the browser re-hit-test
  // the mark beneath it and emit mouseover without any pointer movement; this
  // flag blocks that synthetic re-open until the pointer actually moves.
  const hoverDismissedRef = useRef(false);
  const [narrowViewport, setNarrowViewport] = useState<boolean>(() => {
    if (typeof window === "undefined" || !window.matchMedia) return false;
    return window.matchMedia("(max-width: 720px)").matches;
  });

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

  const find = useFindReplace(editorRef, readOnly, keybindingsRef);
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
      keybindingsRef,
      commentsEnabledRef,
      commentShortcutRef,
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
      editorId: docKey,
      bubble,
      image,
      slash,
      wiki: {
        closeWiki: wiki.closeWiki,
        syncWikiTrigger: wiki.syncWikiTrigger,
      },
      editorPrefs,
      smoothCaretLayerRef,
      smoothCaretHostRef: scrollWrapRef,
    }),
  );

  // Spellcheck lives on the ProseMirror root attribute; toggling it never
  // creates a transaction, so focus, undo history and dirty state stay intact.
  useEffect(() => {
    const instance = editor;
    if (!instance || instance.isDestroyed) return;
    const apply = (prefs: EditorPrefs) => {
      if (instance.isDestroyed) return;
      instance.view.dom.setAttribute(
        "spellcheck",
        prefs.spellcheck ? "true" : "false",
      );
    };
    apply(editorPrefs.getSnapshot());
    return editorPrefs.subscribe(apply);
  }, [editor, editorPrefs]);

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
      if (isKeyRecording()) return;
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

  // ----- Document comments: hover, decorations, locate, margin markers -----
  const clearCommentHoverTimers = () => {
    if (hoverShowTimerRef.current !== null) {
      window.clearTimeout(hoverShowTimerRef.current);
      hoverShowTimerRef.current = null;
    }
    if (hoverHideTimerRef.current !== null) {
      window.clearTimeout(hoverHideTimerRef.current);
      hoverHideTimerRef.current = null;
    }
  };
  const hideCommentHoverNow = () => {
    clearCommentHoverTimers();
    setHoverComment((prev) => (prev ? null : prev));
  };
  const dismissCommentHoverNow = () => {
    hoverDismissedRef.current = true;
    hideCommentHoverNow();
  };
  const cancelCommentHoverHide = () => {
    if (hoverHideTimerRef.current !== null) {
      window.clearTimeout(hoverHideTimerRef.current);
      hoverHideTimerRef.current = null;
    }
  };
  const scheduleCommentHoverShow = (
    commentId: string,
    rect: HoverAnchorRect,
    immediate: boolean,
  ) => {
    if (hoverDismissedRef.current) return;
    clearCommentHoverTimers();
    const show = () => {
      hoverShowTimerRef.current = null;
      setHoverComment({ commentId, rect });
    };
    if (immediate) {
      show();
      return;
    }
    hoverShowTimerRef.current = window.setTimeout(
      show,
      COMMENT_HOVER_SHOW_DELAY_MS,
    );
  };
  const scheduleCommentHoverHide = () => {
    if (hoverShowTimerRef.current !== null) {
      window.clearTimeout(hoverShowTimerRef.current);
      hoverShowTimerRef.current = null;
    }
    if (hoverHideTimerRef.current !== null) {
      window.clearTimeout(hoverHideTimerRef.current);
    }
    hoverHideTimerRef.current = window.setTimeout(() => {
      hoverHideTimerRef.current = null;
      setHoverComment((prev) => (prev ? null : prev));
    }, COMMENT_HOVER_HIDE_DELAY_MS);
  };

  const commentEntryRect = (
    instance: EditorInstance,
    entry: LocatedCommentEntry,
  ): HoverAnchorRect | null => {
    let pos: number | null = null;
    if (entry.kind === "block" && entry.blockRange) {
      pos = Math.min(
        entry.blockRange.from + 1,
        entry.blockRange.to,
        instance.state.doc.content.size,
      );
    } else if (entry.ranges.length > 0) {
      pos = entry.ranges[0].from;
    }
    if (pos === null) return null;
    try {
      const coords = instance.view.coordsAtPos(
        Math.max(0, Math.min(pos, instance.state.doc.content.size)),
      );
      return {
        left: coords.left,
        right: Math.max(coords.right, coords.left + 1),
        top: coords.top,
        bottom: Math.max(coords.bottom, coords.top + 12),
      };
    } catch {
      return null;
    }
  };

  const hitTestCommentEntry = (
    entries: LocatedCommentEntry[],
    pmPos: number,
  ): LocatedCommentEntry | null => {
    let best: LocatedCommentEntry | null = null;
    let bestSpan = Number.POSITIVE_INFINITY;
    for (const entry of entries) {
      if (entry.kind === "document") continue;
      if (entry.kind === "block") {
        if (
          entry.blockRange &&
          pmPos >= entry.blockRange.from &&
          pmPos <= entry.blockRange.to
        ) {
          const span = entry.blockRange.to - entry.blockRange.from;
          if (span < bestSpan) {
            best = entry;
            bestSpan = span;
          }
        }
        continue;
      }
      for (const range of entry.ranges) {
        if (pmPos >= range.from && pmPos <= range.to) {
          const span = range.to - range.from;
          if (span < bestSpan) {
            best = entry;
            bestSpan = span;
          }
        }
      }
    }
    return best;
  };

  const buildSelectionAnchorForTarget = (
    instance: EditorInstance,
    from: number,
    to: number,
    reportEmpty: boolean,
  ): CommentAnchor | null => {
    const snapshot = buildCommentPositionSnapshot(instance.state.doc);
    const range = pmRangeToTextRange(snapshot, from, to);
    if (!range) {
      if (reportEmpty) {
        pushToast({ message: "请先选择文字后再添加评论", type: "info" });
      }
      return null;
    }
    const anchor = extractSelectionAnchor(snapshot.text, range.from, range.to);
    if (!anchor && reportEmpty) {
      pushToast({ message: "请先选择文字后再添加评论", type: "info" });
    }
    return anchor;
  };

  const buildBlockAnchorForOrdinal = (
    instance: EditorInstance,
    ordinal: number,
  ): { anchor: CommentAnchor; preview: string } | null => {
    if (ordinal < 0) return null;
    const snapshot = buildCommentPositionSnapshot(instance.state.doc);
    if (!snapshot.topBlocks[ordinal]) return null;
    const anchor = extractBlockAnchor(
      { text: snapshot.text, blocks: snapshot.blocks },
      ordinal,
    );
    if (!anchor) return null;
    return {
      anchor,
      preview: describeBlockCommentPreview(snapshot, ordinal),
    };
  };

  const createCommentForTarget = (
    instance: EditorInstance,
    target: CommentShortcutTarget,
  ) => {
    const callback = onCreateCommentRef.current;
    if (!callback) return;
    if (target.kind === "selection") {
      const anchor = buildSelectionAnchorForTarget(
        instance,
        target.from,
        target.to,
        true,
      );
      if (!anchor) return;
      const preview = anchor.quote.trim().replace(/\s+/g, " ").slice(0, 240);
      callback({ kind: "selection", anchor, preview });
      return;
    }
    const block = buildBlockAnchorForOrdinal(instance, target.blockOrdinal);
    if (!block) return;
    callback({ kind: "block", anchor: block.anchor, preview: block.preview });
  };

  const relocateCommentForTarget = (
    instance: EditorInstance,
    target: CommentShortcutTarget,
  ) => {
    const commentId = relocatingCommentIdRef.current;
    const callback = onRelocateCommentRef.current;
    if (!commentId || !callback) return;
    const comment = commentsRef.current.find((item) => item.id === commentId);
    if (!comment || comment.kind === "document") return;
    const snapshot = buildCommentPositionSnapshot(instance.state.doc);

    if (comment.kind === "block") {
      let ordinal: number | null = null;
      if (target.kind === "block") {
        ordinal = target.blockOrdinal;
      } else {
        const containing = topLevelBlockAtPos(
          instance.state.doc,
          Math.min(target.from, target.to),
        );
        ordinal = containing?.ordinal ?? null;
      }
      if (ordinal === null || !snapshot.topBlocks[ordinal]) return;
      const anchor = extractBlockAnchor(
        { text: snapshot.text, blocks: snapshot.blocks },
        ordinal,
      );
      if (!anchor) return;
      callback(commentId, anchor);
      return;
    }

    if (target.kind === "selection") {
      const range = pmRangeToTextRange(snapshot, target.from, target.to);
      if (!range) {
        pushToast({ message: "请先选择文字后再重新定位", type: "info" });
        return;
      }
      const anchor = extractSelectionAnchor(
        snapshot.text,
        range.from,
        range.to,
      );
      if (!anchor) {
        pushToast({ message: "请先选择文字后再重新定位", type: "info" });
        return;
      }
      callback(commentId, anchor);
      return;
    }

    const block = snapshot.topBlocks[target.blockOrdinal];
    if (!block) return;
    const anchor = extractSelectionAnchor(
      snapshot.text,
      block.textFrom,
      block.textTo,
    );
    if (!anchor) {
      pushToast({ message: "请先选择文字后再重新定位", type: "info" });
      return;
    }
    callback(commentId, anchor);
  };

  commentShortcutRef.current = (target) => {
    const instance = editorRef.current;
    if (!instance || instance.isDestroyed) return;
    if (relocatingCommentIdRef.current) {
      relocateCommentForTarget(instance, target);
    } else {
      createCommentForTarget(instance, target);
    }
  };

  const hoverThread = useMemo(() => {
    if (!hoverComment) return null;
    const threads = buildCommentThreads(commentsRef.current);
    return (
      threads.find((thread) => thread.root.id === hoverComment.commentId) ?? null
    );
  }, [hoverComment, comments]);

  // Track the <720px breakpoint: the comments panel becomes a bottom sheet and
  // margin markers are hidden while it is open.
  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const query = window.matchMedia("(max-width: 719.98px)");
    const update = () => setNarrowViewport(query.matches);
    update();
    if (typeof query.addEventListener === "function") {
      query.addEventListener("change", update);
      return () => query.removeEventListener("change", update);
    }
    query.addListener(update);
    return () => query.removeListener(update);
  }, []);

  // Rebuild decorations + anchor resolutions. Edits coalesce behind a 120 ms
  // trailing debounce; comment/active/mode changes update immediately. The
  // transaction only carries plugin meta, so history and dirty state stay
  // untouched.
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const rebuild = () => {
      const instance = editorRef.current;
      if (!instance || instance.isDestroyed) return;
      const model = buildCommentDecorationModel(
        instance.state.doc,
        commentsAvailable ? commentsRef.current : EMPTY_COMMENTS,
        commentsAvailable ? activeCommentIdRef.current : null,
      );
      commentModelRef.current = model;
      setCommentModel(model);
      if (commentsAvailable) {
        onResolutionsReportedRef.current?.(model.resolutions);
      }
      try {
        const tr = instance.state.tr
          .setMeta(
            commentDecorationsKey,
            commentsShowMarks ? model.decorations : DecorationSet.empty,
          )
          .setMeta("addToHistory", false);
        instance.view.dispatch(tr);
      } catch {
        // View not mounted yet (first paint); the next effect re-run covers it.
      }
    };
    rebuild();
    let timer: number | null = null;
    const onUpdate = () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        rebuild();
      }, COMMENT_RECALC_DEBOUNCE_MS);
    };
    editor.on("update", onUpdate);
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      editor.off("update", onUpdate);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, docKey, comments, activeCommentId, commentsAvailable, commentsShowMarks]);

  // Hide transient hover UI when switching documents or unmounting.
  useEffect(() => {
    return () => {
      clearCommentHoverTimers();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docKey]);

  useEffect(() => {
    if (!commentsShowMarks) dismissCommentHoverNow();
    if (hoverComment && (!hoverThread || hoverThread.root.resolved)) {
      dismissCommentHoverNow();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [commentsShowMarks, hoverComment, hoverThread]);

  // Hover preview + click-through on editor decorations. Mouse hover waits
  // 180 ms; marking-span clicks open the comments panel (unless the user is
  // selecting text or relocating a comment).
  useEffect(() => {
    if (!editor || editor.isDestroyed || !commentsShowMarks) return;
    const dom = editor.view.dom;
    const onMouseOver = (event: MouseEvent) => {
      const model = commentModelRef.current;
      if (!model) return;
      const coords = editor.view.posAtCoords({
        left: event.clientX,
        top: event.clientY,
      });
      if (!coords) {
        scheduleCommentHoverHide();
        return;
      }
      const entry = hitTestCommentEntry(model.entries, coords.pos);
      if (!entry) {
        scheduleCommentHoverHide();
        return;
      }
      const rect = commentEntryRect(editor, entry);
      if (!rect) return;
      scheduleCommentHoverShow(entry.id, rect, false);
    };
    const onMouseOut = (event: MouseEvent) => {
      const related = event.relatedTarget;
      if (
        related instanceof Element &&
        related.closest(".comment-hover-card")
      ) {
        cancelCommentHoverHide();
        return;
      }
      scheduleCommentHoverHide();
    };
    const onClick = (event: MouseEvent) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.shiftKey
      ) {
        return;
      }
      if (relocatingCommentIdRef.current) return;
      if (!editor.state.selection.empty) return;
      const model = commentModelRef.current;
      if (!model) return;
      const coords = editor.view.posAtCoords({
        left: event.clientX,
        top: event.clientY,
      });
      if (!coords) return;
      const entry = hitTestCommentEntry(model.entries, coords.pos);
      if (!entry) return;
      event.preventDefault();
      event.stopPropagation();
      dismissCommentHoverNow();
      onOpenCommentRef.current?.(entry.id);
    };
    const onPointerMove = () => {
      hoverDismissedRef.current = false;
    };
    dom.addEventListener("mouseover", onMouseOver);
    dom.addEventListener("mouseout", onMouseOut);
    dom.addEventListener("click", onClick, true);
    // A real pointer movement clears the explicit-dismiss guard. The browser's
    // synthetic mouseover after a card unmount never carries pointermove.
    window.addEventListener("pointermove", onPointerMove, true);
    return () => {
      dom.removeEventListener("mouseover", onMouseOver);
      dom.removeEventListener("mouseout", onMouseOut);
      dom.removeEventListener("click", onClick, true);
      window.removeEventListener("pointermove", onPointerMove, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, commentsShowMarks, docKey]);

  // Scrolling, window blur, outside clicks, Escape and modal/palette opens
  // dismiss the hover preview immediately.
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const wrap = scrollWrapRef.current;
    const onScroll = () => dismissCommentHoverNow();
    wrap?.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("blur", onScroll);
    return () => {
      wrap?.removeEventListener("scroll", onScroll);
      window.removeEventListener("blur", onScroll);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, docKey]);

  useEffect(() => {
    if (!hoverComment) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (isKeyRecording()) return;
      if (event.key !== "Escape" || event.isComposing) return;
      const target = event.target instanceof Element ? event.target : null;
      if (
        target?.closest(
          ".comment-hover-card textarea, .comment-hover-card input, .comment-hover-card select",
        )
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      dismissCommentHoverNow();
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (
        target.closest(
          ".comment-hover-card, .comment-margin-marker, .comment-margin-layer",
        )
      ) {
        return;
      }
      dismissCommentHoverNow();
    };
    const observer = new MutationObserver(() => {
      if (
        document.querySelector(
          ".modal-backdrop, .command-palette, .slash-menu, .wiki-menu",
        )
      ) {
        dismissCommentHoverNow();
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    window.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hoverComment]);

  // Locate an active comment from the panel (or folder dialog): unfold any
  // collapsed heading that hides it, then scroll it into the upper third.
  useEffect(() => {
    if (!editor || editor.isDestroyed || !pendingCommentFocus) return;
    const root = commentsRef.current.find(
      (item) =>
        item.id === pendingCommentFocus.commentId && item.parentId === null,
    );
    if (!root) return;
    const seq = pendingCommentFocus.seq;
    if (root.resolved) {
      onPendingCommentFocusConsumedRef.current?.(seq);
      return;
    }
    const model = commentModelRef.current;
    if (!model) return;
    const resolution = model.resolutions.get(root.id);
    if (!resolution) return;
    if (resolution.status !== "located") {
      onPendingCommentFocusConsumedRef.current?.(seq);
      return;
    }

    let pmFrom: number | null = null;
    let pmTo: number | null = null;
    if (root.kind === "document") {
      pmFrom = 0;
      pmTo = 0;
    } else {
      const entry = model.entries.find((item) => item.id === root.id);
      if (!entry) return;
      if (entry.kind === "block" && entry.blockRange) {
        pmFrom = entry.blockRange.from;
        pmTo = entry.blockRange.to;
      } else if (entry.ranges.length > 0) {
        pmFrom = entry.ranges[0].from;
        pmTo = entry.ranges[entry.ranges.length - 1].to;
      }
    }
    if (pmFrom === null || pmTo === null) return;

    let cancelled = false;
    let frame = 0;
    const perform = () => {
      if (cancelled) return;
      const instance = editorRef.current;
      if (!instance || instance.isDestroyed) return;
      if (root.kind !== "document") {
        try {
          unfoldHeadingFoldsForRange(instance.view, pmFrom ?? 0, pmTo ?? 0);
        } catch {
          // Fold meta is best-effort; scrolling still runs.
        }
      }
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        if (cancelled) return;
        const current = editorRef.current;
        if (!current || current.isDestroyed) return;
        const container = scrollWrapRef.current;
        if (container) {
          if (root.kind === "document") {
            if (typeof container.scrollTo === "function") {
              container.scrollTo({ top: 0, behavior: "smooth" });
            } else {
              container.scrollTop = 0;
            }
          } else {
            try {
              const coords = current.view.coordsAtPos(
                Math.max(
                  0,
                  Math.min(pmFrom ?? 0, current.state.doc.content.size),
                ),
              );
              const rect = container.getBoundingClientRect();
              const targetTop = rect.top + Math.max(48, rect.height / 3);
              const nextTop = container.scrollTop + (coords.top - targetTop);
              if (typeof container.scrollTo === "function") {
                container.scrollTo({ top: Math.max(0, nextTop), behavior: "smooth" });
              } else {
                container.scrollTop = Math.max(0, nextTop);
              }
            } catch {
              // Layout not ready; still mark the locate request consumed.
            }
          }
        }
        onPendingCommentFocusConsumedRef.current?.(seq);
      });
    };
    perform();
    return () => {
      cancelled = true;
      if (frame) window.cancelAnimationFrame(frame);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, pendingCommentFocus, commentModel, docKey]);

  if (!editor) return null;

  const commentCreationUnavailableReason =
    commentCreateDisabledReason ??
    (commentsEnabled ? null : "请先保存文档后再添加评论");
  const commentToolbarMode: "add" | "relocate" | null = immersiveFocus
    ? null
    : relocatingCommentId
      ? "relocate"
      : "add";
  const commentToolbarDisabledReason = relocatingCommentId
    ? null
    : commentCreationUnavailableReason;
  const commentBlockMode: "add" | "relocate" | null =
    immersiveFocus || readingMode
      ? null
      : relocatingCommentId
        ? "relocate"
        : "add";
  const commentBlockDisabledReason = relocatingCommentId
    ? null
    : commentCreationUnavailableReason;
  const commentMarkersVisible =
    commentsShowMarks &&
    !readingMode &&
    !(commentsOnDemand && !commentsPanelOpen) &&
    !(commentsPanelOpen && narrowViewport);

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
        if (
          hasMultiCursorExtras(editor.view) &&
          runBlockCommandMultiCursor(editor.view, "blockquote")
        ) {
          break;
        }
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
        commentMode={commentToolbarMode}
        commentDisabledReason={commentToolbarDisabledReason}
        onCommentAction={() => {
          const instance = editorRef.current;
          if (!instance || instance.isDestroyed) return;
          const target: CommentShortcutTarget = {
            kind: "selection",
            from: instance.state.selection.from,
            to: instance.state.selection.to,
          };
          if (relocatingCommentId) {
            relocateCommentForTarget(instance, target);
          } else {
            createCommentForTarget(instance, target);
          }
        }}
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
        commentMode={commentBlockMode}
        commentDisabledReason={commentBlockDisabledReason}
        onCommentBlock={() => {
          const instance = editorRef.current;
          if (!instance || instance.isDestroyed) return;
          const ordinal = block.menuBlockIndex;
          setBlockMenu(null);
          setBlockHandle(null);
          if (ordinal < 0) return;
          const target: CommentShortcutTarget = {
            kind: "block",
            blockOrdinal: ordinal,
          };
          if (relocatingCommentId) {
            relocateCommentForTarget(instance, target);
          } else {
            createCommentForTarget(instance, target);
          }
        }}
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

      {visible && (
        <CommentMarginOverlay
          editor={editor}
          entries={commentModel?.entries ?? []}
          visible={commentMarkersVisible}
          activeCommentId={activeCommentId}
          onHoverStart={(id, rect, immediate) => {
            scheduleCommentHoverShow(id, rect, immediate);
          }}
          onHoverEnd={() => scheduleCommentHoverHide()}
          onOpen={(id) => {
            dismissCommentHoverNow();
            onOpenCommentRef.current?.(id);
          }}
        />
      )}

      {commentsShowMarks &&
        hoverComment &&
        hoverThread &&
        !hoverThread.root.resolved && (
          <CommentHoverCard
            thread={hoverThread}
            anchorRect={hoverComment.rect}
            onHoverEnter={cancelCommentHoverHide}
            onHoverLeave={scheduleCommentHoverHide}
            onReply={(rootId, body) =>
              onReplyCommentRef.current?.(rootId, body) ?? false
            }
            onResolve={(rootId) =>
              onResolveCommentRef.current?.(rootId, true) ?? false
            }
            onOpen={(rootId) => {
              dismissCommentHoverNow();
              onOpenCommentRef.current?.(rootId);
            }}
            onClose={dismissCommentHoverNow}
          />
        )}

      {typeof document !== "undefined" &&
        createPortal(
          <div
            ref={smoothCaretLayerRef}
            className="noteva-smooth-caret-layer"
            aria-hidden="true"
          />,
          document.body,
        )}
    </div>
  );
}
