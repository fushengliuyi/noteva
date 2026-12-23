import type { PaneId } from "./paneLayout";

/** Identity shared by every editor jump request: target pane/tab + sequence. */
export interface JumpRequestTarget {
  paneId: PaneId;
  tabKey: string;
  seq: number;
}

/**
 * True only when a jump request is addressed to this exact pane and tab.
 * Requests are never delivered to whichever editor happens to become active.
 */
export function isJumpRequestForTarget(
  request: { paneId?: PaneId; tabKey?: string } | null | undefined,
  paneId: PaneId,
  tabKey: string | null | undefined,
): boolean {
  if (!request || !tabKey) return false;
  return request.paneId === paneId && request.tabKey === tabKey;
}

/** Clear a consumed request only if it is still the same request (by seq). */
export function clearJumpRequestBySeq<T extends { seq: number }>(
  request: T | null,
  seq: number,
): T | null {
  return request && request.seq === seq ? null : request;
}
