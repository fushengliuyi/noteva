import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  isBlockedSensitivePath,
  scanTextForSecrets,
} from "../core/secretScanner";
import { extensionOf } from "../core/fileKind";
import { makeConflictCopyPath, threeWayMerge } from "../core/threeWayMerge";
import type {
  CrashDraftRecord,
  ReadDocumentPayload,
  SavedImageAsset,
  SearchMatch,
  WriteDocumentPayload,
} from "../types/document";
import type {
  DeviceFlowStart,
  GithubRepoSummary,
  SecretFinding,
  SyncBinding,
  SyncConflictCopy,
  SyncExecutionReport,
  SyncPreviewReport,
} from "../types/sync";
import type {
  AuthorizedPath,
  FileNode,
  RecentFile,
} from "../types/workspace";
import type { FsChangedPayload, NotevaIpcClient } from "./commands";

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

  async pickOpenFile() {
    const selected = await openDialog({
      multiple: false,
      directory: false,
      title: "打开文件",
    });
    if (typeof selected !== "string") return null;
    return invoke<AuthorizedPath>("authorize_path", { path: selected });
  },

  async pickOpenFolder() {
    const selected = await openDialog({
      directory: true,
      multiple: false,
      title: "打开文件夹",
    });
    if (typeof selected !== "string") return null;
    return invoke<AuthorizedPath>("authorize_path", { path: selected });
  },

  async pickSaveLocation(defaultName) {
    const selected = await saveDialog({
      title: "保存文件",
      defaultPath: defaultName,
    });
    if (typeof selected !== "string") return null;
    return invoke<AuthorizedPath>("authorize_path", { path: selected });
  },

  authorizePath(path) {
    return invoke<AuthorizedPath>("authorize_path", { path });
  },

  takePendingOpenPaths() {
    return invoke<string[]>("take_pending_open_paths");
  },

  readDocument(path) {
    return invoke<ReadDocumentPayload>("read_path_document", { path });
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

  renamePath(oldPath, newPath) {
    return invoke<string>("rename_path", { oldPath, newPath });
  },

  trashPath(path) {
    return invoke<void>("trash_path", { path });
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

  async ensureFolderWorkspace(rootPath) {
    const ws = await invoke<{ id: string }>("open_workspace", {
      rootPath,
      workspaceId: null,
    });
    return { id: ws.id };
  },

  getSyncBinding(workspaceId) {
    return invoke<SyncBinding | null>("get_sync_binding", { workspaceId });
  },

  checkLocalGitRepo(workspaceId) {
    return invoke<boolean>("check_local_git_repo", { workspaceId });
  },

  githubStartDeviceFlow(clientId) {
    return invoke<DeviceFlowStart>("github_start_device_flow", { clientId });
  },

  githubPollDeviceFlow(clientId, deviceCode) {
    return invoke<string | null>("github_poll_device_flow", {
      clientId,
      deviceCode,
    });
  },

  async githubConnectWithPat(token) {
    const [login, repos] = await invoke<[string, GithubRepoSummary[]]>(
      "github_connect_with_pat",
      { token },
    );
    return { login, repos };
  },

  githubListRepos(accountLogin) {
    return invoke<GithubRepoSummary[]>("github_list_repos", { accountLogin });
  },

  previewGithubSync(workspaceId, ignoreRules) {
    return invoke<SyncPreviewReport>("preview_github_sync", {
      workspaceId,
      ignoreRules,
    });
  },

  bindGithubSync(params) {
    return invoke<SyncBinding>("bind_github_sync", params);
  },

  disconnectGithubSync(workspaceId, revokeCredentials = false) {
    return invoke<void>("disconnect_github_sync", {
      workspaceId,
      revokeCredentials,
    });
  },

  runGithubSync(workspaceId) {
    return invoke<SyncExecutionReport>("run_github_sync", { workspaceId });
  },

  async subscribeFsChanged(handler) {
    return listen<FsChangedPayload>("workspace:fs-changed", (ev) =>
      handler(ev.payload),
    );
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

  const recents: RecentFile[] = [];
    const drafts = new Map<string, CrashDraftRecord>();
  const bindings = new Map<string, SyncBinding>();
  const remote = new Map<string, Record<string, string>>();
  const base = new Map<string, Record<string, string>>();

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
              children: [],
            };
            dirs.set(prefix, dir);
            children.push(dir);
          }
          children = dir.children!;
        }
      });
    }
    const sort = (nodes: FileNode[]) => {
      nodes.sort((a, b) =>
        a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.name.localeCompare(b.name),
      );
      nodes.forEach((n) => n.children && sort(n.children));
    };
    sort(out);
    return out;
  };

  return {
    isDesktopRuntime: false,

    async pickOpenFile() {
      return remember(`${DEMO_FOLDER}/欢迎使用.md`);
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
      };
    },

    async saveDocument({ path, content }) {
      files.set(path, content);
      drafts.delete(path);
      remember(path);
      return {
        sha256: simpleHash(content),
        sizeBytes: new TextEncoder().encode(content).length,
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
      const content = files.get(oldPath);
      if (content === undefined) throw new Error("文件不存在");
      files.delete(oldPath);
      files.set(newPath, content);
      const idx = recents.findIndex((r) => r.path === oldPath);
      if (idx >= 0) recents.splice(idx, 1);
      remember(newPath);
      return newPath;
    },

    async trashPath(path) {
      files.delete(path);
      const idx = recents.findIndex((r) => r.path === path);
      if (idx >= 0) recents.splice(idx, 1);
    },

    async saveImageAssetForPath({ originalName, base64Data }) {
      const ext = originalName.split(".").pop()?.toLowerCase() || "png";
      const mime =
        ext === "jpg" || ext === "jpeg" ? "image/jpeg" : `image/${ext}`;
      const url = `data:${mime};base64,${base64Data}`;
      return {
        relPath: `assets/${Date.now()}.${ext}`,
        markdownPath: url,
        absolutePath: url,
      };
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

    async ensureFolderWorkspace(rootPath) {
      return { id: `folder:${rootPath}` };
    },

    async getSyncBinding(workspaceId) {
      return bindings.get(workspaceId) ?? null;
    },

    async checkLocalGitRepo() {
      return false;
    },

    async githubStartDeviceFlow() {
      return {
        deviceCode: "preview-device-code",
        userCode: "NTVA-8421",
        verificationUri: "https://github.com/login/device",
        expiresIn: 900,
        interval: 5,
      };
    },

    async githubPollDeviceFlow() {
      return "demo-user";
    },

    async githubConnectWithPat(token) {
      if (!token.trim()) throw new Error("请输入有效的 Fine-grained PAT");
      return {
        login: "demo-user",
        repos: [
          {
            id: 10001,
            owner: "demo-user",
            name: "noteva-private-vault",
            fullName: "demo-user/noteva-private-vault",
            private: true,
            defaultBranch: "main",
          },
        ],
      };
    },

    async githubListRepos() {
      return (await this.githubConnectWithPat("preview")).repos;
    },

    async previewGithubSync(workspaceId, ignoreRules) {
      const root = workspaceId.replace(/^folder:/, "");
      const includedFiles: string[] = [];
      const excludedFiles: string[] = [];
      const secretFindings: SecretFinding[] = [];
      let totalBytes = 0;
      for (const [path, content] of files) {
        if (!path.startsWith(`${root}/`)) continue;
        const relPath = path.slice(root.length + 1);
        const ignored = ignoreRules.some(
          (r) => r.trim() && relPath.includes(r.trim()),
        );
        if (ignored || isBlockedSensitivePath(relPath)) {
          excludedFiles.push(relPath);
          continue;
        }
        includedFiles.push(relPath);
        totalBytes += new TextEncoder().encode(content).length;
        secretFindings.push(...scanTextForSecrets(relPath, content));
      }
      return {
        workspaceId,
        hasLocalGitDir: false,
        includedFiles: includedFiles.sort(),
        totalBytes,
        excludedFiles,
        secretFindings,
      };
    },

    async bindGithubSync(params) {
      const record: SyncBinding = {
        workspaceId: params.workspaceId,
        provider: "github",
        accountLogin: params.accountLogin,
        repoOwner: params.repoOwner,
        repoName: params.repoName,
        repoId: params.repoId,
        branch: params.branch,
        subPath: params.subPath,
        lastCommitSha: null,
        autoSyncEnabled: params.autoSyncEnabled,
        ignoreRulesJson: JSON.stringify(params.ignoreRules),
        lastSyncedAt: null,
      };
      bindings.set(params.workspaceId, record);
      return record;
    },

    async disconnectGithubSync(workspaceId) {
      bindings.delete(workspaceId);
    },

    async runGithubSync(workspaceId) {
      const binding = bindings.get(workspaceId);
      if (!binding) throw new Error("尚未绑定私有仓库");
      const root = workspaceId.replace(/^folder:/, "");
      const preview = await this.previewGithubSync(
        workspaceId,
        JSON.parse(binding.ignoreRulesJson || "[]"),
      );
      if (preview.secretFindings.length > 0) {
        const first = preview.secretFindings[0];
        throw new Error(
          `检测到疑似敏感凭证（${first.relPath} 第 ${first.line} 行：${first.rule}），已中止上传。`,
        );
      }
      const localMap: Record<string, string> = {};
      for (const [path, content] of files) {
        if (path.startsWith(`${root}/`)) {
          localMap[path.slice(root.length + 1)] = content;
        }
      }
      const remoteMap = remote.get(workspaceId) ?? {};
      const baseMap = base.get(workspaceId) ?? {};
      const conflicts: SyncConflictCopy[] = [];
      let pushed = 0;
      let pulled = 0;
      let merged = 0;
      const allPaths = new Set([
        ...Object.keys(localMap),
        ...Object.keys(remoteMap),
      ]);
      for (const relPath of allPaths) {
        if (!preview.includedFiles.includes(relPath) && !(relPath in remoteMap)) {
          continue;
        }
        const localContent = localMap[relPath];
        const remoteContent = remoteMap[relPath];
        const baseContent = baseMap[relPath] ?? "";
        if (localContent !== undefined && remoteContent === undefined) {
          remoteMap[relPath] = localContent;
          baseMap[relPath] = localContent;
          pushed++;
        } else if (localContent === undefined && remoteContent !== undefined) {
          files.set(`${root}/${relPath}`, remoteContent);
          baseMap[relPath] = remoteContent;
          pulled++;
        } else if (
          localContent !== undefined &&
          remoteContent !== undefined &&
          localContent !== remoteContent
        ) {
          const outcome = threeWayMerge(baseContent, localContent, remoteContent);
          if (outcome.status === "merged") {
            files.set(`${root}/${relPath}`, outcome.content);
            remoteMap[relPath] = outcome.content;
            baseMap[relPath] = outcome.content;
            merged++;
            pushed++;
          } else {
            const copyPath = makeConflictCopyPath(relPath);
            files.set(`${root}/${copyPath}`, remoteContent);
            conflicts.push({ relPath, conflictCopyPath: copyPath });
          }
        }
      }
      remote.set(workspaceId, remoteMap);
      base.set(workspaceId, baseMap);
      const syncedAt = Date.now();
      binding.lastCommitSha = `sim-${syncedAt.toString(16).slice(-7)}`;
      binding.lastSyncedAt = syncedAt;
      return {
        pushedCount: pushed,
        pulledCount: pulled,
        mergedCount: merged,
        deletedLocalCount: 0,
        conflicts,
        commitSha: binding.lastCommitSha,
        syncedAt,
      };
    },

    async subscribeFsChanged() {
      return () => {};
    },

    async openNewWindow() {
      window.open(window.location.href, "_blank");
    },
  };
}

export const ipc: NotevaIpcClient = isTauriRuntime()
  ? tauriClient
  : createBrowserPreviewClient();