import type { DocumentSession } from "../types/document";
import { extractFrontmatter } from "./frontmatter";
import { markdownToHtml } from "./markdownCodec";

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function buildRenderedBodyHtml(session: DocumentSession): string {
  if (session.editorKind === "md") {
    const { body } = extractFrontmatter(session.content);
    return markdownToHtml(body);
  }
  return `<pre><code>${escapeHtml(session.content)}</code></pre>`;
}

export function buildStandaloneHtml(session: DocumentSession): string {
  const bodyHtml = buildRenderedBodyHtml(session);
  const title = escapeHtml(session.fileName);
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <title>${title}</title>
  <style>
    body {
      max-width: 780px;
      margin: 48px auto;
      padding: 0 24px 72px;
      font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
      color: #1f1e1b;
      line-height: 1.8;
      background: #ffffff;
    }
    h1, h2, h3 { line-height: 1.35; margin-top: 1.6em; }
    blockquote {
      margin: 16px 0;
      padding: 8px 16px;
      border-left: 3px solid #cbd5e1;
      background: #f8fafc;
      color: #475569;
    }
    pre {
      background: #f5f4f0;
      padding: 14px 16px;
      border-radius: 8px;
      overflow-x: auto;
      font-family: "JetBrains Mono", Consolas, monospace;
      font-size: 13.5px;
    }
    code {
      font-family: "JetBrains Mono", Consolas, monospace;
      background: #f1f0ec;
      padding: 2px 5px;
      border-radius: 4px;
    }
    pre code { background: transparent; padding: 0; }
    table { border-collapse: collapse; width: 100%; margin: 16px 0; }
    th, td { border: 1px solid #e2e8f0; padding: 8px 12px; text-align: left; }
    th { background: #f8fafc; }
    img { max-width: 100%; border-radius: 6px; }
    mark { background: #fef08a; padding: 0 3px; border-radius: 3px; }
  </style>
</head>
<body>
${bodyHtml}
</body>
</html>`;
}

export function downloadStandaloneHtml(session: DocumentSession): void {
  const html = buildStandaloneHtml(session);
  const blob = new Blob([html], { type: "text/html;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${session.fileName.replace(/\.[^.]+$/, "")}.html`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/**
 * Copy Markdown/document as styled rich text (HTML + plain text) for seamless pasting into Feishu, WeChat, or Email.
 */
export async function copyAsRichText(session: DocumentSession): Promise<void> {
  const html = buildRenderedBodyHtml(session);
  const plain = session.content;
  if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
    const item = new ClipboardItem({
      "text/html": new Blob([html], { type: "text/html" }),
      "text/plain": new Blob([plain], { type: "text/plain" }),
    });
    await navigator.clipboard.write([item]);
    return;
  }
  await navigator.clipboard.writeText(plain);
}

export function printDocumentAsPdf(): void {
  window.print();
}
