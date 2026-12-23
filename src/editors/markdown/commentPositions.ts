/**
 * ProseMirror <-> flattened comment text mapping.
 *
 * The anchoring algorithm works on a plain-text snapshot where top-level
 * blocks and nested blocks are separated by "\n" and `hardBreak` renders as a
 * newline too. This module builds that snapshot while keeping enough position
 * data to map text offsets back onto ProseMirror positions for decorations,
 * hover hit-testing, locating and margin markers.
 */
import type { Node as PMNode } from "@tiptap/pm/model";
import {
  createDocumentAnchor,
  extractBlockAnchor,
  extractSelectionAnchor,
  type AnchorBlock,
  type AnchorSnapshot,
  type CommentAnchor,
} from "../../core/commentAnchor";

export interface CommentUnit {
  pmFrom: number;
  pmTo: number;
  textFrom: number;
  textTo: number;
}

export interface CommentTextblockMap {
  /** Absolute PM position of the textblock node. */
  pmFrom: number;
  /** Absolute PM end position of the textblock node (exclusive). */
  pmTo: number;
  textFrom: number;
  textTo: number;
  units: CommentUnit[];
}

export interface CommentTopBlockMap {
  ordinal: number;
  pmFrom: number;
  pmTo: number;
  textFrom: number;
  textTo: number;
  type: string;
  text: string;
  units: CommentUnit[];
  textblocks: CommentTextblockMap[];
}

export interface CommentPositionSnapshot extends AnchorSnapshot {
  topBlocks: CommentTopBlockMap[];
  textblocks: CommentTextblockMap[];
}

function isSeparatedBlock(node: PMNode): boolean {
  return node.isBlock;
}

/**
 * Build the flattened snapshot and its PM position maps.
 * Separators introduced between blocks have no PM position of their own.
 */
export function buildCommentPositionSnapshot(
  doc: PMNode,
): CommentPositionSnapshot {
  let text = "";
  const topBlocks: CommentTopBlockMap[] = [];
  const allTextblocks: CommentTextblockMap[] = [];

  const emitUnit = (
    pmFrom: number,
    pmTo: number,
    value: string,
  ): CommentUnit => {
    const textFrom = text.length;
    text += value;
    return { pmFrom, pmTo, textFrom, textTo: text.length };
  };

  const walkInline = (textblock: PMNode, absFrom: number, units: CommentUnit[]) => {
    const textFrom = text.length;
    let offset = 0;
    textblock.forEach((child) => {
      const childAbs = absFrom + 1 + offset;
      if (child.isText) {
        const value = child.text ?? "";
        if (value.length > 0) {
          units.push(emitUnit(childAbs, childAbs + value.length, value));
        }
      } else if (child.type.name === "hardBreak") {
        units.push(emitUnit(childAbs, childAbs + 1, "\n"));
      }
      offset += child.nodeSize;
    });
    const map: CommentTextblockMap = {
      pmFrom: absFrom,
      pmTo: absFrom + textblock.nodeSize,
      textFrom,
      textTo: text.length,
      units: [],
    };
    // Only keep units that belong to this textblock.
    map.units = units.filter(
      (unit) => unit.pmFrom >= absFrom && unit.pmTo <= map.pmTo,
    );
    allTextblocks.push(map);
    return map;
  };

  const walkBlock = (
    block: PMNode,
    absFrom: number,
    blockTextblocks: CommentTextblockMap[],
    blockUnits: CommentUnit[],
  ) => {
    let first = true;
    let offset = 0;
    block.forEach((child) => {
      const childAbs = absFrom + 1 + offset;
      if (!first && isSeparatedBlock(block)) {
        text += "\n";
      }
      first = false;
      if (child.isTextblock) {
        const startIndex = blockUnits.length;
        const map = walkInline(child, childAbs, blockUnits);
        blockUnits.splice(startIndex);
        blockUnits.push(...map.units);
        blockTextblocks.push(map);
      } else if (child.isBlock) {
        const before = blockUnits.length;
        const nestedTextblocks: CommentTextblockMap[] = [];
        walkBlock(child, childAbs, nestedTextblocks, blockUnits);
        blockTextblocks.push(...nestedTextblocks);
        if (blockUnits.length < before) blockUnits.splice(before);
      } else if (child.isText) {
        const value = child.text ?? "";
        if (value.length > 0) {
          blockUnits.push(emitUnit(childAbs, childAbs + value.length, value));
        }
      } else if (child.type.name === "hardBreak") {
        blockUnits.push(emitUnit(childAbs, childAbs + 1, "\n"));
      }
      offset += child.nodeSize;
    });
  };

  let topOffset = 0;
  doc.forEach((node, offset) => {
    void topOffset;
    if (topBlocks.length > 0) text += "\n";
    const textFrom = text.length;
    const blockUnits: CommentUnit[] = [];
    const blockTextblocks: CommentTextblockMap[] = [];
    if (node.isTextblock) {
      walkInline(node, offset, blockUnits);
      const map = allTextblocks[allTextblocks.length - 1];
      if (map) blockTextblocks.push(map);
    } else if (node.isBlock) {
      walkBlock(node, offset, blockTextblocks, blockUnits);
    }
    topBlocks.push({
      ordinal: topBlocks.length,
      pmFrom: offset,
      pmTo: offset + node.nodeSize,
      textFrom,
      textTo: text.length,
      type: node.type.name,
      text: text.slice(textFrom, text.length),
      units: blockUnits,
      textblocks: blockTextblocks,
    });
    topOffset = offset + node.nodeSize;
  });

  const blocks: AnchorBlock[] = topBlocks.map((block) => ({
    from: block.textFrom,
    to: block.textTo,
    type: block.type,
    text: block.text,
  }));

  return { text, blocks, topBlocks, textblocks: allTextblocks };
}

