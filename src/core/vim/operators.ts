import {
  buildLinewiseRegisterText,
  clampNormalPosition,
  codeLineRange,
  lineIndexAtPosition,
  firstNonBlank,
} from "./buffer";
import {
  computeMotion,
  landingAfterDelete,
  resolveVerticalTarget,
  type MotionResult,
} from "./motions";
import { findTextObject } from "./textObjects";
import type {
  VimBuffer,
  VimEffect,
  VimLastChange,
  VimMode,
  VimMotionSpec,
  VimOperator,
  VimState,
  VimTextObjectSpec,
} from "./types";
import { VIM_HINTS } from "./types";

export interface OperatorTarget {
  from: number;
  to: number;
  text: string;
  linewise: boolean;
  lineIndexes?: number[];
  /** Target descriptor recorded in lastChange. */
  source:
    | { type: "motion"; motion: string; count: number }
    | { type: "textObject"; spec: VimTextObjectSpec; count?: number }
    | { type: "same-line"; count?: number };
  message?: string;
  /** For ap when successor empty paragraph is included. */
  paragraphIncludeNext?: boolean;
}

function linewiseTextForRegister(line: VimBuffer["lines"][number]): string {
  return line.kind === "atom" ? "" : line.text;
}

function rangeText(buffer: VimBuffer, from: number, to: number): string {
  if (to <= from) return "";
  let out = "";
  for (const line of buffer.lines) {
    if (line.kind === "atom") continue;
    const a = Math.max(from, line.from);
    const b = Math.min(to, line.to);
    if (b <= a) continue;
    out += line.text.slice(a - line.from, b - line.from);
    if (to > line.to) out += "\n";
  }
  // Strip the trailing newline added when range ends exactly at a line end.
  return out.replace(/\n$/, "");
}

export function operatorTargetFromMotion(
  buffer: VimBuffer,
  startPos: number,
  _op: VimOperator,
  motion: string,
  count: number,
  findChar?: string,
): OperatorTarget {
  const result: MotionResult = computeMotion(buffer, startPos, motion, count, {
    findChar,
    visual: false,
  });
  if (result.message) {
    return {
      from: startPos,
      to: startPos,
      text: "",
      linewise: false,
      source: { type: "motion", motion, count },
      message: result.message,
    };
  }
  // `dd`/`cc`/`yy` use the same-line target and are handled before this path.
  if (!result.range) {
    return {
      from: startPos,
      to: startPos,
      text: "",
      linewise: false,
      source: { type: "motion", motion, count },
    };
  }
  const { from, to, linewise } = result.range;
  if (linewise) {
    const lineIndex = lineIndexAtPosition(buffer.lines, startPos);
    const targetIndex = result.targetLineIndex ?? result.lineIndex;
    const lo = Math.min(lineIndex, targetIndex);
    const hi = Math.max(lineIndex, targetIndex);
    const lineIndexes: number[] = [];
    for (let i = lo; i <= hi; i += 1) lineIndexes.push(i);
    const first = buffer.lines[lo];
    const last = buffer.lines[hi];
    const codeRange =
      first.code && last.code && first.code.nodeFrom === last.code.nodeFrom
        ? codeLineRange(buffer.lines, lo, hi)
        : null;
    if (codeRange) {
      return {
        from: codeRange.from,
        to: codeRange.to,
        text: buildLinewiseRegisterText(buffer.lines, lo, hi),
        linewise: true,
        lineIndexes,
        source: { type: "motion", motion, count },
      };
    }
    if (buffer.lines.length === hi - lo + 1 && buffer.lines.length === 1) {
      return {
        from: first.from,
        to: first.to,
        text: buildLinewiseRegisterText(buffer.lines, lo, hi),
        linewise: true,
        lineIndexes,
        source: { type: "motion", motion, count },
      };
    }
    return {
      from: first.textblockFrom,
      to: last.textblockTo,
      text: buildLinewiseRegisterText(buffer.lines, lo, hi),
      linewise: true,
      lineIndexes,
      source: { type: "motion", motion, count },
    };
  }
  void from;
  void to;
  void clampNormalPosition;
  return {
    from,
    to,
    text: rangeText(buffer, from, to),
    linewise: false,
    source: { type: "motion", motion, count },
  };
}

