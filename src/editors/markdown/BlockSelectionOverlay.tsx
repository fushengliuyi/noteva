import { createPortal } from "react-dom";
import type { BlockSelectionRect } from "./types";

interface BlockSelectionOverlayProps {
  visible: boolean;
  rects: BlockSelectionRect[];
}

export function BlockSelectionOverlay({
  visible,
  rects,
}: BlockSelectionOverlayProps) {
  if (!visible) return null;
  return createPortal(
    <div className="block-selection-layer" aria-hidden="true">
      {rects.map((rect) => (
        <div
          key={`${rect.index}-${rect.pos}`}
          className="block-selection-rect"
          data-pos={rect.pos}
          style={{
            left: rect.left,
            top: rect.top,
            width: rect.width,
            height: rect.height,
          }}
        />
      ))}
    </div>,
    document.body,
  );
}
