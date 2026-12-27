import { isKeyRecording } from "../core/keyRecording";
import { useEffect, useId, useState } from "react";
import { createPortal } from "react-dom";
import { FileDown, X } from "lucide-react";
import type { MarkdownExportScope } from "../core/markdownExport";

interface ExportMarkdownModalProps {
  onClose: () => void;
  onConfirm: (scope: MarkdownExportScope) => void;
}

export function ExportMarkdownModal({
  onClose,
  onConfirm,
}: ExportMarkdownModalProps) {
  const [scope, setScope] = useState<MarkdownExportScope>("all");
  const radioName = useId();

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (isKeyRecording()) return;
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return createPortal(
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card markdown-export-modal"
        role="dialog"
        aria-modal="true"
        aria-label="导出 Markdown"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="modal-header">
          <div className="modal-title-row">
            <FileDown size={16} />
            <h3>导出 Markdown</h3>
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            aria-label="关闭"
          >
            <X size={15} />
          </button>
        </div>

        <p className="markdown-export-desc">
          导出一份当前文档的 Markdown 副本，不会切换当前标签页，也不会修改正在编辑的文件。
        </p>

        <div
          className="markdown-export-options"
          role="radiogroup"
          aria-label="导出内容"
        >
          <label className="markdown-export-option">
            <input
              type="radio"
              name={radioName}
              value="all"
              checked={scope === "all"}
              onChange={() => setScope("all")}
            />
            <span className="markdown-export-option-text">
              <strong>所有内容</strong>
              <span>
                复制文档引用的本地图片和附件到导出目录的 assets/，并改写副本中的链接；远程链接保持不变。
              </span>
            </span>
          </label>
          <label className="markdown-export-option">
            <input
              type="radio"
              name={radioName}
              value="text"
              checked={scope === "text"}
              onChange={() => setScope("text")}
            />
            <span className="markdown-export-option-text">
              <strong>仅文本（不含图片和附件）</strong>
              <span>只写出 Markdown 文本，不创建或复制附件目录。</span>
            </span>
          </label>
        </div>

        <div className="modal-actions">
          <button type="button" onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="primary-btn"
            onClick={() => onConfirm(scope)}
          >
            选择保存位置…
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
