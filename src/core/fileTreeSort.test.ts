import { describe, expect, it } from "vitest";
import type { FileNode } from "../types/workspace";
import {
  defaultSidebarSortPrefs,
  getManualOrder,
  manualOrderEqual,
  moveManualOrderName,
  normalizeSortPrefs,
  normalizeTreePath,
  orderNodesManually,
  reconcileManualOrder,
  removeSortStateUnder,
  renameSortStateUnder,
  resolveFolderSortMode,
  resolveFolderSortOrigin,
  resolvePinnedEntries,
  sortFileTree,
  sortTreeWithPrefs,
  type SidebarSortPrefs,
} from "./fileTreeSort";

function node(
  name: string,
  relPath: string,
  isDir: boolean,
  modifiedMs: number,
  children?: FileNode[],
): FileNode {
  return {
    name,
    relPath,
    isDir,
    fileType: isDir ? null : name.split(".").pop() ?? null,
    modifiedMs,
    children: children ?? null,
  };
}

describe("sortFileTree", () => {
  const tree: FileNode[] = [
    node("z.md", "z.md", false, 100),
    node("folder-b", "folder-b", true, 500, [
      node("b.md", "folder-b/b.md", false, 50),
      node("a.md", "folder-b/a.md", false, 900),
    ]),
    node("a.md", "a.md", false, 300),
    node("folder-a", "folder-a", true, 400, []),
  ];

  it("keeps folders first and sorts names A→Z", () => {
    const sorted = sortFileTree(tree, "name");
    expect(sorted.map((n) => n.name)).toEqual([
      "folder-a",
      "folder-b",
      "a.md",
      "z.md",
    ]);
    expect(sorted[1].children?.map((n) => n.name)).toEqual(["a.md", "b.md"]);
    // Input is not mutated.
    expect(tree[0].name).toBe("z.md");
  });

  it("sorts by modified time newest first while still folders first", () => {
    const sorted = sortFileTree(tree, "modified");
    expect(sorted.map((n) => n.name)).toEqual([
      "folder-b",
      "folder-a",
      "a.md",
      "z.md",
    ]);
    expect(sorted[0].children?.map((n) => n.name)).toEqual(["a.md", "b.md"]);
  });
});

