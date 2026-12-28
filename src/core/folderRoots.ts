import type {
  SearchScope,
  SessionRootSnapshot,
  SessionSnapshot,
  SessionSplitSnapshot,
  SessionTabSnapshot,
} from "../types/document";
import type { FolderRoot } from "../types/workspace";
import { baseNameOf } from "./fileKind";
import { docPathKey } from "./paths";

/**
 * Normalized root identity key: verbatim `\\?\` prefix stripped (UNC collapses
 * to `//`), separators to `/`, trailing slashes dropped, lowercased. Mirrors
 * `docPathKey` so root identity matches comment/asset path keys.
 */
export function rootKeyOf(path: string): string {
  return docPathKey(path);
}

/** Last path segment without trailing separators; falls back to the input. */
export function baseNameOfPath(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  if (!trimmed) return path;
  return baseNameOf(trimmed) || trimmed;
}

/**
 * Longest-prefix root ownership. Matching is normalized (case, separators,
 * trailing slash, `\\?\`); a prefix only matches at a `/` boundary or when the
 * path equals the root itself. Nested roots resolve to the deepest one.
 */
export function findRootForPath<T extends { path: string }>(
  roots: readonly T[],
  absPath: string,
): T | null {
  const targetKey = rootKeyOf(absPath);
  if (!targetKey) return null;
  let best: T | null = null;
  let bestLen = -1;
  for (const root of roots) {
    const key = rootKeyOf(root.path);
    if (!key) continue;
    if (targetKey !== key && !targetKey.startsWith(`${key}/`)) continue;
    if (key.length > bestLen) {
      best = root;
      bestLen = key.length;
    }
  }
  return best;
}

/** Pinned roots first (stable order preserved), then unpinned in array order. */
export function sortRootsForDisplay(roots: readonly FolderRoot[]): FolderRoot[] {
  return [
    ...roots.filter((root) => root.pinned),
    ...roots.filter((root) => !root.pinned),
  ];
}

/**
 * Append a new root; an existing root with the same `rootKeyOf` is a duplicate
 * and leaves the list unchanged.
 */
export function addRootToList(
  roots: readonly FolderRoot[],
  path: string,
  name?: string,
): { roots: FolderRoot[]; added: boolean; index: number } {
  const key = rootKeyOf(path);
  const existingIndex = roots.findIndex((root) => rootKeyOf(root.path) === key);
  if (existingIndex >= 0) {
    return { roots: [...roots], added: false, index: existingIndex };
  }
  const trimmedName = name?.trim();
  const root: FolderRoot = {
    path,
    name: trimmedName || baseNameOfPath(path),
    collapsed: false,
    pinned: false,
  };
  return { roots: [...roots, root], added: true, index: roots.length };
}

/** Remove the root matching `rootKey`; returns a new array, unchanged if absent. */
export function removeRootFromList(
  roots: readonly FolderRoot[],
  rootKey: string,
): FolderRoot[] {
  const key = rootKeyOf(rootKey);
  const index = roots.findIndex((root) => rootKeyOf(root.path) === key);
  if (index < 0) return [...roots];
  return [...roots.slice(0, index), ...roots.slice(index + 1)];
}

/** Toggle the root's pinned flag; returns a new array, unchanged if absent. */
export function setRootPinned(
  roots: readonly FolderRoot[],
  rootKey: string,
  pinned: boolean,
): FolderRoot[] {
  const key = rootKeyOf(rootKey);
  return roots.map((root) =>
    rootKeyOf(root.path) === key && root.pinned !== pinned
      ? { ...root, pinned }
      : root,
  );
}

/** Toggle the root's collapsed flag; returns a new array, unchanged if absent. */
export function setRootCollapsed(
  roots: readonly FolderRoot[],
  rootKey: string,
  collapsed: boolean,
): FolderRoot[] {
  const key = rootKeyOf(rootKey);
  return roots.map((root) =>
    rootKeyOf(root.path) === key && root.collapsed !== collapsed
      ? { ...root, collapsed }
      : root,
  );
}

/**
 * Normalize a stored session snapshot (old single-folder or multi-root).
 * Tolerates missing, malformed, duplicate and unknown fields; a legacy
 * `folder` synthesizes a single root when `roots` yields none.
 */
export function migrateSessionSnapshot(
  raw: SessionSnapshot | null | undefined,
): {
  roots: FolderRoot[];
  searchScope: SearchScope;
  tabs: SessionTabSnapshot[];
  activeTab: string | null;
  sidebarOpen: boolean;
  split: SessionSplitSnapshot | null;
} {
  const source = raw ?? null;
  const roots: FolderRoot[] = [];
  const seen = new Set<string>();
  const rawRoots: unknown[] =
    source && Array.isArray(source.roots) ? (source.roots as unknown[]) : [];
  for (const item of rawRoots) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const path = typeof record.path === "string" ? record.path.trim() : "";
    if (!path) continue;
    const key = rootKeyOf(path);
    if (seen.has(key)) continue;
    seen.add(key);
    const rawName = typeof record.name === "string" ? record.name.trim() : "";
    roots.push({
      path,
      name: rawName || baseNameOfPath(path),
      collapsed: Boolean(record.collapsed),
      pinned: Boolean(record.pinned),
    });
  }
  if (roots.length === 0 && source && typeof source.folder === "string") {
    const folderPath = source.folder.trim();
    if (folderPath) {
      roots.push({
        path: folderPath,
        name: baseNameOfPath(folderPath),
        collapsed: false,
        pinned: false,
      });
    }
  }
  return {
    roots,
    searchScope: source?.searchScope === "all" ? "all" : "active",
    tabs: source && Array.isArray(source.tabs) ? [...source.tabs] : [],
    activeTab:
      source && typeof source.activeTab === "string" ? source.activeTab : null,
    sidebarOpen:
      source && typeof source.sidebarOpen === "boolean"
        ? source.sidebarOpen
        : true,
    split: source?.split ?? null,
  };
}

/** Persisted per-root fields for a session snapshot (all four always present). */
export function buildSessionRoots(
  roots: readonly FolderRoot[],
): SessionRootSnapshot[] {
  return roots.map((root) => ({
    path: root.path,
    name: root.name,
    collapsed: root.collapsed,
    pinned: root.pinned,
  }));
}

/**
 * Active root key: the active tab's owning root, else the last interacted
 * root when it still exists, else the first root in display order.
 */
export function resolveActiveRootKey(
  roots: readonly FolderRoot[],
  activeTabPath: string | null,
  lastInteractedKey: string | null,
): string | null {
  if (roots.length === 0) return null;
  if (activeTabPath) {
    const owner = findRootForPath(roots, activeTabPath);
    if (owner) return rootKeyOf(owner.path);
  }
  if (lastInteractedKey) {
    const normalized = rootKeyOf(lastInteractedKey);
    const match = roots.find((root) => rootKeyOf(root.path) === normalized);
    if (match) return rootKeyOf(match.path);
  }
  const first = sortRootsForDisplay(roots)[0];
  return first ? rootKeyOf(first.path) : null;
}
