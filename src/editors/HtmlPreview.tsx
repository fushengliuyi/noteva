import { useMemo } from "react";
import {
  HTML_PREVIEW_MAX_BYTES,
  sanitizeStaticHtmlDocument,
} from "../core/staticHtmlSafety";

interface HtmlPreviewProps {
  content: string;
}

/**
 * Read-only `.html`/`.htm` preview. The iframe has no `allow-*` sandbox flags,
 * no `src`, and the generated document carries its own strict CSP.
 */
export function HtmlPreview({ content }: HtmlPreviewProps) {
  const tooLarge = useMemo(
    () => new TextEncoder().encode(content).length > HTML_PREVIEW_MAX_BYTES,
    [content],
  );
  const documentHtml = useMemo(
    () => (tooLarge ? null : sanitizeStaticHtmlDocument(content)),
    [content, tooLarge],
  );

  if (!documentHtml) {
    return (
      <div className="html-preview-fallback">
        <strong>无法安全预览</strong>
        <span>
          {tooLarge
            ? "文件超过 512 KiB，请使用源码查看。"
            : "HTML 未能通过安全清洗，已保留源码视图。"}
        </span>
      </div>
    );
  }

  return (
    <div className="html-preview">
      <iframe
        className="html-preview-frame"
        sandbox=""
        srcDoc={documentHtml}
        referrerPolicy="no-referrer"
        title="HTML 预览"
      />
    </div>
  );
}
