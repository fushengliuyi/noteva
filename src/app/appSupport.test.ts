import { beforeEach, describe, expect, it } from "vitest";
import {
  createUntitledSession,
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

describe("createUntitledSession", () => {
  it("keeps the baseline blank buffer clean when no seed is given", () => {
    const session = createUntitledSession(7);
    expect(session.isDirty).toBe(false);
    expect(session.saveState).toBe("clean");
    expect(session.content).toBe("");
    expect(session.fileName).toBe("未命名-7.md");
    expect(session.key).toBe("untitled:7");
    expect(session.path).toBeNull();
    expect(session.diskSha256).toBe("");
    expect(session.sizeBytes).toBe(0);
  });

  it("marks a seeded empty buffer dirty (zero-byte template / only {{cursor}})", () => {
    for (const [seq, fileName] of [
      [8, "空.md"],
      [10, "仅光标.md"],
    ] as const) {
      const session = createUntitledSession(seq, {
        fileName,
        content: "",
        sizeBytes: 0,
      });
      expect(session.key).toBe(`untitled:${seq}`);
      expect(session.isDirty).toBe(true);
      expect(session.saveState).toBe("dirty");
      expect(session.content).toBe("");
      expect(session.fileName).toBe(fileName);
      expect(session.sizeBytes).toBe(0);
      expect(session.path).toBeNull();
      expect(session.diskSha256).toBe("");
    }
  });

  it("marks a seeded non-empty buffer dirty with the template content", () => {
    const session = createUntitledSession(9, {
      fileName: "周报 2026-W52.md",
      content: "# 周报",
      sizeBytes: 8,
    });
    expect(session.key).toBe("untitled:9");
    expect(session.isDirty).toBe(true);
    expect(session.saveState).toBe("dirty");
    expect(session.content).toBe("# 周报");
    expect(session.fileName).toBe("周报 2026-W52.md");
    expect(session.sizeBytes).toBe(8);
    expect(session.path).toBeNull();
    expect(session.diskSha256).toBe("");
  });
});
