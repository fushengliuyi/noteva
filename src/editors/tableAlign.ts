import type { ResolvedPos } from "@tiptap/pm/model";
import type { EditorState, Transaction } from "@tiptap/pm/state";

export type TableCellAlign = "left" | "center" | "right";

interface TableCellContext {
  cellDepth: number;
  tableDepth: number;
  columnIndex: number;
}

/**
 * Locate the table cell that contains `$from` and work out its column.
 *
 * `ResolvedPos.index(depth)` returns the index of the current position inside
 * the node at `depth`; for a cell, the column is its index inside the *row*,
 * which lives one level above the cell (`index(cellDepth - 1)`). Using
 * `index(cellDepth)` returns the index of the paragraph inside the cell
 * (normally 0), which is why aligning columns after the first one used to be
 * a no-op.
 */
export function tableCellContextAt($from: ResolvedPos): TableCellContext | null {
  let cellDepth = -1;
  let tableDepth = -1;
  for (let depth = $from.depth; depth >= 0; depth--) {
    const name = $from.node(depth).type.name;
    if (cellDepth < 0 && (name === "tableCell" || name === "tableHeader")) {
      cellDepth = depth;
    }
    if (name === "table") {
      tableDepth = depth;
      break;
    }
  }
  if (cellDepth < 0 || tableDepth < 0 || cellDepth < 1) return null;
  const columnIndex = $from.index(cellDepth - 1);
  return { cellDepth, tableDepth, columnIndex };
}

/**
 * Build a transaction that aligns every cell (header included) in the table
 * column containing the selection.
 *
 * `Node.forEach`'s callback is `(node, offsetInParent, index)`: the second
 * argument is a document offset, not the cell ordinal, so the column must be
 * matched against the third argument.
 *
 * Returns null when the selection is not inside a table or when no cell
 * actually changes.
 */
export function alignTableColumnTransaction(
  state: EditorState,
  align: TableCellAlign,
): Transaction | null {
  const { $from } = state.selection;
  const context = tableCellContextAt($from);
  if (!context) return null;

  const { tableDepth, columnIndex } = context;
  const tablePos = $from.before(tableDepth);
  const tableNode = $from.node(tableDepth);
  const nextTextAlign = align === "left" ? null : align;

  let tr = state.tr;
  let changed = false;
  tableNode.forEach((row, rowOffset) => {
    const rowPos = tablePos + 1 + rowOffset;
    row.forEach((cell, cellOffset, cellIndex) => {
      if (cellIndex !== columnIndex) return;
      if (cell.type.name !== "tableCell" && cell.type.name !== "tableHeader") {
        return;
      }
      if ((cell.attrs.textAlign ?? null) === nextTextAlign) return;
      const cellPos = rowPos + 1 + cellOffset;
      tr = tr.setNodeMarkup(cellPos, undefined, {
        ...cell.attrs,
        textAlign: nextTextAlign,
      });
      changed = true;
    });
  });
  return changed ? tr : null;
}