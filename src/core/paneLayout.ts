import type { DocumentSession } from "../types/document";

/** Which side of the two-column split a pane occupies. */
export type PaneId = "left" | "right";

export interface PaneState {
  /** Tab keys shown in this pane, in display order (pinned tabs first). */
  keys: string[];
  active: string | null;
}

export interface PaneLayout {
  left: PaneState;
  right: PaneState;
  activePane: PaneId;
  /** Left pane's share of the split width, kept between 0.2 and 0.8. */
  ratio: number;
}

export const SPLIT_RATIO_MIN = 0.2;
export const SPLIT_RATIO_MAX = 0.8;
export const SPLIT_RATIO_DEFAULT = 0.5;

export function clampSplitRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return SPLIT_RATIO_DEFAULT;
  return Math.min(SPLIT_RATIO_MAX, Math.max(SPLIT_RATIO_MIN, ratio));
}

export function createDefaultPaneLayout(): PaneLayout {
  return {
    left: { keys: [], active: null },
    right: { keys: [], active: null },
    activePane: "left",
    ratio: SPLIT_RATIO_DEFAULT,
  };
}

function fixPane(pane: PaneState): PaneState {
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const key of pane.keys) {
    if (seen.has(key)) continue;
    seen.add(key);
    keys.push(key);
  }
  const active =
    pane.active && seen.has(pane.active) ? pane.active : (keys[0] ?? null);
  return { keys, active };
}

/**
 * Keep the layout coherent after any tab/pane mutation:
 * - each pane has no duplicate keys and an active key that exists in it;
 * - an empty right pane means the split is closed;
 * - an empty left pane with tabs on the right promotes the right pane back to
 *   the single left pane (closing the last tab of one side exits split view).
 */
export function normalizePaneLayout(layout: PaneLayout): PaneLayout {
  let left = fixPane(layout.left);
  let right = fixPane(layout.right);
  let activePane = layout.activePane;

  if (right.keys.length === 0) {
    activePane = "left";
  }
  if (left.keys.length === 0 && right.keys.length > 0) {
    left = right;
    right = { keys: [], active: null };
    activePane = "left";
  }

  return {
    left,
    right,
    activePane,
    ratio: clampSplitRatio(layout.ratio),
  };
}

export function isSplitOpen(layout: PaneLayout): boolean {
  return layout.right.keys.length > 0;
}

export function effectiveActivePane(layout: PaneLayout): PaneState {
  if (layout.activePane === "right" && layout.right.keys.length > 0) {
    return layout.right;
  }
  return layout.left;
}

export function activePaneKey(layout: PaneLayout): string | null {
  const pane = effectiveActivePane(layout);
  return pane.active ?? pane.keys[0] ?? null;
}

/** Add `key` to a pane (if absent) and make it that pane's active tab. */
export function addTabToPane(
  layout: PaneLayout,
  paneId: PaneId,
  key: string,
): PaneLayout {
  const pane = layout[paneId];
  const keys = pane.keys.includes(key) ? pane.keys : [...pane.keys, key];
  return normalizePaneLayout({
    ...layout,
    [paneId]: { keys, active: key },
    activePane: paneId,
  });
}

/**
 * Add `key` to a pane without stealing focus: the pane's active tab and the
 * active pane stay unchanged (middle-click "open in background"). When the
 * tab already sits in that pane the same layout reference is returned.
 */
export function addTabToPaneBackground(
  layout: PaneLayout,
  paneId: PaneId,
  key: string,
): PaneLayout {
  const pane = layout[paneId];
  if (pane.keys.includes(key)) return layout;
  const next = normalizePaneLayout({
    ...layout,
    [paneId]: { keys: [...pane.keys, key], active: pane.active },
  });
  if (
    next.left === layout.left &&
    next.right === layout.right &&
    next.activePane === layout.activePane
  ) {
    return layout;
  }
  return next;
}

/** Open a copy of `key` in the right pane and focus that pane. */
export function openInSplit(layout: PaneLayout, key: string): PaneLayout {
  const keys = layout.right.keys.includes(key)
    ? layout.right.keys
    : [...layout.right.keys, key];
  return normalizePaneLayout({
    ...layout,
    right: { keys, active: key },
    activePane: "right",
  });
}

