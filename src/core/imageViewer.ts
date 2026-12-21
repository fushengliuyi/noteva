export type ImageViewerMode = "fit" | "actual" | "manual";

export interface ImageZoomState {
  mode: ImageViewerMode;
  zoom: number;
  naturalWidth: number | null;
  naturalHeight: number | null;
}

export const IMAGE_ZOOM_MIN = 0.05;
export const IMAGE_ZOOM_MAX = 4;
const LIGHTBOX_PADDING_X = 80;
const LIGHTBOX_PADDING_Y = 112;

export function clampZoom(zoom: number): number {
  return Math.min(
    IMAGE_ZOOM_MAX,
    Math.max(IMAGE_ZOOM_MIN, Math.round(zoom * 100) / 100),
  );
}

export function stepZoom(zoom: number, delta: number): number {
  return clampZoom(zoom + delta);
}

export function fitZoomForViewport(
  naturalWidth: number,
  naturalHeight: number,
  viewportWidth: number,
  viewportHeight: number,
): number {
  if (naturalWidth <= 0 || naturalHeight <= 0) return 1;
  const availableWidth = Math.max(1, viewportWidth - LIGHTBOX_PADDING_X);
  const availableHeight = Math.max(1, viewportHeight - LIGHTBOX_PADDING_Y);
  const scale = Math.min(
    1,
    availableWidth / naturalWidth,
    availableHeight / naturalHeight,
  );
  return clampZoom(scale);
}

export function zoomPercent(zoom: number): number {
  return Math.round(zoom * 100);
}

export function withViewerMode<T extends ImageZoomState>(
  state: T,
  mode: ImageViewerMode,
  viewportWidth: number,
  viewportHeight: number,
): T {
  if (mode === "actual") {
    return { ...state, mode, zoom: 1 };
  }
  if (mode === "fit") {
    return {
      ...state,
      mode,
      zoom:
        state.naturalWidth && state.naturalHeight
          ? fitZoomForViewport(
              state.naturalWidth,
              state.naturalHeight,
              viewportWidth,
              viewportHeight,
            )
          : 1,
    };
  }
  return { ...state, mode: "manual" };
}

export function withZoomStep<T extends ImageZoomState>(
  state: T,
  delta: number,
): T {
  return { ...state, mode: "manual", zoom: stepZoom(state.zoom, delta) };
}

export function withNaturalSize<T extends ImageZoomState>(
  state: T,
  naturalWidth: number,
  naturalHeight: number,
  viewportWidth: number,
  viewportHeight: number,
): T {
  if (
    state.mode === "fit" &&
    naturalWidth > 0 &&
    naturalHeight > 0
  ) {
    return {
      ...state,
      naturalWidth,
      naturalHeight,
      zoom: fitZoomForViewport(
        naturalWidth,
        naturalHeight,
        viewportWidth,
        viewportHeight,
      ),
    };
  }
  return { ...state, naturalWidth, naturalHeight };
}
