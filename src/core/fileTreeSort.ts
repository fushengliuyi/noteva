import type { FileNode } from "../types/workspace";

export type SidebarSortMode = "name" | "modified";

/**
 * Return a sorted copy of the sidebar tree. Folders always stay before files;
 * `name` compares case-insensitively A→Z, `modified` puts the newest item
 * first (ties fall back to name so the order stays deterministic).
 */
export function sortFileTree(
  nodes: FileNode[],
  mode: SidebarSortMode,
): FileNode[] {
  const compare = (a: FileNode, b: FileNode): number => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    if (mode === "modified") {
      const delta = (b.modifiedMs ?? 0) - (a.modifiedMs ?? 0);
      if (delta !== 0) return delta;
    }
    return a.name.localeCompare(b.name, "zh-Hans-CN", {
      numeric: true,
      sensitivity: "base",
    });
  };
  return nodes
    .map((node) =>
      node.isDir && node.children
        ? { ...node, children: sortFileTree(node.children, mode) }
        : node,
    )
    .sort(compare);
}

export interface PinnedTreeEntry {
  node: FileNode;
  absolutePath: string;
}

/** Case- and separator-insensitive key shared with the sidebar matching. */
export function normalizeTreePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/**
 * Resolve persisted pin paths against the freshly scanned tree, preserving the
 * pin order (most recently pinned first) and dropping entries that no longer
 * exist in the opened folder.
 */
export function resolvePinnedEntries(
  tree: FileNode[],
  folderPath: string,
  pinnedPaths: string[],
): PinnedTreeEntry[] {
  const base = folderPath.replace(/[\\/]+$/, "");
  const byAbs = new Map<string, FileNode>();
  const walk = (nodes: FileNode[]) => {
    for (const node of nodes) {
      if (!node.isDir) {
        byAbs.set(normalizeTreePath(`${base}/${node.relPath}`), node);
      }
      if (node.children) walk(node.children);
    }
  };
  walk(tree);
  const seen = new Set<string>();
  const out: PinnedTreeEntry[] = [];
  for (const pinned of pinnedPaths) {
    const key = normalizeTreePath(pinned);
    if (seen.has(key)) continue;
    const node = byAbs.get(key);
    if (!node) continue;
    seen.add(key);
    out.push({ node, absolutePath: `${base}/${node.relPath}` });
  }
  return out;
}
