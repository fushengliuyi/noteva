import type { Node as PMNode } from "@tiptap/pm/model";
import type { EditorState, Transaction } from "@tiptap/pm/state";
import { TextSelection } from "@tiptap/pm/state";

export const TABLE_DRAG_THRESHOLD_PX = 5;

export interface TableContext {
  tablePos: number;
  tableDepth: number;
  table: PMNode;
  rowIndex: number;
  colIndex: number;
  cellDepth: number;
}

/** All cells must be plain 1×1 cells; merged tables get no drag/insert controls. */
export function isRectangularTable(table: PMNode): boolean {
  if (!table || table.type.name !== "table") return false;
  const rowCount = table.childCount;
  if (rowCount <= 0) return false;
  const firstRow = table.child(0);
  const colCount = firstRow.childCount;
  if (colCount <= 0) return false;
  for (let rowIndex = 0; rowIndex < rowCount; rowIndex++) {
    const row = table.child(rowIndex);
    if (row.childCount !== colCount) return false;
    for (let colIndex = 0; colIndex < colCount; colIndex++) {
      const cell = row.child(colIndex);
      const name = cell.type.name;
      if (name !== "tableCell" && name !== "tableHeader") return false;
      const colspan = Number(cell.attrs.colspan ?? 1);
      const rowspan = Number(cell.attrs.rowspan ?? 1);
      if (colspan !== 1 || rowspan !== 1) return false;
    }
  }
  return true;
}

export function tableRowCount(table: PMNode): number {
  if (!table || table.type.name !== "table") return 0;
  return table.childCount;
}

export function tableColCount(table: PMNode): number {
  if (!table || table.type.name !== "table") return 0;
  const first = table.firstChild;
  return first ? first.childCount : 0;
}

export function isHeaderFixedRow(rowIndex: number): boolean {
  return rowIndex === 0;
}

export function tableContextAt(doc: PMNode, pos: number): TableContext | null {
  if (!Number.isFinite(pos) || pos < 0 || pos > doc.content.size) return null;
  let $pos;
  try {
    $pos = doc.resolve(pos);
  } catch {
    return null;
  }
  let cellDepth = -1;
  let tableDepth = -1;
  for (let depth = $pos.depth; depth >= 0; depth--) {
    const name = $pos.node(depth).type.name;
    if (cellDepth < 0 && (name === "tableCell" || name === "tableHeader")) {
      cellDepth = depth;
    }
    if (name === "table") {
      tableDepth = depth;
      break;
    }
  }
  if (cellDepth < 0 || tableDepth < 0 || cellDepth <= tableDepth) return null;
  const table = $pos.node(tableDepth);
  const tablePos = $pos.before(tableDepth);
  const cellPos = $pos.before(cellDepth);
  let rowIndex = -1;
  let colIndex = -1;
  table.forEach((row, rowOffset, rIndex) => {
    if (rowIndex >= 0) return;
    row.forEach((_cell, cellOffset, cIndex) => {
      if (rowIndex >= 0) return;
      const candidatePos = tablePos + 1 + rowOffset + 1 + cellOffset;
      if (candidatePos === cellPos) {
        rowIndex = rIndex;
        colIndex = cIndex;
      }
    });
  });
  if (rowIndex < 0 || colIndex < 0) return null;
  if (!isRectangularTable(table)) return null;
  return { tablePos, tableDepth, table, rowIndex, colIndex, cellDepth };
}

export function resolveRowDropTarget(input: {
  rowCount: number;
  fromRow: number;
  gapIndex: number;
}): number | null {
  const { rowCount, fromRow, gapIndex } = input;
  if (
    !Number.isFinite(rowCount) ||
    !Number.isFinite(fromRow) ||
    !Number.isFinite(gapIndex)
  ) {
    return null;
  }
  const rows = Math.trunc(rowCount);
  const from = Math.trunc(fromRow);
  if (rows < 2 || from < 1 || from >= rows) return null;
  const gap = Math.max(0, Math.min(rows, Math.trunc(gapIndex)));
  const raw = gap > from ? gap - 1 : gap;
  const target = Math.max(1, Math.min(rows - 1, raw));
  return target === from ? null : target;
}

