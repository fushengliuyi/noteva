import type { ExternalDropTarget } from "../core/dragImport";

interface ExternalDropLayerProps {
  /** Full-page dashed frame (also kept briefly while releasing after drop). */
  active: boolean;
  target: ExternalDropTarget | null;
  /** Sidebar target label; shown next to the pointer. */
  chip: string | null;
  pointer?: { x: number; y: number } | null;
  /** Main-area hint, shown only when there is no sidebar target. */
  pill: string | null;
  /** Drop release fade-out (160 ms; skipped for reduced motion). */
  releasing?: boolean;
  ripple: { id: number; x: number; y: number } | null;
  reducedMotion?: boolean;
}

const CHIP_HEIGHT = 28;

function clampChip(
  pointer: { x: number; y: number },
  text: string,
): { left: number; top: number } {
  const vw = typeof window !== "undefined" ? window.innerWidth || 1280 : 1280;
  const vh = typeof window !== "undefined" ? window.innerHeight || 720 : 720;
  // Estimate width from the label length; CSS caps it at 60vw. This only
  // decides flipping/clamping, so a small error is harmless and avoids layout
  // reads on every rAF-coalesced pointer move.
  const width = Math.min(vw * 0.6, text.length * 12 + 28);
  let left = pointer.x + 14;
  let top = pointer.y + 18;
  if (left + width > vw - 8) left = pointer.x - 14 - width;
  if (top + CHIP_HEIGHT > vh - 8) top = pointer.y - 18 - CHIP_HEIGHT;
  left = Math.max(8, Math.min(left, Math.max(8, vw - 8 - width)));
  top = Math.max(8, Math.min(top, Math.max(8, vh - 8 - CHIP_HEIGHT)));
  return { left, top };
}

/**
 * Decorative overlay for external OS drags. Fixed-position, pointer-events:
 * none and aria-hidden; never touches the Sidebar DOM.
 */
export function ExternalDropLayer({
  active,
  target,
  chip,
  pointer = null,
  pill,
  releasing = false,
  ripple,
  reducedMotion = false,
}: ExternalDropLayerProps) {
  const showChip = active && chip !== null && pointer !== null;
  const showRipple = ripple !== null && !reducedMotion;
  if (!active && !showRipple) return null;
  const chipPos = showChip && pointer && chip ? clampChip(pointer, chip) : null;
  return (
    <>
      {active && (
        <div
          className={`drop-overlay${releasing ? " is-releasing" : ""}`}
          data-drop-target={target?.kind ?? "none"}
          aria-hidden="true"
        >
          {pill !== null && (
            <div className="drop-overlay-box external-drop-pill">{pill}</div>
          )}
        </div>
      )}
      {showChip && chipPos && chip && (
        <div
          className="external-drop-chip"
          aria-hidden="true"
          style={{
            transform: `translate3d(${chipPos.left}px, ${chipPos.top}px, 0)`,
          }}
        >
          {chip}
        </div>
      )}
      {showRipple && ripple && (
        <div
          key={ripple.id}
          className="external-drop-ripple"
          aria-hidden="true"
          style={{ left: ripple.x, top: ripple.y }}
        />
      )}
    </>
  );
}
