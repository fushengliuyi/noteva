/**
 * Status-bar store for the active WYSIWYG multi-cursor count (issue #72).
 *
 * Mirrors `vimStatusStore`: one editor owns the global badge at a time and
 * only the focused pane publishes a count >= 2. Values below 2 clear the
 * badge so the status bar stays quiet in single-cursor mode.
 */

export interface MultiCursorStatusSnapshot {
  editorId: string | null;
  count: number;
}

let snapshot: MultiCursorStatusSnapshot = { editorId: null, count: 0 };
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

export function subscribeMultiCursorStatus(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getMultiCursorStatusSnapshot(): MultiCursorStatusSnapshot {
  return snapshot;
}

/**
 * Publish the focused editor's multi-cursor count. A count below 2 (or a
 * missing editorId) clears whatever badge the editor currently owns.
 */
export function setMultiCursorCount(
  editorId: string | null | undefined,
  count: number,
): void {
  if (!editorId) return;
  const active = Number.isFinite(count) ? Math.floor(count) : 0;
  if (active < 2) {
    clearMultiCursorStatus(editorId);
    return;
  }
  if (snapshot.editorId === editorId && snapshot.count === active) return;
  snapshot = { editorId, count: active };
  emit();
}

/** Clear the badge only when `editorId` is the current owner. */
export function clearMultiCursorStatus(editorId: string): void {
  if (snapshot.editorId !== editorId) return;
  if (snapshot.editorId === null && snapshot.count === 0) return;
  snapshot = { editorId: null, count: 0 };
  emit();
}

/** Test helper: drop all status and listeners. */
export function resetMultiCursorStatusStoreForTests(): void {
  snapshot = { editorId: null, count: 0 };
  listeners.clear();
}
