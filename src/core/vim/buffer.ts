import type { Node as ProseNode } from "@tiptap/pm/model";
import type { VimBuffer, VimBufferSelection, VimLine } from "./types";

const ATOM_PLACEHOLDER = "\uFFFC";

const CONTAINER_TYPES = new Set([
  "doc",
  "blockquote",
  "bulletList",
  "orderedList",
  "taskList",
  "listItem",
  "taskItem",
  "table",
  "tableRow",
]);

function displayText(node: ProseNode): string {
  let out = "";
  node.forEach((child) => {
    if (child.isText) {
      out += child.text ?? "";
    } else if (child.isLeaf) {
      out += ATOM_PLACEHOLDER;
    } else {
      out += displayText(child);
    }
  });
  return out;
}

function isTextblock(node: ProseNode): boolean {
  return node.isTextblock && node.type.name !== "codeBlock";
}

interface WalkContext {
  inBlockquote: boolean;
  listDepth: number;
  listItem: ProseNode | null;
  listItemFrom: number;
  listItemTo: number;
  topFrom: number;
  topTo: number;
}

function buildLines(doc: ProseNode): VimLine[] {
  const lines: VimLine[] = [];
  let tableCounter = 0;

  const pushLine = (line: Omit<VimLine, "index">) => {
    lines.push({ ...line, index: lines.length });
  };

  const walkTable = (
    table: ProseNode,
    tableFrom: number,
    ctx: WalkContext,
  ) => {
    const rows: { node: ProseNode; pos: number }[] = [];
    table.forEach((row, offset) => {
      rows.push({ node: row, pos: tableFrom + 1 + offset });
    });
    const colCount = Math.max(
      0,
      ...rows.map((r) =>
        r.node.childCount > 0 ? r.node.firstChild!.childCount : 0,
      ),
    );
    const tableId = ++tableCounter;
    rows.forEach((rowInfo, rowIndex) => {
      let col = 0;
      rowInfo.node.forEach((cell, cellOffset) => {
        const cellPos = rowInfo.pos + 1 + cellOffset;
        const cellFrom = cellPos;
        const cellTo = cellPos + cell.nodeSize;
        cell.forEach((block, blockOffset) => {
          const blockPos = cellPos + 1 + blockOffset;
          if (isTextblock(block)) {
            const from = blockPos + 1;
            const text = displayText(block);
            pushLine({
              kind: "table_cell",
              from,
              to: from + block.content.size,
              text,
              blockFrom: cellFrom,
              blockTo: cellTo,
              textblockFrom: blockPos,
              textblockTo: blockPos + block.nodeSize,
              nodeType: "paragraph",
              inBlockquote: ctx.inBlockquote,
              inListItem: ctx.listDepth > 0,
              listDepth: ctx.listDepth,
              isEmpty: text.length === 0,
              deletable: false,
              table: {
                tableFrom,
                tableTo: tableFrom + table.nodeSize,
                tableId,
                row: rowIndex,
                col,
                rowCount: rows.length,
                colCount,
              },
            });
          }
        });
        col += 1;
      });
    });
  };

  const visit = (
    parent: ProseNode,
    contentStart: number,
    ctx: WalkContext,
  ) => {
    parent.forEach((child, offset) => {
      const pos = contentStart + offset;
      const childEnd = pos + child.nodeSize;
      const nextCtx: WalkContext = {
        ...ctx,
        // Top-level authoring block boundary for nested paragraph nodes.
        topFrom: ctx.listDepth > 0 || ctx.inBlockquote ? ctx.topFrom : pos,
        topTo: ctx.listDepth > 0 || ctx.inBlockquote ? ctx.topTo : childEnd,
      };
      if (child.type.name === "table") {
        walkTable(child, pos, nextCtx);
        return;
      }
      if (child.type.name === "codeBlock") {
        const contentFrom = pos + 1;
        const text = child.textContent;
        const segments = text.split("\n");
        const lineCount = segments.length;
        let offsetInNode = 0;
        segments.forEach((segment, index) => {
          const from = contentFrom + offsetInNode;
          pushLine({
            kind: "code_line",
            from,
            to: from + segment.length,
            text: segment,
            blockFrom: nextCtx.topFrom,
            blockTo: nextCtx.topTo,
            textblockFrom: pos,
            textblockTo: childEnd,
            nodeType: "codeBlock",
            inBlockquote: nextCtx.inBlockquote,
            inListItem: nextCtx.listDepth > 0,
            listDepth: nextCtx.listDepth,
            isEmpty: segment.length === 0,
            deletable: true,
            code: {
              nodeFrom: pos,
              nodeTo: childEnd,
              lineIndex: index,
              lineCount,
            },
          });
          offsetInNode += segment.length + 1;
        });
        return;
      }
      if (isTextblock(child)) {
        const from = pos + 1;
        const text = displayText(child);
        const inBlockquote = nextCtx.inBlockquote;
        const inListItem = nextCtx.listDepth > 0;
        const nodeType = child.type.name;
        let kind: VimLine["kind"] = "paragraph";
        if (nodeType === "heading") kind = "heading";
        else if (inListItem) kind = "list_para";
        else if (inBlockquote) kind = "quote_para";
        const blockFrom = inListItem ? nextCtx.listItemFrom : nextCtx.topFrom;
        const blockTo = inListItem ? nextCtx.listItemTo : nextCtx.topTo;
        pushLine({
          kind,
          from,
          to: from + child.content.size,
          text,
          blockFrom,
          blockTo,
          textblockFrom: pos,
          textblockTo: childEnd,
          nodeType,
          inBlockquote,
          inListItem,
          listDepth: nextCtx.listDepth,
          isEmpty: text.length === 0,
          deletable: true,
        });
        return;
      }
      if (CONTAINER_TYPES.has(child.type.name)) {
        let nested: WalkContext = nextCtx;
        if (child.type.name === "blockquote") {
          nested = {
            ...nested,
            inBlockquote: true,
            topFrom: nextCtx.topFrom,
            topTo: nextCtx.topTo,
          };
        }
        if (
          child.type.name === "listItem" ||
          child.type.name === "taskItem"
        ) {
          nested = {
            ...nested,
            listDepth: nextCtx.listDepth + 1,
            listItem: child,
            listItemFrom: pos,
            listItemTo: childEnd,
            topFrom: pos,
            topTo: childEnd,
          };
        }
        visit(child, pos + 1, nested);
        return;
      }
      // Leaf non-textblock block: atom row.
      pushLine({
        kind: "atom",
        from: pos + 1,
        to: pos + 1,
        text: ATOM_PLACEHOLDER,
        blockFrom: nextCtx.topFrom,
        blockTo: nextCtx.topTo,
        textblockFrom: pos,
        textblockTo: childEnd,
        nodeType: child.type.name,
        inBlockquote: nextCtx.inBlockquote,
        inListItem: nextCtx.listDepth > 0,
        listDepth: nextCtx.listDepth,
        isEmpty: false,
        deletable: true,
      });
    });
  };

  visit(doc, 0, {
    inBlockquote: false,
    listDepth: 0,
    listItem: null,
    listItemFrom: 0,
    listItemTo: 0,
    topFrom: 0,
    topTo: 0,
  });
  return lines;
}