export function selectPaneTab(
  layout: PaneLayout,
  paneId: PaneId,
  key: string,
): PaneLayout {
  const pane = layout[paneId];
  if (!pane.keys.includes(key)) return layout;
  return normalizePaneLayout({
    ...layout,
    [paneId]: { ...pane, active: key },
    activePane: paneId,
  });
}

export function focusPane(layout: PaneLayout, paneId: PaneId): PaneLayout {
  if (paneId === "right" && layout.right.keys.length === 0) return layout;
  if (layout.activePane === paneId) return layout;
  return { ...layout, activePane: paneId };
}

export function setSplitRatio(layout: PaneLayout, ratio: number): PaneLayout {
  return { ...layout, ratio: clampSplitRatio(ratio) };
}

/** Remove one tab from one pane; the other pane keeps its own copy if present. */
export function removeKeyFromPane(
  layout: PaneLayout,
  paneId: PaneId,
  key: string,
): PaneLayout {
  const pane = layout[paneId];
  const idx = pane.keys.indexOf(key);
  if (idx < 0) return layout;
  const keys = pane.keys.filter((k) => k !== key);
  let active = pane.active;
  if (active === key) {
    active = keys[Math.min(idx, keys.length - 1)] ?? null;
  }
  return normalizePaneLayout({
    ...layout,
    [paneId]: { keys, active },
  });
}

/** Drop every tab for which `shouldRemove` returns true from both panes. */
export function removeKeysFromLayout(
  layout: PaneLayout,
  shouldRemove: (key: string) => boolean,
): PaneLayout {
  const filterPane = (pane: PaneState): PaneState => ({
    keys: pane.keys.filter((k) => !shouldRemove(k)),
    active: pane.active && shouldRemove(pane.active) ? null : pane.active,
  });
  return normalizePaneLayout({
    ...layout,
    left: filterPane(layout.left),
    right: filterPane(layout.right),
  });
}

/** Replace a tab key in both panes (rename / save-as), keeping order and active. */
export function replaceKeyInLayout(
  layout: PaneLayout,
  replace: (key: string) => string,
): PaneLayout {
  const remapPane = (pane: PaneState): PaneState => {
    const keys: string[] = [];
    for (const key of pane.keys) {
      const next = replace(key);
      if (!keys.includes(next)) keys.push(next);
    }
    return {
      keys,
      active: pane.active ? replace(pane.active) : null,
    };
  };
  return normalizePaneLayout({
    ...layout,
    left: remapPane(layout.left),
    right: remapPane(layout.right),
  });
}

export function cyclePaneTab(
  layout: PaneLayout,
  paneId: PaneId,
  delta: number,
): PaneLayout {
  const pane = layout[paneId];
  if (pane.keys.length < 2) return layout;
  const current = pane.active ?? pane.keys[0];
  const idx = pane.keys.indexOf(current);
  const next =
    pane.keys[
      (((idx < 0 ? 0 : idx) + delta) % pane.keys.length + pane.keys.length) %
        pane.keys.length
    ];
  return selectPaneTab(layout, paneId, next);
}

/** Stable partition: pinned tabs sit at the far left, keeping relative order. */
export function orderKeysPinnedFirst(
  keys: string[],
  isPinned: (key: string) => boolean,
): string[] {
  const pinned: string[] = [];
  const rest: string[] = [];
  for (const key of keys) {
    (isPinned(key) ? pinned : rest).push(key);
  }
  return [...pinned, ...rest];
}

export type DropPlacement = "before" | "after";

/**
 * Drag-reorder a tab within one pane. Pinned tabs are re-partitioned to the
 * left afterwards, so a pinned tab can never be dropped after an unpinned one
 * and an unpinned tab cannot cross into the pinned prefix.
 */
