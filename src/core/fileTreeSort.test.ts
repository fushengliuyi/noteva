import { describe, expect, it } from "vitest";
import type { FileNode } from "../types/workspace";
import {
  resolvePinnedEntries,
  sortFileTree,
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
