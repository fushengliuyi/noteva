import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { EditorContent, useEditor } from "@tiptap/react";
import { Extension } from "@tiptap/core";
import {
  NodeSelection,
  Plugin,
  PluginKey,
  TextSelection,
} from "@tiptap/pm/state";
import { Decoration, DecorationSet, EditorView } from "@tiptap/pm/view";
import type { Node as PMNode } from "@tiptap/pm/model";
import StarterKit from "@tiptap/starter-kit";
import Placeholder from "@tiptap/extension-placeholder";
import TaskList from "@tiptap/extension-task-list";
import TaskItem from "@tiptap/extension-task-item";
import Link from "@tiptap/extension-link";
import Highlight from "@tiptap/extension-highlight";
import Image from "@tiptap/extension-image";
import Table from "@tiptap/extension-table";
import TableRow from "@tiptap/extension-table-row";
import TableHeader from "@tiptap/extension-table-header";
import TableCell from "@tiptap/extension-table-cell";
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Bold,
  CheckCircle2,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Code,
  Code2,
  Columns,
  Copy,
  FileSpreadsheet,
  Heading1,
  Heading2,
  Heading3,
  GripVertical,
  Highlighter,
  Info,
  Italic,
  Lightbulb,
  Link2,
  List,
  ListOrdered,
  ListTree,
  Minus,
  OctagonAlert,
  Plus,
  Quote,
  RemoveFormatting,
  Rows,
  Search,
  Sigma,
  Strikethrough,
  Table as TableIcon,
  Trash2,
  Workflow,
  X,
} from "lucide-react";
import {
  combineFrontmatter,
  extractFrontmatter,
} from "../core/frontmatter";
import {
  markdownToHtml,
  tiptapJsonToMarkdown,
} from "../core/markdownCodec";
import { looksLikeMarkdown } from "../core/markdownPaste";
import {
  compileFindRegex,
  expandRegexReplacement,
  findRegexRangesInSpans,
  findRangesInSpans,
} from "../core/find";
import type { FindSpan } from "../core/find";
import { outdentWidth } from "../core/codeIndent";
import { planSiblingMove } from "../core/blockMove";
import { slashMatchScore } from "../core/slashMatch";
import { shouldExitTrailingCodeBlock } from "../core/editorKeys";
import { isRelativeMarkdownLink } from "../core/paths";
import {
  findWikiLinkAtOffset,
  formatWikiLink,
  matchWikiTrigger,
} from "../core/wikiLinks";
import type { WorkspaceNote } from "../types/workspace";
import { ipc, resolveLocalImageUrl } from "../ipc/bridge";
import { CalloutBlockquote, type CalloutType } from "./extensions/Callout";
import { NotevaCodeBlock } from "./extensions/CodeBlockView";
import { mdLowlight } from "./extensions/lowlight";
import { alignTableColumnTransaction } from "./tableAlign";
import { NotevaListItem } from "./extensions/NotevaListItem";
import { ParagraphFocus } from "./extensions/ParagraphFocus";
import { EmptyLineHint } from "./extensions/EmptyLineHint";
import { MathBlock, MathInline } from "./extensions/MathNode";
import { TocBlock } from "./extensions/TocBlock";

interface MarkdownEditorProps {
  /** Absolute path of the document, used to place pasted images beside it. */
  docPath?: string | null;
  docKey: string;
  initialContent: string;
  readOnly?: boolean;
  typewriterMode?: boolean;
  /** Dim all blocks except the one holding the caret (F8 / 段落专注). */
  paragraphFocus?: boolean;
  /** Immersive focus hides every editing aid, block handles included. */
  immersiveFocus?: boolean;
  jumpToHeadingText?: {
    text: string;
    occurrence: number;
    seq: number;
  } | null;
  /** Ctrl+click on a relative `.md` link; App resolves and opens the target. */
  onOpenLocalLink?: (href: string) => void;
  /** Markdown notes in the open folder, offered by `[[` completion. */
  workspaceNotes?: WorkspaceNote[];
  /** Ctrl+click on a `[[wiki-link]]`; App resolves and opens the target. */
  onOpenWikiLink?: (target: string) => void;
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
  onChange: (markdown: string) => void;
}

interface SlashCommandItem {
  id: string;
  label: string;
  hint: string;
  keywords: string;
  icon: typeof Heading1;
  run: () => void;
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? "");
      const idx = result.indexOf(",");
      resolve(idx >= 0 ? result.slice(idx + 1) : result);
    };
    reader.onerror = () => reject(new Error("读取图片失败"));
    reader.readAsDataURL(file);
  });
}

/**
 * Link targets typed into Ctrl+K: keep explicit schemes, anchors and local
 * relative paths (so `./other.md` stays a working local link); everything
 * else is treated as a web address and gets an `https://` prefix.
 */
function normalizeLinkUrl(raw: string): string {
  if (/^https?:\/\//i.test(raw)) return raw;
  if (/^(mailto:|tel:|#)/i.test(raw)) return raw;
  const isLocalTarget =
    /^\.{1,2}[\\/]/.test(raw) ||
    /^(?:[\w.-]+[\\/])+[\w.-]+\.(?:md|markdown)(?:#.*)?$/i.test(raw) ||
    /^[\w.-]+\.(?:md|markdown)(?:#.*)?$/i.test(raw);
  if (isLocalTarget) return raw.replace(/\\/g, "/");
  return `https://${raw}`;
}

/** Top-level block types Alt+↑/↓ may reorder (tables are left alone). */
const MOVABLE_TOP_LEVEL = new Set([
  "paragraph",
  "heading",
  "codeBlock",
  "blockquote",
  "horizontalRule",
]);

const ALIGN_VALUES = new Set(["left", "center", "right"]);

/**
 * TipTap table cells with a GFM-aware `textAlign` attribute.
 * Parses `data-align` (set by markdownCodec from `<th align="...">`) and renders
 * the alignment back as an inline style so the toolbar and serializer agree.
 */
export const NotevaTableCell = TableCell.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      textAlign: {
        default: null,
        parseHTML: (element: HTMLElement) => {
          const raw = (
            element.getAttribute("data-align") ??
            element.style?.textAlign ??
            ""
          )
            .trim()
            .toLowerCase();
          return ALIGN_VALUES.has(raw) ? raw : null;
        },
        renderHTML: (attributes: Record<string, unknown>) => {
          const value = String(attributes.textAlign ?? "");
          if (!ALIGN_VALUES.has(value)) return {};
          return { "data-align": value, style: `text-align: ${value}` };
        },
      },
    };
  },
});

export const NotevaTableHeader = TableHeader.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      textAlign: {
        default: null,
        parseHTML: (element: HTMLElement) => {
          const raw = (
            element.getAttribute("data-align") ??
            element.style?.textAlign ??
            ""
          )
            .trim()
            .toLowerCase();
          return ALIGN_VALUES.has(raw) ? raw : null;
        },
        renderHTML: (attributes: Record<string, unknown>) => {
          const value = String(attributes.textAlign ?? "");
          if (!ALIGN_VALUES.has(value)) return {};
          return { "data-align": value, style: `text-align: ${value}` };
        },
      },
    };
  },
});

/**
 * Image node that remembers the original relative Markdown path. The DOM `src`
 * may be an asset:// display URL, while `mdSrc` is what gets written back.
 */
export const MarkdownImage = Image.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      mdSrc: {
        default: null,
        parseHTML: (element: HTMLElement) => element.getAttribute("data-md-src"),
        renderHTML: (attributes: Record<string, unknown>) => {
          const value = String(attributes.mdSrc ?? "");
          return value ? { "data-md-src": value } : {};
        },
      },
      width: {
        default: null,
        // Custom widths come from `<img width="50%">` written by the serializer.
        parseHTML: (element: HTMLElement) => {
          const raw = (
            element.getAttribute("data-width") ??
            element.getAttribute("width") ??
            ""
          ).trim();
          const match = raw.match(/^(\d{1,3})%$/);
          if (!match) return null;
          const value = Number(match[1]);
          if (value <= 0 || value > 100) return null;
          // 100% is the default: treat it as "no custom width" so saving keeps
          // the compact `![alt](src)` form.
          return value === 100 ? null : `${value}%`;
        },
        renderHTML: (attributes: Record<string, unknown>) => {
          const value = String(attributes.width ?? "").trim();
          if (!/^(\d{1,3})%$/.test(value)) return {};
          return { "data-width": value, style: `width: ${value};` };
        },
      },
    };
  },
});

interface FindRange {
  from: number;
  to: number;
  /** Regex captures (index 0 is the whole match) for `$n` replacements. */
  groups?: string[];
}

interface FindDecorationMeta {
  matches: FindRange[];
  activeIndex: number;
}

const findHighlightKey = new PluginKey<DecorationSet>("notevaFindHighlight");

/**
 * Highlight every match with a subtle background and paint the active match
 * with a stronger color. The decoration set lives in plugin state so it can be
 * cleared on close (or after a document switch) with one meta transaction.
 */
function buildFindDecorations(
  doc: PMNode,
  matches: FindRange[],
  activeIndex: number,
): DecorationSet {
  if (matches.length === 0) return DecorationSet.empty;
  const decorations = matches.map((match, index) =>
    Decoration.inline(match.from, match.to, {
      class:
        index === activeIndex
          ? "noteva-find-match noteva-find-match-active"
          : "noteva-find-match",
    }),
  );
  return DecorationSet.create(doc, decorations);
}

const FindHighlightExtension = Extension.create({
  name: "notevaFindHighlight",
  addProseMirrorPlugins() {
    return [
      new Plugin<DecorationSet>({
        key: findHighlightKey,
        state: {
          init: () => DecorationSet.empty,
          apply(tr, previous) {
            const meta = tr.getMeta(findHighlightKey) as
              | FindDecorationMeta
              | undefined;
            if (meta) {
              return buildFindDecorations(
                tr.doc,
                meta.matches,
                meta.activeIndex,
              );
            }
            if (tr.docChanged) return previous.map(tr.mapping, tr.doc);
            return previous;
          },
        },
        props: {
          decorations(state) {
            return findHighlightKey.getState(state) ?? DecorationSet.empty;
          },
        },
      }),
    ];
  },
});

type EditorInstance = NonNullable<ReturnType<typeof useEditor>>;

/**
 * Give markdownToHtml a resolver so relative images in a saved document render
 * in the WYSIWYG view while the file keeps its relative path.
 */
function imageOptionsForPath(docPath?: string | null) {
  if (!docPath) return undefined;
  const sep = Math.max(docPath.lastIndexOf("/"), docPath.lastIndexOf("\\"));
  if (sep <= 0) return undefined;
  const dir = docPath.slice(0, sep);
  return {
    resolveImageSrc: (relative: string): string | null => {
      if (!ipc.isDesktopRuntime) return null;
      return resolveLocalImageUrl(`${dir}/${relative.replace(/^\.\//, "")}`);
    },
  };
}

const TABLE_SIZE_RE = /(\d{1,2})\s*[x×*]\s*(\d{1,2})/i;

/**
 * Slash trigger: `/` at the start of a block or after whitespace, followed only by
 * letters/digits/CJK and an optional table size token (`/table 4x5`).
 * Deliberately narrow so ordinary prose like “1 / 2” or “a / b 讨论” never opens the menu.
 */
const SLASH_TRIGGER_RE = /(?:^|\s)\/((?:[a-zA-Z0-9一-龥]*)(?:\s*\d+\s*[x×*]\s*\d+)?)$/;

const SLASH_MENU_WIDTH = 232;
const SLASH_MENU_GAP = 6;
const SLASH_MENU_MARGIN = 10;
/** Rough height of the full command list, only used to pick an opening side. */
const SLASH_MENU_ESTIMATE = 500;
const SLASH_MENU_MIN_HEIGHT = 180;

const WIKI_MENU_WIDTH = 300;
const WIKI_MENU_GAP = 6;
const WIKI_MENU_MARGIN = 10;
const WIKI_MENU_ESTIMATE = 280;
const WIKI_MENU_MIN_HEIGHT = 96;
const EMPTY_WORKSPACE_NOTES: WorkspaceNote[] = [];

/**
 * Insert an empty paragraph after the block the caret sits in and move the caret into it.
 * Used to escape a trailing code block / table so Enter never feels “stuck”.
 */
function insertParagraphAfterBlock(view: EditorView, depth: number): boolean {
  const { state } = view;
  const { $from } = state.selection;
  const paragraph = state.schema.nodes.paragraph;
  if (!paragraph) return false;
  const insertPos = $from.after(depth);
  try {
    const tr = state.tr.insert(insertPos, paragraph.create());
    const near = TextSelection.near(
      tr.doc.resolve(Math.min(insertPos + 1, tr.doc.content.size)),
    );
    tr.setSelection(near);
    view.dispatch(tr.scrollIntoView());
    return true;
  } catch {
    return false;
  }
}

/**
 * Tab / Shift+Tab inside a code block. Wide selections indent or outdent every
 * touched line by two spaces in a single undoable transaction; a bare caret
 * inserts two spaces (Tab) or removes up to two leading spaces of its line
 * (Shift+Tab). Returns false outside code blocks so Tab keeps its normal
 * focus-movement behavior.
 */