export function operatorTargetFromTextObject(
  buffer: VimBuffer,
  pos: number,
  spec: VimTextObjectSpec,
  count: number,
): OperatorTarget {
  const range = findTextObject(buffer, pos, spec);
  if (!range) {
    return {
      from: pos,
      to: pos,
      text: "",
      linewise: false,
      source: { type: "textObject", spec, count },
      message: VIM_HINTS.noTextObject,
    };
  }
  return {
    from: range.from,
    to: range.to,
    text: range.text,
    linewise: range.linewise,
    source: { type: "textObject", spec, count },
    paragraphIncludeNext:
      range.kind === "para-a" && range.linewise,
  };
}

export function operatorTargetSameLine(
  buffer: VimBuffer,
  pos: number,
  count: number,
): OperatorTarget {
  const lineIndex = lineIndexAtPosition(buffer.lines, pos);
  const line = buffer.lines[lineIndex];
  if (!line || line.kind === "atom" || line.table) {
    return {
      from: pos,
      to: pos,
      text: "",
      linewise: false,
      source: { type: "same-line", count },
      message: VIM_HINTS.unsupportedBlock,
    };
  }
  const lo = lineIndex;
  const hi = Math.min(buffer.lines.length - 1, lineIndex + count - 1);
  const lines = buffer.lines.slice(lo, hi + 1);
  if (lines.some((l) => l.kind === "atom" || l.table)) {
    return {
      from: pos,
      to: pos,
      text: "",
      linewise: false,
      source: { type: "same-line", count },
      message: VIM_HINTS.unsupportedBlock,
    };
  }
  if (lines.every((l) => l.kind === "code_line")) {
    const range = codeLineRange(buffer.lines, lo, hi);
    if (range) {
      return {
        from: range.from,
        to: range.to,
        text: buildLinewiseRegisterText(buffer.lines, lo, hi),
        linewise: true,
        lineIndexes: lines.map((l) => l.index),
        source: { type: "same-line", count },
      };
    }
  }
  // A document with a single textblock never loses its only node: dd/cc
  // clear its text content instead of deleting the block.
  if (buffer.lines.length === 1) {
    return {
      from: line.from,
      to: line.to,
      text: linewiseTextForRegister(line),
      linewise: true,
      lineIndexes: [lineIndex],
      source: { type: "same-line", count },
    };
  }
  if (line.kind === "list_para") {
    const from = line.blockFrom;
    const to = line.blockTo;
    const contained = buffer.lines.filter(
      (l) => l.textblockFrom >= from && l.textblockTo <= to,
    );
    return {
      from,
      to,
      text: contained.map((l) => linewiseTextForRegister(l)).join("\n"),
      linewise: true,
      lineIndexes: lines.map((l) => l.index),
      source: { type: "same-line", count },
    };
  }
  const first = lines[0];
  const last = lines[lines.length - 1];
  return {
    from: first.textblockFrom,
    to: last.textblockTo,
    text: buildLinewiseRegisterText(buffer.lines, lo, hi),
    linewise: true,
    lineIndexes: lines.map((l) => l.index),
    source: { type: "same-line", count },
  };
}

export function linewiseDeleteCursor(
  buffer: VimBuffer,
  lineIndexes: number[],
): number {
  if (lineIndexes.length === 0) return buffer.cursor;
  const first = Math.min(...lineIndexes);
  const last = Math.max(...lineIndexes);
  // Deleting the only block: land at its start (block remains empty).
  if (buffer.lines.length <= lineIndexes.length) {
    return buffer.lines[first]?.from ?? 1;
  }
  return landingAfterDelete(buffer, first, last);
}

export function operatorLastChange(
  target: OperatorTarget,
  op: VimOperator,
): VimLastChange | null {
  if (op === "y" || op === ">" || op === "<") return null;
  if (target.source.type === "textObject") {
    return {
      kind: "operator",
      op,
      target: { type: "textObject", spec: target.source.spec },
      // Counts with text objects are rejected before reaching here.
      count: 1,
    };
  }
  if (target.source.type === "motion") {
    return {
      kind: "operator",
      op,
      target: {
        type: "motion",
        motion: target.source.motion as VimMotionSpec,
      },
      count: target.source.count,
    };
  }
  return {
    kind: "operator",
    op,
    target: { type: "same-line" },
    count: target.source.count ?? 1,
  };
}

export interface ApplyOperatorOptions {
  /** Visual operations never update lastChange. */
  fromVisual?: boolean;
  visualMode?: VimMode;
  /** For visual selections, count is always 1. */
  visualAnchor?: number;
}

export interface ApplyOperatorResult {
  state: VimState;
  effects: VimEffect[];
}

