import { useCallback, useEffect, useRef, useState } from "react";

export type PanelResizeEdge = "left" | "right";

interface PanelResizerProps {
  /** Edge of the panel the handle sits on: right edge for the left sidebar, left edge for the right drawer. */
  edge: PanelResizeEdge;
  width: number;
  minWidth: number;
  maxWidth: number;
  onResize: (width: number) => void;
  onResizeEnd: (width: number) => void;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/**
 * Vertical drag handle between a panel and the editor canvas.
 * Dragging the left sidebar's handle grows/shrinks it with the cursor;
 * dragging the right drawer's handle grows it toward the left.
 */
export function PanelResizer({
  edge,
  width,
  minWidth,
  maxWidth,
  onResize,
  onResizeEnd,
}: PanelResizerProps) {
  const [dragging, setDragging] = useState(false);
  const startXRef = useRef(0);
  const startWidthRef = useRef(width);
  const latestWidthRef = useRef(width);
  latestWidthRef.current = width;

  const handlePointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      event.preventDefault();
      event.stopPropagation();
      startXRef.current = event.clientX;
      startWidthRef.current = latestWidthRef.current;
      setDragging(true);
    },
    [],
  );

  const handleDoubleClick = useCallback(() => {
    // Double-click resets to a sensible default width.
    const defaultWidth = edge === "right" ? 258 : 276;
    const next = clamp(defaultWidth, minWidth, maxWidth);
    onResize(next);
    onResizeEnd(next);
  }, [edge, minWidth, maxWidth, onResize, onResizeEnd]);

  useEffect(() => {
    if (!dragging) return;

    const previousCursor = document.body.style.cursor;
    const previousSelect = document.body.style.userSelect;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";

    const onPointerMove = (event: PointerEvent) => {
      const delta = event.clientX - startXRef.current;
      // Handle on the panel's right edge (left sidebar): dragging right widens it.
      // Handle on the panel's left edge (right drawer): dragging left widens it.
      const signedDelta = edge === "right" ? delta : -delta;
      const next = clamp(startWidthRef.current + signedDelta, minWidth, maxWidth);
      onResize(next);
    };

    const onPointerUp = () => {
      document.body.style.cursor = previousCursor;
      document.body.style.userSelect = previousSelect;
      setDragging(false);
      onResizeEnd(latestWidthRef.current);
    };

    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);

    return () => {
      document.body.style.cursor = previousCursor;
      document.body.style.userSelect = previousSelect;
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
    };
  }, [dragging, edge, minWidth, maxWidth, onResize, onResizeEnd]);

  return (
    <div
      className={`panel-resizer${dragging ? " is-dragging" : ""}`}
      onPointerDown={handlePointerDown}
      onDoubleClick={handleDoubleClick}
      role="separator"
      aria-orientation="vertical"
      aria-label={edge === "right" ? "调整文件栏宽度" : "调整右侧面板宽度"}
      title="拖拽调整宽度，双击恢复默认"
    >
      <span className="panel-resizer-indicator" />
    </div>
  );
}
