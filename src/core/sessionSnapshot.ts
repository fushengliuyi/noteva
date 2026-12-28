import type {
  SearchScope,
  SessionSnapshot,
  SessionSplitSnapshot,
  SessionTabSnapshot,
} from "../types/document";
import type { FolderRoot } from "../types/workspace";
import { buildSessionRoots } from "./folderRoots";

export interface SessionSnapshotInput {
  roots: readonly FolderRoot[];
  searchScope: SearchScope;
  activeTab: string | null;
  sidebarOpen: boolean;
  tabs: SessionTabSnapshot[];
  split: SessionSplitSnapshot | null;
}

/**
 * Build the Hot Exit snapshot: writes the multi-root list and double-writes the
 * legacy `folder` field with the first root (or null when no root is open).
 * Trees are never persisted.
 */
export function buildSessionSnapshot(input: SessionSnapshotInput): SessionSnapshot {
  const { roots, searchScope, activeTab, sidebarOpen, tabs, split } = input;
  return {
    folder: roots[0]?.path ?? null,
    roots: buildSessionRoots(roots),
    searchScope,
    activeTab,
    sidebarOpen,
    tabs,
    split,
  };
}
