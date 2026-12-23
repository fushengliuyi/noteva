import type { AnchorResolution } from "./commentAnchor";
import type { CommentKind } from "./commentAnchor";

export interface CommentThreadRecord {
  id: string;
  kind: CommentKind;
  body: string;
  createdAt: number;
  updatedAt: number;
  resolved: boolean;
  resolvedAt: number | null;
  parentId: string | null;
  anchor: { quote: string };
}

export interface CommentThread<T extends CommentThreadRecord = CommentThreadRecord> {
  root: T;
  replies: T[];
}

function compareByCreatedAt<T extends CommentThreadRecord>(a: T, b: T): number {
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Build top-level threads from a flat record list. Replies sort by createdAt
 * ascending; replies whose root is absent are dropped from display (the data
 * stays in storage for later cleanup).
 */
export function buildCommentThreads<T extends CommentThreadRecord>(
  records: T[],
): CommentThread<T>[] {
  const roots = records
    .filter((record) => record.parentId === null)
    .slice()
    .sort(compareByCreatedAt);
  const rootById = new Map(roots.map((root) => [root.id, root]));
  const repliesByRoot = new Map<string, T[]>();
  for (const record of records) {
    if (record.parentId === null) continue;
    if (!rootById.has(record.parentId)) continue;
    const list = repliesByRoot.get(record.parentId);
    if (list) list.push(record);
    else repliesByRoot.set(record.parentId, [record]);
  }
  return roots.map((root) => ({
    root,
    replies: (repliesByRoot.get(root.id) ?? []).slice().sort(compareByCreatedAt),
  }));
}

export function countUnresolvedThreads(
  threads: Array<Pick<CommentThread, "root">>,
): number {
  return threads.filter((thread) => !thread.root.resolved).length;
}

/**
 * Order unresolved threads for the panel: located ones by document position
 * ascending (document-level comments first), unlocated ones at the bottom.
 */
export function sortThreadsByResolution<T extends CommentThreadRecord>(
  threads: CommentThread<T>[],
  resolutions: Map<string, AnchorResolution>,
): CommentThread<T>[] {
  const indexed = threads.map((thread, index) => ({ thread, index }));
  indexed.sort((a, b) => {
    const ra = resolutions.get(a.thread.root.id);
    const rb = resolutions.get(b.thread.root.id);
    const aDoc = ra?.status === "located" && ra.match === "document";
    const bDoc = rb?.status === "located" && rb.match === "document";
    if (aDoc !== bDoc) return aDoc ? -1 : 1;
    const aLocated = ra?.status === "located";
    const bLocated = rb?.status === "located";
    if (aLocated !== bLocated) return aLocated ? -1 : 1;
    if (aLocated && bLocated && ra && rb) {
      if (ra.from !== rb.from) return ra.from - rb.from;
    }
    return a.index - b.index;
  });
  return indexed.map((item) => item.thread);
}
