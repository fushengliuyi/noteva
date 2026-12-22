import { normalizePath, replacePathPrefix } from "../app/appSupport";
import type {
  DocumentSession,
  RelocatedAsset,
  RelocatedFile,
} from "../types/document";

export interface PathMigration {
  oldAbs: string;
  newAbs: string;
}

/**
 * Find the open tab a rewritten file belongs to. The backend reports final
 * paths, while tab state may not have rendered its key migration yet, so a
 * match is also attempted after mapping the new path back to the old prefix.
 */
export function findOpenTabForRelocatedFile(
  tabs: DocumentSession[],
  file: RelocatedFile,
  migrated?: PathMigration,
): DocumentSession | null {
  const target = normalizePath(file.path);
  for (const tab of tabs) {
    if (!tab.path) continue;
    if (normalizePath(tab.path) === target) return tab;
    if (!migrated) continue;
    const oldFilePath = replacePathPrefix(file.path, migrated.newAbs, migrated.oldAbs);
    if (normalizePath(oldFilePath) === normalizePath(tab.path)) return tab;
  }
  return null;
}

/**
 * Apply Markdown reference rewrites to open sessions: the disk already holds
 * the new content, so the tab becomes clean and bumps `reloadVersion` for an
 * editor reload without polluting the undo stack or triggering auto-save.
 */
export function applyRelocatedFilesToTabs(
  tabs: DocumentSession[],
  files: RelocatedFile[],
): DocumentSession[] {
  if (files.length === 0) return tabs;
  const byPath = new Map(files.map((file) => [normalizePath(file.path), file]));
  let touched = false;
  const next = tabs.map((tab) => {
    if (!tab.path) return tab;
    const rewritten = byPath.get(normalizePath(tab.path));
    if (!rewritten) return tab;
    touched = true;
    return {
      ...tab,
      content: rewritten.content,
      diskSha256: rewritten.sha256,
      sizeBytes: rewritten.sizeBytes,
      isDirty: false,
      reloadVersion: tab.reloadVersion + 1,
      saveState: "clean" as const,
      errorMessage: undefined,
    };
  });
  return touched ? next : tabs;
}

/** Reverse the forward move's asset records into undo restore hints. */
export function reverseAssetMoves(movedAssets: RelocatedAsset[]): RelocatedAsset[] {
  return movedAssets.map((asset) => ({ from: asset.to, to: asset.from }));
}
