import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { extensionOf } from "../core/fileKind";
import { EXPORT_SAME_FILE_CODE } from "../core/markdownExport";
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
  MarkdownExportLocation,
  MarkdownExportPayload,
  NotevaIpcClient,
  RestoreTrashPayload,
  SaveCommentInput,
  TrashEntry,
  TrashKind,
  TrashRetentionDays,
  TrashSettings,
} from "./commands";
import { docPathKey } from "../core/paths";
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
};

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

  const recents: RecentFile[] = [];
  const pinnedPaths: string[] = [];
  let mockSortPrefs: SidebarSortPrefs = defaultSidebarSortPrefs();
  const drafts = new Map<string, CrashDraftRecord>();
  // In-memory stand-in for file mtimes so the mock payloads stay complete.
  const mtimes = new Map<string, number>();
  const createdTimes = new Map<string, number>();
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
          let dir = dirs.get(prefix);
          if (!dir) {
            dir = {
              name: part,
              relPath: prefix,
              isDir: true,
              fileType: null,
              modifiedMs: 0,
              children: [],
            };
            dirs.set(prefix, dir);
            children.push(dir);
          }
          children = dir.children!;
        }
      });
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
      mockKnownDirs.add(normalizeMockPath(current));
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

  return {
    isDesktopRuntime: false,

    async pickOpenFile() {
      return remember(`${DEMO_FOLDER}/欢迎使用.md`);
    },

    async pickHtmlFile() {
      return remember(`${DEMO_FOLDER}/demo.html`);
    },

    async pickOpenFolder() {
      return { path: DEMO_FOLDER, isDir: true, name: "Notes" };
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
      if (files.has(path)) remember(path);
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
      return buildTree(rootPath);
    },

    async searchFolder(rootPath, query) {
      const needle = query.trim().toLowerCase();
      if (!needle) return [];
      const out: SearchMatch[] = [];
      for (const [path, content] of files) {
        if (!path.startsWith(`${rootPath}/`)) continue;
        const relPath = path.slice(rootPath.length + 1);
        const fileName = path.split("/").pop() ?? path;
        content.split("\n").forEach((line, idx) => {
          const col = line.toLowerCase().indexOf(needle);
          if (col >= 0 && out.length < 200) {
            out.push({
              rootPath,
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
      if (kind === "folder") throw new Error("浏览器预览不支持新建文件夹");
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
      mockSession = snapshot;
    },

    async loadSession() {
      return mockSession;
    },

    async openNewWindow() {
      window.open(window.location.href, "_blank");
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