export interface BuildVimBufferOptions {
  cursor?: number;
  selection?: VimBufferSelection;
  editable?: boolean;
  codeIndent?: string;
}

export function buildVimBuffer(
  doc: ProseNode,
  options: BuildVimBufferOptions = {},
): VimBuffer {
  const lines = buildLines(doc);
  const fallbackSelection: VimBufferSelection = {
    from: 1,
    to: 1,
    anchor: 1,
    head: 1,
    empty: true,
  };
  const selection = options.selection ?? fallbackSelection;
  const rawCursor = options.cursor ?? selection.head;
  const cursor = clampToBuffer(lines, rawCursor, false);
  return {
    lines,
    docSize: doc.content.size,
    selection,
    cursor,
    editable: options.editable ?? true,
    codeIndent: options.codeIndent,
  };
}

/** Find the line containing a document position. */
export function lineIndexAtPosition(lines: VimLine[], pos: number): number {
  if (lines.length === 0) return -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.kind === "atom") {
      if (pos >= line.blockFrom && pos <= line.blockTo) return i;
      continue;
    }
    if (pos >= line.from && pos <= line.to) return i;
    if (i === 0 && pos < line.from) return 0;
  }
  // Position in block boundary gaps: prefer the closest preceding line end.
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (pos >= lines[i].from) return i;
  }
  return 0;
}

export function lineAt(lines: VimLine[], pos: number): VimLine {
  const index = lineIndexAtPosition(lines, pos);
  return lines[Math.max(0, index)] ?? lines[0];
}

export function lineIndexOf(lines: VimLine[], line: VimLine): number {
  return lines.indexOf(line);
}

export function clampNormalPosition(line: VimLine, pos: number): number {
  if (line.kind === "atom") return line.from;
  if (line.to <= line.from) return line.from;
  return Math.min(Math.max(pos, line.from), line.to - 1);
}

