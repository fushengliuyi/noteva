import { isKeyRecording } from "../core/keyRecording";
import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { ImageOff, Trash2, X } from "lucide-react";
import type { UnusedAsset } from "../types/workspace";

interface CleanupUnusedModalProps {
  folderName: string;
  assets: UnusedAsset[];
  busy: boolean;
  onClose: () => void;
  onConfirm: (relPaths: string[]) => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function CleanupUnusedModal({
  folderName,
  assets,
  busy,
  onClose,
  onConfirm,
}: CleanupUnusedModalProps) {
  const allPaths = useMemo(
    () => assets.map((asset) => asset.relPath),
    [assets],
  );
  const [selected, setSelected] = useState<Set<string>>(
    () => new Set(allPaths),
  );

  // Reset the checklist whenever a new scan list arrives.
  useEffect(() => {
    setSelected(new Set(allPaths));
  }, [allPaths]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (isKeyRecording()) return;
      if (event.key === "Escape" && !busy) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  const toggle = (relPath: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(relPath)) next.delete(relPath);
      else next.add(relPath);
      return next;
    });
  };

  const allSelected = selected.size === assets.length && assets.length > 0;
  const selectedAssets = assets.filter((asset) => selected.has(asset.relPath));
  const totalBytes = selectedAssets.reduce(
    (sum, asset) => sum + asset.sizeBytes,
    0,
  );

  return createPortal(
    <div
      className="modal-backdrop"
      onClick={() => {
        if (!busy) onClose();
      }}
    >
      <div
        className="modal-card cleanup-modal"
        role="dialog"
        aria-modal="true"
        aria-label="清理未使用图片"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="modal-header">
          <div className="modal-title-row">
            <ImageOff size={16} />
            <h3>清理未使用图片</h3>
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            disabled={busy}
            aria-label="关闭"
          >
            <X size={15} />
          </button>
        </div>

        <p className="cleanup-desc">
          在「{folderName}」中发现 {assets.length} 张长期未被任何 Markdown
          文档引用的图片。勾选后确认，它们会被移入系统回收站（可恢复），不会直接永久删除。
        </p>

        <div className="cleanup-toolbar">
          <label className="cleanup-check-all">
            <input
              type="checkbox"
              checked={allSelected}
              disabled={busy}
              onChange={() =>
                setSelected(allSelected ? new Set() : new Set(allPaths))
              }
            />
            <span>{allSelected ? "取消全选" : "全选"}</span>
          </label>
          <span className="cleanup-summary">
            已选 {selected.size} 项 · {formatBytes(totalBytes)}
          </span>
        </div>

        <div className="cleanup-list">
          {assets.map((asset) => (
            <label key={asset.relPath} className="cleanup-row" title={asset.relPath}>
              <input
                type="checkbox"
                checked={selected.has(asset.relPath)}
                disabled={busy}
                onChange={() => toggle(asset.relPath)}
              />
              <span className="cleanup-row-text">
                <span className="cleanup-row-name">{asset.name}</span>
                <span className="cleanup-row-path">{asset.relPath}</span>
              </span>
              <span className="cleanup-row-size">
                {formatBytes(asset.sizeBytes)}
              </span>
            </label>
          ))}
        </div>

        <div className="modal-actions">
          <button type="button" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button
            type="button"
            className="danger-btn cleanup-confirm-btn"
            disabled={busy || selected.size === 0}
            onClick={() => onConfirm(Array.from(selected))}
          >
            <Trash2 size={13} />
            <span>
              {busy
                ? "正在移入回收站…"
                : `移入回收站（${selected.size}）`}
            </span>
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