export function reorderPaneKeys(
  layout: PaneLayout,
  paneId: PaneId,
  sourceKey: string,
  targetKey: string,
  placement: DropPlacement,
  isPinned: (key: string) => boolean,
): PaneLayout {
  const pane = layout[paneId];
  if (
    sourceKey === targetKey ||
    !pane.keys.includes(sourceKey) ||
    !pane.keys.includes(targetKey)
  ) {
    return layout;
  }
  const keys = pane.keys.filter((k) => k !== sourceKey);
  const targetIdx = keys.indexOf(targetKey);
  if (targetIdx < 0) return layout;
  keys.splice(placement === "before" ? targetIdx : targetIdx + 1, 0, sourceKey);
  return normalizePaneLayout({
    ...layout,
    [paneId]: {
      ...pane,
      keys: orderKeysPinnedFirst(keys, isPinned),
    },
  });
}

/** Re-partition both panes' keys after a tab's pinned flag changes. */
export function reorderPinnedInLayout(
  layout: PaneLayout,
  isPinned: (key: string) => boolean,
): PaneLayout {
  return normalizePaneLayout({
    ...layout,
    left: {
      ...layout.left,
      keys: orderKeysPinnedFirst(layout.left.keys, isPinned),
    },
    right: {
      ...layout.right,
      keys: orderKeysPinnedFirst(layout.right.keys, isPinned),
    },
  });
}

/** Resolve pane keys to sessions, preserving pane order. */
export function selectPaneTabs(
  tabs: DocumentSession[],
  keys: string[],
): DocumentSession[] {
  const byKey = new Map(tabs.map((tab) => [tab.key, tab]));
  const result: DocumentSession[] = [];
  for (const key of keys) {
    const tab = byKey.get(key);
    if (tab) result.push(tab);
  }
  return result;
}

/** Stable identity of one document's scroll position within one pane. */
export function scrollPositionKey(paneId: PaneId, tabKey: string): string {
  return `${paneId}::${tabKey}`;
}

export interface PaneSnapshotInput {
  ratio: number;
  activePane: PaneId;
  leftOrder: string[];
  rightOrder: string[];
  leftActive: string | null;
  rightActive: string | null;
}

/**
 * Rebuild the pane layout from a saved session snapshot. `resolveId` maps a
 * snapshot tab identifier (path or `untitled:<seq>`) to its restored tab key;
 * missing identifiers (deleted files) are skipped. Restored tabs that the
 * snapshot did not mention are appended to the left pane so nothing is hidden.
 */
export function layoutFromSnapshot(
  split: PaneSnapshotInput | null | undefined,
  fallbackActiveId: string | null,
  restoredKeys: string[],
  resolveId: (id: string | null | undefined) => string | null,
): PaneLayout {
  const restoredSet = new Set(restoredKeys);
  if (!split) {
    const active = resolveId(fallbackActiveId) ?? restoredKeys[0] ?? null;
    return normalizePaneLayout({
      left: { keys: [...restoredKeys], active },
      right: { keys: [], active: null },
      activePane: "left",
      ratio: SPLIT_RATIO_DEFAULT,
    });
  }

  const resolveList = (ids: string[] | null | undefined): string[] => {
    const out: string[] = [];
    for (const id of ids ?? []) {
      const key = resolveId(id);
      if (key && restoredSet.has(key) && !out.includes(key)) out.push(key);
    }
    return out;
  };
  const leftKeys = resolveList(split.leftOrder);
  const rightKeys = resolveList(split.rightOrder);
  for (const key of restoredKeys) {
    if (!leftKeys.includes(key) && !rightKeys.includes(key)) {
      leftKeys.push(key);
    }
  }
  const leftActiveRaw = resolveId(split.leftActive);
  const rightActiveRaw = resolveId(split.rightActive);
  const leftActive =
    leftActiveRaw && leftKeys.includes(leftActiveRaw)
      ? leftActiveRaw
      : (leftKeys[0] ?? null);
  const rightActive =
    rightActiveRaw && rightKeys.includes(rightActiveRaw)
      ? rightActiveRaw
      : (rightKeys[0] ?? null);
  return normalizePaneLayout({
    left: { keys: leftKeys, active: leftActive },
    right: { keys: rightKeys, active: rightActive },
    activePane: split.activePane === "right" ? "right" : "left",
    ratio: clampSplitRatio(split.ratio),
  });
}