export function buildAnchorSnapshot(doc: PMNode): AnchorSnapshot {
  const full = buildCommentPositionSnapshot(doc);
  return { text: full.text, blocks: full.blocks };
}

function offsetWithinTextblock(
  textblock: CommentTextblockMap,
  offset: number,
): number {
  const units = textblock.units;
  if (units.length === 0) return textblock.pmFrom + 1;
  for (const unit of units) {
    if (offset >= unit.textFrom && offset <= unit.textTo) {
      return unit.pmFrom + (offset - unit.textFrom);
    }
  }
  const first = units[0];
  const last = units[units.length - 1];
  if (offset <= first.textFrom) return first.pmFrom;
  if (offset >= last.textTo) return last.pmTo;
  return last.pmTo;
}

function posWithinTextblock(
  textblock: CommentTextblockMap,
  pos: number,
): number {
  if (pos <= textblock.pmFrom) return textblock.textFrom;
  if (pos >= textblock.pmTo) return textblock.textTo;
  const units = textblock.units;
  if (units.length === 0) return textblock.textFrom;
  for (const unit of units) {
    if (pos >= unit.pmFrom && pos <= unit.pmTo) {
      return unit.textFrom + (pos - unit.pmFrom);
    }
  }
  const first = units[0];
  const last = units[units.length - 1];
  if (pos <= first.pmFrom) return first.textFrom;
  if (pos >= last.pmTo) return last.textTo;
  // Position lands between units (e.g. on an ignored inline leaf): use the
  // closest preceding unit's end.
  let result = first.textFrom;
  for (const unit of units) {
    if (unit.pmTo <= pos) result = unit.textTo;
  }
  return result;
}

export function pmPosToTextOffset(
  snapshot: CommentPositionSnapshot,
  pmPos: number,
): number {
  const blocks = snapshot.topBlocks;
  if (blocks.length === 0) return 0;
  for (const block of blocks) {
    if (pmPos < block.pmFrom || pmPos > block.pmTo) continue;
    if (pmPos <= block.pmFrom) return block.textFrom;
    if (pmPos >= block.pmTo) return block.textTo;
    const textblock = block.textblocks.find(
      (tb) => pmPos >= tb.pmFrom && pmPos <= tb.pmTo,
    );
    if (textblock) return posWithinTextblock(textblock, pmPos);
    const units = block.units;
    if (units.length > 0) {
      for (const unit of units) {
        if (pmPos >= unit.pmFrom && pmPos <= unit.pmTo) {
          return unit.textFrom + (pmPos - unit.pmFrom);
        }
      }
      const last = units[units.length - 1];
      if (pmPos >= last.pmTo) return last.textTo;
      const first = units[0];
      if (pmPos <= first.pmFrom) return first.textFrom;
    }
    return block.textFrom;
  }
  return pmPos < 0 ? 0 : snapshot.text.length;
}

export function pmRangeToTextRange(
  snapshot: CommentPositionSnapshot,
  from: number,
  to: number,
): { from: number; to: number } | null {
  const start = pmPosToTextOffset(snapshot, Math.min(from, to));
  const end = pmPosToTextOffset(snapshot, Math.max(from, to));
  if (end <= start) return null;
  return { from: start, to: end };
}