describe("manual order reconciliation", () => {
  const nodes: FileNode[] = [
    node("z.md", "z.md", false, 100),
    node("a.md", "a.md", false, 300),
    node("b.md", "b.md", false, 200),
    node("docs", "docs", true, 400, []),
    node("assets", "assets", true, 500, []),
  ];

  it("keeps stored order, ignores stale names and appends new children by name", () => {
    const ordered = orderNodesManually(nodes, [
      "z.md",
      "stale.md",
      "docs",
      "a.md",
      "z.md",
    ]);
    expect(ordered.map((n) => n.name)).toEqual([
      "docs",
      "assets",
      "z.md",
      "a.md",
      "b.md",
    ]);
    expect(
      reconcileManualOrder(nodes, ["z.md", "stale.md", "docs", "a.md"]),
    ).toEqual(["docs", "assets", "z.md", "a.md", "b.md"]);
  });

  it("keeps folder and file groups separate during manual insertion", () => {
    const before = moveManualOrderName(
      nodes,
      ["z.md", "a.md", "b.md"],
      "z.md",
      "b.md",
      "after",
    );
    expect(before).toEqual(["assets", "docs", "a.md", "b.md", "z.md"]);
    const after = moveManualOrderName(
      nodes,
      ["docs", "assets"],
      "assets",
      "docs",
      "before",
    );
    expect(after).toEqual(["assets", "docs", "a.md", "b.md", "z.md"]);
    expect(
      moveManualOrderName(nodes, [], "z.md", "docs", "before"),
    ).toBeNull();
    expect(
      moveManualOrderName(nodes, [], "z.md", "z.md", "before"),
    ).toBeNull();
    expect(
      moveManualOrderName(nodes, [], "z.md", "missing.md", "before"),
    ).toBeNull();
    expect(
      manualOrderEqual(["a.md", "b.md"], ["A.MD", "b.md"]),
    ).toBe(true);
    expect(manualOrderEqual(["a.md"], ["a.md", "b.md"])).toBe(false);
  });

  it("sorts tree with per-directory manual orders and effective auto modes", () => {
    const tree: FileNode[] = [
      node("root-b", "root-b", true, 100, [
        node("inner-z.md", "root-b/inner-z.md", false, 990),
        node("inner-a.md", "root-b/inner-a.md", false, 10),
        node("sub", "root-b/sub", true, 500, [
          node("sub-a.md", "root-b/sub/sub-a.md", false, 10),
          node("sub-z.md", "root-b/sub/sub-z.md", false, 990),
        ]),
      ]),
      node("root-a", "root-a", true, 200, []),
      node("z.md", "z.md", false, 50),
      node("a.md", "a.md", false, 40),
    ];
    const prefs: SidebarSortPrefs = {
      globalMode: "manual",
      manualOrders: {
        [normalizeTreePath("F:/Notes")]: ["root-b", "root-a", "z.md", "a.md"],
        [normalizeTreePath("F:/Notes/root-a")]: [],
      },
      folderOverrides: {},
    };
    const manual = sortTreeWithPrefs(tree, "F:/Notes", prefs);
    expect(manual.map((n) => n.name)).toEqual([
      "root-b",
      "root-a",
      "z.md",
      "a.md",
    ]);
    // No manual order for root-b: falls back to name order inside it.
    expect(manual[0].children?.map((n) => n.name)).toEqual([
      "sub",
      "inner-a.md",
      "inner-z.md",
    ]);
    expect(manual[0].children?.[0].children?.map((n) => n.name)).toEqual([
      "sub-a.md",
      "sub-z.md",
    ]);
    expect(getManualOrder(prefs, "f:\\notes")).toEqual([
      "root-b",
      "root-a",
      "z.md",
      "a.md",
    ]);

    const withOverride: SidebarSortPrefs = {
      ...prefs,
      folderOverrides: {
        [normalizeTreePath("F:/Notes/root-b")]: "modified",
      },
    };
    const overridden = sortTreeWithPrefs(tree, "F:/Notes", withOverride);
    // Root stays manual; root-b is auto modified; nested descendants inherit
    // the nearest ancestor override even without their own override key.
    expect(overridden.map((n) => n.name)).toEqual([
      "root-b",
      "root-a",
      "z.md",
      "a.md",
    ]);
    expect(overridden[0].children?.map((n) => n.name)).toEqual([
      "sub",
      "inner-z.md",
      "inner-a.md",
    ]);
    expect(overridden[0].children?.[0].children?.map((n) => n.name)).toEqual([
      "sub-z.md",
      "sub-a.md",
    ]);
    // Stored root manual order survives the override untouched.
    expect(withOverride.manualOrders[normalizeTreePath("F:/Notes")]).toEqual([
      "root-b",
      "root-a",
      "z.md",
      "a.md",
    ]);
  });
});

describe("folder sort resolution and prefs normalization", () => {
  it("uses the nearest override, including nested directories, else global", () => {
    const overrides = {
      [normalizeTreePath("F:/Notes/Projects")]: "modified" as const,
      [normalizeTreePath("F:/Notes/Projects/Deep")]: "name" as const,
    };
    expect(resolveFolderSortMode("F:/Notes", "name", overrides)).toBe("name");
    expect(
      resolveFolderSortMode("F:\\Notes\\Projects", "name", overrides),
    ).toBe("modified");
    expect(
      resolveFolderSortMode("F:/notes/projects/Sub/Leaf", "name", overrides),
    ).toBe("modified");
    expect(
      resolveFolderSortMode(
        "F:/Notes/Projects/Deep/Leaf",
        "modified",
        overrides,
      ),
    ).toBe("name");
    expect(resolveFolderSortMode("F:/Elsewhere", "manual", overrides)).toBe(
      "manual",
    );
    // Global manual + folder override auto: that subtree is auto and nested
    // directories inherit it.
    expect(resolveFolderSortMode("F:/Notes/Projects/Sub", "manual", overrides)).toBe(
      "modified",
    );
  });

  it("normalizes keys, drops stale/invalid values and returns defaults", () => {
    const prefs = defaultSidebarSortPrefs();
    expect(prefs).toEqual({
      globalMode: "name",
      manualOrders: {},
      folderOverrides: {},
    });
    const normalized = normalizeSortPrefs({
      globalMode: "manual",
      manualOrders: {
        "F:\\Notes\\": ["b.md", "a.md"],
      },
      folderOverrides: {
        "F:\\Notes\\Docs\\": "modified",
        "F:\\Notes\\Bad\\": "manual" as never,
      },
    });
    expect(normalized.manualOrders).toEqual({
      "f:/notes": ["b.md", "a.md"],
    });
    expect(normalized.folderOverrides).toEqual({
      "f:/notes/docs": "modified",
    });
    expect(normalizeSortPrefs({ globalMode: "bogus" as never }).globalMode).toBe(
      "name",
    );
    expect(normalizeTreePath("F:\\Notes\\Sub\\")).toBe("f:/notes/sub");
  });
});

