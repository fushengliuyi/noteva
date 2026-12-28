import {
  buildLinewiseRegisterText,
  clampNormalPosition,
  lineAt,
  lineIndexAtPosition,
} from "./buffer";
import { computeMotion } from "./motions";
import {
  applyOperator,
  linewiseDeleteCursor,
  operatorLastChange,
  operatorTargetFromMotion,
  operatorTargetFromTextObject,
  operatorTargetSameLine,
} from "./operators";
import type {
  VimBuffer,
  VimEffect,
  VimLastChange,
  VimState,
  VimTextObjectSpec,
} from "./types";
import { cloneLastChange, cloneVimState, VIM_HINTS } from "./types";

function swapCase(text: string): string {
  let out = "";
  for (const ch of text) {
    const lower = ch.toLowerCase();
    const upper = ch.toUpperCase();
    out += ch === lower && ch !== upper ? upper : lower;
  }
  return out;
}

export interface SimpleEditResult {
  state: VimState;
  effects: VimEffect[];
}

/**
 * Build the effects for a single-key / double-key simple edit. Shared by the
 * reducer (`x`, `X`, `r`, `~`, `J`, `p`, `P`, `>>`, `<<`) and by `.` replay so
 * both paths produce identical transactions.
 */
export function buildSimpleEdit(
  state: VimState,
  buffer: VimBuffer,
  key: string,
  count: number,
  char?: string,
): SimpleEditResult {
  const next = cloneVimState(state);
  next.pending = null;
  next.prefix = null;
  next.count = "";
  next.mode = "normal";
  next.visualAnchor = null;
  next.insertSession = null;
  next.hint = null;
  const effects: VimEffect[] = [];

  const pos = clampNormalPosition(lineAt(buffer.lines, buffer.cursor), buffer.cursor);
  const lineIndex = lineIndexAtPosition(buffer.lines, pos);
  const line = buffer.lines[lineIndex];
  if (!line) {
    return { state: next, effects: [{ kind: "noop" }] };
  }
  const isAtom = line.kind === "atom";
  const isTable = !!line.table;

  const recordSimple = (k: string, c: number, ch?: string) => {
    const change: VimLastChange = ch
      ? { kind: "simple", key: k, count: c, char: ch }
      : { kind: "simple", key: k, count: c };
    next.lastChange = change;
  };

  switch (key) {
    case "x": {
      if (isAtom) {
        next.hint = VIM_HINTS.unsupportedBlock;
        effects.push({ kind: "hint", message: VIM_HINTS.unsupportedBlock });
        break;
      }
      const from = pos;
      const to = Math.min(line.to, pos + count);
      if (to <= from) {
        effects.push({ kind: "noop" });
        break;
      }
      const text = line.text.slice(from - line.from, to - line.from);
      next.register = { text, linewise: false };
      recordSimple("x", count);
      effects.push({
        kind: "deleteRange",
        from,
        to,
        linewise: false,
        text,
        cursor: clampNormalPosition(line, from),
        count,
      });
      break;
    }
    case "X": {
      if (isAtom) {
        next.hint = VIM_HINTS.unsupportedBlock;
        effects.push({ kind: "hint", message: VIM_HINTS.unsupportedBlock });
        break;
      }
      const to = pos;
      const from = Math.max(line.from, pos - count);
      if (to <= from) {
        effects.push({ kind: "noop" });
        break;
      }
      const text = line.text.slice(from - line.from, to - line.from);
      next.register = { text, linewise: false };
      recordSimple("X", count);
      effects.push({
        kind: "deleteRange",
        from,
        to,
        linewise: false,
        text,
        cursor: clampNormalPosition(line, from),
        count,
      });
      break;
    }
    case "r": {
      const replacement = char ?? "";
      if (isAtom || replacement.length === 0) {
        if (isAtom) {
          next.hint = VIM_HINTS.unsupportedBlock;
          effects.push({ kind: "hint", message: VIM_HINTS.unsupportedBlock });
        } else {
          effects.push({ kind: "noop" });
        }
        break;
      }
      const len = Math.min(count, line.to - pos);
      if (len <= 0) {
        effects.push({ kind: "noop" });
        break;
      }
      recordSimple("r", count, replacement);
      effects.push({
        kind: "replaceRange",
        from: pos,
        to: pos + len,
        text: replacement.repeat(len),
        cursor: pos,
        count,
      });
      break;
    }
    case "~": {
      if (isAtom) {
        next.hint = VIM_HINTS.unsupportedBlock;
        effects.push({ kind: "hint", message: VIM_HINTS.unsupportedBlock });
        break;
      }
      const len = Math.min(count, line.to - pos);
      if (len <= 0) {
        effects.push({ kind: "noop" });
        break;
      }
      const original = line.text.slice(pos - line.from, pos - line.from + len);
      const replaced = swapCase(original);
      recordSimple("~", count);
      effects.push({
        kind: "replaceRange",
        from: pos,
        to: pos + len,
        text: replaced,
        cursor: clampNormalPosition(line, pos + len),
      });
      break;
    }
    case "J": {
      if (isAtom || isTable || line.kind === "code_line") {
        next.hint = VIM_HINTS.unsupportedBlock;
        effects.push({ kind: "hint", message: VIM_HINTS.unsupportedBlock });
        break;
      }
      const wanted = count <= 1 ? 2 : count;
      const endIndex = Math.min(buffer.lines.length - 1, lineIndex + wanted - 1);
      const nextLine = buffer.lines[lineIndex + 1];
      if (!nextLine || endIndex <= lineIndex) {
        effects.push({ kind: "noop" });
        break;
      }
      if (
        nextLine.kind === "atom" ||
        nextLine.table ||
        nextLine.kind === "code_line" ||
        nextLine.inBlockquote !== line.inBlockquote ||
        nextLine.inListItem !== line.inListItem ||
        nextLine.listDepth !== line.listDepth
      ) {
        next.hint = VIM_HINTS.unsupportedBlock;
        effects.push({ kind: "hint", message: VIM_HINTS.unsupportedBlock });
        break;
      }
      recordSimple("J", wanted);
      effects.push({
        kind: "joinLines",
        lineIndex,
        count: wanted,
        separator: " ",
      });
      break;
    }
    case "p":
    case "P": {
      if (state.register.text.length === 0) {
        next.hint = VIM_HINTS.emptyRegister;
        effects.push({ kind: "hint", message: VIM_HINTS.emptyRegister });
        break;
      }
      if (isAtom) {
        next.hint = VIM_HINTS.unsupportedBlock;
        effects.push({ kind: "hint", message: VIM_HINTS.unsupportedBlock });
        break;
      }
      recordSimple(key, count);
      effects.push({
        kind: "paste",
        text: state.register.text,
        linewise: state.register.linewise,
        count,
        before: key === "P",
        lineIndex,
        cursor: pos,
      });
      break;
    }
    case ">>":
    case "<<": {
      if (isAtom || isTable) {
        next.hint = VIM_HINTS.unsupportedBlock;
        effects.push({ kind: "hint", message: VIM_HINTS.unsupportedBlock });
        break;
      }
      next.lastChange = { kind: "simple", key, count };
      effects.push({
        kind: "blockOp",
        op: key === ">>" ? ">" : "<",
        from: line.textblockFrom,
        to: line.textblockTo,
        lineIndexes: [lineIndex],
        kindHint: line.kind === "code_line" ? "code" : line.inListItem ? "list" : "quote",
      });
      break;
    }
    default:
      effects.push({ kind: "noop" });
      break;
  }
  return { state: next, effects };
}

