import type {
  CrashDraftRecord,
  DiskFingerprint,
  FileEncoding,
  FileEol,
  FolderOverviewOptions,
  FolderOverviewPayload,
  FolderOverviewPrefs,
  ImagePlacement,
  ReadDocumentPayload,
  RelocateResult,
  RelocatedAsset,
  SavedImageAsset,
  SearchMatch,
  SessionSnapshot,
  WriteDocumentPayload,
} from "../types/document";
import type {
  AuthorizedPath,
  FileNode,
  RecentFile,
  UnusedAsset,
} from "../types/workspace";
import type { MarkdownExportAttachment } from "../core/markdownExport";
import type { EditorPrefs } from "../core/editorPrefs";
import type {
  FolderSortOverride,
  SidebarSortMode,
  SidebarSortPrefs,
} from "../core/fileTreeSort";
import type { CommentAnchor, CommentKind } from "../core/commentAnchor";
import type {
  AppearanceSettings,
  CustomThemeFileInfo,
  CustomThemeListing,
  CustomThemeSource,
  ThemeChangedPayload,
} from "../core/theme";
import type { KeybindingSettings } from "../core/keybindings";

export type { CommentAnchor, CommentKind } from "../core/commentAnchor";
export { QUICK_NOTE_EVENTS } from "../core/quickNote";

export type QuickNoteSaveMode = "newFile" | "append";

export interface QuickNoteSettings {
  v: 1;
  enabled: boolean;
  shortcut: string | null;
  targetDir: string | null;
  saveMode: QuickNoteSaveMode;
}

export interface QuickNoteRuntimeStatus {
  hotkeyActive: boolean;
  lastError: string | null;
}

export interface QuickNoteDraft {
  v: 1;
  title: string;
  body: string;
  updatedAt: number;
}

export interface QuickNoteSaved {
  path: string;
  fileName: string;
  targetDir: string;
  mode: QuickNoteSaveMode;
  created: boolean;
}

/** Unsubscribe callback returned by the quick-note event subscriptions. */
export type UnlistenFn = () => void;

export type OpenPresentation =
  | "otherScreen"
  | "currentScreen"
  | "backgroundOnly";

export const OPEN_PRESENTATION_EVENTS = {
  changed: "app:open-presentation-changed",
} as const;

export interface OpenPresentationIpc {
  getOpenPresentation(): Promise<OpenPresentation>;
  setOpenPresentation(value: OpenPresentation): Promise<OpenPresentation>;
  listenOpenPresentation(
    listener: (value: OpenPresentation) => void,
  ): Promise<() => void>;
}

export interface TraySettingsView {
  enabled: boolean;
  firstHintShown: boolean;
  trayAvailable: boolean;
}

export interface TraySettingsPatch {
  enabled?: boolean;
  firstHintShown?: boolean;
}

export type CloseAction = "closeWindow" | "hideToTray" | "quit" | "ignore";

export const TRAY_EVENTS = {
  settingsChanged: "app:tray-settings-changed",
  newDocument: "app:tray-new-document",
  quitRequested: "app:quit-requested",
  quitCancelled: "app:quit-cancelled",
} as const;

export interface TrayIpc {
  getTraySettings(): Promise<TraySettingsView>;
  setTraySettings(patch: TraySettingsPatch): Promise<TraySettingsView>;
  hideWindowToTray(): Promise<void>;
  takePendingCloseAction(): Promise<CloseAction | null>;
  closeFlowReady(): Promise<void>;
  quitApp(): Promise<void>;
  beginQuit(): Promise<void>;
  confirmQuit(): Promise<void>;
  finishCloseQuit(): Promise<void>;
  cancelQuit(): Promise<void>;
  listenTraySettingsChanged(
    listener: (view: TraySettingsView) => void,
  ): Promise<() => void>;
  listenTrayNewDocument(listener: () => void): Promise<() => void>;
  listenQuitRequested(listener: () => void): Promise<() => void>;
  listenQuitCancelled(listener: () => void): Promise<() => void>;
}

