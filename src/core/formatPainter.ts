import type { Mark, Node as PMNode, Schema } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";

/**
 * Format painter model (#75).
 *
 * A format snapshot carries only the Markdown-native inline marks Noteva can
 * round-trip (`bold` / `italic` / `strike` / `highlight`) plus, when the source
 * selection covers whole block(s), one block-level format. Inline `code` and
 * `link` are deliberately never carried and never removed from the target.
 */

export const PAINTER_INLINE_MARKS = [
  "bold",
  "italic",
  "strike",
  "highlight",
] as const;

export type PainterInlineMark = (typeof PAINTER_INLINE_MARKS)[number];

export type PainterHeadingLevel = 1 | 2 | 3 | 4 | 5 | 6;

export type PainterBlockFormat =
  | { kind: "paragraph" }
  | { kind: "heading"; level: PainterHeadingLevel }
  | { kind: "bulletList" }
  | { kind: "orderedList" }
  | { kind: "taskList" }
  | { kind: "blockquote" };

export interface FormatSnapshot {
  /** Canonical order subset of {@link PAINTER_INLINE_MARKS}. */
  marks: PainterInlineMark[];
  /** Block format, only when the source selection covered whole block(s). */
  block: PainterBlockFormat | null;
}

export interface InlinePaintPlan {
  from: number;
  to: number;
  add: PainterInlineMark[];
  remove: PainterInlineMark[];
}

export type PainterTextblockFormat = Extract<
  PainterBlockFormat,
  { kind: "paragraph" } | { kind: "heading" }
>;

export type PainterContainerFormat = Exclude<
  PainterBlockFormat,
  PainterTextblockFormat
>;

export interface SetTextblockPaintStep {
  action: "setTextblock";
  /** Document position of the textblock node to convert. */
  pos: number;
  target: PainterTextblockFormat;
}

export interface WrapBlocksPaintStep {
  action: "wrapBlocks";
  /** Document range of the contiguous top-level blocks to wrap. */
  from: number;
  to: number;
  target: PainterContainerFormat;
}

export type PaintBlockStep = SetTextblockPaintStep | WrapBlocksPaintStep;

export interface PaintPlan {
  inline: InlinePaintPlan | null;
  /** Applied from the highest position down so earlier positions stay valid. */
  blocks: PaintBlockStep[];
}

interface TouchedTextblock {
  node: PMNode;
  pos: number;
  /** Ancestors from the top-level child of `doc` down to the parent. */
  ancestors: PMNode[];
  full: boolean;
}

function isPainterInlineMark(name: string): name is PainterInlineMark {
  return (PAINTER_INLINE_MARKS as readonly string[]).includes(name);
}

function canonicalMarks(names: Iterable<PainterInlineMark>): PainterInlineMark[] {
  const set = new Set(names);
  return PAINTER_INLINE_MARKS.filter((name) => set.has(name));
}

function markNames(marks: readonly Mark[]): PainterInlineMark[] {
  return canonicalMarks(
    marks
      .map((mark) => mark.type.name)
      .filter(isPainterInlineMark),
  );
}

function clampRange(
  doc: PMNode,
  from: number,
  to: number,
): { start: number; end: number } {
  const size = doc.content.size;
  const start = Math.max(0, Math.min(from, size));
  const end = Math.max(start, Math.min(to, size));
  return { start, end };
}

/**
 * Walk the textblocks whose content overlaps `[from, to)`. Empty textblocks
 * and blocks the selection merely touches at their boundary are skipped.
 */
function collectTextblocks(
  doc: PMNode,
  from: number,
  to: number,
): { blocks: TouchedTextblock[]; unsupportedLeaf: boolean } {
  const blocks: TouchedTextblock[] = [];
  let unsupportedLeaf = false;

  const walk = (node: PMNode, contentStart: number, ancestors: PMNode[]) => {
    node.forEach((child, offset) => {
      const childPos = contentStart + offset;
      const childEnd = childPos + child.nodeSize;
      if (childEnd <= from || childPos >= to) return;
      if (child.isTextblock) {
        const blockStart = childPos + 1;
        const blockEnd = blockStart + child.content.size;
        if (blockEnd <= from || blockStart >= to) return;
        blocks.push({
          node: child,
          pos: childPos,
          ancestors,
          full: from <= blockStart && to >= blockEnd,
        });
        return;
      }
      if (child.isLeaf) {
        // Horizontal rules, images, math/raw-HTML/embed blocks and the like
        // break the "same-type whole blocks" rule.
        if (!child.isInline) unsupportedLeaf = true;
        return;
      }
      walk(child, childPos + 1, [...ancestors, child]);
    });
  };

  walk(doc, 0, []);
  return { blocks, unsupportedLeaf };
}

