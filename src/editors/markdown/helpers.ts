import { useEditor } from "@tiptap/react";
import { TextSelection } from "@tiptap/pm/state";
import { EditorView } from "@tiptap/pm/view";
import type { Node as PMNode } from "@tiptap/pm/model";
import { indentText, outdentWidth } from "../../core/codeIndent";
import type { CodeBlockIndent } from "../../core/editorPrefs";
import { planSiblingMove } from "../../core/blockMove";
import type { WorkspaceNote } from "../../types/workspace";
import { ipc } from "../../ipc/bridge";

export type EditorInstance = NonNullable<ReturnType<typeof useEditor>>;

export function fileToBase64(file: File): Promise<string> {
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
export function normalizeLinkUrl(raw: string): string {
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
export const MOVABLE_TOP_LEVEL = new Set([
  "paragraph",
  "heading",
  "codeBlock",
  "blockquote",
  "horizontalRule",
]);

/**
 * On desktop, local image references are authorized and loaded by the image
 * NodeView through the Rust session allow-list, so markdownToHtml keeps the
 * original `mdSrc` without pointing the WebView at an unchecked path.
 */
export function imageOptionsForPath(docPath?: string | null) {
  if (!docPath || !ipc.isDesktopRuntime) return undefined;
  return {
    resolveImageSrc: (_relative: string): string | null => null,
  };
}

export const TABLE_SIZE_RE = /(\d{1,2})\s*[x×*]\s*(\d{1,2})/i;

/**
 * Slash trigger: `/` at the start of a block or after whitespace, followed only by
 * letters/digits/CJK and an optional table size token (`/table 4x5`).
 * Deliberately narrow so ordinary prose like “1 / 2” or “a / b 讨论” never opens the menu.
 */
export const SLASH_TRIGGER_RE =
  /(?:^|\s)\/((?:[a-zA-Z0-9一-龥]*)(?:\s*\d+\s*[x×*]\s*\d+)?)$/;

export const SLASH_MENU_WIDTH = 232;
export const SLASH_MENU_GAP = 6;
export const SLASH_MENU_MARGIN = 10;
/** Rough height of the full command list, only used to pick an opening side. */
export const SLASH_MENU_ESTIMATE = 500;
export const SLASH_MENU_MIN_HEIGHT = 180;

export const WIKI_MENU_WIDTH = 300;
export const WIKI_MENU_GAP = 6;
export const WIKI_MENU_MARGIN = 10;
export const WIKI_MENU_ESTIMATE = 280;
export const WIKI_MENU_MIN_HEIGHT = 96;
export const EMPTY_WORKSPACE_NOTES: WorkspaceNote[] = [];

/**
 * Insert an empty paragraph after the block the caret sits in and move the caret into it.
 * Used to escape a trailing code block / table so Enter never feels “stuck”.
 */
export function insertParagraphAfterBlock(
  view: EditorView,
  depth: number,
): boolean {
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
 * touched line by the chosen unit (default two spaces) in a single undoable
 * transaction; a bare caret inserts the unit (Tab) or removes one leading
 * outdent step of its line (Shift+Tab). Returns false outside code blocks so
 * Tab keeps its normal focus-movement behavior.
 */
export function handleCodeBlockTab(
  view: EditorView,
  outdent: boolean,
  unit: CodeBlockIndent = "2",
): boolean {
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
  const insert = indentText(unit);

  if (selection.empty) {
    if (!outdent) {
      tr.insertText(insert, selection.from);
      tr.setSelection(
        TextSelection.create(tr.doc, selection.from + insert.length),
      );
    } else {
      const lineStart =
        startOffset === 0
          ? 0
          : text.lastIndexOf("\n", startOffset - 1) + 1;
      const remove = outdentWidth(text, lineStart, unit);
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
        const remove = outdentWidth(text, lineStart, unit);
        if (remove > 0) {
          tr.delete(blockStart + lineStart, blockStart + lineStart + remove);
        }
      } else {
        tr.insertText(insert, blockStart + lineStart);
      }
    }
    const anchor = tr.mapping.map(selection.anchor, -1);
    const head = tr.mapping.map(selection.head, 1);
    tr.setSelection(TextSelection.create(tr.doc, anchor, head));
  }

  view.dispatch(tr);
  return true;
}

export const RECENT_SLASH_KEY = "noteva-recent-slash";

export type PinyinModule = typeof import("../../core/pinyin");

// The pinyin table is ~43 KB; load it as a separate chunk the first time the
// slash menu opens, and share the promise across opens.
let slashPinyinPromise: Promise<PinyinModule> | null = null;
export function loadSlashPinyin(): Promise<PinyinModule> {
  slashPinyinPromise ??= import("../../core/pinyin");
  return slashPinyinPromise;
}

export function loadRecentSlash(): string[] {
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

export function parseTableSize(query: string): { rows: number; cols: number } {
  const match = query.match(TABLE_SIZE_RE);
  if (!match) return { rows: 3, cols: 3 };
  const clamp = (n: number) => Math.min(Math.max(n, 1), 12);
  return { rows: clamp(Number(match[1])), cols: clamp(Number(match[2])) };
}

/** Half of the 22px block handle, used to centre it on a block's first line. */
export const BLOCK_HANDLE_HALF = 11;
/** Width of the `+` and grip pair plus their 2px gap. */
export const BLOCK_HANDLE_BASE_OFFSET = 42;
/** Width added left of the handle by the 19px fold button and its 2px gap. */
export const FOLD_TOGGLE_OFFSET = 21;

/**
 * Viewport x for the hover rail left of a block. Foldable headings reserve one
 * extra button width so the fold arrow stays on-screen under narrow panes and
 * the existing `+`/grip keep their coordinates unchanged whenever unclamped.
 */
export function blockHandleLeft(rectLeft: number, withFoldToggle = false): number {
  return Math.max(
    6,
    rectLeft - BLOCK_HANDLE_BASE_OFFSET - (withFoldToggle ? FOLD_TOGGLE_OFFSET : 0),
  );
}
/** Conservative floating-toolbar width before the real width is measured. */
export const BUBBLE_WIDTH_EST = 480;
/** Keep the floating toolbar clear of the 40–44px top bar. */
export const BUBBLE_TOP_SAFE = 48;

/**
 * Vertical centre (viewport px) of a top-level block's first line. Uses the
 * first client rect of the block's contents so paragraphs/headings align with
 * their text line; tall non-text blocks (images, tables) anchor near the top.
 */
export function firstLineCenter(el: HTMLElement): number {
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
export function isNonTextBlock(node: PMNode | null | undefined): boolean {
  return Boolean(
    node && node.type.name !== "paragraph" && node.type.name !== "heading",
  );
}

/** Map each top-level node to its own DOM node. */
export function domTopLevelBlocks(instance: EditorInstance | null) {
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
}

/**
 * Alt+↑/↓: swap the current list item (or top-level block) with its
 * neighbour in a single transaction, keeping the caret's offset inside the
 * block. Returns false when the block sits at an edge or is not movable.
 */
export function moveBlockSelection(
  view: EditorView,
  delta: -1 | 1,
): boolean {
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
}
