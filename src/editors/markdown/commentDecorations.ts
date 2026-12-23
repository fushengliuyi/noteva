/**
 * ProseMirror decorations for unresolved comments, plus the resolved comment
 * model shared by hover, click and margin marker overlays.
 */
import { Extension } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import {
  resolveCommentAnchors,
  type AnchorResolution,
  type CommentKind,
} from "../../core/commentAnchor";
import type { CommentRecord } from "../../ipc/commands";
import {
  buildCommentPositionSnapshot,
  findTopBlockForTextRange,
  textRangeToPmRanges,
  type CommentPositionSnapshot,
  type PmTextRange,
} from "./commentPositions";

export const commentDecorationsKey = new PluginKey<DecorationSet>(
  "notevaCommentDecorations",
);

export interface LocatedCommentEntry {
  id: string;
  kind: CommentKind;
  label: string;
  resolution: Extract<AnchorResolution, { status: "located" }>;
  /** Inline text ranges (selection comments), split per textblock. */
  ranges: PmTextRange[];
  /** Top-level block PM range for block comments. */
  blockRange: { from: number; to: number } | null;
}

export interface CommentDecorationModel {
  decorations: DecorationSet;
  snapshot: CommentPositionSnapshot;
  resolutions: Map<string, AnchorResolution>;
  entries: LocatedCommentEntry[];
}

export function buildCommentDecorationModel(
  doc: PMNode,
  comments: CommentRecord[],
  activeCommentId: string | null = null,
): CommentDecorationModel {
  const snapshot = buildCommentPositionSnapshot(doc);
  const resolutions = resolveCommentAnchors(snapshot, comments);
  const entries: LocatedCommentEntry[] = [];
  const decorations: Decoration[] = [];
  const docSize = doc.content.size;

  for (const comment of comments) {
    if (comment.parentId !== null || comment.resolved) continue;
    const resolution = resolutions.get(comment.id);
    if (!resolution || resolution.status !== "located") continue;
    const quoteText = comment.anchor.quote.trim().replace(/\s+/g, " ");
    const label =
      quoteText.length > 0
        ? quoteText.slice(0, 24)
        : comment.kind === "document"
          ? "整篇文档"
          : "块评论";

    if (comment.kind === "document") {
      entries.push({
        id: comment.id,
        kind: comment.kind,
        label,
        resolution,
        ranges: [],
        blockRange: null,
      });
      continue;
    }

    if (comment.kind === "block") {
      const block = findTopBlockForTextRange(
        snapshot,
        resolution.from,
        resolution.to,
        comment.anchor.blockOrdinal,
      );
      if (!block) continue;
      if (
        block.pmFrom < 0 ||
        block.pmTo > docSize ||
        block.pmTo <= block.pmFrom
      ) {
        continue;
      }
      const active = comment.id === activeCommentId;
      entries.push({
        id: comment.id,
        kind: comment.kind,
        label,
        resolution,
        ranges: [],
        blockRange: { from: block.pmFrom, to: block.pmTo },
      });
      decorations.push(
        Decoration.node(block.pmFrom, block.pmTo, {
          class: `noteva-comment-block${active ? " is-active" : ""}`,
          "data-comment-id": comment.id,
        }),
      );
      continue;
    }

    const ranges = textRangeToPmRanges(snapshot, resolution.from, resolution.to)
      .filter(
        (range) =>
          range.from >= 0 &&
          range.to <= docSize &&
          range.to > range.from,
      );
    if (ranges.length === 0) continue;
    const active = comment.id === activeCommentId;
    entries.push({
      id: comment.id,
      kind: comment.kind,
      label,
      resolution,
      ranges,
      blockRange: null,
    });
    for (const range of ranges) {
      decorations.push(
        Decoration.inline(range.from, range.to, {
          class: `noteva-comment-mark${active ? " is-active" : ""}`,
          "data-comment-id": comment.id,
        }),
      );
    }
  }

  return {
    decorations:
      decorations.length > 0
        ? DecorationSet.create(doc, decorations)
        : DecorationSet.empty,
    snapshot,
    resolutions,
    entries,
  };
}

export function buildCommentDecorations(
  doc: PMNode,
  comments: CommentRecord[],
  activeCommentId: string | null = null,
): DecorationSet {
  return buildCommentDecorationModel(doc, comments, activeCommentId).decorations;
}

export const CommentDecorations = Extension.create({
  name: "notevaCommentDecorations",
  addProseMirrorPlugins() {
    return [
      new Plugin<DecorationSet>({
        key: commentDecorationsKey,
        state: {
          init: () => DecorationSet.empty,
          apply(tr, previous) {
            const meta = tr.getMeta(commentDecorationsKey) as
              | DecorationSet
              | undefined;
            if (meta) return meta;
            if (tr.docChanged) return previous.map(tr.mapping, tr.doc);
            return previous;
          },
        },
        props: {
          decorations(state) {
            return (
              commentDecorationsKey.getState(state) ?? DecorationSet.empty
            );
          },
        },
      }),
    ];
  },
});