function textblockAt(doc: PMNode, pos: number): TouchedTextblock | null {
  const $pos = doc.resolve(pos);
  for (let depth = $pos.depth; depth >= 1; depth--) {
    const node = $pos.node(depth);
    if (!node.isTextblock) continue;
    const ancestors: PMNode[] = [];
    for (let d = 1; d < depth; d++) ancestors.push($pos.node(d));
    return { node, pos: $pos.before(depth), ancestors, full: true };
  }
  return null;
}

function blockFormatEquals(
  a: PainterBlockFormat,
  b: PainterBlockFormat,
): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "heading" && b.kind === "heading") {
    return a.level === b.level;
  }
  return true;
}

/**
 * Map a textblock to the block format it belongs to. Returns `null` for
 * code blocks, table cells and anything that is not a paragraph/heading.
 */
function blockFormatFor(
  node: PMNode,
  ancestors: readonly PMNode[],
): PainterBlockFormat | null {
  const name = node.type.name;
  if (name !== "paragraph" && name !== "heading") return null;
  for (const ancestor of ancestors) {
    const ancestorName = ancestor.type.name;
    if (
      ancestorName === "table" ||
      ancestorName === "tableCell" ||
      ancestorName === "tableHeader"
    ) {
      return null;
    }
  }
  // The nearest container decides the block type: a paragraph inside a list
  // item or blockquote is that list/quote, not a plain paragraph.
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const ancestorName = ancestors[i].type.name;
    if (ancestorName === "taskItem") return { kind: "taskList" };
    if (ancestorName === "listItem") {
      const parentName = ancestors[i - 1]?.type.name ?? "";
      if (parentName === "orderedList") return { kind: "orderedList" };
      if (parentName === "bulletList") return { kind: "bulletList" };
      return null;
    }
    if (ancestorName === "blockquote") return { kind: "blockquote" };
  }
  if (name === "heading") {
    const level = Number(node.attrs.level);
    if (Number.isInteger(level) && level >= 1 && level <= 6) {
      return { kind: "heading", level: level as PainterHeadingLevel };
    }
    return null;
  }
  return { kind: "paragraph" };
}

/** True when the selection starts in, or touches, a code block. */
export function isCodeBlockRange(doc: PMNode, from: number, to: number): boolean {
  const { start, end } = clampRange(doc, from, to);
  if (start === end) {
    return doc.resolve(start).parent.type.name === "codeBlock";
  }
  const { blocks } = collectTextblocks(doc, start, end);
  return blocks.some((block) => block.node.type.name === "codeBlock");
}

/**
 * Inline marks are taken from the text at the selection start (or at the caret
 * for an empty selection), filtered to the four Markdown-native marks.
 */
function pickInlineMarks(
  doc: PMNode,
  start: number,
  end: number,
): PainterInlineMark[] {
  if (start === end) {
    return markNames(doc.resolve(start).marks());
  }
  let picked: readonly Mark[] | null = null;
  doc.nodesBetween(start, end, (node, pos) => {
    if (picked) return false;
    if (!node.isText) return true;
    const nodeEnd = pos + node.nodeSize;
    if (nodeEnd <= start || pos >= end) return true;
    picked = node.marks;
    return false;
  });
  return picked ? markNames(picked) : [];
}

function pickBlockFormat(
  doc: PMNode,
  start: number,
  end: number,
): PainterBlockFormat | null {
  if (start === end) {
    const caretBlock = textblockAt(doc, start);
    if (!caretBlock) return null;
    return blockFormatFor(caretBlock.node, caretBlock.ancestors);
  }
  const { blocks, unsupportedLeaf } = collectTextblocks(doc, start, end);
  if (unsupportedLeaf || blocks.length === 0) return null;
  let format: PainterBlockFormat | null = null;
  for (const block of blocks) {
    if (!block.full) return null;
    const current = blockFormatFor(block.node, block.ancestors);
    if (!current) return null;
    if (format === null) {
      format = current;
    } else if (!blockFormatEquals(format, current)) {
      return null;
    }
  }
  return format;
}

/**
 * Capture the format at `[from, to)`. Block type is carried only when the
 * selection fully covers one whole block or several blocks of the same type;
 * partial or mixed selections carry inline marks only.
 */
