import type { MutableRefObject, RefObject } from "react";
import type { UseEditorOptions } from "@tiptap/react";
import { NodeSelection, TextSelection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import StarterKit from "@tiptap/starter-kit";
import Placeholder from "@tiptap/extension-placeholder";
import TaskList from "@tiptap/extension-task-list";
import TaskItem from "@tiptap/extension-task-item";
import Link from "@tiptap/extension-link";
import Highlight from "@tiptap/extension-highlight";
import Table from "@tiptap/extension-table";
import TableRow from "@tiptap/extension-table-row";
import { shouldExitTrailingCodeBlock } from "../../core/editorKeys";
import {
  DEFAULT_KEYMAP,
  chordFromEvent,
  getAction,
  type ResolvedKeymap,
} from "../../core/keybindings";
import { isKeyRecording } from "../../core/keyRecording";
import { isRelativeMarkdownLink } from "../../core/paths";
import { isSameDocumentAnchorLink } from "../../core/headingAnchor";
import { looksLikeMarkdown } from "../../core/markdownPaste";
import { normalizeClipboardHtml } from "../../core/clipboardHtml";
import { classifyRawHtml } from "../../core/htmlSafety";
import {
  isPlainTextHtmlSnippet,
  markHtmlBlockSource,
} from "../../core/htmlBlock";
import { attachmentArchiveMessage } from "../../core/attachmentPath";
import { loadImagePlacement } from "../../app/appSupport";
import { pushToast } from "../../core/toastStore";
import {
  buildImageClipboardFallback,
  canReuseCopiedImageReference,
  classifyImageCopySource,
  clearCopiedImageToken,
  copyDocumentImageToClipboard,
  extractSingleSelectedImage,
  getCopiedImageToken,
  isCopiedImageTokenValid,
  isExternalClipboardHtml,
  isWindowsPlatform,
  measureImageDimensions,
  REMOTE_IMAGE_COPY_MESSAGE,
  type CopiedImageToken,
} from "../../core/imageClipboard";
import { rawErrorMessage } from "../../core/symlinkPresentation";
import { markdownToHtml } from "../../core/markdownCodec";
import { findWikiLinkAtOffset } from "../../core/wikiLinks";
import { ipc, resolveLocalImageUrl } from "../../ipc/bridge";
import { CalloutBlockquote } from "../extensions/Callout";
import { NotevaCodeBlock } from "../extensions/CodeBlockView";
import { AutoPair } from "../extensions/AutoPair";
import { InlineEval } from "../extensions/InlineEval";
import { SmoothCaret } from "../extensions/SmoothCaret";
import {
  MultiCursor,
  collapseMultiCursor,
  handleMultiCursorCopy,
  handleMultiCursorCut,
  handleMultiCursorEditKeyDown,
  handleMultiCursorMouseDown,
  handleMultiCursorPaste,
  handleMultiCursorSoftBreak,
  hasMultiCursorExtras,
  runBlockCommandMultiCursor,
  runMultiCursorAction,
  toggleMarkMultiCursor,
  type MultiCursorOptions,
} from "../extensions/MultiCursor";
import {
  VimMode,
  handleVimKeyDown,
  vimModePluginKey,
} from "../extensions/VimMode";
import {
  DEFAULT_EDITOR_PREFS_SOURCE,
  type EditorPrefs,
  type EditorPrefsSource,
} from "../../core/editorPrefs";
import { mdLowlight } from "../extensions/lowlight";
import { NotevaListItem } from "../extensions/NotevaListItem";
import { ParagraphFocus } from "../extensions/ParagraphFocus";
import { HeadingFold } from "../extensions/HeadingFold";
import { HeadingNumbering } from "../extensions/HeadingNumbering";
import { DocInfoRow } from "../extensions/DocInfoRow";
import { EmptyLineHint } from "../extensions/EmptyLineHint";
import { MathBlock, MathInline } from "../extensions/MathNode";
import { TocBlock } from "../extensions/TocBlock";
import { RawHtmlBlock, RawHtmlInline } from "../extensions/RawHtml";
import { FootnoteDef, FootnoteRef } from "../extensions/Footnote";
import { NoteEmbed } from "../extensions/NoteEmbed";
import type { WorkspaceNote } from "../../types/workspace";
import {
  BUBBLE_TOP_SAFE,
  SLASH_TRIGGER_RE,
  domTopLevelBlocks,
  fileToBase64,
  handleCodeBlockTab,
  imageOptionsForPath,
  insertParagraphAfterBlock,
  isNonTextBlock,
  moveBlockSelection,
  type EditorInstance,
} from "./helpers";
import {
  FindHighlightExtension,
  MarkdownImage,
  NotevaHardBreak,
  NotevaTableCell,
  NotevaTableHeader,
} from "./extensions";
import type { FindReplaceApi } from "./useFindReplace";
import type { SlashMenuStateApi } from "./useSlashMenu";
import type { SelectionBubbleApi } from "./useSelectionBubble";
import type { ImageViewerState } from "./types";
import type { BlockSelectionApi } from "./useBlockSelection";
import { readNotevaMarkdownFromTransfer } from "../../core/blockClipboard";
import { CommentDecorations } from "./commentDecorations";
import { topLevelBlockAtPos } from "./commentPositions";

export type CommentShortcutTarget =
  | { kind: "selection"; from: number; to: number }
  | { kind: "block"; blockOrdinal: number };

/**
 * Overlays that block the comment shortcut. Deliberately excludes
 * `.floating-toolbar`: a text selection shows that toolbar, and Ctrl+Alt+M
 * must still create a selection comment while it is visible.
 */
export const COMMENT_SHORTCUT_BLOCKING_SELECTOR =
  ".modal-backdrop, .slash-menu, .status-menu, .editor-find-bar, .block-menu, .tab-menu, .command-palette, .wiki-menu, .comment-hover-card";

function isNonEditorFormTarget(
  target: Element | null,
  editorDom: HTMLElement,
): boolean {
  if (!target) return false;
  if (target.closest("input, textarea, select")) return true;
  const editable = target.closest("[contenteditable='true']");
  return Boolean(editable && editable !== editorDom && !editorDom.contains(editable));
}

export interface EditorConfigContext {
  initialSplit: { body: string; frontmatter: string | null };
  docPath?: string | null;
  readOnly: boolean;
  readingModeRef: MutableRefObject<boolean>;
  /** Custom markdown keymap snapshot; omitted in unit contexts -> defaults. */
  keybindingsRef?: MutableRefObject<ResolvedKeymap>;
  /** True in immersive focus or reading mode: Esc exits the mode first. */
  suppressFoldEscapeRef: MutableRefObject<boolean>;
  editorRef: MutableRefObject<EditorInstance | null>;
  docPathRef: MutableRefObject<string | null>;
  workspaceNotesRef: MutableRefObject<WorkspaceNote[]>;
  onOpenLocalLinkRef: MutableRefObject<((href: string) => void) | undefined>;
  onTocJumpRef: MutableRefObject<
    ((heading: { text: string; occurrence: number }) => void) | undefined
  >;
  onOpenWikiLinkRef: MutableRefObject<
    ((target: string, heading?: string | null) => void) | undefined
  >;
  isComposingRef: MutableRefObject<boolean>;
  plainPasteRef: MutableRefObject<boolean>;
  blockSelectionRef: MutableRefObject<BlockSelectionApi | null>;
  handleTableKeyDownRef: MutableRefObject<
    ((view: EditorView, event: KeyboardEvent) => boolean) | null
  >;
  lastInputRef: MutableRefObject<"keyboard" | "mouse" | null>;
  typewriterPausedRef: MutableRefObject<boolean>;
  setBlockHandle: (value: null) => void;
  syncBlockContext: (instance: EditorInstance) => void;
  syncImageBar: (instance: EditorInstance) => void;
  centerTypewriterCaret: (instance: EditorInstance) => void;
  focusDocEnd: () => void;
  flushPendingEmit: () => void;
  emitRef: MutableRefObject<(instance: EditorInstance) => void>;
  find: Pick<
    FindReplaceApi,
    "findUiRef" | "openFind" | "refreshFind"
  > & { stepFind?: FindReplaceApi["stepFind"] };
  editorId?: string;
  bubble: Pick<
    SelectionBubbleApi,
    | "linkInputOpenRef"
    | "setLinkInputOpen"
    | "setBubbleState"
    | "openLinkPopover"
    | "copyFormatFromSelection"
    | "applyCopiedFormat"
  >;
  image: {
    syncImageBar: (instance: EditorInstance) => void;
    setImageViewer: (value: ImageViewerState) => void;
  };
  slash: Pick<
    SlashMenuStateApi,
    "setSlashState" | "closeSlash" | "openSlashFromTrigger"
  >;
  wiki: {
    closeWiki: () => void;
    syncWikiTrigger: (
      instance: EditorInstance,
      $from: { pos: number },
      textBefore: string,
    ) => boolean;
  };
  /** True when Ctrl+Alt+M may create or relocate a comment. */
  commentsEnabledRef: MutableRefObject<boolean>;
  commentShortcutRef: MutableRefObject<
    ((target: CommentShortcutTarget) => void) | null
  >;
  /** Quiet writing preferences; omitted in unit contexts -> all defaults. */
  editorPrefs?: EditorPrefsSource;
  /** Body-level portal layer hosting the smooth-caret overlay element. */
  smoothCaretLayerRef?: RefObject<HTMLElement | null>;
  /** Scroll container that receives the smooth-caret host class. */
  smoothCaretHostRef?: RefObject<HTMLElement | null>;
}

function clipboardImageFile(data: DataTransfer | null): File | null {
  if (!data) return null;
  const files = Array.from(data.files ?? []);
  const fromFiles = files.find((file) => file.type.startsWith("image/"));
  if (fromFiles) return fromFiles;
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind === "file" && item.type.startsWith("image/")) {
      const file = item.getAsFile();
      if (file) return file;
    }
  }
  return null;
}

