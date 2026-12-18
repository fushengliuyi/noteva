import {
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import { NodeSelection } from "@tiptap/pm/state";
import type { EditorInstance } from "./helpers";
import type { ImageBarState, ImageViewerState } from "./types";

export interface ImageOverlayApi {
  imageBar: ImageBarState | null;
  setImageBar: Dispatch<SetStateAction<ImageBarState | null>>;
  imageViewer: ImageViewerState | null;
  setImageViewer: Dispatch<SetStateAction<ImageViewerState | null>>;
  lightboxRef: MutableRefObject<HTMLDivElement | null>;
  syncImageBar: (instance: EditorInstance) => void;
  setImageWidth: (width: string | null) => void;
  copyViewerImage: () => Promise<void>;
}

export function useImageOverlay(
  editorRef: MutableRefObject<EditorInstance | null>,
): ImageOverlayApi {
  /** Selected image: width bar anchored below it, and the full-screen viewer. */
  const [imageBar, setImageBar] = useState<ImageBarState | null>(null);
  const [imageViewer, setImageViewer] = useState<ImageViewerState | null>(null);
  const lightboxRef = useRef<HTMLDivElement | null>(null);

  /** Show the image width bar whenever a whole image node is selected. */
  const syncImageBar = (instance: EditorInstance) => {
    const { selection } = instance.state;
    if (
      !instance.isEditable ||
      !(selection instanceof NodeSelection) ||
      selection.node.type.name !== "image"
    ) {
      setImageBar((prev) => (prev ? null : prev));
      return;
    }
    const node = selection.node;
    try {
      const dom = instance.view.nodeDOM(selection.from);
      const rect = dom instanceof HTMLElement ? dom.getBoundingClientRect() : null;
      // Scrolled out of view: drop the bar instead of leaving it floating.
      if (rect && (rect.bottom < 0 || rect.top > window.innerHeight)) {
        setImageBar(null);
        return;
      }
      const coords = instance.view.coordsAtPos(selection.from);
      const top = Math.min(
        (rect?.bottom ?? coords.bottom) + 8,
        window.innerHeight - 54,
      );
      const left = Math.max(
        12,
        Math.min(rect?.left ?? coords.left, window.innerWidth - 320),
      );
      setImageBar({
        pos: selection.from,
        top,
        left,
        width: (node.attrs.width as string | null) ?? null,
        src: String(node.attrs.src ?? ""),
        alt: String(node.attrs.alt ?? ""),
      });
    } catch {
      setImageBar(null);
    }
  };

  // Lightbox: wheel zooms without scrolling the page, Esc closes, +/- zoom.
  useEffect(() => {
    if (!imageViewer) return;
    const el = lightboxRef.current;
    const bump = (delta: number) => {
      setImageViewer((prev) =>
        prev
          ? {
              ...prev,
              zoom: Math.min(
                4,
                Math.max(0.4, Math.round((prev.zoom + delta) * 100) / 100),
              ),
            }
          : prev,
      );
    };
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      bump(e.deltaY < 0 ? 0.1 : -0.1);
    };
    el?.addEventListener("wheel", onWheel, { passive: false });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setImageViewer(null);
      } else if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        bump(0.2);
      } else if (e.key === "-") {
        e.preventDefault();
        bump(-0.2);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      el?.removeEventListener("wheel", onWheel);
      window.removeEventListener("keydown", onKey, true);
    };
    // Re-attach only when the viewer opens/closes or the image changes; the
    // zoom button handlers already use functional updates.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [imageViewer?.src]);

  /** Width 100% clears the attribute, so default images stay plain Markdown. */
  const setImageWidth = (width: string | null) => {
    const instance = editorRef.current;
    if (!instance || !imageBar) return;
    const node = instance.state.doc.nodeAt(imageBar.pos);
    if (!node || node.type.name !== "image") return;
    const { tr } = instance.state;
    tr.setNodeMarkup(imageBar.pos, undefined, { ...node.attrs, width });
    instance.view.dispatch(tr);
    setImageBar((prev) => (prev ? { ...prev, width } : prev));
  };

  const copyViewerImage = async () => {
    if (!imageViewer) return;
    try {
      const response = await fetch(imageViewer.src);
      const blob = await response.blob();
      const type = blob.type || "image/png";
      if (typeof ClipboardItem === "undefined") return;
      await navigator.clipboard.write([new ClipboardItem({ [type]: blob })]);
    } catch {
      // Clipboard image writes need a secure context and permission; ignore.
    } finally {
      setImageViewer(null);
    }
  };

  return {
    imageBar,
    setImageBar,
    imageViewer,
    setImageViewer,
    lightboxRef,
    syncImageBar,
    setImageWidth,
    copyViewerImage,
  };
}
