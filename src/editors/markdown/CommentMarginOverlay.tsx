import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { getFoldedHeadingInfos } from "../extensions/HeadingFold";
import type { LocatedCommentEntry } from "./commentDecorations";
import type { EditorInstance } from "./helpers";

export interface MarkerRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

interface CommentMarginOverlayProps {
  editor: EditorInstance;
  entries: LocatedCommentEntry[];
  visible: boolean;
  activeCommentId: string | null;
  onHoverStart: (id: string, rect: MarkerRect, immediate: boolean) => void;
  onHoverEnd: () => void;
  onOpen: (id: string) => void;
}

interface MarkerPosition {
  id: string;
  label: string;
  left: number;
  top: number;
}

const MARKER_EDGE_GAP = 10;
const MARKER_MIN_LEFT = 8;

function isHiddenByFold(
  infos: ReturnType<typeof getFoldedHeadingInfos>,
  pmPos: number,
): boolean {
  for (const info of infos) {
    if (pmPos >= info.rangeStart && pmPos < info.rangeEnd) return true;
  }
  return false;
}

function entryPmPos(entry: LocatedCommentEntry): number | null {
  if (entry.kind === "document") return null;
  if (entry.kind === "block") {
    return entry.blockRange ? entry.blockRange.from : null;
  }
  return entry.ranges.length > 0 ? entry.ranges[0].from : null;
}

export function CommentMarginOverlay({
  editor,
  entries,
  visible,
  activeCommentId,
  onHoverStart,
  onHoverEnd,
  onOpen,
}: CommentMarginOverlayProps) {
  const [markers, setMarkers] = useState<MarkerPosition[]>([]);

  useEffect(() => {
    if (!visible) {
      setMarkers((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    if (entries.length === 0) {
      setMarkers((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    let frame = 0;
    const measure = () => {
      frame = 0;
      const view = editor.view;
      if (!view || editor.isDestroyed) return;
      const proseRect = view.dom.getBoundingClientRect();
      if (proseRect.width === 0 && proseRect.height === 0) {
        setMarkers((prev) => (prev.length === 0 ? prev : []));
        return;
      }
      const foldInfos = getFoldedHeadingInfos(editor.state);
      const docSize = editor.state.doc.content.size;
      const baseLeft = Math.min(
        window.innerWidth - 20,
        proseRect.right + MARKER_EDGE_GAP,
      );
      const raw: MarkerPosition[] = [];
      for (const entry of entries) {
        const label = `评论：${entry.label}`;
        if (entry.kind === "document") {
          const top = proseRect.top + 6;
          if (top >= 2 && top <= window.innerHeight - 12) {
            raw.push({ id: entry.id, label, left: baseLeft, top });
          }
          continue;
        }
        const pmPos = entryPmPos(entry);
        if (pmPos === null) continue;
        if (isHiddenByFold(foldInfos, pmPos)) continue;
        let coordsTop: number | null = null;
        try {
          const clamped = Math.max(0, Math.min(docSize, pmPos));
          const coords = view.coordsAtPos(clamped);
          coordsTop = coords.top;
        } catch {
          coordsTop = null;
        }
        if (coordsTop === null) continue;
        const top = coordsTop + 1;
        if (top < 2 || top > window.innerHeight - 12) continue;
        raw.push({ id: entry.id, label, left: baseLeft, top });
      }
      raw.sort((a, b) => a.top - b.top || (a.id < b.id ? -1 : 1));
      const placed: MarkerPosition[] = [];
      for (const marker of raw) {
        let left = marker.left;
        for (const other of placed) {
          if (
            Math.abs(other.top - marker.top) < 12 &&
            Math.abs(other.left - left) < 14
          ) {
            left = Math.max(MARKER_MIN_LEFT, other.left - 16);
          }
        }
        placed.push({ ...marker, left });
      }
      setMarkers((prev) => {
        if (prev.length === placed.length) {
          const same = prev.every((item, index) => {
            const next = placed[index];
            return (
              next &&
              item.id === next.id &&
              item.label === next.label &&
              Math.abs(item.left - next.left) < 0.5 &&
              Math.abs(item.top - next.top) < 0.5
            );
          });
          if (same) return prev;
        }
        return placed;
      });
    };
    const schedule = () => {
      if (frame) return;
      frame = window.requestAnimationFrame(measure);
    };
    const onTransaction = () => schedule();
    const onScroll = () => schedule();
    editor.on("transaction", onTransaction);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", schedule);
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(schedule);
      observer.observe(editor.view.dom);
      const parent = editor.view.dom.parentElement;
      if (parent) observer.observe(parent);
    }
    schedule();
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      editor.off("transaction", onTransaction);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", schedule);
      observer?.disconnect();
    };
  }, [editor, entries, visible]);

  if (!visible || markers.length === 0) return null;

  return createPortal(
    <div className="comment-margin-layer">
      {markers.map((marker) => (
        <button
          key={marker.id}
          type="button"
          className={`comment-margin-marker${
            activeCommentId === marker.id ? " is-active" : ""
          }`}
          style={{ left: marker.left, top: marker.top }}
          aria-label={marker.label}
          title={marker.label}
          onMouseEnter={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            onHoverStart(
              marker.id,
              {
                left: rect.left,
                top: rect.top,
                right: rect.right,
                bottom: rect.bottom,
              },
              false,
            );
          }}
          onMouseLeave={onHoverEnd}
          onFocus={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            onHoverStart(
              marker.id,
              {
                left: rect.left,
                top: rect.top,
                right: rect.right,
                bottom: rect.bottom,
              },
              true,
            );
          }}
          onBlur={onHoverEnd}
          onClick={() => onOpen(marker.id)}
        />
      ))}
    </div>,
    document.body,
  );
}
