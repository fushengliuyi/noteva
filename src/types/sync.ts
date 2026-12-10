export type FileSyncStatus =
  | "synced"
  | "local_modified"
  | "conflict"
  | "excluded";

export interface SyncBinding {
  workspaceId: string;
  provider: "github";
  accountLogin: string;
  repoOwner: string;
  repoName: string;
  repoId: number;
  branch: string;
  subPath: string;
  lastCommitSha: string | null;
  lastTreeSha?: string | null;
  autoSyncEnabled: boolean;
  ignoreRulesJson: string;
  lastSyncedAt: number | null;
}

export interface DeviceFlowStart {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
}

export interface GithubRepoSummary {
  id: number;
  owner: string;
  name: string;
  fullName: string;
  private: boolean;
  defaultBranch: string;
}

export interface SecretFinding {
  relPath: string;
  rule: string;
  line: number;
}

export interface SyncPreviewReport {
  workspaceId: string;
  hasLocalGitDir: boolean;
  includedFiles: string[];
  totalBytes: number;
  excludedFiles: string[];
  secretFindings: SecretFinding[];
}

export interface SyncConflictCopy {
  relPath: string;
  conflictCopyPath: string;
}

export interface SyncExecutionReport {
  pushedCount: number;
  pulledCount: number;
  mergedCount: number;
  deletedLocalCount: number;
  conflicts: SyncConflictCopy[];
  commitSha: string | null;
  syncedAt: number;
}