export function pmSelectionToAnchor(
  doc: PMNode,
  from: number,
  to: number,
): CommentAnchor | null {
  const snapshot = buildCommentPositionSnapshot(doc);
  const range = pmRangeToTextRange(snapshot, from, to);
  if (!range) return null;
  return extractSelectionAnchor(snapshot.text, range.from, range.to);
}

export function pmBlockToAnchor(
  doc: PMNode,
  blockOrdinal: number,
): CommentAnchor | null {
  return extractBlockAnchor(buildAnchorSnapshot(doc), blockOrdinal);
}

export function pmDocumentToAnchor(): CommentAnchor {
  return createDocumentAnchor();
}

export interface PmTextRange {
  from: number;
  to: number;
  textblockFrom: number;
  textblockTo: number;
}

/**
 * Split a snapshot text range into per-textblock PM ranges. Inline
 * decorations are only ever created inside a single textblock.
 */
export function textRangeToPmRanges(
  snapshot: CommentPositionSnapshot,
  from: number,
  to: number,
): PmTextRange[] {
  const ranges: PmTextRange[] = [];
  if (to <= from) return ranges;
  for (const block of snapshot.topBlocks) {
    if (block.textTo <= from || block.textFrom >= to) continue;
    for (const tb of block.textblocks) {
      const start = Math.max(from, tb.textFrom, block.textFrom);
      const end = Math.min(to, tb.textTo, block.textTo);
      if (end <= start || tb.units.length === 0) continue;
      const pmFrom = offsetWithinTextblock(tb, start);
      const pmTo = offsetWithinTextblock(tb, end);
      if (pmTo <= pmFrom) continue;
      ranges.push({
        from: pmFrom,
        to: pmTo,
        textblockFrom: tb.pmFrom,
        textblockTo: tb.pmTo,
      });
    }
  }
  return ranges;
}

export function textOffsetToPmPos(
  snapshot: CommentPositionSnapshot,
  offset: number,
): number | null {
  if (snapshot.topBlocks.length === 0) return null;
  if (offset >= snapshot.text.length) {
    const last = snapshot.topBlocks[snapshot.topBlocks.length - 1];
    return last.pmTo;
  }
  for (const block of snapshot.topBlocks) {
    if (offset < block.textFrom || offset > block.textTo) continue;
    for (const tb of block.textblocks) {
      if (offset >= tb.textFrom && offset <= tb.textTo && tb.units.length > 0) {
        return offsetWithinTextblock(tb, offset);
      }
    }
    const first = block.units[0];
    if (first) return first.pmFrom;
    return block.pmFrom;
  }
  const first = snapshot.topBlocks[0];
  return first ? first.pmFrom : null;
}

export function findTopBlockForTextRange(
  snapshot: CommentPositionSnapshot,
  from: number,
  to: number,
  preferredOrdinal?: number,
): CommentTopBlockMap | null {
  if (snapshot.topBlocks.length === 0) return null;
  if (
    preferredOrdinal !== undefined &&
    preferredOrdinal >= 0 &&
    preferredOrdinal < snapshot.topBlocks.length
  ) {
    const preferred = snapshot.topBlocks[preferredOrdinal];
    if (
      preferred.textFrom <= from &&
      (from < preferred.textTo ||
        (from === preferred.textFrom && from === preferred.textTo) ||
        from <= preferred.textTo)
    ) {
      return preferred;
    }
  }
  for (const block of snapshot.topBlocks) {
    if (from >= block.textFrom && from <= block.textTo) return block;
  }
  for (const block of snapshot.topBlocks) {
    if (block.textTo > from && block.textFrom < to) return block;
  }
  return snapshot.topBlocks[0];
}

/** Find the top-level block ordinal containing a PM position. */
export function topLevelBlockAtPos(
  doc: PMNode,
  pmPos: number,
): { ordinal: number; from: number; to: number; node: PMNode } | null {
  let found: { ordinal: number; from: number; to: number; node: PMNode } | null =
    null;
  let ordinal = 0;
  doc.forEach((node, offset) => {
    if (found) return;
    if (pmPos >= offset && pmPos <= offset + node.nodeSize) {
      found = {
        ordinal,
        from: offset,
        to: offset + node.nodeSize,
        node,
      };
    }
    ordinal += 1;
  });
  return found;
}
