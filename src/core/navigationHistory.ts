/** Maximum number of entries kept per pane history; oldest are dropped. */
export const NAV_HISTORY_LIMIT = 50;

export interface NavigationTarget {
  /** Same-document anchor href, e.g. `#1.1-标题`. */
  anchorHref?: string | null;
  /** Heading text + n-th occurrence (outline / TOC / wiki-link targets). */
  heading?: { text: string; occurrence: number } | null;
  /** Source line (search / code outline targets). */
  line?: number | null;
  /** Search keyword accompanying a line target. */
  keyword?: string | null;
}

export interface NavigationEntry {
  /** Tab unique key: absolute path, or `untitled:<n>`. */
  tabKey: string;
  /** Absolute path; unsaved buffers are null (unrecoverable once closed). */
  path: string | null;
  /** Reading scroll position (px) recorded for this location. */
  scrollTop: number;
  /** Optional in-document target (anchor first, then heading, then line). */
  target?: NavigationTarget | null;
}

/** Replacement tabKey/path returned by a navigation-history remapper. */
export interface NavigationEntryRemap {
  tabKey: string;
  path: string | null;
}

export interface NavigationHistory {
  entries: NavigationEntry[];
  /** Index of the current entry; -1 while the stack is empty. */
  index: number;
}

export function createNavigationHistory(): NavigationHistory {
  return { entries: [], index: -1 };
}

export function currentNavigationEntry(
  history: NavigationHistory,
): NavigationEntry | null {
  if (history.index < 0 || history.index >= history.entries.length) return null;
  return history.entries[history.index];
}

export function canGoBack(history: NavigationHistory): boolean {
  return history.index > 0;
}

export function canGoForward(history: NavigationHistory): boolean {
  return (
    history.index >= 0 && history.index < history.entries.length - 1
  );
}

function targetSignature(entry: NavigationEntry): string {
  const target = entry.target ?? null;
  if (target?.anchorHref) return `anchor:${target.anchorHref}`;
  if (target?.heading) {
    return `heading:${target.heading.text}#${target.heading.occurrence}`;
  }
  if (target?.line != null) {
    return `line:${target.line}#${target.keyword ?? ""}`;
  }
  return "none";
}

/**
 * Push a new entry on top of the current one (immutable): drop any forward
 * entries, dedupe an identical tab + target by refreshing only the current
 * entry's scrollTop, and trim the oldest entries past `NAV_HISTORY_LIMIT`.
 */
export function pushNavigationEntry(
  history: NavigationHistory,
  entry: NavigationEntry,
): NavigationHistory {
  const current = currentNavigationEntry(history);
  if (
    current &&
    current.tabKey === entry.tabKey &&
    targetSignature(current) === targetSignature(entry)
  ) {
    return updateCurrentScroll(history, entry.scrollTop);
  }
  let entries = [...history.entries.slice(0, history.index + 1), entry];
  if (entries.length > NAV_HISTORY_LIMIT) {
    entries = entries.slice(entries.length - NAV_HISTORY_LIMIT);
  }
  return { entries, index: entries.length - 1 };
}

/**
 * Refresh the current entry's recorded scrollTop. Safe on an empty stack;
 * returns a new history without mutating the input.
 */
export function updateCurrentScroll(
  history: NavigationHistory,
  scrollTop: number,
): NavigationHistory {
  if (history.index < 0 || history.index >= history.entries.length) {
    return history;
  }
  const entries = history.entries.slice();
  entries[history.index] = { ...entries[history.index], scrollTop };
  return { entries, index: history.index };
}

export function stepBack(
  history: NavigationHistory,
): { history: NavigationHistory; entry: NavigationEntry } | null {
  if (!canGoBack(history)) return null;
  const index = history.index - 1;
  const entry = history.entries[index];
  return {
    history: { entries: history.entries.slice(), index },
    entry,
  };
}

export function stepForward(
  history: NavigationHistory,
): { history: NavigationHistory; entry: NavigationEntry } | null {
  if (!canGoForward(history)) return null;
  const index = history.index + 1;
  const entry = history.entries[index];
  return {
    history: { entries: history.entries.slice(), index },
    entry,
  };
}

/**
 * Remap entry tab keys/paths after Save As, rename or move without mutating
 * the input (return null from `remap` to keep an entry unchanged). Adjacent
 * entries that collapse to the same tabKey + target signature are merged into
 * one; when the current entry is part of such a merge its data wins, and the
 * returned index always points at the mapped current entry.
 */
export function remapNavigationHistory(
  history: NavigationHistory,
  remap: (
    tabKey: string,
    path: string | null,
  ) => NavigationEntryRemap | null,
): NavigationHistory {
  if (history.entries.length === 0) return history;
  const entries: NavigationEntry[] = [];
  const mappedIndexes = new Map<number, number>();
  history.entries.forEach((entry, originalIndex) => {
    const replacement = remap(entry.tabKey, entry.path);
    const nextEntry: NavigationEntry = replacement
      ? {
          ...entry,
          tabKey: replacement.tabKey,
          path: replacement.path,
        }
      : entry;
    const last = entries[entries.length - 1];
    if (
      last &&
      last.tabKey === nextEntry.tabKey &&
      targetSignature(last) === targetSignature(nextEntry)
    ) {
      const mergeIndex = entries.length - 1;
      mappedIndexes.set(originalIndex, mergeIndex);
      if (originalIndex === history.index) {
        entries[mergeIndex] = nextEntry;
      }
      return;
    }
    entries.push(nextEntry);
    mappedIndexes.set(originalIndex, entries.length - 1);
  });
  let index = -1;
  if (history.index >= 0) {
    index =
      mappedIndexes.get(history.index) ??
      Math.min(history.index, entries.length - 1);
  }
  return { entries, index };
}
