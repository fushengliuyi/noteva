/**
 * Label for the attachment folder a saved image landed in, derived from the
 * document-relative `markdownPath` returned by the Rust asset commands.
 * Returns null for Noteva's default `assets/` folder so callers keep their
 * existing silent behavior.
 */
export function customAttachmentFolderLabel(markdownPath: string): string | null {
  const normalized = markdownPath.replace(/\\/g, "/");
  const slash = normalized.lastIndexOf("/");
  if (slash < 0) return null;
  const dir = normalized.slice(0, slash);
  if (dir === "assets") return null;
  if (dir === "." || dir === "./") return "当前文件夹";
  if (dir === "..") return "上级文件夹";
  const parts = dir.split("/").filter((part) => part && part !== ".");
  if (parts.length === 0) return null;
  if (parts.length === 1 && parts[0] === "assets") return null;
  const last = parts[parts.length - 1];
  // Document-scoped <name>.assets folders are the default beside-document
  // placement, so they stay silent like the legacy shared assets/ folder.
  if (last.toLowerCase().endsWith(".assets")) return null;
  return last;
}

/** User-facing toast message for a custom attachment folder, or null for `assets/`. */
export function attachmentArchiveMessage(markdownPath: string): string | null {
  const label = customAttachmentFolderLabel(markdownPath);
  if (!label) return null;
  if (label === "当前文件夹" || label === "上级文件夹") {
    return `图片已归档到${label}`;
  }
  return `图片已归档到 ${label} 文件夹`;
}
