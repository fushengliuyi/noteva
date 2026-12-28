import type {
  DocumentSession,
  FolderOverviewFile,
  FolderOverviewFolder,
  FolderOverviewPrefs,
  FolderOverviewTarget,
  OverviewSort,
  OverviewSortDir,
  OverviewSortKey,
} from "../types/document";
import type { FolderRoot } from "../types/workspace";
import { countWords } from "./wordCount";
import { baseNameOfPath, findRootForPath, rootKeyOf } from "./folderRoots";
import { joinFolderPath } from "./paths";

const OVERVIEW_SORT_KEYS: readonly OverviewSortKey[] = [
  "name",
  "modified",
  "size",
  "words",
];

const OVERVIEW_SORT_DIRS: readonly OverviewSortDir[] = ["asc", "desc"];

export const OVERVIEW_SORT_LIMIT = 200;

export const DEFAULT_OVERVIEW_SORT: OverviewSort = { key: "name", dir: "asc" };

export function normalizeRelDir(relDir: string): string {
  const parts = relDir.replace(/\\/g, "/").split("/");
  const out: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    out.push(part);
  }
  return out.join("/");
}

/** Empty is allowed (the root). Rejects absolute paths, drive letters, `..` and NUL. */
export function isSafeRelDir(relDir: string): boolean {
  if (typeof relDir !== "string" || relDir.includes("\0")) return false;
  const slash = relDir.replace(/\\/g, "/");
  if (slash.startsWith("/")) return false;
  if (/^[A-Za-z]:/.test(slash)) return false;
  return !slash.split("/").some((part) => part === "..");
}

export function overviewTabKey(rootPath: string, relDir: string): string {
  return `overview:${rootKeyOf(rootPath)}::${normalizeRelDir(relDir).toLowerCase()}`;
}

export function isOverviewTab(tab: Pick<DocumentSession, "kind">): boolean {
  return tab.kind === "overview";
}

export function dirDisplayName(rootName: string, relDir: string): string {
  const normalized = normalizeRelDir(relDir);
  if (!normalized) return rootName;
  const idx = normalized.lastIndexOf("/");
  return idx < 0 ? normalized : normalized.slice(idx + 1);
}

export function overviewTabTitle(rootName: string, relDir: string): string {
  return `概览 · ${dirDisplayName(rootName, relDir)}`;
}

export function parentRelDir(relDir: string): string | null {
  const normalized = normalizeRelDir(relDir);
  if (!normalized) return null;
  const idx = normalized.lastIndexOf("/");
  return idx < 0 ? "" : normalized.slice(0, idx);
}

export interface OverviewBreadcrumbSegment {
  label: string;
  relDir: string;
}

export function breadcrumbSegments(
  rootName: string,
  relDir: string,
): OverviewBreadcrumbSegment[] {
  const segments: OverviewBreadcrumbSegment[] = [
    { label: rootName, relDir: "" },
  ];
  const normalized = normalizeRelDir(relDir);
  if (!normalized) return segments;
  const parts = normalized.split("/");
  let acc = "";
  for (const part of parts) {
    acc = acc ? `${acc}/${part}` : part;
    segments.push({ label: part, relDir: acc });
  }
  return segments;
}

export function joinRelDir(relDir: string, name: string): string {
  const base = normalizeRelDir(relDir);
  const child = normalizeRelDir(name);
  if (!base) return child;
  if (!child) return base;
  return `${base}/${child}`;
}

export function absDirOf(rootPath: string, relDir: string): string {
  return joinFolderPath(rootPath.replace(/\\/g, "/"), normalizeRelDir(relDir));
}

function normalizeDirKey(absDir: string): string {
  return absDir.replace(/\\/g, "/").toLowerCase();
}

export function overviewFileAbsPath(
  rootPath: string,
  file: Pick<FolderOverviewFile, "relPath">,
): string {
  return joinFolderPath(rootPath, file.relPath);
}

export function overviewTabRootTag(
  tab: Pick<DocumentSession, "kind" | "overview">,
): string | null {
  if (tab.kind !== "overview" || !tab.overview?.rootPath) return null;
  return baseNameOfPath(tab.overview.rootPath);
}