export interface QuickNoteIpc {
  getQuickNoteSettings(): Promise<QuickNoteSettings>;
  setQuickNoteSettings(settings: QuickNoteSettings): Promise<QuickNoteSettings>;
  getQuickNoteRuntimeStatus(): Promise<QuickNoteRuntimeStatus>;
  pickQuickNoteFolder(): Promise<AuthorizedPath | null>;
  useOpenFolderQuickNotes(folderPath: string): Promise<AuthorizedPath>;
  saveQuickNote(title: string, body: string): Promise<QuickNoteSaved>;
  getQuickNoteDraft(): Promise<QuickNoteDraft | null>;
  saveQuickNoteDraft(title: string, body: string): Promise<void>;
  clearQuickNoteDraft(): Promise<void>;
  showQuickNoteWindow(): Promise<void>;
  hideQuickNoteWindow(): Promise<void>;
  beginQuickNoteDrag(): Promise<void>;
  onQuickNoteSettingsChanged(
    listener: (settings: QuickNoteSettings) => void,
  ): Promise<UnlistenFn>;
  onQuickNoteRuntimeStatusChanged(
    listener: (status: QuickNoteRuntimeStatus) => void,
  ): Promise<UnlistenFn>;
  onQuickNoteSaved(listener: (saved: QuickNoteSaved) => void): Promise<UnlistenFn>;
  onQuickNoteShow(listener: () => void): Promise<UnlistenFn>;
}

export interface CommentRecord {
  id: string;
  docPath: string;
  kind: CommentKind;
  anchor: CommentAnchor;
  body: string;
  author: string;
  createdAt: number;
  updatedAt: number;
  resolved: boolean;
  resolvedAt: number | null;
  parentId: string | null;
}

export interface SaveCommentInput {
  id?: string;
  docPath?: string;
  kind?: CommentKind;
  anchor?: CommentAnchor;
  body: string;
  parentId?: string | null;
}

export interface FolderCommentGroup {
  docPath: string;
  unresolvedCount: number;
  resolvedCount: number;
  comments: CommentRecord[];
}

export interface FolderCommentsResult {
  rootPath: string;
  totalUnresolved: number;
  totalResolved: number;
  groups: FolderCommentGroup[];
}

export type TrashKind = "file" | "dir";
export type TrashRetentionDays = 7 | 30 | 90 | null;

export interface TrashEntry {
  id: string;
  displayName: string;
  originalPath: string;
  kind: TrashKind;
  rootPath: string | null;
  deletedAt: number;
  expiresAt: number | null;
  sizeBytes: number;
  childCount: number;
  payloadMissing: boolean;
  canRestoreInPlace: boolean;
}

export interface RestoreTrashPayload {
  entryId: string;
  restoredPath: string;
  displayName: string;
  renamedTo?: string;
}

export interface EmptyTrashPayload {
  purgedCount: number;
  freedBytes: number;
  failedCount: number;
}

export interface CleanupTrashPayload {
  purgedCount: number;
  freedBytes: number;
  failedCount: number;
}

export interface TrashSettings {
  retentionDays: TrashRetentionDays;
}

export interface MarkdownExportLocation {
  path: string;
  name: string;
  /** Names already present in the target's sibling `assets/` folder. */
  existingAssets: string[];
}

export interface MarkdownExportPayload {
  targetPath: string;
  copied: number;
  missing: number;
}

export interface MarkdownExportCopyParams {
  targetPath: string;
  content: string;
  sourceDocPath: string | null;
  attachments: MarkdownExportAttachment[];
}

// ---- Migration import wizard (#58) ----------------------------------------

export type ImportKind = "obsidian" | "logseq" | "markdown";
export type ImportSkipReason =
  | "app-config"
  | "hidden"
  | "ignored"
  | "symlink"
  | "too-large"
  | "too-deep"
  | "unreadable";

export interface ImportSkippedEntry {
  relPath: string;
  reason: ImportSkipReason;
  isDir: boolean;
}

export interface ImportConflictPreview {
  /** Source files whose target relative path already exists as any entry. */
  existingFileConflicts: number;
  /** Real target directories that will be merged. */
  existingDirMerges: number;
  /** Target name is a file/link, or an intermediate directory is unsafe. */
  targetUnsafeCount: number;
  /** Final target path exceeds the Windows 259 UTF-16 limit (Windows only). */
  tooLongPathCount: number;
}

