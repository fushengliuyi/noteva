import { beforeEach, describe, expect, it } from "vitest";
import {
  IMAGE_PLACEMENT_KEY,
  loadImagePlacement,
  nextImagePlacement,
  saveImagePlacement,
} from "./appSupport";

describe("image placement preference", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("defaults to beside-document and ignores unknown stored values", () => {
    expect(loadImagePlacement()).toBe("beside");
    localStorage.setItem(IMAGE_PLACEMENT_KEY, "gallery");
    expect(loadImagePlacement()).toBe("beside");
  });

  it("round-trips the shared assets choice and toggles between both modes", () => {
    saveImagePlacement("assets");
    expect(localStorage.getItem(IMAGE_PLACEMENT_KEY)).toBe("assets");
    expect(loadImagePlacement()).toBe("assets");
    expect(nextImagePlacement("assets")).toBe("beside");
    expect(nextImagePlacement("beside")).toBe("assets");
  });
});