export function clampInsertPosition(line: VimLine, pos: number): number {
  if (line.kind === "atom") return line.from;
  return Math.min(Math.max(pos, line.from), line.to);
}

export function clampToBuffer(
  lines: VimLine[],
  pos: number,
  insert: boolean,
): number {
  if (lines.length === 0) return pos;
  const index = Math.max(0, lineIndexAtPosition(lines, pos));
  const line = lines[index];
  return insert
    ? clampInsertPosition(line, pos)
    : clampNormalPosition(line, pos);
}

/** First non-whitespace position of a line (or line start when all blank). */
export function firstNonBlank(line: VimLine): number {
  if (line.kind === "atom") return line.from;
  const match = /\S/.exec(line.text);
  if (!match) return line.from;
  return line.from + match.index;
}

export function lineColumn(line: VimLine, pos: number): number {
  return Math.max(0, Math.min(pos - line.from, line.text.length));
}

export function isLineBlank(line: VimLine): boolean {
  return line.kind !== "atom" && line.text.trim().length === 0;
}

/** Whether a line is a soft boundary that blocks cross-line char moves. */
export function isBoundaryLine(line: VimLine): boolean {
  return line.kind === "atom" || !!line.table;
}

export function canUseBlockOp(line: VimLine): boolean {
  return line.kind !== "table_cell";
}

export function isTableLine(line: VimLine): boolean {
  return line.kind === "table_cell";
}

export function isAtomLine(line: VimLine): boolean {
  return line.kind === "atom";
}

export function isCodeLine(line: VimLine): boolean {
  return line.kind === "code_line";
}

/** Delete range for a linewise delete of one line (dd/cc). */
export function lineDeleteRange(line: VimLine): { from: number; to: number } {
  return { from: line.textblockFrom, to: line.textblockTo };
}

/** Range covering the full textblock content for linewise y/x. */
export function textblockContentRange(line: VimLine): {
  from: number;
  to: number;
} {
  return { from: line.from, to: line.to };
}

/**
 * Combined deletion range for one or more logical lines inside a single code
 * block, including exactly one newline so the block node itself is kept.
 */
export function codeLineRange(
  lines: VimLine[],
  startIndex: number,
  endIndex: number,
): { from: number; to: number } | null {
  const a = Math.min(startIndex, endIndex);
  const b = Math.max(startIndex, endIndex);
  const first = lines[a];
  const last = lines[b];
  if (!first?.code || !last?.code) return null;
  if (first.code.nodeFrom !== last.code.nodeFrom) return null;
  for (let i = a; i <= b; i += 1) {
    const line = lines[i];
    if (!line?.code || line.code.nodeFrom !== first.code.nodeFrom) return null;
  }
  const endsWithFinalLine = last.code.lineIndex >= last.code.lineCount - 1;
  const startsWithFirstLine = first.code.lineIndex <= 0;
  if (!endsWithFinalLine) {
    return { from: first.from, to: last.to + 1 };
  }
  if (!startsWithFirstLine) {
    return { from: first.from - 1, to: last.to };
  }
  return { from: first.from, to: last.to };
}

export function linewiseText(line: VimLine): string {
  return line.kind === "atom" ? "" : line.text;
}

export function nextLineIndex(
  buffer: VimBuffer,
  index: number,
  delta: number,
): number {
  const count = buffer.lines.length;
  if (count === 0) return -1;
  return Math.max(0, Math.min(count - 1, index + delta));
}

export function findLineByBlockPos(
  lines: VimLine[],
  pos: number,
): number {
  const exact = lines.findIndex(
    (line) => pos >= line.textblockFrom && pos < line.textblockTo,
  );
  if (exact >= 0) return exact;
  return lineIndexAtPosition(lines, pos);
}

export function rangeFromLines(
  lines: VimLine[],
  startIndex: number,
  endIndex: number,
): { from: number; to: number } {
  const a = Math.min(startIndex, endIndex);
  const b = Math.max(startIndex, endIndex);
  const first = lines[a];
  const last = lines[b];
  return { from: first.textblockFrom, to: last.textblockTo };
}

export function buildLinewiseRegisterText(
  lines: VimLine[],
  startIndex: number,
  endIndex: number,
): string {
  const a = Math.min(startIndex, endIndex);
  const b = Math.max(startIndex, endIndex);
  return lines
    .slice(a, b + 1)
    .map((line) => linewiseText(line))
    .join("\n");
}
