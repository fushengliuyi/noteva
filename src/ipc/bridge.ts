import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { extensionOf } from "../core/fileKind";
import { EXPORT_SAME_FILE_CODE } from "../core/markdownExport";
import {
  defaultFolderOverviewPrefs,
  isSafeRelDir,
  normalizeFolderOverviewPrefs,
  normalizeRelDir,
} from "../core/folderOverview";
import { joinFolderPath } from "../core/paths";
import {
  DEFAULT_EDITOR_PREFS,
  normalizeEditorPrefs,
  type EditorPrefs,
} from "../core/editorPrefs";
import {
  defaultSidebarSortPrefs,
  normalizeSortPrefs,
  normalizeTreePath,
  removeSortStateUnder,
  renameSortStateUnder,
  type SidebarSortPrefs,
} from "../core/fileTreeSort";
import type {
  CrashDraftRecord,
  DiskFingerprint,
  FolderOverviewFile,
  FolderOverviewFolder,
  FolderOverviewPayload,
  FolderOverviewPrefs,
  ReadDocumentPayload,
  RelocateResult,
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
import type {
  CleanupTrashPayload,
  CommentAnchor,
  CommentKind,
  CommentRecord,
  CopiedImagePayload,
  EmptyTrashPayload,
  FolderCommentGroup,
  FolderCommentsResult,
  FolderImportSummary,
  FolderZipExportRequest,
  FolderZipProgress,
  FolderZipSummary,
  ImportAnalysis,
  ImportConflictPreview,
  ImportExecuteRequest,
  ImportFailure,
  ImportKind,
  ImportProgress,
  ImportSkippedEntry,
  ImportSummary,
  MarkdownExportLocation,
  MarkdownExportPayload,
  NotevaIpcClient,
  QuickNoteDraft,
  QuickNoteRuntimeStatus,
  QuickNoteSaved,
  QuickNoteSettings,
  QuickNoteSaveMode,
  RestoreTrashPayload,
  SaveCommentInput,
  TrashEntry,
  TrashKind,
  TrashRetentionDays,
  TrashSettings,
} from "./commands";
import {
  APPEARANCE_MIRROR_KEY,
  KEYBINDINGS_MIRROR_KEY,
  LEGACY_THEME_KEY,
  QUICK_NOTE_DRAFT_KEY,
  QUICK_NOTE_MIRROR_KEY,
} from "../app/appSupport";
import {
  OPEN_PRESENTATION_EVENTS,
  TRAY_EVENTS,
  type CloseAction,
  type OpenPresentation,
  type TraySettingsView,
} from "./commands";
import {
  defaultTraySettings,
  isTraySettingsPatch,
  parseTraySettingsPreview,
  serializeTraySettingsPreview,
} from "../core/tray";
import {
  parseChord,
  sanitizeOverrides,
  serializeOverrides,
  type KeybindingSettings,
} from "../core/keybindings";
import {
  DEFAULT_QUICK_NOTE_SETTINGS,
  QUICK_NOTE_EVENTS,
} from "../core/quickNote";
import {
  legacyThemeFromAppearance,
  isValidThemeId,
  normalizeAppearance,
  resolveColorScheme,
  type AppearanceSettings,
  type CustomThemeFileInfo,
  type CustomThemeListing,
  type CustomThemeSource,
  type ThemeChangedPayload,
} from "../core/theme";
import { getSystemPrefersDark } from "../core/themeDom";
import { docPathKey } from "../core/paths";
import { validateImportFolderName } from "../core/importWizard";
import { validateTemplateTitle } from "../core/template";

declare global {
  interface Window {
    __TAURI_INTERNALS__?: unknown;
  }
}

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function resolveLocalImageUrl(absolutePath: string): string {
  if (isTauriRuntime()) {
    return convertFileSrc(absolutePath);
  }
  return absolutePath;
}

const tauriClient: NotevaIpcClient = {
  isDesktopRuntime: true,

  // OS dialogs run in Rust so the chosen path is authorized server-side and
  // the frontend never handles a path that is not already trusted.
  pickOpenFile() {
    return invoke<AuthorizedPath | null>("pick_open_file");
  },

  pickHtmlFile() {
    return invoke<AuthorizedPath | null>("pick_html_file");
  },

  pickOpenFolder() {
    return invoke<AuthorizedPath | null>("pick_open_folder");
  },

  pickSaveLocation(defaultName) {
    return invoke<AuthorizedPath | null>("pick_save_location", { defaultName });
  },

  pickExportHtmlLocation(defaultName) {
    return invoke<AuthorizedPath | null>("pick_export_html_location", {
      defaultName,
    });
  },

  pickExportMarkdownLocation(defaultName, includeAssets, sourceDocPath) {
    return invoke<MarkdownExportLocation | null>(
      "pick_export_markdown_location",
      { defaultName, includeAssets, sourceDocPath },
    );
  },

  exportMarkdownCopy(params) {
    return invoke<MarkdownExportPayload>("export_markdown_copy", {
      targetPath: params.targetPath,
      content: params.content,
      sourceDocPath: params.sourceDocPath,
      attachments: params.attachments,
    });
  },

  writeExportFile(path, content) {
    return invoke<string>("write_export_file", { path, content });
  },

  authorizePath(path) {
    return invoke<AuthorizedPath>("authorize_path", { path });
  },

  takePendingOpenPaths() {
    return invoke<string[]>("take_pending_open_paths");
  },

  saveSession(snapshot) {
    return invoke<void>("save_session", { snapshot });
  },

  loadSession() {
    return invoke<SessionSnapshot | null>("load_session");
  },

  readDocument(path) {
    return invoke<ReadDocumentPayload>("read_path_document", { path });
  },

  diskFingerprint(path) {
    return invoke<DiskFingerprint>("path_disk_fingerprint", { path });
  },

  saveDocument(params) {
    return invoke<WriteDocumentPayload>("write_path_document", {
      path: params.path,
      content: params.content,
      eol: params.eol,
      encoding: params.encoding,
      expectedDiskSha256: params.expectedDiskSha256 ?? null,
    });
  },

  scanFolder(rootPath) {
    return invoke<FileNode[]>("scan_folder_tree", { rootPath });
  },

  searchFolder(rootPath, query) {
    return invoke<SearchMatch[]>("search_folder_text", { rootPath, query });
  },

  revokeFolderRoot(path, keepRoots) {
    return invoke<void>("revoke_folder_root", { path, keepRoots });
  },

  listRecentFiles() {
    return invoke<RecentFile[]>("list_recent_files");
  },

  removeRecentFile(path) {
    return invoke<void>("remove_recent_file", { path });
  },

  async openExternal(url) {
    await openUrl(url);
  },

  saveImageAssetForPath(params) {
    return invoke<SavedImageAsset>("save_image_asset_for_path", params);
  },

  saveImageAssetFromSource(params) {
    return invoke<SavedImageAsset>("archive_image_asset_for_path", params);
  },

  createPathEntry(params) {
    return invoke<string>("create_path_entry", params);
  },

  createTemplateDocument(params) {
    return invoke<string>("create_template_document", params);
  },

  pickImportSourceFolder() {
    return invoke<AuthorizedPath | null>("pick_import_source_folder");
  },

  pickImportTargetFolder() {
    return invoke<AuthorizedPath | null>("pick_import_target_folder");
  },

  analyzeImportSource(sourceDir, targetDir) {
    return invoke<ImportAnalysis>("analyze_import_source", {
      sourceDir,
      targetDir,
    });
  },

  executeImport(request) {
    return invoke<ImportSummary>("execute_import", { request });
  },

  importPathsIntoFolder(params) {
    return invoke<FolderImportSummary>("import_paths_into_folder", {
      jobId: params.jobId,
      destDir: params.destDir,
      sourcePaths: params.sourcePaths,
    });
  },

  cancelImport(jobId) {
    return invoke<boolean>("cancel_import", { jobId });
  },

  async onImportProgress(listener) {
    const { listen } = await import("@tauri-apps/api/event");
    const unlisten = await listen<ImportProgress>(
      "app:import-progress",
      (event) => listener(event.payload),
    );
    return unlisten;
  },

  pickFolderZipLocation(defaultName, sourceDir) {
    return invoke<AuthorizedPath | null>("pick_folder_zip_location", {
      defaultName,
      sourceDir,
    });
  },

  exportFolderZip(request: FolderZipExportRequest) {
    return invoke<FolderZipSummary>("export_folder_zip", { request });
  },

  cancelExportZip(jobId) {
    return invoke<boolean>("cancel_export_zip", { jobId });
  },

  async onExportProgress(listener) {
    const { listen } = await import("@tauri-apps/api/event");
    const unlisten = await listen<FolderZipProgress>(
      "app:export-progress",
      (event) => listener(event.payload),
    );
    return unlisten;
  },

  revealInFileManager(path) {
    return invoke<void>("reveal_in_file_manager", { path });
  },

  readImageDataUrl(docPath, relPath) {
    return invoke<string>("read_image_data_url", { docPath, relPath });
  },

  authorizeDocumentImage(docPath, src) {
    return invoke<string | null>("authorize_document_image", { docPath, src });
  },

  copyImageToClipboard(docPath, relPath) {
    return invoke<CopiedImagePayload>("copy_image_to_clipboard", {
      docPath,
      relPath,
    });
  },

  clipboardSequenceNumber() {
    return invoke<number | null>("clipboard_sequence_number");
  },

  readHtmlSource(path) {
    return invoke<string>("read_html_source", { path });
  },

  readNoteSummary(path) {
    return invoke<string | null>("read_note_summary", { path });
  },

  readNotePreview(path) {
    return invoke<string | null>("read_note_preview", { path });
  },

  renamePath(oldPath, newPath) {
    return invoke<RelocateResult>("rename_path", { oldPath, newPath });
  },

  trashPath(path) {
    return invoke<void>("trash_path", { path });
  },

  trashEntry(path) {
    return invoke<TrashEntry>("trash_entry", { path });
  },

  listTrash() {
    return invoke<TrashEntry[]>("list_trash");
  },

  restoreTrash(id, targetDir) {
    return invoke<RestoreTrashPayload>("restore_trash", { id, targetDir });
  },

  purgeTrash(id) {
    return invoke<void>("purge_trash", { id });
  },

  emptyTrash() {
    return invoke<EmptyTrashPayload>("empty_trash");
  },

  cleanupExpiredTrash() {
    return invoke<CleanupTrashPayload>("cleanup_expired_trash");
  },

  getTrashSettings() {
    return invoke<TrashSettings>("get_trash_settings");
  },

  setTrashSettings(retentionDays) {
    return invoke<TrashSettings>("set_trash_settings", { retentionDays });
  },

  pickRestoreFolder() {
    return invoke<string | null>("pick_restore_folder");
  },

  movePathEntry(sourcePath, destDir, restoreAssets) {
    return invoke<RelocateResult>("move_path_entry", {
      sourcePath,
      destDir,
      restoreAssets: restoreAssets ?? null,
    });
  },

  saveComment(input) {
    return invoke<CommentRecord>("save_comment", { input });
  },

  listComments(docPath) {
    return invoke<CommentRecord[]>("list_comments", { docPath });
  },

  resolveComment(id, resolved) {
    return invoke<CommentRecord>("resolve_comment", { id, resolved });
  },

  deleteComment(id) {
    return invoke<void>("delete_comment", { id });
  },

  relocateComment(id, anchor) {
    return invoke<CommentRecord>("relocate_comment", { id, anchor });
  },

  listFolderComments(rootPath) {
    return invoke<FolderCommentsResult>("list_folder_comments", { rootPath });
  },

  listPinnedFiles() {
    return invoke<string[]>("list_pinned_files");
  },

  setFilePinned(path, pinned) {
    return invoke<void>("set_file_pinned", { path, pinned });
  },

  getSidebarSortPrefs() {
    return invoke<SidebarSortPrefs>("get_sidebar_sort_prefs");
  },

  readFolderOverview(rootPath, relDir, options) {
    return invoke<FolderOverviewPayload>("read_folder_overview", {
      rootPath,
      relDir,
      options,
    });
  },

  getFolderOverviewPrefs() {
    return invoke<FolderOverviewPrefs>("get_folder_overview_prefs");
  },

  setFolderOverviewPrefs(prefs) {
    return invoke<void>("set_folder_overview_prefs", { prefs });
  },

  getEditorPrefs() {
    return invoke<EditorPrefs>("get_editor_prefs");
  },

  setEditorPrefs(prefs) {
    return invoke<EditorPrefs>("set_editor_prefs", { prefs });
  },

  setSidebarSortMode(mode) {
    return invoke<void>("set_sidebar_sort_mode", { mode });
  },

  setFolderSortOverride(folderPath, mode) {
    return invoke<void>("set_folder_sort_override", { folderPath, mode });
  },

  setManualSortOrder(parentPath, names) {
    return invoke<void>("set_manual_sort_order", { parentPath, names });
  },

  findUnusedAssets(rootPath) {
    return invoke<UnusedAsset[]>("find_unused_assets", { rootPath });
  },

  trashUnusedAssets(rootPath, relPaths) {
    return invoke<string[]>("trash_unused_assets", { rootPath, relPaths });
  },

  writeCrashDraft(params) {
    return invoke<void>("write_path_crash_draft", params);
  },

  listCrashDrafts() {
    return invoke<CrashDraftRecord[]>("list_path_crash_drafts");
  },

  clearCrashDraft(path) {
    return invoke<void>("clear_path_crash_draft", { path });
  },

  openNewWindow() {
    return invoke<void>("open_new_window");
  },

  getAppearanceSettings() {
    return invoke<AppearanceSettings | null>("get_appearance_settings");
  },

  setAppearanceSettings(settings) {
    return invoke<AppearanceSettings>("set_appearance_settings", { settings });
  },

  listCustomThemes() {
    return invoke<CustomThemeListing>("list_custom_themes");
  },

  readCustomTheme(id) {
    return invoke<CustomThemeSource>("read_custom_theme", { id });
  },

  saveCustomTheme(id, css) {
    return invoke<CustomThemeFileInfo>("save_custom_theme", { id, css });
  },

  importThemeCss(sourcePath, id) {
    return invoke<CustomThemeFileInfo>("import_theme_css", { sourcePath, id });
  },

  pickThemeCssFile() {
    return invoke<string | null>("pick_theme_css_file");
  },

  deleteCustomTheme(id) {
    return invoke<void>("delete_custom_theme", { id });
  },

  openThemesDir() {
    return invoke<void>("open_themes_dir");
  },

  async onThemeChanged(handler) {
    const { listen } = await import("@tauri-apps/api/event");
    const unlisten = await listen<ThemeChangedPayload>(
      "app:theme-changed",
      (event) => handler(event.payload),
    );
    return unlisten;
  },

  getKeybindingsOverrides() {
    return invoke<KeybindingSettings | null>("get_keybindings_overrides");
  },

  setKeybindingsOverrides(settings) {
    return invoke<KeybindingSettings>("set_keybindings_overrides", { settings });
  },

  async onKeybindingsChanged(handler) {
    const { listen } = await import("@tauri-apps/api/event");
    const unlisten = await listen<KeybindingSettings>(
      "app:keybindings-changed",
      (event) => handler(event.payload),
    );
    return () => {
      void unlisten();
    };
  },

  getQuickNoteSettings() {
    return invoke<QuickNoteSettings>("get_quick_note_settings");
  },

  setQuickNoteSettings(settings) {
    return invoke<QuickNoteSettings>("set_quick_note_settings", { settings });
  },

  getQuickNoteRuntimeStatus() {
    return invoke<QuickNoteRuntimeStatus>("get_quick_note_runtime_status");
  },

  pickQuickNoteFolder() {
    return invoke<AuthorizedPath | null>("pick_quick_note_folder");
  },

  useOpenFolderQuickNotes(folderPath) {
    return invoke<AuthorizedPath>("use_open_folder_quick_notes", { folderPath });
  },

  saveQuickNote(title, body) {
    return invoke<QuickNoteSaved>("save_quick_note", { title, body });
  },

  getQuickNoteDraft() {
    return invoke<QuickNoteDraft | null>("get_quick_note_draft");
  },

  saveQuickNoteDraft(title, body) {
    return invoke<void>("save_quick_note_draft", { title, body });
  },

  clearQuickNoteDraft() {
    return invoke<void>("clear_quick_note_draft");
  },

  showQuickNoteWindow() {
    return invoke<void>("show_quick_note_window");
  },

  hideQuickNoteWindow() {
    return invoke<void>("hide_quick_note_window");
  },

  beginQuickNoteDrag() {
    return invoke<void>("begin_quick_note_drag");
  },

  onQuickNoteSettingsChanged(listener) {
    return listenQuickNoteEvent<QuickNoteSettings>(
      QUICK_NOTE_EVENTS.settingsChanged,
      listener,
    );
  },

  onQuickNoteRuntimeStatusChanged(listener) {
    return listenQuickNoteEvent<QuickNoteRuntimeStatus>(
      QUICK_NOTE_EVENTS.statusChanged,
      listener,
    );
  },

  onQuickNoteSaved(listener) {
    return listenQuickNoteEvent<QuickNoteSaved>(
      QUICK_NOTE_EVENTS.saved,
      listener,
    );
  },

  onQuickNoteShow(listener) {
    return listenQuickNoteEvent<null>(QUICK_NOTE_EVENTS.show, () => listener());
  },

  getOpenPresentation() {
    return invoke<OpenPresentation>("get_open_presentation");
  },

  setOpenPresentation(value) {
    return invoke<OpenPresentation>("set_open_presentation", { value });
  },

  listenOpenPresentation(listener) {
    return listenQuickNoteEvent<OpenPresentation>(
      OPEN_PRESENTATION_EVENTS.changed,
      listener,
    );
  },

  getTraySettings() {
    return invoke<TraySettingsView>("get_tray_settings");
  },

  setTraySettings(patch) {
    return invoke<TraySettingsView>("set_tray_settings", { patch });
  },

  hideWindowToTray() {
    return invoke<void>("hide_window_to_tray");
  },

  takePendingCloseAction() {
    return invoke<CloseAction | null>("take_pending_close_action");
  },

  closeFlowReady() {
    return invoke<void>("close_flow_ready");
  },

  quitApp() {
    return invoke<void>("quit_app");
  },

  beginQuit() {
    return invoke<void>("begin_quit");
  },

  confirmQuit() {
    return invoke<void>("confirm_quit");
  },

  finishCloseQuit() {
    return invoke<void>("finish_close_quit");
  },

  cancelQuit() {
    return invoke<void>("cancel_quit");
  },

  listenTraySettingsChanged(listener) {
    return listenQuickNoteEvent<TraySettingsView>(
      TRAY_EVENTS.settingsChanged,
      listener,
    );
  },

  listenTrayNewDocument(listener) {
    return listenQuickNoteEvent<null>(TRAY_EVENTS.newDocument, () =>
      listener(),
    );
  },

  listenQuitRequested(listener) {
    return listenQuickNoteEvent<null>(TRAY_EVENTS.quitRequested, () =>
      listener(),
    );
  },

  listenQuitCancelled(listener) {
    return listenQuickNoteEvent<null>(TRAY_EVENTS.quitCancelled, () =>
      listener(),
    );
  },
};

async function listenQuickNoteEvent<T>(
  eventName: string,
  listener: (payload: T) => void,
): Promise<() => void> {
  const { listen } = await import("@tauri-apps/api/event");
  const unlisten = await listen<T>(eventName, (event) => listener(event.payload));
  return () => {
    void unlisten();
  };
}

const QUICK_NOTE_PREVIEW_ERROR = "速记与全局快捷键仅在桌面版可用";
const OPEN_PRESENTATION_PREVIEW_KEY = "noteva-open-presentation";
const TRAY_SETTINGS_PREVIEW_KEY = "noteva-tray-settings";

function isOpenPresentationValue(value: unknown): value is OpenPresentation {
  return (
    value === "otherScreen" ||
    value === "currentScreen" ||
    value === "backgroundOnly"
  );
}

function defaultQuickNotePreviewSettings(): QuickNoteSettings {
  return { ...DEFAULT_QUICK_NOTE_SETTINGS };
}

function normalizeQuickNotePreviewSettings(input: unknown): QuickNoteSettings {
  const fallback = defaultQuickNotePreviewSettings();
  if (!input || typeof input !== "object" || Array.isArray(input)) return fallback;
  const record = input as Record<string, unknown>;
  if (record.v !== undefined && record.v !== 1) return fallback;
  let shortcut: string | null = fallback.shortcut;
  if (record.shortcut === null) {
    shortcut = null;
  } else if (typeof record.shortcut === "string") {
    const parsedShortcut = parseChord(record.shortcut);
    if (!parsedShortcut) return fallback;
    shortcut = parsedShortcut;
  } else if (record.shortcut !== undefined) {
    return fallback;
  }
  const enabled = record.enabled === true && shortcut !== null;
  const targetDir =
    typeof record.targetDir === "string" && record.targetDir.trim() !== ""
      ? record.targetDir
      : null;
  const saveMode: QuickNoteSaveMode =
    record.saveMode === "append" ? "append" : "newFile";
  return { v: 1, enabled, shortcut, targetDir, saveMode };
}

function simpleHash(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `sha-${(h >>> 0).toString(16).padStart(8, "0")}`;
}

/** In-memory filesystem so the UI runs in a plain browser without the Rust backend. */
function createBrowserPreviewClient(): NotevaIpcClient {
  const DEMO_FOLDER = "F:/Notes";
  /** Second demo root returned by later `pickOpenFolder` calls in the preview. */
  const DEMO_WORK_FOLDER = `${DEMO_FOLDER}-work`;
  const files = new Map<string, string>();

  files.set(
    `${DEMO_FOLDER}/欢迎使用.md`,
    [
      "# 欢迎使用 Noteva",
      "",
      "这是一个**编辑器优先**的本地文档工具：打开软件就能直接写，不需要先选目录。",
      "",
      "- 写完按 `Ctrl/Cmd + S`，第一次会让你选择保存位置",
      "- `Ctrl/Cmd + O` 打开任意文件，Markdown 自动进入所见即所得",
      "- `Ctrl/Cmd + Shift + O` 打开文件夹，左侧出现文件树",
      "",
      "## 代码块自带高亮",
      "",
      "```python",
      "def greet(name: str) -> str:",
      '    return f"你好，{name}"',
      "```",
      "",
      "> [!TIP]",
      "> 侧边栏里的「最近文件」可以随时回到之前写过的文档。",
    ].join("\n"),
  );
  files.set(
    `${DEMO_FOLDER}/会议纪要.md`,
    [
      "# 周会纪要",
      "",
      "1. 编辑器打开即用，不再要求先创建工作空间。",
      "2. 保存时才选择存放位置。",
      "3. 任意文本文件都能打开，Markdown 直接预览。",
    ].join("\n"),
  );
  files.set(
    `${DEMO_FOLDER}/scripts/query.sql`,
    [
      "-- 渠道月度营收",
      "SELECT channel_code, SUM(net_amount) AS gmv",
      "FROM orders",
      "GROUP BY 1",
      "ORDER BY gmv DESC;",
    ].join("\n"),
  );
  files.set(
    `${DEMO_FOLDER}/scripts/clean.py`,
    [
      "from pathlib import Path",
      "",
      "def load(path: Path) -> str:",
      "    return path.read_text(encoding='utf-8')",
    ].join("\n"),
  );
  files.set(`${DEMO_FOLDER}/notes.txt`, "随手记：任何文本文件都可以打开编辑。\n");
  files.set(
    `${DEMO_FOLDER}/demo.html`,
    '<!doctype html>\n<html lang="zh">\n<head><meta charset="utf-8"><title>HTML 块示例</title></head>\n<body><h1>HTML 块示例</h1><p>这是浏览器预览中的只读 HTML 示例。</p></body>\n</html>\n',
  );
  files.set(`${DEMO_FOLDER}/assets/old-diagram.png`, "not-a-real-png");
  files.set(`${DEMO_FOLDER}/sub/assets/old-sketch.jpg`, "not-a-real-jpg");
  files.set(
    `${DEMO_FOLDER}/sub/子目录笔记.md`,
    ["# 子目录笔记", "", "这是子文件夹里的示例笔记，用于预览概览下钻与面包屑。"].join("\n"),
  );
  files.set(
    `${DEMO_FOLDER}/模板/周报模板.md`,
    [
      "# {{title}}",
      "",
      "日期：{{date}}",
      "",
      "## 本周进展",
      "",
      "- ",
      "",
      "## 下周计划",
      "",
      "- ",
      "",
    ].join("\n"),
  );
  files.set(
    `${DEMO_FOLDER}/模板/会议纪要模板.md`,
    [
      "# {{title}}",
      "",
      "日期：{{date}} {{time}}",
      "",
      "## 议题与讨论",
      "",
      "- ",
      "",
      "## 待办事项",
      "",
      "- [ ] 事项 — 负责人 — 截止日期",
      "",
    ].join("\n"),
  );
  // Second demo root ("Work") files; keys live under `F:/Notes-work/` so the
  // `F:/Notes/` root prefix never matches them (boundary is `/`).
  files.set(
    `${DEMO_WORK_FOLDER}/README.md`,
    [
      "# Work 演示文件夹",
      "",
      "这是第二个演示根，用来体验多文件夹侧栏：分组、置顶、折叠与跨根拖拽。",
      "",
      "- 在侧栏根头菜单里可以固定到顶部或移除文件夹",
      "- 搜索时可在「当前根」与「所有根」之间切换",
    ].join("\n"),
  );
  files.set(
    `${DEMO_WORK_FOLDER}/项目/计划.md`,
    [
      "# 项目计划",
      "",
      "1. 整理需求",
      "2. 拆分任务",
      "3. 里程碑验收",
    ].join("\n"),
  );
  files.set(
    `${DEMO_WORK_FOLDER}/项目/复盘.md`,
    [
      "# 阶段复盘",
      "",
      "记录本周进展与下周计划，便于与 Notes 文件夹的同名文件区分。",
    ].join("\n"),
  );
  files.set(
    `${DEMO_WORK_FOLDER}/notes.txt`,
    "Work 演示文件夹里的随手记。\n",
  );

  const recents: RecentFile[] = [];
  const pinnedPaths: string[] = [];
  let mockSortPrefs: SidebarSortPrefs = defaultSidebarSortPrefs();
  const drafts = new Map<string, CrashDraftRecord>();
  // In-memory stand-in for file mtimes so the mock payloads stay complete.
  const mtimes = new Map<string, number>();
  const createdTimes = new Map<string, number>();
  // Display-cased directory paths keyed by normalized path (empty folders too).
  const mockDirNames = new Map<string, string>();
  {
    const base = Date.now() - 7 * 24 * 60 * 60 * 1000;
    let seq = 1;
    for (const path of files.keys()) {
      mtimes.set(path, base + seq * 60 * 60 * 1000);
      createdTimes.set(path, base + seq * 60 * 60 * 1000);
      seq += 1;
    }
  }
  let mockSession: SessionSnapshot | null = null;

  const remember = (path: string): AuthorizedPath => {
    const name = path.split("/").pop() ?? path;
    const idx = recents.findIndex((r) => r.path === path);
    if (idx >= 0) recents.splice(idx, 1);
    recents.unshift({ path, fileName: name, lastOpenedAt: Date.now() });
    if (recents.length > 30) recents.pop();
    return { path, isDir: false, name };
  };

  const buildTree = (root: string): FileNode[] => {
    const out: FileNode[] = [];
    const dirs = new Map<string, FileNode>();
    for (const path of Array.from(files.keys()).sort()) {
      if (!path.startsWith(`${root}/`)) continue;
      const rel = path.slice(root.length + 1);
      const parts = rel.split("/");
      let children = out;
      let prefix = "";
      parts.forEach((part, i) => {
        prefix = prefix ? `${prefix}/${part}` : part;
        const isLast = i === parts.length - 1;
        if (isLast) {
          children.push({
            name: part,
            relPath: prefix,
            isDir: false,
            fileType: extensionOf(part),
            modifiedMs: mtimes.get(path) ?? 0,
            children: null,
          });
        } else {
          const dirKey = prefix.toLowerCase();
          let dir = dirs.get(dirKey);
          if (!dir) {
            dir = {
              name: part,
              relPath: prefix,
              isDir: true,
              fileType: null,
              modifiedMs: 0,
              children: [],
            };
            dirs.set(dirKey, dir);
            children.push(dir);
          }
          children = dir.children!;
        }
      });
    }
    const rootClean = root.replace(/\\/g, "/").replace(/\/+$/, "");
    const rootKey = rootClean.toLowerCase();
    for (const [dirKey, display] of Array.from(mockDirNames.entries())) {
      if (!dirKey.startsWith(`${rootKey}/`)) continue;
      const displayClean = display.replace(/\\/g, "/").replace(/\/+$/, "");
      if (!displayClean.toLowerCase().startsWith(`${rootKey}/`)) continue;
      const rel = displayClean.slice(rootClean.length + 1);
      let children = out;
      let prefix = "";
      for (const part of rel.split("/").filter(Boolean)) {
        prefix = prefix ? `${prefix}/${part}` : part;
        const key = prefix.toLowerCase();
        let dir = dirs.get(key);
        if (!dir) {
          dir = {
            name: part,
            relPath: prefix,
            isDir: true,
            fileType: null,
            modifiedMs: 0,
            children: [],
          };
          dirs.set(key, dir);
          children.push(dir);
        }
        children = dir.children!;
      }
    }
    const finish = (nodes: FileNode[]): number => {
      let newest = 0;
      for (const node of nodes) {
        if (node.children) {
          node.modifiedMs = finish(node.children);
        }
        newest = Math.max(newest, node.modifiedMs);
      }
      return newest;
    };
    finish(out);
    const sort = (nodes: FileNode[]) => {
      nodes.sort((a, b) =>
        a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.name.localeCompare(b.name),
      );
      nodes.forEach((n) => n.children && sort(n.children));
    };
    sort(out);
    return out;
  };

  const normalizeMockPath = (path: string) =>
    path.replace(/\\/g, "/").toLowerCase();
  const sameMockPath = (a: string, b: string) =>
    normalizeMockPath(a) === normalizeMockPath(b);

  const comments = new Map<string, CommentRecord>();
  const commentOrder = new Map<string, number>();
  let commentSeq = 0;

  const displayMockDocPath = (path: string): string => {
    let normalized = path.replace(/\\/g, "/");
    if (/^\/\/\?\/[a-zA-Z]:\//.test(normalized)) normalized = normalized.slice(4);
    return normalized.replace(/\/+$/, "");
  };
  const commentError = (code: string, message: string) =>
    Object.assign(new Error(message), { code, message });
  const cloneComment = (record: CommentRecord): CommentRecord => ({
    ...record,
    anchor: { ...record.anchor },
  });
  const normalizeMockCommentBody = (body: string): string => {
    const trimmed = body.trim();
    const length = Array.from(trimmed).length;
    if (length === 0 || length > 4000) {
      throw commentError("INVALID_COMMENT", "评论正文长度需为 1–4000 个字符");
    }
    return trimmed;
  };
  const validateMockAnchor = (anchor: CommentAnchor, kind: CommentKind) => {
    if (!anchor || anchor.version !== 1) {
      throw commentError("INVALID_COMMENT", "不支持的评论锚版本");
    }
    if (kind === "selection" && anchor.quote.trim().length === 0) {
      throw commentError("INVALID_COMMENT", "选区评论引文不能为空");
    }
    if (
      kind === "block" &&
      (typeof anchor.blockOrdinal !== "number" ||
        !Number.isInteger(anchor.blockOrdinal) ||
        anchor.blockOrdinal < 0)
    ) {
      throw commentError("INVALID_COMMENT", "整块评论缺少块序号");
    }
  };
  const compareMockComments = (a: CommentRecord, b: CommentRecord) => {
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
    return (commentOrder.get(a.id) ?? 0) - (commentOrder.get(b.id) ?? 0);
  };
  const listMockComments = (docPath: string): CommentRecord[] => {
    const key = docPathKey(docPath);
    return Array.from(comments.values())
      .filter((record) => docPathKey(record.docPath) === key)
      .sort(compareMockComments);
  };
  const keyUnder = (value: string, prefix: string) =>
    value === prefix || value.startsWith(`${prefix}/`);
  const remapMockCommentDocPath = (
    stored: string,
    oldPath: string,
    newPath: string,
  ): string | null => {
    const oldDisplay = displayMockDocPath(oldPath);
    const newDisplay = displayMockDocPath(newPath);
    const storedDisplay = displayMockDocPath(stored);
    if (docPathKey(storedDisplay) === docPathKey(oldDisplay)) return newDisplay;
    const oldLower = oldDisplay.toLowerCase();
    const storedLower = storedDisplay.toLowerCase();
    if (storedLower.startsWith(`${oldLower}/`)) {
      return `${newDisplay}${storedDisplay.slice(oldLower.length)}`;
    }
    return null;
  };
  const remapMockComments = (oldPath: string, newPath: string) => {
    for (const record of comments.values()) {
      const next = remapMockCommentDocPath(record.docPath, oldPath, newPath);
      if (next) record.docPath = next;
    }
  };
  const removeMockCommentsUnder = (prefixPath: string) => {
    const prefixKey = docPathKey(prefixPath);
    for (const [id, record] of Array.from(comments.entries())) {
      if (keyUnder(docPathKey(record.docPath), prefixKey)) {
        comments.delete(id);
        commentOrder.delete(id);
      }
    }
  };

  // ---- Browser-preview in-app recycle bin -------------------------------
  interface MockTrashFile {
    rel: string;
    content: string;
  }
  type MockTrashPayload =
    | { kind: "file"; content: string }
    | { kind: "dir"; files: MockTrashFile[] };
  interface MockTrashRecord {
    entry: TrashEntry;
    payload: MockTrashPayload | null;
  }
  const mockAllowedFolders: string[] = [DEMO_FOLDER];
  const mockRootNames = new Map<string, string>([
    [normalizeMockPath(DEMO_FOLDER), "Notes"],
  ]);
  let mockPickFolderCount = 0;
  const mockKnownDirs = new Set<string>();
  const trashRecords: MockTrashRecord[] = [];
  let mockTrashRetention: TrashRetentionDays = 30;
  let mockLastDeletedAt = 0;
  let mockTrashSeq = 0;

  const cleanMockPath = (path: string) => path.replace(/\\/g, "/").replace(/\/+$/, "");
  const parentMockPath = (path: string) => {
    const clean = cleanMockPath(path);
    const index = clean.lastIndexOf("/");
    return index >= 0 ? clean.slice(0, index) : "";
  };
  const rememberMockDirChain = (path: string, includeSelf: boolean) => {
    let current = cleanMockPath(path);
    if (!includeSelf) current = parentMockPath(current);
    while (current) {
      const dirKey = normalizeMockPath(current);
      mockKnownDirs.add(dirKey);
      if (!mockDirNames.has(dirKey)) mockDirNames.set(dirKey, current);
      const parent = parentMockPath(current);
      if (!parent || parent === current) break;
      current = parent;
    }
  };
  for (const filePath of files.keys()) rememberMockDirChain(filePath, false);

  const isMockPathAllowed = (path: string) => {
    const target = normalizeMockPath(path);
    return mockAllowedFolders.some((folder) => {
      const key = normalizeMockPath(folder);
      return target === key || target.startsWith(`${key}/`);
    });
  };
  const mockDirExists = (dir: string) => {
    const key = normalizeMockPath(cleanMockPath(dir));
    if (!key) return false;
    if (mockAllowedFolders.some((folder) => normalizeMockPath(folder) === key)) {
      return true;
    }
    if (mockKnownDirs.has(key)) return true;
    for (const fileKey of files.keys()) {
      if (normalizeMockPath(fileKey).startsWith(`${key}/`)) return true;
    }
    return false;
  };
  const mockLongestRoot = (path: string): string | null => {
    let best: string | null = null;
    for (const folder of mockAllowedFolders) {
      const display = cleanMockPath(folder);
      const targetKey = normalizeMockPath(path);
      const folderKey = normalizeMockPath(display);
      if (targetKey !== folderKey && !targetKey.startsWith(`${folderKey}/`)) continue;
      if (best === null || display.length > best.length) best = display;
    }
    return best;
  };
  const mockTrashError = (code: string, message: string) =>
    Object.assign(new Error(message), { code, message });
  const mockExpiresAt = (deletedAt: number, retention: TrashRetentionDays) =>
    retention === null ? null : deletedAt + retention * 86_400_000;

  // ---- Folder overview (browser preview) --------------------------------
  const FOLDER_OVERVIEW_PREFS_KEY = "noteva.preview.folderOverviewPrefs";
  const EDITOR_PREFS_KEY = "noteva.preview.editorPrefs";
  const readMockEditorPrefs = (): EditorPrefs => {
    try {
      const raw = localStorage.getItem(EDITOR_PREFS_KEY);
      if (!raw) return { ...DEFAULT_EDITOR_PREFS };
      return normalizeEditorPrefs(JSON.parse(raw) as unknown);
    } catch {
      return { ...DEFAULT_EDITOR_PREFS };
    }
  };
  const writeMockEditorPrefs = (prefs: EditorPrefs): EditorPrefs => {
    const normalized = normalizeEditorPrefs(prefs);
    try {
      localStorage.setItem(EDITOR_PREFS_KEY, JSON.stringify(normalized));
    } catch {
      // Preferences are a convenience; storage failures are silent.
    }
    return normalized;
  };
  const MOCK_OVERVIEW_PREFIX_CAP = 16 * 1024;
  const MOCK_OVERVIEW_TEXT_EXTS = new Set([
    "sql",
    "py",
    "pyw",
    "js",
    "mjs",
    "cjs",
    "jsx",
    "ts",
    "tsx",
    "json",
    "jsonc",
    "html",
    "htm",
    "xml",
    "svg",
    "css",
    "scss",
    "less",
    "yaml",
    "yml",
    "toml",
    "ini",
    "conf",
    "sh",
    "bash",
    "zsh",
    "bat",
    "ps1",
    "java",
    "kt",
    "go",
    "rs",
    "c",
    "h",
    "cpp",
    "hpp",
    "cs",
    "php",
    "rb",
    "swift",
    "lua",
    "r",
    "vue",
    "svelte",
    "dockerfile",
    "makefile",
    "txt",
    "text",
    "log",
    "csv",
    "tsv",
  ]);
  const MOCK_OVERVIEW_IGNORED_DIRS = new Set([
    ".git",
    "node_modules",
    ".venv",
    "venv",
    "__pycache__",
    "dist",
    "build",
    "target",
    ".idea",
    ".vscode",
  ]);
  const MOCK_OVERVIEW_IGNORED_FILES = new Set([
    ".DS_Store",
    "Thumbs.db",
    "CACHEDIR.TAG",
  ]);
  const mockOverviewFileType = (name: string): string => {
    const dot = name.lastIndexOf(".");
    return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
  };
  const mockOverviewKind = (
    name: string,
    fileType: string,
  ): "markdown" | "text" | null => {
    if (fileType === "md" || fileType === "markdown") return "markdown";
    if (MOCK_OVERVIEW_TEXT_EXTS.has(fileType)) return "text";
    if (
      fileType === "" &&
      (name.toLowerCase() === "dockerfile" || name.toLowerCase() === "makefile")
    ) {
      return "text";
    }
    return null;
  };
  const mockOverviewIgnored = (relSegments: string[]): boolean => {
    const name = relSegments[relSegments.length - 1] ?? "";
    if (MOCK_OVERVIEW_IGNORED_FILES.has(name)) return true;
    if (name.startsWith(".noteva-tmp-")) return true;
    for (let i = 0; i < relSegments.length - 1; i += 1) {
      if (MOCK_OVERVIEW_IGNORED_DIRS.has(relSegments[i])) return true;
    }
    return false;
  };
  const mockOverviewPrefixByBytes = (text: string, cap: number): string => {
    const encoder = new TextEncoder();
    let used = 0;
    let out = "";
    for (const char of text) {
      const size = encoder.encode(char).length;
      if (used + size > cap) break;
      used += size;
      out += char;
    }
    return out;
  };
  const mockOverviewSummary = (normalized: string): string | null => {
    const lines = normalized
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .slice(0, 8);
    if (lines.length === 0) return null;
    const joined = lines.join("\n").trim();
    if (!joined) return null;
    return Array.from(joined).slice(0, 400).join("");
  };
  const mockOverviewDirMtime = (dirKey: string): number => {
    let newest = 0;
    for (const [filePath] of files) {
      const key = normalizeMockPath(cleanMockPath(filePath));
      if (key.startsWith(`${dirKey}/`)) {
        newest = Math.max(newest, mtimes.get(filePath) ?? 0);
      }
    }
    return newest;
  };
  const mockOverviewNoteCount = (dirKey: string): {
    count: number;
    truncated: boolean;
  } => {
    let count = 0;
    for (const [filePath] of files) {
      const key = normalizeMockPath(cleanMockPath(filePath));
      if (!key.startsWith(`${dirKey}/`)) continue;
      if (mockOverviewIgnored(key.slice(dirKey.length + 1).split("/"))) continue;
      const name = cleanMockPath(filePath).split("/").pop() ?? "";
      const kind = mockOverviewKind(name, mockOverviewFileType(name));
      if (kind !== "markdown") continue;
      if (count >= 10_000) return { count: 10_000, truncated: true };
      count += 1;
    }
    return { count, truncated: false };
  };
  const readMockFolderOverviewPrefs = (): FolderOverviewPrefs => {
    try {
      const raw = localStorage.getItem(FOLDER_OVERVIEW_PREFS_KEY);
      if (!raw) return defaultFolderOverviewPrefs();
      return normalizeFolderOverviewPrefs(JSON.parse(raw) as unknown);
    } catch {
      return defaultFolderOverviewPrefs();
    }
  };
  const writeMockFolderOverviewPrefs = (prefs: FolderOverviewPrefs): void => {
    try {
      localStorage.setItem(
        FOLDER_OVERVIEW_PREFS_KEY,
        JSON.stringify(normalizeFolderOverviewPrefs(prefs)),
      );
    } catch {
      // Preferences are a convenience; storage failures are silent.
    }
  };
  const readMockFolderOverview = (
    rootPath: string,
    relDir: string,
    options?: { includeSummaries?: boolean; recursive?: boolean; maxEntries?: number },
  ): FolderOverviewPayload => {
    const cleanRoot = cleanMockPath(rootPath);
    if (!cleanRoot || !isMockPathAllowed(cleanRoot)) {
      throw mockTrashError("PATH_OUTSIDE_WORKSPACE", "尚未授权访问该位置");
    }
    if (!isSafeRelDir(relDir)) {
      throw mockTrashError("INVALID_PATH", "相对目录不合法");
    }
    const normalizedRel = normalizeRelDir(relDir);
    const target = normalizedRel
      ? joinFolderPath(cleanRoot, normalizedRel)
      : cleanRoot;
    if (!mockDirExists(target)) {
      throw mockTrashError("IO_ERROR", "目录不存在或无法访问");
    }
    const recursive = Boolean(options?.recursive);
    const hardCap = recursive ? 500 : 2000;
    const cap =
      typeof options?.maxEntries === "number"
        ? Math.min(Math.max(0, Math.floor(options.maxEntries)), hardCap)
        : hardCap;
    const rootKey = normalizeMockPath(cleanRoot);
    const targetKey = normalizeMockPath(target);
    const targetRelLower = normalizedRel.toLowerCase();
    const allFiles: FolderOverviewFile[] = [];
    let skippedFiles = 0;
    for (const [filePath, content] of files) {
      const cleanFile = cleanMockPath(filePath);
      const fileKey = normalizeMockPath(cleanFile);
      if (!fileKey.startsWith(`${rootKey}/`)) continue;
      const rootRel = cleanFile.slice(cleanRoot.length + 1);
      const rootRelLower = rootRel.toLowerCase();
      if (targetRelLower) {
        if (
          rootRelLower !== targetRelLower &&
          !rootRelLower.startsWith(`${targetRelLower}/`)
        ) {
          continue;
        }
      }
      const relFromTarget = targetRelLower
        ? rootRel.slice(normalizedRel.length + 1)
        : rootRel;
      if (!recursive && relFromTarget.includes("/")) continue;
      if (mockOverviewIgnored(rootRel.split("/"))) {
        skippedFiles += 1;
        continue;
      }
      const name = cleanFile.split("/").pop() ?? cleanFile;
      const fileType = mockOverviewFileType(name);
      const kind = mockOverviewKind(name, fileType);
      if (!kind) {
        skippedFiles += 1;
        continue;
      }
      const sizeBytes = new TextEncoder().encode(content).length;
      const normalizedContent = content
        .replace(/^\uFEFF/, "")
        .replace(/\r\n?/g, "\n");
      const truncatedPrefix = sizeBytes > MOCK_OVERVIEW_PREFIX_CAP;
      const prefix = mockOverviewPrefixByBytes(
        normalizedContent,
        MOCK_OVERVIEW_PREFIX_CAP,
      );
      const summary =
        kind === "markdown" && options?.includeSummaries !== false
          ? mockOverviewSummary(prefix)
          : null;
      allFiles.push({
        name,
        relPath: rootRel,
        fileType,
        kind,
        sizeBytes,
        modifiedMs: mtimes.get(filePath) ?? 0,
        summary,
        summaryTruncated: truncatedPrefix,
        wordSample: kind === "markdown" ? prefix : null,
        wordCountTruncated: truncatedPrefix,
        readable: true,
        isSymlink: false,
        linkBroken: false,
      });
    }
    allFiles.sort((a, b) => a.name.localeCompare(b.name));
    const folders: FolderOverviewFolder[] = [];
    if (!recursive) {
      const childNames = new Map<string, string>();
      const addChildFromRel = (relFromTarget: string) => {
        const first = relFromTarget.split("/")[0];
        if (!first) return;
        const key = normalizeMockPath(first);
        if (!childNames.has(key)) childNames.set(key, first);
      };
      for (const [filePath] of files) {
        const cleanFile = cleanMockPath(filePath);
        const fileKey = normalizeMockPath(cleanFile);
        if (!fileKey.startsWith(`${targetKey}/`)) continue;
        const relFromTarget = cleanFile.slice(cleanMockPath(target).length + 1);
        if (!relFromTarget.includes("/")) continue;
        const first = relFromTarget.split("/")[0];
        if (MOCK_OVERVIEW_IGNORED_DIRS.has(first)) continue;
        addChildFromRel(relFromTarget);
      }
      for (const [dirKey, display] of Array.from(mockDirNames.entries())) {
        if (!dirKey.startsWith(`${targetKey}/`)) continue;
        const cleanDisplay = cleanMockPath(display);
        const displayKey = normalizeMockPath(cleanDisplay);
        if (!displayKey.startsWith(`${targetKey}/`)) continue;
        const first = cleanDisplay.slice(targetKey.length + 1).split("/")[0];
        if (!first || MOCK_OVERVIEW_IGNORED_DIRS.has(first)) continue;
        if (!childNames.has(normalizeMockPath(first))) {
          childNames.set(normalizeMockPath(first), first);
        }
      }
      const targetRootRel = targetKey === rootKey ? "" : (
        cleanMockPath(target).slice(cleanRoot.length + 1)
      );
      for (const childName of childNames.values()) {
        const childKey = `${targetKey}/${normalizeMockPath(childName)}`;
        const counts = mockOverviewNoteCount(childKey);
        folders.push({
          name: childName,
          relDir: targetRootRel
            ? `${targetRootRel}/${childName}`
            : childName,
          modifiedMs: mockOverviewDirMtime(childKey),
          noteCount: counts.count,
          noteCountTruncated: counts.truncated,
        });
      }
      folders.sort((a, b) =>
        a.name.localeCompare(b.name, "zh-Hans-CN", {
          numeric: true,
          sensitivity: "base",
        }),
      );
    }
    const truncated = allFiles.length > cap;
    const filesOut = cap === 0 ? [] : allFiles.slice(0, cap);
    return {
      rootPath: cleanRoot,
      relDir: normalizedRel,
      recursive,
      generatedAt: Date.now(),
      folders,
      files: filesOut,
      totalFolders: folders.length,
      totalFiles: allFiles.length,
      skippedFiles,
      truncated,
    };
  };
  const remapMockKnownDirs = (oldPath: string, newPath: string) => {
    const oldKey = normalizeMockPath(cleanMockPath(oldPath));
    const newKey = normalizeMockPath(cleanMockPath(newPath));
    for (const existing of Array.from(mockKnownDirs)) {
      if (existing === oldKey) {
        mockKnownDirs.delete(existing);
        mockKnownDirs.add(newKey);
      } else if (existing.startsWith(`${oldKey}/`)) {
        mockKnownDirs.delete(existing);
        mockKnownDirs.add(`${newKey}${existing.slice(oldKey.length)}`);
      }
    }
  };
  const mockUniqueName = (parent: string, displayName: string, kind: TrashKind): string => {
    const nameTaken = (candidate: string) => {
      const candidateKey = normalizeMockPath(`${parent}/${candidate}`);
      if (mockKnownDirs.has(candidateKey)) return true;
      for (const fileKey of files.keys()) {
        const normalized = normalizeMockPath(fileKey);
        if (normalized === candidateKey || normalized.startsWith(`${candidateKey}/`)) {
          return true;
        }
      }
      return false;
    };
    if (!nameTaken(displayName)) return displayName;
    let stem = displayName;
    let extension: string | null = null;
    if (kind === "file") {
      const dot = displayName.lastIndexOf(".");
      if (dot > 0 && dot < displayName.length - 1) {
        stem = displayName.slice(0, dot);
        extension = displayName.slice(dot + 1);
      }
    }
    for (let index = 2; index <= 9999; index += 1) {
      const candidate = extension !== null
        ? `${stem} (${index}).${extension}`
        : `${stem} (${index})`;
      if (!nameTaken(candidate)) return candidate;
    }
    throw mockTrashError("TRASH_CONFLICT", "目标位置同名项目过多，无法自动重命名");
  };
  const clearMockPathState = (cleanPath: string) => {
    const prefix = `${normalizeMockPath(cleanPath)}/`;
    const matchesPath = (value: string) =>
      sameMockPath(value, cleanPath) || normalizeMockPath(value).startsWith(prefix);
    const pathsToClear = new Set<string>([cleanPath]);
    for (const key of Array.from(files.keys())) {
      if (matchesPath(key)) pathsToClear.add(key);
    }
    for (const key of Array.from(mtimes.keys())) {
      if (matchesPath(key)) pathsToClear.add(key);
    }
    for (const key of Array.from(createdTimes.keys())) {
      if (matchesPath(key)) pathsToClear.add(key);
    }
    for (const key of pathsToClear) {
      files.delete(key);
      mtimes.delete(key);
      createdTimes.delete(key);
    }
    for (let i = recents.length - 1; i >= 0; i -= 1) {
      if (matchesPath(recents[i].path)) recents.splice(i, 1);
    }
    for (let i = pinnedPaths.length - 1; i >= 0; i -= 1) {
      if (matchesPath(pinnedPaths[i])) pinnedPaths.splice(i, 1);
    }
    const knownKey = normalizeMockPath(cleanPath);
    for (const dirKey of Array.from(mockKnownDirs)) {
      if (dirKey === knownKey || dirKey.startsWith(`${knownKey}/`)) {
        mockKnownDirs.delete(dirKey);
      }
    }
    mockSortPrefs = removeSortStateUnder(mockSortPrefs, cleanPath);
    removeMockCommentsUnder(cleanPath);
  };
  const mockCanRestoreInPlace = (entry: TrashEntry) => {
    const parent = parentMockPath(entry.originalPath);
    return parent.length > 0 && mockDirExists(parent) && isMockPathAllowed(parent);
  };

  // ---- Browser-preview migration import wizard -------------------------
  const DEMO_IMPORT_SOURCE_PATH = "F:/导入演示/我的知识库";
  const DEMO_IMPORT_TARGET_PATH = "F:/导入演示/导入目标";
  const MOCK_IMPORT_STEP_DELAY_MS = 25;
  const MOCK_IMPORT_IMAGE_EXTS = new Set([
    "png",
    "jpg",
    "jpeg",
    "gif",
    "webp",
    "bmp",
    "svg",
    "avif",
    "ico",
    "tif",
    "tiff",
    "heic",
    "heif",
  ]);
  interface MockImportSourceFile {
    relPath: string;
    content: string;
  }
  interface MockImportSourceDir {
    relPath: string;
  }
  interface MockImportSource {
    files: MockImportSourceFile[];
    dirs: MockImportSourceDir[];
    skipped: ImportSkippedEntry[];
    kind?: ImportKind;
    markers?: string[];
  }
  const mockImportSources = new Map<string, MockImportSource>();
  {
    const demo: MockImportSource = {
      kind: "obsidian",
      markers: [".obsidian/"],
      dirs: [
        { relPath: "项目" },
        { relPath: "项目/附件" },
        { relPath: "附件" },
        { relPath: "旧库" },
        { relPath: "空目录" },
      ],
      files: [
        {
          relPath: "首页.md",
          content:
            "# 首页\n\n欢迎来到我的知识库，这里是导入演示用的示例笔记。\n\n- [[项目/计划]]\n- [[项目/设计稿]]\n",
        },
        {
          relPath: "项目/计划.md",
          content: "# 计划\n\n- [ ] 整理笔记\n- [ ] 归档附件\n",
        },
        {
          relPath: "项目/设计稿.md",
          content: "# 设计稿\n\n> 记录迁移后的界面思路。\n",
        },
        {
          relPath: "项目/附件/示意图.png",
          content: "mock-png-bytes",
        },
        {
          relPath: "附件/资料.pdf",
          content: "%PDF-1.4 mock attachment",
        },
        {
          relPath: "旧库/数据.canvas",
          content: '{"nodes":[]}',
        },
      ],
      skipped: [
        { relPath: ".obsidian", reason: "app-config", isDir: true },
        { relPath: ".trash", reason: "app-config", isDir: true },
        { relPath: ".secret.md", reason: "hidden", isDir: false },
        { relPath: "node_modules", reason: "ignored", isDir: true },
        { relPath: "旧库/链接.md", reason: "symlink", isDir: false },
        { relPath: "旧库/超大附件.bin", reason: "too-large", isDir: false },
        { relPath: "旧库/深层", reason: "too-deep", isDir: true },
        { relPath: "旧库/无权限", reason: "unreadable", isDir: true },
      ],
    };
    mockImportSources.set(normalizeMockPath(DEMO_IMPORT_SOURCE_PATH), demo);
  }

  const mockEncoder = new TextEncoder();
  const mockByteLength = (text: string) => mockEncoder.encode(text).length;
  const mockLastSegment = (relPath: string) => {
    const parts = relPath.split("/");
    return parts[parts.length - 1] ?? relPath;
  };
  const mockExtensionOfName = (name: string): string => {
    const dot = name.lastIndexOf(".");
    return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : "";
  };
  const mockRelPathCompare = (a: string, b: string) =>
    a < b ? -1 : a > b ? 1 : 0;
  const mockEntryKind = (path: string): "none" | "file" | "dir" => {
    const clean = cleanMockPath(path);
    const key = normalizeMockPath(clean);
    if (!key) return "none";
    for (const fileKey of files.keys()) {
      if (normalizeMockPath(fileKey) === key) return "file";
    }
    if (
      mockKnownDirs.has(key) ||
      mockAllowedFolders.some((folder) => normalizeMockPath(folder) === key)
    ) {
      return "dir";
    }
    const prefix = `${key}/`;
    for (const fileKey of files.keys()) {
      if (normalizeMockPath(fileKey).startsWith(prefix)) return "dir";
    }
    return "none";
  };
  const collectMockImportSource = (sourceDir: string): MockImportSource => {
    const clean = cleanMockPath(sourceDir);
    const virtual = mockImportSources.get(normalizeMockPath(clean));
    if (virtual) return virtual;
    const prefix = `${normalizeMockPath(clean)}/`;
    const dirSet = new Set<string>();
    const out: MockImportSourceFile[] = [];
    for (const [path, content] of files) {
      if (!normalizeMockPath(path).startsWith(prefix)) continue;
      const rel = cleanMockPath(path).slice(clean.length + 1);
      if (!rel) continue;
      out.push({ relPath: rel, content });
      const parts = rel.split("/");
      for (let i = 1; i < parts.length; i += 1) {
        dirSet.add(parts.slice(0, i).join("/"));
      }
    }
    return {
      files: out.sort((a, b) => mockRelPathCompare(a.relPath, b.relPath)),
      dirs: Array.from(dirSet)
        .sort(mockRelPathCompare)
        .map((relPath) => ({ relPath })),
      skipped: [],
    };
  };
  const detectMockImportKind = (
    source: MockImportSource,
  ): { kind: ImportKind; markers: string[]; warnings: string[] } => {
    if (source.kind) {
      return { kind: source.kind, markers: source.markers ?? [], warnings: [] };
    }
    const topDirs = new Set(
      source.dirs
        .map((dir) => dir.relPath)
        .filter((rel) => !rel.includes("/"))
        .map((name) => name.toLowerCase()),
    );
    const hasObsidian = topDirs.has(".obsidian");
    const hasLogseqA = topDirs.has("logseq");
    const hasLogseqB = topDirs.has("pages") && topDirs.has("journals");
    if (hasObsidian) {
      const warnings: string[] = [];
      if (hasLogseqA || hasLogseqB) {
        warnings.push(
          "同时检测到 .obsidian/ 与 Logseq 标记，按 Obsidian 库处理；logseq/ 将作为普通文件夹导入",
        );
      }
      return { kind: "obsidian", markers: [".obsidian/"], warnings };
    }
    if (hasLogseqA) {
      return { kind: "logseq", markers: ["logseq/"], warnings: [] };
    }
    if (hasLogseqB) {
      return { kind: "logseq", markers: ["pages/", "journals/"], warnings: [] };
    }
    return { kind: "markdown", markers: [], warnings: [] };
  };
  const assertMockImportRelation = (sourceDir: string, targetDir: string) => {
    const cleanSource = cleanMockPath(sourceDir);
    const cleanTarget = cleanMockPath(targetDir);
    const sourceKey = normalizeMockPath(cleanSource);
    const targetKey = normalizeMockPath(cleanTarget);
    const sourceExists =
      mockImportSources.has(sourceKey) || mockEntryKind(cleanSource) === "dir";
    if (!sourceExists) {
      throw mockTrashError("IMPORT_ERROR", "来源文件夹不存在或不是文件夹");
    }
    if (mockEntryKind(cleanTarget) !== "dir") {
      throw mockTrashError("IMPORT_ERROR", "目标文件夹不存在或不是文件夹");
    }
    if (sourceKey === targetKey) {
      throw mockTrashError(
        "IMPORT_ERROR",
        "来源文件夹与目标文件夹不能相同",
      );
    }
    if (targetKey.startsWith(`${sourceKey}/`)) {
      throw mockTrashError("IMPORT_ERROR", "目标文件夹不能位于来源文件夹之内");
    }
    if (sourceKey.startsWith(`${targetKey}/`)) {
      throw mockTrashError("IMPORT_ERROR", "来源文件夹不能位于目标文件夹之内");
    }
  };
  const mockImportConflictPreview = (
    source: MockImportSource,
    cleanTarget: string,
  ): ImportConflictPreview => {
    let existingFileConflicts = 0;
    let existingDirMerges = 0;
    let targetUnsafeCount = 0;
    let tooLongPathCount = 0;
    for (const file of source.files) {
      const targetPath = `${cleanTarget}/${file.relPath}`;
      if (mockEntryKind(targetPath) !== "none") existingFileConflicts += 1;
      if (targetPath.length > 259) tooLongPathCount += 1;
    }
    for (const dir of source.dirs) {
      const targetPath = `${cleanTarget}/${dir.relPath}`;
      const kind = mockEntryKind(targetPath);
      if (kind === "dir") existingDirMerges += 1;
      else if (kind === "file") targetUnsafeCount += 1;
    }
    return {
      existingFileConflicts,
      existingDirMerges,
      targetUnsafeCount,
      tooLongPathCount,
    };
  };
  const buildMockImportAnalysis = (
    sourceDir: string,
    targetDir: string | null,
  ): ImportAnalysis => {
    const cleanSource = cleanMockPath(sourceDir);
    const source = collectMockImportSource(cleanSource);
    const detection = detectMockImportKind(source);
    let markdownCount = 0;
    let markdownBytes = 0;
    let imageCount = 0;
    let attachmentCount = 0;
    let attachmentBytes = 0;
    let totalBytes = 0;
    for (const file of source.files) {
      const ext = mockExtensionOfName(mockLastSegment(file.relPath));
      const bytes = mockByteLength(file.content);
      totalBytes += bytes;
      if (ext === "md" || ext === "markdown") {
        markdownCount += 1;
        markdownBytes += bytes;
      } else {
        attachmentCount += 1;
        attachmentBytes += bytes;
        if (MOCK_IMPORT_IMAGE_EXTS.has(ext)) imageCount += 1;
      }
    }
    let conflict: ImportConflictPreview | null = null;
    if (targetDir !== null) {
      const cleanTarget = cleanMockPath(targetDir);
      assertMockImportRelation(cleanSource, cleanTarget);
      conflict = mockImportConflictPreview(source, cleanTarget);
    }
    const skipped = source.skipped
      .slice()
      .sort((a, b) => mockRelPathCompare(a.relPath, b.relPath))
      .map((entry) => ({ ...entry }));
    return {
      sourceDir: cleanSource,
      kind: detection.kind,
      markers: detection.markers,
      warnings: detection.warnings,
      markdownCount,
      markdownBytes,
      imageCount,
      attachmentCount,
      attachmentBytes,
      totalBytes,
      dirCount: source.dirs.length,
      hasImportable: markdownCount + attachmentCount > 0,
      skipped: skipped.slice(0, 200),
      skippedTotal: source.skipped.length,
      skippedTruncated: source.skipped.length > 200,
      scanTruncated: false,
      scanLimit: 50_000,
      conflict,
    };
  };
  const mockImportJobs = new Map<string, { cancelled: boolean }>();
  const mockImportProgressListeners = new Set<(progress: ImportProgress) => void>();
  const emitMockImportProgress = (progress: ImportProgress) => {
    for (const listener of Array.from(mockImportProgressListeners)) {
      try {
        listener(progress);
      } catch {
        // A broken test listener must not break the mock worker.
      }
    }
  };
  const waitMockImportStep = () =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, MOCK_IMPORT_STEP_DELAY_MS);
    });
  const runMockImport = async (
    request: ImportExecuteRequest,
  ): Promise<ImportSummary> => {
    const cleanSource = cleanMockPath(request.sourceDir);
    const cleanTarget = cleanMockPath(request.targetDir);
    assertMockImportRelation(cleanSource, cleanTarget);
    const source = collectMockImportSource(cleanSource);
    const detection = detectMockImportKind(source);
    const job = { cancelled: false };
    mockImportJobs.set(request.jobId, job);
    const dirs = source.dirs
      .slice()
      .sort((a, b) => mockRelPathCompare(a.relPath, b.relPath));
    const filesSorted = source.files
      .slice()
      .sort((a, b) => mockRelPathCompare(a.relPath, b.relPath));
    const total = filesSorted.length;
    const bytesTotal = filesSorted.reduce(
      (sum, file) => sum + mockByteLength(file.content),
      0,
    );
    let processed = 0;
    let bytesDone = 0;
    let importedCount = 0;
    let renamedCount = 0;
    let renamedDirCount = 0;
    let createdDirCount = 0;
    let mergedDirCount = 0;
    let skippedExistingCount = 0;
    let bytesCopied = 0;
    const failed: ImportFailure[] = [];
    let cancelled = false;
    const dirRenameMap = new Map<string, string>();
    try {
      emitMockImportProgress({
        jobId: request.jobId,
        phase: "scanning",
        processed: 0,
        total: 0,
        currentRelPath: null,
        bytesDone: 0,
        bytesTotal: 0,
        renamedCount: 0,
        failedCount: 0,
      });
      await waitMockImportStep();
      if (job.cancelled) {
        cancelled = true;
      } else {
        for (const dir of dirs) {
          if (job.cancelled) {
            cancelled = true;
            break;
          }
          const parentRel = dir.relPath.includes("/")
            ? dir.relPath.slice(0, dir.relPath.lastIndexOf("/"))
            : "";
          const mappedParent = parentRel
            ? (dirRenameMap.get(parentRel) ?? parentRel)
            : "";
          const baseName = mockLastSegment(dir.relPath);
          const parentAbs = `${cleanTarget}${mappedParent ? `/${mappedParent}` : ""}`;
          const originalTarget = `${parentAbs}/${baseName}`;
          const existingKind = mockEntryKind(originalTarget);
          let finalName = baseName;
          let finalRel = mappedParent ? `${mappedParent}/${baseName}` : baseName;
          if (existingKind === "dir") {
            mergedDirCount += 1;
          } else {
            if (existingKind === "file") {
              try {
                finalName = mockUniqueName(parentAbs, baseName, "dir");
              } catch {
                finalName = baseName;
              }
              if (finalName !== baseName) renamedDirCount += 1;
            }
            finalRel = mappedParent ? `${mappedParent}/${finalName}` : finalName;
            createdDirCount += 1;
            mockKnownDirs.add(normalizeMockPath(`${cleanTarget}/${finalRel}`));
          }
          rememberMockDirChain(`${cleanTarget}/${finalRel}`, true);
          dirRenameMap.set(dir.relPath, finalRel);
        }
        const scannedEntries =
          source.dirs.length + source.files.length + source.skipped.length;
        emitMockImportProgress({
          jobId: request.jobId,
          phase: "scanning",
          processed: scannedEntries,
          total: 0,
          currentRelPath: null,
          bytesDone: 0,
          bytesTotal: 0,
          renamedCount: 0,
          failedCount: 0,
        });
        if (job.cancelled) cancelled = true;
        for (const file of filesSorted) {
          if (cancelled || job.cancelled) {
            cancelled = true;
            break;
          }
          const parentRel = file.relPath.includes("/")
            ? file.relPath.slice(0, file.relPath.lastIndexOf("/"))
            : "";
          const mappedParent = parentRel
            ? (dirRenameMap.get(parentRel) ?? parentRel)
            : "";
          const parentAbs = `${cleanTarget}${mappedParent ? `/${mappedParent}` : ""}`;
          rememberMockDirChain(`${parentAbs}/__entry__`, false);
          const originalName = mockLastSegment(file.relPath);
          const targetPath = `${parentAbs}/${originalName}`;
          const existingKind = mockEntryKind(targetPath);
          if (existingKind !== "none" && request.skipExisting) {
            skippedExistingCount += 1;
          } else {
            let finalName = originalName;
            let fileFailed = false;
            if (existingKind !== "none") {
              try {
                finalName = mockUniqueName(parentAbs, originalName, "file");
              } catch {
                fileFailed = true;
                failed.push({
                  relPath: file.relPath,
                  code: "NAME_CONFLICT",
                  message: "目标位置同名项目过多，无法自动重命名",
                });
              }
            }
            if (!fileFailed) {
              const finalPath = `${parentAbs}/${finalName}`;
              const now = Date.now();
              files.set(finalPath, file.content);
              mtimes.set(finalPath, now);
              createdTimes.set(finalPath, now);
              rememberMockDirChain(finalPath, false);
              importedCount += 1;
              const size = mockByteLength(file.content);
              bytesCopied += size;
              bytesDone += size;
              if (finalName !== originalName) renamedCount += 1;
            }
          }
          processed += 1;
          emitMockImportProgress({
            jobId: request.jobId,
            phase: "copying",
            processed,
            total,
            currentRelPath: file.relPath,
            bytesDone,
            bytesTotal,
            renamedCount,
            failedCount: failed.length,
          });
          await waitMockImportStep();
        }
        emitMockImportProgress({
          jobId: request.jobId,
          phase: "copying",
          processed,
          total,
          currentRelPath:
            processed > 0 ? filesSorted[processed - 1].relPath : null,
          bytesDone,
          bytesTotal,
          renamedCount,
          failedCount: failed.length,
        });
      }
      const skipped = source.skipped
        .slice()
        .sort((a, b) => mockRelPathCompare(a.relPath, b.relPath))
        .map((entry) => ({ ...entry }));
      return {
        jobId: request.jobId,
        sourceDir: cleanSource,
        targetDir: cleanTarget,
        kind: detection.kind,
        cancelled,
        abortedReason: null,
        importedCount,
        renamedCount,
        renamedDirCount,
        createdDirCount,
        mergedDirCount,
        skippedExistingCount,
        skippedCount: source.skipped.length,
        skipped: skipped.slice(0, 200),
        skippedTruncated: source.skipped.length > 200,
        failed: failed.slice(0, 200),
        failedCount: failed.length,
        failedTruncated: failed.length > 200,
        bytesCopied,
        notProcessedCount: cancelled ? total - processed : 0,
      };
    } finally {
      mockImportJobs.delete(request.jobId);
    }
  };

  return {
    isDesktopRuntime: false,

    async pickOpenFile() {
      return remember(`${DEMO_FOLDER}/欢迎使用.md`);
    },

    async pickHtmlFile() {
      return remember(`${DEMO_FOLDER}/demo.html`);
    },

    async pickOpenFolder() {
      mockPickFolderCount += 1;
      // Alternate between the two demo roots: 1st/3rd/5th → Notes, 2nd/4th → Work.
      const isWork = mockPickFolderCount % 2 === 0;
      const path = isWork ? DEMO_WORK_FOLDER : DEMO_FOLDER;
      const name = isWork ? "Work" : "Notes";
      if (!mockAllowedFolders.some((folder) => sameMockPath(folder, path))) {
        mockAllowedFolders.push(path);
      }
      mockRootNames.set(normalizeMockPath(path), name);
      rememberMockDirChain(path, true);
      return { path, isDir: true, name };
    },

    async pickSaveLocation(defaultName) {
      const suggested = `${DEMO_FOLDER}/${defaultName}`;
      const input = window.prompt("保存到（浏览器预览请输入完整路径）", suggested);
      if (!input) return null;
      const path = input.replace(/\\/g, "/").replace(/\/+$/, "");
      const name = path.split("/").pop() ?? path;
      return { path, isDir: false, name };
    },

    async pickExportHtmlLocation(defaultName) {
      const suggested = `${DEMO_FOLDER}/${defaultName.replace(/\.[^.]+$/, "")}.html`;
      const input = window.prompt("导出到（浏览器预览请输入完整路径）", suggested);
      if (!input) return null;
      const path = input.replace(/\\/g, "/").replace(/\/+$/, "");
      const name = path.split("/").pop() ?? path;
      return { path, isDir: false, name };
    },

    async pickExportMarkdownLocation(defaultName, includeAssets, sourceDocPath) {
      const suggested = `${DEMO_FOLDER}/${/\.(?:md|markdown)$/i.test(defaultName) ? defaultName : `${defaultName}.md`}`;
      const input = window.prompt("导出到（浏览器预览请输入完整路径）", suggested);
      if (!input) return null;
      let path = input.replace(/\\/g, "/").replace(/\/+$/, "");
      if (!/\.[^./]+$/.test(path.split("/").pop() ?? "")) {
        path = `${path}.md`;
      }
      if (sourceDocPath) {
        const normalize = (value: string) =>
          value
            .replace(/\\/g, "/")
            .replace(/^\/\/\?\//, "")
            .replace(/\/+$/, "")
            .toLowerCase();
        if (normalize(path) === normalize(sourceDocPath)) {
          throw {
            code: EXPORT_SAME_FILE_CODE,
            message: "Export target is the current document; use Save As instead",
          };
        }
      }
      const name = path.split("/").pop() ?? path;
      const existingAssets: string[] = [];
      if (includeAssets) {
        const parent = path.slice(0, path.lastIndexOf("/"));
        const assetsPrefix = `${parent}/assets/`.toLowerCase();
        for (const key of files.keys()) {
          const normalized = key.replace(/\\/g, "/");
          if (normalized.toLowerCase().startsWith(assetsPrefix)) {
            const rest = normalized.slice(assetsPrefix.length);
            if (rest && !rest.includes("/")) existingAssets.push(rest);
          }
        }
      }
      return { path, name, existingAssets };
    },

    async exportMarkdownCopy(params) {
      const normalize = (value: string) => value.replace(/\\/g, "/");
      const parentOf = (path: string) => {
        const normalized = normalize(path);
        const index = normalized.lastIndexOf("/");
        return index >= 0 ? normalized.slice(0, index) : "";
      };
      const targetPath = normalize(params.targetPath);
      files.set(targetPath, params.content);
      if (params.attachments.length === 0) {
        return { targetPath, copied: 0, missing: 0 };
      }
      let copied = 0;
      let missing = 0;
      const sourceDir = params.sourceDocPath
        ? parentOf(params.sourceDocPath)
        : null;
      const assetsDir = `${parentOf(targetPath)}/assets`;
      for (const attachment of params.attachments) {
        if (!sourceDir) {
          missing += 1;
          continue;
        }
        const parts = sourceDir.split("/").filter(Boolean);
        for (const part of attachment.sourceRef.replace(/\\/g, "/").split("/")) {
          if (!part || part === ".") continue;
          if (part === "..") {
            if (parts.length <= 1) {
              parts.length = 0;
              break;
            }
            parts.pop();
          } else {
            parts.push(part);
          }
        }
        const sourcePath = parts.join("/");
        const sourceKey = Array.from(files.keys()).find((key) =>
          sameMockPath(key, sourcePath),
        );
        const destPath = `${assetsDir}/${attachment.fileName}`;
        const destExists = Array.from(files.keys()).some((key) =>
          sameMockPath(key, destPath),
        );
        if (sourceKey === undefined || destExists) {
          missing += 1;
          continue;
        }
        files.set(destPath, files.get(sourceKey) ?? "");
        copied += 1;
      }
      return { targetPath, copied, missing };
    },

    async writeExportFile(path, content) {
      files.set(path, content);
      return path;
    },

    async authorizePath(path) {
      const clean = cleanMockPath(path);
      const fileKey = Array.from(files.keys()).find((key) => sameMockPath(key, clean));
      if (fileKey) {
        remember(fileKey);
        return {
          path: fileKey,
          isDir: false,
          name: fileKey.split("/").pop() ?? fileKey,
        };
      }
      if (isMockPathAllowed(clean) && mockDirExists(clean)) {
        const key = normalizeMockPath(clean);
        const display =
          mockAllowedFolders.find(
            (folder) => normalizeMockPath(cleanMockPath(folder)) === key,
          ) ??
          mockDirNames.get(key) ??
          clean;
        return {
          path: display,
          isDir: true,
          name: mockRootNames.get(key) ?? display.split("/").pop() ?? display,
        };
      }
      return { path, isDir: false, name: path.split("/").pop() ?? path };
    },

    async takePendingOpenPaths() {
      return [];
    },

    async readDocument(path) {
      const content = files.get(path);
      if (content === undefined) throw new Error(`文件不存在: ${path}`);
      return {
        content,
        sha256: simpleHash(content),
        encoding: "utf-8",
        eol: "lf",
        sizeBytes: new TextEncoder().encode(content).length,
        isLargeFile: false,
        modifiedMs: mtimes.get(path) ?? 0,
        createdMs: createdTimes.get(path) ?? 0,
      };
    },

    async diskFingerprint(path) {
      const content = files.get(path);
      if (content === undefined) {
        return { exists: false, modifiedMs: 0, sizeBytes: 0 };
      }
      return {
        exists: true,
        modifiedMs: mtimes.get(path) ?? 0,
        sizeBytes: new TextEncoder().encode(content).length,
      };
    },

    async saveDocument({ path, content }) {
      const now = Date.now();
      files.set(path, content);
      mtimes.set(path, now);
      const createdMs = createdTimes.get(path) ?? now;
      createdTimes.set(path, createdMs);
      rememberMockDirChain(path, false);
      drafts.delete(path);
      remember(path);
      return {
        sha256: simpleHash(content),
        sizeBytes: new TextEncoder().encode(content).length,
        modifiedMs: now,
        createdMs,
      };
    },

    async scanFolder(rootPath) {
      const clean = cleanMockPath(rootPath);
      if (!isMockPathAllowed(clean)) {
        throw mockTrashError("PATH_OUTSIDE_WORKSPACE", "尚未授权访问该位置");
      }
      return buildTree(clean);
    },

    async searchFolder(rootPath, query) {
      const clean = cleanMockPath(rootPath);
      if (!isMockPathAllowed(clean)) {
        throw mockTrashError("PATH_OUTSIDE_WORKSPACE", "尚未授权访问该位置");
      }
      const needle = query.trim().toLowerCase();
      if (!needle) return [];
      const out: SearchMatch[] = [];
      const prefix = `${normalizeMockPath(clean)}/`;
      for (const [path, content] of files) {
        const normalizedPath = normalizeMockPath(path);
        if (!normalizedPath.startsWith(prefix)) continue;
        const cleanPath = cleanMockPath(path);
        const relPath = cleanPath.slice(clean.length + 1);
        const fileName = path.split("/").pop() ?? path;
        content.split("\n").forEach((line, idx) => {
          const col = line.toLowerCase().indexOf(needle);
          if (col >= 0 && out.length < 200) {
            out.push({
              rootPath: clean,
              relPath,
              fileName,
              fileType: extensionOf(fileName),
              line: idx + 1,
              column: col + 1,
              preview: line.trim().slice(0, 160),
            });
          }
        });
      }
      return out;
    },

    async revokeFolderRoot(path, keepRoots) {
      const targetKey = normalizeMockPath(cleanMockPath(path));
      if (!targetKey) return;
      // Keep only roots that were already allowed before the revoke (never grant new paths).
      const keep = keepRoots
        .map((item) => cleanMockPath(item))
        .filter((item) => item.length > 0 && isMockPathAllowed(item));
      const remaining = mockAllowedFolders.filter(
        (folder) => normalizeMockPath(cleanMockPath(folder)) !== targetKey,
      );
      for (const item of keep) {
        const key = normalizeMockPath(item);
        if (
          !remaining.some(
            (folder) => normalizeMockPath(cleanMockPath(folder)) === key,
          )
        ) {
          remaining.push(item);
        }
      }
      mockAllowedFolders.length = 0;
      mockAllowedFolders.push(...remaining);
    },

    async listRecentFiles() {
      return [...recents];
    },

    async removeRecentFile(path) {
      const idx = recents.findIndex((r) => r.path === path);
      if (idx >= 0) recents.splice(idx, 1);
    },

    async openExternal(url) {
      window.open(url, "_blank", "noopener,noreferrer");
    },

    async renamePath(oldPath, newPath) {
      const oldPrefix = `${normalizeMockPath(oldPath).replace(/\/+$/, "")}/`;
      const entries = Array.from(files.entries()).filter(
        ([key]) =>
          sameMockPath(key, oldPath) || normalizeMockPath(key).startsWith(oldPrefix),
      );
      if (entries.length === 0) throw new Error("文件不存在");
      if (entries.some(([key]) => !sameMockPath(key, oldPath) && files.has(newPath))) {
        throw new Error("目标已存在");
      }
      for (const [key, content] of entries) {
        const nextKey = sameMockPath(key, oldPath)
          ? newPath
          : `${newPath}${key.slice(oldPath.replace(/\\/g, "/").length)}`;
        files.delete(key);
        files.set(nextKey, content);
        const mtime = mtimes.get(key) ?? Date.now();
        mtimes.delete(key);
        mtimes.set(nextKey, mtime);
        const createdAt = createdTimes.get(key) ?? mtime;
        createdTimes.delete(key);
        createdTimes.set(nextKey, createdAt);
        for (let i = 0; i < pinnedPaths.length; i += 1) {
          if (sameMockPath(pinnedPaths[i], key)) pinnedPaths[i] = nextKey;
        }
      }
      remapMockKnownDirs(oldPath, newPath);
      mockSortPrefs = renameSortStateUnder(mockSortPrefs, oldPath, newPath);
      remapMockComments(oldPath, newPath);
      const idx = recents.findIndex((r) => r.path === oldPath);
      if (idx >= 0) recents.splice(idx, 1);
      const isDirRename = entries.length > 1 || !entries.some(([key]) => sameMockPath(key, oldPath));
      if (isDirRename) {
        for (let i = pinnedPaths.length - 1; i >= 0; i -= 1) {
          if (normalizeMockPath(pinnedPaths[i]).startsWith(oldPrefix)) {
            pinnedPaths[i] = `${newPath}${pinnedPaths[i].slice(oldPath.length)}`;
          }
        }
        for (const recent of recents) {
          if (normalizeMockPath(recent.path).startsWith(oldPrefix)) {
            recent.path = `${newPath}${recent.path.slice(oldPath.length)}`;
          }
        }
      } else {
        for (let i = 0; i < pinnedPaths.length; i += 1) {
          if (sameMockPath(pinnedPaths[i], oldPath)) pinnedPaths[i] = newPath;
        }
        remember(newPath);
      }
      return {
        finalPath: newPath,
        updatedFiles: [],
        movedAssets: [],
        warnings: [],
      };
    },

    async trashPath(path) {
      const cleanPath = cleanMockPath(path);
      clearMockPathState(cleanPath);
      rememberMockDirChain(cleanPath, false);
    },

    async trashEntry(path) {
      const clean = cleanMockPath(path);
      if (!isMockPathAllowed(clean)) {
        throw mockTrashError("PATH_OUTSIDE_WORKSPACE", "尚未授权访问该位置");
      }
      const fileKey = Array.from(files.keys()).find((key) => sameMockPath(key, clean));
      const prefix = `${normalizeMockPath(clean)}/`;
      const dirFiles = fileKey
        ? []
        : Array.from(files.entries()).filter(([key]) =>
            normalizeMockPath(key).startsWith(prefix),
          );
      const knownDir = mockKnownDirs.has(normalizeMockPath(clean));
      if (!fileKey && dirFiles.length === 0 && !knownDir) {
        throw mockTrashError("TRASH_SOURCE_MISSING", "要删除的文件或文件夹不存在");
      }
      const displayName = clean.split("/").pop() ?? clean;
      const encoder = new TextEncoder();
      let kind: TrashKind;
      let payload: MockTrashPayload;
      let sizeBytes: number;
      let childCount: number;
      if (fileKey) {
        const content = files.get(fileKey) ?? "";
        kind = "file";
        payload = { kind: "file", content };
        sizeBytes = encoder.encode(content).length;
        childCount = 0;
      } else {
        const captured: MockTrashFile[] = dirFiles.map(([key, content]) => ({
          rel: key.replace(/\\/g, "/").slice(clean.length + 1),
          content,
        }));
        kind = "dir";
        payload = { kind: "dir", files: captured };
        sizeBytes = captured.reduce(
          (sum, item) => sum + encoder.encode(item.content).length,
          0,
        );
        childCount = captured.length;
      }
      const deletedAt = Math.max(Date.now(), mockLastDeletedAt + 1);
      mockLastDeletedAt = deletedAt;
      const entry: TrashEntry = {
        id: `00000000-0000-4000-8000-${(++mockTrashSeq).toString(16).padStart(12, "0")}`,
        displayName,
        originalPath: clean,
        kind,
        rootPath: mockLongestRoot(clean),
        deletedAt,
        expiresAt: mockExpiresAt(deletedAt, mockTrashRetention),
        sizeBytes,
        childCount,
        payloadMissing: false,
        canRestoreInPlace: true,
      };
      const record: MockTrashRecord = { entry, payload };
      clearMockPathState(clean);
      rememberMockDirChain(clean, false);
      entry.canRestoreInPlace = mockCanRestoreInPlace(entry);
      trashRecords.push(record);
      return { ...entry };
    },

    async listTrash() {
      return [...trashRecords]
        .sort((a, b) =>
          a.entry.deletedAt !== b.entry.deletedAt
            ? b.entry.deletedAt - a.entry.deletedAt
            : a.entry.id.localeCompare(b.entry.id),
        )
        .map((record) => ({
          ...record.entry,
          payloadMissing: record.payload === null,
          canRestoreInPlace: mockCanRestoreInPlace(record.entry),
        }));
    },

    async restoreTrash(id, targetDir) {
      const index = trashRecords.findIndex((record) => record.entry.id === id);
      if (index < 0) {
        throw mockTrashError("TRASH_NOT_FOUND", "回收站条目不存在或已被删除");
      }
      const record = trashRecords[index];
      if (record.payload === null) {
        throw mockTrashError("TRASH_PAYLOAD_MISSING", "回收站中的文件内容缺失，无法还原");
      }
      let parent: string;
      if (targetDir === null) {
        const originalParent = parentMockPath(record.entry.originalPath);
        if (!originalParent || !mockDirExists(originalParent)) {
          throw mockTrashError("TRASH_PARENT_MISSING", "原位置文件夹不存在，请选择新位置");
        }
        if (!isMockPathAllowed(originalParent)) {
          throw mockTrashError("TRASH_NOT_AUTHORIZED", "尚未授权访问原位置，请先打开原文件夹或选择新位置");
        }
        parent = originalParent;
      } else {
        const cleanTarget = cleanMockPath(targetDir);
        if (
          !cleanTarget ||
          !isMockPathAllowed(cleanTarget) ||
          !mockDirExists(cleanTarget)
        ) {
          throw mockTrashError("TRASH_TARGET_NOT_AUTHORIZED", "目标文件夹未授权或不存在");
        }
        parent = cleanTarget;
      }
      const displayName = record.entry.displayName;
      const chosenName = mockUniqueName(parent, displayName, record.entry.kind);
      const restoredPath = `${parent}/${chosenName}`;
      const now = Date.now();
      if (record.payload.kind === "file") {
        files.set(restoredPath, record.payload.content);
        mtimes.set(restoredPath, now);
        createdTimes.set(restoredPath, now);
        rememberMockDirChain(restoredPath, false);
      } else {
        rememberMockDirChain(restoredPath, true);
        for (const file of record.payload.files) {
          const target = `${restoredPath}/${file.rel}`;
          files.set(target, file.content);
          mtimes.set(target, now);
          createdTimes.set(target, now);
          rememberMockDirChain(target, false);
        }
      }
      trashRecords.splice(index, 1);
      return {
        entryId: id,
        restoredPath,
        displayName,
        ...(chosenName !== displayName ? { renamedTo: chosenName } : {}),
      };
    },

    async purgeTrash(id) {
      const index = trashRecords.findIndex((record) => record.entry.id === id);
      if (index < 0) {
        throw mockTrashError("TRASH_NOT_FOUND", "回收站条目不存在或已被删除");
      }
      trashRecords.splice(index, 1);
    },

    async emptyTrash() {
      const purgedCount = trashRecords.length;
      const freedBytes = trashRecords.reduce(
        (sum, record) => sum + record.entry.sizeBytes,
        0,
      );
      trashRecords.length = 0;
      return { purgedCount, freedBytes, failedCount: 0 };
    },

    async cleanupExpiredTrash() {
      const now = Date.now();
      let purgedCount = 0;
      let freedBytes = 0;
      for (let i = trashRecords.length - 1; i >= 0; i -= 1) {
        const entry = trashRecords[i].entry;
        if (entry.expiresAt !== null && entry.expiresAt <= now) {
          purgedCount += 1;
          freedBytes += entry.sizeBytes;
          trashRecords.splice(i, 1);
        }
      }
      return { purgedCount, freedBytes, failedCount: 0 };
    },

    async getTrashSettings() {
      return { retentionDays: mockTrashRetention };
    },

    async setTrashSettings(retentionDays) {
      if (
        retentionDays !== null &&
        retentionDays !== 7 &&
        retentionDays !== 30 &&
        retentionDays !== 90
      ) {
        throw mockTrashError(
          "TRASH_INVALID_RETENTION",
          "不支持的保留天数",
        );
      }
      mockTrashRetention = retentionDays;
      for (const record of trashRecords) {
        record.entry.expiresAt = mockExpiresAt(record.entry.deletedAt, retentionDays);
      }
      return { retentionDays };
    },

    async pickRestoreFolder() {
      return DEMO_FOLDER;
    },

    async movePathEntry(sourcePath, destDir, restoreAssets) {
      const cleanSource = sourcePath.replace(/\\/g, "/").replace(/\/+$/, "");
      const sourcePrefix = `${normalizeMockPath(cleanSource)}/`;
      const sourceMatches = (value: string) =>
        sameMockPath(value, cleanSource) || normalizeMockPath(value).startsWith(sourcePrefix);
      const entries = Array.from(files.entries()).filter(([key]) => sourceMatches(key));
      if (entries.length === 0) throw new Error("文件不存在");
      const isDir = !entries.some(([key]) => sameMockPath(key, cleanSource));
      const name = cleanSource.split("/").pop() ?? cleanSource;
      const normalizedDest = destDir.replace(/\\/g, "/").replace(/\/+$/, "");
      const srcParent = cleanSource.slice(0, cleanSource.lastIndexOf("/"));
      if (sameMockPath(srcParent, normalizedDest)) {
        throw new Error(isDir ? "源文件夹已位于目标文件夹" : "源文件已位于目标文件夹");
      }
      const target = `${normalizedDest}/${name}`;
      const targetNorm = normalizeMockPath(target);
      if (isDir) {
        if (targetNorm === normalizeMockPath(cleanSource) || targetNorm.startsWith(sourcePrefix)) {
          throw new Error("不能把文件夹移动到自身或其子目录");
        }
        const conflict = Array.from(files.keys()).some((key) => {
          const normalized = normalizeMockPath(key);
          return normalized === targetNorm || normalized.startsWith(`${targetNorm}/`);
        });
        if (conflict) throw new Error("目标文件夹中已存在同名文件夹或文件");
      } else if (files.has(target) || Array.from(files.keys()).some((key) => sameMockPath(key, target))) {
        throw new Error("目标文件夹中已存在同名文件");
      }
      const remapPath = (value: string): string | null => {
        if (!sourceMatches(value)) return null;
        const suffix = value.replace(/\\/g, "/").slice(cleanSource.length);
        return `${target}${suffix}`;
      };
      for (const [key, content] of entries) {
        const nextKey = remapPath(key) ?? key;
        const mtime = mtimes.get(key) ?? Date.now();
        const createdAt = createdTimes.get(key) ?? mtime;
        files.delete(key);
        mtimes.delete(key);
        createdTimes.delete(key);
        files.set(nextKey, content);
        mtimes.set(nextKey, mtime);
        createdTimes.set(nextKey, createdAt);
      }
      for (let i = 0; i < pinnedPaths.length; i += 1) {
        const nextPinned = remapPath(pinnedPaths[i]);
        if (nextPinned) pinnedPaths[i] = nextPinned;
      }
      if (isDir) {
        for (let i = recents.length - 1; i >= 0; i -= 1) {
          const nextRecent = remapPath(recents[i].path);
          if (nextRecent) recents[i].path = nextRecent;
        }
      } else {
        for (let i = recents.length - 1; i >= 0; i -= 1) {
          if (sameMockPath(recents[i].path, cleanSource)) recents.splice(i, 1);
        }
      }
      remapMockKnownDirs(cleanSource, target);
      mockSortPrefs = renameSortStateUnder(mockSortPrefs, cleanSource, target);
      remapMockComments(cleanSource, target);
      if (!isDir) remember(target);
      // Browser preview keeps the operation shape; resource migration and
      // Markdown rewriting are verified against the real Rust backend.
      void restoreAssets;
      return {
        finalPath: target,
        updatedFiles: [],
        movedAssets: [],
        warnings: [],
      };
    },

    async saveComment(input: SaveCommentInput) {
      if (input.id) {
        const existing = comments.get(input.id);
        if (!existing) throw commentError("COMMENT_NOT_FOUND", "评论不存在");
        const body = normalizeMockCommentBody(input.body);
        const now = Date.now();
        const updated: CommentRecord = { ...existing, body, updatedAt: now };
        comments.set(existing.id, updated);
        return cloneComment(updated);
      }
      const body = normalizeMockCommentBody(input.body);
      const docPath = input.docPath;
      if (!docPath || !/\.(?:md|markdown)$/i.test(displayMockDocPath(docPath))) {
        throw commentError("INVALID_COMMENT", "仅 Markdown 文档支持评论");
      }
      const display = displayMockDocPath(docPath);
      const docKey = docPathKey(display);
      let kind: CommentKind;
      let anchor: CommentAnchor;
      let parentId: string | null = null;
      if (input.parentId) {
        const parent = comments.get(input.parentId);
        if (!parent) throw commentError("INVALID_COMMENT", "回复的父评论不存在");
        if (docPathKey(parent.docPath) !== docKey) {
          throw commentError("INVALID_COMMENT", "回复的父评论不属于同一文档");
        }
        const top = parent.parentId ? comments.get(parent.parentId) : parent;
        if (!top) throw commentError("INVALID_COMMENT", "回复的顶层评论不存在");
        kind = top.kind;
        anchor = { ...top.anchor };
        parentId = top.id;
      } else {
        if (!input.kind || !["selection", "block", "document"].includes(input.kind)) {
          throw commentError("INVALID_COMMENT", "不支持的评论类型");
        }
        if (!input.anchor) throw commentError("INVALID_COMMENT", "缺少评论锚");
        kind = input.kind;
        anchor = { ...input.anchor };
        validateMockAnchor(anchor, kind);
      }
      const now = Date.now();
      const id = `comment-${++commentSeq}`;
      commentOrder.set(id, commentSeq);
      const record: CommentRecord = {
        id,
        docPath: display,
        kind,
        anchor,
        body,
        author: "我",
        createdAt: now,
        updatedAt: now,
        resolved: false,
        resolvedAt: null,
        parentId,
      };
      comments.set(id, record);
      return cloneComment(record);
    },

    async listComments(docPath: string) {
      return listMockComments(docPath).map(cloneComment);
    },

    async resolveComment(id: string, resolved: boolean) {
      const existing = comments.get(id);
      if (!existing) throw commentError("COMMENT_NOT_FOUND", "评论不存在");
      if (existing.parentId !== null) {
        throw commentError("INVALID_COMMENT", "只能解决或重新打开顶层评论");
      }
      const updated: CommentRecord = {
        ...existing,
        resolved,
        resolvedAt: resolved ? Date.now() : null,
      };
      comments.set(id, updated);
      return cloneComment(updated);
    },

    async deleteComment(id: string) {
      const existing = comments.get(id);
      if (!existing) throw commentError("COMMENT_NOT_FOUND", "评论不存在");
      if (existing.parentId === null) {
        for (const [replyId, record] of Array.from(comments.entries())) {
          if (record.parentId === existing.id) {
            comments.delete(replyId);
            commentOrder.delete(replyId);
          }
        }
      }
      comments.delete(id);
      commentOrder.delete(id);
    },

    async relocateComment(id: string, anchor: CommentAnchor) {
      const existing = comments.get(id);
      if (!existing) throw commentError("COMMENT_NOT_FOUND", "评论不存在");
      if (existing.parentId !== null) {
        throw commentError("INVALID_COMMENT", "只能重新定位顶层评论");
      }
      if (existing.kind === "document") {
        throw commentError("INVALID_COMMENT", "整篇文档评论不支持重新定位");
      }
      validateMockAnchor(anchor, existing.kind);
      const updated: CommentRecord = {
        ...existing,
        anchor: { ...anchor },
        updatedAt: Date.now(),
      };
      comments.set(id, updated);
      return cloneComment(updated);
    },

    async listFolderComments(rootPath: string) {
      const normalizedRoot = displayMockDocPath(rootPath);
      const rootKey = docPathKey(normalizedRoot);
      const records = Array.from(comments.values()).filter((record) =>
        keyUnder(docPathKey(record.docPath), rootKey),
      );
      const byDoc = new Map<string, CommentRecord[]>();
      for (const record of records) {
        const key = docPathKey(record.docPath);
        const list = byDoc.get(key);
        if (list) list.push(record);
        else byDoc.set(key, [record]);
      }
      const groups: FolderCommentGroup[] = [];
      let totalUnresolved = 0;
      let totalResolved = 0;
      for (const [, docRecords] of byDoc) {
        docRecords.sort(compareMockComments);
        const docPath = docRecords[0]?.docPath ?? "";
        const rootIds = new Set(
          docRecords.filter((record) => record.parentId === null).map((record) => record.id),
        );
        const replies = new Map<string, CommentRecord[]>();
        const roots: CommentRecord[] = [];
        for (const record of docRecords) {
          if (record.parentId === null) {
            roots.push(record);
          } else if (rootIds.has(record.parentId)) {
            const list = replies.get(record.parentId);
            if (list) list.push(record);
            else replies.set(record.parentId, [record]);
          }
        }
        const unresolvedCount = roots.filter((root) => !root.resolved).length;
        const resolvedCount = roots.filter((root) => root.resolved).length;
        totalUnresolved += unresolvedCount;
        totalResolved += resolvedCount;
        roots.sort((a, b) => {
          if (a.resolved !== b.resolved) return a.resolved ? 1 : -1;
          return compareMockComments(a, b);
        });
        const ordered: CommentRecord[] = [];
        for (const root of roots) {
          ordered.push(root);
          const threadReplies = (replies.get(root.id) ?? []).slice().sort(compareMockComments);
          ordered.push(...threadReplies);
        }
        groups.push({
          docPath,
          unresolvedCount,
          resolvedCount,
          comments: ordered.map(cloneComment),
        });
      }
      groups.sort((a, b) => {
        if (b.unresolvedCount !== a.unresolvedCount) {
          return b.unresolvedCount - a.unresolvedCount;
        }
        return docPathKey(a.docPath) < docPathKey(b.docPath)
          ? -1
          : docPathKey(a.docPath) > docPathKey(b.docPath)
            ? 1
            : 0;
      });
      return {
        rootPath: normalizedRoot,
        totalUnresolved,
        totalResolved,
        groups,
      };
    },

    async listPinnedFiles() {
      return [...pinnedPaths];
    },

    async setFilePinned(path, pinned) {
      const existing = pinnedPaths.findIndex((p) => sameMockPath(p, path));
      if (existing >= 0) pinnedPaths.splice(existing, 1);
      if (pinned) pinnedPaths.unshift(path);
    },

    async getSidebarSortPrefs() {
      return normalizeSortPrefs(mockSortPrefs);
    },

    async setSidebarSortMode(mode) {
      if (mode !== "name" && mode !== "modified" && mode !== "manual") {
        throw new Error("无效的排序模式");
      }
      mockSortPrefs = { ...normalizeSortPrefs(mockSortPrefs), globalMode: mode };
    },

    async setFolderSortOverride(folderPath, mode) {
      const next = normalizeSortPrefs(mockSortPrefs);
      const key = normalizeTreePath(folderPath);
      if (!key) throw new Error("无效的文件夹路径");
      if (mode === null) {
        delete next.folderOverrides[key];
      } else if (mode === "name" || mode === "modified") {
        next.folderOverrides[key] = mode;
      } else {
        throw new Error("无效的文件夹排序模式");
      }
      mockSortPrefs = next;
    },

    async setManualSortOrder(parentPath, names) {
      const next = normalizeSortPrefs(mockSortPrefs);
      const key = normalizeTreePath(parentPath);
      if (!key) throw new Error("无效的目录路径");
      if (names.some((name) => typeof name !== "string" || name.length === 0)) {
        throw new Error("排序列表包含无效名称");
      }
      if (names.length === 0) delete next.manualOrders[key];
      else next.manualOrders[key] = [...names];
      mockSortPrefs = next;
    },

    async findUnusedAssets(rootPath) {
      const root = rootPath.replace(/[\\/]+$/, "");
      const imageRe = /\.(png|jpe?g|webp|gif|svg)$/i;
      const markdown = Array.from(files.entries())
        .filter(
          ([path]) =>
            path.startsWith(`${root}/`) && /\.(md|markdown)$/i.test(path),
        )
        .map(([, content]) => content.toLowerCase());
      const assets: UnusedAsset[] = [];
      for (const [path, content] of files) {
        if (!path.startsWith(`${root}/`) || !imageRe.test(path)) continue;
        const relPath = path.slice(root.length + 1);
        const parts = relPath.split("/");
        if (!parts.slice(0, -1).some(isMockAssetDir)) continue;
        const name = parts[parts.length - 1];
        const relLower = relPath.toLowerCase();
        const nameLower = name.toLowerCase();
        const encodedLower = relLower.replace(/ /g, "%20");
        const referenced = markdown.some(
          (body) =>
            body.includes(relLower) ||
            body.includes(nameLower) ||
            body.includes(encodedLower),
        );
        if (referenced) continue;
        assets.push({
          name,
          relPath,
          sizeBytes: new TextEncoder().encode(content).length,
        });
      }
      assets.sort((a, b) => a.relPath.localeCompare(b.relPath));
      return assets;
    },

    async trashUnusedAssets(rootPath, relPaths) {
      const root = rootPath.replace(/[\\/]+$/, "");
      const imageRe = /\.(png|jpe?g|webp|gif|svg)$/i;
      const trashed: string[] = [];
      for (const rel of relPaths) {
        const normalized = rel.replace(/\\/g, "/");
        if (normalized.includes("..") || !imageRe.test(normalized)) continue;
        const parts = normalized.split("/");
        if (!parts.slice(0, -1).some(isMockAssetDir)) continue;
        const abs = `${root}/${normalized}`;
        if (!files.has(abs)) continue;
        files.delete(abs);
        mtimes.delete(abs);
        createdTimes.delete(abs);
        for (let i = pinnedPaths.length - 1; i >= 0; i -= 1) {
          if (sameMockPath(pinnedPaths[i], abs)) pinnedPaths.splice(i, 1);
        }
        const idx = recents.findIndex((r) => sameMockPath(r.path, abs));
        if (idx >= 0) recents.splice(idx, 1);
        mockSortPrefs = removeSortStateUnder(mockSortPrefs, abs);
        trashed.push(rel);
      }
      return trashed;
    },

    async saveImageAssetForPath({ originalName, base64Data, placement }) {
      const ext = originalName.split(".").pop()?.toLowerCase() || "png";
      const mime =
        ext === "jpg" || ext === "jpeg" ? "image/jpeg" : `image/${ext}`;
      const url = `data:${mime};base64,${base64Data}`;
      const dir = mockAssetDirFor(placement);
      return {
        relPath: `${dir}/${Date.now()}.${ext}`,
        markdownPath: url,
        absolutePath: url,
      };
    },

    async saveImageAssetFromSource({ sourcePath, placement }) {
      // Browser preview has no filesystem or drag-drop; keep the source URL.
      const ext = sourcePath.split(".").pop()?.toLowerCase() || "png";
      const dir = mockAssetDirFor(placement);
      return {
        relPath: `${dir}/${Date.now()}.${ext}`,
        markdownPath: sourcePath,
        absolutePath: sourcePath,
      };
    },

    async createPathEntry({ parentDir, name, kind }) {
      if (kind === "folder") {
        const validation = validateImportFolderName(name);
        if (!validation.ok) {
          throw mockTrashError("INVALID_PATH", validation.message);
        }
        const parent = cleanMockPath(parentDir);
        if (!isMockPathAllowed(parent)) {
          throw mockTrashError(
            "PATH_OUTSIDE_WORKSPACE",
            `Path access denied outside authorized workspace: ${parentDir}`,
          );
        }
        if (!mockDirExists(parent)) {
          throw mockTrashError(
            "INVALID_PATH",
            `Invalid path: Not a folder: ${parent}`,
          );
        }
        const folderPath = `${parent}/${validation.name}`;
        if (mockEntryKind(folderPath) !== "none") {
          // Mirrors Rust `create_path_entry`: duplicates are `INVALID_PATH`
          // with a `Target already exists: <abs path>` detail, not NAME_CONFLICT.
          throw mockTrashError(
            "INVALID_PATH",
            `Invalid path: Target already exists: ${folderPath}`,
          );
        }
        mockKnownDirs.add(normalizeMockPath(folderPath));
        rememberMockDirChain(folderPath, true);
        return folderPath;
      }
      const fileName = /\.[^.\\/]+$/.test(name) ? name : `${name}.md`;
      const path = `${parentDir}/${fileName}`;
      if (files.has(path)) throw new Error("已存在同名文件");
      files.set(path, "");
      const now = Date.now();
      mtimes.set(path, now);
      createdTimes.set(path, now);
      rememberMockDirChain(path, false);
      remember(path);
      return path;
    },

    async createTemplateDocument({ parentDir, title, content }) {
      const validation = validateTemplateTitle(title);
      if (!validation.ok) {
        throw mockTrashError("INVALID_PATH", validation.message);
      }
      const parent = cleanMockPath(parentDir);
      if (!isMockPathAllowed(parent)) {
        throw mockTrashError(
          "PATH_OUTSIDE_WORKSPACE",
          `Path access denied outside authorized workspace: ${parentDir}`,
        );
      }
      if (!mockDirExists(parent)) {
        throw mockTrashError("INVALID_PATH", `Not a folder: ${parent}`);
      }
      let fileName: string;
      try {
        fileName = mockUniqueName(parent, validation.fileName, "file");
      } catch {
        throw mockTrashError("NAME_CONFLICT", "目标位置同名项目过多，无法自动重命名");
      }
      const path = `${parent}/${fileName}`;
      const now = Date.now();
      files.set(path, content);
      mtimes.set(path, now);
      createdTimes.set(path, now);
      rememberMockDirChain(path, false);
      remember(path);
      return path;
    },

    async pickImportSourceFolder() {
      const sourceKey = normalizeMockPath(DEMO_IMPORT_SOURCE_PATH);
      if (!mockAllowedFolders.some((folder) => normalizeMockPath(folder) === sourceKey)) {
        mockAllowedFolders.push(DEMO_IMPORT_SOURCE_PATH);
      }
      return {
        path: DEMO_IMPORT_SOURCE_PATH,
        isDir: true,
        name: "我的知识库",
      };
    },

    async pickImportTargetFolder() {
      const targetKey = normalizeMockPath(DEMO_IMPORT_TARGET_PATH);
      if (!mockAllowedFolders.some((folder) => normalizeMockPath(folder) === targetKey)) {
        mockAllowedFolders.push(DEMO_IMPORT_TARGET_PATH);
      }
      mockKnownDirs.add(targetKey);
      rememberMockDirChain(DEMO_IMPORT_TARGET_PATH, true);
      return {
        path: DEMO_IMPORT_TARGET_PATH,
        isDir: true,
        name: "导入目标",
      };
    },

    async analyzeImportSource(sourceDir, targetDir) {
      return buildMockImportAnalysis(sourceDir, targetDir);
    },

    async executeImport(request) {
      return runMockImport(request);
    },

    async importPathsIntoFolder() {
      throw new Error("仅在桌面版可用");
    },

    async cancelImport(jobId) {
      const job = mockImportJobs.get(jobId);
      if (!job) return false;
      job.cancelled = true;
      return true;
    },

    async onImportProgress(listener) {
      mockImportProgressListeners.add(listener);
      return () => {
        mockImportProgressListeners.delete(listener);
      };
    },

    async pickFolderZipLocation() {
      throw new Error("仅在桌面版可用");
    },

    async exportFolderZip() {
      throw new Error("仅在桌面版可用");
    },

    async cancelExportZip() {
      return false;
    },

    async onExportProgress() {
      return () => {};
    },

    async revealInFileManager() {
      throw new Error("仅在桌面版可用");
    },

    async readImageDataUrl() {
      throw new Error("仅在桌面版可用");
    },

    async authorizeDocumentImage() {
      return null;
    },

    async copyImageToClipboard() {
      throw new Error("浏览器预览不支持原生图片剪贴板，请使用系统复制");
    },

    async clipboardSequenceNumber() {
      // Browser preview has no OS clipboard sequence counter; the frontend
      // falls back to navigator.clipboard.write when isDesktopRuntime is false.
      return null;
    },

    async readHtmlSource(path) {
      if (!/\.(?:html?|htm)$/i.test(path)) {
        throw new Error("Not an HTML file");
      }
      const content = files.get(path);
      if (content === undefined) {
        throw new Error("HTML file not found or not authorized");
      }
      if (new TextEncoder().encode(content).length > 512 * 1024) {
        const error = new Error("HTML source too large (limit 512 KiB)");
        (error as Error & { code?: string }).code = "HTML_SOURCE_TOO_LARGE";
        throw error;
      }
      return content.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
    },

    async readNoteSummary() {
      return null;
    },

    async readFolderOverview(rootPath, relDir, options) {
      return readMockFolderOverview(rootPath, relDir, options);
    },

    async getFolderOverviewPrefs() {
      return readMockFolderOverviewPrefs();
    },

    async setFolderOverviewPrefs(prefs) {
      writeMockFolderOverviewPrefs(prefs);
    },

    async getEditorPrefs() {
      return readMockEditorPrefs();
    },

    async setEditorPrefs(prefs) {
      return writeMockEditorPrefs(prefs);
    },

    async readNotePreview(path) {
      if (!/\.(?:md|markdown)$/i.test(path)) return null;
      const content = files.get(path);
      if (content === undefined) return null;
      if (new TextEncoder().encode(content).length > 256 * 1024) return null;
      return content.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
    },

    async writeCrashDraft(params) {
      drafts.set(params.path, { ...params, updatedAt: Date.now() });
    },

    async listCrashDrafts() {
      return Array.from(drafts.values());
    },

    async clearCrashDraft(path) {
      drafts.delete(path);
    },

    async saveSession(snapshot) {
      // Deep clone so callers can't mutate the stored multi-root snapshot.
      mockSession = JSON.parse(JSON.stringify(snapshot)) as SessionSnapshot;
    },

    async loadSession() {
      return mockSession
        ? (JSON.parse(JSON.stringify(mockSession)) as SessionSnapshot)
        : null;
    },

    async openNewWindow() {
      window.open(window.location.href, "_blank");
    },

    async getAppearanceSettings() {
      try {
        const raw = localStorage.getItem(APPEARANCE_MIRROR_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
        const record = parsed as Record<string, unknown>;
        const colorOk =
          record.colorScheme === "light" ||
          record.colorScheme === "dark" ||
          record.colorScheme === "system";
        const presetOk =
          typeof record.preset === "string" && isValidThemeId(record.preset);
        if (!colorOk || !presetOk) return null;
        return normalizeAppearance(record);
      } catch {
        return null;
      }
    },

    async setAppearanceSettings(settings) {
      const normalized = normalizeAppearance(settings);
      try {
        localStorage.setItem(
          APPEARANCE_MIRROR_KEY,
          JSON.stringify({ v: 1, ...normalized }),
        );
        const resolved = resolveColorScheme(
          normalized.colorScheme,
          getSystemPrefersDark(),
        );
        localStorage.setItem(
          LEGACY_THEME_KEY,
          legacyThemeFromAppearance(normalized, resolved),
        );
      } catch {
        // localStorage may be unavailable; preview still works in-memory.
      }
      return normalized;
    },

    async listCustomThemes() {
      return { themes: [], ignored: [] };
    },

    async readCustomTheme() {
      throw new Error("仅在桌面版可用");
    },

    async saveCustomTheme() {
      throw new Error("仅在桌面版可用");
    },

    async importThemeCss() {
      throw new Error("仅在桌面版可用");
    },

    async pickThemeCssFile() {
      throw new Error("仅在桌面版可用");
    },

    async deleteCustomTheme() {
      throw new Error("仅在桌面版可用");
    },

    async openThemesDir() {
      throw new Error("仅在桌面版可用");
    },

    async onThemeChanged() {
      return () => {};
    },

    async getKeybindingsOverrides() {
      try {
        const raw = localStorage.getItem(KEYBINDINGS_MIRROR_KEY);
        if (!raw) return null;
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw) as unknown;
        } catch (error) {
          console.warn("[keybindings] ignoring malformed browser-preview mirror", error);
          return null;
        }
        return { v: 1, overrides: sanitizeOverrides(parsed) };
      } catch {
        return null;
      }
    },

    async setKeybindingsOverrides(settings) {
      const overrides = sanitizeOverrides(settings);
      const canonical = serializeOverrides(overrides);
      try {
        localStorage.setItem(KEYBINDINGS_MIRROR_KEY, canonical);
      } catch {
        throw new Error("快捷键保存失败");
      }
      return JSON.parse(canonical) as KeybindingSettings;
    },

    async onKeybindingsChanged() {
      return () => {};
    },

    async getQuickNoteSettings() {
      try {
        const raw = localStorage.getItem(QUICK_NOTE_MIRROR_KEY);
        if (!raw) return defaultQuickNotePreviewSettings();
        const parsed = JSON.parse(raw) as unknown;
        return normalizeQuickNotePreviewSettings(parsed);
      } catch {
        return defaultQuickNotePreviewSettings();
      }
    },

    async setQuickNoteSettings(settings) {
      const normalized = normalizeQuickNotePreviewSettings(settings);
      try {
        localStorage.setItem(QUICK_NOTE_MIRROR_KEY, JSON.stringify(normalized));
      } catch {
        // localStorage may be unavailable; preview still works in-memory.
      }
      return normalized;
    },

    async getQuickNoteRuntimeStatus() {
      return { hotkeyActive: false, lastError: null };
    },

    async pickQuickNoteFolder() {
      throw new Error(QUICK_NOTE_PREVIEW_ERROR);
    },

    async useOpenFolderQuickNotes(_folderPath) {
      throw new Error(QUICK_NOTE_PREVIEW_ERROR);
    },

    async saveQuickNote(_title, _body) {
      throw new Error(QUICK_NOTE_PREVIEW_ERROR);
    },

    async getQuickNoteDraft() {
      try {
        const raw = localStorage.getItem(QUICK_NOTE_DRAFT_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return null;
        }
        const record = parsed as Record<string, unknown>;
        if (record.v !== undefined && record.v !== 1) return null;
        if (typeof record.title !== "string" || typeof record.body !== "string") {
          return null;
        }
        return {
          v: 1,
          title: record.title,
          body: record.body,
          updatedAt:
            typeof record.updatedAt === "number" && Number.isFinite(record.updatedAt)
              ? record.updatedAt
              : Date.now(),
        };
      } catch {
        return null;
      }
    },

    async saveQuickNoteDraft(title, body) {
      const draft: QuickNoteDraft = {
        v: 1,
        title,
        body,
        updatedAt: Date.now(),
      };
      try {
        localStorage.setItem(QUICK_NOTE_DRAFT_KEY, JSON.stringify(draft));
      } catch {
        // localStorage may be unavailable; preview still works in-memory.
      }
    },

    async clearQuickNoteDraft() {
      try {
        localStorage.removeItem(QUICK_NOTE_DRAFT_KEY);
      } catch {
        // ignore unavailable storage
      }
    },

    async showQuickNoteWindow() {
      throw new Error(QUICK_NOTE_PREVIEW_ERROR);
    },

    async hideQuickNoteWindow() {
      throw new Error(QUICK_NOTE_PREVIEW_ERROR);
    },

    async beginQuickNoteDrag() {
      throw new Error(QUICK_NOTE_PREVIEW_ERROR);
    },

    async onQuickNoteSettingsChanged() {
      return () => {};
    },

    async onQuickNoteRuntimeStatusChanged() {
      return () => {};
    },

    async onQuickNoteSaved() {
      return () => {};
    },

    async onQuickNoteShow() {
      return () => {};
    },

    async getOpenPresentation() {
      try {
        const raw = localStorage.getItem(OPEN_PRESENTATION_PREVIEW_KEY);
        return isOpenPresentationValue(raw) ? raw : "otherScreen";
      } catch {
        return "otherScreen";
      }
    },

    async setOpenPresentation(value) {
      if (!isOpenPresentationValue(value)) {
        throw new Error("无效的窗口打开方式");
      }
      try {
        localStorage.setItem(OPEN_PRESENTATION_PREVIEW_KEY, value);
      } catch {
        // localStorage may be unavailable; preview still returns the value.
      }
      return value;
    },

    async listenOpenPresentation() {
      return () => {};
    },

    async getTraySettings() {
      try {
        const raw = localStorage.getItem(TRAY_SETTINGS_PREVIEW_KEY);
        const parsed = parseTraySettingsPreview(raw);
        return { ...parsed, trayAvailable: false };
      } catch {
        const fallback = defaultTraySettings();
        return { ...fallback, trayAvailable: false };
      }
    },

    async setTraySettings(patch) {
      if (!isTraySettingsPatch(patch)) {
        throw new Error("设置无效");
      }
      let current = parseTraySettingsPreview(null);
      try {
        current = parseTraySettingsPreview(
          localStorage.getItem(TRAY_SETTINGS_PREVIEW_KEY),
        );
      } catch {
        current = parseTraySettingsPreview(null);
      }
      const merged = {
        enabled: patch.enabled ?? current.enabled,
        firstHintShown: patch.firstHintShown ?? current.firstHintShown,
      };
      try {
        localStorage.setItem(
          TRAY_SETTINGS_PREVIEW_KEY,
          serializeTraySettingsPreview(merged),
        );
      } catch {
        // localStorage may be unavailable; preview still returns the merged value.
      }
      return { ...merged, trayAvailable: false };
    },

    async hideWindowToTray() {},

    async takePendingCloseAction() {
      return null;
    },

    async closeFlowReady() {},

    async quitApp() {},

    async beginQuit() {},

    async confirmQuit() {},

    async finishCloseQuit() {},

    async cancelQuit() {},

    async listenTraySettingsChanged() {
      return () => {};
    },

    async listenTrayNewDocument() {
      return () => {};
    },

    async listenQuitRequested() {
      return () => {};
    },

    async listenQuitCancelled() {
      return () => {};
    },
  };
}

const isMockAssetDir = (name: string): boolean => {
  const lower = name.toLowerCase();
  return lower === "assets" || (lower.endsWith(".assets") && lower.length > ".assets".length);
};

const mockAssetDirFor = (placement?: "beside" | "assets"): string => {
  return placement === "assets" ? "assets" : "doc.assets";
};

export const ipc: NotevaIpcClient = isTauriRuntime()
  ? tauriClient
  : createBrowserPreviewClient();