export interface ImportAnalysis {
  sourceDir: string;
  kind: ImportKind;
  markers: string[];
  warnings: string[];
  markdownCount: number;
  markdownBytes: number;
  imageCount: number;
  attachmentCount: number;
  attachmentBytes: number;
  totalBytes: number;
  dirCount: number;
  hasImportable: boolean;
  skipped: ImportSkippedEntry[];
  skippedTotal: number;
  skippedTruncated: boolean;
  scanTruncated: boolean;
  scanLimit: number;
  conflict: ImportConflictPreview | null;
}

export interface ImportExecuteRequest {
  jobId: string;
  sourceDir: string;
  targetDir: string;
  skipExisting: boolean;
}

export type ImportFailureCode =
  | "IO_ERROR"
  | "NAME_CONFLICT"
  | "SOURCE_CHANGED"
  | "TARGET_UNSAFE"
  | "PATH_TOO_LONG"
  | "INVALID_NAME";

export interface ImportFailure {
  relPath: string;
  code: ImportFailureCode;
  message: string;
}

export interface ImportSummary {
  jobId: string;
  sourceDir: string;
  targetDir: string;
  kind: ImportKind;
  cancelled: boolean;
  abortedReason: "DISK_FULL" | null;
  importedCount: number;
  renamedCount: number;
  renamedDirCount: number;
  createdDirCount: number;
  mergedDirCount: number;
  skippedExistingCount: number;
  skippedCount: number;
  skipped: ImportSkippedEntry[];
  skippedTruncated: boolean;
  failed: ImportFailure[];
  failedCount: number;
  failedTruncated: boolean;
  bytesCopied: number;
  notProcessedCount: number;
}

export interface ImportProgress {
  jobId: string;
  phase: "scanning" | "copying";
  processed: number;
  total: number;
  currentRelPath: string | null;
  bytesDone: number;
  bytesTotal: number;
  renamedCount: number;
  failedCount: number;
}

/** #48 external drop-import: per-entry rename report. */
export type FolderImportRenameKind = "file" | "dir";

export interface FolderImportRename {
  /** Final target relative path (relative to the destination folder, / separated). */
  relPath: string;
  /** Expected name (last segment). */
  originalName: string;
  /** Actual name (last segment). */
  finalName: string;
  kind: FolderImportRenameKind;
}

export interface FolderImportSummary {
  jobId: string;
  targetDir: string;
  entriesTotal: number;
  importedCount: number;
  renamedCount: number;
  renamedDirCount: number;
  createdDirCount: number;
  mergedDirCount: number;
  skippedCount: number;
  skipped: ImportSkippedEntry[];
  skippedTruncated: boolean;
  failed: ImportFailure[];
  failedCount: number;
  failedTruncated: boolean;
  renamed: FolderImportRename[];
  renamedTruncated: boolean;
  bytesCopied: number;
  cancelled: boolean;
  abortedReason: "DISK_FULL" | null;
  notProcessedCount: number;
}

/** #53 folder ZIP export: reason an entry was left out of the archive. */
export type FolderZipSkipReason =
  | "symlink"
  | "tooLarge"
  | "tooDeep"
  | "unreadable"
  | "invalidName";

export interface FolderZipSkippedEntry {
  relPath: string;
  reason: FolderZipSkipReason;
  isDir: boolean;
}

export type FolderZipAbortReason = "diskFull" | "zipTooLarge";

export interface FolderZipProgress {
  jobId: string;
  phase: "scanning" | "writing";
  processed: number;
  total: number;
  currentRelPath: string | null;
  bytesDone: number;
  bytesTotal: number;
}

export interface FolderZipSummary {
  jobId: string;
  sourceDir: string;
  targetPath: string;
  rootName: string;
  filesCount: number;
  dirsCount: number;
  bytesTotal: number;
  zipBytes: number;
  ignoredCount: number;
  skippedCount: number;
  skipped: FolderZipSkippedEntry[];
  skippedTruncated: boolean;
  cancelled: boolean;
  abortedReason: FolderZipAbortReason | null;
  notProcessedCount: number;
}

export interface FolderZipExportRequest {
  jobId: string;
  sourceDir: string;
  targetPath: string;
}

export interface CopiedImagePayload {
  width: number;
  height: number;
  byteLength: number;
  mime: string;
  clipboardSeq: number | null;
}

