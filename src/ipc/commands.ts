import type {
  CrashDraftRecord,
  FileEncoding,
  FileEol,
  ReadDocumentPayload,
  SavedImageAsset,
  SearchMatch,
  WriteDocumentPayload,
} from "../types/document";
import type {
  AuthorizedPath,
  FileNode,
  RecentFile,
} from "../types/workspace";

export interface FsChangedPayload {
  workspaceId: string;
  rootPath: string;
  relPaths: string[];
  kind: string;
}

export interface NotevaIpcClient {
  readonly isDesktopRuntime: boolean;

  // Editor-first file access (no workspace required)
  pickOpenFile(): Promise<AuthorizedPath | null>;
  pickOpenFolder(): Promise<AuthorizedPath | null>;
  pickSaveLocation(defaultName: string): Promise<AuthorizedPath | null>;
  authorizePath(path: string): Promise<AuthorizedPath>;
  /** Files/folders passed when the app was launched ("Open with Noteva"). */
  takePendingOpenPaths(): Promise<string[]>;
  readDocument(path: string): Promise<ReadDocumentPayload>;
  saveDocument(params: {
    path: string;
    content: string;
    eol: FileEol;
    encoding: FileEncoding;
    expectedDiskSha256?: string;
  }): Promise<WriteDocumentPayload>;
  scanFolder(rootPath: string): Promise<FileNode[]>;
  searchFolder(rootPath: string, query: string): Promise<SearchMatch[]>;
  listRecentFiles(): Promise<RecentFile[]>;
  removeRecentFile(path: string): Promise<void>;
  openExternal(url: string): Promise<void>;
  renamePath(oldPath: string, newPath: string): Promise<string>;
  trashPath(path: string): Promise<void>;
  saveImageAssetForPath(params: {
    docPath: string;
    originalName: string;
    base64Data: string;
  }): Promise<SavedImageAsset>;

  // Crash drafts (keyed by absolute path)
  writeCrashDraft(params: {
    path: string;
    content: string;
    baseDiskSha256: string;
  }): Promise<void>;
  listCrashDrafts(): Promise<CrashDraftRecord[]>;
  clearCrashDraft(path: string): Promise<void>;

  // Folder watching (only when a folder is open)
  subscribeFsChanged(
    handler: (event: FsChangedPayload) => void,
  ): Promise<() => void>;
  openNewWindow(): Promise<void>;
}