export function resolveColumnDropTarget(input: {
  colCount: number;
  fromCol: number;
  gapIndex: number;
}): number | null {
  const { colCount, fromCol, gapIndex } = input;
  if (
    !Number.isFinite(colCount) ||
    !Number.isFinite(fromCol) ||
    !Number.isFinite(gapIndex)
  ) {
    return null;
  }
  const cols = Math.trunc(colCount);
  const from = Math.trunc(fromCol);
  if (cols < 2 || from < 0 || from >= cols) return null;
  const gap = Math.max(0, Math.min(cols, Math.trunc(gapIndex)));
  const raw = gap > from ? gap - 1 : gap;
  const target = Math.max(0, Math.min(cols - 1, raw));
  return target === from ? null : target;
}

function locateCell(
  table: PMNode,
  tablePos: number,
  rowIndex: number,
  colIndex: number,
): { cell: PMNode; cellPos: number } | null {
  if (
    rowIndex < 0 ||
    rowIndex >= table.childCount ||
    colIndex < 0 ||
    colIndex >= table.child(rowIndex).childCount
  ) {
    return null;
  }
  let rowOffset = 0;
  for (let r = 0; r < rowIndex; r++) {
    rowOffset += table.child(r).nodeSize;
  }
  const row = table.child(rowIndex);
  const rowPos = tablePos + 1 + rowOffset;
  let cellOffset = 0;
  for (let c = 0; c < colIndex; c++) {
    cellOffset += row.child(c).nodeSize;
  }
  const cell = row.child(colIndex);
  return { cell, cellPos: rowPos + 1 + cellOffset };
}

function textblocksInCell(
  cell: PMNode,
  cellPos: number,
): Array<{ startPos: number; contentSize: number }> {
  const blocks: Array<{ startPos: number; contentSize: number }> = [];
  cell.descendants((node, localPos) => {
    if (node.isTextblock) {
      // localPos is relative to the cell content start (cellPos + 1).
      blocks.push({
        startPos: cellPos + 1 + localPos + 1,
        contentSize: node.content.size,
      });
    }
    return true;
  });
  return blocks;
}

interface SelectionHint {
  blockIndex: number;
  offset: number;
  rowIndex: number;
  colIndex: number;
}

function selectionHint(
  state: EditorState,
  tablePos: number,
  table: PMNode,
  rowIndex: number,
  colIndex: number,
): SelectionHint | null {
  if (!(state.selection instanceof TextSelection)) return null;
  const context = tableContextAt(state.doc, state.selection.from);
  if (!context || context.tablePos !== tablePos) return null;
  if (context.rowIndex !== rowIndex || context.colIndex !== colIndex) return null;
  const located = locateCell(table, tablePos, rowIndex, colIndex);
  if (!located) return null;
  const blocks = textblocksInCell(located.cell, located.cellPos);
  const from = state.selection.from;
  let blockIndex = -1;
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (from >= block.startPos && from <= block.startPos + block.contentSize) {
      blockIndex = i;
      break;
    }
  }
  if (blockIndex < 0) return null;
  return {
    blockIndex,
    offset: from - blocks[blockIndex].startPos,
    rowIndex,
    colIndex,
  };
}

function cellTextSelection(
  doc: PMNode,
  table: PMNode,
  tablePos: number,
  rowIndex: number,
  colIndex: number,
  hint: SelectionHint | null,
): TextSelection | null {
  const located = locateCell(table, tablePos, rowIndex, colIndex);
  if (!located) return null;
  const blocks = textblocksInCell(located.cell, located.cellPos);
  if (blocks.length === 0) return null;
  const block = blocks[Math.max(0, Math.min(blocks.length - 1, hint ? hint.blockIndex : 0))];
  const rawOffset = hint ? hint.offset : 0;
  const offset = Math.max(0, Math.min(block.contentSize, rawOffset));
  try {
    return TextSelection.create(doc, block.startPos + offset) as TextSelection;
  } catch {
    try {
      return TextSelection.near(doc.resolve(block.startPos), 1) as TextSelection;
    } catch {
      return null;
    }
  }
}

function tableAtNode(doc: PMNode, tablePos: number): PMNode | null {
  if (!Number.isFinite(tablePos) || tablePos < 0) return null;
  let node: PMNode | null = null;
  try {
    node = doc.nodeAt(tablePos);
  } catch {
    node = null;
  }
  if (!node || node.type.name !== "table") return null;
  return node;
}

