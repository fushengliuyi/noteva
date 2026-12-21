import { describe, expect, it } from "vitest";
import {
  IMAGE_ZOOM_MAX,
  IMAGE_ZOOM_MIN,
  clampZoom,
  fitZoomForViewport,
  stepZoom,
  withNaturalSize,
  withViewerMode,
  withZoomStep,
  zoomPercent,
} from "./imageViewer";

describe("fitZoomForViewport", () => {
  it("scales large images down to fit the padded viewport", () => {
    expect(fitZoomForViewport(4000, 2000, 1280, 840)).toBe(0.3);
    expect(fitZoomForViewport(2000, 4000, 1280, 840)).toBe(0.18);
  });

  it("limits the width and height constraints with the smaller ratio", () => {
    expect(fitZoomForViewport(1200, 2400, 1280, 840)).toBe(0.3);
    expect(fitZoomForViewport(600, 4000, 1280, 840)).toBe(0.18);
  });

  it("does not upscale small images beyond 100%", () => {
    expect(fitZoomForViewport(200, 100, 1280, 840)).toBe(1);
  });

  it("returns 100% until natural dimensions are known", () => {
    expect(fitZoomForViewport(0, 0, 1280, 840)).toBe(1);
  });
});

describe("zoom helpers", () => {
  it("clamps manual zoom to the supported range", () => {
    expect(clampZoom(10)).toBe(IMAGE_ZOOM_MAX);
    expect(clampZoom(0)).toBe(IMAGE_ZOOM_MIN);
    expect(stepZoom(0.95, 0.2)).toBe(1.15);
  });

  it("rounds percentages for toolbar display", () => {
    expect(zoomPercent(0.333)).toBe(33);
    expect(zoomPercent(1)).toBe(100);
  });
});

describe("viewer mode transitions", () => {
  const base = {
    mode: "fit" as const,
    zoom: 0.3,
    naturalWidth: 4000,
    naturalHeight: 2000,
  };

  it("1:1 uses actual pixels regardless of the previous zoom", () => {
    expect(withViewerMode(base, "actual", 1280, 840)).toEqual({
      ...base,
      mode: "actual",
      zoom: 1,
    });
  });

  it("fit recomputes from natural dimensions and the current viewport", () => {
    const actual = { ...base, mode: "actual" as const, zoom: 1 };
    expect(withViewerMode(actual, "fit", 1280, 840)).toEqual({
      ...actual,
      mode: "fit",
      zoom: 0.3,
    });
    expect(withViewerMode(actual, "fit", 640, 840)).toEqual({
      ...actual,
      mode: "fit",
      zoom: 0.14,
    });
  });

  it("fit before the image loads stays at 100%", () => {
    const pending = {
      mode: "actual" as const,
      zoom: 1,
      naturalWidth: null,
      naturalHeight: null,
    };
    expect(withViewerMode(pending, "fit", 1280, 840)).toEqual({
      ...pending,
      mode: "fit",
      zoom: 1,
    });
  });

  it("wheel and +/- steps switch to manual zoom and clamp", () => {
    expect(withZoomStep(base, 0.2)).toEqual({
      ...base,
      mode: "manual",
      zoom: 0.5,
    });
    expect(withZoomStep({ ...base, zoom: 0.05 }, -0.1).zoom).toBe(
      IMAGE_ZOOM_MIN,
    );
  });

  it("natural size only re-fits in fit mode", () => {
    const pending = {
      mode: "fit" as const,
      zoom: 1,
      naturalWidth: null,
      naturalHeight: null,
    };
    expect(withNaturalSize(pending, 4000, 2000, 1280, 840)).toEqual({
      mode: "fit",
      zoom: 0.3,
      naturalWidth: 4000,
      naturalHeight: 2000,
    });
    const actual = { ...pending, mode: "actual" as const };
    expect(withNaturalSize(actual, 4000, 2000, 1280, 840)).toEqual({
      mode: "actual",
      zoom: 1,
      naturalWidth: 4000,
      naturalHeight: 2000,
    });
  });
});
