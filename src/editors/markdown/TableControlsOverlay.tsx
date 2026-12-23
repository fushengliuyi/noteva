import type { PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import { GripHorizontal, GripVertical, Plus } from "lucide-react";
import type {
  TableColumnHandle,
  TableDragIndicator,
  TableDragState,
  TableInsertPlus,
  TableRowHandle,
} from "./useTableControls";

interface TableControlsOverlayProps {
  instanceId: number;
  rowHandle: TableRowHandle | null;
  colHandle: TableColumnHandle | null;
  plus: TableInsertPlus | null;
  drag: TableDragState | null;
  indicator: TableDragIndicator | null;
  onHandlePointerDown: (
    kind: "row" | "column",
    index: number,
    event: ReactPointerEvent<HTMLButtonElement>,
  ) => void;
  onInsertPlus: (kind: "row" | "column", index: number) => void;
}

/**
 * Body-portalled table drag handles, edge "+" controls and drop indicator.
 * Kept outside the ProseMirror DOM so React never competes with TipTap's
 * reconciliation of the table node view.
 */
export function TableControlsOverlay({
  instanceId,
  rowHandle,
  colHandle,
  plus,
  drag,
  indicator,
  onHandlePointerDown,
  onInsertPlus,
}: TableControlsOverlayProps) {
  if (typeof document === "undefined") return null;
  const rowDragging =
    drag?.kind === "row" &&
    drag.active &&
    !drag.cancelled &&
    drag.fromIndex === rowHandle?.index;
  const colDragging =
    drag?.kind === "column" &&
    drag.active &&
    !drag.cancelled &&
    drag.fromIndex === colHandle?.index;
  if (!rowHandle && !colHandle && !plus && !indicator) return null;

  return createPortal(
    <div
      className="table-controls-layer"
      data-table-controls-owner={instanceId}
    >
      {rowHandle && (
        <button
          type="button"
          className={`table-handle table-row-handle${
            rowDragging ? " is-dragging" : ""
          }`}
          style={{ left: rowHandle.left, top: rowHandle.top }}
          tabIndex={-1}
          aria-label={`拖动行 ${rowHandle.index + 1}`}
          title="拖动移动行（表头固定）"
          onPointerDown={(event) => {
            onHandlePointerDown("row", rowHandle.index, event);
            if (!event.defaultPrevented) {
              event.preventDefault();
              event.stopPropagation();
            }
          }}
        >
          <GripVertical size={14} aria-hidden="true" />
        </button>
      )}

      {colHandle && (
        <button
          type="button"
          className={`table-handle table-column-handle${
            colDragging ? " is-dragging" : ""
          }`}
          style={{ left: colHandle.left, top: colHandle.top }}
          tabIndex={-1}
          aria-label={`拖动列 ${colHandle.label}`}
          title="拖动移动列"
          onPointerDown={(event) => {
            onHandlePointerDown("column", colHandle.index, event);
            if (!event.defaultPrevented) {
              event.preventDefault();
              event.stopPropagation();
            }
          }}
        >
          <GripHorizontal size={14} aria-hidden="true" />
        </button>
      )}

      {plus && (
        <button
          type="button"
          className="table-insert-plus"
          style={{ left: plus.left, top: plus.top }}
          tabIndex={-1}
          aria-label={
            plus.kind === "row" ? "在下方插入一行" : "在右侧插入一列"
          }
          title={plus.kind === "row" ? "在下方插入一行" : "在右侧插入一列"}
          onPointerDown={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
          onClick={(event) => {
            event.stopPropagation();
            onInsertPlus(plus.kind, plus.index);
          }}
        >
          <Plus size={13} aria-hidden="true" />
        </button>
      )}

      {indicator && (
        <div
          className="table-drag-indicator"
          aria-hidden="true"
          style={{
            left: indicator.left,
            top: indicator.top,
            width: indicator.width,
            height: indicator.height,
          }}
        />
      )}
    </div>,
    document.body,
  );
}