export function pickFormat(doc: PMNode, from: number, to: number): FormatSnapshot {
  const { start, end } = clampRange(doc, from, to);
  return {
    marks: pickInlineMarks(doc, start, end),
    block: pickBlockFormat(doc, start, end),
  };
}

/**
 * Whether painting `target` over `[from, to)` would change any text. Inline
 * code excludes every other mark, so it is left untouched and never counts as
 * a change.
 */
function inlineNeedsChange(
  doc: PMNode,
  from: number,
  to: number,
  target: ReadonlySet<PainterInlineMark>,
): boolean {
  let changed = false;
  doc.nodesBetween(from, to, (node, pos) => {
    if (changed) return false;
    if (!node.isText) return true;
    const nodeEnd = pos + node.nodeSize;
    if (nodeEnd <= from || pos >= to) return true;
    if (node.marks.some((mark) => mark.type.name === "code")) return true;
    const current = new Set<PainterInlineMark>();
    for (const mark of node.marks) {
      if (isPainterInlineMark(mark.type.name)) current.add(mark.type.name);
    }
    if (current.size !== target.size) {
      changed = true;
      return false;
    }
    for (const name of target) {
      if (!current.has(name)) {
        changed = true;
        return false;
      }
    }
    return true;
  });
  return changed;
}

function isNonConvertibleContainer(name: string): boolean {
  return (
    name === "listItem" ||
    name === "taskItem" ||
    name === "table" ||
    name === "tableCell" ||
    name === "tableHeader"
  );
}

/**
 * Paragraph/heading conversion keeps list items, task items and table cells
 * intact (their content models require a leading paragraph) but works at top
 * level and inside blockquotes.
 */
function planTextblockConversion(
  block: TouchedTextblock,
  target: PainterBlockFormat,
): SetTextblockPaintStep | null {
  if (target.kind !== "paragraph" && target.kind !== "heading") return null;
  const name = block.node.type.name;
  if (name !== "paragraph" && name !== "heading") return null;
  if (block.ancestors.some((a) => isNonConvertibleContainer(a.type.name))) {
    return null;
  }
  return { action: "setTextblock", pos: block.pos, target };
}

/**
 * Wrap contiguous fully selected top-level paragraph/heading blocks into a
 * list or blockquote. `taskItem` only accepts paragraphs, so headings are not
 * wrapped into task lists.
 */
function planWrapSteps(
  touched: readonly TouchedTextblock[],
  target: PainterContainerFormat,
): WrapBlocksPaintStep[] {
  const steps: WrapBlocksPaintStep[] = [];
  let groupStart = -1;
  let groupEnd = -1;

  const flush = () => {
    if (groupStart >= 0) {
      steps.push({
        action: "wrapBlocks",
        from: groupStart,
        to: groupEnd,
        target,
      });
    }
    groupStart = -1;
    groupEnd = -1;
  };

  for (const block of touched) {
    const name = block.node.type.name;
    const convertible =
      block.ancestors.length === 0 &&
      (name === "paragraph" || (name === "heading" && target.kind !== "taskList"));
    if (!convertible) {
      flush();
      continue;
    }
    const blockEnd = block.pos + block.node.nodeSize;
    if (groupStart >= 0 && block.pos === groupEnd) {
      groupEnd = blockEnd;
    } else {
      flush();
      groupStart = block.pos;
      groupEnd = blockEnd;
    }
  }
  flush();
  return steps;
}

/**
 * Plan how to paint `snapshot` over the target selection `[from, to)`.
 *
 * Returns `null` when nothing would change (so callers don't create a no-op
 * undo step) or when the selection sits in a code block. For an empty target
 * selection only the block containing the caret can change; for a non-empty
 * selection block changes require the selection to cover whole blocks.
 */
