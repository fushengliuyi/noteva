import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hasBlockingOverlay } from "./useGlobalShortcuts";

describe("hasBlockingOverlay", () => {
  let root: HTMLElement;

  beforeEach(() => {
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    root.remove();
  });

  it("returns false for an empty document", () => {
    expect(hasBlockingOverlay(root)).toBe(false);
  });

  it("does not treat the comment margin layer or markers as blocking overlays", () => {
    const layer = document.createElement("div");
    layer.className = "comment-margin-layer";
    const marker = document.createElement("button");
    marker.className = "comment-margin-marker";
    layer.appendChild(marker);
    root.appendChild(layer);
    expect(hasBlockingOverlay(root)).toBe(false);
    expect(hasBlockingOverlay()).toBe(false);
  });

  it("treats the comment hover card as a blocking overlay", () => {
    const card = document.createElement("div");
    card.className = "comment-hover-card";
    root.appendChild(card);
    expect(hasBlockingOverlay(root)).toBe(true);
    expect(hasBlockingOverlay()).toBe(true);
  });

  it.each([
    "modal-backdrop",
    "slash-menu",
    "floating-toolbar",
    "status-menu",
    "editor-find-bar",
    "block-menu",
    "tab-menu",
  ])("treats existing overlay .%s as blocking", (className) => {
    const overlay = document.createElement("div");
    overlay.className = className;
    root.appendChild(overlay);
    expect(hasBlockingOverlay(root)).toBe(true);
  });
});