function handleCodeBlockTab(view: EditorView, outdent: boolean): boolean {
  if (!view.editable) return false;
  const { state } = view;
  const selection = state.selection;
  const { $from, $to } = selection;

  let depth = -1;
  for (let d = $from.depth; d >= 1; d--) {
    if ($from.node(d).type.name === "codeBlock") {
      depth = d;
      break;
    }
  }
  if (depth < 0) return false;

  const blockStart = $from.start(depth);
  const blockEnd = blockStart + $from.node(depth).content.size;
  if ($to.pos < blockStart || $to.pos > blockEnd) return false;

  const text = $from.node(depth).textContent;
  const startOffset = selection.from - blockStart;
  const endOffset = selection.to - blockStart;
  const tr = state.tr;

  if (selection.empty) {
    if (!outdent) {
      tr.insertText("  ", selection.from);
      tr.setSelection(TextSelection.create(tr.doc, selection.from + 2));
    } else {
      const lineStart =
        startOffset === 0
          ? 0
          : text.lastIndexOf("\n", startOffset - 1) + 1;
      const remove = outdentWidth(text, lineStart);
      if (remove > 0) {
        tr.delete(blockStart + lineStart, blockStart + lineStart + remove);
      }
      tr.setSelection(
        TextSelection.create(
          tr.doc,
          Math.max(blockStart + lineStart, selection.from - remove),
        ),
      );
    }
  } else {
    // Every line the selection touches, found from the block's own text.
    const lineStarts: number[] = [0];
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) === 10) lineStarts.push(i + 1);
    }
    const targets = lineStarts.filter((lineStart) => {
      if (lineStart >= endOffset) return false;
      const newlineAt = text.indexOf("\n", lineStart);
      const lineEnd = newlineAt < 0 ? text.length : newlineAt;
      return lineEnd > startOffset;
    });

    // Bottom-up so earlier offsets stay valid while the transaction grows.
    for (let i = targets.length - 1; i >= 0; i--) {
      const lineStart = targets[i];
      if (outdent) {
        const remove = outdentWidth(text, lineStart);
        if (remove > 0) {
          tr.delete(blockStart + lineStart, blockStart + lineStart + remove);
        }
      } else {
        tr.insertText("  ", blockStart + lineStart);
      }
    }
    const anchor = tr.mapping.map(selection.anchor, -1);
    const head = tr.mapping.map(selection.head, 1);
    tr.setSelection(TextSelection.create(tr.doc, anchor, head));
  }

  view.dispatch(tr);
  return true;
}

const RECENT_SLASH_KEY = "noteva-recent-slash";

type PinyinModule = typeof import("../core/pinyin");

// The pinyin table is ~43 KB; load it as a separate chunk the first time the
// slash menu opens, and share the promise across opens.
let slashPinyinPromise: Promise<PinyinModule> | null = null;
function loadSlashPinyin(): Promise<PinyinModule> {
  slashPinyinPromise ??= import("../core/pinyin");
  return slashPinyinPromise;
}

function loadRecentSlash(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_SLASH_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === "string").slice(0, 5)
      : [];
  } catch {
    return [];
  }
}

function parseTableSize(query: string): { rows: number; cols: number } {
  const match = query.match(TABLE_SIZE_RE);
  if (!match) return { rows: 3, cols: 3 };
  const clamp = (n: number) => Math.min(Math.max(n, 1), 12);
  return { rows: clamp(Number(match[1])), cols: clamp(Number(match[2])) };
}

/** Half of the 22px block handle, used to centre it on a block's first line. */
const BLOCK_HANDLE_HALF = 11;
/** Conservative floating-toolbar width before the real width is measured. */
const BUBBLE_WIDTH_EST = 480;
/** Keep the floating toolbar clear of the 40–44px top bar. */
const BUBBLE_TOP_SAFE = 48;

/**
 * Vertical centre (viewport px) of a top-level block's first line. Uses the
 * first client rect of the block's contents so paragraphs/headings align with
 * their text line; tall non-text blocks (images, tables) anchor near the top.
 */
function firstLineCenter(el: HTMLElement): number {
  const rect = el.getBoundingClientRect();
  try {
    const range = document.createRange();
    range.selectNodeContents(el);
    const rects = Array.from(range.getClientRects()).filter(
      (r) => r.height > 0,
    );
    const first = rects[0];
    if (first) {
      const center = first.top + Math.min(first.height, 32) / 2;
      return Math.max(rect.top, Math.min(center, rect.top + 28));
    }
  } catch {
    // Fall through to the block's own top edge.
  }
  return rect.top + Math.min(14, rect.height / 2);
}

/** Top-level block types that are not editable text lines. */
function isNonTextBlock(node: PMNode | null | undefined): boolean {
  return Boolean(
    node && node.type.name !== "paragraph" && node.type.name !== "heading",
  );
}

