import { Download, X } from "lucide-react";
import type { AvailableUpdate } from "../core/updater";

export type UpdatePhase = "available" | "downloading" | "installing" | "error";

interface UpdateModalProps {
  info: AvailableUpdate;
  phase: UpdatePhase;
  progress: number | null;
  error: string | null;
  onClose: () => void;
  onInstall: () => void;
}

function formatDate(value: string | null): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleDateString("zh-CN", {
    year: "numeric",
    month: "long",
    day: "numeric",
  });
}

const PHASE_TITLES: Record<UpdatePhase, string> = {
  available: "发现新版本",
  downloading: "正在下载更新",
  installing: "正在安装更新",
  error: "更新未完成",
};

export function UpdateModal({
  info,
  phase,
  progress,
  error,
  onClose,
  onInstall,
}: UpdateModalProps) {
  const busy = phase === "downloading" || phase === "installing";
  const released = formatDate(info.date);
  const notes = info.notes?.trim();

  return (
    <div
      className="modal-backdrop"
      onClick={busy ? undefined : onClose}
    >
      <div
        className="modal-card update-modal"
        role="dialog"
        aria-modal="true"
        aria-label={PHASE_TITLES[phase]}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <div className="modal-title-row">
            <Download size={16} />
            <h3>{PHASE_TITLES[phase]}</h3>
          </div>
          {!busy && (
            <button type="button" className="icon-btn" onClick={onClose}>
              <X size={15} />
            </button>
          )}
        </div>

        <div className="update-versions">
          <span>v{info.currentVersion}</span>
          <span className="update-arrow">→</span>
          <strong>v{info.version}</strong>
          {released && <span className="update-date">{released}</span>}
        </div>

        {phase === "available" && (
          <>
            <p className="modal-desc">
              新版本已经可以安装了。下载完成后会启动安装程序，Noteva
              将自动重启并保留全部本地文件。
            </p>
            {notes && <pre className="update-notes">{notes}</pre>}
            <div className="modal-actions">
              <button type="button" onClick={onClose}>
                稍后
              </button>
              <button type="button" className="primary-btn" onClick={onInstall}>
                下载并安装
              </button>
            </div>
          </>
        )}

        {busy && (
          <>
            <p className="modal-desc">
              {phase === "installing"
                ? "安装程序即将接管，Noteva 会自动重启，请稍候…"
                : "正在从 GitHub Releases 下载安装包…"}
            </p>
            <div className="update-progress">
              <div
                className={`update-progress-fill ${progress === null ? "indeterminate" : ""}`}
                style={progress === null ? undefined : { width: `${progress}%` }}
              />
            </div>
            <div className="update-progress-label">
              {progress === null ? "正在连接…" : `${progress}%`}
            </div>
          </>
        )}

        {phase === "error" && (
          <>
            <p className="modal-desc">更新没有完成，当前版本不受影响。</p>
            {error && <p className="update-error">{error}</p>}
            <div className="modal-actions">
              <button type="button" onClick={onClose}>
                关闭
              </button>
              <button type="button" className="primary-btn" onClick={onInstall}>
                重试
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}