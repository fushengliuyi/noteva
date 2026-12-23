import { describe, expect, it } from "vitest";
import type { AnchorResolution } from "./commentAnchor";
import {
  buildCommentThreads,
  countUnresolvedThreads,
  sortThreadsByResolution,
  type CommentThreadRecord,
} from "./commentThreads";

function record(partial: Partial<CommentThreadRecord> & Pick<CommentThreadRecord, "id">): CommentThreadRecord {
  return {
    kind: "selection",
    body: "body",
    createdAt: 1,
    updatedAt: 1,
    resolved: false,
    resolvedAt: null,
    parentId: null,
    anchor: { quote: "quote" },
    ...partial,
  };
}

type AnchorMatch = Extract<AnchorResolution, { status: "located" }>["match"];

function located(from: number, match: AnchorMatch = "exact"): AnchorResolution {
  return {
    status: "located",
    match,
    from,
    to: from + 1,
    confidence: 1,
  };
}

describe("buildCommentThreads", () => {
  it("sorts roots and replies by creation time and drops orphan replies", () => {
    const threads = buildCommentThreads([
      record({ id: "r2", createdAt: 20, parentId: null }),
      record({ id: "reply-b", createdAt: 40, parentId: "r1" }),
      record({ id: "orphan", createdAt: 30, parentId: "missing" }),
      record({ id: "r1", createdAt: 10, parentId: null }),
      record({ id: "reply-a", createdAt: 35, parentId: "r1" }),
      record({ id: "reply-a2", createdAt: 35, parentId: "r1" }),
    ]);

    expect(threads.map((thread) => thread.root.id)).toEqual(["r1", "r2"]);
    expect(threads[0].replies.map((reply) => reply.id)).toEqual(["reply-a", "reply-a2", "reply-b"]);
    expect(threads[1].replies).toEqual([]);
  });

  it("counts unresolved roots only", () => {
    const threads = buildCommentThreads([
      record({ id: "a", resolved: false }),
      record({ id: "b", resolved: true }),
      record({ id: "c", resolved: false }),
      record({ id: "d", resolved: false, parentId: "b" }),
    ]);
    expect(countUnresolvedThreads(threads)).toBe(2);
  });
});

describe("sortThreadsByResolution", () => {
  it("puts document threads first, located by from, then unlocated stably", () => {
    const threads = buildCommentThreads([
      record({ id: "unlocated", createdAt: 1 }),
      record({ id: "late", createdAt: 2 }),
      record({ id: "early", createdAt: 3 }),
      record({ id: "document", createdAt: 4 }),
      record({ id: "unlocated-2", createdAt: 5 }),
    ]);
    const sorted = sortThreadsByResolution(
      threads,
      new Map<string, AnchorResolution>([
        ["unlocated", { status: "unlocated", reason: "quote-missing" }],
        ["late", located(80)],
        ["early", located(12)],
        ["document", located(0, "document")],
        ["unlocated-2", { status: "unlocated", reason: "quote-missing" }],
      ]),
    );

    expect(sorted.map((thread) => thread.root.id)).toEqual([
      "document",
      "early",
      "late",
      "unlocated",
      "unlocated-2",
    ]);
  });
});