describe("sort state cleanup and migration", () => {
  const base: SidebarSortPrefs = {
    globalMode: "manual",
    manualOrders: {
      [normalizeTreePath("F:/Notes")]: ["docs", "a.md", "b.md"],
      [normalizeTreePath("F:/Notes/docs")]: ["z.md", "x.md"],
      [normalizeTreePath("F:/Notes/docs/child")]: ["inner.md"],
      [normalizeTreePath("F:/Notes/other")]: ["o.md"],
    },
    folderOverrides: {
      [normalizeTreePath("F:/Notes/docs")]: "modified",
      [normalizeTreePath("F:/Notes/docs/child")]: "name",
      [normalizeTreePath("F:/Notes/other")]: "modified",
    },
  };

  it("removes the path and descendants plus the parent list entry", () => {
    const cleaned = removeSortStateUnder(base, "F:/Notes/docs");
    expect(cleaned.manualOrders).toEqual({
      [normalizeTreePath("F:/Notes")]: ["a.md", "b.md"],
      [normalizeTreePath("F:/Notes/other")]: ["o.md"],
    });
    expect(cleaned.folderOverrides).toEqual({
      [normalizeTreePath("F:/Notes/other")]: "modified",
    });
    const removedFile = removeSortStateUnder(base, "F:\\Notes\\A.MD");
    expect(removedFile.manualOrders[normalizeTreePath("F:/Notes")]).toEqual([
      "docs",
      "b.md",
    ]);
    // Removing the last child drops the empty row.
    const emptied = removeSortStateUnder(
      { ...defaultSidebarSortPrefs(), globalMode: "manual", manualOrders: { [normalizeTreePath("F:/Notes")]: ["only.md"] } },
      "F:/Notes/only.md",
    );
    expect(emptied.manualOrders).toEqual({});
  });

  it("migrates keys and lists on same-parent rename preserving position and case", () => {
    const renamed = renameSortStateUnder(base, "F:/Notes/docs", "F:/Notes/Guides");
    expect(renamed.manualOrders).toEqual({
      [normalizeTreePath("F:/Notes")]: ["Guides", "a.md", "b.md"],
      [normalizeTreePath("F:/Notes/Guides")]: ["z.md", "x.md"],
      [normalizeTreePath("F:/Notes/Guides/child")]: ["inner.md"],
      [normalizeTreePath("F:/Notes/other")]: ["o.md"],
    });
    expect(renamed.folderOverrides).toEqual({
      [normalizeTreePath("F:/Notes/Guides")]: "modified",
      [normalizeTreePath("F:/Notes/Guides/child")]: "name",
      [normalizeTreePath("F:/Notes/other")]: "modified",
    });
    const renamedFile = renameSortStateUnder(base, "F:/Notes/b.md", "F:/Notes/c.md");
    expect(renamedFile.manualOrders[normalizeTreePath("F:/Notes")]).toEqual([
      "docs",
      "a.md",
      "c.md",
    ]);
  });

  it("moves a child between parents, dropping from source and appending to destination", () => {
    const moved = renameSortStateUnder(base, "F:/Notes/a.md", "F:/Notes/other/a2.md");
    expect(moved.manualOrders[normalizeTreePath("F:/Notes")]).toEqual([
      "docs",
      "b.md",
    ]);
    expect(moved.manualOrders[normalizeTreePath("F:/Notes/other")]).toEqual([
      "o.md",
      "a2.md",
    ]);
    const movedFolder = renameSortStateUnder(base, "F:/Notes/docs", "F:/Notes/other/docs");
    expect(movedFolder.manualOrders[normalizeTreePath("F:/Notes")]).toEqual([
      "a.md",
      "b.md",
    ]);
    expect(movedFolder.manualOrders[normalizeTreePath("F:/Notes/other")]).toEqual([
      "o.md",
      "docs",
    ]);
    expect(movedFolder.manualOrders[normalizeTreePath("F:/Notes/other/docs")]).toEqual([
      "z.md",
      "x.md",
    ]);
    expect(
      movedFolder.folderOverrides[normalizeTreePath("F:/Notes/other/docs")],
    ).toBe("modified");
  });

  it("does not create a destination manual row when none existed", () => {
    const moved = renameSortStateUnder(base, "F:/Notes/a.md", "F:/Notes/fresh/a.md");
    expect(moved.manualOrders[normalizeTreePath("F:/Notes/fresh")]).toBeUndefined();
    expect(moved.manualOrders[normalizeTreePath("F:/Notes")]).toEqual([
      "docs",
      "b.md",
    ]);
  });
});

