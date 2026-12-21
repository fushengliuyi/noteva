import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import {
  withNaturalSize,
  withViewerMode,
  withZoomStep,
  zoomPercent,
} from "../../core/imageViewer";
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
                  mdSrc: imageBar.mdSrc,
                  zoom: 1,
                  mode: "fit",
                  naturalWidth: null,
                  naturalHeight: null,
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
                onLoad={(event) => {
                  const naturalWidth = event.currentTarget.naturalWidth;
                  const naturalHeight = event.currentTarget.naturalHeight;
                  setImageViewer((prev) =>
                    prev
                      ? withNaturalSize(
                          prev,
                          naturalWidth,
                          naturalHeight,
                          window.innerWidth,
                          window.innerHeight,
                        )
                      : prev,
                  );
                }}
                style={
                  imageViewer.naturalWidth && imageViewer.naturalHeight
                    ? {
                        width: imageViewer.naturalWidth * imageViewer.zoom,
                        height: imageViewer.naturalHeight * imageViewer.zoom,
                        maxWidth: "none",
                        maxHeight: "none",
                      }
                    : undefined
                }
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
                    prev ? withZoomStep(prev, -0.2) : prev,
                  )
                }
              >
                −
              </button>
              <span className="image-lightbox-zoom">
                {zoomPercent(imageViewer.zoom)}%
              </span>
              <button
                type="button"
                title="放大（+）"
                onClick={() =>
                  setImageViewer((prev) =>
                    prev ? withZoomStep(prev, 0.2) : prev,
                  )
                }
              >
                +
              </button>
              <span className="image-lightbox-divider" />
              <button
                type="button"
                className={imageViewer.mode === "fit" ? "active" : ""}
                aria-pressed={imageViewer.mode === "fit"}
                onClick={() =>
                  setImageViewer((prev) =>
                    prev
                      ? withViewerMode(
                          prev,
                          "fit",
                          window.innerWidth,
                          window.innerHeight,
                        )
                      : prev,
                  )
                }
              >
                适应窗口
              </button>
              <button
                type="button"
                className={imageViewer.mode === "actual" ? "active" : ""}
                aria-pressed={imageViewer.mode === "actual"}
                onClick={() =>
                  setImageViewer((prev) =>
                    prev
                      ? withViewerMode(
                          prev,
                          "actual",
                          window.innerWidth,
                          window.innerHeight,
                        )
                      : prev,
                  )
                }
              >
                1:1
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
