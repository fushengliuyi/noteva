import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import type { ImageBarState, ImageViewerState } from "./types";

interface ImageOverlayProps {
  imageBar: ImageBarState | null;
  imageViewer: ImageViewerState | null;
  lightboxRef: MutableRefObject<HTMLDivElement | null>;
  readOnly: boolean;
  setImageWidth: (width: string | null) => void;
  setImageViewer: Dispatch<SetStateAction<ImageViewerState | null>>;
  copyViewerImage: () => Promise<void>;
}

export function ImageOverlay({
  imageBar,
  imageViewer,
  lightboxRef,
  readOnly,
  setImageWidth,
  setImageViewer,
  copyViewerImage,
}: ImageOverlayProps) {
  return (
    <>
      {createPortal(
        imageBar && !readOnly ? (
          <div
            className="image-width-bar"
            style={{ top: imageBar.top, left: imageBar.left }}
          >
            <span className="image-width-label">宽度</span>
            {(
              [
                ["25%", "25%"],
                ["50%", "50%"],
                ["75%", "75%"],
                ["100%", null],
              ] as Array<[string, string | null]>
            ).map(([label, value]) => (
              <button
                key={label}
                type="button"
                className={
                  imageBar.width === value ||
                  (value === null && imageBar.width === null)
                    ? "active"
                    : ""
                }
                onClick={() => setImageWidth(value)}
              >
                {label}
              </button>
            ))}
            <span className="image-width-divider" />
            <button
              type="button"
              onClick={() =>
                setImageViewer({
                  src: imageBar.src,
                  alt: imageBar.alt,
                  zoom: 1,
                })
              }
            >
              查看大图
            </button>
          </div>
        ) : null,
        document.body,
      )}

      {createPortal(
        imageViewer ? (
          <div
            className="image-lightbox"
            ref={lightboxRef}
            onClick={() => setImageViewer(null)}
          >
            <div
              className="image-lightbox-stage"
              onClick={(e) => e.stopPropagation()}
            >
              <img
                src={imageViewer.src}
                alt={imageViewer.alt}
                draggable={false}
                style={{ transform: `scale(${imageViewer.zoom})` }}
              />
            </div>
            <div
              className="image-lightbox-toolbar"
              onClick={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                title="缩小（-）"
                onClick={() =>
                  setImageViewer((prev) =>
                    prev
                      ? {
                          ...prev,
                          zoom: Math.max(
                            0.4,
                            Math.round((prev.zoom - 0.2) * 100) / 100,
                          ),
                        }
                      : prev,
                  )
                }
              >
                −
              </button>
              <span className="image-lightbox-zoom">
                {Math.round(imageViewer.zoom * 100)}%
              </span>
              <button
                type="button"
                title="放大（+）"
                onClick={() =>
                  setImageViewer((prev) =>
                    prev
                      ? {
                          ...prev,
                          zoom: Math.min(
                            4,
                            Math.round((prev.zoom + 0.2) * 100) / 100,
                          ),
                        }
                      : prev,
                  )
                }
              >
                +
              </button>
              <span className="image-lightbox-divider" />
              <button type="button" onClick={() => void copyViewerImage()}>
                复制图片
              </button>
              <button
                type="button"
                onClick={() => setImageViewer(null)}
              >
                <X size={13} /> 关闭
              </button>
            </div>
          </div>
        ) : null,
        document.body,
      )}
    </>
  );
}
