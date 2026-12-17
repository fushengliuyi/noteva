import { useCallback, useEffect, useRef, useState } from "react";
import {
  clampSplitRatio,
  SPLIT_RATIO_DEFAULT,
} from "../core/paneLayout";

interface SplitDividerProps {
  ratio: number;
  /** The grid element whose width defines the ratio while dragging. */
  containerRef: React.RefObject<HTMLElement | null>;
  onRatioChange: (ratio: number) => void;
  onRatioCommit?: (ratio: number) => void;
}

/**
 * Draggable 1px divider between the two editor panes. Follows the pointer with
 * the same interaction as PanelResizer, clamps the left pane to 20%–80% and
 * resets to an even split on double-click.
 */
export function SplitDivider({
  ratio,
  containerRef,
  onRatioChange,
  onRatioCommit,
}: SplitDividerProps) {
  const [dragging, setDragging] = useState(false);
  const latestRatioRef = useRef(ratio);
  latestRatioRef.current = ratio;

  const ratioAtClientX = useCallback(
    (clientX: number): number => {
      const rect = containerRef.current?.getBoundingClientRect();
      if (!rect || rect.width <= 0) return latestRatioRef.current;
      return clampSplitRatio((clientX - rect.left) / rect.width);
    },
    [containerRef],
  );

  const handlePointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      event.preventDefault();
      event.stopPropagation();
      setDragging(true);
    },
    [],
  );

  const handleDoubleClick = useCallback(() => {
    onRatioChange(SPLIT_RATIO_DEFAULT);
    onRatioCommit?.(SPLIT_RATIO_DEFAULT);
  }, [onRatioChange, onRatioCommit]);

  useEffect(() => {
    if (!dragging) return;
    const previousCursor = document.body.style.cursor;
    const previousSelect = document.body.style.userSelect;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";

    const onPointerMove = (event: PointerEvent) => {
      const next = ratioAtClientX(event.clientX);
      latestRatioRef.current = next;
      onRatioChange(next);
    };
    const onPointerUp = () => {
      document.body.style.cursor = previousCursor;
      document.body.style.userSelect = previousSelect;
      setDragging(false);
      onRatioCommit?.(latestRatioRef.current);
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
  }, [dragging, onRatioChange, onRatioCommit, ratioAtClientX]);

  return (
    <div
      className={`split-divider${dragging ? " is-dragging" : ""}`}
      onPointerDown={handlePointerDown}
      onDoubleClick={handleDoubleClick}
      role="separator"
      aria-orientation="vertical"
      aria-label="调整分屏宽度"
      aria-valuemin={20}
      aria-valuemax={80}
      aria-valuenow={Math.round(ratio * 100)}
      title="拖拽调整分屏比例，双击恢复均分"
    >
      <span className="split-divider-line" />
    </div>
  );
}