function replaceTable(
  state: EditorState,
  tablePos: number,
  table: PMNode,
  newTable: PMNode,
  targetRow: number,
  targetCol: number,
  hint: SelectionHint | null,
): Transaction | null {
  if (tablePos + table.nodeSize > state.doc.content.size) return null;
  const tr = state.tr.replaceWith(tablePos, tablePos + table.nodeSize, newTable);
  const selection = cellTextSelection(
    tr.doc,
    newTable,
    tablePos,
    targetRow,
    targetCol,
    hint,
  );
  if (!selection) return null;
  tr.setSelection(selection);
  return tr;
}

function validRowRange(table: PMNode, rowIndex: number): boolean {
  return (
    Number.isFinite(rowIndex) &&
    Number.isInteger(rowIndex) &&
    rowIndex >= 0 &&
    rowIndex < table.childCount
  );
}

function validColRange(table: PMNode, colIndex: number): boolean {
  return (
    Number.isFinite(colIndex) &&
    Number.isInteger(colIndex) &&
    colIndex >= 0 &&
    colIndex < tableColCount(table)
  );
}

export function moveRowTransaction(
  state: EditorState,
  tablePos: number,
  fromRow: number,
  toRow: number,
): Transaction | null {
  const table = tableAtNode(state.doc, tablePos);
  if (!table || !isRectangularTable(table)) return null;
  const rowCount = tableRowCount(table);
  const colCount = tableColCount(table);
  if (!validRowRange(table, fromRow) || !validRowRange(table, toRow)) return null;
  if (fromRow < 1 || toRow < 1 || fromRow === toRow) return null;
  // A row move preserves the selected column as well as the text offset.
  let preserved: SelectionHint | null = null;
  if (state.selection instanceof TextSelection) {
    const context = tableContextAt(state.doc, state.selection.from);
    if (
      context &&
      context.tablePos === tablePos &&
      context.rowIndex === fromRow &&
      context.colIndex >= 0 &&
      context.colIndex < colCount
    ) {
      preserved = selectionHint(state, tablePos, table, fromRow, context.colIndex);
    }
  }
  const rows: PMNode[] = [];
  for (let i = 0; i < rowCount; i++) {
    if (i !== fromRow) rows.push(table.child(i));
  }
  rows.splice(toRow, 0, table.child(fromRow));
  const newTable = table.type.create(table.attrs, rows);
  const targetCol = preserved ? preserved.colIndex : 0;
  return replaceTable(
    state,
    tablePos,
    table,
    newTable,
    toRow,
    targetCol,
    preserved,
  );
}

export function moveColumnTransaction(
  state: EditorState,
  tablePos: number,
  fromCol: number,
  toCol: number,
): Transaction | null {
  const table = tableAtNode(state.doc, tablePos);
  if (!table || !isRectangularTable(table)) return null;
  const rowCount = tableRowCount(table);
  const colCount = tableColCount(table);
  if (!validColRange(table, fromCol) || !validColRange(table, toCol)) return null;
  if (fromCol === toCol) return null;
  let preserved: SelectionHint | null = null;
  if (state.selection instanceof TextSelection) {
    const context = tableContextAt(state.doc, state.selection.from);
    if (
      context &&
      context.tablePos === tablePos &&
      context.colIndex === fromCol &&
      context.rowIndex >= 0 &&
      context.rowIndex < rowCount
    ) {
      preserved = selectionHint(
        state,
        tablePos,
        table,
        context.rowIndex,
        fromCol,
      );
    }
  }
  const newRows: PMNode[] = [];
  for (let r = 0; r < rowCount; r++) {
    const row = table.child(r);
    const cells: PMNode[] = [];
    for (let c = 0; c < colCount; c++) {
      if (c !== fromCol) cells.push(row.child(c));
    }
    cells.splice(toCol, 0, row.child(fromCol));
    newRows.push(row.type.create(row.attrs, cells));
  }
  const newTable = table.type.create(table.attrs, newRows);
  const targetRow = preserved ? preserved.rowIndex : 0;
  return replaceTable(
    state,
    tablePos,
    table,
    newTable,
    targetRow,
    toCol,
    preserved,
  );
}

