import type {
  BlockCommand,
  BlockCommandPlan,
  BlockInfo,
  DocRange,
  EditAction,
  EditInsertPlan,
  EnterAction,
  MarkRangeState,
  RangeEdit,
  TextBlock,
  TextDocument,
  ToggleMarkPlan,
} from "./types";
import { blockEnd } from "./ranges";

function pair(from: number, to: number): DocRange {
  return { from: Math.min(from, to), to: Math.max(from, to) };
}

export function findBlockAt(
  doc: TextDocument,
  pos: number,
): { block: TextBlock; index: number } | null {
  for (let i = 0; i < doc.blocks.length; i += 1) {
    const block = doc.blocks[i];
    if (pos >= block.from && pos <= blockEnd(block)) {
      return { block, index: i };
    }
  }
  return null;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}
function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Start of the Unicode code point immediately before `pos` within the block. */
function prevCodePointStart(text: string, local: number): number {
  if (local <= 0) return 0;
  let start = local - 1;
  if (
    start > 0 &&
    isLowSurrogate(text.charCodeAt(start)) &&
    isHighSurrogate(text.charCodeAt(start - 1))
  ) {
    start -= 1;
  }
  return start;
}

/** End of the Unicode code point starting at `local` within the block. */
function nextCodePointEnd(text: string, local: number): number {
  if (local >= text.length) return text.length;
  let end = local + 1;
  if (
    end < text.length &&
    isHighSurrogate(text.charCodeAt(local)) &&
    isLowSurrogate(text.charCodeAt(end))
  ) {
    end += 1;
  }
  return end;
}

/**
 * Plan replacing every range with `text` (insert-at-ranges). Edits are in
 * document order; `carets` are final-document positions after the inserted text.
 */
export function planInsertRanges(
  ranges: readonly DocRange[],
  text: string,
): EditInsertPlan {
  const ordered = ranges
    .map((range) => pair(range.from, range.to))
    .sort((a, b) => a.from - b.from || a.to - b.to);
  const edits: RangeEdit[] = [];
  const carets: number[] = [];
  let delta = 0;
  for (const range of ordered) {
    edits.push({ from: range.from, to: range.to, insert: text });
    carets.push(range.from + delta + text.length);
    delta += text.length - (range.to - range.from);
  }
  return { edits, carets };
}

function actionStart(action: EditAction): number {
  return action.kind === "delete" ? action.from : action.pos;
}

function sortDescending(actions: EditAction[]): EditAction[] {
  return actions.sort((a, b) => actionStart(b) - actionStart(a));
}

export function planBackspaceRanges(
  doc: TextDocument,
  ranges: readonly DocRange[],
): EditAction[] {
  const actions: EditAction[] = [];
  const docStart = doc.blocks.length ? doc.blocks[0].from : 0;
  const lastBlock = doc.blocks[doc.blocks.length - 1];
  const docEnd = lastBlock ? blockEnd(lastBlock) : 0;
  for (const raw of ranges) {
    const range = pair(raw.from, raw.to);
    if (range.from !== range.to) {
      actions.push({ kind: "delete", from: range.from, to: range.to });
      continue;
    }
    const pos = range.from;
    if (pos <= docStart || pos <= 0 || pos > docEnd) continue;
    const hit = findBlockAt(doc, pos);
    if (!hit) continue;
    if (pos === hit.block.from) {
      if (hit.index === 0) continue;
      actions.push({ kind: "joinBackward", pos });
      continue;
    }
    const local = pos - hit.block.from;
    const start = prevCodePointStart(hit.block.text, local);
    actions.push({
      kind: "delete",
      from: hit.block.from + start,
      to: pos,
    });
  }
  return sortDescending(actions);
}

