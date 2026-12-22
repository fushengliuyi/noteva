import type { FileNode } from "../types/workspace";

export type SidebarSortMode = "name" | "modified" | "manual";
export type FolderSortOverride = "name" | "modified";

export interface SidebarSortPrefs {
  globalMode: SidebarSortMode;
  /** Manual child order per parent directory; keys are normalized absolute paths. */
  manualOrders: Record<string, string[]>;
  /** Folder-level override keyed by normalized absolute folder path. */
  folderOverrides: Record<string, FolderSortOverride>;
}

export function defaultSidebarSortPrefs(): SidebarSortPrefs {
  return { globalMode: "name", manualOrders: {}, folderOverrides: {} };
}

function compareNames(a: FileNode, b: FileNode): number {
  return a.name.localeCompare(b.name, "zh-Hans-CN", {
    numeric: true,
    sensitivity: "base",
  });
}

function compareNodes(mode: "name" | "modified") {
  return (a: FileNode, b: FileNode): number => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    if (mode === "modified") {
      const delta = (b.modifiedMs ?? 0) - (a.modifiedMs ?? 0);
      if (delta !== 0) return delta;
    }
    return compareNames(a, b);
  };
}

function isSortMode(value: unknown): value is SidebarSortMode {
  return value === "name" || value === "modified" || value === "manual";
}

function isFolderOverride(value: unknown): value is FolderSortOverride {
  return value === "name" || value === "modified";
}

/** Return a defensive, normalized copy of persisted sort preferences. */
export function normalizeSortPrefs(
  prefs: Partial<SidebarSortPrefs> | null | undefined,
): SidebarSortPrefs {
  const globalMode = isSortMode(prefs?.globalMode) ? prefs!.globalMode : "name";
  const manualOrders: Record<string, string[]> = {};
  for (const [key, names] of Object.entries(prefs?.manualOrders ?? {})) {
    if (!Array.isArray(names)) continue;
    const normalizedKey = normalizeTreePath(key);
    if (!normalizedKey) continue;
    manualOrders[normalizedKey] = names.filter(
      (name): name is string => typeof name === "string" && name.length > 0,
    );
  }
  const folderOverrides: Record<string, FolderSortOverride> = {};
  for (const [key, mode] of Object.entries(prefs?.folderOverrides ?? {})) {
    if (!isFolderOverride(mode)) continue;
    const normalizedKey = normalizeTreePath(key);
    if (!normalizedKey) continue;
    folderOverrides[normalizedKey] = mode;
  }
  return { globalMode, manualOrders, folderOverrides };
}

/**
 * Order direct children for manual mode: keep stored names in order, ignore
 * stale names, append new children sorted by name. Folders always precede
 * files and the two groups never mix.
 */
export function orderNodesManually(
  nodes: FileNode[],
  storedNames: string[] = [],
): FileNode[] {
  const arrange = (group: FileNode[]): FileNode[] => {
    const buckets = new Map<string, FileNode[]>();
    for (const node of group) {
      const key = node.name.toLowerCase();
      const bucket = buckets.get(key);
      if (bucket) bucket.push(node);
      else buckets.set(key, [node]);
    }
    const ordered: FileNode[] = [];
    for (const stored of storedNames) {
      const bucket = buckets.get(stored.toLowerCase());
      if (bucket && bucket.length > 0) {
        ordered.push(bucket.shift()!);
      }
    }
    const used = new Set(ordered);
    const rest = group.filter((node) => !used.has(node)).sort(compareNames);
    return [...ordered, ...rest];
  };
  return [
    ...arrange(nodes.filter((node) => node.isDir)),
    ...arrange(nodes.filter((node) => !node.isDir)),
  ];
}

/**
 * Return a sorted copy of the sidebar tree. Folders always stay before files;
 * `name` compares case-insensitively A→Z, `modified` puts the newest item
 * first (ties fall back to name so the order stays deterministic), `manual`
 * applies `manualOrder` to the root and sorts nested levels by name.
 * Use `sortTreeWithPrefs` when each directory has its own mode/order.
 */
export function sortFileTree(
  nodes: FileNode[],
  mode: SidebarSortMode,
  manualOrder: string[] = [],
): FileNode[] {
  if (mode === "manual") {
    return orderNodesManually(
      nodes.map((node) =>
        node.isDir && node.children
          ? { ...node, children: sortFileTree(node.children, "name") }
          : node,
      ),
      manualOrder,
    );
  }
  const compare = compareNodes(mode);
  return nodes
    .map((node) =>
      node.isDir && node.children
        ? { ...node, children: sortFileTree(node.children, mode) }
        : node,
    )
    .sort(compare);
}

/** Path key shared with the sidebar matching: lowercase, `/`, no trailing slash. */
export function normalizeTreePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function parentKeyOf(key: string): string {
  if (key === "") return "";
  const slash = key.lastIndexOf("/");
  if (slash < 0) return "";
  if (slash === 0) return "/";
  return key.slice(0, slash);
}

