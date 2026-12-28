import type { VimMode } from "./vim/types";

export interface VimStatusSnapshot {
  editorId: string | null;
  mode: VimMode | null;
}

let snapshot: VimStatusSnapshot = { editorId: null, mode: null };
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

export function subscribeVimModeStatus(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getVimStatusSnapshot(): VimStatusSnapshot {
  return snapshot;
}

/**
 * Publish the focused editor's Vim mode. Only one editor owns the global
 * status badge at a time; a newer publisher replaces the previous owner.
 */
export function setVimModeStatus(editorId: string, mode: VimMode | null): void {
  if (mode === null) {
    clearVimModeStatus(editorId);
    return;
  }
  if (snapshot.editorId === editorId && snapshot.mode === mode) return;
  snapshot = { editorId, mode };
  emit();
}

/** Clear the badge only when `editorId` is the current owner. */
export function clearVimModeStatus(editorId: string): void {
  if (snapshot.editorId !== editorId) return;
  if (snapshot.editorId === null && snapshot.mode === null) return;
  snapshot = { editorId: null, mode: null };
  emit();
}

/** Test helper: drop all status and listeners (multiset safe). */
export function resetVimStatusStoreForTests(): void {
  snapshot = { editorId: null, mode: null };
  listeners.clear();
}