export function planDeleteRanges(
  doc: TextDocument,
  ranges: readonly DocRange[],
): EditAction[] {
  const actions: EditAction[] = [];
  const lastBlock = doc.blocks[doc.blocks.length - 1];
  const docEnd = lastBlock ? blockEnd(lastBlock) : 0;
  for (const raw of ranges) {
    const range = pair(raw.from, raw.to);
    if (range.from !== range.to) {
      actions.push({ kind: "delete", from: range.from, to: range.to });
      continue;
    }
    const pos = range.from;
    if (pos < 0 || pos >= docEnd) continue;
    const hit = findBlockAt(doc, pos);
    if (!hit) continue;
    const end = blockEnd(hit.block);
    if (pos === end) {
      if (hit.index >= doc.blocks.length - 1) continue;
      actions.push({ kind: "joinForward", pos });
      continue;
    }
    const local = pos - hit.block.from;
    const next = nextCodePointEnd(hit.block.text, local);
    actions.push({
      kind: "delete",
      from: pos,
      to: hit.block.from + next,
    });
  }
  return sortDescending(actions);
}

/**
 * Plan Enter across ranges: code blocks insert "\n", table cells are skipped,
 * text blocks split at the range end. Actions are in descending position order.
 */
export function planEnterRanges(
  doc: TextDocument,
  ranges: readonly DocRange[],
): EnterAction[] {
  const actions: EnterAction[] = [];
  for (const raw of ranges) {
    const range = pair(raw.from, raw.to);
    const hit = findBlockAt(doc, range.to);
    if (!hit) {
      actions.push({ kind: "skip", from: range.from, to: range.to });
      continue;
    }
    const kind = hit.block.kind ?? "text";
    if (kind === "table" || kind === "atomic") {
      actions.push({ kind: "skip", from: range.from, to: range.to });
      continue;
    }
    if (kind === "code") {
      actions.push({
        kind: "insertText",
        from: range.from,
        to: range.to,
        text: "\n",
      });
      continue;
    }
    actions.push({
      kind: "split",
      from: range.from,
      to: range.to,
      blockIndex: hit.index,
    });
  }
  const start = (action: EnterAction) =>
    action.kind === "insertText" ? action.from : action.from;
  return actions.sort((a, b) => start(b) - start(a));
}

export function planSoftBreak(ranges: readonly DocRange[]): EditInsertPlan {
  return planInsertRanges(ranges, "\n");
}

/**
 * "All or nothing" mark toggle: when every non-empty range already has the
 * mark, remove it from all of them; otherwise add it to the non-empty ranges
 * that lack it. Empty cursors never participate.
 */
export function planToggleMarkTargets(
  states: readonly MarkRangeState[],
): ToggleMarkPlan {
  const active = states
    .filter((state) => !state.empty && state.from < state.to)
    .map((state) => ({ from: state.from, to: state.to, hasMark: state.hasMark }));
  if (!active.length) return { mode: "noop", targets: [] };
  if (active.every((state) => state.hasMark)) {
    return { mode: "remove", targets: active.map(({ from, to }) => ({ from, to })) };
  }
  return {
    mode: "add",
    targets: active
      .filter((state) => !state.hasMark)
      .map(({ from, to }) => ({ from, to })),
  };
}

function overlapsBlock(range: DocRange, block: BlockInfo): boolean {
  return range.from <= block.to && range.to >= block.from;
}

/**
 * Deduplicate the blocks covered by ranges and drop those that cannot take
 * the command (tables, code blocks, atomic blocks). If every covered block is
 * unsupported the plan reports `allUnsupported` so callers can show the toast
 * without modifying the document.
 */
export function planBlockCommandTargets(
  blocks: readonly BlockInfo[],
  ranges: readonly DocRange[],
  command: BlockCommand,
): BlockCommandPlan {
  const covered: BlockInfo[] = [];
  const seen = new Set<number>();
  for (const raw of ranges) {
    const range = pair(raw.from, raw.to);
    for (const block of blocks) {
      if (seen.has(block.pos) || !overlapsBlock(range, block)) continue;
      seen.add(block.pos);
      covered.push(block);
    }
  }
  covered.sort((a, b) => a.pos - b.pos);
  const targets: BlockInfo[] = [];
  const unsupported: BlockInfo[] = [];
  for (const block of covered) {
    const skip =
      block.type === "table" ||
      block.type === "codeBlock" ||
      block.type === "atomic";
    const quoteUnsupported =
      command === "codeBlock" && block.type === "blockquote";
    if (skip || quoteUnsupported) unsupported.push(block);
    else targets.push(block);
  }
  return {
    targets,
    unsupported,
    allUnsupported: covered.length > 0 && targets.length === 0,
  };
}
