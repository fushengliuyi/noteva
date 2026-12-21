import { describe, expect, it } from "vitest";
import {
  formatImageWidthCss,
  imageAltFromSrc,
  isImageEmbedTarget,
  isLocalImageSrc,
  normalizeImageHeight,
  normalizeImageWidth,
  rawImageDimensions,
  resolveImagePath,
  splitImageAltSize,
} from "./imagePath";

describe("resolveImagePath", () => {
  const doc = "F:\\notes\\day\\today.md";

  it("resolves relative paths and normalizes separators and dot segments", () => {
    expect(resolveImagePath(doc, "assets\\img.png")).toBe(
      "F:/notes/day/assets/img.png",
    );
    expect(resolveImagePath(doc, "./assets/../assets/img.png")).toBe(
      "F:/notes/day/assets/img.png",
    );
    expect(resolveImagePath(doc, "../attachments/img.png")).toBe(
      "F:/notes/attachments/img.png",
    );
  });

  it("strips query/hash for lookup and decodes percent escapes", () => {
    expect(
      resolveImagePath(doc, "assets/my%20image.png?lastModify=1712#preview"),
    ).toBe("F:/notes/day/assets/my image.png");
    // An encoded `#` is part of the filename, not a fragment separator.
    expect(resolveImagePath(doc, "assets/a%23b.png?x=1")).toBe(
      "F:/notes/day/assets/a#b.png",
    );
  });

  it("normalizes file:/// and legacy absolute paths", () => {
    expect(resolveImagePath(doc, "file:///C:/notes/img.png")).toBe(
      "C:/notes/img.png",
    );
    expect(resolveImagePath(doc, "file:///C:/notes/a%20b.png?x=1#y")).toBe(
      "C:/notes/a b.png",
    );
    expect(resolveImagePath(doc, "C:\\notes\\img.png")).toBe(
      "C:/notes/img.png",
    );
    expect(resolveImagePath(doc, "C:/notes/../img.png")).toBe("C:/img.png");
  });

  it("rejects remote schemes and paths that climb above the drive root", () => {
    expect(resolveImagePath(doc, "https://example.com/a.png")).toBeNull();
    expect(resolveImagePath(doc, "data:image/png;base64,AAAA")).toBeNull();
    expect(resolveImagePath(doc, "../../../../outside.png")).toBeNull();
    expect(resolveImagePath(doc, "")).toBeNull();
  });

  it("recognizes local references including legacy forms", () => {
    for (const src of [
      "assets/a.png",
      "../a.png",
      "C:\\notes\\a.png",
      "file:///C:/notes/a.png",
    ]) {
      expect(isLocalImageSrc(src), src).toBe(true);
    }
    for (const src of [
      "https://example.com/a.png",
      "data:image/png;base64,AAAA",
      "blob:https://example.com/id",
    ]) {
      expect(isLocalImageSrc(src), src).toBe(false);
    }
  });
});

describe("image syntax helpers", () => {
  it("splits Obsidian pipe width and width×height suffixes", () => {
    expect(splitImageAltSize("alt|300")).toEqual({
      alt: "alt",
      width: "300",
      height: null,
      hasSize: true,
    });
    expect(splitImageAltSize("alt|300x200")).toEqual({
      alt: "alt",
      width: "300",
      height: "200",
      hasSize: true,
    });
    expect(splitImageAltSize("alt|wide")).toEqual({
      alt: "alt|wide",
      width: null,
      height: null,
      hasSize: false,
    });
  });

  it("normalizes percentage and pixel dimensions", () => {
    expect(normalizeImageWidth("50%")).toBe("50%");
    expect(normalizeImageWidth("100%")).toBeNull();
    expect(normalizeImageWidth("300")).toBe("300");
    expect(normalizeImageWidth("0")).toBeNull();
    expect(normalizeImageWidth("5000")).toBeNull();
    expect(normalizeImageHeight("200")).toBe("200");
    expect(normalizeImageHeight("200%")).toBeNull();
    expect(formatImageWidthCss("50%")).toBe("50%");
    expect(formatImageWidthCss("300")).toBe("300px");
  });

  it("reads dimensions from raw <img> sources", () => {
    expect(
      rawImageDimensions('<img src="a.png" width="300" height="200">'),
    ).toEqual({ width: "300", height: "200" });
    expect(rawImageDimensions('<img src="a.png" width="50%">')).toEqual({
      width: "50%",
      height: null,
    });
  });

  it("recognizes image embed targets and extracts alt basenames", () => {
    expect(isImageEmbedTarget("assets/Pic.PNG?x=1")).toBe(true);
    expect(isImageEmbedTarget("笔记")).toBe(false);
    expect(imageAltFromSrc("assets/wiki.png?lastModify=1")).toBe("wiki.png");
  });
});