describe("resolveFolderSortOrigin", () => {
  it("distinguishes own overrides, inherited overrides and the global fallback", () => {
    const overrides = {
      [normalizeTreePath("F:/Notes/docs")]: "modified" as const,
      [normalizeTreePath("F:/Notes/docs/sub")]: "name" as const,
    };
    expect(resolveFolderSortOrigin("F:/Notes/docs", "name", overrides)).toEqual({
      effective: "modified",
      ownOverride: "modified",
      inherited: null,
    });
    expect(
      resolveFolderSortOrigin("F:/Notes/docs/sub/deep", "manual", overrides),
    ).toEqual({
      effective: "name",
      ownOverride: undefined,
      inherited: { mode: "name", fromPath: "f:/notes/docs/sub" },
    });
    expect(
      resolveFolderSortOrigin("F:/Notes/docs/sub", "name", overrides),
    ).toEqual({
      effective: "name",
      ownOverride: "name",
      inherited: { mode: "modified", fromPath: "f:/notes/docs" },
    });
    expect(resolveFolderSortOrigin("F:/Notes/other", "manual", overrides)).toEqual({
      effective: "manual",
      ownOverride: undefined,
      inherited: null,
    });
  });

  it("normalizes ancestor prefixes across case, separators, root and lookalike siblings", () => {
    const overrides = {
      "C:\\Notes\\Docs\\": "modified" as const,
      "/Root/": "name" as const,
      "/": "modified" as const,
    };
    expect(
      resolveFolderSortOrigin("c:/notes/docs/sub/", "manual", overrides),
    ).toMatchObject({
      effective: "modified",
      inherited: { mode: "modified", fromPath: "c:/notes/docs" },
    });
    expect(
      resolveFolderSortOrigin("C:/NOTES/DOCS2", "manual", overrides),
    ).toEqual({ effective: "manual", ownOverride: undefined, inherited: null });
    expect(resolveFolderSortOrigin("/root/child", "manual", overrides)).toMatchObject({
      effective: "name",
      inherited: { mode: "name", fromPath: "/root" },
    });
    expect(resolveFolderSortOrigin("/Root", "manual", overrides)).toEqual({
      effective: "name",
      ownOverride: "name",
      inherited: null,
    });
    expect(resolveFolderSortOrigin("C:/", "name", overrides).effective).toBe("name");
    expect(resolveFolderSortOrigin("C:/Notes", "manual", overrides)).toEqual({
      effective: "manual",
      ownOverride: undefined,
      inherited: null,
    });
  });
});

describe("resolvePinnedEntries", () => {
  const tree: FileNode[] = [
    node("a.md", "a.md", false, 100),
    node("docs", "docs", true, 200, [
      node("b.md", "docs/b.md", false, 150),
    ]),
  ];

  it("maps pinned paths in pin order across separators and case", () => {
    const resolved = resolvePinnedEntries(
      tree,
      "F:\\Notes",
      ["f:/notes/DOCS\\b.md", "F:\\Notes\\a.md", "F:\\Notes\\missing.md"],
    );
    expect(resolved.map((entry) => entry.node.relPath)).toEqual([
      "docs/b.md",
      "a.md",
    ]);
    expect(resolved[0].absolutePath).toBe("F:\\Notes/docs/b.md");
  });
});