export function insertRowBelowTransaction(
  state: EditorState,
  tablePos: number,
  rowIndex: number,
): Transaction | null {
  const table = tableAtNode(state.doc, tablePos);
  if (!table || !isRectangularTable(table)) return null;
  if (!validRowRange(table, rowIndex)) return null;
  const rowCount = tableRowCount(table);
  const colCount = tableColCount(table);
  const baseRow = table.child(0);
  const cellType = state.schema.nodes.tableCell;
  const cells: PMNode[] = [];
  for (let c = 0; c < colCount; c++) {
    cells.push(
      cellType.create(
        { textAlign: null, colwidth: null, colspan: 1, rowspan: 1 },
        state.schema.nodes.paragraph.create(),
      ),
    );
  }
  const newRow = baseRow.type.create({ ...baseRow.attrs }, cells);
  const rows: PMNode[] = [];
  for (let r = 0; r < rowCount; r++) rows.push(table.child(r));
  rows.splice(rowIndex + 1, 0, newRow);
  const newTable = table.type.create(table.attrs, rows);
  return replaceTable(
    state,
    tablePos,
    table,
    newTable,
    rowIndex + 1,
    0,
    null,
  );
}

export function insertColumnRightTransaction(
  state: EditorState,
  tablePos: number,
  colIndex: number,
): Transaction | null {
  const table = tableAtNode(state.doc, tablePos);
  if (!table || !isRectangularTable(table)) return null;
  if (!validColRange(table, colIndex)) return null;
  const rowCount = tableRowCount(table);
  const colCount = tableColCount(table);
  const newRows: PMNode[] = [];
  for (let r = 0; r < rowCount; r++) {
    const row = table.child(r);
    const cells: PMNode[] = [];
    for (let c = 0; c < colCount; c++) cells.push(row.child(c));
    const left = row.child(colIndex);
    cells.splice(
      colIndex + 1,
      0,
      left.type.create(
        { textAlign: null, colwidth: null, colspan: 1, rowspan: 1 },
        state.schema.nodes.paragraph.create(),
      ),
    );
    newRows.push(row.type.create(row.attrs, cells));
  }
  const newTable = table.type.create(table.attrs, newRows);
  return replaceTable(
    state,
    tablePos,
    table,
    newTable,
    0,
    colIndex + 1,
    null,
  );
}

export function moveTableSelectionTransaction(
  state: EditorState,
  dir: "up" | "down" | "left" | "right",
): Transaction | null {
  if (!(state.selection instanceof TextSelection)) return null;
  const context = tableContextAt(state.doc, state.selection.from);
  if (!context) return null;
  const { table, tablePos, rowIndex, colIndex } = context;
  if (!isRectangularTable(table)) return null;
  const rowCount = tableRowCount(table);
  const colCount = tableColCount(table);
  if (dir === "up") {
    if (rowIndex <= 1) return null;
    return moveRowTransaction(state, tablePos, rowIndex, rowIndex - 1);
  }
  if (dir === "down") {
    if (rowIndex >= rowCount - 1) return null;
    return moveRowTransaction(state, tablePos, rowIndex, rowIndex + 1);
  }
  if (dir === "left") {
    if (colIndex <= 0) return null;
    return moveColumnTransaction(state, tablePos, colIndex, colIndex - 1);
  }
  if (colIndex >= colCount - 1) return null;
  return moveColumnTransaction(state, tablePos, colIndex, colIndex + 1);
}

export function isEditableTableCellTarget(target: unknown): boolean {
  if (!target || typeof target !== "object") return false;
  const candidate = target as { closest?: unknown };
  if (typeof candidate.closest !== "function") return false;
  const closest = candidate.closest as (
    selector: string,
  ) => Element | null;
  try {
    if (
      closest.call(
        target,
        '[contenteditable="true"] td, [contenteditable="true"] th',
      )
    ) {
      return true;
    }
  } catch {
    return false;
  }
  // ProseMirror keeps contenteditable on its root element, so the keydown
  // target is usually that root (not the cell itself). Resolve the live DOM
  // selection inside the editable root and check whether it sits in a cell.
  try {
    const editableRoot = closest.call(target, '[contenteditable="true"]');
    if (!editableRoot) return false;
    const root = editableRoot as Element;
    if (
      typeof (root as Element & { querySelector?: unknown }).querySelector !==
        "function" ||
      !root.querySelector("table")
    ) {
      return false;
    }
    const doc = root.ownerDocument;
    const selection = doc?.getSelection?.() ?? null;
    const anchor = selection?.anchorNode ?? null;
    if (!anchor) return false;
    const anchorEl =
      anchor.nodeType === 1
        ? (anchor as Element)
        : (anchor.parentElement as Element | null);
    if (!anchorEl || !root.contains(anchorEl)) return false;
    const cell = anchorEl.closest("td, th");
    return Boolean(cell && root.contains(cell));
  } catch {
    return false;
  }
}