export function createOverviewSession(
  rootPath: string,
  rootName: string,
  relDir: string,
  options?: { pinned?: boolean },
): DocumentSession {
  const normalizedRel = normalizeRelDir(relDir);
  const key = overviewTabKey(rootPath, normalizedRel);
  return {
    key,
    path: null,
    fileName: overviewTabTitle(rootName, normalizedRel),
    extension: "",
    editorKind: "text",
    content: "",
    diskSha256: "",
    encoding: "utf-8",
    eol: "lf",
    sizeBytes: 0,
    isLargeFile: false,
    isDirty: false,
    pinned: options?.pinned ?? false,
    reloadVersion: 0,
    saveState: "clean",
    lastSavedAt: null,
    modifiedMs: null,
    createdMs: null,
    kind: "overview",
    overview: { rootPath, relDir: normalizedRel },
  };
}

function relativeSegments(ownerPath: string, absDir: string): string | null {
  const ownerSlash = ownerPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const absSlash = absDir.replace(/\\/g, "/").replace(/\/+$/, "");
  const ownerKey = ownerSlash.toLowerCase();
  const absKey = absSlash.toLowerCase();
  if (absKey === ownerKey) return "";
  if (!absKey.startsWith(`${ownerKey}/`)) return null;
  const ownerParts = ownerSlash.split("/").filter(Boolean);
  const absParts = absSlash.split("/").filter(Boolean);
  if (absParts.length < ownerParts.length) return null;
  return absParts.slice(ownerParts.length).join("/");
}

/**
 * Recompute the owning root and root-relative directory after authorization or
 * a move. Returns null when the directory is not under any root.
 */
export function resolveOverviewTargetAfterMove(
  roots: readonly FolderRoot[],
  _oldAbsDir: string,
  newAbsDir: string,
): FolderOverviewTarget | null {
  if (!newAbsDir) return null;
  const owner = findRootForPath(roots, newAbsDir);
  if (!owner) return null;
  const relDir = relativeSegments(owner.path, newAbsDir);
  if (relDir === null) return null;
  return { rootPath: owner.path, relDir };
}

export function resolveOverviewRestoreTarget(
  snapshotTarget: FolderOverviewTarget | null | undefined,
  roots: readonly FolderRoot[],
): FolderOverviewTarget | null {
  if (!snapshotTarget || !snapshotTarget.rootPath) return null;
  if (!isSafeRelDir(snapshotTarget.relDir ?? "")) return null;
  const relDir = normalizeRelDir(snapshotTarget.relDir ?? "");
  const absDir = absDirOf(snapshotTarget.rootPath, relDir);
  const owner = findRootForPath(roots, absDir);
  if (!owner) return null;
  if (rootKeyOf(owner.path) === rootKeyOf(snapshotTarget.rootPath)) {
    return { rootPath: owner.path, relDir };
  }
  const ownerRel = relativeSegments(owner.path, absDir);
  if (ownerRel === null) return null;
  return { rootPath: owner.path, relDir: ownerRel };
}

export interface OverviewPathAffectedTab {
  tab: DocumentSession;
  key: string;
  absDir: string;
}

/**
 * Overview tabs whose directory equals or lies inside the changed path. Used
 * for both move/rename rewrites and trash/root-removal candidate sets; callers
 * classify them against the surviving roots.
 */
export function overviewTabsAffectedByPath(
  tabs: readonly DocumentSession[],
  changedAbsDir: string,
): {
  rewrites: OverviewPathAffectedTab[];
  closes: OverviewPathAffectedTab[];
} {
  const baseKey = normalizeDirKey(changedAbsDir).replace(/\/+$/, "");
  const matches: OverviewPathAffectedTab[] = [];
  for (const tab of tabs) {
    if (tab.kind !== "overview" || !tab.overview) continue;
    const absDir = absDirOf(tab.overview.rootPath, tab.overview.relDir);
    const key = normalizeDirKey(absDir).replace(/\/+$/, "");
    if (key === baseKey || key.startsWith(`${baseKey}/`)) {
      matches.push({ tab, key: tab.key, absDir });
    }
  }
  return {
    rewrites: matches.map((entry) => ({ ...entry })),
    closes: matches.map((entry) => ({ ...entry })),
  };
}

function compareNames(a: string, b: string): number {
  return a.localeCompare(b, "zh-Hans-CN", {
    numeric: true,
    sensitivity: "base",
  });
}

export function overviewFileWordCount(file: FolderOverviewFile): number | null {
  if (file.kind !== "markdown" || !file.readable || file.wordSample === null) {
    return null;
  }
  return countWords(file.wordSample).words;
}