function resolveRelevantTarget(
  state: VimState,
  buffer: VimBuffer,
  change: Extract<VimLastChange, { kind: "operator" }>,
  count?: number,
) {
  const cursor = buffer.cursor;
  const effective = count && count > 0 ? count : change.count;
  if (change.target.type === "textObject") {
    return operatorTargetFromTextObject(
      buffer,
      cursor,
      change.target.spec as VimTextObjectSpec,
      1,
    );
  }
  if (change.target.type === "same-line") {
    return operatorTargetSameLine(buffer, cursor, effective);
  }
  let findChar: string | undefined;
  const motion = change.target.motion;
  if (motion === "f" || motion === "F" || motion === "t" || motion === "T") {
    findChar = state.lastFind?.char;
  }
  return operatorTargetFromMotion(
    buffer,
    cursor,
    change.op,
    motion,
    effective,
    findChar,
  );
}

/**
 * Replay `lastChange` at the current cursor. `overrideCount` comes from a
 * count typed before `.` (`3.`); otherwise the recorded count is reused.
 */
export function repeatLastChange(
  state: VimState,
  buffer: VimBuffer,
  overrideCount?: number,
): { state: VimState; effects: VimEffect[]; hint?: string } {
  const change = state.lastChange;
  const next = cloneVimState(state);
  next.pending = null;
  next.prefix = null;
  next.count = "";
  next.mode = "normal";
  next.visualAnchor = null;
  next.insertSession = null;
  next.hint = null;
  if (!change) {
    return { state: next, effects: [{ kind: "noop" }] };
  }

  if (change.kind === "operator") {
    if (change.op === "c") {
      const target = resolveRelevantTarget(state, buffer, change, overrideCount);
      if (target.message) {
        return {
          state: { ...next, hint: target.message },
          effects: [{ kind: "hint", message: target.message }],
          hint: target.message,
        };
      }
      const insertText = change.insertText ?? "";
      if (target.to <= target.from && insertText.length === 0) {
        return { state: next, effects: [{ kind: "noop" }] };
      }
      const repeatChange = { ...change };
      const cursor =
        target.to > target.from
          ? target.from + Math.max(0, insertText.length - 1)
          : target.from;
      next.lastChange = repeatChange;
      next.mode = "normal";
      return {
        state: next,
        effects: [
          {
            kind: "replaceRange",
            from: target.from,
            to: target.to,
            text: insertText,
            cursor,
            linewise: target.linewise,
          },
        ],
      };
    }
    const target = resolveRelevantTarget(state, buffer, change, overrideCount);
    const applied = applyOperator(state, buffer, change.op, target, {});
    const last = operatorLastChange(target, change.op);
    const stateOut = {
      ...applied.state,
      pending: null,
      prefix: null,
      count: "",
      mode: "normal" as const,
      visualAnchor: null,
      lastChange: last ?? state.lastChange,
      insertSession: null,
    };
    return { state: stateOut, effects: applied.effects, hint: applied.state.hint ?? undefined };
  }

  if (change.kind === "insert") {
    const count = overrideCount && overrideCount > 0 ? overrideCount : 1;
    const lineIndex = lineIndexAtPosition(buffer.lines, buffer.cursor);
    return {
      state: next,
      effects: [
        {
          kind: "repeatInsertText",
          text: change.text,
          count,
          lineIndex,
          newlineSplit: change.newlineSplit,
        },
      ],
    };
  }

  // Simple change.
  const count = overrideCount && overrideCount > 0 ? overrideCount : change.count;
  const result = buildSimpleEdit(state, buffer, change.key, count, change.char);
  return {
    state: {
      ...result.state,
      lastChange: result.state.lastChange ?? cloneLastChange(change),
    },
    effects: result.effects,
    hint: result.state.hint ?? undefined,
  };
}

export function linewiseTextForRepeat(
  buffer: VimBuffer,
  lineIndexes: number[],
): string {
  if (lineIndexes.length === 0) return "";
  return buildLinewiseRegisterText(
    buffer.lines,
    Math.min(...lineIndexes),
    Math.max(...lineIndexes),
  );
}

export { linewiseDeleteCursor, computeMotion };
