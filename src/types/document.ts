export type FileEncoding = "utf-8" | "utf-8-bom" | "gb18030" | "utf-16le" | "utf-16be";
export type FileEol = "lf" | "crlf";
/** Reading column width: standard 780px, wide 980px, or the full stage. */
export type PageWidthMode = "standard" | "wide" | "full";

/** Which editor renders a document: Markdown WYSIWYG, highlighted code, or plain prose. */
export type EditorKind = "md" | "code" | "text";

export type DocumentSaveState =
  | "clean"
  | "dirty"
  | "saving"
  | "saved"
  | "external_conflict"
  | "error";

export interface ReadDocumentPayload {
  content: string;
  sha256: string;
  encoding: FileEncoding;
  eol: FileEol;
  sizeBytes: number;
  isLargeFile: boolean;
  /** Disk modification time (Unix ms) at the moment of the read. */
  modifiedMs: number;
  /** First-seen creation time (Unix ms), persisted in AppData state.db. */
  createdMs: number;
}

export interface WriteDocumentPayload {
  sha256: string;
  sizeBytes: number;
  modifiedMs: number;
  createdMs: number;
}

/** A Markdown document whose relative references were rewritten by a move/rename. */
export interface RelocatedFile {
  path: string;
  content: string;
  sha256: string;
  sizeBytes: number;
  modifiedMs: number;
}

/** A resource file or folder that travelled with its document. */
export interface RelocatedAsset {
  from: string;
  to: string;
}

export interface RelocateResult {
  finalPath: string;
  updatedFiles: RelocatedFile[];
  movedAssets: RelocatedAsset[];
  warnings: string[];
}

/** Cheap disk state used for external-change detection (no file contents). */
export interface DiskFingerprint {
  exists: boolean;
  modifiedMs: number;
  sizeBytes: number;
}

export type TabKind = "document" | "overview";

export interface FolderOverviewTarget {
  /** Absolute root path as granted (taken verbatim from FolderRoot.path). */
  rootPath: string;
  /** Root-relative "/" separated directory; "" means the root itself. */
  relDir: string;
}

/** One tab in the Hot Exit session snapshot (stored only in AppData). */
export interface SessionTabSnapshot {
  path: string | null;
  fileName: string;
  content: string;
  encoding: FileEncoding;
  eol: FileEol;
  dirty: boolean;
  /** Disk sha256 the buffered content was based on when the snapshot was saved. */
  baseDiskSha256?: string;
  untitledSeq?: number | null;
  /** Pinned tabs stay at the left of their pane and ignore close shortcuts. */
  pinned?: boolean;
  /** Last reading scroll position (px) of this document. */
  scrollTop?: number;
  /** Last known disk timestamps (Unix ms), if the tab had them at snapshot time. */
  modifiedMs?: number | null;
  createdMs?: number | null;
  /** Missing means a regular document tab. */
  kind?: TabKind;
  overviewRootPath?: string;
  overviewRelDir?: string;
}

/** Saved left/right split layout. Tab identifiers are paths or `untitled:<n>`. */
export interface SessionSplitSnapshot {
  ratio: number;
  activePane: "left" | "right";
  leftOrder: string[];
  rightOrder: string[];
  leftActive: string | null;
  rightActive: string | null;
}

/** Where quick-open / full-text search looks: the active root only or all opened roots. */
export type SearchScope = "active" | "all";

/** One opened folder root in the Hot Exit session snapshot. */
export interface SessionRootSnapshot {
  path: string;
  name?: string;
  collapsed?: boolean;
  pinned?: boolean;
}

export interface SessionSnapshot {
  /** Legacy field, double-written as `roots[0]?.path ?? null`; reads prefer `roots`. */
  folder: string | null;
  /** Authoritative multi-root list; when missing, the legacy `folder` synthesizes one root. */
  roots?: SessionRootSnapshot[];
  /** Persisted quick-open / full-text search scope; defaults to `"active"`. */
  searchScope?: SearchScope;
  activeTab: string | null;
  sidebarOpen: boolean;
  tabs: SessionTabSnapshot[];
  split?: SessionSplitSnapshot | null;
}

/** Where new images are placed: beside the document (`<name>.assets`) or the shared `assets/` folder. */
export type ImagePlacement = "beside" | "assets";

export interface SavedImageAsset {
  relPath: string;
  markdownPath: string;
  absolutePath: string;
}

export interface CrashDraftRecord {
  path: string;
  content: string;
  baseDiskSha256: string;
  updatedAt: number;
}

export interface SearchMatch {
  rootPath: string;
  relPath: string;
  fileName: string;
  fileType: string;
  line: number;
  column: number;
  preview: string;
}

export interface DocumentSession {
  /** Absolute path, or `untitled:<n>` for a buffer that has never been saved. */
  key: string;
  path: string | null;
  fileName: string;
  extension: string;
  editorKind: EditorKind;
  content: string;
  diskSha256: string;
  encoding: FileEncoding;
  eol: FileEol;
  sizeBytes: number;
  isLargeFile: boolean;
  isDirty: boolean;
  /** Pinned tabs stay at the left of their pane and resist Ctrl+W / close. */
  pinned: boolean;
  reloadVersion: number;
  saveState: DocumentSaveState;
  lastSavedAt: number | null;
  /** Disk modification time (Unix ms) last observed for this document. */
  modifiedMs?: number | null;
  /** First-seen creation time (Unix ms); absent until known. */
  createdMs?: number | null;
  errorMessage?: string;
  /** Missing means a regular document tab. */
  kind?: TabKind;
  /** Present only when kind === "overview". */
  overview?: FolderOverviewTarget;
}

export type OverviewFileKind = "markdown" | "text";

export interface FolderOverviewFolder {
  name: string;
  /** Root-relative, "/" separated. */
  relDir: string;
  modifiedMs: number;
  /** Recursive count of .md/.markdown files. */
  noteCount: number;
  noteCountTruncated: boolean;
  unreadable?: boolean;
}

export interface FolderOverviewFile {
  name: string;
  /** Root-relative, "/" separated. */
  relPath: string;
  /** Lowercase extension without the dot; "" when there is none. */
  fileType: string;
  kind: OverviewFileKind;
  sizeBytes: number;
  modifiedMs: number;
  summary: string | null;
  summaryTruncated: boolean;
  wordSample: string | null;
  wordCountTruncated: boolean;
  readable: boolean;
  isSymlink: boolean;
  linkBroken: boolean;
}

export interface FolderOverviewPayload {
  rootPath: string;
  relDir: string;
  recursive: boolean;
  generatedAt: number;
  folders: FolderOverviewFolder[];
  files: FolderOverviewFile[];
  totalFolders: number;
  totalFiles: number;
  skippedFiles: number;
  truncated: boolean;
}

export interface FolderOverviewOptions {
  includeSummaries?: boolean;
  recursive?: boolean;
  maxEntries?: number;
}

export type OverviewSortKey = "name" | "modified" | "size" | "words";
export type OverviewSortDir = "asc" | "desc";

export interface OverviewSort {
  key: OverviewSortKey;
  dir: OverviewSortDir;
}

export interface FolderOverviewPrefs {
  version: 1;
  viewMode: "card" | "list";
  /** Keyed by normalizePath(absDir): lowercase, "/" separators, absolute dir. */
  folderSorts: Record<string, OverviewSort>;
}

export interface OutlineItem {
  id: string;
  label: string;
  level: number;
  line?: number;
  kind?: "heading" | "class" | "function" | "sql-section" | "sql-cte" | "sql-ddl";
}