export function overviewFileSortValue(
  entry: FolderOverviewFile | FolderOverviewFolder,
  key: OverviewSortKey,
): number | null {
  if (key === "modified") return entry.modifiedMs ?? 0;
  if (key === "size") {
    return "sizeBytes" in entry ? entry.sizeBytes : null;
  }
  if (key === "words") {
    return "sizeBytes" in entry ? overviewFileWordCount(entry) : null;
  }
  return null;
}

export function compareOverviewEntries(
  sort: OverviewSort,
  a: FolderOverviewFile | FolderOverviewFolder,
  b: FolderOverviewFile | FolderOverviewFolder,
): number {
  if (sort.key === "name") {
    const cmp = compareNames(a.name, b.name);
    return sort.dir === "asc" ? cmp : -cmp;
  }
  const va = overviewFileSortValue(a, sort.key);
  const vb = overviewFileSortValue(b, sort.key);
  if (va === null && vb === null) return compareNames(a.name, b.name);
  if (va === null) return 1;
  if (vb === null) return -1;
  const cmp = va - vb;
  if (cmp !== 0) return sort.dir === "asc" ? cmp : -cmp;
  return compareNames(a.name, b.name);
}

export function sortOverviewFiles(
  files: readonly FolderOverviewFile[],
  sort: OverviewSort,
): FolderOverviewFile[] {
  if (sort.key === "name") {
    return [...files].sort((a, b) => compareOverviewEntries(sort, a, b));
  }
  const wordCache = new Map<FolderOverviewFile, number | null>();
  if (sort.key === "words") {
    for (const file of files) wordCache.set(file, overviewFileWordCount(file));
  }
  return [...files].sort((a, b) => {
    if (sort.key === "words") {
      const va = wordCache.get(a) ?? null;
      const vb = wordCache.get(b) ?? null;
      if (va === null && vb === null) return compareNames(a.name, b.name);
      if (va === null) return 1;
      if (vb === null) return -1;
      const cmp = va - vb;
      if (cmp !== 0) return sort.dir === "asc" ? cmp : -cmp;
      return compareNames(a.name, b.name);
    }
    return compareOverviewEntries(sort, a, b);
  });
}

export function sortOverviewFolders(
  folders: readonly FolderOverviewFolder[],
): FolderOverviewFolder[] {
  return [...folders].sort((a, b) => compareNames(a.name, b.name));
}

export function partitionPinned(
  files: readonly FolderOverviewFile[],
  pinnedAbsPaths: readonly string[],
  rootPath: string,
  sort: OverviewSort,
): { pinned: FolderOverviewFile[]; unpinned: FolderOverviewFile[] } {
  const byAbsPath = new Map<string, FolderOverviewFile>();
  for (const file of files) {
    byAbsPath.set(
      normalizeDirKey(overviewFileAbsPath(rootPath, file)),
      file,
    );
  }
  const pinned: FolderOverviewFile[] = [];
  const pinnedSet = new Set<FolderOverviewFile>();
  for (const pinnedPath of pinnedAbsPaths) {
    const file = byAbsPath.get(normalizeDirKey(pinnedPath));
    if (!file || pinnedSet.has(file)) continue;
    pinnedSet.add(file);
    pinned.push(file);
  }
  const unpinned = sortOverviewFiles(
    files.filter((file) => !pinnedSet.has(file)),
    sort,
  );
  return { pinned, unpinned };
}

export function matchesOverviewFilter(
  entry:
    | Pick<FolderOverviewFile, "name" | "relPath">
    | Pick<FolderOverviewFolder, "name" | "relDir">,
  query: string,
): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  if (entry.name.toLowerCase().includes(q)) return true;
  const relPath = "relPath" in entry ? entry.relPath : entry.relDir;
  return relPath.toLowerCase().includes(q);
}

export function formatOverviewSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatOverviewTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "—";
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(
    date.getDate(),
  )} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatOverviewWords(
  words: number | null,
  truncated = false,
): string {
  if (words === null || !Number.isFinite(words)) return "—";
  return truncated ? `${words}+` : `${words}`;
}