export function buildEditorConfig(
  ctx: EditorConfigContext,
): UseEditorOptions {
  const {
    initialSplit,
    docPath,
    readOnly,
    readingModeRef,
    keybindingsRef,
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
    handleTableKeyDownRef,
    lastInputRef,
    typewriterPausedRef,
    setBlockHandle,
    syncBlockContext,
    syncImageBar,
    centerTypewriterCaret,
    focusDocEnd,
    flushPendingEmit,
    emitRef,
    find,
    editorId,
    bubble,
    image,
    slash,
    wiki,
    commentsEnabledRef,
    commentShortcutRef,
    editorPrefs = DEFAULT_EDITOR_PREFS_SOURCE,
  } = ctx;
  const getPrefs = () => editorPrefs.getSnapshot();
  const vimOptions = {
    getPrefs,
    subscribePrefs: (listener: (prefs: EditorPrefs) => void) =>
      editorPrefs.subscribe(listener),
    findActions: {
      openFind: () => find.openFind(false),
      stepFind: (delta: 1 | -1) => {
        find.stepFind?.(delta);
      },
      getQuery: () => find.findUiRef.current.query,
      setQuery: (query: string) => {
        find.findUiRef.current.query = query;
      },
    },
    editorId,
    getBlockSelection: () => blockSelectionRef.current,
  };
  const multiOptions: MultiCursorOptions = {
    getPrefs,
    subscribePrefs: (listener) => editorPrefs.subscribe(listener),
    isComposingRef,
    editorId,
    getEditable: () => !readOnly && !readingModeRef.current,
  };

  /**
   * Resolve the relative `.md` link or `[[wiki-link]]` under the pointer and
   * return the action that opens it, or `null` when the pointer is not on a
   * link. Shared by Ctrl/Cmd+click and middle-click so both resolve targets
   * identically.
   */
  const resolveLinkActivation = (
    view: EditorInstance["view"],
    event: MouseEvent,
  ): (() => void) | null => {
    const target =
      event.target instanceof HTMLElement ? event.target : null;
    const anchor = target?.closest<HTMLAnchorElement>("a[href]");
    if (anchor && view.dom.contains(anchor)) {
      const href = anchor.getAttribute("href") ?? "";
      if (!isRelativeMarkdownLink(href) && !isSameDocumentAnchorLink(href)) {
        // Empty same-document fragments (`[x](#)`) are a no-op: consume the
        // click so the native fragment handler does not move the document.
        if (href.trim().startsWith("#")) return () => {};
        return null;
      }
      return () => onOpenLocalLinkRef.current?.(href);
    }
    // `[[wiki-link]]` is plain text in the document; resolve the text block
    // under the pointer and check whether the click lands inside one of its
    // `[[target]]` / `[[target|alias]]` spans.
    const posInfo = view.posAtCoords({
      left: event.clientX,
      top: event.clientY,
    });
    if (!posInfo) return null;
    const $pos = view.state.doc.resolve(posInfo.pos);
    let blockDepth = $pos.depth;
    while (blockDepth > 0 && !$pos.node(blockDepth).isTextblock) {
      blockDepth--;
    }
    const block = $pos.node(blockDepth);
    if (!block.isTextblock) return null;
    const offset = posInfo.pos - $pos.start(blockDepth);
    const wikiLink = findWikiLinkAtOffset(block.textContent, offset);
    if (!wikiLink) return null;
    return () =>
      onOpenWikiLinkRef.current?.(wikiLink.target, wikiLink.heading);
  };

  const activateLink = (
    view: EditorInstance["view"],
    event: MouseEvent,
  ): boolean => {
    if (event.altKey) return false;
    const activate = resolveLinkActivation(view, event);
    if (!activate) return false;
    event.preventDefault();
    event.stopPropagation();
    activate();
    return true;
  };

  const insertImageAttrs = (
    inst: EditorInstance,
    attrs: {
      src: string;
      alt: string;
      mdSrc: string | null;
      width?: string | null;
      height?: string | null;
    },
  ) => {
    const contentAttrs: Record<string, unknown> = {
      src: attrs.src,
      alt: attrs.alt,
      mdSrc: attrs.mdSrc,
      width: attrs.width ?? null,
    };
    if (attrs.height) contentAttrs.height = attrs.height;
    inst
      .chain()
      .focus()
      .insertContent({ type: "image", attrs: contentAttrs })
      .run();
  };

  const archiveClipboardImage = async (
    inst: EditorInstance,
    imageFile: File,
  ) => {
    try {
      const b64 = await fileToBase64(imageFile);
      let src: string;
      let mdSrc: string | undefined;
      const targetPath = docPathRef.current;
      if (targetPath) {
        const saved = await ipc.saveImageAssetForPath({
          docPath: targetPath,
          originalName: imageFile.name || "clipboard.png",
          base64Data: b64,
          placement: loadImagePlacement(),
        });
        const archiveNotice = attachmentArchiveMessage(saved.markdownPath);
        if (archiveNotice) {
          pushToast({ message: archiveNotice, type: "success" });
        }
        // Keep the relative path in the document; only the DOM `src` uses
        // the asset:// display URL.
        mdSrc = saved.markdownPath;
        src = ipc.isDesktopRuntime
          ? resolveLocalImageUrl(saved.absolutePath)
          : saved.markdownPath;
      } else {
        // Unsaved buffer: keep the image inline until the document gets a location.
        src = `data:${imageFile.type || "image/png"};base64,${b64}`;
      }
      insertImageAttrs(inst, {
        src,
        alt: imageFile.name || "image",
        mdSrc: mdSrc ?? null,
        width: null,
        height: null,
      });
    } catch (error) {
      pushToast({
        message: `粘贴图片失败：${rawErrorMessage(error)}`,
        type: "error",
      });
    }
  };

  /**
   * Reuse the original image node when the OS clipboard still holds the bitmap
   * Noteva wrote and the target document shares the source attachment folder.
   * Returns false when the token is stale or unusable so the caller archives
   * the clipboard image through the normal paste path.
   */
  const tryRestoreCopiedImage = async (
    inst: EditorInstance,
    token: CopiedImageToken,
    imageFile: File,
    rawClipboardHtml: string,
  ): Promise<boolean> => {
    if (isExternalClipboardHtml(rawClipboardHtml, token.mdSrc)) return false;
    const windows = isWindowsPlatform();
    let clipboardSeq: number | null = null;
    if (windows) {
      try {
        clipboardSeq = await ipc.clipboardSequenceNumber();
      } catch {
        clipboardSeq = null;
      }
    }
    let imageWidth: number | null = null;
    let imageHeight: number | null = null;
    if (!windows) {
      const dims = await measureImageDimensions(imageFile);
      imageWidth = dims?.width ?? null;
      imageHeight = dims?.height ?? null;
    }
    const valid = isCopiedImageTokenValid(token, {
      hasImage: true,
      hasExternalHtml: false,
      clipboardSeq,
      imageWidth,
      imageHeight,
      isWindows: windows,
      now: Date.now(),
    });
    if (!valid) return false;
    const targetPath = docPathRef.current;
    if (!targetPath) return false;

    if (canReuseCopiedImageReference(token.docPath, targetPath)) {
      // Same document or same parent directory: the relative mdSrc still
      // resolves, so insert the original node without writing a new asset.
      insertImageAttrs(inst, {
        src: token.mdSrc,
        alt: token.alt,
        mdSrc: token.mdSrc,
        width: token.width,
        height: token.height ?? null,
      });
      return true;
    }

    // Different directory: archive a copy under the target document's
    // attachment folder so the original relative mdSrc does not break.
    try {
      const absolute = await ipc.authorizeDocumentImage(
        token.docPath,
        token.mdSrc,
      );
      if (!absolute) return false;
      const saved = await ipc.saveImageAssetFromSource({
        docPath: targetPath,
        sourcePath: absolute,
        placement: loadImagePlacement(),
      });
      const archiveNotice = attachmentArchiveMessage(saved.markdownPath);
      if (archiveNotice) {
        pushToast({ message: archiveNotice, type: "success" });
      }
      insertImageAttrs(inst, {
        src: ipc.isDesktopRuntime
          ? resolveLocalImageUrl(saved.absolutePath)
          : saved.markdownPath,
        alt: token.alt,
        mdSrc: saved.markdownPath,
        width: token.width,
        height: token.height ?? null,
      });
      return true;
    } catch {
      return false;
    }
  };

  const getKeymap = (): ResolvedKeymap =>
    keybindingsRef?.current ?? DEFAULT_KEYMAP;

  const runMarkdownAction = (
    actionId: string,
    view: EditorView,
    event: KeyboardEvent,
  ): boolean => {
    const def = getAction(actionId);
    if (!def) return false;
    const blocked = readOnly || readingModeRef.current;
    const accept = (): true => {
      event.preventDefault();
      event.stopPropagation();
      return true;
    };
    const { state } = view;
    // Resolve the caret lazily: lightweight test views only provide selection
    // offsets and must not power actions whose guards never run.
    const getFrom = () => {
      const sel = view.state.selection as unknown as {
        from: number;
        $from?: ReturnType<EditorView["state"]["doc"]["resolve"]>;
      };
      return sel.$from ?? view.state.doc.resolve(sel.from);
    };
    const getContext = () => {
      const $from = getFrom();
      const inCodeBlock = $from.parent.type.name === "codeBlock";
      const parentAbove =
        $from.depth >= 1 ? $from.node($from.depth - 1).type.name : "";
      const inTable =
        $from.parent.type.name === "paragraph" &&
        (parentAbove === "tableCell" || parentAbove === "tableHeader");
      return { $from, inCodeBlock, inTable };
    };

    switch (actionId) {
      case "md.heading1":
      case "md.heading2":
      case "md.heading3":
      case "md.heading4":
      case "md.heading5":
      case "md.heading6":
      case "md.paragraph": {
        if (blocked) return false;
        if (hasMultiCursorExtras(view)) {
          runBlockCommandMultiCursor(
            view,
            actionId === "md.paragraph"
              ? "paragraph"
              : (actionId.slice(3) as Parameters<
                  typeof runBlockCommandMultiCursor
                >[1]),
            multiOptions,
          );
          return accept();
        }
        const { inCodeBlock, inTable } = getContext();
        if (inCodeBlock || inTable) return false;
        if (actionId === "md.paragraph") {
          editorRef.current?.chain().focus().setParagraph().run();
        } else {
          const level = Number(actionId.charAt(actionId.length - 1)) as
            | 1
            | 2
            | 3
            | 4
            | 5
            | 6;
          editorRef.current
            ?.chain()
            .focus()
            .toggleHeading({ level })
            .run();
        }
        return accept();
      }
      case "md.link":
        if (blocked || getContext().inCodeBlock) return false;
        if (hasMultiCursorExtras(view)) collapseMultiCursor(view);
        bubble.openLinkPopover();
        return accept();
      case "md.codeBlock":
        if (blocked) return false;
        if (hasMultiCursorExtras(view)) {
          runBlockCommandMultiCursor(view, "codeBlock", multiOptions);
          return accept();
        }
        editorRef.current?.chain().focus().toggleCodeBlock().run();
        return accept();
      case "md.blockquote":
        if (blocked) return false;
        if (hasMultiCursorExtras(view)) {
          runBlockCommandMultiCursor(view, "blockquote", multiOptions);
          return accept();
        }
        if (getContext().inCodeBlock) return false;
        editorRef.current?.chain().focus().toggleBlockquote().run();
        return accept();
      case "md.strike":
        if (blocked) return false;
        if (
          hasMultiCursorExtras(view) &&
          toggleMarkMultiCursor(view, "strike", multiOptions)
        ) {
          return accept();
        }
        editorRef.current?.chain().focus().toggleStrike().run();
        return accept();
      case "md.highlight":
        if (blocked) return false;
        if (
          hasMultiCursorExtras(view) &&
          toggleMarkMultiCursor(view, "highlight", multiOptions)
        ) {
          return accept();
        }
        editorRef.current?.chain().focus().toggleHighlight().run();
        return accept();
      case "md.copyFormat":
        if (blocked) return false;
        if (hasMultiCursorExtras(view)) collapseMultiCursor(view);
        bubble.copyFormatFromSelection();
        return accept();
      case "md.pasteFormat":
        if (blocked) return false;
        if (hasMultiCursorExtras(view)) collapseMultiCursor(view);
        bubble.applyCopiedFormat();
        return accept();
      case "md.comment": {
        if (blocked) return false;
        if (event.getModifierState?.("AltGraph")) return false;
        if (!commentsEnabledRef.current) return false;
        const commentAction = commentShortcutRef.current;
        if (!commentAction) return false;
        const eventTarget = event.target instanceof Element ? event.target : null;
        if (eventTarget?.closest(COMMENT_SHORTCUT_BLOCKING_SELECTOR)) return false;
        if (isNonEditorFormTarget(eventTarget, view.dom)) return false;
        if (hasMultiCursorExtras(view)) collapseMultiCursor(view);
        const accepted = accept();
        const sel = state.selection;
        if (!sel.empty) {
          commentAction({
            kind: "selection",
            from: sel.from,
            to: sel.to,
          });
        } else {
          const block = topLevelBlockAtPos(state.doc, sel.from);
          if (block) {
            commentAction({ kind: "block", blockOrdinal: block.ordinal });
          }
        }
        return accepted;
      }
      case "md.softBreak": {
        if (blocked) return false;
        if (
          hasMultiCursorExtras(view) &&
          handleMultiCursorSoftBreak(view, multiOptions)
        ) {
          return accept();
        }
        const { $from, inCodeBlock } = getContext();
        let tableDepth = -1;
        let quoteDepth = -1;
        for (let d = $from.depth; d >= 0; d--) {
          const name = $from.node(d).type.name;
          if (name === "table" && tableDepth < 0) tableDepth = d;
          if (name === "blockquote" && quoteDepth < 0) quoteDepth = d;
        }
        const inSpecialBlock =
          inCodeBlock || tableDepth >= 0 || quoteDepth >= 0;
        if (state.selection.empty && inSpecialBlock) {
          const depth = inCodeBlock
            ? $from.depth
            : tableDepth >= 0
              ? tableDepth
              : quoteDepth;
          if (insertParagraphAfterBlock(view, depth)) return accept();
          return false;
        }
        // Non-collapsed selections anywhere (including escape blocks) and
        // collapsed selections outside them still apply a hard break, matching
        // the baseline extension shortcut and PRD §6.3.
        const accepted = accept();
        editorRef.current?.commands.setHardBreak();
        return accepted;
      }
      case "md.moveBlockUp":
      case "md.moveBlockDown": {
        if (blocked) return false;
        const moved = moveBlockSelection(
          view,
          actionId === "md.moveBlockUp" ? -1 : 1,
        );
        if (!moved) return false;
        return accept();
      }
      case "md.selectNextOccurrence":
      case "md.selectAllOccurrences":
      case "md.addCursorAbove":
      case "md.addCursorBelow":
      case "md.splitLinesIntoCarets": {
        if (blocked) return false;
        if (!runMultiCursorAction(actionId, view, multiOptions)) return false;
        return accept();
      }
      default:
        return false;
    }
  };

  return {
    extensions: [
      StarterKit.configure({
        heading: { levels: [1, 2, 3, 4, 5, 6] },
        // Inline code never gets system spellcheck decoration, even when the
        // prose root opts in.
        code: { HTMLAttributes: { spellcheck: "false" } },
        // Callout-aware blockquote replaces the default starter-kit blockquote.
        blockquote: false,
        // Syntax-highlighted code blocks replace the plain starter-kit code block.
        codeBlock: false,
        // Markdown permits headings as the first block of a list item.
        listItem: false,
        // Backslash / two-space hard breaks need their original style preserved.
        hardBreak: false,
      }),
      NotevaListItem,
      NotevaHardBreak,
      NotevaCodeBlock.configure({
        lowlight: mdLowlight,
        defaultLanguage: null,
        HTMLAttributes: { class: "noteva-code-block" },
        editorPrefs,
      }),
      MultiCursor.configure(multiOptions),
      AutoPair.configure({ getPrefs, isComposingRef }),
      InlineEval.configure({ getPrefs, isComposingRef }),
      VimMode.configure(vimOptions),
      SmoothCaret.configure({
        getPrefs,
        getLayer: () => ctx.smoothCaretLayerRef?.current ?? null,
        getHost: () => ctx.smoothCaretHostRef?.current ?? null,
        subscribePrefs: (listener) => editorPrefs.subscribe(listener),
      }),
      CalloutBlockquote,
      FindHighlightExtension,
      CommentDecorations,
      ParagraphFocus,
      HeadingFold.configure({
        suppressEscape: () => suppressFoldEscapeRef.current,
      }),
      HeadingNumbering,
      DocInfoRow,
      EmptyLineHint,
      MathInline,
      MathBlock,
      TocBlock.configure({
        onJump: (heading) => onTocJumpRef.current?.(heading),
      }),
      RawHtmlBlock,
      RawHtmlInline,
      NoteEmbed.configure({
        getWorkspaceNotes: () => workspaceNotesRef.current,
        getDocPath: () => docPathRef.current,
        onOpenWikiLink: (target, heading) =>
          onOpenWikiLinkRef.current?.(target, heading),
      }),
      FootnoteDef,
      FootnoteRef,
      Placeholder.configure({
        placeholder:
          "开始输入，或按 Ctrl+O / 拖入 .md 文件打开预览；键入 / 插入标题、表格、代码块...",
      }),
      TaskList,
      TaskItem.configure({ nested: true }),
      Highlight,
      MarkdownImage.configure({
        allowBase64: true,
        HTMLAttributes: { class: "noteva-inline-img" },
        resolveLocalImage: async (mdSrc: string) => {
          const path = docPathRef.current;
          if (!ipc.isDesktopRuntime) return mdSrc;
          if (!path) return null;
          try {
            const absolute = await ipc.authorizeDocumentImage(path, mdSrc);
            return absolute ? resolveLocalImageUrl(absolute) : null;
          } catch {
            return null;
          }
        },
      }),
      Table.configure({ resizable: true }),
      TableRow,
      NotevaTableHeader,
      NotevaTableCell,
      Link.configure({
        openOnClick: false,
        autolink: true,
        HTMLAttributes: { rel: "noopener noreferrer nofollow" },
      }),
    ],
    content: markdownToHtml(initialSplit.body, imageOptionsForPath(docPath)),
    editable: !readOnly && !readingModeRef.current,
    editorProps: {
      attributes: {
        class: "noteva-prose",
        spellcheck: getPrefs().spellcheck ? "true" : "false",
      },
      handleDOMEvents: {
        // Double-clicking an image opens the lightbox.
        dblclick: (view, event) => {
          const target =
            event.target instanceof HTMLElement ? event.target : null;
          const img = target?.closest("img");
          if (!img || !view.dom.contains(img)) return false;
          const src = img.getAttribute("src") ?? "";
          if (!src) return false;
          event.preventDefault();
          image.setImageViewer({
            src,
            alt: img.getAttribute("alt") ?? "",
            mdSrc: img.getAttribute("data-md-src"),
            zoom: 1,
            mode: "fit",
            naturalWidth: null,
            naturalHeight: null,
          });
          return true;
        },
        // Ctrl/Cmd+C on exactly one selected image: local raster files go to
        // the OS native bitmap clipboard through Rust; data-URL/SVG images
        // use ClipboardItem; remote images keep default copy and never fetch.
        copy: (view, event) => {
          const blockSelection = blockSelectionRef.current;
          if (blockSelection?.copyEvent(event)) return true;
          if (handleMultiCursorCopy(view, event, multiOptions)) return true;
          const selected = extractSingleSelectedImage(view.state);
          if (!selected) return false;
          const source = classifyImageCopySource(selected);
          if (source === "remote") {
            clearCopiedImageToken();
            pushToast({ message: REMOTE_IMAGE_COPY_MESSAGE, type: "info" });
            return false;
          }
          const fallback = buildImageClipboardFallback(selected);
          if (event.clipboardData) {
            event.clipboardData.setData("text/html", fallback.html);
            event.clipboardData.setData("text/plain", fallback.plain);
          }
          event.preventDefault();
          void (async () => {
            const result = await copyDocumentImageToClipboard(selected, {
              docPath: docPathRef.current,
              isDesktop: ipc.isDesktopRuntime,
              readImageDataUrl: (path, relPath) =>
                ipc.readImageDataUrl(path, relPath),
              copyImageToClipboard: (path, relPath) =>
                ipc.copyImageToClipboard(path, relPath),
            });
            if (result.status === "copied") {
              pushToast({
                message: result.message,
                type: result.method === "html-fallback" ? "info" : "success",
              });
            } else if (result.status === "remote") {
              pushToast({ message: result.message, type: "info" });
            } else {
              pushToast({
                message: `复制图片失败：${result.message}`,
                type: "error",
              });
            }
          })();
          return true;
        },
        cut: (view, event) => {
          const blockSelection = blockSelectionRef.current;
          if (blockSelection?.cutEvent(event)) return true;
          if (handleMultiCursorCut(view, event, multiOptions)) return true;
          return false;
        },
        compositionstart: () => {
          isComposingRef.current = true;
          return false;
        },
        compositionend: () => {
          isComposingRef.current = false;
          queueMicrotask(flushPendingEmit);
          return false;
        },
        // Blank-canvas click and gap insertion: clicking the prose tail focuses
        // the document end; clicking the narrow gap between two adjacent
        // non-text blocks (or just above a leading one) inserts a paragraph.
        mousedown: (view, event) => {
          if (handleMultiCursorMouseDown(view, event, multiOptions)) return true;
          // Middle-click on a relative `.md` link or `[[wiki-link]]` is handled
          // by `auxclick`; suppress WebView2's middle-click autoscroll before
          // it starts. Plain text keeps the default behaviour.
          if (event.button === 1) {
            if (resolveLinkActivation(view, event)) event.preventDefault();
            return false;
          }
          if (event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey) {
            return false;
          }
          lastInputRef.current = "mouse";
          if (!view.editable) return false;
          const target = event.target instanceof HTMLElement ? event.target : null;
          if (!target) return false;
          if (
            target.closest(
              "button, a, input, textarea, select, .callout-header, .noteva-codeblock-header, .noteva-codeblock-lang, .noteva-codeblock-copy",
            )
          ) {
            return false;
          }
          const blocks = domTopLevelBlocks(editorRef.current);
          if (blocks.length === 0) return false;
          const rects = blocks.map((block) => block.el.getBoundingClientRect());
          const y = event.clientY;
          const x = event.clientX;
          const withinBand = (left: number, right: number) =>
            x >= left - 8 && x <= right + 8;
          const insertParagraphAt = (pos: number) => {
            const { state } = view;
            const tr = state.tr.insert(
              pos,
              state.schema.nodes.paragraph.create(),
            );
            tr.setSelection(TextSelection.near(tr.doc.resolve(pos + 1)));
            view.dispatch(tr.scrollIntoView());
            editorRef.current?.commands.focus();
            event.preventDefault();
            return true;
          };
          const doc = view.state.doc;

          // Gap between two adjacent non-text blocks (code block/table/image/…).
          for (let i = 0; i < blocks.length - 1; i++) {
            if (
              !isNonTextBlock(doc.nodeAt(blocks[i].pos)) ||
              !isNonTextBlock(doc.nodeAt(blocks[i + 1].pos))
            ) {
              continue;
            }
            const a = rects[i];
            const b = rects[i + 1];
            const gap = b.top - a.bottom;
            const pad = gap < 10 ? 8 : 2;
            if (
              y >= a.bottom - pad &&
              y <= b.top + pad &&
              withinBand(Math.min(a.left, b.left), Math.max(a.right, b.right))
            ) {
              return insertParagraphAt(blocks[i + 1].pos);
            }
          }

          // Narrow band just above a leading non-text block.
          const firstRect = rects[0];
          if (
            isNonTextBlock(doc.nodeAt(blocks[0].pos)) &&
            y >= firstRect.top - 14 &&
            y <= firstRect.top + 2 &&
            withinBand(firstRect.left, firstRect.right)
          ) {
            return insertParagraphAt(0);
          }

          // Blank area below the last block: focus the end of the document.
          const lastRect = rects[rects.length - 1];
          if (target === view.dom && y > lastRect.bottom) {
            focusDocEnd();
            event.preventDefault();
            return true;
          }
          return false;
        },
        // Ctrl/Cmd+click on a relative `.md` link asks the app to open the
        // target in a tab. Plain clicks keep the caret-editing behavior.
        click: (view, event) => {
          const reading = readingModeRef.current;
          if (!reading && !(event.ctrlKey || event.metaKey)) return false;
          return activateLink(view, event);
        },
        // Middle-click opens the same link/wiki-link target; on ordinary text
        // it returns false and keeps the default behaviour.
        auxclick: (view, event) => {
          if (event.button !== 1) return false;
          return activateLink(view, event);
        },
      },
      handleKeyDown: (view, event) => {
        // Let the IME own Enter/arrow keys while composing; never intercept them.
        if (event.isComposing || event.keyCode === 229) return false;
        // Pause editor shortcuts while the shortcuts panel records a chord.
        if (isKeyRecording()) return false;

        const blockSelection = blockSelectionRef.current;
        if (blockSelection?.handleKeyDown(view, event)) return true;
        // Esc collapses extra cursors after block selection and before Vim /
        // tables / format painter / block handles / reading-mode exit. Vim
        // owns Esc while enabled.
        if (
          event.key === "Escape" &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.altKey &&
          !event.shiftKey &&
          !getPrefs().vimMode &&
          hasMultiCursorExtras(view)
        ) {
          event.preventDefault();
          event.stopPropagation();
          collapseMultiCursor(view);
          return true;
        }
        if (
          handleVimKeyDown(view, event, {
            options: vimOptions,
            getPluginState: (target) =>
              vimModePluginKey.getState(target.state),
          })
        ) {
          return true;
        }

        const tableKeyDown = handleTableKeyDownRef.current;
        if (tableKeyDown?.(view, event)) return true;

        // Multi-cursor editing keys (Backspace/Delete/Enter/Shift+Enter/Mod+B/I/E).
        if (handleMultiCursorEditKeyDown(view, event, multiOptions)) return true;

        // Single markdown match point: resolve the effective keymap entry.
        const chord = chordFromEvent(event);
        if (chord) {
          const actionId = getKeymap().markdownIndex.get(chord);
          if (actionId) return runMarkdownAction(actionId, view, event);
        }

        // A real keystroke re-enables typewriter centring after a wheel scroll.
        lastInputRef.current = "keyboard";
        typewriterPausedRef.current = false;

        // Any real keystroke means the pointer is no longer choosing a block.
        setBlockHandle(null);

        // Ctrl/Cmd+Shift+V is the explicit plain-text paste escape hatch: flag
        // it so the paste handler inserts the clipboard verbatim even when it
        // looks like Markdown. Any other shortcut path clears the flag first.
        if (event.ctrlKey || event.metaKey) {
          if (
            event.shiftKey &&
            !event.altKey &&
            !(event.ctrlKey && event.metaKey) &&
            (event.key ?? "").toLowerCase() === "v"
          ) {
            plainPasteRef.current = true;
            // A paste event should follow immediately; don't let a cancelled
            // paste poison the next ordinary Ctrl+V.
            window.setTimeout(() => {
              plainPasteRef.current = false;
            }, 1000);
          }
        }

        // Tab indents code (two spaces); outside code it keeps its default
        // focus-movement behavior.
        if (
          event.key === "Tab" &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.altKey
        ) {
          if (
            handleCodeBlockTab(view, event.shiftKey, getPrefs().codeBlockIndent)
          ) {
            event.preventDefault();
            return true;
          }
          return false;
        }

        const { state } = view;
        const { $from, empty } = state.selection;
        if (!empty) return false;

        const isMod = event.ctrlKey || event.metaKey;
        if (event.key !== "Enter" || event.shiftKey || isMod) return false;

        // Plain Enter inside a code block always inserts a newline so trailing
        // multi-line code can be typed normally. Only on the trailing top-level
        // code block, when the caret sits on a trailing empty line (content
        // ends with "\n" and the caret is at the very end), pressing Enter
        // again exits: drop that empty line and insert a paragraph below.
        const inCodeBlock = $from.parent.type.name === "codeBlock";
        if (inCodeBlock) {
          const exit = shouldExitTrailingCodeBlock({
            depth: $from.depth,
            index: $from.index(0),
            docChildCount: state.doc.childCount,
            parentOffset: $from.parentOffset,
            contentSize: $from.parent.content.size,
            text: $from.parent.textContent,
          });
          if (exit) {
            const nodeEnd = $from.after($from.depth);
            const tr = state.tr.delete(nodeEnd - 2, nodeEnd - 1);
            const insertPos = nodeEnd - 1;
            tr.insert(insertPos, state.schema.nodes.paragraph.create());
            tr.setSelection(TextSelection.near(tr.doc.resolve(insertPos + 1)));
            view.dispatch(tr.scrollIntoView());
            event.preventDefault();
            return true;
          }
          return false;
        }

        // Plain Enter in a table cell (last cell included) stays inside the cell;
        // Ctrl/Cmd+Enter is the explicit escape.
        return false;
      },
      handlePaste: (view, event) => {
        const inst = editorRef.current;
        const imageFile = clipboardImageFile(event.clipboardData);
        const blockSelection = blockSelectionRef.current;
        if (blockSelection && blockSelection.selectionRef.current) {
          if (readOnly || readingModeRef.current) {
            event.preventDefault();
            return true;
          }
          if (imageFile) {
            // Image files clear the selection, place the caret at fromPos
            // without deleting the blocks, then use the normal image path.
            blockSelection.clearAndPlacePasteCursor();
          } else {
            return blockSelection.handlePaste(event);
          }
        }
        if (
          inst &&
          !readOnly &&
          !readingModeRef.current &&
          handleMultiCursorPaste(
            view,
            event,
            multiOptions,
            plainPasteRef.current,
          )
        ) {
          plainPasteRef.current = false;
          return true;
        }
        if (!inst || readOnly) return false;

        // 1. Archive pasted screenshot / image to local assets/ folder, or
        // restore the original image node when Noteva itself just copied it.
        if (imageFile) {
          event.preventDefault();
          const rawClipboardHtml =
            event.clipboardData?.getData("text/html") ?? "";
          void (async () => {
            const token = getCopiedImageToken();
            if (token) {
              const restored = await tryRestoreCopiedImage(
                inst,
                token,
                imageFile,
                rawClipboardHtml,
              );
              if (restored) return;
              clearCopiedImageToken();
            }
            await archiveClipboardImage(inst, imageFile);
          })();
          return true;
        }

        // 2. Smart URL paste: wrap selected text as hyperlink.
        const plain = event.clipboardData?.getData("text/plain")?.trim() ?? "";
        const plainPaste = plainPasteRef.current;
        plainPasteRef.current = false;
        if (!plainPaste) {
          const clipboardTypes = Array.from(event.clipboardData?.types ?? []);
          const notevaMarkdown = readNotevaMarkdownFromTransfer(
            (type) => event.clipboardData?.getData(type) ?? "",
            clipboardTypes,
          );
          if (notevaMarkdown) {
            event.preventDefault();
            inst
              .chain()
              .focus()
              .insertContent(
                markdownToHtml(
                  notevaMarkdown,
                  imageOptionsForPath(docPathRef.current),
                ),
              )
              .run();
            return true;
          }
        }
        const { from, to, $from } = inst.state.selection;
        if (!plainPaste && from !== to && /^https?:\/\/\S+$/i.test(plain)) {
          event.preventDefault();
          inst.chain().focus().setLink({ href: plain }).run();
          return true;
        }

        // 3. Rich clipboard HTML: normalize web / AI-chat markup (lazy image
        // sources, pseudo blank lines, split Notion inline code, split Kimi
        // table headers) before ProseMirror parses it. Bypassed inside a code
        // block, inline code mark or math node, and on Ctrl+Shift+V.
        const richHtml = event.clipboardData?.getData("text/html") ?? "";
        const inCodeMark = [
          ...$from.marks(),
          ...(inst.state.storedMarks ?? []),
          ...($from.nodeBefore?.marks ?? []),
          ...($from.nodeAfter?.marks ?? []),
        ].some((mark) => mark.type.name === "code");
        let inProtectedNode = inCodeMark;
        for (let depth = $from.depth; depth >= 0 && !inProtectedNode; depth--) {
          const name = $from.node(depth).type.name;
          if (
            name === "codeBlock" ||
            name === "mathInline" ||
            name === "mathBlock"
          ) {
            inProtectedNode = true;
          }
        }
        if (!plainPaste && richHtml.trim().length > 0) {
          if (!inProtectedNode) {
            const normalized = normalizeClipboardHtml(richHtml);
            if (normalized) {
              event.preventDefault();
              inst.chain().focus().insertContent(normalized).run();
              return true;
            }
          }
        }

        // 4. Plain-text HTML paste: a clipboard carrying only text/plain whose
        // content is balanced HTML markup becomes an HTML block (or fills a
        // selected empty HTML block). Rich clipboard HTML, code/math targets,
        // Ctrl+Shift+V, images and Markdown keep their original branches.
        const clipboardTypes = Array.from(event.clipboardData?.types ?? []);
        if (
          !plainPaste &&
          !clipboardTypes.includes("text/html") &&
          plain.length > 0 &&
          !inProtectedNode &&
          isPlainTextHtmlSnippet(plain)
        ) {
          event.preventDefault();
          markHtmlBlockSource(plain);
          const kind = classifyRawHtml(plain);
          const { selection } = inst.state;
          if (
            selection instanceof NodeSelection &&
            selection.node.type.name === "rawHtmlBlock" &&
            String(selection.node.attrs.source ?? "").trim() === ""
          ) {
            const tr = inst.state.tr.setNodeMarkup(
              selection.from,
              undefined,
              { ...selection.node.attrs, source: plain, kind },
            );
            inst.view.dispatch(tr);
          } else {
            inst
              .chain()
              .focus()
              .insertContent({
                type: "rawHtmlBlock",
                attrs: { source: plain, kind },
              })
              .run();
          }
          return true;
        }

        // 5. Smart Markdown paste: plain-text Markdown from AI chats, READMEs
        // or terminal notes renders as real blocks instead of raw `#` / `**`
        // syntax. Skipped when the clipboard also carries rich HTML (web pages
        // are handled above), when the caret sits inside a code block (edit
        // raw text there), and when the user asked for plain text (Ctrl+Shift+V).
        if (
          !plainPaste &&
          !clipboardTypes.includes("text/html") &&
          plain.length > 0 &&
          looksLikeMarkdown(plain)
        ) {
          let inCodeBlock = false;
          for (let depth = $from.depth; depth >= 0; depth--) {
            if ($from.node(depth).type.name === "codeBlock") {
              inCodeBlock = true;
              break;
            }
          }
          if (!inCodeBlock) {
            event.preventDefault();
            inst
              .chain()
              .focus()
              .insertContent(
                markdownToHtml(plain, imageOptionsForPath(docPathRef.current)),
              )
              .run();
            return true;
          }
        }

        return false;
      },
    },
    onSelectionUpdate: ({ editor: instance }) => {
      syncBlockContext(instance);
      syncImageBar(instance);
      if (blockSelectionRef.current?.activeRef.current) {
        // Block selection owns the visual selection; keep the text toolbar hidden.
        bubble.setLinkInputOpen(false);
        bubble.setBubbleState((prev) =>
          prev.visible ? { ...prev, visible: false } : prev,
        );
        return;
      }
      centerTypewriterCaret(instance);
      bubble.setLinkInputOpen(false);

      const { selection } = instance.state;
      if (selection.empty || !instance.isEditable) {
        bubble.setBubbleState((prev) =>
          prev.visible ? { ...prev, visible: false } : prev,
        );
        return;
      }
      // A selected image gets its own width bar instead of the text toolbar.
      if (
        selection instanceof NodeSelection &&
        selection.node.type.name === "image"
      ) {
        bubble.setBubbleState((prev) =>
          prev.visible ? { ...prev, visible: false } : prev,
        );
        return;
      }

      try {
        const start = instance.view.coordsAtPos(selection.from);
        const end = instance.view.coordsAtPos(selection.to);
        const top = Math.max(
          BUBBLE_TOP_SAFE,
          Math.min(start.top, end.top) - 46,
        );
        const center = (start.left + end.right) / 2;
        bubble.setBubbleState({ visible: true, top, center });
      } catch {
        bubble.setBubbleState((prev) =>
          prev.visible ? { ...prev, visible: false } : prev,
        );
      }
    },
    onBlur: ({ event }) => {
      // A lost focus can leave an IME composition flag stuck; recover so typing
      // continues to propagate to autosave.
      if (isComposingRef.current) {
        isComposingRef.current = false;
        queueMicrotask(flushPendingEmit);
      }
      slash.closeSlash();
      // The embed picker owns a filter input; moving focus into the portal
      // must not dismiss the menu.
      const related = event?.relatedTarget;
      const intoWikiMenu =
        related instanceof Element && Boolean(related.closest(".wiki-menu"));
      if (!intoWikiMenu) wiki.closeWiki();
      blockSelectionRef.current?.handleEditorBlur(event?.relatedTarget ?? null);
      // Focus moved into the link URL input — that popover lives inside the
      // floating toolbar, so keep it mounted while the user types a URL.
      if (bubble.linkInputOpenRef.current) return;
      bubble.setBubbleState((prev) =>
        prev.visible ? { ...prev, visible: false } : prev,
      );
    },
    onUpdate: ({ editor: instance }) => {
      syncBlockContext(instance);
      syncImageBar(instance);
      if (isComposingRef.current) return;
      centerTypewriterCaret(instance);
      // Keep find highlights aligned with edits while the find bar is open.
      if (find.findUiRef.current.open) {
        queueMicrotask(() => {
          const inst = editorRef.current;
          if (inst && find.findUiRef.current.open) find.refreshFind(inst, false);
        });
      }
      // Defer to the next microtask so React never flushes inside ProseMirror's update.
      queueMicrotask(() => emitRef.current(instance));

      // Extra cursors never open slash / wiki triggers; close any stale menu.
      if (hasMultiCursorExtras(instance.view)) {
        slash.closeSlash();
        wiki.closeWiki();
        return;
      }

      const { selection } = instance.state;
      const { $from, empty } = selection;
      // Headings open the slash menu too: Feishu-style numbered headings need
      // to apply an ordered list after the line has become a heading.
      const textblock = $from.parent.type.name;
      if (!empty || (textblock !== "paragraph" && textblock !== "heading")) {
        slash.closeSlash();
        wiki.closeWiki();
        return;
      }

      const textBefore = $from.parent.textBetween(
        0,
        $from.parentOffset,
        undefined,
        "￼",
      );
      // `[[query` opens the wiki-link picker for notes in the open folder.
      if (wiki.syncWikiTrigger(instance, $from, textBefore)) return;
      // Narrow trigger: `/` + letters/digits/CJK, optional table size token only.
      const match = textBefore.match(SLASH_TRIGGER_RE);
      if (match) {
        slash.openSlashFromTrigger(instance, $from.pos, match[1]);
      } else {
        slash.closeSlash();
      }
    },
  };
}