function cleanPending(state: VimState): VimState {
  return {
    ...state,
    pending: null,
    prefix: null,
    count: "",
  };
}

export function applyOperator(
  state: VimState,
  buffer: VimBuffer,
  op: VimOperator,
  target: OperatorTarget,
  options: ApplyOperatorOptions = {},
): ApplyOperatorResult {
  const next = cleanPending(state);
  const effects: VimEffect[] = [];

  if (target.message) {
    return {
      state: {
        ...next,
        mode: next.mode === "insert" ? "normal" : options.fromVisual ? "normal" : next.mode,
        hint: target.message,
      },
      effects: [{ kind: "hint", message: target.message }],
    };
  }

  if (op === "y") {
    if (target.to > target.from || (target.linewise && target.text.length > 0)) {
      next.register = { text: target.text, linewise: target.linewise };
      effects.push({ kind: "yank", text: target.text, linewise: target.linewise });
    }
    if (options.fromVisual) {
      next.mode = "normal";
      next.visualAnchor = null;
      effects.push({ kind: "exitVisual", pos: target.from });
    }
    return { state: next, effects };
  }

  if (op === ">" || op === "<") {
    if (target.lineIndexes && target.lineIndexes.length > 0) {
      const lines = target.lineIndexes
        .map((i) => buffer.lines[i])
        .filter(Boolean);
      const hasTable = lines.some((l) => l.table);
      if (hasTable) {
        return {
          state: { ...next, hint: VIM_HINTS.unsupportedBlock },
          effects: [{ kind: "hint", message: VIM_HINTS.unsupportedBlock }],
        };
      }
      const kinds = new Set(
        lines.map((l) =>
          l.kind === "code_line"
            ? "code"
            : l.inListItem
              ? "list"
              : l.kind === "heading"
                ? "quote"
                : "quote",
        ),
      );
      const kindHint = kinds.size === 1 ? [...kinds][0] : "mixed";
      effects.push({
        kind: "blockOp",
        op,
        from: Math.min(...lines.map((l) => l.textblockFrom)),
        to: Math.max(...lines.map((l) => l.textblockTo)),
        lineIndexes: target.lineIndexes,
        kindHint: kindHint as "quote" | "list" | "code" | "mixed",
      });
      next.mode = "normal";
      next.visualAnchor = null;
      return { state: next, effects };
    }
    return { state: next, effects };
  }

  // d / c. Empty target ranges do not dispatch and do not touch the register.
  if (target.to <= target.from) {
    return { state: next, effects };
  }

  next.register = { text: target.text, linewise: target.linewise };
  const lineIndexes = target.lineIndexes;
  const singleLineIndex =
    target.linewise && lineIndexes && lineIndexes.length === 1
      ? lineIndexes[0]
      : null;
  const cursor =
    op === "c" && target.linewise && lineIndexes && lineIndexes.length > 0
      ? singleLineIndex !== null
        ? buffer.lines[singleLineIndex]?.from ?? target.from
        : target.from
      : target.linewise && lineIndexes && lineIndexes.length > 0
        ? linewiseDeleteCursor(buffer, lineIndexes)
        : Math.min(target.from, target.to);

  if (op === "c") {
    next.mode = "insert";
    next.visualAnchor = null;
    next.insertSession = {
      text: "",
      count: 1,
      entry: "c",
      startPos: cursor,
    };
    effects.push({
      kind: "deleteRange",
      from: target.from,
      to: target.to,
      linewise: target.linewise,
      text: target.text,
      cursor,
      enterInsert: true,
      count: 1,
    });
    effects.push({ kind: "enterInsert", pos: cursor, entry: "c" });
    return { state: next, effects };
  }

  next.mode = "normal";
  next.visualAnchor = null;
  effects.push({
    kind: "deleteRange",
    from: target.from,
    to: target.to,
    linewise: target.linewise,
    text: target.text,
    cursor,
    count: 1,
  });
  return { state: next, effects };
}

export function operatorLinesForVertical(
  buffer: VimBuffer,
  startPos: number,
  delta: 1 | -1,
  count: number,
): number[] {
  const start = lineIndexAtPosition(buffer.lines, startPos);
  const target = resolveVerticalTarget(buffer, buffer.lines[start], delta, count);
  const lo = Math.min(start, target);
  const hi = Math.max(start, target);
  const out: number[] = [];
  for (let i = lo; i <= hi; i += 1) out.push(i);
  return out;
}

export { firstNonBlank };