export function overviewFileTitle(file: Pick<FolderOverviewFile, "name" | "fileType" | "kind">): string {
  if (file.fileType === "md" || file.fileType === "markdown") {
    return file.name.replace(/\.(md|markdown)$/i, "");
  }
  if (file.fileType) {
    const suffix = `.${file.fileType}`;
    if (file.name.toLowerCase().endsWith(suffix.toLowerCase())) {
      return file.name.slice(0, file.name.length - suffix.length);
    }
  }
  return file.name;
}

export function defaultFolderOverviewPrefs(): FolderOverviewPrefs {
  return { version: 1, viewMode: "card", folderSorts: {} };
}

function normalizeOverviewSort(raw: unknown): OverviewSort | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (
    !OVERVIEW_SORT_KEYS.includes(record.key as OverviewSortKey) ||
    !OVERVIEW_SORT_DIRS.includes(record.dir as OverviewSortDir)
  ) {
    return null;
  }
  return {
    key: record.key as OverviewSortKey,
    dir: record.dir as OverviewSortDir,
  };
}

export function normalizeFolderOverviewPrefs(
  raw: unknown,
): FolderOverviewPrefs {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return defaultFolderOverviewPrefs();
  }
  const record = raw as Record<string, unknown>;
  const viewMode = record.viewMode === "list" ? "list" : "card";
  const folderSorts: Record<string, OverviewSort> = {};
  const rawSorts = record.folderSorts;
  if (rawSorts && typeof rawSorts === "object" && !Array.isArray(rawSorts)) {
    for (const [rawKey, rawSort] of Object.entries(
      rawSorts as Record<string, unknown>,
    )) {
      const key = normalizeDirKey(rawKey);
      if (!key) continue;
      const sort = normalizeOverviewSort(rawSort);
      if (!sort) continue;
      delete folderSorts[key];
      folderSorts[key] = sort;
    }
  }
  const entries = Object.entries(folderSorts);
  const trimmed =
    entries.length > OVERVIEW_SORT_LIMIT
      ? entries.slice(entries.length - OVERVIEW_SORT_LIMIT)
      : entries;
  return {
    version: 1,
    viewMode,
    folderSorts: Object.fromEntries(trimmed),
  };
}

export function resolveOverviewSort(
  prefs: FolderOverviewPrefs,
  absDirKey: string,
): OverviewSort {
  const normalized = normalizeFolderOverviewPrefs(prefs);
  const key = normalizeDirKey(absDirKey);
  const sort = normalized.folderSorts[key];
  return sort ? { ...sort } : { ...DEFAULT_OVERVIEW_SORT };
}

export function withOverviewSort(
  prefs: FolderOverviewPrefs,
  absDirKey: string,
  sort: OverviewSort,
): FolderOverviewPrefs {
  const normalized = normalizeFolderOverviewPrefs(prefs);
  const key = normalizeDirKey(absDirKey);
  const validSort = normalizeOverviewSort(sort) ?? { ...DEFAULT_OVERVIEW_SORT };
  if (!key) return normalized;
  const folderSorts: Record<string, OverviewSort> = {};
  for (const [storedKey, storedSort] of Object.entries(normalized.folderSorts)) {
    if (storedKey === key) continue;
    folderSorts[storedKey] = storedSort;
  }
  folderSorts[key] = validSort;
  const entries = Object.entries(folderSorts);
  const trimmed =
    entries.length > OVERVIEW_SORT_LIMIT
      ? entries.slice(entries.length - OVERVIEW_SORT_LIMIT)
      : entries;
  return {
    version: 1,
    viewMode: normalized.viewMode,
    folderSorts: Object.fromEntries(trimmed),
  };
}

export function defaultSortDirFor(key: OverviewSortKey): OverviewSortDir {
  return key === "name" ? "asc" : "desc";
}

export function toggleOverviewSort(
  current: OverviewSort,
  clickedKey: OverviewSortKey,
): OverviewSort {
  if (current.key === clickedKey) {
    return {
      key: clickedKey,
      dir: current.dir === "asc" ? "desc" : "asc",
    };
  }
  return { key: clickedKey, dir: defaultSortDirFor(clickedKey) };
}

export function withViewMode(
  prefs: FolderOverviewPrefs,
  mode: FolderOverviewPrefs["viewMode"],
): FolderOverviewPrefs {
  const normalized = normalizeFolderOverviewPrefs(prefs);
  return {
    ...normalized,
    viewMode: mode === "list" ? "list" : "card",
  };
}
