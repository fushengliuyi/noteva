import { describe, expect, it } from "vitest";
import type { DocumentSession } from "../types/document";
import {
  activePaneKey,
  addTabToPane,
  addTabToPaneBackground,
  createDefaultPaneLayout,
  cyclePaneTab,
  focusPane,
  isSplitOpen,
  layoutFromSnapshot,
  openInSplit,
  removeKeyFromPane,
  removeKeysFromLayout,
  reorderPaneKeys,
  replaceKeyInLayout,
  selectPaneTabs,
  selectPaneTab,
  SPLIT_RATIO_DEFAULT,
  SPLIT_RATIO_MAX,
  SPLIT_RATIO_MIN,
  setSplitRatio,
  clampSplitRatio,
} from "./paneLayout";

function session(key: string): DocumentSession {
  return {
    key,
    path: key.startsWith("untitled:") ? null : key,
    fileName: key.split(/[\\/]/).pop() ?? key,
    extension: "md",
    editorKind: "md",
    content: "",
    diskSha256: "",
    encoding: "utf-8",
    eol: "lf",
    sizeBytes: 0,
    isLargeFile: false,
    isDirty: false,
    pinned: false,
    reloadVersion: 0,
    saveState: "clean",
    lastSavedAt: null,
  };
}

describe("paneLayout", () => {
  it("adds tabs to the active pane and keeps the active key valid", () => {
    let layout = addTabToPane(createDefaultPaneLayout(), "left", "a");
    layout = addTabToPane(layout, "left", "b");
    expect(layout.left).toEqual({ keys: ["a", "b"], active: "b" });
    expect(activePaneKey(layout)).toBe("b");
    expect(isSplitOpen(layout)).toBe(false);
  });

  it("removing the active tab activates its neighbour", () => {
    let layout = addTabToPane(createDefaultPaneLayout(), "left", "a");
    layout = addTabToPane(layout, "left", "b");
    layout = addTabToPane(layout, "left", "c");
    layout = selectPaneTab(layout, "left", "b");
    layout = removeKeyFromPane(layout, "left", "b");
    expect(layout.left).toEqual({ keys: ["a", "c"], active: "c" });
  });

  it("adds a background tab without changing the active tab or pane", () => {
    let layout = addTabToPane(createDefaultPaneLayout(), "left", "a");
    layout = addTabToPane(layout, "left", "b");
    const next = addTabToPaneBackground(layout, "left", "c");
    expect(next.left).toEqual({ keys: ["a", "b", "c"], active: "b" });
    expect(next.activePane).toBe("left");
    expect(activePaneKey(next)).toBe("b");

    // Already in the pane: the same layout reference is returned (no-op).
    expect(addTabToPaneBackground(next, "left", "c")).toBe(next);

    // Background add into a non-active split pane keeps focus on the active one.
    const split = openInSplit(layout, "a");
    const added = addTabToPaneBackground(split, "left", "c");
    expect(added.left).toEqual({ keys: ["a", "b", "c"], active: "b" });
    expect(added.right).toEqual({ keys: ["a"], active: "a" });
    expect(added.activePane).toBe("right");
    expect(activePaneKey(added)).toBe("a");
  });

  it("opens a second pane and exits split when the right pane empties", () => {
    let layout = addTabToPane(createDefaultPaneLayout(), "left", "a");
    layout = openInSplit(layout, "a");
    expect(isSplitOpen(layout)).toBe(true);
    expect(layout.activePane).toBe("right");
    expect(layout.right).toEqual({ keys: ["a"], active: "a" });
    expect(layout.left).toEqual({ keys: ["a"], active: "a" });

    layout = removeKeyFromPane(layout, "right", "a");
    expect(isSplitOpen(layout)).toBe(false);
    expect(layout.activePane).toBe("left");
    expect(layout.left).toEqual({ keys: ["a"], active: "a" });
  });

  it("promotes the right pane when the left pane becomes empty", () => {
    let layout = addTabToPane(createDefaultPaneLayout(), "left", "a");
    layout = openInSplit(layout, "b");
    layout = removeKeyFromPane(layout, "left", "a");
    expect(isSplitOpen(layout)).toBe(false);
    expect(layout.left).toEqual({ keys: ["b"], active: "b" });
    expect(layout.right.keys).toEqual([]);
    expect(layout.activePane).toBe("left");
    expect(activePaneKey(layout)).toBe("b");
  });

  it("keeps independent active tabs per pane and follows the focused pane", () => {
    let layout = addTabToPane(createDefaultPaneLayout(), "left", "a");
    layout = addTabToPane(layout, "left", "b");
    layout = openInSplit(layout, "a");
    expect(layout.left.active).toBe("b");
    expect(layout.right.active).toBe("a");
    layout = focusPane(layout, "left");
    expect(activePaneKey(layout)).toBe("b");
    layout = selectPaneTab(layout, "left", "a");
    expect(activePaneKey(layout)).toBe("a");
  });

  it("cycles tabs only inside the active pane", () => {
    let layout = addTabToPane(createDefaultPaneLayout(), "left", "a");
    layout = addTabToPane(layout, "left", "b");
    layout = openInSplit(layout, "x");
    layout = cyclePaneTab(layout, "right", 1);
    expect(layout.right.active).toBe("x");
    expect(layout.left.active).toBe("b");
    layout = focusPane(layout, "left");
    layout = cyclePaneTab(layout, "left", 1);
    expect(layout.left.active).toBe("a");
  });

  it("clamps split ratio and resets invalid values", () => {
    expect(clampSplitRatio(0.01)).toBe(SPLIT_RATIO_MIN);
    expect(clampSplitRatio(0.99)).toBe(SPLIT_RATIO_MAX);
    expect(clampSplitRatio(Number.NaN)).toBe(SPLIT_RATIO_DEFAULT);
    expect(setSplitRatio(createDefaultPaneLayout(), 0.35).ratio).toBe(0.35);
  });

  it("replaces a renamed key in both panes without losing split state", () => {
    let layout = addTabToPane(createDefaultPaneLayout(), "left", "a.md");
    layout = openInSplit(layout, "a.md");
    layout = replaceKeyInLayout(layout, (key) =>
      key === "a.md" ? "b.md" : key,
    );
    expect(layout.left.keys).toEqual(["b.md"]);
    expect(layout.right.keys).toEqual(["b.md"]);
    expect(layout.left.active).toBe("b.md");
    expect(layout.right.active).toBe("b.md");
    expect(isSplitOpen(layout)).toBe(true);
  });

  it("removes tabs from both panes when a file is trashed", () => {
    let layout = addTabToPane(createDefaultPaneLayout(), "left", "a.md");
    layout = addTabToPane(layout, "left", "b.md");
    layout = openInSplit(layout, "a.md");
    layout = removeKeysFromLayout(layout, (key) => key === "a.md");
    expect(layout.left).toEqual({ keys: ["b.md"], active: "b.md" });
    expect(isSplitOpen(layout)).toBe(false);
  });

  it("keeps pinned tabs at the left during drag reorder", () => {
    let layout = addTabToPane(createDefaultPaneLayout(), "left", "a");
    layout = addTabToPane(layout, "left", "b");
    layout = addTabToPane(layout, "left", "c");
    const pinned = new Set(["a"]);
    // Unpinned cannot cross into the pinned prefix.
    layout = reorderPaneKeys(layout, "left", "c", "a", "before", (k) =>
      pinned.has(k),
    );
    expect(layout.left.keys).toEqual(["a", "c", "b"]);
    // Normal unpinned drag reorder.
    layout = reorderPaneKeys(layout, "left", "b", "c", "before", (k) =>
      pinned.has(k),
    );
    expect(layout.left.keys).toEqual(["a", "b", "c"]);
  });

  it("resolves pane keys to sessions in pane order", () => {
    const tabs = [session("a"), session("b"), session("c")];
    expect(selectPaneTabs(tabs, ["c", "missing", "a"]).map((t) => t.key)).toEqual([
      "c",
      "a",
    ]);
  });

  it("rebuilds pane layout from a snapshot and drops missing tabs", () => {
    const resolve = (id: string | null | undefined): string | null =>
      id === "old-a.md" ? "a.md" : (id ?? null);
    const layout = layoutFromSnapshot(
      {
        ratio: 0.3,
        activePane: "right",
        leftOrder: ["a.md", "b.md"],
        rightOrder: ["old-a.md", "gone.md"],
        leftActive: "b.md",
        rightActive: "old-a.md",
      },
      null,
      ["a.md", "b.md", "c.md"],
      resolve,
    );
    expect(layout.left).toEqual({ keys: ["a.md", "b.md", "c.md"], active: "b.md" });
    expect(layout.right).toEqual({ keys: ["a.md"], active: "a.md" });
    expect(layout.activePane).toBe("right");
    expect(layout.ratio).toBe(0.3);
  });

  it("falls back to one pane for legacy snapshots without split data", () => {
    const layout = layoutFromSnapshot(
      null,
      "b.md",
      ["a.md", "b.md"],
      (id) => id ?? null,
    );
    expect(layout.left).toEqual({ keys: ["a.md", "b.md"], active: "b.md" });
    expect(isSplitOpen(layout)).toBe(false);
    expect(layout.ratio).toBe(SPLIT_RATIO_DEFAULT);
  });

  it("ignores an empty right pane in a snapshot", () => {
    const layout = layoutFromSnapshot(
      {
        ratio: 0.5,
        activePane: "right",
        leftOrder: ["a.md"],
        rightOrder: [],
        leftActive: "a.md",
        rightActive: null,
      },
      "a.md",
      ["a.md"],
      (id) => id ?? null,
    );
    expect(layout.activePane).toBe("left");
    expect(isSplitOpen(layout)).toBe(false);
  });
});
