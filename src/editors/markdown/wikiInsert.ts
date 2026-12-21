import { Fragment, type Node as PMNode } from "@tiptap/pm/model";
import {
  TextSelection,
  type EditorState,
  type Transaction,
} from "@tiptap/pm/state";
import { formatNoteEmbed } from "../../core/noteEmbed";

function trimInlineWhitespace(
  fragment: Fragment,
  side: "start" | "end",
): Fragment {
  const nodes: PMNode[] = [];
  fragment.forEach((node) => nodes.push(node));
  if (side === "start") {
    while (nodes.length > 0 && nodes[0].isText) {
      const node = nodes[0];
      const text = node.text ?? "";
      const stripped = text.replace(/^[ \t]+/, "");
      if (stripped === text) break;
      if (!stripped) {
        nodes.shift();
        continue;
      }
      nodes[0] = node.type.schema.text(stripped, node.marks);
      break;
    }
  } else {
    while (nodes.length > 0 && nodes[nodes.length - 1].isText) {
      const node = nodes[nodes.length - 1];
      const text = node.text ?? "";
      const stripped = text.replace(/[ \t]+$/, "");
      if (stripped === text) break;
      if (!stripped) {
        nodes.pop();
        continue;
      }
      nodes[nodes.length - 1] = node.type.schema.text(stripped, node.marks);
      break;
    }
  }
  return Fragment.fromArray(nodes);
}

/**
 * Delete the trigger text (and any whitespace that would otherwise become a
 * doubled/trailing separator) from a paragraph/heading that is kept in place.
 */
function normalizedDeleteRange(
  parent: PMNode,
  blockPos: number,
  from: number,
  to: number,
  beforeText: string,
  afterText: string,
): [number, number] {
  const start = blockPos + 1;
  const end = start + parent.content.size;
  let delFrom = from;
  let delTo = to;
  const trailingBefore = /[ \t]+$/.exec(beforeText)?.[0].length ?? 0;
  const leadingAfter = /^[ \t]+/.exec(afterText)?.[0].length ?? 0;
  if (!beforeText.trim() && !afterText.trim()) {
    delFrom = start;
    delTo = end;
  } else if (!afterText.trim()) {
    delFrom = from - trailingBefore;
    delTo = to + afterText.length;
  } else if (!beforeText.trim()) {
    delFrom = start;
    delTo = to + leadingAfter;
  } else if (leadingAfter > 0) {
    delTo = to + leadingAfter;
  } else if (trailingBefore > 0) {
    delFrom = from - trailingBefore;
  }
  return [
    Math.max(start, Math.min(delFrom, end)),
    Math.max(start, Math.min(delTo, end)),
  ];
}

/**
 * Build the single transaction that accepts `/嵌入文档` for `note.title`.
 * Returns null when the position is not inside a paragraph/heading or the
 * schema has no `noteEmbed` node (caller falls back to literal text).
 */
export function buildNoteEmbedTransaction(
  state: EditorState,
  from: number,
  to: number,
  target: string,
): Transaction | null {
  if (from < 0 || to < from || to > state.doc.content.size) return null;
  const embedType = state.schema.nodes.noteEmbed;
  if (!embedType) return null;
  const $from = state.doc.resolve(from);
  const $to = state.doc.resolve(to);
  if (!$from.sameParent($to)) return null;
  const parent = $from.parent;
  const blockName = parent.type.name;
  if (blockName !== "paragraph" && blockName !== "heading") return null;
  if ($from.depth < 1) return null;
  const blockPos = $from.before($from.depth);
  const start = blockPos + 1;
  const fromOffset = from - start;
  const toOffset = to - start;
  if (fromOffset < 0 || toOffset > parent.content.size) return null;

  const source = formatNoteEmbed(target);
  const node = embedType.create({
    source,
    target,
    label: null,
    heading: null,
  });
  const beforeText = parent.textBetween(0, fromOffset, undefined, "\ufffc");
  const afterText = parent.textBetween(
    toOffset,
    parent.content.size,
    undefined,
    "\ufffc",
  );
  const container =
    $from.depth >= 2 ? $from.node($from.depth - 1) : null;
  const inListItem =
    container !== null &&
    (container.type.name === "listItem" || container.type.name === "taskItem");

  if (blockName === "heading") {
    if (!beforeText.trim() && !afterText.trim()) {
      const tr = state.tr.replaceWith(
        blockPos,
        blockPos + parent.nodeSize,
        node,
      );
      tr.setSelection(
        TextSelection.near(
          tr.doc.resolve(Math.min(blockPos + 1, tr.doc.content.size)),
        ),
      );
      return tr;
    }
    const [delFrom, delTo] = normalizedDeleteRange(
      parent,
      blockPos,
      from,
      to,
      beforeText,
      afterText,
    );
    const tr = state.tr.delete(delFrom, delTo);
    const insertAt = blockPos + parent.nodeSize - (delTo - delFrom);
    tr.insert(insertAt, node);
    tr.setSelection(
      TextSelection.near(
        tr.doc.resolve(Math.min(insertAt + 1, tr.doc.content.size)),
      ),
    );
    return tr;
  }

  if (inListItem) {
    // A list item keeps its leading paragraph (even when empty); put the card
    // right after it. Serialization folds `- ` + empty paragraph + embed back
    // to `- ![[...]]`.
    const [delFrom, delTo] = normalizedDeleteRange(
      parent,
      blockPos,
      from,
      to,
      beforeText,
      afterText,
    );
    const tr = state.tr.delete(delFrom, delTo);
    const insertAt = blockPos + parent.nodeSize - (delTo - delFrom);
    tr.insert(insertAt, node);
    tr.setSelection(
      TextSelection.near(
        tr.doc.resolve(Math.min(insertAt + 1, tr.doc.content.size)),
      ),
    );
    return tr;
  }

  // Generic paragraph (document root, blockquote, table cell, …): split the
  // text around the trigger into before/card/after blocks, trimming the
  // horizontal whitespace that hugged the trigger.
  const beforeFragment = trimInlineWhitespace(
    parent.content.cut(0, fromOffset),
    "end",
  );
  const afterFragment = trimInlineWhitespace(
    parent.content.cut(toOffset, parent.content.size),
    "start",
  );
  const beforeNode =
    beforeFragment.size > 0
      ? parent.type.create(parent.attrs, beforeFragment)
      : null;
  const afterNode =
    afterFragment.size > 0
      ? parent.type.create(parent.attrs, afterFragment)
      : null;
  const replacement: PMNode[] = [];
  if (beforeNode) replacement.push(beforeNode);
  replacement.push(node);
  if (afterNode) replacement.push(afterNode);
  const tr = state.tr.replaceWith(
    blockPos,
    blockPos + parent.nodeSize,
    replacement,
  );
  const cardStart = blockPos + (beforeNode ? beforeNode.nodeSize : 0);
  let selectionPos: number;
  if (afterNode) selectionPos = cardStart + node.nodeSize + 1;
  else if (beforeNode) selectionPos = cardStart - 1;
  else selectionPos = cardStart + 1;
  tr.setSelection(
    TextSelection.near(
      tr.doc.resolve(
        Math.min(Math.max(selectionPos, 0), tr.doc.content.size),
      ),
    ),
  );
  return tr;
}