function baseNameOf(path: string): string {
  const trimmed = path.replace(/\\/g, "/").replace(/\/+$/, "");
  const slash = trimmed.lastIndexOf("/");
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

function isUnderOrSelf(key: string, prefixKey: string): boolean {
  return key === prefixKey || key.startsWith(`${prefixKey}/`);
}

export function getFolderOverride(
  prefs: SidebarSortPrefs,
  folderPath: string,
): FolderSortOverride | undefined {
  const key = normalizeTreePath(folderPath);
  const normalized = normalizeSortPrefs(prefs);
  return normalized.folderOverrides[key];
}

export function getManualOrder(
  prefs: SidebarSortPrefs,
  folderPath: string,
): string[] {
  const key = normalizeTreePath(folderPath);
  return normalizeSortPrefs(prefs).manualOrders[key] ?? [];
}

export interface FolderSortOrigin {
  /** Effective sort mode shown in the UI and applied to children. */
  effective: SidebarSortMode;
  /** Override stored directly on this folder, if any. */
  ownOverride: FolderSortOverride | undefined;
  /** Nearest strict ancestor override, if any. */
  inherited: { mode: FolderSortOverride; fromPath: string } | null;
}

/**
 * Resolve where a folder's effective sort mode comes from: its own override,
 * the nearest strict ancestor override, or the global mode. Paths are compared
 * with the shared normalized path key so case, separators, trailing slashes,
 * root folders and lookalike siblings (`docs` vs `docs2`) never collide.
 */
export function resolveFolderSortOrigin(
  folderPath: string,
  globalMode: SidebarSortMode,
  folderOverrides: Record<string, FolderSortOverride>,
): FolderSortOrigin {
  const normalized = normalizeSortPrefs({
    globalMode,
    folderOverrides,
  });
  const key = normalizeTreePath(folderPath);
  const ownOverride = normalized.folderOverrides[key];
  let inherited: FolderSortOrigin["inherited"] = null;
  let ancestor = key ? parentKeyOf(key) : "";
  while (ancestor) {
    const mode = normalized.folderOverrides[ancestor];
    if (mode) {
      inherited = { mode, fromPath: ancestor };
      break;
    }
    const parent = parentKeyOf(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  return {
    effective: ownOverride ?? inherited?.mode ?? normalized.globalMode,
    ownOverride,
    inherited,
  };
}

/**
 * Effective sort mode of a directory: nearest ancestor override (including the
 * directory itself) wins, otherwise the global mode. A directory's own manual
 * order is untouched while an override makes it auto-sorted.
 */
export function resolveFolderSortMode(
  folderPath: string,
  globalMode: SidebarSortMode,
  folderOverrides: Record<string, FolderSortOverride>,
): SidebarSortMode {
  return resolveFolderSortOrigin(folderPath, globalMode, folderOverrides).effective;
}

/** Sort the whole tree using per-directory effective modes and manual orders. */
export function sortTreeWithPrefs(
  nodes: FileNode[],
  folderPath: string,
  prefs: SidebarSortPrefs,
): FileNode[] {
  const normalized = normalizeSortPrefs(prefs);
  const base = folderPath.replace(/[\\/]+$/, "");

  const sortLevel = (dirPath: string, list: FileNode[]): FileNode[] => {
    const dirKey = normalizeTreePath(dirPath);
    const wrapped = list.map((node) => {
      if (!node.isDir || !node.children) return node;
      const childPath = base ? `${base}/${node.relPath}` : node.relPath;
      return { ...node, children: sortLevel(childPath, node.children) };
    });
    if (!dirKey) return orderNodesManually(wrapped, []);
    const mode = resolveFolderSortMode(
      dirKey,
      normalized.globalMode,
      normalized.folderOverrides,
    );
    if (mode === "manual") {
      return orderNodesManually(wrapped, normalized.manualOrders[dirKey] ?? []);
    }
    return wrapped.slice().sort(compareNodes(mode));
  };

  return sortLevel(folderPath, nodes);
}

/** Reconcile a stored order against the current direct children. */
export function reconcileManualOrder(
  nodes: FileNode[],
  storedNames: string[] = [],
): string[] {
  return orderNodesManually(nodes, storedNames).map((node) => node.name);
}

/**
 * Insert `sourceName` before/after `targetName` within the same folder group.
 * Returns the full reconciled direct-child order, or null when the move is
 * invalid (missing node, same node, or crossing the folder/file boundary).
 */
export function moveManualOrderName(
  nodes: FileNode[],
  storedNames: string[],
  sourceName: string,
  targetName: string,
  position: "before" | "after",
): string[] | null {
  const current = reconcileManualOrder(nodes, storedNames);
  const lowerSource = sourceName.toLowerCase();
  const lowerTarget = targetName.toLowerCase();
  if (lowerSource === lowerTarget) return null;
  const sourceNode = nodes.find((node) => node.name.toLowerCase() === lowerSource);
  const targetNode = nodes.find((node) => node.name.toLowerCase() === lowerTarget);
  if (!sourceNode || !targetNode || sourceNode.isDir !== targetNode.isDir) {
    return null;
  }
  const sourceActual = current.find((name) => name.toLowerCase() === lowerSource);
  if (!sourceActual) return null;
  const without = current.filter((name) => name !== sourceActual);
  const targetIndex = without.findIndex(
    (name) => name.toLowerCase() === lowerTarget,
  );
  if (targetIndex < 0) return null;
  without.splice(position === "before" ? targetIndex : targetIndex + 1, 0, sourceActual);
  return without;
}

export function manualOrderEqual(a: string[], b: string[]): boolean {
  return (
    a.length === b.length &&
    a.every((name, index) => name.toLowerCase() === b[index].toLowerCase())
  );
}

/**
 * Drop persisted sort state for a removed path (and its descendants) and
 * remove its name from the parent directory's manual order. Pure helper used
 * by the browser mock and tests; Rust mirrors this in `state.db`.
 */
export function removeSortStateUnder(
  prefs: SidebarSortPrefs,
  removedPath: string,
): SidebarSortPrefs {
  const normalized = normalizeSortPrefs(prefs);
  const key = normalizeTreePath(removedPath);
  const base = baseNameOf(removedPath).toLowerCase();
  const manualOrders: Record<string, string[]> = {};
  for (const [storedKey, names] of Object.entries(normalized.manualOrders)) {
    if (isUnderOrSelf(storedKey, key)) continue;
    if (storedKey === parentKeyOf(key)) {
      const filtered = names.filter((name) => name.toLowerCase() !== base);
      if (filtered.length === 0) continue;
      manualOrders[storedKey] = filtered;
    } else {
      manualOrders[storedKey] = [...names];
    }
  }
  const folderOverrides: Record<string, FolderSortOverride> = {};
  for (const [storedKey, mode] of Object.entries(normalized.folderOverrides)) {
    if (isUnderOrSelf(storedKey, key)) continue;
    folderOverrides[storedKey] = mode;
  }
  return {
    globalMode: normalized.globalMode,
    manualOrders,
    folderOverrides,
  };
}

/**
 * Migrate persisted sort state after renaming/moving `oldPath` to `newPath`:
 * keys for the path and descendants move, overrides follow the folder, and the
 * parent manual lists keep the renamed child in place (same parent) or drop it
 * from the source and append it to the destination list when one exists.
 */
export function renameSortStateUnder(
  prefs: SidebarSortPrefs,
  oldPath: string,
  newPath: string,
): SidebarSortPrefs {
  const normalized = normalizeSortPrefs(prefs);
  const oldKey = normalizeTreePath(oldPath);
  const newKey = normalizeTreePath(newPath);
  if (!oldKey || !newKey || oldKey === newKey) {
    return {
      globalMode: normalized.globalMode,
      manualOrders: Object.fromEntries(
        Object.entries(normalized.manualOrders).map(([key, names]) => [key, [...names]]),
      ),
      folderOverrides: { ...normalized.folderOverrides },
    };
  }
  const oldBase = baseNameOf(oldPath).toLowerCase();
  const newDisplayName = baseNameOf(newPath) || baseNameOf(newKey);
  const newBase = newDisplayName.toLowerCase();

  const manualOrders: Record<string, string[]> = {};
  for (const [storedKey, names] of Object.entries(normalized.manualOrders)) {
    if (isUnderOrSelf(storedKey, oldKey)) {
      const suffix = storedKey.slice(oldKey.length);
      manualOrders[`${newKey}${suffix}`] = [...names];
    } else {
      manualOrders[storedKey] = [...names];
    }
  }
  const folderOverrides: Record<string, FolderSortOverride> = {};
  for (const [storedKey, mode] of Object.entries(normalized.folderOverrides)) {
    if (isUnderOrSelf(storedKey, oldKey)) {
      const suffix = storedKey.slice(oldKey.length);
      folderOverrides[`${newKey}${suffix}`] = mode;
    } else {
      folderOverrides[storedKey] = mode;
    }
  }

  const oldParent = parentKeyOf(oldKey);
  const newParent = parentKeyOf(newKey);
  if (oldParent === newParent) {
    const row = manualOrders[oldParent];
    if (row) {
      manualOrders[oldParent] = row.map((name) =>
        name.toLowerCase() === oldBase ? newDisplayName : name,
      );
    }
  } else {
    const oldRow = manualOrders[oldParent];
    if (oldRow) {
      const filtered = oldRow.filter((name) => name.toLowerCase() !== oldBase);
      if (filtered.length === 0) delete manualOrders[oldParent];
      else manualOrders[oldParent] = filtered;
    }
    const newRow = manualOrders[newParent];
    if (newRow && !newRow.some((name) => name.toLowerCase() === newBase)) {
      manualOrders[newParent] = [...newRow, newDisplayName];
    }
  }

  return {
    globalMode: normalized.globalMode,
    manualOrders,
    folderOverrides,
  };
}

export interface PinnedTreeEntry {
  node: FileNode;
  absolutePath: string;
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
