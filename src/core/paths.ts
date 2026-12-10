export function joinFolderPath(folderPath: string, relPath: string): string {
  const base = folderPath.replace(/[\\/]+$/, "");
  if (!relPath) return base;
  return `${base}/${relPath.replace(/\\/g, "/")}`;
}

export function parentDirOf(relPath: string): string {
  const normalized = relPath.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  return idx < 0 ? "" : normalized.slice(0, idx);
}

export function compactPath(fullPath: string): string {
  const normalized = fullPath.replace(/\\/g, "/");
  if (normalized.length <= 38) return normalized;
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length <= 3) return normalized;
  return `${parts[0]}/…/${parts.slice(-3).join("/")}`;
}