import { useEffect, useState } from "react";
import { diffLines } from "diff";
import {
  AlertTriangle,
  CheckCircle2,
  Cloud,
  CloudOff,
  Copy,
  KeyRound,
  Lock,
  RefreshCw,
  ShieldAlert,
  Unlink,
  X,
} from "lucide-react";
import { ipc } from "../ipc/bridge";
import type {
  DeviceFlowStart,
  GithubRepoSummary,
  SyncBinding,
  SyncConflictCopy,
  SyncExecutionReport,
  SyncPreviewReport,
} from "../types/sync";
import { joinFolderPath } from "../core/paths";

interface SyncDrawerProps {
  workspaceId: string;
  rootPath: string;
  onSyncCompleted: () => Promise<void>;
  onSyncModeChanged: (mode: "local_only" | "github_private") => void;
  onClose?: () => void;
}

export function SyncDrawer({
  workspaceId,
  rootPath,
  onSyncCompleted,
  onSyncModeChanged,
  onClose,
}: SyncDrawerProps) {
  const [binding, setBinding] = useState<SyncBinding | null>(null);
  const [authTab, setAuthTab] = useState<"device" | "pat">("pat");
  const [clientId, setClientId] = useState("");
  const [deviceFlow, setDeviceFlow] = useState<DeviceFlowStart | null>(null);
  const [patInput, setPatInput] = useState("");
  const [accountLogin, setAccountLogin] = useState<string | null>(null);
  const [repos, setRepos] = useState<GithubRepoSummary[]>([]);
  const [selectedRepoId, setSelectedRepoId] = useState<number | null>(null);
  const [subPath, setSubPath] = useState("");
  const [ignoreInput, setIgnoreInput] = useState(".env, *.secret");
  const [autoSync, setAutoSync] = useState(false);
  const [publicRepoConfirmed, setPublicRepoConfirmed] = useState(false);
  const [gitCoexistConfirmed, setGitCoexistConfirmed] = useState(false);

  const [preview, setPreview] = useState<SyncPreviewReport | null>(null);
  const [lastReport, setLastReport] = useState<SyncExecutionReport | null>(null);
  const [activeConflict, setActiveConflict] = useState<{
    item: SyncConflictCopy;
    localText: string;
    remoteText: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setError(null);
    setLastReport(null);
    setPreview(null);
    void (async () => {
      const existing = await ipc.getSyncBinding(workspaceId);
      setBinding(existing);
    })();
  }, [workspaceId]);

  const selectedRepo = repos.find((r) => r.id === selectedRepoId) ?? null;

  const parseIgnores = () =>
    ignoreInput
      .split(/[,\n]/)
      .map((s) => s.trim())
      .filter(Boolean);

  const handleStartDeviceFlow = async () => {
    setError(null);
    if (ipc.isDesktopRuntime && !clientId.trim()) {
      setError("请填写你的 GitHub App Client ID，或切换到单仓库 PAT 授权。");
      return;
    }
    setBusy(true);
    try {
      const flow = await ipc.githubStartDeviceFlow(clientId.trim() || "noteva-demo");
      setDeviceFlow(flow);
    } catch (e) {
      setError(String((e as Error)?.message ?? e));
    } finally {
      setBusy(false);
    }
  };

  const handlePollDeviceFlow = async () => {
    if (!deviceFlow) return;
    setError(null);
    setBusy(true);
    try {
      const login = await ipc.githubPollDeviceFlow(
        clientId.trim() || "noteva-demo",
        deviceFlow.deviceCode,
      );
      if (!login) {
        setError("尚未完成浏览器授权，请在 GitHub 页面确认后再点击检测。");
        return;
      }
      setAccountLogin(login);
      const repoList = await ipc.githubListRepos(login);
      setRepos(repoList);
      const firstPrivate = repoList.find((r) => r.private) ?? repoList[0];
      setSelectedRepoId(firstPrivate?.id ?? null);
      const dryRun = await ipc.previewGithubSync(workspaceId, parseIgnores());
      setPreview(dryRun);
    } catch (e) {
      setError(String((e as Error)?.message ?? e));
    } finally {
      setBusy(false);
    }
  };

  const handleConnectPat = async () => {
    setError(null);
    setBusy(true);
    try {
      const res = await ipc.githubConnectWithPat(patInput.trim());
      setPatInput("");
      setAccountLogin(res.login);
      setRepos(res.repos);
      const firstPrivate = res.repos.find((r) => r.private) ?? res.repos[0];
      setSelectedRepoId(firstPrivate?.id ?? null);
      const dryRun = await ipc.previewGithubSync(workspaceId, parseIgnores());
      setPreview(dryRun);
    } catch (e) {
      setError(String((e as Error)?.message ?? e));
    } finally {
      setBusy(false);
    }
  };

  const handleRefreshPreview = async () => {
    setError(null);
    const dryRun = await ipc.previewGithubSync(workspaceId, parseIgnores());
    setPreview(dryRun);
  };

  const handleConfirmBind = async () => {
    if (!accountLogin || !selectedRepo || !preview) return;
    if (!selectedRepo.private && !publicRepoConfirmed) {
      setError("所选仓库为公开仓库（Public），请先勾选公开风险二次确认。");
      return;
    }
    if (preview.hasLocalGitDir && !gitCoexistConfirmed) {
      setError("该目录已存在 .git 仓库，请先勾选确认独立同步以避免工作流冲突。");
      return;
    }
    if (preview.secretFindings.length > 0) {
      setError("预检发现疑似敏感凭证，请先清理或加入忽略规则后再绑定同步。");
      return;
    }

    setBusy(true);
    setError(null);
    try {
      const saved = await ipc.bindGithubSync({
        workspaceId,
        accountLogin,
        repoOwner: selectedRepo.owner,
        repoName: selectedRepo.name,
        repoId: selectedRepo.id,
        branch: selectedRepo.defaultBranch || "main",
        subPath: subPath.trim(),
        autoSyncEnabled: autoSync,
        ignoreRules: parseIgnores(),
      });
      setBinding(saved);
      onSyncModeChanged("github_private");
    } catch (e) {
      setError(String((e as Error)?.message ?? e));
    } finally {
      setBusy(false);
    }
  };

  const handleRunSync = async () => {
    setBusy(true);
    setError(null);
    try {
      const report = await ipc.runGithubSync(workspaceId);
      setLastReport(report);
      const refreshed = await ipc.getSyncBinding(workspaceId);
      setBinding(refreshed);
      await onSyncCompleted();
    } catch (e) {
      setError(String((e as Error)?.message ?? e));
    } finally {
      setBusy(false);
    }
  };

  const handleDisconnect = async () => {
    setBusy(true);
    setError(null);
    try {
      await ipc.disconnectGithubSync(workspaceId, false);
      setBinding(null);
      setLastReport(null);
      setPreview(null);
      onSyncModeChanged("local_only");
    } finally {
      setBusy(false);
    }
  };

  const openConflictResolver = async (item: SyncConflictCopy) => {
    const [localDoc, remoteDoc] = await Promise.all([
      ipc.readDocument(joinFolderPath(rootPath, item.relPath)),
      ipc.readDocument(joinFolderPath(rootPath, item.conflictCopyPath)),
    ]);
    setActiveConflict({
      item,
      localText: localDoc.content,
      remoteText: remoteDoc.content,
    });
  };

  const resolveConflictChoice = async (choice: "local" | "remote") => {
    if (!activeConflict) return;
    setBusy(true);
    try {
      if (choice === "remote") {
        await ipc.saveDocument({
          path: joinFolderPath(rootPath, activeConflict.item.relPath),
          content: activeConflict.remoteText,
          eol: "lf",
          encoding: "utf-8",
        });
      }
      await ipc.trashPath(
        joinFolderPath(rootPath, activeConflict.item.conflictCopyPath),
      );
      setLastReport((prev) =>
        prev
          ? {
              ...prev,
              conflicts: prev.conflicts.filter(
                (c) => c.conflictCopyPath !== activeConflict.item.conflictCopyPath,
              ),
            }
          : prev,
      );
      setActiveConflict(null);
      await onSyncCompleted();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="right-panel-body">
      <div className="right-panel-header">
        <div className="right-panel-title">
          <Cloud size={14} />
          <span>GitHub 私有仓库同步</span>
        </div>
        {onClose && (
          <button
            type="button"
            className="icon-btn tiny"
            onClick={onClose}
            title="收起面板"
          >
            <X size={14} />
          </button>
        )}
      </div>

      <div className="right-panel-scroll">
        {rootPath && (
          <div className="sync-scope-hint" title={rootPath}>
            <span>同步范围（主目录）：</span>
            <code>{rootPath}</code>
          </div>
        )}

        {error && (
          <div className="sync-alert danger">
            <AlertTriangle size={14} />
            <span>{error}</span>
          </div>
        )}

      {binding ? (
        <div className="sync-bound-panel">
          <div className="sync-status-card">
            <div className="sync-repo-title">
              <Lock size={14} />
              <span>
                {binding.repoOwner}/{binding.repoName}
              </span>
            </div>
            <div className="sync-meta-row">
              <span>分支：{binding.branch}</span>
              <span>账号：{binding.accountLogin}</span>
            </div>
            <div className="sync-meta-row">
              <span>
                上次同步：
                {binding.lastSyncedAt
                  ? new Date(binding.lastSyncedAt).toLocaleTimeString()
                  : "尚未执行首次同步"}
              </span>
            </div>
            {binding.lastCommitSha && (
              <div className="sync-meta-row">
                <span>Commit：{binding.lastCommitSha.slice(0, 8)}</span>
              </div>
            )}
          </div>

          <button
            type="button"
            className="primary-btn full"
            disabled={busy}
            onClick={() => void handleRunSync()}
          >
            <RefreshCw size={14} className={busy ? "spin" : ""} />
            <span>{busy ? "正在增量原子同步..." : "立即同步到私有仓库"}</span>
          </button>

          {lastReport && (
            <div className="sync-report-card">
              <div className="sync-report-head">
                <CheckCircle2 size={14} />
                <span>同步完成</span>
              </div>
              <div className="sync-report-stats">
                <span>上传 {lastReport.pushedCount}</span>
                <span>拉取 {lastReport.pulledCount}</span>
                <span>自动合并 {lastReport.mergedCount}</span>
                <span>冲突 {lastReport.conflicts.length}</span>
              </div>
              {lastReport.conflicts.map((item) => (
                <div key={item.conflictCopyPath} className="conflict-row">
                  <span>{item.relPath}</span>
                  <button
                    type="button"
                    onClick={() => void openConflictResolver(item)}
                  >
                    解决冲突
                  </button>
                </div>
              ))}
            </div>
          )}

          <button
            type="button"
            className="danger-outline-btn full"
            disabled={busy}
            onClick={() => void handleDisconnect()}
          >
            <Unlink size={14} />
            <span>断开此目录同步（保留全部本地文件）</span>
          </button>
        </div>
      ) : (
        <div className="sync-setup-panel">
          <div className="sync-privacy-note">
            <CloudOff size={15} />
            <div>
              <strong>当前目录处于完全本地模式</strong>
              <p>
                默认零联网。仅当你主动完成授权并确认下方文件预检清单后，才会通过
                GitHub Git Data API 同步至你指定的单个私有仓库（不注入 .git 目录）。
              </p>
            </div>
          </div>

          {!accountLogin ? (
            <>
              <div className="sync-auth-tabs">
                <button
                  type="button"
                  className={authTab === "pat" ? "active" : ""}
                  onClick={() => setAuthTab("pat")}
                >
                  <KeyRound size={13} /> 单仓库 PAT
                </button>
                <button
                  type="button"
                  className={authTab === "device" ? "active" : ""}
                  onClick={() => setAuthTab("device")}
                >
                  <Cloud size={13} /> Device Flow 授权
                </button>
              </div>

              {authTab === "pat" ? (
                <div className="sync-form">
                  <label>Fine-grained PAT（仅授予目标私库 Contents 读写）</label>
                  <input
                    type="password"
                    placeholder="github_pat_...（浏览器预览可输任意测试串）"
                    value={patInput}
                    onChange={(e) => setPatInput(e.target.value)}
                  />
                  <button
                    type="button"
                    className="primary-btn full"
                    disabled={busy}
                    onClick={() => void handleConnectPat()}
                  >
                    校验并存入系统密钥链
                  </button>
                </div>
              ) : (
                <div className="sync-form">
                  <label>GitHub App Client ID</label>
                  <input
                    type="text"
                    placeholder="Iv1.xxxxxxxx（预览模式可直接点击获取）"
                    value={clientId}
                    onChange={(e) => setClientId(e.target.value)}
                  />
                  {!deviceFlow ? (
                    <button
                      type="button"
                      className="primary-btn full"
                      disabled={busy}
                      onClick={() => void handleStartDeviceFlow()}
                    >
                      获取 8 位快捷授权码
                    </button>
                  ) : (
                    <div className="device-code-box">
                      <div className="device-code-value">
                        <span>{deviceFlow.userCode}</span>
                        <button
                          type="button"
                          onClick={() =>
                            void navigator.clipboard.writeText(deviceFlow.userCode)
                          }
                          title="复制授权码"
                        >
                          <Copy size={13} />
                        </button>
                      </div>
                      <p>
                        请打开 <code>{deviceFlow.verificationUri}</code> 粘贴授权码后点击下方确认。
                      </p>
                      <button
                        type="button"
                        className="primary-btn full"
                        disabled={busy}
                        onClick={() => void handlePollDeviceFlow()}
                      >
                        我已在浏览器完成授权
                      </button>
                    </div>
                  )}
                </div>
              )}
            </>
          ) : (
            <div className="sync-form">
              <div className="sync-account-badge">已授权账号：{accountLogin}</div>

              <label>选择目标仓库（强烈建议私有仓库）</label>
              <select
                value={selectedRepoId ?? ""}
                onChange={(e) => {
                  setSelectedRepoId(Number(e.target.value));
                  setPublicRepoConfirmed(false);
                }}
              >
                {repos.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.fullName} {r.private ? "[Private]" : "[PUBLIC 公开!]"}
                  </option>
                ))}
              </select>

              {selectedRepo && !selectedRepo.private && (
                <label className="checkbox-warning">
                  <input
                    type="checkbox"
                    checked={publicRepoConfirmed}
                    onChange={(e) => setPublicRepoConfirmed(e.target.checked)}
                  />
                  <span>警告：该仓库为公开仓库！我明确知晓文档将公开可见</span>
                </label>
              )}

              <label>仓库内子目录（可选，留空同步到根目录）</label>
              <input
                type="text"
                placeholder="例如 notes/work"
                value={subPath}
                onChange={(e) => setSubPath(e.target.value)}
              />

              <label>额外忽略规则（逗号分隔）</label>
              <div className="inline-input-row">
                <input
                  type="text"
                  value={ignoreInput}
                  onChange={(e) => setIgnoreInput(e.target.value)}
                />
                <button type="button" onClick={() => void handleRefreshPreview()}>
                  刷新预检
                </button>
              </div>

              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={autoSync}
                  onChange={(e) => setAutoSync(e.target.checked)}
                />
                <span>开启温和自动同步（默认仅手动触发）</span>
              </label>

              {preview && (
                <div className="sync-preview-card">
                  <div className="sync-preview-title">
                    首次同步透明预检（{preview.includedFiles.length} 个文件，
                    {(preview.totalBytes / 1024).toFixed(1)} KB）
                  </div>

                  {preview.hasLocalGitDir && (
                    <label className="checkbox-warning">
                      <input
                        type="checkbox"
                        checked={gitCoexistConfirmed}
                        onChange={(e) => setGitCoexistConfirmed(e.target.checked)}
                      />
                      <span>
                        检测到目录已存在 .git，我确认仅作独立私库镜像同步
                      </span>
                    </label>
                  )}

                  {preview.secretFindings.length > 0 && (
                    <div className="sync-alert danger">
                      <ShieldAlert size={14} />
                      <span>
                        拦截到 {preview.secretFindings.length} 处疑似敏感凭证（如{" "}
                        {preview.secretFindings[0].relPath} L
                        {preview.secretFindings[0].line}），已禁止上传。
                      </span>
                    </div>
                  )}

                  <ul className="preview-file-list">
                    {preview.includedFiles.slice(0, 8).map((f) => (
                      <li key={f}>{f}</li>
                    ))}
                    {preview.includedFiles.length > 8 && (
                      <li>... 其余 {preview.includedFiles.length - 8} 个文件</li>
                    )}
                  </ul>
                </div>
              )}

              <button
                type="button"
                className="primary-btn full"
                disabled={busy || !selectedRepo}
                onClick={() => void handleConfirmBind()}
              >
                确认预检并绑定同步
              </button>
            </div>
          )}
        </div>
      )}
      </div>

      {activeConflict && (
        <div
          className="modal-backdrop"
          onClick={() => setActiveConflict(null)}
        >
          <div
            className="modal-card conflict-modal"
            onClick={(e) => e.stopPropagation()}
          >
            <h3>冲突解决：{activeConflict.item.relPath}</h3>
            <p className="modal-desc">
              未向正文注入冲突符号，远端版本已安全保存至{" "}
              <code>{activeConflict.item.conflictCopyPath}</code>。请选择保留方案：
            </p>
            <pre className="diff-viewer tall">
              {diffLines(
                activeConflict.localText,
                activeConflict.remoteText,
              ).map((part, i) => (
                <span
                  key={i}
                  className={
                    part.added
                      ? "diff-added"
                      : part.removed
                        ? "diff-removed"
                        : "diff-unchanged"
                  }
                >
                  {part.value}
                </span>
              ))}
            </pre>
            <div className="modal-actions">
              <button
                type="button"
                onClick={() => void resolveConflictChoice("local")}
              >
                保留本地并清理冲突副本
              </button>
              <button
                type="button"
                className="primary-btn"
                onClick={() => void resolveConflictChoice("remote")}
              >
                采用远端版本覆盖本地
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