export function paintFormat(
  doc: PMNode,
  from: number,
  to: number,
  snapshot: FormatSnapshot,
): PaintPlan | null {
  const { start, end } = clampRange(doc, from, to);
  if (isCodeBlockRange(doc, start, end)) return null;

  const targetMarks = new Set(snapshot.marks);
  let inline: InlinePaintPlan | null = null;
  if (start < end && inlineNeedsChange(doc, start, end, targetMarks)) {
    inline = {
      from: start,
      to: end,
      add: canonicalMarks(targetMarks),
      remove: PAINTER_INLINE_MARKS.filter((name) => !targetMarks.has(name)),
    };
  }

  const blocks: PaintBlockStep[] = [];
  const targetBlock = snapshot.block;
  if (targetBlock) {
    if (start === end) {
      const caretBlock = textblockAt(doc, start);
      if (caretBlock) {
        const current = blockFormatFor(caretBlock.node, caretBlock.ancestors);
        if (current && !blockFormatEquals(current, targetBlock)) {
          const step = planTextblockConversion(caretBlock, targetBlock);
          if (step) blocks.push(step);
        }
      }
    } else {
      const { blocks: touched, unsupportedLeaf } = collectTextblocks(
        doc,
        start,
        end,
      );
      const allConvertible =
        !unsupportedLeaf &&
        touched.length > 0 &&
        touched.every((block) => block.full) &&
        touched.every(
          (block) => blockFormatFor(block.node, block.ancestors) !== null,
        );
      if (allConvertible) {
        if (targetBlock.kind === "paragraph" || targetBlock.kind === "heading") {
          for (const block of touched) {
            const current = blockFormatFor(block.node, block.ancestors);
            if (!current || blockFormatEquals(current, targetBlock)) continue;
            const step = planTextblockConversion(block, targetBlock);
            if (step) blocks.push(step);
          }
        } else {
          blocks.push(...planWrapSteps(touched, targetBlock));
        }
      }
    }
  }

  if (!inline && blocks.length === 0) return null;
  return { inline, blocks };
}

function blockStepStart(step: PaintBlockStep): number {
  return step.action === "setTextblock" ? step.pos : step.from;
}

/**
 * Apply a paint plan to a transaction. Everything lands in the same
 * transaction, so one Ctrl+Z reverts a whole paint in a single step.
 */
export function applyPaintPlan(
  tr: Transaction,
  plan: PaintPlan,
  schema: Schema,
): Transaction {
  if (plan.inline) {
    const { from, to, add, remove } = plan.inline;
    for (const name of remove) {
      const markType = schema.marks[name];
      if (markType) tr.removeMark(from, to, markType);
    }
    for (const name of add) {
      const markType = schema.marks[name];
      if (markType) tr.addMark(from, to, markType.create());
    }
  }

  const steps = [...plan.blocks].sort(
    (a, b) => blockStepStart(b) - blockStepStart(a),
  );
  for (const step of steps) {
    if (step.action === "setTextblock") {
      if (step.target.kind === "paragraph") {
        const paragraph = schema.nodes.paragraph;
        if (paragraph) tr.setNodeMarkup(step.pos, paragraph);
      } else {
        const heading = schema.nodes.heading;
        if (heading) {
          tr.setNodeMarkup(step.pos, heading, { level: step.target.level });
        }
      }
      continue;
    }

    const { from, to, target } = step;
    const nodes: PMNode[] = [];
    tr.doc.slice(from, to).content.forEach((node) => nodes.push(node));
    if (nodes.length === 0) continue;

    let replacement: PMNode | null = null;
    if (target.kind === "blockquote") {
      const blockquote = schema.nodes.blockquote;
      if (blockquote) replacement = blockquote.create(null, nodes);
    } else if (target.kind === "taskList") {
      const taskList = schema.nodes.taskList;
      const taskItem = schema.nodes.taskItem;
      if (taskList && taskItem) {
        replacement = taskList.create(
          null,
          nodes.map((node) => taskItem.create({ checked: false }, node)),
        );
      }
    } else {
      const listType =
        target.kind === "orderedList"
          ? schema.nodes.orderedList
          : schema.nodes.bulletList;
      const listItem = schema.nodes.listItem;
      if (listType && listItem) {
        const attrs = target.kind === "orderedList" ? { start: 1 } : null;
        replacement = listType.create(
          attrs,
          nodes.map((node) => listItem.create(null, node)),
        );
      }
    }
    if (replacement) tr.replaceWith(from, to, replacement);
  }

  return tr;
}

export type FormatShortcutAction = "copy" | "paste";

export interface FormatShortcutInput {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

/**
 * Keyboard format copy/paste: Windows/Linux `Ctrl+Alt+Shift+C/V`, macOS
 * `⌃⌘⇧C/V` (Control+Command+Shift, no Option). `Ctrl/Cmd+Shift+V` plain-text
 * paste never matches.
 */
export function formatShortcutAction(
  input: FormatShortcutInput,
): FormatShortcutAction | null {
  if (!input.shiftKey) return null;
  if (!input.ctrlKey && !input.metaKey) return null;
  const windowsLinux = input.ctrlKey && input.altKey && !input.metaKey;
  const macOS = input.ctrlKey && input.metaKey && !input.altKey;
  if (!windowsLinux && !macOS) return null;
  const key = input.key.toLowerCase();
  if (key === "c") return "copy";
  if (key === "v") return "paste";
  return null;
}