export function MarkdownEditor({
  docPath,
  docKey,
  initialContent,
  readOnly = false,
  typewriterMode = false,
  paragraphFocus = false,
  immersiveFocus = false,
  jumpToHeadingText,
  onOpenLocalLink,
  workspaceNotes,
  onOpenWikiLink,
  pendingImageInsert,
  onPendingImageConsumed,
  initialScrollTop = 0,
  onScrollTopChange,
  exposeDevHook = true,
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
  const [linkInputOpen, setLinkInputOpen] = useState(false);
  const [linkUrl, setLinkUrl] = useState("");
  /**
   * True while the URL popover is open. The popover's input takes DOM focus
   * away from ProseMirror, which fires the editor's `onBlur`; without this
   * guard the bubble toolbar would unmount itself the instant it opened.
   */
  const linkInputOpenRef = useRef(false);
  linkInputOpenRef.current = linkInputOpen;
  const [bubbleState, setBubbleState] = useState<{
    visible: boolean;
    top: number;
    /** Viewport X of the selection centre; the toolbar is centred on it. */
    center: number;
  }>({ visible: false, top: 0, center: 0 });
  const [toolbarWidth, setToolbarWidth] = useState(0);
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const [slashPinyin, setSlashPinyin] = useState<PinyinModule | null>(null);
  /** Hovered top-level block, anchored to viewport coordinates for the portal. */
  const [blockHandle, setBlockHandle] = useState<{
    pos: number;
    top: number;
    left: number;
  } | null>(null);
  const [blockMenu, setBlockMenu] = useState<{
    pos: number;
    top: number;
    left: number;
  } | null>(null);
  const [blockDropLine, setBlockDropLine] = useState<{
    top: number;
    left: number;
    width: number;
  } | null>(null);
  /** Range of the block being dragged by its handle (before-coordinates). */
  const blockDragRef = useRef<{ from: number; to: number } | null>(null);
  /** Selected image: width bar anchored below it, and the full-screen viewer. */
  const [imageBar, setImageBar] = useState<{
    pos: number;
    top: number;
    left: number;
    width: string | null;
    src: string;
    alt: string;
  } | null>(null);
  const [imageViewer, setImageViewer] = useState<{
    src: string;
    alt: string;
    zoom: number;
  } | null>(null);
  const lightboxRef = useRef<HTMLDivElement | null>(null);
  const [recentSlash, setRecentSlash] = useState<string[]>(loadRecentSlash);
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
  const editorRef = useRef<ReturnType<typeof useEditor>>(null);
  const docPathRef = useRef<string | null>(docPath ?? null);
  docPathRef.current = docPath ?? null;
  const onOpenLocalLinkRef = useRef(onOpenLocalLink);
  onOpenLocalLinkRef.current = onOpenLocalLink;
  const onOpenWikiLinkRef = useRef(onOpenWikiLink);
  onOpenWikiLinkRef.current = onOpenWikiLink;
  const workspaceNotesRef = useRef<WorkspaceNote[]>(
    workspaceNotes ?? EMPTY_WORKSPACE_NOTES,
  );
  workspaceNotesRef.current = workspaceNotes ?? EMPTY_WORKSPACE_NOTES;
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
  const slashMenuRef = useRef<HTMLDivElement | null>(null);
  const wikiMenuRef = useRef<HTMLDivElement | null>(null);
  /** Typewriter centring only follows keyboard-driven caret moves. */
  const lastInputRef = useRef<"keyboard" | "mouse" | null>(null);
  /** Set after a wheel scroll so typing does not yank the view back mid-read. */
  const typewriterPausedRef = useRef(false);

  const slashQueryRef = useRef("");
  const [slashState, setSlashState] = useState<{
    open: boolean;
    query: string;
    /** Anchored from the top when opened below the caret, else null. */
    top: number | null;
    /** Anchored from the bottom when opened above the caret, else null. */
    bottom: number | null;
    left: number;
    maxHeight: number;
    selectedIndex: number;
    /** True once the user has moved through the menu with the arrow keys. */
    navigated: boolean;
    /** Opened from the block handle `+`: Enter runs the highlighted item at once. */
    fromPlus: boolean;
  }>({
    open: false,
    query: "",
    top: 0,
    bottom: null,
    left: 0,
    maxHeight: 440,
    selectedIndex: 0,
    navigated: false,
    fromPlus: false,
  });
  // Read the live query from a ref so the command list can stay memoized on
  // [editor] instead of rebuilding 15 closures on every typed character.
  slashQueryRef.current = slashState.query;

  const [wikiState, setWikiState] = useState<{
    open: boolean;
    query: string;
    /** Document range of the `[[query` trigger being replaced on accept. */
    from: number;
    to: number;
    top: number | null;
    bottom: number | null;
    left: number;
    maxHeight: number;
    selectedIndex: number;
  }>({
    open: false,
    query: "",
    from: 0,
    to: 0,
    top: 0,
    bottom: null,
    left: 0,
    maxHeight: WIKI_MENU_ESTIMATE,
    selectedIndex: 0,
  });

  const filteredWikiNotes = useMemo(() => {
    const notes = workspaceNotes ?? EMPTY_WORKSPACE_NOTES;
    const q = wikiState.query.trim().toLowerCase();
    if (!q) return notes;
    const scored: { note: WorkspaceNote; rank: number }[] = [];
    for (const note of notes) {
      const title = note.title.toLowerCase();
      const file = note.fileName.toLowerCase();
      const rel = note.relPath.toLowerCase();
      let rank: number;
      if (title === q) rank = 0;
      else if (title.startsWith(q)) rank = 1;
      else if (title.includes(q) || file.includes(q)) rank = 2;
      else if (rel.includes(q)) rank = 3;
      else continue;
      scored.push({ note, rank });
    }
    scored.sort(
      (a, b) =>
        a.rank - b.rank ||
        a.note.title.localeCompare(b.note.title, "zh-Hans-CN", {
          numeric: true,
          sensitivity: "base",
        }),
    );
    return scored.map((entry) => entry.note);
  }, [workspaceNotes, wikiState.query]);
  const wikiSelectedIndex =
    filteredWikiNotes.length === 0
      ? 0
      : Math.min(wikiState.selectedIndex, filteredWikiNotes.length - 1);

  const emitMarkdown = (instance: NonNullable<ReturnType<typeof useEditor>>) => {
    const bodyMd = tiptapJsonToMarkdown(instance.getJSON());
    const markdown = combineFrontmatter(frontmatterRef.current, bodyMd);
    lastEmittedRef.current = markdown;
    onChange(markdown);
  };

  /**
   * Defer propagating content to React until ProseMirror finishes its update cycle.
   * Calling setState synchronously from onUpdate makes React flush inside a lifecycle
   * (the `flushSync was called from inside a lifecycle method` warning) and can drop
   * keystrokes such as Enter on slower machines.
   */
  const emitRef = useRef(emitMarkdown);
  emitRef.current = emitMarkdown;
  const flushPendingEmit = () => {
    const instance = editorRef.current;
    if (instance) emitRef.current(instance);
  };

  /**
   * Keep the table context bar in sync with the document. Inserting a table
   * does not necessarily move the selection, so `onSelectionUpdate` alone is
   * not enough. Code-block chrome now lives inside the node view itself.
   */
  const syncBlockContext = (instance: NonNullable<ReturnType<typeof useEditor>>) => {
    setInTable(instance.isActive("table"));
  };

  /** Show the image width bar whenever a whole image node is selected. */
  const syncImageBar = (instance: NonNullable<ReturnType<typeof useEditor>>) => {
    const { selection } = instance.state;
    if (
      !instance.isEditable ||
      !(selection instanceof NodeSelection) ||
      selection.node.type.name !== "image"
    ) {
      setImageBar((prev) => (prev ? null : prev));
      return;
    }
    const node = selection.node;
    try {
      const dom = instance.view.nodeDOM(selection.from);
      const rect = dom instanceof HTMLElement ? dom.getBoundingClientRect() : null;
      // Scrolled out of view: drop the bar instead of leaving it floating.
      if (rect && (rect.bottom < 0 || rect.top > window.innerHeight)) {
        setImageBar(null);
        return;
      }
      const coords = instance.view.coordsAtPos(selection.from);
      const top = Math.min(
        (rect?.bottom ?? coords.bottom) + 8,
        window.innerHeight - 54,
      );
      const left = Math.max(
        12,
        Math.min(rect?.left ?? coords.left, window.innerWidth - 320),
      );
      setImageBar({
        pos: selection.from,
        top,
        left,
        width: (node.attrs.width as string | null) ?? null,
        src: String(node.attrs.src ?? ""),
        alt: String(node.attrs.alt ?? ""),
      });
    } catch {
      setImageBar(null);
    }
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
    const { tr } = instance.state;
    tr.insertText(replacement, matches[active].from, matches[active].to);
    instance.view.dispatch(tr);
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
    const { tr } = instance.state;
    // Walk backwards so earlier ranges stay valid as later text changes.
    for (let i = matches.length - 1; i >= 0; i--) {
      const replacement = regex
        ? expandRegexReplacement(matches[i].groups ?? [], replaceText)
        : replaceText;
      tr.insertText(replacement, matches[i].from, matches[i].to);
    }
    instance.view.dispatch(tr);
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

  /**
   * Open the link URL popover (toolbar button or Ctrl+K). Anchors it at the
   * current selection even when the selection is empty, so Ctrl+K works
   * without a text selection; an existing link's URL is prefilled.
   */
  const openLinkPopover = () => {
    const instance = editorRef.current;
    if (!instance) return;
    const { from, to } = instance.state.selection;
    setLinkUrl(String(instance.getAttributes("link").href ?? ""));
    try {
      const start = instance.view.coordsAtPos(from);
      const end = instance.view.coordsAtPos(to);
      const top = Math.max(
        BUBBLE_TOP_SAFE,
        Math.min(start.top, end.top) - 46,
      );
      const center = (start.left + end.right) / 2;
      setBubbleState({ visible: true, top, center });
    } catch {
      setBubbleState({ visible: true, top: 96, center: 240 });
    }
    setLinkInputOpen(true);
  };

  /** Close the link popover; a bare caret must not leave the toolbar behind. */
  const closeLinkPopover = () => {
    setLinkInputOpen(false);
    const instance = editorRef.current;
    if (instance?.state.selection.empty) {
      setBubbleState((prev) => (prev.visible ? { ...prev, visible: false } : prev));
    }
  };

  /**
   * Alt+↑/↓: swap the current list item (or top-level block) with its
   * neighbour in a single transaction, keeping the caret's offset inside the
   * block. Returns false when the block sits at an edge or is not movable.
   */
  const moveBlockSelection = (view: EditorView, delta: -1 | 1): boolean => {
    const { state } = view;
    const { $from } = state.selection;
    let depth = -1;
    for (let d = $from.depth; d >= 1; d--) {
      const name = $from.node(d).type.name;
      if (name === "listItem" || name === "taskItem") {
        depth = d;
        break;
      }
    }
    if (depth < 0) {
      depth = 1;
      if (!MOVABLE_TOP_LEVEL.has($from.node(depth).type.name)) return false;
    }
    const node = $from.node(depth);
    const parent = $from.node(depth - 1);
    const index = $from.index(depth - 1);
    const prev = index > 0 ? parent.child(index - 1) : null;
    const next = index < parent.childCount - 1 ? parent.child(index + 1) : null;
    const nodeStart = $from.before(depth);
    const plan = planSiblingMove({
      index,
      count: parent.childCount,
      delta,
      nodeStart,
      nodeSize: node.nodeSize,
      offsetInNode: $from.pos - nodeStart,
      prevSize: prev?.nodeSize,
      nextSize: next?.nodeSize,
    });
    if (!plan) return false;
    const { tr } = state;
    // `insertPos`/`caret` are in post-deletion coordinates, which is exactly
    // how later steps of the same transaction read their positions.
    tr.delete(plan.from, plan.to);
    tr.insert(plan.insertPos, node);
    tr.setSelection(TextSelection.near(tr.doc.resolve(plan.caret)));
    view.dispatch(tr.scrollIntoView());
    return true;
  };

  const editor = useEditor({
    extensions: [
      StarterKit.configure({
        heading: { levels: [1, 2, 3, 4, 5, 6] },
        // Callout-aware blockquote replaces the default starter-kit blockquote.
        blockquote: false,
        // Syntax-highlighted code blocks replace the plain starter-kit code block.
        codeBlock: false,
        // Markdown permits headings as the first block of a list item.
        listItem: false,
      }),
      NotevaListItem,
      NotevaCodeBlock.configure({
        lowlight: mdLowlight,
        defaultLanguage: null,
        HTMLAttributes: { class: "noteva-code-block" },
      }),
      CalloutBlockquote,
      FindHighlightExtension,
      ParagraphFocus,
      EmptyLineHint,
      MathInline,
      MathBlock,
      TocBlock,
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
    editable: !readOnly,
    editorProps: {
      attributes: {
        class: "noteva-prose",
        spellcheck: "false",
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
          setImageViewer({
            src,
            alt: img.getAttribute("alt") ?? "",
            zoom: 1,
          });
          return true;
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
          const blocks = domTopLevelBlocks();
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
          if (!(event.ctrlKey || event.metaKey) || event.altKey) return false;
          const target =
            event.target instanceof HTMLElement ? event.target : null;
          const anchor = target?.closest<HTMLAnchorElement>("a[href]");
          if (anchor && view.dom.contains(anchor)) {
            const href = anchor.getAttribute("href") ?? "";
            if (!isRelativeMarkdownLink(href)) return false;
            event.preventDefault();
            event.stopPropagation();
            onOpenLocalLinkRef.current?.(href);
            return true;
          }
          // `[[wiki-link]]` is plain text in the document; resolve the text
          // block under the pointer and check whether the click lands inside
          // one of its `[[target]]` / `[[target|alias]]` spans.
          const posInfo = view.posAtCoords({
            left: event.clientX,
            top: event.clientY,
          });
          if (!posInfo) return false;
          const $pos = view.state.doc.resolve(posInfo.pos);
          let blockDepth = $pos.depth;
          while (blockDepth > 0 && !$pos.node(blockDepth).isTextblock) {
            blockDepth--;
          }
          const block = $pos.node(blockDepth);
          if (!block.isTextblock) return false;
          const offset = posInfo.pos - $pos.start(blockDepth);
          const wiki = findWikiLinkAtOffset(block.textContent, offset);
          if (!wiki) return false;
          event.preventDefault();
          event.stopPropagation();
          onOpenWikiLinkRef.current?.(wiki.target);
          return true;
        },
      },
      handleKeyDown: (view, event) => {
        // Let the IME own Enter/arrow keys while composing; never intercept them.
        if (event.isComposing || event.keyCode === 229) return false;

        // A real keystroke re-enables typewriter centring after a wheel scroll.
        lastInputRef.current = "keyboard";
        typewriterPausedRef.current = false;

        // Any real keystroke means the pointer is no longer choosing a block.
        setBlockHandle(null);

        // Ctrl/Cmd+Shift+V is the explicit plain-text paste escape hatch: flag
        // it so the paste handler inserts the clipboard verbatim even when it
        // looks like Markdown. Any other shortcut path clears the flag first.
        if (event.ctrlKey || event.metaKey) {
          if (event.shiftKey && event.key.toLowerCase() === "v") {
            plainPasteRef.current = true;
            // A paste event should follow immediately; don't let a cancelled
            // paste poison the next ordinary Ctrl+V.
            window.setTimeout(() => {
              plainPasteRef.current = false;
            }, 1000);
          }
        }

        // Document find/replace. Handled before the empty-selection guard so
        // Ctrl+F also works with text selected.
        if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey) {
          const key = event.key.toLowerCase();
          if (key === "f") {
            event.preventDefault();
            openFind(false);
            return true;
          }
          if (key === "h") {
            event.preventDefault();
            openFind(true);
            return true;
          }
        }

        const isMod = event.ctrlKey || event.metaKey;
        const { state } = view;
        const { $from } = state.selection;
        const inCodeBlock = $from.parent.type.name === "codeBlock";
        const parentAbove =
          $from.depth >= 1 ? $from.node($from.depth - 1).type.name : "";
        const inTable =
          $from.parent.type.name === "paragraph" &&
          (parentAbove === "tableCell" || parentAbove === "tableHeader");

        // Typora/Feishu writing shortcuts. Handled before the empty-selection
        // guard so they also apply to a selected phrase; IME composition was
        // filtered at the top. Code blocks ignore marks and headings (nothing
        // there can carry them), and headings are skipped inside table cells.
        if (isMod && !event.altKey) {
          const key = event.key.toLowerCase();
          if (event.shiftKey) {
            if (key === "k") {
              event.preventDefault();
              editorRef.current?.chain().focus().toggleCodeBlock().run();
              return true;
            }
            if (inCodeBlock) return false;
            if (key === "q") {
              event.preventDefault();
              editorRef.current?.chain().focus().toggleBlockquote().run();
              return true;
            }
            if (key === "x") {
              event.preventDefault();
              editorRef.current?.chain().focus().toggleStrike().run();
              return true;
            }
            if (key === "h") {
              event.preventDefault();
              editorRef.current?.chain().focus().toggleHighlight().run();
              return true;
            }
          } else if (/^[0-6]$/.test(event.key) && !inCodeBlock && !inTable) {
            event.preventDefault();
            const level = Number(event.key);
            if (level === 0) {
              editorRef.current?.chain().focus().setParagraph().run();
            } else {
              editorRef.current
                ?.chain()
                .focus()
                .toggleHeading({ level: level as 1 | 2 | 3 | 4 | 5 | 6 })
                .run();
            }
            return true;
          } else if (key === "k" && !inCodeBlock) {
            event.preventDefault();
            openLinkPopover();
            return true;
          }
        }

        // Alt+↑/↓ swaps the current list item or top-level block with its
        // neighbour; the caret keeps its offset and one undo reverts the move.
        if (
          event.altKey &&
          !isMod &&
          !event.shiftKey &&
          (event.key === "ArrowUp" || event.key === "ArrowDown") &&
          !readOnly
        ) {
          if (moveBlockSelection(view, event.key === "ArrowUp" ? -1 : 1)) {
            event.preventDefault();
            return true;
          }
          return false;
        }

        // Tab indents code (two spaces); outside code it keeps its default
        // focus-movement behavior.
        if (
          event.key === "Tab" &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.altKey
        ) {
          if (handleCodeBlockTab(view, event.shiftKey)) {
            event.preventDefault();
            return true;
          }
          return false;
        }

        const { empty } = state.selection;
        if (!empty) return false;

        // Locate the nearest enclosing table so we can insert after the whole table,
        // not after the paragraph inside the cell.
        let tableDepth = -1;
        let quoteDepth = -1;
        for (let d = $from.depth; d >= 0; d--) {
          const name = $from.node(d).type.name;
          if (name === "table" && tableDepth < 0) tableDepth = d;
          if (name === "blockquote" && quoteDepth < 0) quoteDepth = d;
        }

        // Ctrl/Cmd+Enter inside a code block, table or callout always escapes to a paragraph below.
        if (
          isMod &&
          event.key === "Enter" &&
          (inCodeBlock || tableDepth >= 0 || quoteDepth >= 0)
        ) {
          const depth = inCodeBlock
            ? $from.depth
            : tableDepth >= 0
              ? tableDepth
              : quoteDepth;
          if (insertParagraphAfterBlock(view, depth)) {
            event.preventDefault();
            return true;
          }
          return false;
        }

        if (event.key !== "Enter" || event.shiftKey || isMod) return false;

        // Plain Enter inside a code block always inserts a newline so trailing
        // multi-line code can be typed normally. Only on the trailing top-level
        // code block, when the caret sits on a trailing empty line (content
        // ends with "\n" and the caret is at the very end), pressing Enter
        // again exits: drop that empty line and insert a paragraph below.
        // Ctrl/Cmd+Enter (handled above) always escapes immediately.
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
      handlePaste: (_view, event) => {
        const inst = editorRef.current;
        if (!inst || readOnly) return false;

        // 1. Archive pasted screenshot / image to local assets/ folder.
        const files = Array.from(event.clipboardData?.files ?? []);
        const imageFile = files.find((f) => f.type.startsWith("image/"));
        if (imageFile) {
          event.preventDefault();
          void (async () => {
            const b64 = await fileToBase64(imageFile);
            let src: string;
            let mdSrc: string | undefined;
            const targetPath = docPathRef.current;
            if (targetPath) {
              const saved = await ipc.saveImageAssetForPath({
                docPath: targetPath,
                originalName: imageFile.name || "clipboard.png",
                base64Data: b64,
              });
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
            inst
              .chain()
              .focus()
              .insertContent({
                type: "image",
                attrs: { src, alt: imageFile.name || "image", mdSrc: mdSrc ?? null },
              })
              .run();
          })();
          return true;
        }

        // 2. Smart URL paste: wrap selected text as hyperlink.
        const plain = event.clipboardData?.getData("text/plain")?.trim() ?? "";
        const plainPaste = plainPasteRef.current;
        plainPasteRef.current = false;
        const { from, to, $from } = inst.state.selection;
        if (!plainPaste && from !== to && /^https?:\/\/\S+$/i.test(plain)) {
          event.preventDefault();
          inst.chain().focus().setLink({ href: plain }).run();
          return true;
        }

        // 3. Smart Markdown paste: plain-text Markdown from AI chats, READMEs
        // or terminal notes renders as real blocks instead of raw `#` / `**`
        // syntax. Skipped when the clipboard also carries rich HTML (web pages
        // paste natively), when the caret sits inside a code block (edit raw
        // text there), and when the user asked for plain text (Ctrl+Shift+V).
        const clipboardTypes = Array.from(event.clipboardData?.types ?? []);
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
      centerTypewriterCaret(instance);
      setLinkInputOpen(false);

      const { selection } = instance.state;
      if (selection.empty || !instance.isEditable) {
        setBubbleState((prev) =>
          prev.visible ? { ...prev, visible: false } : prev,
        );
        return;
      }
      // A selected image gets its own width bar instead of the text toolbar.
      if (
        selection instanceof NodeSelection &&
        selection.node.type.name === "image"
      ) {
        setBubbleState((prev) =>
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
        setBubbleState({ visible: true, top, center });
      } catch {
        setBubbleState((prev) =>
          prev.visible ? { ...prev, visible: false } : prev,
        );
      }
    },
    onBlur: () => {
      // A lost focus can leave an IME composition flag stuck; recover so typing
      // continues to propagate to autosave.
      if (isComposingRef.current) {
        isComposingRef.current = false;
        queueMicrotask(flushPendingEmit);
      }
      setSlashState((prev) => (prev.open ? { ...prev, open: false } : prev));
      setWikiState((prev) => (prev.open ? { ...prev, open: false } : prev));
      // Focus moved into the link URL input — that popover lives inside the
      // floating toolbar, so keep it mounted while the user types a URL.
      if (linkInputOpenRef.current) return;
      setBubbleState((prev) => (prev.visible ? { ...prev, visible: false } : prev));
    },
    onUpdate: ({ editor: instance }) => {
      syncBlockContext(instance);
      syncImageBar(instance);
      if (isComposingRef.current) return;
      centerTypewriterCaret(instance);
      // Keep find highlights aligned with edits while the find bar is open.
      if (findUiRef.current.open) {
        queueMicrotask(() => {
          const inst = editorRef.current;
          if (inst && findUiRef.current.open) refreshFind(inst, false);
        });
      }
      // Defer to the next microtask so React never flushes inside ProseMirror's update.
      queueMicrotask(() => emitRef.current(instance));

      const { selection } = instance.state;
      const { $from, empty } = selection;
      // Headings open the slash menu too: Feishu-style numbered headings need
      // to apply an ordered list after the line has become a heading.
      const textblock = $from.parent.type.name;
      if (!empty || (textblock !== "paragraph" && textblock !== "heading")) {
        setSlashState((prev) => (prev.open ? { ...prev, open: false } : prev));
        setWikiState((prev) => (prev.open ? { ...prev, open: false } : prev));
        return;
      }

      const textBefore = $from.parent.textBetween(
        0,
        $from.parentOffset,
        undefined,
        "￼",
      );
      // `[[query` opens the wiki-link picker for notes in the open folder.
      const wikiTrigger = matchWikiTrigger(textBefore);
      if (wikiTrigger && workspaceNotesRef.current.length > 0) {
        const coords = instance.view.coordsAtPos($from.pos);
        const caretTop = Math.max(
          WIKI_MENU_MARGIN,
          Math.min(coords.top, window.innerHeight - WIKI_MENU_MARGIN),
        );
        const caretBottom = Math.max(
          WIKI_MENU_MARGIN,
          Math.min(coords.bottom, window.innerHeight - WIKI_MENU_MARGIN),
        );
        const spaceBelow =
          window.innerHeight - WIKI_MENU_MARGIN - (caretBottom + WIKI_MENU_GAP);
        const spaceAbove = caretTop - WIKI_MENU_GAP - WIKI_MENU_MARGIN;
        const openAbove =
          spaceBelow < Math.min(WIKI_MENU_ESTIMATE, WIKI_MENU_MIN_HEIGHT) &&
          spaceAbove > spaceBelow;
        const left = Math.max(
          WIKI_MENU_MARGIN,
          Math.min(
            coords.left,
            window.innerWidth - WIKI_MENU_WIDTH - WIKI_MENU_MARGIN,
          ),
        );
        const query = wikiTrigger.query.toLowerCase();
        setSlashState((prev) => (prev.open ? { ...prev, open: false } : prev));
        setWikiState((prev) => ({
          open: true,
          query,
          from: $from.pos - wikiTrigger.length,
          to: $from.pos,
          top: openAbove ? null : caretBottom + WIKI_MENU_GAP,
          bottom: openAbove
            ? window.innerHeight - caretTop + WIKI_MENU_GAP
            : null,
          left,
          maxHeight: Math.max(
            96,
            Math.min(WIKI_MENU_ESTIMATE, openAbove ? spaceAbove : spaceBelow),
          ),
          selectedIndex:
            prev.open && prev.query === query ? prev.selectedIndex : 0,
        }));
        return;
      }
      setWikiState((prev) => (prev.open ? { ...prev, open: false } : prev));
      // Narrow trigger: `/` + letters/digits/CJK, optional table size token only.
      const match = textBefore.match(SLASH_TRIGGER_RE);
      if (match) {
        const coords = instance.view.coordsAtPos($from.pos);
        // Clamp the caret to the viewport first: programmatic edits (or a
        // scroll container that has not caught up yet) can report it outside
        // the visible window, which would park the menu off-screen.
        const caretTop = Math.max(
          SLASH_MENU_MARGIN,
          Math.min(coords.top, window.innerHeight - SLASH_MENU_MARGIN),
        );
        const caretBottom = Math.max(
          SLASH_MENU_MARGIN,
          Math.min(coords.bottom, window.innerHeight - SLASH_MENU_MARGIN),
        );
        const spaceBelow =
          window.innerHeight - SLASH_MENU_MARGIN - (caretBottom + SLASH_MENU_GAP);
        const spaceAbove = caretTop - SLASH_MENU_GAP - SLASH_MENU_MARGIN;
        // Prefer opening downward, but flip above the caret when the window is
        // too short: the list is taller than most laptop viewports.
        const openAbove =
          spaceBelow < Math.min(SLASH_MENU_ESTIMATE, SLASH_MENU_MIN_HEIGHT) &&
          spaceAbove > spaceBelow;
        const left = Math.max(
          SLASH_MENU_MARGIN,
          Math.min(coords.left, window.innerWidth - SLASH_MENU_WIDTH - SLASH_MENU_MARGIN),
        );
        setSlashState({
          open: true,
          query: match[1].toLowerCase(),
          top: openAbove ? null : caretBottom + SLASH_MENU_GAP,
          bottom: openAbove ? window.innerHeight - caretTop + SLASH_MENU_GAP : null,
          left,
          // The menu scrolls inside whatever room its chosen side offers.
          maxHeight: Math.max(
            96,
            Math.min(SLASH_MENU_ESTIMATE, openAbove ? spaceAbove : spaceBelow),
          ),
          selectedIndex: 0,
          navigated: false,
          fromPlus: false,
        });
      } else {
        setSlashState((prev) => (prev.open ? { ...prev, open: false } : prev));
      }
    },
  });

  editorRef.current = editor;

  // Paragraph focus lives in plugin state, so toggling it never rebuilds the
  // editor (selection, scroll and undo history all survive).
  useEffect(() => {
    if (!editor) return;
    editor.commands.setParagraphFocus(paragraphFocus);
  }, [editor, paragraphFocus]);

  // Dismiss the block menu like any other overlay.
  useEffect(() => {
    if (!blockMenu) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target instanceof HTMLElement ? e.target : null;
      if (target?.closest(".block-menu, .block-handle")) return;
      setBlockMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setBlockMenu(null);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [blockMenu]);

  // Editing aids disappear entirely in immersive focus or read-only.
  useEffect(() => {
    if (!immersiveFocus && !readOnly) return;
    setBlockHandle(null);
    setBlockMenu(null);
  }, [immersiveFocus, readOnly]);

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
    const onScroll = () => {
      if (!restoringScrollRef.current) {
        onScrollTopChangeRef.current?.(wrap.scrollTop);
      }
      setBlockHandle(null);
      setBubbleState((prev) => (prev.visible ? { ...prev, visible: false } : prev));
      setImageBar((prev) => (prev ? null : prev));
    };
    const onWheel = () => {
      typewriterPausedRef.current = true;
    };
    wrap.addEventListener("scroll", onScroll, { passive: true });
    wrap.addEventListener("wheel", onWheel, { passive: true });
    return () => {
      wrap.removeEventListener("scroll", onScroll);
      wrap.removeEventListener("wheel", onWheel);
    };
  }, [editor]);

  // Measure the floating toolbar's real width so narrow windows clamp it inside
  // the viewport instead of relying on a fixed guess.
  useEffect(() => {
    const el = toolbarRef.current;
    if (!bubbleState.visible || !el) return;
    const measure = () => {
      const width = el.offsetWidth;
      if (width > 0) setToolbarWidth(width);
    };
    measure();
    const observer =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    observer?.observe(el);
    return () => observer?.disconnect();
  }, [bubbleState.visible, linkInputOpen]);

  // The pinyin table loads lazily the first time the slash menu opens.
  useEffect(() => {
    if (!slashState.open || slashPinyin) return;
    let cancelled = false;
    loadSlashPinyin()
      .then((mod) => {
        if (!cancelled) setSlashPinyin(mod);
      })
      .catch(() => {
        // Without the table the menu falls back to literal matching.
      });
    return () => {
      cancelled = true;
    };
  }, [slashState.open, slashPinyin]);

  // Clicking anywhere outside the slash menu dismisses it.
  useEffect(() => {
    if (!slashState.open) return;
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest(".slash-menu")) return;
      setSlashState((prev) => (prev.open ? { ...prev, open: false } : prev));
    };
    window.addEventListener("mousedown", onMouseDown, true);
    return () => window.removeEventListener("mousedown", onMouseDown, true);
  }, [slashState.open]);

  // Lightbox: wheel zooms without scrolling the page, Esc closes, +/- zoom.
  useEffect(() => {
    if (!imageViewer) return;
    const el = lightboxRef.current;
    const bump = (delta: number) => {
      setImageViewer((prev) =>
        prev
          ? {
              ...prev,
              zoom: Math.min(
                4,
                Math.max(0.4, Math.round((prev.zoom + delta) * 100) / 100),
              ),
            }
          : prev,
      );
    };
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      bump(e.deltaY < 0 ? 0.1 : -0.1);
    };
    el?.addEventListener("wheel", onWheel, { passive: false });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setImageViewer(null);
      } else if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        bump(0.2);
      } else if (e.key === "-") {
        e.preventDefault();
        bump(-0.2);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      el?.removeEventListener("wheel", onWheel);
      window.removeEventListener("keydown", onKey, true);
    };
    // Re-attach only when the viewer opens/closes or the image changes; the
    // zoom button handlers already use functional updates.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [imageViewer?.src]);

  // A block handle belongs to text that was just edited; drop it on any update.
  useEffect(() => {
    if (!editor) return;
    const hide = () => setBlockHandle(null);
    editor.on("update", hide);
    return () => {
      editor.off("update", hide);
    };
  }, [editor]);

  // Dev-only hook so automated browser E2E can drive the rich-text engine deterministically.
  useEffect(() => {
    const w = window as unknown as { __notevaEditor?: unknown };
    if (!import.meta.env.DEV || !editor || !exposeDevHook) return;
    w.__notevaEditor = editor;
    return () => {
      if (import.meta.env.DEV && w.__notevaEditor === editor) {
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
    setSlashState((prev) => (prev.open ? { ...prev, open: false } : prev));
    // A new document starts with a clean find state and no stale highlights.
    setFindOpen(false);
    setFindReplaceOpen(false);
    setFindQuery("");
    setFindTotal(0);
    setFindIndex(0);
    const clearFindTr = editor.state.tr;
    clearFindTr.setMeta(findHighlightKey, { matches: [], activeIndex: 0 });
    editor.view.dispatch(clearFindTr);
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
    const label = jumpToHeadingText.text.trim();
    const matches = Array.from(
      scrollWrapRef.current.querySelectorAll("h1, h2, h3, h4, h5, h6"),
    ).filter((el) => el.textContent?.trim() === label);
    const target = matches[jumpToHeadingText.occurrence];
    if (target) {
      target.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, [jumpToHeadingText]);

  /**
   * Apply a GFM column alignment to every cell in the current table column.
   * GFM stores alignment per column (delimiter row), so aligning a single cell
   * would otherwise be lost on save.
   */
  const setColumnAlign = (align: "left" | "center" | "right") => {
    if (!editor) return;
    const tr = alignTableColumnTransaction(editor.state, align);
    if (tr) {
      editor.view.dispatch(tr);
      editor.view.focus();
    }
  };

  const markSlashUsed = (id: string) => {
    setRecentSlash((prev) => {
      const next = [id, ...prev.filter((x) => x !== id)].slice(0, 5);
      try {
        localStorage.setItem(RECENT_SLASH_KEY, JSON.stringify(next));
      } catch {
        // localStorage may be unavailable; recency stays in-memory.
      }
      return next;
    });
  };

  const runSlashCommand = (cmd: SlashCommandItem) => {
    markSlashUsed(cmd.id);
    cmd.run();
  };

  const slashCommands = useMemo<SlashCommandItem[]>(() => {
    if (!editor) return [];
    const deleteTrigger = () => {
      const { $from } = editor.state.selection;
      const textBefore = $from.parent.textBetween(
        0,
        $from.parentOffset,
        undefined,
        "￼",
      );
      const match = textBefore.match(/\/([a-zA-Z0-9一-龥\s×*]*)$/);
      if (match) {
        const from = $from.pos - match[0].length;
        editor.chain().focus().deleteRange({ from, to: $from.pos }).run();
      } else if (textBefore.endsWith("/")) {
        editor
          .chain()
          .focus()
          .deleteRange({ from: $from.pos - 1, to: $from.pos })
          .run();
      }
    };
    const wrap = (action: () => void) => () => {
      deleteTrigger();
      action();
      setSlashState((prev) => ({ ...prev, open: false }));
    };

    return [
      {
        id: "h1",
        label: "一级标题",
        hint: "H1",
        keywords: "h1 heading title 标题 一级",
        icon: Heading1,
        run: wrap(() => editor.chain().focus().toggleHeading({ level: 1 }).run()),
      },
      {
        id: "h2",
        label: "二级标题",
        hint: "H2",
        keywords: "h2 heading title 标题 二级",
        icon: Heading2,
        run: wrap(() => editor.chain().focus().toggleHeading({ level: 2 }).run()),
      },
      {
        id: "h3",
        label: "三级标题",
        hint: "H3",
        keywords: "h3 heading title 标题 三级",
        icon: Heading3,
        run: wrap(() => editor.chain().focus().toggleHeading({ level: 3 }).run()),
      },
      {
        id: "table",
        label: "可视化表格",
        hint: "Table",
        keywords: "table grid sheet 表格 行列",
        icon: TableIcon,
        run: wrap(() => {
          const size = parseTableSize(slashQueryRef.current);
          editor
            .chain()
            .focus()
            .insertTable({
              rows: size.rows,
              cols: size.cols,
              withHeaderRow: true,
            })
            .run();
        }),
      },
      {
        id: "bullet",
        label: "无序列表",
        hint: "List",
        keywords: "ul bullet list 列表 无序",
        icon: List,
        run: wrap(() => editor.chain().focus().toggleBulletList().run()),
      },
      {
        id: "ordered",
        label: "有序列表",
        hint: "1. 2.",
        keywords: "ol ordered number list 有序 编号",
        icon: ListOrdered,
        run: wrap(() => editor.chain().focus().toggleOrderedList().run()),
      },
      {
        id: "todo",
        label: "待办清单",
        hint: "Todo",
        keywords: "todo task check 待办 清单",
        icon: CheckSquare,
        run: wrap(() => editor.chain().focus().toggleTaskList().run()),
      },
      {
        id: "quote",
        label: "引用块",
        hint: "Quote",
        keywords: "quote blockquote 引用",
        icon: Quote,
        run: wrap(() => editor.chain().focus().toggleBlockquote().run()),
      },
      {
        id: "callout-info",
        label: "提示块",
        hint: "Info",
        keywords: "callout info note 提示 信息 高亮块",
        icon: Info,
        run: wrap(() => editor.chain().focus().setCallout("info").run()),
      },
      {
        id: "callout-tip",
        label: "想法块",
        hint: "Tip",
        keywords: "callout tip hint 想法 技巧 高亮块",
        icon: Lightbulb,
        run: wrap(() => editor.chain().focus().setCallout("tip").run()),
      },
      {
        id: "callout-success",
        label: "成功块",
        hint: "Success",
        keywords: "callout success check done 成功 完成 高亮块",
        icon: CheckCircle2,
        run: wrap(() => editor.chain().focus().setCallout("success").run()),
      },
      {
        id: "callout-warning",
        label: "注意块",
        hint: "Warning",
        keywords: "callout warning caution attention 注意 警告 高亮块",
        icon: AlertTriangle,
        run: wrap(() => editor.chain().focus().setCallout("warning").run()),
      },
      {
        id: "callout-danger",
        label: "危险块",
        hint: "Danger",
        keywords: "callout danger error bug 危险 错误 高亮块",
        icon: OctagonAlert,
        run: wrap(() => editor.chain().focus().setCallout("danger").run()),
      },
      {
        id: "code",
        label: "代码块",
        hint: "Code",
        keywords: "code block sql py 代码",
        icon: Code2,
        run: wrap(() => editor.chain().focus().toggleCodeBlock().run()),
      },
      {
        id: "divider",
        label: "分割线",
        hint: "HR",
        keywords: "hr divider line 分割线",
        icon: Minus,
        run: wrap(() => editor.chain().focus().setHorizontalRule().run()),
      },
      {
        id: "math",
        label: "数学公式",
        hint: "LaTeX",
        keywords: "math latex formula equation 公式 数学 方程",
        icon: Sigma,
        run: wrap(() =>
          editor
            .chain()
            .focus()
            .insertContent({ type: "mathBlock", attrs: { latex: "" } })
            .run(),
        ),
      },
      {
        id: "mermaid",
        label: "Mermaid 图表",
        hint: "Diagram",
        keywords: "mermaid diagram flowchart chart 图表 流程图 时序图 甘特图",
        icon: Workflow,
        run: wrap(() =>
          editor
            .chain()
            .focus()
            .insertContent({
              type: "codeBlock",
              attrs: { language: "mermaid" },
              content: [
                {
                  type: "text",
                  text: "graph TD\n  A[开始] --> B[结束]",
                },
              ],
            })
            .run(),
        ),
      },
      {
        id: "toc",
        label: "目录 [TOC]",
        hint: "TOC",
        keywords: "toc outline catalog contents 目录 大纲",
        icon: ListTree,
        run: wrap(() =>
          editor
            .chain()
            .focus()
            .insertContent({ type: "toc" })
            .run(),
        ),
      },
    ];
  }, [editor]);

  const filteredCommands = useMemo(() => {
    const query = slashState.query.trim().toLowerCase();
    const hasSizeToken = TABLE_SIZE_RE.test(query);
    // `/table 4x5` carries a size token; strip it before fuzzy matching so the
    // table command still matches, and surface it exclusively when a bare size is typed.
    const textQuery = query.replace(TABLE_SIZE_RE, "").trim();

    let base = slashCommands;
    if (hasSizeToken) {
      base = slashCommands.filter((cmd) => cmd.id === "table");
    }
    if (textQuery) {
      base = base
        .map((cmd, index) => ({
          cmd,
          index,
          score: slashMatchScore(cmd.label, cmd.keywords, textQuery, slashPinyin),
        }))
        .filter((entry) => entry.score >= 0)
        .sort((a, b) => a.score - b.score || a.index - b.index)
        .map((entry) => entry.cmd);
    }

    if (query) return base;

    // Empty query: surface recently used blocks first, keep menu order otherwise.
    const rank = new Map(recentSlash.map((id, idx) => [id, idx]));
    return [...base].sort((a, b) => {
      const ra = rank.get(a.id);
      const rb = rank.get(b.id);
      if (ra === undefined && rb === undefined) return 0;
      if (ra === undefined) return 1;
      if (rb === undefined) return -1;
      return ra - rb;
    });
  }, [slashCommands, slashState.query, recentSlash, slashPinyin]);

  // The table command's hint reflects the `/table 4x5` size typed in the query.
  const tableSizeHint = useMemo(() => {
    const size = parseTableSize(slashState.query);
    return `${size.rows}×${size.cols}`;
  }, [slashState.query]);

  useEffect(() => {
    if (!slashState.open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setSlashState((prev) => ({ ...prev, open: false }));
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        setSlashState((prev) => ({
          ...prev,
          navigated: true,
          selectedIndex:
            filteredCommands.length > 0
              ? (prev.selectedIndex + 1) % filteredCommands.length
              : 0,
        }));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setSlashState((prev) => ({
          ...prev,
          navigated: true,
          selectedIndex:
            filteredCommands.length > 0
              ? (prev.selectedIndex - 1 + filteredCommands.length) %
                filteredCommands.length
              : 0,
        }));
      } else if (e.key === "Enter") {
        // Pressing Enter right after “/” creates a normal new line, unless the user
        // has explicitly moved through the menu with the arrow keys, typed a query,
        // or opened the menu from the block handle `+`.
        const query = slashState.query.trim();
        const wantsCommand =
          query.length > 0 || slashState.navigated || slashState.fromPlus;
        if (!wantsCommand || filteredCommands.length === 0) {
          const inst = editorRef.current;
          if (inst) {
            const { $from } = inst.state.selection;
            const textBefore = $from.parent.textBetween(
              0,
              $from.parentOffset,
              undefined,
              "￼",
            );
            const trigger = textBefore.match(/\/([a-zA-Z0-9一-龥\s×*]*)$/);
            if (trigger) {
              const from = $from.pos - trigger[0].length;
              inst.chain().focus().deleteRange({ from, to: $from.pos }).run();
            }
          }
          setSlashState((prev) => ({ ...prev, open: false }));
          return; // let ProseMirror split the paragraph
        }
        e.preventDefault();
        const cmd = filteredCommands[slashState.selectedIndex];
        if (cmd) runSlashCommand(cmd);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slashState.open, slashState.selectedIndex, slashState.query, slashState.fromPlus, filteredCommands]);

  // Clicking anywhere outside the wiki menu dismisses it.
  useEffect(() => {
    if (!wikiState.open) return;
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest(".wiki-menu")) return;
      setWikiState((prev) => (prev.open ? { ...prev, open: false } : prev));
    };
    window.addEventListener("mousedown", onMouseDown, true);
    return () => window.removeEventListener("mousedown", onMouseDown, true);
  }, [wikiState.open]);

  // Replace the live `[[query` trigger at the caret with `[[note title]]`.
  const acceptWikiNote = (note: WorkspaceNote) => {
    const inst = editorRef.current;
    if (!inst) return;
    const { state, view } = inst;
    const { $from } = state.selection;
    const blockName = $from.parent.type.name;
    const editableBlock =
      blockName === "paragraph" || blockName === "heading";
    const textBefore = editableBlock
      ? $from.parent.textBetween(0, $from.parentOffset, undefined, "￼")
      : "";
    const trigger = editableBlock ? matchWikiTrigger(textBefore) : null;
    const from = trigger ? $from.pos - trigger.length : wikiState.from;
    const to = trigger ? $from.pos : wikiState.to;
    if (from < 0 || to < from || to > state.doc.content.size) {
      setWikiState((prev) => ({ ...prev, open: false }));
      return;
    }
    const insert = formatWikiLink(note);
    const tr = state.tr.insertText(insert, from, to);
    tr.setSelection(
      TextSelection.create(
        tr.doc,
        Math.min(from + insert.length, tr.doc.content.size),
      ),
    );
    view.dispatch(tr.scrollIntoView());
    inst.commands.focus();
    setWikiState((prev) => ({ ...prev, open: false }));
  };

  useEffect(() => {
    if (!wikiState.open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setWikiState((prev) => ({ ...prev, open: false }));
        return;
      }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        if (filteredWikiNotes.length === 0) return;
        e.preventDefault();
        e.stopPropagation();
        const delta = e.key === "ArrowDown" ? 1 : -1;
        setWikiState((prev) => {
          const current =
            filteredWikiNotes.length === 0
              ? 0
              : Math.min(prev.selectedIndex, filteredWikiNotes.length - 1);
          return {
            ...prev,
            selectedIndex:
              (current + delta + filteredWikiNotes.length) %
              filteredWikiNotes.length,
          };
        });
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        const note = filteredWikiNotes[wikiSelectedIndex];
        if (!note) return;
        e.preventDefault();
        e.stopPropagation();
        acceptWikiNote(note);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    wikiState.open,
    wikiState.selectedIndex,
    wikiState.from,
    wikiState.to,
    filteredWikiNotes,
    wikiSelectedIndex,
  ]);

  // Keep the keyboard-selected wiki note visible inside its scroll box.
  useEffect(() => {
    if (!wikiState.open) return;
    wikiMenuRef.current
      ?.querySelector<HTMLElement>(".wiki-menu-item.selected")
      ?.scrollIntoView({ block: "nearest" });
  }, [wikiState.open, wikiSelectedIndex]);

  // Keep the keyboard-selected command visible inside the scrollable menu.
  useEffect(() => {
    if (!slashState.open) return;
    slashMenuRef.current
      ?.querySelector<HTMLElement>(".slash-menu-item.selected")
      ?.scrollIntoView({ block: "nearest" });
  }, [slashState.open, slashState.selectedIndex]);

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
    if (!ipc.isDesktopRuntime) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) {
        return;
      }
      const key = event.key.toLowerCase();
      if (key !== "f" && key !== "h") return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target?.closest(".cm-editor")) return;
      const insideFindBar = Boolean(target?.closest(".editor-find-bar"));
      if (!insideFindBar && target) {
        const tag = target.tagName.toLowerCase();
        if (
          tag === "input" ||
          tag === "textarea" ||
          tag === "select" ||
          target.isContentEditable
        ) {
          return;
        }
      }
      event.preventDefault();
      event.stopPropagation();
      openFindRef.current(key === "h");
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  const handleFrontmatterChange = (nextFm: string) => {
    setFrontmatter(nextFm);
    frontmatterRef.current = nextFm;
    if (editor) {
      const bodyMd = tiptapJsonToMarkdown(editor.getJSON());
      const markdown = combineFrontmatter(nextFm, bodyMd);
      lastEmittedRef.current = markdown;
      onChange(markdown);
    }
  };

  const applyLink = () => {
    const instance = editorRef.current;
    if (!instance) return;
    const trimmed = linkUrl.trim();
    const { selection } = instance.state;
    if (!trimmed) {
      if (instance.isActive("link")) {
        instance.chain().focus().extendMarkRange("link").unsetLink().run();
      }
      closeLinkPopover();
      return;
    }
    const href = normalizeLinkUrl(trimmed);
    if (selection.empty && !instance.isActive("link")) {
      // Ctrl+K with a bare caret: insert the address itself as linked text.
      instance
        .chain()
        .focus()
        .insertContent({
          type: "text",
          text: trimmed,
          marks: [{ type: "link", attrs: { href } }],
        })
        .run();
    } else {
      instance.chain().focus().extendMarkRange("link").setLink({ href }).run();
    }
    closeLinkPopover();
    setLinkUrl("");
  };

  /* ---- Block handles: hover a block to insert below, convert, copy, delete
     or drag it. Everything renders through portals, so ProseMirror never has
     its DOM moved out from under React (see CLAUDE.md invariant 8). ---- */

  const domTopLevelBlocks = () => {
    const instance = editorRef.current;
    if (!instance) return [];
    const blocks: Array<{ el: HTMLElement; pos: number; nodeSize: number }> = [];
    // Map each top-level node to its own DOM node instead of trusting the
    // child index of view.dom (decorations/gap cursors can skew that list).
    instance.state.doc.forEach((node, offset) => {
      const dom = instance.view.nodeDOM(offset);
      if (dom instanceof HTMLElement) {
        blocks.push({ el: dom, pos: offset, nodeSize: node.nodeSize });
      }
    });
    return blocks;
  };

  const blockAtPoint = (clientX: number, clientY: number) => {
    const instance = editorRef.current;
    if (!instance) return null;
    const hit = document.elementFromPoint(clientX, clientY) as HTMLElement | null;
    if (!hit || !instance.view.dom.contains(hit)) return null;
    let el: HTMLElement | null = hit;
    while (el && el.parentElement !== instance.view.dom) el = el.parentElement;
    if (!el) return null;
    return domTopLevelBlocks().find((block) => block.el === el) ?? null;
  };

  /**
   * Horizontal hover band left of / across the sheet: lets the pointer travel
   * through the left gutter to the portal handle without dropping it.
   */
  const blockFromBridge = (clientX: number, clientY: number) => {
    const instance = editorRef.current;
    if (!instance) return null;
    const sheet = instance.view.dom.closest(".md-editor-sheet") ?? instance.view.dom;
    const sheetRect = sheet.getBoundingClientRect();
    if (clientX < sheetRect.left - 56 || clientX > sheetRect.right) return null;
    for (const block of domTopLevelBlocks()) {
      const rect = block.el.getBoundingClientRect();
      if (clientY >= rect.top && clientY <= rect.bottom) return block;
    }
    return null;
  };

  const handleBlockMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (readOnly || immersiveFocus || blockMenu) return;
    const instance = editorRef.current;
    if (!instance) return;
    const doc = instance.state.doc;
    // A pristine document with a single empty paragraph shows no handle.
    if (
      doc.childCount === 1 &&
      doc.firstChild?.type.name === "paragraph" &&
      doc.firstChild.content.size === 0
    ) {
      setBlockHandle((prev) => (prev ? null : prev));
      return;
    }
    const block =
      blockAtPoint(e.clientX, e.clientY) ??
      blockFromBridge(e.clientX, e.clientY);
    if (!block) {
      setBlockHandle((prev) => (prev ? null : prev));
      return;
    }
    const rect = block.el.getBoundingClientRect();
    const next = {
      pos: block.pos,
      top: Math.max(4, firstLineCenter(block.el) - BLOCK_HANDLE_HALF),
      left: Math.max(6, rect.left - 42),
    };
    setBlockHandle((prev) =>
      prev &&
      prev.pos === next.pos &&
      Math.abs(prev.top - next.top) < 1 &&
      Math.abs(prev.left - next.left) < 1
        ? prev
        : next,
    );
  };

  /** Keep the handle while the pointer moves into the portal; hide otherwise. */
  const handleBlockHandleLeave = (e: React.MouseEvent<HTMLDivElement>) => {
    if (blockMenu) return;
    const related = e.relatedTarget instanceof Element ? e.relatedTarget : null;
    if (related?.closest(".md-editor-scroll, .block-menu")) return;
    setBlockHandle(null);
  };

  /** Leaving the scroll container into the handle/menu portals keeps it alive. */
  const handleScrollMouseLeave = (e: React.MouseEvent<HTMLDivElement>) => {
    const related = e.relatedTarget instanceof Element ? e.relatedTarget : null;
    if (related?.closest(".block-handle, .block-menu")) return;
    setBlockHandle(null);
  };

  /**
   * Blank canvas click: focus the editor at the document end (appending a
   * paragraph after non-text blocks). Clicks on controls or inside the prose
   * keep their own behavior.
   */
  const handleScrollMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (readOnly || e.button !== 0) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const target = e.target instanceof HTMLElement ? e.target : null;
    if (!target) return;
    if (
      target.closest(
        ".noteva-prose, .frontmatter-card, .editor-find-bar, .table-context-bar, button, a, input, textarea, select",
      )
    ) {
      return;
    }
    e.preventDefault();
    focusDocEnd();
  };

  const openBlockMenu = () => {
    const anchor = blockHandle;
    if (!anchor) return;
    setBlockMenu({
      pos: anchor.pos,
      top: Math.max(8, Math.min(anchor.top, window.innerHeight - 420)),
      left: Math.max(
        8,
        Math.min(anchor.left + 50, window.innerWidth - 200),
      ),
    });
  };

  const insertParagraphBelow = () => {
    const instance = editorRef.current;
    const target = blockMenu ?? blockHandle;
    if (!instance || !target) return;
    const node = instance.state.doc.nodeAt(target.pos);
    if (!node) return;
    const pos = target.pos + node.nodeSize;
    const { tr } = instance.state;
    tr.insert(pos, instance.state.schema.nodes.paragraph.create());
    tr.setSelection(TextSelection.near(tr.doc.resolve(pos + 1)));
    instance.view.dispatch(tr.scrollIntoView());
    instance.commands.focus(pos + 1);
    setBlockMenu(null);
    setBlockHandle(null);
  };

  /**
   * Block handle `+`: open the slash insert menu right away — reuse the
   * current block when it is already an empty paragraph, otherwise insert a
   * fresh paragraph below first.
   */
  const handlePlusClick = () => {
    const instance = editorRef.current;
    const target = blockHandle;
    if (!instance || !target || readOnly) return;
    const doc = instance.state.doc;
    const node = doc.nodeAt(target.pos);
    if (!node) return;
    const paragraph = instance.state.schema.nodes.paragraph;
    const isEmptyParagraph =
      node.type.name === "paragraph" && node.content.size === 0;
    const { tr } = instance.state;
    let slashPos: number;
    if (isEmptyParagraph) {
      slashPos = target.pos + 1;
    } else {
      const insertPos = target.pos + node.nodeSize;
      tr.insert(insertPos, paragraph.create());
      slashPos = insertPos + 1;
    }
    tr.insertText("/", slashPos);
    tr.setSelection(TextSelection.create(tr.doc, slashPos + 1));
    instance.view.dispatch(tr.scrollIntoView());
    instance.commands.focus();
    // Opened from `+`: Enter should run the highlighted item immediately.
    setSlashState((prev) => ({
      ...prev,
      open: true,
      query: "",
      selectedIndex: 0,
      navigated: false,
      fromPlus: true,
    }));
    setBlockHandle(null);
  };

  const convertBlock = (kind: string) => {
    const instance = editorRef.current;
    const target = blockMenu;
    if (!instance || !target) return;
    const doc = instance.state.doc;
    const node = doc.nodeAt(target.pos);
    if (!node) return;
    const { schema } = instance.state;

    if (!node.isTextblock) {
      // Tables, images, dividers… can only become plain text blocks; reuse the
      // node's text so nothing visible is lost.
      const text = node.textContent;
      const textNode = text ? schema.text(text) : null;
      let replacement: typeof node | null = null;
      if (
        kind === "paragraph" ||
        kind === "h1" ||
        kind === "h2" ||
        kind === "h3"
      ) {
        const type =
          kind === "paragraph" ? schema.nodes.paragraph : schema.nodes.heading;
        const attrs =
          kind === "paragraph" ? undefined : { level: Number(kind[1]) };
        replacement = type.create(attrs, textNode);
      } else if (kind === "quote") {
        replacement = schema.nodes.blockquote.create(
          null,
          schema.nodes.paragraph.create(null, textNode),
        );
      } else if (kind === "code") {
        replacement = schema.nodes.codeBlock.create(null, textNode);
      } else if (kind.startsWith("callout-")) {
        const callout = kind.slice("callout-".length) as CalloutType;
        replacement = schema.nodes.blockquote.create(
          { callout, calloutCollapsed: false },
          schema.nodes.paragraph.create(null, textNode),
        );
      }
      if (replacement) {
        const tr = instance.state.tr.replaceWith(
          target.pos,
          target.pos + node.nodeSize,
          replacement,
        );
        tr.setSelection(TextSelection.near(tr.doc.resolve(target.pos + 1)));
        instance.view.dispatch(tr.scrollIntoView());
      }
      setBlockMenu(null);
      setBlockHandle(null);
      return;
    }

    // Textblocks (paragraphs/headings) cannot be a NodeSelection; place a text
    // selection inside the block so list/heading/quote commands apply.
    instance.view.dispatch(
      instance.state.tr.setSelection(
        TextSelection.near(doc.resolve(target.pos + 1)),
      ),
    );
    const chain = instance.chain().focus();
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
      case "ordered":
        chain.toggleOrderedList().run();
        break;
      case "task":
        chain.toggleTaskList().run();
        break;
      case "quote":
        chain.toggleBlockquote().run();
        break;
      case "code":
        chain.toggleCodeBlock().run();
        break;
      case "callout-info":
      case "callout-tip":
      case "callout-success":
      case "callout-warning":
      case "callout-danger": {
        const callout = kind.slice("callout-".length) as CalloutType;
        chain.setCallout(callout).run();
        break;
      }
      default:
        break;
    }
    setBlockMenu(null);
    setBlockHandle(null);
  };

  /** Duplicate the menu's block right below itself in one undoable transaction. */
  const duplicateBlock = () => {
    const instance = editorRef.current;
    const target = blockMenu;
    if (!instance || !target) return;
    const node = instance.state.doc.nodeAt(target.pos);
    if (!node) return;
    const insertPos = target.pos + node.nodeSize;
    const { tr } = instance.state;
    tr.insert(insertPos, node);
    tr.setSelection(TextSelection.near(tr.doc.resolve(insertPos + 1)));
    instance.view.dispatch(tr.scrollIntoView());
    setBlockMenu(null);
    setBlockHandle(null);
  };

  /** Move the menu's block one sibling up or down in a single transaction. */
  const moveBlockByMenu = (delta: -1 | 1) => {
    const instance = editorRef.current;
    const target = blockMenu;
    if (!instance || !target) return;
    const doc = instance.state.doc;
    const node = doc.nodeAt(target.pos);
    if (!node) return;
    let index = -1;
    doc.forEach((_child, offset, i) => {
      if (offset === target.pos) index = i;
    });
    if (index < 0) return;
    const prev = index > 0 ? doc.child(index - 1) : null;
    const next = index < doc.childCount - 1 ? doc.child(index + 1) : null;
    const plan = planSiblingMove({
      index,
      count: doc.childCount,
      delta,
      nodeStart: target.pos,
      nodeSize: node.nodeSize,
      offsetInNode: 1,
      prevSize: prev?.nodeSize,
      nextSize: next?.nodeSize,
    });
    if (!plan) return;
    const { tr } = instance.state;
    tr.delete(plan.from, plan.to);
    tr.insert(plan.insertPos, node);
    tr.setSelection(TextSelection.near(tr.doc.resolve(plan.caret)));
    instance.view.dispatch(tr.scrollIntoView());
    setBlockMenu(null);
    setBlockHandle(null);
  };

  /** Insert a table or divider at the menu's block (replacing an empty paragraph). */
  const insertBlockFromMenu = (kind: "table" | "divider") => {
    const instance = editorRef.current;
    const target = blockMenu;
    if (!instance || !target) return;
    const doc = instance.state.doc;
    const node = doc.nodeAt(target.pos);
    if (!node) return;
    const isEmptyParagraph =
      node.type.name === "paragraph" && node.content.size === 0;
    const { tr } = instance.state;
    if (isEmptyParagraph) {
      tr.setSelection(TextSelection.create(doc, target.pos + 1));
    } else {
      const insertPos = target.pos + node.nodeSize;
      tr.insert(insertPos, instance.state.schema.nodes.paragraph.create());
      tr.setSelection(TextSelection.create(tr.doc, insertPos + 1));
    }
    instance.view.dispatch(tr);
    const chain = instance.chain().focus();
    if (kind === "table") {
      chain.insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run();
    } else {
      chain.setHorizontalRule().run();
    }
    setBlockMenu(null);
    setBlockHandle(null);
  };

  const copyBlockMarkdown = async () => {
    const instance = editorRef.current;
    const target = blockMenu;
    if (!instance || !target) return;
    const node = instance.state.doc.nodeAt(target.pos);
    if (!node) return;
    const md = tiptapJsonToMarkdown({
      type: "doc",
      content: [node.toJSON()],
    });
    try {
      await navigator.clipboard.writeText(md);
    } catch {
      // Clipboard permission denied: leave the document untouched.
    }
    setBlockMenu(null);
    setBlockHandle(null);
  };

  const deleteBlock = () => {
    const instance = editorRef.current;
    const target = blockMenu;
    if (!instance || !target) return;
    const node = instance.state.doc.nodeAt(target.pos);
    if (!node) return;
    const { tr } = instance.state;
    tr.delete(target.pos, target.pos + node.nodeSize);
    if (tr.doc.childCount === 0) {
      tr.insert(0, instance.state.schema.nodes.paragraph.create());
    }
    instance.view.dispatch(tr);
    instance.commands.focus();
    setBlockMenu(null);
    setBlockHandle(null);
  };

  const startBlockDrag = (e: React.DragEvent<HTMLButtonElement>) => {
    const instance = editorRef.current;
    const target = blockHandle ?? blockMenu;
    if (!instance || !target) return;
    const node = instance.state.doc.nodeAt(target.pos);
    if (!node) return;
    blockDragRef.current = {
      from: target.pos,
      to: target.pos + node.nodeSize,
    };
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", String(target.pos));
  };

  const dragBoundaryAt = (clientY: number) => {
    const blocks = domTopLevelBlocks();
    if (blocks.length === 0) return null;
    for (const block of blocks) {
      const rect = block.el.getBoundingClientRect();
      if (clientY < rect.top + rect.height / 2) {
        return {
          pos: block.pos,
          top: rect.top,
          left: rect.left,
          width: rect.width,
        };
      }
    }
    const last = blocks[blocks.length - 1];
    const rect = last.el.getBoundingClientRect();
    return {
      pos: last.pos + last.nodeSize,
      top: rect.bottom,
      left: rect.left,
      width: rect.width,
    };
  };

  const handleEditorDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (!blockDragRef.current) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    setBlockDropLine(dragBoundaryAt(e.clientY));
  };

  const handleEditorDrop = (e: React.DragEvent<HTMLDivElement>) => {
    const drag = blockDragRef.current;
    blockDragRef.current = null;
    setBlockDropLine(null);
    if (!drag) return;
    e.preventDefault();
    const instance = editorRef.current;
    const boundary = dragBoundaryAt(e.clientY);
    if (!instance || !boundary) return;
    if (boundary.pos === drag.from || boundary.pos === drag.to) return;
    const node = instance.state.doc.nodeAt(drag.from);
    if (!node) return;
    const { tr } = instance.state;
    tr.delete(drag.from, drag.to);
    let insertPos = boundary.pos;
    if (insertPos > drag.from) insertPos -= node.nodeSize;
    insertPos = Math.max(0, Math.min(insertPos, tr.doc.content.size));
    tr.insert(insertPos, node);
    tr.setSelection(TextSelection.near(tr.doc.resolve(insertPos + 1)));
    instance.view.dispatch(tr.scrollIntoView());
    setBlockHandle(null);
  };

  const endBlockDrag = () => {
    blockDragRef.current = null;
    setBlockDropLine(null);
  };

  /** Width 100% clears the attribute, so default images stay plain Markdown. */
  const setImageWidth = (width: string | null) => {
    const instance = editorRef.current;
    if (!instance || !imageBar) return;
    const node = instance.state.doc.nodeAt(imageBar.pos);
    if (!node || node.type.name !== "image") return;
    const { tr } = instance.state;
    tr.setNodeMarkup(imageBar.pos, undefined, { ...node.attrs, width });
    instance.view.dispatch(tr);
    setImageBar((prev) => (prev ? { ...prev, width } : prev));
  };

  const copyViewerImage = async () => {
    if (!imageViewer) return;
    try {
      const response = await fetch(imageViewer.src);
      const blob = await response.blob();
      const type = blob.type || "image/png";
      if (typeof ClipboardItem === "undefined") return;
      await navigator.clipboard.write([new ClipboardItem({ [type]: blob })]);
    } catch {
      // Clipboard image writes need a secure context and permission; ignore.
    } finally {
      setImageViewer(null);
    }
  };

  if (!editor) return null;

  const bubbleWidth = toolbarWidth || BUBBLE_WIDTH_EST;
  const bubbleLeft = Math.max(
    12,
    Math.min(
      bubbleState.center - bubbleWidth / 2,
      window.innerWidth - bubbleWidth - 12,
    ),
  );
  let menuBlockIndex = -1;
  if (blockMenu && editor) {
    editor.state.doc.forEach((_node, offset, index) => {
      if (offset === blockMenu.pos) menuBlockIndex = index;
    });
  }
  const menuBlockCount = editor?.state.doc.childCount ?? 0;
  const menuBlockIsTextblock =
    blockMenu && editor
      ? Boolean(editor.state.doc.nodeAt(blockMenu.pos)?.isTextblock)
      : true;

  const applyBubbleBlock = (
    kind: "paragraph" | "h1" | "h2" | "h3" | "bullet" | "task" | "quote",
  ) => {
    if (!editor) return;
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
    if (!editor) return;
    editor.chain().focus().unsetAllMarks().clearNodes().run();
  };

  return (
    <div
      ref={scrollWrapRef}
      className={`md-editor-scroll ${typewriterMode ? "typewriter" : ""}${
        readOnly ? " is-readonly" : ""
      }${immersiveFocus ? " is-immersive" : ""}`}
      onMouseMove={handleBlockMouseMove}
      onMouseLeave={handleScrollMouseLeave}
      onMouseDown={handleScrollMouseDown}
      onDragOver={handleEditorDragOver}
      onDrop={handleEditorDrop}
    >
      {findOpen && (
        <div
          className="editor-find-bar"
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              closeFind();
            }
          }}
        >
          <div className="editor-find-row">
            <Search size={14} className="editor-find-icon" />
            <input
              ref={findInputRef}
              className="editor-find-input"
              type="text"
              value={findQuery}
              placeholder="在当前文档中查找…"
              spellCheck={false}
              onChange={(e) => {
                setFindQuery(e.target.value);
                runFind(e.target.value, findCaseSensitive, findRegex, 0);
              }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                const mod = e.ctrlKey || e.metaKey;
                const key = e.key.toLowerCase();
                if (mod && key === "f" && !e.shiftKey && !e.altKey) {
                  e.preventDefault();
                  e.currentTarget.select();
                  return;
                }
                if (mod && key === "h" && !e.shiftKey && !e.altKey) {
                  e.preventDefault();
                  setFindReplaceOpen(true);
                  replaceInputRef.current?.focus();
                  return;
                }
                if (e.key === "Enter") {
                  e.preventDefault();
                  stepFind(e.shiftKey ? -1 : 1);
                }
              }}
            />
            <span className="editor-find-count">
              {findQuery
                ? findRegexError
                  ? "正则无效"
                  : findTotal > 0
                    ? `${findIndex + 1}/${findTotal}`
                    : "无结果"
                : ""}
            </span>
            <button
              type="button"
              className={`editor-find-case ${findCaseSensitive ? "active" : ""}`}
              onClick={() => {
                const next = !findCaseSensitive;
                setFindCaseSensitive(next);
                runFind(findQuery, next, findRegex, findIndex);
              }}
              title="区分大小写"
            >
              Aa
            </button>
            <button
              type="button"
              className={`editor-find-case ${findRegex ? "active" : ""}`}
              onClick={() => {
                const next = !findRegex;
                setFindRegex(next);
                runFind(findQuery, findCaseSensitive, next, findIndex);
              }}
              title="使用正则表达式（替换支持 $1、$&）"
            >
              .*
            </button>
            <button
              type="button"
              className="editor-find-btn"
              onClick={() => stepFind(-1)}
              disabled={findTotal === 0}
              title="上一个匹配（Shift+Enter）"
            >
              <ChevronUp size={14} />
            </button>
            <button
              type="button"
              className="editor-find-btn"
              onClick={() => stepFind(1)}
              disabled={findTotal === 0}
              title="下一个匹配（Enter）"
            >
              <ChevronDown size={14} />
            </button>
            <button
              type="button"
              className="editor-find-btn"
              onClick={closeFind}
              title="关闭（Esc）"
            >
              <X size={14} />
            </button>
          </div>
          {findRegexError && (
            <div className="editor-find-hint">
              正则表达式无效：检查括号是否成对、特殊字符是否转义。
            </div>
          )}
          {findReplaceOpen && (
            <div className="editor-find-row replace">
              <input
                ref={replaceInputRef}
                className="editor-find-input"
                type="text"
                value={replaceText}
                placeholder={
                  findRegex ? "替换为…（支持 $1、$&）" : "替换为…"
                }
                spellCheck={false}
                onChange={(e) => setReplaceText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === "Enter") {
                    e.preventDefault();
                    if (e.shiftKey) replaceAllMatches();
                    else replaceCurrentMatch();
                  }
                }}
              />
              <button
                type="button"
                className="editor-find-action"
                onClick={replaceCurrentMatch}
                disabled={readOnly || findTotal === 0}
                title="替换当前匹配（Enter）"
              >
                替换
              </button>
              <button
                type="button"
                className="editor-find-action"
                onClick={replaceAllMatches}
                disabled={readOnly || findTotal === 0}
                title="替换全部匹配（Shift+Enter）"
              >
                全部替换
              </button>
            </div>
          )}
        </div>
      )}

      {inTable && !readOnly && (
        <div className="table-context-bar">
          <div className="table-align-group" role="group" aria-label="列对齐">
            <button
              type="button"
              className={
                editor.isActive("tableCell", { textAlign: null }) ||
                editor.isActive("tableHeader", { textAlign: null })
                  ? "active"
                  : ""
              }
              onClick={() => setColumnAlign("left")}
              title="本列左对齐"
            >
              <AlignLeft size={13} />
            </button>
            <button
              type="button"
              className={
                editor.isActive("tableCell", { textAlign: "center" }) ||
                editor.isActive("tableHeader", { textAlign: "center" })
                  ? "active"
                  : ""
              }
              onClick={() => setColumnAlign("center")}
              title="本列居中"
            >
              <AlignCenter size={13} />
            </button>
            <button
              type="button"
              className={
                editor.isActive("tableCell", { textAlign: "right" }) ||
                editor.isActive("tableHeader", { textAlign: "right" })
                  ? "active"
                  : ""
              }
              onClick={() => setColumnAlign("right")}
              title="本列右对齐"
            >
              <AlignRight size={13} />
            </button>
          </div>
          <span className="table-bar-divider" />
          <button
            type="button"
            onClick={() => editor.chain().focus().addRowAfter().run()}
          >
            <Rows size={13} /> 下方插行
          </button>
          <button
            type="button"
            onClick={() => editor.chain().focus().deleteRow().run()}
          >
            删行
          </button>
          <button
            type="button"
            onClick={() => editor.chain().focus().addColumnAfter().run()}
          >
            <Columns size={13} /> 右侧插列
          </button>
          <button
            type="button"
            onClick={() => editor.chain().focus().deleteColumn().run()}
          >
            删列
          </button>
          <span className="table-bar-divider" />
          <button
            type="button"
            className={
              editor.isActive("tableHeader") ? "active" : ""
            }
            onClick={() => editor.chain().focus().toggleHeaderRow().run()}
            title="切换首行表头（表头行加粗并带底色）"
          >
            表头
          </button>
          <button
            type="button"
            className="danger"
            onClick={() => editor.chain().focus().deleteTable().run()}
          >
            <Trash2 size={13} /> 删表
          </button>
        </div>
      )}

      <div className="md-editor-sheet">
        {frontmatter !== null && (
          <div className="frontmatter-card">
            <button
              type="button"
              className="frontmatter-toggle"
              onClick={() => setFmExpanded((v) => !v)}
            >
              {fmExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              <FileSpreadsheet size={13} />
              <span>文档属性（YAML Frontmatter）</span>
            </button>
            {fmExpanded && (
              <textarea
                className="frontmatter-editor"
                value={frontmatter}
                readOnly={readOnly}
                rows={Math.max(3, frontmatter.split("\n").length)}
                onChange={(e) => handleFrontmatterChange(e.target.value)}
              />
            )}
          </div>
        )}

        <EditorContent editor={editor} />
      </div>

      {createPortal(
        bubbleState.visible && !readOnly ? (
          <div
            className="floating-toolbar"
            ref={toolbarRef}
            style={{ top: bubbleState.top, left: bubbleLeft }}
            onMouseDown={(e) => e.preventDefault()}
          >
            {linkInputOpen ? (
              <div className="link-popover">
                <input
                  type="text"
                  placeholder="输入链接地址 https://..."
                  value={linkUrl}
                  autoFocus
                  onChange={(e) => setLinkUrl(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") applyLink();
                    if (e.key === "Escape") closeLinkPopover();
                  }}
                  onBlur={() => {
                    // Clicking outside the popover closes it. The toolbar's own
                    // mousedown is prevented, so its buttons never trigger this.
                    closeLinkPopover();
                  }}
                />
                <button type="button" onClick={applyLink}>
                  确定
                </button>
              </div>
            ) : (
              <>
                <button
                  type="button"
                  className={`tb-text ${
                    editor.isActive("paragraph") &&
                    !editor.isActive("bulletList") &&
                    !editor.isActive("orderedList") &&
                    !editor.isActive("taskList") &&
                    !editor.isActive("blockquote")
                      ? "active"
                      : ""
                  }`}
                  onClick={() => applyBubbleBlock("paragraph")}
                  title="正文"
                >
                  正文
                </button>
                <button
                  type="button"
                  className={`tb-text ${
                    editor.isActive("heading", { level: 1 }) ? "active" : ""
                  }`}
                  onClick={() => applyBubbleBlock("h1")}
                  title="一级标题"
                >
                  H1
                </button>
                <button
                  type="button"
                  className={`tb-text ${
                    editor.isActive("heading", { level: 2 }) ? "active" : ""
                  }`}
                  onClick={() => applyBubbleBlock("h2")}
                  title="二级标题"
                >
                  H2
                </button>
                <button
                  type="button"
                  className={`tb-text ${
                    editor.isActive("heading", { level: 3 }) ? "active" : ""
                  }`}
                  onClick={() => applyBubbleBlock("h3")}
                  title="三级标题"
                >
                  H3
                </button>
                <button
                  type="button"
                  className={editor.isActive("bulletList") ? "active" : ""}
                  onClick={() => applyBubbleBlock("bullet")}
                  title="无序列表"
                >
                  <List size={15} />
                </button>
                <button
                  type="button"
                  className={editor.isActive("taskList") ? "active" : ""}
                  onClick={() => applyBubbleBlock("task")}
                  title="待办列表"
                >
                  <CheckSquare size={15} />
                </button>
                <button
                  type="button"
                  className={editor.isActive("blockquote") ? "active" : ""}
                  onClick={() => applyBubbleBlock("quote")}
                  title="引用"
                >
                  <Quote size={15} />
                </button>
                <span className="floating-toolbar-divider" />
                <button
                  type="button"
                  className={editor.isActive("bold") ? "active" : ""}
                  onClick={() => editor.chain().focus().toggleBold().run()}
                  title="加粗"
                >
                  <Bold size={15} />
                </button>
                <button
                  type="button"
                  className={editor.isActive("italic") ? "active" : ""}
                  onClick={() => editor.chain().focus().toggleItalic().run()}
                  title="斜体"
                >
                  <Italic size={15} />
                </button>
                <button
                  type="button"
                  className={editor.isActive("strike") ? "active" : ""}
                  onClick={() => editor.chain().focus().toggleStrike().run()}
                  title="删除线"
                >
                  <Strikethrough size={15} />
                </button>
                <button
                  type="button"
                  className={editor.isActive("highlight") ? "active" : ""}
                  onClick={() => editor.chain().focus().toggleHighlight().run()}
                  title="文本高亮"
                >
                  <Highlighter size={15} />
                </button>
                <button
                  type="button"
                  className={editor.isActive("code") ? "active" : ""}
                  onClick={() => editor.chain().focus().toggleCode().run()}
                  title="行内代码"
                >
                  <Code size={15} />
                </button>
                <button
                  type="button"
                  className={editor.isActive("link") ? "active" : ""}
                  onClick={() => openLinkPopover()}
                  title="插入或编辑超链接"
                >
                  <Link2 size={15} />
                </button>
                <span className="floating-toolbar-divider" />
                <button
                  type="button"
                  onClick={clearFormatting}
                  title="清除格式"
                >
                  <RemoveFormatting size={15} />
                </button>
              </>
            )}
          </div>
        ) : null,
        document.body,
      )}

      {createPortal(
        slashState.open && filteredCommands.length > 0 ? (
          <div
            className="slash-menu"
            ref={slashMenuRef}
            style={{
              top: slashState.top ?? undefined,
              bottom: slashState.bottom ?? undefined,
              left: slashState.left,
              maxHeight: slashState.maxHeight,
            }}
          >
            <div className="slash-menu-title">插入内容块</div>
            {filteredCommands.map((cmd, idx) => {
              const Icon = cmd.icon;
              return (
                <button
                  key={cmd.id}
                  type="button"
                  className={`slash-menu-item ${
                    idx === slashState.selectedIndex ? "selected" : ""
                  }`}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    runSlashCommand(cmd);
                  }}
                >
                  <Icon size={15} />
                  <span className="slash-menu-label">{cmd.label}</span>
                  <span className="slash-menu-hint">
                    {cmd.id === "table" ? tableSizeHint : cmd.hint}
                  </span>
                </button>
              );
            })}
          </div>
        ) : null,
        document.body,
      )}

      {createPortal(
        wikiState.open ? (
          <div
            className="wiki-menu"
            ref={wikiMenuRef}
            style={{
              top: wikiState.top ?? undefined,
              bottom: wikiState.bottom ?? undefined,
              left: wikiState.left,
              maxHeight: wikiState.maxHeight,
            }}
          >
            <div className="wiki-menu-title">链接到笔记</div>
            {filteredWikiNotes.length === 0 ? (
              <div className="wiki-menu-empty">没有匹配的笔记</div>
            ) : (
              filteredWikiNotes.map((note, idx) => (
                <button
                  key={note.relPath}
                  type="button"
                  className={`wiki-menu-item ${
                    idx === wikiSelectedIndex ? "selected" : ""
                  }`}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    acceptWikiNote(note);
                  }}
                >
                  <span className="wiki-menu-label">{note.title}</span>
                  <span className="wiki-menu-hint">{note.relPath}</span>
                </button>
              ))
            )}
          </div>
        ) : null,
        document.body,
      )}

      {createPortal(
        blockHandle && !readOnly && !immersiveFocus ? (
          <div
            className="block-handle"
            style={{ top: blockHandle.top, left: blockHandle.left }}
            onMouseLeave={handleBlockHandleLeave}
          >
            <button
              type="button"
              className="block-handle-btn"
              title="插入内容块"
              onClick={handlePlusClick}
            >
              <Plus size={13} />
            </button>
            <button
              type="button"
              className="block-handle-btn grip"
              title="拖动排序，或打开块菜单"
              onClick={openBlockMenu}
              draggable
              onDragStart={startBlockDrag}
              onDragEnd={endBlockDrag}
            >
              <GripVertical size={13} />
            </button>
          </div>
        ) : null,
        document.body,
      )}

      {createPortal(
        blockMenu && !readOnly && !immersiveFocus ? (
          <div
            className="block-menu"
            style={{ top: blockMenu.top, left: blockMenu.left }}
            role="menu"
          >
            <div className="block-menu-title">转换为</div>
            <button
              type="button"
              onClick={() => convertBlock("paragraph")}
            >
              正文
            </button>
            <button type="button" onClick={() => convertBlock("h1")}>
              <Heading1 size={13} /> 标题 1
            </button>
            <button type="button" onClick={() => convertBlock("h2")}>
              <Heading2 size={13} /> 标题 2
            </button>
            <button type="button" onClick={() => convertBlock("h3")}>
              <Heading3 size={13} /> 标题 3
            </button>
            <button
              type="button"
              disabled={!menuBlockIsTextblock}
              onClick={() => convertBlock("bullet")}
            >
              <List size={13} /> 无序列表
            </button>
            <button
              type="button"
              disabled={!menuBlockIsTextblock}
              onClick={() => convertBlock("ordered")}
            >
              <ListOrdered size={13} /> 有序列表
            </button>
            <button
              type="button"
              disabled={!menuBlockIsTextblock}
              onClick={() => convertBlock("task")}
            >
              <CheckSquare size={13} /> 任务列表
            </button>
            <button type="button" onClick={() => convertBlock("quote")}>
              <Quote size={13} /> 引用
            </button>
            <button type="button" onClick={() => convertBlock("code")}>
              <Code2 size={13} /> 代码块
            </button>
            <div className="block-menu-divider" />
            <div className="block-menu-title">高亮块</div>
            <button type="button" onClick={() => convertBlock("callout-info")}>
              <Info size={13} /> 提示块
            </button>
            <button type="button" onClick={() => convertBlock("callout-tip")}>
              <Lightbulb size={13} /> 想法块
            </button>
            <button
              type="button"
              onClick={() => convertBlock("callout-success")}
            >
              <CheckCircle2 size={13} /> 成功块
            </button>
            <button
              type="button"
              onClick={() => convertBlock("callout-warning")}
            >
              <AlertTriangle size={13} /> 注意块
            </button>
            <button
              type="button"
              onClick={() => convertBlock("callout-danger")}
            >
              <OctagonAlert size={13} /> 危险块
            </button>
            <div className="block-menu-divider" />
            <button type="button" onClick={() => insertBlockFromMenu("table")}>
              <TableIcon size={13} /> 表格
            </button>
            <button
              type="button"
              onClick={() => insertBlockFromMenu("divider")}
            >
              <Minus size={13} /> 分割线
            </button>
            <div className="block-menu-divider" />
            <button type="button" onClick={duplicateBlock}>
              <Copy size={13} /> 复制一份
            </button>
            <button
              type="button"
              onClick={() => moveBlockByMenu(-1)}
              disabled={menuBlockIndex <= 0}
            >
              <ArrowUp size={13} /> 上移
            </button>
            <button
              type="button"
              onClick={() => moveBlockByMenu(1)}
              disabled={menuBlockIndex < 0 || menuBlockIndex >= menuBlockCount - 1}
            >
              <ArrowDown size={13} /> 下移
            </button>
            <div className="block-menu-divider" />
            <button type="button" onClick={insertParagraphBelow}>
              <Plus size={13} /> 在下方插入段落
            </button>
            <button type="button" onClick={() => void copyBlockMarkdown()}>
              复制 Markdown
            </button>
            <button
              type="button"
              className="danger"
              onClick={deleteBlock}
            >
              <Trash2 size={13} /> 删除块
            </button>
          </div>
        ) : null,
        document.body,
      )}

      {createPortal(
        blockDropLine ? (
          <div
            className="block-drop-indicator"
            style={{
              top: blockDropLine.top - 1,
              left: blockDropLine.left,
              width: blockDropLine.width,
            }}
          />
        ) : null,
        document.body,
      )}

      {createPortal(
        imageBar && !readOnly ? (
          <div
            className="image-width-bar"
            style={{ top: imageBar.top, left: imageBar.left }}
          >
            <span className="image-width-label">宽度</span>
            {(
              [
                ["25%", "25%"],
                ["50%", "50%"],
                ["75%", "75%"],
                ["100%", null],
              ] as Array<[string, string | null]>
            ).map(([label, value]) => (
              <button
                key={label}
                type="button"
                className={
                  imageBar.width === value ||
                  (value === null && imageBar.width === null)
                    ? "active"
                    : ""
                }
                onClick={() => setImageWidth(value)}
              >
                {label}
              </button>
            ))}
            <span className="image-width-divider" />
            <button
              type="button"
              onClick={() =>
                setImageViewer({
                  src: imageBar.src,
                  alt: imageBar.alt,
                  zoom: 1,
                })
              }
            >
              查看大图
            </button>
          </div>
        ) : null,
        document.body,
      )}

      {createPortal(
        imageViewer ? (
          <div
            className="image-lightbox"
            ref={lightboxRef}
            onClick={() => setImageViewer(null)}
          >
            <div
              className="image-lightbox-stage"
              onClick={(e) => e.stopPropagation()}
            >
              <img
                src={imageViewer.src}
                alt={imageViewer.alt}
                draggable={false}
                style={{ transform: `scale(${imageViewer.zoom})` }}
              />
            </div>
            <div
              className="image-lightbox-toolbar"
              onClick={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                title="缩小（-）"
                onClick={() =>
                  setImageViewer((prev) =>
                    prev
                      ? {
                          ...prev,
                          zoom: Math.max(
                            0.4,
                            Math.round((prev.zoom - 0.2) * 100) / 100,
                          ),
                        }
                      : prev,
                  )
                }
              >
                −
              </button>
              <span className="image-lightbox-zoom">
                {Math.round(imageViewer.zoom * 100)}%
              </span>
              <button
                type="button"
                title="放大（+）"
                onClick={() =>
                  setImageViewer((prev) =>
                    prev
                      ? {
                          ...prev,
                          zoom: Math.min(
                            4,
                            Math.round((prev.zoom + 0.2) * 100) / 100,
                          ),
                        }
                      : prev,
                  )
                }
              >
                +
              </button>
              <span className="image-lightbox-divider" />
              <button type="button" onClick={() => void copyViewerImage()}>
                复制图片
              </button>
              <button
                type="button"
                onClick={() => setImageViewer(null)}
              >
                <X size={13} /> 关闭
              </button>
            </div>
          </div>
        ) : null,
        document.body,
      )}
    </div>
  );
}
