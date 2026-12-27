import {
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import { isKeyRecording } from "../../core/keyRecording";
import { NodeSelection } from "@tiptap/pm/state";
import { pushToast } from "../../core/toastStore";
import { copyDocumentImageToClipboard } from "../../core/imageClipboard";
import { withViewerMode, withZoomStep } from "../../core/imageViewer";
import { ipc } from "../../ipc/bridge";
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
  docPath?: string | null,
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
        mdSrc: (node.attrs.mdSrc as string | null | undefined) ?? null,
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
        prev ? withZoomStep(prev, delta) : prev,
      );
    };
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      bump(e.deltaY < 0 ? 0.1 : -0.1);
    };
    el?.addEventListener("wheel", onWheel, { passive: false });
    const onKey = (e: KeyboardEvent) => {
      if (isKeyRecording()) return;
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
    const onResize = () => {
      setImageViewer((prev) => {
        if (
          !prev ||
          prev.mode !== "fit" ||
          !prev.naturalWidth ||
          !prev.naturalHeight
        ) {
          return prev;
        }
        return withViewerMode(
          prev,
          "fit",
          window.innerWidth,
          window.innerHeight,
        );
      });
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", onResize);
    return () => {
      el?.removeEventListener("wheel", onWheel);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onResize);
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
    const viewer = imageViewer;
    // The lightbox does not carry a width attribute; look the matching image
    // node up so the restored node keeps its original width.
    let width: string | null = null;
    let matchedNode = false;
    editorRef.current?.state.doc.descendants((node) => {
      if (matchedNode) return false;
      if (node.type.name !== "image") return true;
      const attrs = node.attrs as Record<string, unknown>;
      const nodeMdSrc = typeof attrs.mdSrc === "string" ? attrs.mdSrc : null;
      const nodeSrc = typeof attrs.src === "string" ? attrs.src : "";
      const sameMdSrc = Boolean(viewer.mdSrc && nodeMdSrc === viewer.mdSrc);
      const sameSrc = Boolean(viewer.src && nodeSrc && nodeSrc === viewer.src);
      if (!sameMdSrc && !sameSrc) return true;
      matchedNode = true;
      width =
        typeof attrs.width === "string" && attrs.width ? attrs.width : null;
      return false;
    });
    if (
      !matchedNode &&
      imageBar &&
      ((viewer.mdSrc !== null && imageBar.mdSrc === viewer.mdSrc) ||
        (viewer.src && imageBar.src === viewer.src))
    ) {
      width = imageBar.width;
    }

    const result = await copyDocumentImageToClipboard(
      { src: viewer.src, mdSrc: viewer.mdSrc, alt: viewer.alt, width },
      {
        docPath: docPath ?? null,
        isDesktop: ipc.isDesktopRuntime,
        readImageDataUrl: (path, relPath) =>
          ipc.readImageDataUrl(path, relPath),
        copyImageToClipboard: (path, relPath) =>
          ipc.copyImageToClipboard(path, relPath),
      },
    );
    if (result.status === "copied") {
      pushToast({
        message: result.message,
        type: result.method === "html-fallback" ? "info" : "success",
      });
      setImageViewer((prev) =>
        prev && prev.src === viewer.src ? null : prev,
      );
    } else if (result.status === "remote") {
      pushToast({ message: result.message, type: "info" });
    } else {
      pushToast({ message: `复制图片失败：${result.message}`, type: "error" });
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