export interface NotevaIpcClient
  extends QuickNoteIpc,
    OpenPresentationIpc,
    TrayIpc {
  readonly isDesktopRuntime: boolean;

  // Editor-first file access (no workspace required)
  pickOpenFile(): Promise<AuthorizedPath | null>;
  /** Native dialog for an `.html` / `.htm` file used as HTML block source. */
  pickHtmlFile(): Promise<AuthorizedPath | null>;
  pickOpenFolder(): Promise<AuthorizedPath | null>;
  pickSaveLocation(defaultName: string): Promise<AuthorizedPath | null>;
  /** Native save dialog for standalone HTML export (defaults to `.html`). */
  pickExportHtmlLocation(defaultName: string): Promise<AuthorizedPath | null>;
  /**
   * Native save dialog for a Markdown copy export. Grants only the chosen
   * target and, when `includeAssets` is true, its sibling `assets/` folder.
   */
  pickExportMarkdownLocation(
    defaultName: string,
    includeAssets: boolean,
    sourceDocPath: string | null,
  ): Promise<MarkdownExportLocation | null>;
  /** Write the Markdown copy first, then copy referenced attachments atomically. */
  exportMarkdownCopy(
    params: MarkdownExportCopyParams,
  ): Promise<MarkdownExportPayload>;
  /** Atomically write an exported file to a dialog-authorized path. */
  writeExportFile(path: string, content: string): Promise<string>;
  authorizePath(path: string): Promise<AuthorizedPath>;
  /** Files/folders passed when the app was launched ("Open with Noteva"). */
  takePendingOpenPaths(): Promise<string[]>;
  /** Hot Exit: persist/restore the open folder, tabs, and unsaved drafts. */
  saveSession(snapshot: SessionSnapshot): Promise<void>;
  loadSession(): Promise<SessionSnapshot | null>;
  readDocument(path: string): Promise<ReadDocumentPayload>;
  /** mtime/size without contents, used to detect external changes on focus. */
  diskFingerprint(path: string): Promise<DiskFingerprint>;
  saveDocument(params: {
    path: string;
    content: string;
    eol: FileEol;
    encoding: FileEncoding;
    expectedDiskSha256?: string;
  }): Promise<WriteDocumentPayload>;
  scanFolder(rootPath: string): Promise<FileNode[]>;
  searchFolder(rootPath: string, query: string): Promise<SearchMatch[]>;
  /** Remove a sidebar folder root and revoke its session path grant (keeping other roots). */
  revokeFolderRoot(path: string, keepRoots: string[]): Promise<void>;
  listRecentFiles(): Promise<RecentFile[]>;
  removeRecentFile(path: string): Promise<void>;
  openExternal(url: string): Promise<void>;
  renamePath(oldPath: string, newPath: string): Promise<RelocateResult>;
  /** Deprecated system-recycle-bin delete; new document deletes use `trashEntry`. */
  trashPath(path: string): Promise<void>;
  /** Move an authorized document or folder into the in-app recycle bin. */
  trashEntry(path: string): Promise<TrashEntry>;
  listTrash(): Promise<TrashEntry[]>;
  /** Restore to the original parent when `targetDir` is null, else to that authorized folder. */
  restoreTrash(id: string, targetDir: string | null): Promise<RestoreTrashPayload>;
  purgeTrash(id: string): Promise<void>;
  emptyTrash(): Promise<EmptyTrashPayload>;
  cleanupExpiredTrash(): Promise<CleanupTrashPayload>;
  getTrashSettings(): Promise<TrashSettings>;
  setTrashSettings(retentionDays: TrashRetentionDays): Promise<TrashSettings>;
  /** Directory picker that authorizes a restore target without opening it. */
  pickRestoreFolder(): Promise<string | null>;
  /**
   * Move an authorized file into an authorized sub-folder (duplicate refused).
   * Resources referenced only by the document follow it and Markdown relative
   * references are rewritten; `restoreAssets` carries undo hints that put
   * migrated resources back under their original names.
   */
  movePathEntry(
    sourcePath: string,
    destDir: string,
    restoreAssets?: RelocatedAsset[],
  ): Promise<RelocateResult>;
  /** Sidebar pins, stored only in AppData/state.db. */
  listPinnedFiles(): Promise<string[]>;
  setFilePinned(path: string, pinned: boolean): Promise<void>;
  /** Sidebar sort preferences, stored only in AppData/state.db. */
  getSidebarSortPrefs(): Promise<SidebarSortPrefs>;
  setSidebarSortMode(mode: SidebarSortMode): Promise<void>;
  setFolderSortOverride(
    folderPath: string,
    mode: FolderSortOverride | null,
  ): Promise<void>;
  setManualSortOrder(parentPath: string, names: string[]): Promise<void>;
  /** Read-only folder overview listing (summaries and word samples are capped by Rust). */
  readFolderOverview(
    rootPath: string,
    relDir: string,
    options?: FolderOverviewOptions,
  ): Promise<FolderOverviewPayload>;
  /** Folder overview preferences stored only in AppData/app_settings. */
  getFolderOverviewPrefs(): Promise<FolderOverviewPrefs>;
  setFolderOverviewPrefs(prefs: FolderOverviewPrefs): Promise<void>;
  /** Quiet writing preferences stored only in AppData/app_settings. */
  getEditorPrefs(): Promise<EditorPrefs>;
  setEditorPrefs(prefs: EditorPrefs): Promise<EditorPrefs>;
  /** Unreferenced images under `assets/` or Obsidian attachment folders in the opened root. */
  findUnusedAssets(rootPath: string): Promise<UnusedAsset[]>;
  /** Send confirmed unused assets to the OS recycle bin (never permanent). */
  trashUnusedAssets(rootPath: string, relPaths: string[]): Promise<string[]>;
  saveImageAssetForPath(params: {
    docPath: string;
    originalName: string;
    base64Data: string;
    placement?: ImagePlacement;
  }): Promise<SavedImageAsset>;
  /** Copy a dragged local image from an authorized path into the resolved attachment folder. */
  saveImageAssetFromSource(params: {
    docPath: string;
    sourcePath: string;
    placement?: ImagePlacement;
  }): Promise<SavedImageAsset>;
  /** Create an empty document or folder inside an authorized folder. */
  createPathEntry(params: {
    parentDir: string;
    name: string;
    kind: "file" | "folder";
  }): Promise<string>;
  /**
   * Create a Markdown document from a template inside an authorized folder:
   * writes `content` (UTF-8, LF) to a collision-free `<title>.md` without
   * overwriting existing files, and returns the display path of the new file.
   */
  createTemplateDocument(params: {
    parentDir: string;
    title: string;
    content: string;
  }): Promise<string>;
  /** Native folder picker for an import source; grants it without a recent entry. */
  pickImportSourceFolder(): Promise<AuthorizedPath | null>;
  /** Native folder picker for an external import target; grants the chosen folder. */
  pickImportTargetFolder(): Promise<AuthorizedPath | null>;
  /** Read-only source analysis; `targetDir` returns conflict previews when set. */
  analyzeImportSource(
    sourceDir: string,
    targetDir: string | null,
  ): Promise<ImportAnalysis>;
  /** Run the import job; progress is delivered via `onImportProgress`. */
  executeImport(request: ImportExecuteRequest): Promise<ImportSummary>;
  /**
   * Copy dropped OS paths into an authorized folder inside the open folder
   * (#48); progress arrives through `onImportProgress` keyed by `jobId`.
   */
  importPathsIntoFolder(params: {
    jobId: string;
    destDir: string;
    sourcePaths: string[];
  }): Promise<FolderImportSummary>;
  /** Request cancellation of a running job; false when the job is unknown. */
  cancelImport(jobId: string): Promise<boolean>;
  /** Subscribe to `app:import-progress`; call the returned function to stop. */
  onImportProgress(
    listener: (progress: ImportProgress) => void,
  ): Promise<() => void>;
  /** Native save dialog for exporting the open folder as a ZIP archive (#53). */
  pickFolderZipLocation(
    defaultName: string,
    sourceDir: string,
  ): Promise<AuthorizedPath | null>;
  /** Run the folder ZIP export; progress arrives via `onExportProgress`. */
  exportFolderZip(request: FolderZipExportRequest): Promise<FolderZipSummary>;
  /** Request cancellation of a running ZIP job; false when unknown. */
  cancelExportZip(jobId: string): Promise<boolean>;
  /** Subscribe to `app:export-progress`; call the returned function to stop. */
  onExportProgress(
    listener: (progress: FolderZipProgress) => void,
  ): Promise<() => void>;
  /** Reveal an authorized file or folder in the OS file manager. */
  revealInFileManager(path: string): Promise<void>;
  /**
   * Read an image referenced by an open document as a data URI (standalone
   * HTML export). `relPath` is the raw Markdown src; the backend resolves it
   * against the document's folder and refuses anything outside it.
   */
  readImageDataUrl(docPath: string, relPath: string): Promise<string>;
  /**
   * Resolve a document image reference (relative path, legacy absolute path or
   * `file:///` URI) through the Rust session allow-list. Returns the absolute
   * path when authorized and present, or null when it must stay unread.
   */
  authorizeDocumentImage(docPath: string, src: string): Promise<string | null>;
  /**
   * Decode a local raster image in Rust (up to 64 MB) and write it to the OS
   * native bitmap clipboard. `relPath` is the raw Markdown src resolved
   * against the document's folder.
   */
  copyImageToClipboard(
    docPath: string,
    relPath: string,
  ): Promise<CopiedImagePayload>;
  /**
   * Current OS clipboard sequence counter (Windows) sampled for Noteva's
   * lossless internal paste; `null` on platforms without one.
   */
  clipboardSequenceNumber(): Promise<number | null>;
  /**
   * Read an authorized `.html` / `.htm` file as UTF-8 source for an HTML
   * block (≤512 KiB; rejected paths / size / encoding throw `AppError`).
   */
  readHtmlSource(path: string): Promise<string>;
  /** Short read-only prefix of an authorized Markdown note for embed cards. */
  readNoteSummary(path: string): Promise<string | null>;
  /**
   * Full read-only text of an authorized Markdown note (≤256 KiB) for the
   * embed card preview. `null` when denied, missing, over cap, or unreadable.
   */
  readNotePreview(path: string): Promise<string | null>;

  // Crash drafts (keyed by absolute path)
  writeCrashDraft(params: {
    path: string;
    content: string;
    baseDiskSha256: string;
  }): Promise<void>;
  listCrashDrafts(): Promise<CrashDraftRecord[]>;
  clearCrashDraft(path: string): Promise<void>;

  openNewWindow(): Promise<void>;

  // Appearance & custom CSS themes (AppData themes/ folder)
  getAppearanceSettings(): Promise<AppearanceSettings | null>;
  setAppearanceSettings(settings: AppearanceSettings): Promise<AppearanceSettings>;
  listCustomThemes(): Promise<CustomThemeListing>;
  readCustomTheme(id: string): Promise<CustomThemeSource>;
  saveCustomTheme(id: string, css: string): Promise<CustomThemeFileInfo>;
  importThemeCss(sourcePath: string, id: string): Promise<CustomThemeFileInfo>;
  pickThemeCssFile(): Promise<string | null>;
  deleteCustomTheme(id: string): Promise<void>;
  openThemesDir(): Promise<void>;
  /** Subscribe to `app:theme-changed`; call the returned function to stop. */
  onThemeChanged(handler: (payload: ThemeChangedPayload) => void): Promise<() => void>;

  // Keybinding overrides (AppData settings store; no localStorage on desktop)
  getKeybindingsOverrides(): Promise<KeybindingSettings | null>;
  setKeybindingsOverrides(settings: KeybindingSettings): Promise<KeybindingSettings>;
  /** Subscribe to `app:keybindings-changed`; call the returned function to stop. */
  onKeybindingsChanged(
    handler: (settings: KeybindingSettings) => void,
  ): Promise<() => void>;

  // Local document comments (AppData sidecar)
  saveComment(input: SaveCommentInput): Promise<CommentRecord>;
  listComments(docPath: string): Promise<CommentRecord[]>;
  resolveComment(id: string, resolved: boolean): Promise<CommentRecord>;
  deleteComment(id: string): Promise<void>;
  relocateComment(id: string, anchor: CommentAnchor): Promise<CommentRecord>;
  listFolderComments(rootPath: string): Promise<FolderCommentsResult>;
}
