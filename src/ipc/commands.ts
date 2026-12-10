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
  DeviceFlowStart,
  GithubRepoSummary,
  SyncBinding,
  SyncExecutionReport,
  SyncPreviewReport,
} from "../types/sync";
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

  // Optional per-folder GitHub private repo sync (folder must be open)
  ensureFolderWorkspace(rootPath: string): Promise<{ id: string }>;
  getSyncBinding(workspaceId: string): Promise<SyncBinding | null>;
  checkLocalGitRepo(workspaceId: string): Promise<boolean>;
  githubStartDeviceFlow(clientId: string): Promise<DeviceFlowStart>;
  githubPollDeviceFlow(
    clientId: string,
    deviceCode: string,
  ): Promise<string | null>;
  githubConnectWithPat(
    token: string,
  ): Promise<{ login: string; repos: GithubRepoSummary[] }>;
  githubListRepos(accountLogin: string): Promise<GithubRepoSummary[]>;
  previewGithubSync(
    workspaceId: string,
    ignoreRules: string[],
  ): Promise<SyncPreviewReport>;
  bindGithubSync(params: {
    workspaceId: string;
    accountLogin: string;
    repoOwner: string;
    repoName: string;
    repoId: number;
    branch: string;
    subPath: string;
    autoSyncEnabled: boolean;
    ignoreRules: string[];
  }): Promise<SyncBinding>;
  disconnectGithubSync(
    workspaceId: string,
    revokeCredentials?: boolean,
  ): Promise<void>;
  runGithubSync(workspaceId: string): Promise<SyncExecutionReport>;

  // Folder watching (only when a folder is open)
  subscribeFsChanged(
    handler: (event: FsChangedPayload) => void,
  ): Promise<() => void>;
  openNewWindow(): Promise<void>;
}