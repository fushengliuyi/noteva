import {
  appendCountDigit,
  countValue,
  hasCommandModifier,
  isDigitKey,
  isModifierOnlyKey,
  isPrintableKey,
  isSpaceKey,
  isVimRedoChord,
  multiplyCount,
} from "./keymap";
import {
  clampInsertPosition,
  clampNormalPosition,
  codeLineRange,
  firstNonBlank,
  lineIndexAtPosition,
  lineAt,
} from "./buffer";
import { formatChord } from "../keybindings";
import { computeMotion } from "./motions";
import {
  applyOperator,
  operatorLastChange,
  operatorTargetFromMotion,
  operatorTargetFromTextObject,
  operatorTargetSameLine,
  type OperatorTarget,
} from "./operators";
import { buildSimpleEdit, repeatLastChange } from "./repeat";
import { findTextObject, isTextObjectSpec } from "./textObjects";
import {
  cloneVimState,
  createInitialVimState,
  hintColonCommand,
  hintFindCharMiss,
  hintUnknownCommand,
  VIM_HINTS,
  VIM_HINT_MAX_KEY_LEN,
  type VimBuffer,
  type VimEffect,
  type VimKey,
  type VimState,
  type VimTextObjectSpec,
} from "./types";

const MOTION_KEYS = new Set([
  "h",
  "j",
  "k",
  "l",
  "w",
  "W",
  "b",
  "B",
  "e",
  "E",
  "0",
  "^",
  "$",
  "G",
  "%",
  "Enter",
  "Backspace",
  "Space",
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
]);

const FIND_PREFIXES = new Set(["f", "F", "t", "T"]);
const OPERATOR_KEYS = new Set(["d", "c", "y", ">", "<"]);

function unknownHint(state: VimState, sequence: string, effects: VimEffect[]): VimState {
  const message = hintUnknownCommand(sequence);
  state.pending = null;
  state.prefix = null;
  state.count = "";
  state.hint = message;
  effects.push({ kind: "hint", message });
  return state;
}

function hintEffect(state: VimState, message: string, effects: VimEffect[]): VimState {
  state.hint = message;
  effects.push({ kind: "hint", message });
  return state;
}

function clearTransient(state: VimState) {
  state.pending = null;
  state.prefix = null;
  state.count = "";
}

function applyAndRecord(
  state: VimState,
  buffer: VimBuffer,
  op: "d" | "c" | "y" | ">" | "<",
  target: OperatorTarget,
  options: { fromVisual?: boolean; visualMode?: VimState["mode"] } = {},
): { state: VimState; effects: VimEffect[] } {
  const result = applyOperator(state, buffer, op, target, options);
  const next = result.state;
  if ((op === "d" || op === "c") && !target.message) {
    const change = operatorLastChange(target, op);
    if (change) next.lastChange = change;
  }
  Object.assign(state, next);
  return { state, effects: result.effects };
}

function visualSelectionRange(
  buffer: VimBuffer,
  state: VimState,
): {
  from: number;
  to: number;
  text: string;
  linewise: boolean;
  lineIndexes?: number[];
  message?: string;
} {
  const anchor =
    state.visualAnchor ??
    buffer.selection.anchor ??
    buffer.selection.head ??
    buffer.cursor;
  const head = buffer.cursor;
  if (state.mode === "visual-line") {
    const aIdx = lineIndexAtPosition(buffer.lines, anchor);
    const hIdx = lineIndexAtPosition(buffer.lines, head);
    const lo = Math.min(aIdx, hIdx);
    const hi = Math.max(aIdx, hIdx);
    const lines = buffer.lines.slice(lo, hi + 1);
    if (lines.some((l) => l.kind === "atom")) {
      return {
        from: anchor,
        to: anchor,
        text: "",
        linewise: false,
        message: VIM_HINTS.unsupportedBlock,
      };
    }
    if (lines.some((l) => l.table)) {
      // V inside a table selects only the current (head) cell's text.
      const cell = lineAt(buffer.lines, head);
      return {
        from: cell.from,
        to: cell.to,
        text: cell.text,
        linewise: false,
        lineIndexes: [cell.index],
      };
    }
    if (lines.every((l) => l.kind === "code_line")) {
      const range = codeLineRange(buffer.lines, lo, hi);
      if (range) {
        return {
          from: range.from,
          to: range.to,
          text: lines.map((l) => l.text).join("\n"),
          linewise: true,
          lineIndexes: lines.map((l) => l.index),
        };
      }
    }
    return {
      from: buffer.lines[lo].textblockFrom,
      to: buffer.lines[hi].textblockTo,
      text: lines.map((l) => (l.kind === "atom" ? "" : l.text)).join("\n"),
      linewise: true,
      lineIndexes: lines.map((l) => l.index),
    };
  }
  const start = Math.min(anchor, head);
  const endChar = Math.max(anchor, head);
  const startLine = lineAt(buffer.lines, start);
  const endLine = lineAt(buffer.lines, endChar);
  if (startLine.kind === "atom" || endLine.kind === "atom") {
    return {
      from: start,
      to: start,
      text: "",
      linewise: false,
      message: VIM_HINTS.unsupportedBlock,
    };
  }
  if (startLine.table) {
    if (startLine.table.tableId !== endLine.table?.tableId) {
      return {
        from: startLine.from,
        to: startLine.to,
        text: startLine.text,
        linewise: false,
      };
    }
  }
  const end = endLine.to <= endLine.from
    ? endLine.from
    : Math.min(endLine.to, endChar + 1);
  const text =
    end > start
      ? endLine.from === startLine.from
        ? startLine.text.slice(start - startLine.from, end - startLine.from)
        : collectText(buffer, start, end)
      : "";
  return { from: start, to: end, text, linewise: false };
}

function collectText(buffer: VimBuffer, from: number, to: number): string {
  let out = "";
  for (const line of buffer.lines) {
    if (line.kind === "atom") continue;
    const a = Math.max(from, line.from);
    const b = Math.min(to, line.to);
    if (b <= a) continue;
    out += line.text.slice(a - line.from, b - line.from);
    if (to > line.to && line.textblockTo <= to) out += "\n";
  }
  return out.replace(/\n$/, "");
}

function visualLineIndexes(
  buffer: VimBuffer,
  from: number,
  to: number,
): number[] {
  const a = lineIndexAtPosition(buffer.lines, from);
  const b = lineIndexAtPosition(buffer.lines, to);
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  const out: number[] = [];
  for (let i = lo; i <= hi; i += 1) out.push(i);
  return out;
}

function finishInsertMode(
  state: VimState,
  buffer: VimBuffer,
  effects: VimEffect[],
): VimState {
  const session = state.insertSession;
  const selectionHead = buffer.selection.head ?? buffer.cursor;
  const line = lineAt(buffer.lines, selectionHead);
  const folded = selectionHead;
  const lineIndex = lineIndexAtPosition(buffer.lines, folded);
  const cursorLine = buffer.lines[Math.max(0, lineIndex)] ?? line;
  const pos =
    cursorLine && folded > cursorLine.from
      ? Math.max(cursorLine.from, folded - 1)
      : cursorLine?.from ?? folded;

  state.mode = "normal";
  state.visualAnchor = null;
  state.pending = null;
  state.prefix = null;
  state.count = "";
  state.insertSession = null;

  if (session) {
    if (session.entry === "c") {
      if (state.lastChange?.kind === "operator" && state.lastChange.op === "c") {
        state.lastChange = { ...state.lastChange, insertText: session.text };
      } else {
        state.lastChange = {
          kind: "operator",
          op: "c",
          target: { type: "same-line" },
          count: 1,
          insertText: session.text,
        };
      }
    } else if (session.text.length > 0) {
      state.lastChange = {
        kind: "insert",
        text: session.text,
        newlineSplit: session.text.includes("\n"),
      };
    }
  }
  effects.push({ kind: "moveTo", pos });
  return state;
}

function reduceInsert(state: VimState, key: VimKey, buffer: VimBuffer): VimEffect[] {
  const effects: VimEffect[] = [];
  if (key.key === "Escape") {
    finishInsertMode(state, buffer, effects);
    return effects;
  }
  const session = state.insertSession;
  if (!session) {
    effects.push({ kind: "passThrough" });
    return effects;
  }
  if (hasCommandModifier(key)) {
    effects.push({ kind: "passThrough" });
    return effects;
  }
  if (key.key === "Backspace" || key.key === "Delete") {
    if (session.text.length > 0) session.text = session.text.slice(0, -1);
    effects.push({
      kind: key.key === "Backspace" ? "backspace" : "deleteForward",
    });
    return effects;
  }
  if (key.key === "Enter") {
    session.text += "\n";
    effects.push({ kind: "insertText", text: "\n" });
    return effects;
  }
  if (isSpaceKey(key)) {
    session.text += " ";
    effects.push({ kind: "insertText", text: " " });
    return effects;
  }
  if (isPrintableKey(key)) {
    session.text += key.key;
    effects.push({ kind: "insertText", text: key.key });
    return effects;
  }
  effects.push({ kind: "passThrough" });
  return effects;
}

function completeVisualTextObject(
  state: VimState,
  key: VimKey,
  buffer: VimBuffer,
  effects: VimEffect[],
) {
  const prefix = state.prefix as "i" | "a";
  state.prefix = null;
  const candidate = `${prefix}${key.key}`;
  if (!isTextObjectSpec(candidate)) {
    clearTransient(state);
    unknownHint(state, candidate, effects);
    return;
  }
  const count = countValue(state.count);
  if (count > 1) {
    clearTransient(state);
    hintEffect(state, VIM_HINTS.countTextObject, effects);
    return;
  }
  const range = findTextObject(buffer, buffer.cursor, candidate);
  if (!range) {
    clearTransient(state);
    hintEffect(state, VIM_HINTS.noTextObject, effects);
    return;
  }
  const targetLinewise = range.linewise || state.mode === "visual-line";
  const startIdx = lineIndexAtPosition(buffer.lines, range.from);
  const endIdx = lineIndexAtPosition(
    buffer.lines,
    Math.max(range.from, range.to - 1),
  );
  const startLine = buffer.lines[Math.max(0, startIdx)];
  const endLine = buffer.lines[Math.max(0, endIdx)];
  const anchor = targetLinewise ? startLine.from : range.from;
  const head = targetLinewise
    ? endLine.from
    : Math.max(range.from, range.to - 1);
  state.count = "";
  state.visualAnchor = anchor;
  effects.push({
    kind: "visualSelect",
    anchor,
    head,
    linewise: targetLinewise,
  });
}

function reduceVisual(
  state: VimState,
  key: VimKey,
  buffer: VimBuffer,
): VimEffect[] {
  const effects: VimEffect[] = [];
  if (hasCommandModifier(key)) {
    if (isVimRedoChord(key)) {
      const count = countValue(state.count);
      clearTransient(state);
      state.visualAnchor = null;
      state.mode = "normal";
      effects.push({ kind: "redo", count });
    } else {
      effects.push({ kind: "passThrough" });
    }
    return effects;
  }
  if (key.key === "Escape") {
    const head = buffer.selection.head ?? buffer.cursor;
    state.mode = "normal";
    state.visualAnchor = null;
    clearTransient(state);
    effects.push({ kind: "exitVisual", pos: head });
    return effects;
  }
  if (state.prefix === "f" || state.prefix === "F" || state.prefix === "t" || state.prefix === "T") {
    completeFindPrefix(state, key, buffer, effects);
    return effects;
  }
  if (state.prefix === "g") {
    completeGPrefix(state, key, buffer, effects);
    return effects;
  }
  if (state.prefix === "i" || state.prefix === "a") {
    completeVisualTextObject(state, key, buffer, effects);
    return effects;
  }
  // Counts are allowed before movements/operators in Visual mode.
  if (isDigitKey(key) && !(key.key === "0" && state.count === "")) {
    state.count = appendCountDigit(state.count, key.key);
    effects.push({ kind: "noop" });
    return effects;
  }
  const count = countValue(state.count);
  const anchor =
    state.visualAnchor ??
    buffer.selection.anchor ??
    buffer.selection.head ??
    buffer.cursor;
  const head = buffer.cursor;

  if (key.key === "v" || key.key === "V") {
    const targetLinewise = key.key === "V";
    if (
      (targetLinewise && state.mode === "visual-line") ||
      (!targetLinewise && state.mode === "visual")
    ) {
      state.mode = "normal";
      state.visualAnchor = null;
      state.count = "";
      effects.push({ kind: "exitVisual", pos: head });
      return effects;
    }
    state.mode = targetLinewise ? "visual-line" : "visual";
    state.visualAnchor = targetLinewise
      ? lineAt(buffer.lines, head).from
      : head;
    state.count = "";
    effects.push({ kind: "enterVisual", linewise: targetLinewise, anchor: state.visualAnchor, head });
    return effects;
  }

  if (key.key === "d" || key.key === "x" || key.key === "y" || key.key === "c") {
    const range = visualSelectionRange(buffer, state);
    if (range.message) {
      state.mode = "normal";
      state.visualAnchor = null;
      clearTransient(state);
      hintEffect(state, range.message, effects);
      return effects;
    }
    const op = key.key === "x" ? "d" : (key.key as "d" | "y" | "c");
    const target: OperatorTarget = {
      from: range.from,
      to: range.to,
      text: range.text,
      linewise: range.linewise,
      lineIndexes: range.lineIndexes,
      source: range.linewise
        ? { type: "same-line", count: 1 }
        : { type: "motion", motion: "v", count: 1 },
    };
    const applied = applyAndRecord(state, buffer, op, target, {
      fromVisual: true,
      visualMode: state.mode,
    });
    effects.push(...applied.effects);
    if (applied.effects.length === 0) effects.push({ kind: "noop" });
    return effects;
  }

  if (key.key === ">" || key.key === "<") {
    const range = visualSelectionRange(buffer, state);
    if (range.message) {
      state.mode = "normal";
      state.visualAnchor = null;
      clearTransient(state);
      hintEffect(state, VIM_HINTS.unsupportedBlock, effects);
    return effects;
    }
    const lineIndexes: number[] = [];
    if (range.lineIndexes && range.lineIndexes.length > 0) {
      lineIndexes.push(...range.lineIndexes);
    } else {
      const lo = lineIndexAtPosition(buffer.lines, range.from);
      const hi = lineIndexAtPosition(buffer.lines, range.to);
      for (let i = lo; i <= hi && i < buffer.lines.length; i += 1) lineIndexes.push(i);
    }
    const target: OperatorTarget = {
      from: range.from,
      to: range.to,
      text: range.text,
      linewise: true,
      lineIndexes,
      source: { type: "same-line", count: 1 },
    };
    const applied = applyOperator(state, buffer, key.key, target, {
      fromVisual: true,
      visualMode: state.mode,
    });
    Object.assign(state, applied.state);
    state.mode = "normal";
    state.visualAnchor = null;
    effects.push(...applied.effects);
    return effects;
  }

  if (key.key === ":" || key.key === "/" || key.key === "n" || key.key === "N") {
    state.mode = "normal";
    state.visualAnchor = null;
    clearTransient(state);
    if (key.key === ":") {
      const message = hintColonCommand(formatChord("Mod+S"));
      state.hint = message;
      effects.push({ kind: "hint", message });
    } else if (key.key === "/") {
      effects.push({ kind: "openFind" });
    } else {
      effects.push({ kind: "searchStep", delta: key.key === "n" ? 1 : -1 });
    }
    return effects;
  }

  if (key.key === "g" || FIND_PREFIXES.has(key.key)) {
    state.prefix = key.key as VimState["prefix"];
    effects.push({ kind: "noop" });
    return effects;
  }
  if (key.key === ";") {
    completeRepeatFind(state, false, buffer, effects);
    return effects;
  }
  if (key.key === ",") {
    completeRepeatFind(state, true, buffer, effects);
    return effects;
  }
  if (key.key === "i" || key.key === "a") {
    state.prefix = key.key;
    effects.push({ kind: "noop" });
    return effects;
  }
  if (MOTION_KEYS.has(key.key)) {
    const motion = isSpaceKey(key) ? "Space" : key.key;
    const moved = computeMotion(buffer, head, motion, count, {
      visual: true,
      countExplicit: state.count !== "",
    });
    state.count = "";
    if (moved.message) {
      hintEffect(state, moved.message, effects);
    return effects;
    }
    if (moved.target === head) {
      effects.push({ kind: "noop" });
      return effects;
    }
    effects.push({
      kind: "visualSelect",
      anchor,
      head: moved.target,
      linewise: state.mode === "visual-line",
    });
    return effects;
  }

  if (isPrintableKey(key)) {
    state.mode = "normal";
    state.visualAnchor = null;
    clearTransient(state);
    const message = hintUnknownCommand(key.key);
    state.hint = message;
    effects.push({ kind: "exitVisual", pos: head });
    effects.push({ kind: "hint", message });
    return effects;
  }
  effects.push({ kind: "noop" });
  return effects;
}

function applySameLineOrDouble(
  state: VimState,
  buffer: VimBuffer,
  op: "d" | "c" | "y" | ">" | "<",
  totalCount: number,
  effects: VimEffect[],
): void {
  const target = operatorTargetSameLine(buffer, buffer.cursor, totalCount);
  if ((op === ">" || op === "<") && !target.message) {
    // `>>`/`<<` are recorded as repeatable simple edits, not operators.
    const applied = applyOperator(state, buffer, op, target, {});
    Object.assign(state, applied.state);
    const previous = target.source.count ?? totalCount;
    state.lastChange = {
      kind: "simple",
      key: op === ">" ? ">>" : "<<",
      count: previous,
    };
    effects.push(...applied.effects);
    return;
  }
  const applied = applyAndRecord(state, buffer, op, target, {});
  effects.push(...applied.effects);
}

function completeFindPrefix(
  state: VimState,
  key: VimKey,
  buffer: VimBuffer,
  effects: VimEffect[],
) {
  const kind = state.prefix as "f" | "F" | "t" | "T";
  state.prefix = null;
  const char = key.key;
  if (char.length !== 1) {
    clearTransient(state);
    unknownHint(state, `${kind}${key.key}`, effects);
    return;
  }
  const count = countValue(state.count);
  const visual = state.mode === "visual" || state.mode === "visual-line";
  if (state.pending) {
    const op = state.pending.op;
    const pre = state.pending.count ?? 1;
    const total = multiplyCount(pre, count);
    state.count = "";
    const probe = computeMotion(buffer, buffer.cursor, kind, total, {
      findChar: char,
    });
    state.pending = null;
    if (probe.message) {
      hintEffect(state, probe.message, effects);
      return;
    }
    state.lastFind = { char, kind };
    const target = operatorTargetFromMotion(
      buffer,
      buffer.cursor,
      op,
      kind,
      total,
      char,
    );
    if ((op === ">" || op === "<") && !target.message) {
      const lo = lineIndexAtPosition(buffer.lines, target.from);
      const hi = lineIndexAtPosition(buffer.lines, Math.max(target.from, target.to - 1));
      const indexes: number[] = [];
      for (let i = lo; i <= hi; i += 1) indexes.push(i);
      target.lineIndexes = indexes;
      target.linewise = true;
    }
    const applied = applyAndRecord(state, buffer, op, target, {});
    effects.push(...applied.effects);
    if (applied.effects.length === 0) effects.push({ kind: "noop" });
    return;
  }
  state.count = "";
  const moved = computeMotion(buffer, buffer.cursor, kind, count, {
    findChar: char,
    visual,
    countExplicit: count > 1,
  });
  if (moved.message) {
    hintEffect(state, moved.message, effects);
    return;
  }
  state.lastFind = { char, kind };
  if (moved.target === buffer.cursor) {
    effects.push({ kind: "noop" });
  } else if (visual) {
    effects.push({
      kind: "visualSelect",
      anchor: state.visualAnchor ?? buffer.selection.anchor ?? buffer.cursor,
      head: moved.target,
      linewise: state.mode === "visual-line",
    });
  } else {
    effects.push({ kind: "moveTo", pos: moved.target });
  }
}

function completeGPrefix(
  state: VimState,
  key: VimKey,
  buffer: VimBuffer,
  effects: VimEffect[],
) {
  state.prefix = null;
  if (key.key !== "g") {
    clearTransient(state);
    unknownHint(state, `g${key.key}`, effects);
    return;
  }
  const count = countValue(state.count);
  if (state.pending) {
    const op = state.pending.op;
    const pre = state.pending.count ?? 1;
    const total = multiplyCount(pre, count);
    const target = operatorTargetFromMotion(buffer, buffer.cursor, op, "gg", total);
    state.count = "";
    state.pending = null;
    if ((op === ">" || op === "<") && !target.message && target.lineIndexes) {
      target.linewise = true;
    }
    const applied = applyAndRecord(state, buffer, op, target, {});
    effects.push(...applied.effects);
    if (applied.effects.length === 0) effects.push({ kind: "noop" });
    return;
  }
  const explicit = state.count !== "";
  state.count = "";
  const visual = state.mode === "visual" || state.mode === "visual-line";
  const result = computeMotion(buffer, buffer.cursor, "gg", count, {
    visual,
    countExplicit: explicit,
  });
  if (result.target === buffer.cursor) {
    effects.push({ kind: "noop" });
  } else if (visual) {
    effects.push({
      kind: "visualSelect",
      anchor: state.visualAnchor ?? buffer.selection.anchor ?? buffer.cursor,
      head: result.target,
      linewise: state.mode === "visual-line",
    });
  } else {
    effects.push({ kind: "moveTo", pos: result.target });
  }
}

function completeRepeatFind(
  state: VimState,
  reverse: boolean,
  buffer: VimBuffer,
  effects: VimEffect[],
) {
  if (!state.lastFind) {
    clearTransient(state);
    effects.push({ kind: "noop" });
    return;
  }
  const count = countValue(state.count);
  const last = state.lastFind;
  const char = last.char;
  const kind = last.kind;
  const visual = state.mode === "visual" || state.mode === "visual-line";
  if (state.pending) {
    const op = state.pending.op;
    const pre = state.pending.count ?? 1;
    const total = multiplyCount(pre, count);
    state.count = "";
    state.pending = null;
    const probe = computeMotion(buffer, buffer.cursor, kind, total, {
      findChar: char,
      reverse,
    });
    if (probe.message) {
      hintEffect(state, probe.message, effects);
      return;
    }
    const target = operatorTargetFromMotion(
      buffer,
      buffer.cursor,
      op,
      kind,
      total,
      char,
    );
    if ((op === ">" || op === "<") && target.to > target.from) {
      const lo = lineIndexAtPosition(buffer.lines, target.from);
      const hi = lineIndexAtPosition(buffer.lines, Math.max(target.from, target.to - 1));
      const indexes: number[] = [];
      for (let i = lo; i <= hi; i += 1) indexes.push(i);
      target.lineIndexes = indexes;
      target.linewise = true;
    }
    const applied = applyAndRecord(state, buffer, op, target, {});
    effects.push(...applied.effects);
    if (applied.effects.length === 0) effects.push({ kind: "noop" });
    return;
  }
  state.count = "";
  const moved = computeMotion(buffer, buffer.cursor, kind, count, {
    findChar: char,
    reverse,
    visual,
    countExplicit: count > 1,
  });
  if (moved.message) {
    hintEffect(state, moved.message, effects);
    return effects;
  }
  if (moved.target === buffer.cursor) {
    effects.push({ kind: "noop" });
  } else if (visual) {
    effects.push({
      kind: "visualSelect",
      anchor: state.visualAnchor ?? buffer.selection.anchor ?? buffer.cursor,
      head: moved.target,
      linewise: state.mode === "visual-line",
    });
  } else {
    effects.push({ kind: "moveTo", pos: moved.target });
  }
}

function reduceNormal(
  state: VimState,
  key: VimKey,
  buffer: VimBuffer,
): VimEffect[] {
  const effects: VimEffect[] = [];

  if (hasCommandModifier(key)) {
    if (isVimRedoChord(key)) {
      const count = countValue(state.count);
      clearTransient(state);
      state.visualAnchor = null;
      state.mode = "normal";
      effects.push({ kind: "redo", count });
    } else {
      // Format/navigation shortcuts pass straight through to the host editor.
      effects.push({ kind: "passThrough" });
    }
    return effects;
  }

  if (key.key === "Escape") {
    state.pending = null;
    state.prefix = null;
    state.count = "";
    state.visualAnchor = null;
    state.hint = null;
    effects.push({ kind: "noop" });
    return effects;
  }

  // Prefix completion takes priority over counts and insert entries.
  if (state.prefix === "f" || state.prefix === "F" || state.prefix === "t" || state.prefix === "T") {
    completeFindPrefix(state, key, buffer, effects);
    return effects;
  }
  if (state.prefix === "g") {
    completeGPrefix(state, key, buffer, effects);
    return effects;
  }
  if (state.prefix === "r") {
    state.prefix = null;
    const count = countValue(state.count);
    state.count = "";
    if (key.key === "Escape") {
      clearTransient(state);
      effects.push({ kind: "noop" });
      return effects;
    }
    if (key.key.length !== 1 || key.key === "\n") {
      clearTransient(state);
      hintEffect(state, VIM_HINTS.unsupportedBlock, effects);
      return effects;
    }
    const result = buildSimpleEdit(state, buffer, "r", count, key.key);
    state.lastChange = result.state.lastChange;
    state.hint = result.state.hint;
    effects.push(...result.effects);
    return effects;
  }
  if (state.prefix === "d" || state.prefix === "c" || state.prefix === "y" || state.prefix === ">" || state.prefix === "<") {
    // Defensive clean-up: pending paths use pending.op, not prefix.
    state.prefix = null;
  }

  // Pending count+text-object rejection.
  if (state.pending?.textObject && isDigitKey(key)) {
    clearTransient(state);
    hintEffect(state, VIM_HINTS.countTextObject, effects);
    return effects;
  }

  // Counts.
  if (isDigitKey(key)) {
    if (key.key === "0" && state.count === "") {
      // Falls through as the `0` motion below.
    } else {
      state.count = appendCountDigit(state.count, key.key);
      effects.push({ kind: "noop" });
      return effects;
    }
  }

  // Text object spec completion.
  if (state.pending?.textObject) {
    const op = state.pending.op;
    const prefix = state.pending.textObject;
    const candidate = `${prefix}${key.key}`;
    if (!isTextObjectSpec(candidate)) {
      clearTransient(state);
      unknownHint(state, `${op}${candidate}`, effects);
      return effects;
    }
    const pre = state.pending.count ?? 1;
    const post = countValue(state.count);
    const total = multiplyCount(pre, post);
    state.count = "";
    state.pending = null;
    if (total > 1) {
      hintEffect(state, VIM_HINTS.countTextObject, effects);
      return effects;
    }
    const target = operatorTargetFromTextObject(
      buffer,
      buffer.cursor,
      candidate as VimTextObjectSpec,
      1,
    );
    if ((op === ">" || op === "<") && !target.message) {
      const lo = lineIndexAtPosition(buffer.lines, target.from);
      const hi = lineIndexAtPosition(
        buffer.lines,
        Math.max(target.from, target.to - 1),
      );
      const indexes: number[] = [];
      for (let i = lo; i <= hi; i += 1) indexes.push(i);
      target.lineIndexes = indexes;
      target.linewise = true;
    }
    const applied = applyAndRecord(state, buffer, op, target, {});
    effects.push(...applied.effects);
    if (applied.effects.length === 0) effects.push({ kind: "noop" });
    return effects;
  }

  // Pending operator.
  if (state.pending) {
    const op = state.pending.op;
    const pre = state.pending.count ?? 1;
    const post = countValue(state.count);
    const total = multiplyCount(pre, post);

    if (key.key === "i" || key.key === "a") {
      state.pending = { ...state.pending, textObject: key.key };
      effects.push({ kind: "noop" });
      return effects;
    }
    if (key.key === op) {
      state.count = "";
      state.pending = null;
      applySameLineOrDouble(state, buffer, op, total, effects);
      return effects;
    }
    if (OPERATOR_KEYS.has(key.key) && key.key !== op) {
      clearTransient(state);
      unknownHint(state, `${op}${key.key}`, effects);
      return effects;
    }
    if (key.key === "g" || FIND_PREFIXES.has(key.key)) {
      state.prefix = key.key as VimState["prefix"];
      effects.push({ kind: "noop" });
      return effects;
    }
    if (key.key === ";" || key.key === ",") {
      state.count = "";
      state.pending = null;
      // Reuse last find with pending operator; completeRepeatFind expects pending,
      // so reconstruct the operation inline.
      if (!state.lastFind) {
        effects.push({ kind: "noop" });
        return effects;
      }
      const last = state.lastFind;
      const target = operatorTargetFromMotion(
        buffer,
        buffer.cursor,
        op,
        last.kind,
        total,
        last.char,
      );
      if ((op === ">" || op === "<") && target.to > target.from) {
        const lo = lineIndexAtPosition(buffer.lines, target.from);
        const hi = lineIndexAtPosition(buffer.lines, Math.max(target.from, target.to - 1));
        const indexes: number[] = [];
        for (let i = lo; i <= hi; i += 1) indexes.push(i);
        target.lineIndexes = indexes;
        target.linewise = true;
      }
      const applied = applyAndRecord(state, buffer, op, target, {});
      effects.push(...applied.effects);
      return effects;
    }
    if (MOTION_KEYS.has(key.key) || (key.key === "$" || key.key === "^")) {
      state.count = "";
      state.pending = null;
      const motion = isSpaceKey(key) ? "Space" : key.key;
      const target = operatorTargetFromMotion(buffer, buffer.cursor, op, motion, total);
      if ((op === ">" || op === "<") && !target.message) {
        const rangeLines = target.lineIndexes ?? visualLineIndexes(
          buffer,
          target.from,
          Math.max(target.from, target.to - 1),
        );
        target.lineIndexes = rangeLines;
        target.linewise = true;
      }
      const applied = applyAndRecord(state, buffer, op, target, {});
      effects.push(...applied.effects);
      if (applied.effects.length === 0) effects.push({ kind: "noop" });
      return effects;
    }
    clearTransient(state);
    unknownHint(state, `${op}${key.key}`, effects);
    return effects;
  }

  // Operators start pending.
  if (OPERATOR_KEYS.has(key.key)) {
    const op = key.key as "d" | "c" | "y" | ">" | "<";
    state.pending = { op, count: countValue(state.count) };
    state.count = "";
    effects.push({ kind: "noop" });
    return effects;
  }

  // D / C / Y aliases.
  if (key.key === "D" || key.key === "C" || key.key === "Y") {
    const count = countValue(state.count);
    state.count = "";
    const op = key.key === "D" ? "d" : key.key === "C" ? "c" : "y";
    const target =
      key.key === "Y"
        ? operatorTargetSameLine(buffer, buffer.cursor, count)
        : operatorTargetFromMotion(buffer, buffer.cursor, op, "$", count);
    const applied = applyAndRecord(state, buffer, op, target, {});
    effects.push(...applied.effects);
    return effects;
  }

  // Insert entries.
  if (key.key === "i" || key.key === "a" || key.key === "I" || key.key === "A") {
    const line = lineAt(buffer.lines, buffer.cursor);
    if (line.kind === "atom") {
      hintEffect(state, VIM_HINTS.unsupportedBlock, effects);
    return effects;
    }
    let pos = buffer.cursor;
    if (key.key === "a") {
      pos =
        line.to <= line.from
          ? line.from
          : pos >= line.to - 1
            ? line.to
            : pos + 1;
    } else if (key.key === "I") {
      pos = firstNonBlank(line);
    } else if (key.key === "A") {
      pos = line.to;
    }
    pos = clampInsertPosition(line, pos);
    clearTransient(state);
    state.mode = "insert";
    state.visualAnchor = null;
    state.insertSession = {
      text: "",
      count: 1,
      entry: key.key,
      startPos: pos,
    };
    effects.push({
      kind: "enterInsert",
      pos,
      entry: key.key,
    });
    return effects;
  }

  if (key.key === "o" || key.key === "O") {
    const line = lineAt(buffer.lines, buffer.cursor);
    if (line.table) {
      hintEffect(state, VIM_HINTS.tableO, effects);
    return effects;
    }
    const count = countValue(state.count);
    clearTransient(state);
    state.mode = "insert";
    state.visualAnchor = null;
    const lineIndex = lineIndexAtPosition(buffer.lines, buffer.cursor);
    state.insertSession = {
      text: "",
      count,
      entry: key.key,
      startPos: line.from,
    };
    effects.push({
      kind: "openLine",
      lineIndex,
      direction: key.key === "o" ? "below" : "above",
      count,
    });
    return effects;
  }

  // Visual entries.
  if (key.key === "v" || key.key === "V") {
    const line = lineAt(buffer.lines, buffer.cursor);
    if (line.kind === "atom") {
      hintEffect(state, VIM_HINTS.unsupportedBlock, effects);
    return effects;
    }
    const linewise = key.key === "V";
    const anchor = linewise ? line.from : clampNormalPosition(line, buffer.cursor);
    clearTransient(state);
    state.mode = linewise ? "visual-line" : "visual";
    state.visualAnchor = anchor;
    effects.push({
      kind: "enterVisual",
      linewise,
      anchor,
      head: anchor,
    });
    return effects;
  }

  // Repeat.
  if (key.key === ".") {
    if (!state.lastChange) {
      state.count = "";
      effects.push({ kind: "noop" });
      return effects;
    }
    const override = state.count === "" ? undefined : countValue(state.count);
    const result = repeatLastChange(state, buffer, override);
    state.lastChange = result.state.lastChange;
    state.mode = "normal";
    state.visualAnchor = null;
    state.insertSession = null;
    clearTransient(state);
    state.hint = result.hint ?? null;
    effects.push(...result.effects);
    return effects;
  }

  // Undo / redo.
  if (key.key === "u") {
    const count = countValue(state.count);
    clearTransient(state);
    state.mode = "normal";
    state.visualAnchor = null;
    effects.push({ kind: "undo", count });
    return effects;
  }
  if (key.key === "U") {
    // U is out of scope; unknown command hint.
    clearTransient(state);
    unknownHint(state, "U", effects);
    return effects;
  }

  // Colon and find commands.
  if (key.key === ":") {
    clearTransient(state);
    state.hint = hintColonCommand(formatChord("Mod+S"));
    effects.push({ kind: "hint", message: state.hint });
    return effects;
  }
  if (key.key === "/") {
    clearTransient(state);
    effects.push({ kind: "openFind" });
    return effects;
  }
  if (key.key === "n" || key.key === "N") {
    clearTransient(state);
    effects.push({ kind: "searchStep", delta: key.key === "n" ? 1 : -1 });
    return effects;
  }

  // Simple edits.
  if (key.key === "x" || key.key === "X" || key.key === "~" || key.key === "J" || key.key === "p" || key.key === "P") {
    const count = countValue(state.count);
    const result = buildSimpleEdit(state, buffer, key.key, count);
    state.lastChange = result.state.lastChange;
    state.hint = result.state.hint;
    clearTransient(state);
    state.mode = "normal";
    state.visualAnchor = null;
    effects.push(...result.effects);
    return effects;
  }

  // Prefixes.
  if (key.key === "r") {
    state.prefix = "r";
    effects.push({ kind: "noop" });
    return effects;
  }
  if (FIND_PREFIXES.has(key.key)) {
    state.prefix = key.key as VimState["prefix"];
    effects.push({ kind: "noop" });
    return effects;
  }
  if (key.key === "g") {
    state.prefix = "g";
    effects.push({ kind: "noop" });
    return effects;
  }
  if (key.key === ";" || key.key === ",") {
    completeRepeatFind(state, key.key === ",", buffer, effects);
    return effects;
  }

  // Plain motions.
  if (MOTION_KEYS.has(key.key) || key.key === "$" || key.key === "^") {
    const count = countValue(state.count);
    const explicit = state.count !== "";
    state.count = "";
    const motion = isSpaceKey(key) ? "Space" : key.key;
    const moved = computeMotion(buffer, buffer.cursor, motion, count, {
      visual: false,
      countExplicit: explicit,
    });
    if (moved.message) {
      hintEffect(state, moved.message, effects);
      return effects;
    }
    if (moved.target === buffer.cursor) {
      effects.push({ kind: "noop" });
    } else {
      effects.push({ kind: "moveTo", pos: moved.target });
    }
    return effects;
  }

  // Tab / Shift+Tab are consumed silently.
  if (key.key === "Tab") {
    clearTransient(state);
    effects.push({ kind: "noop" });
    return effects;
  }

  // Keys left to the host: PageUp/PageDown/Home/End/F1-F12 pass through.
  if (
    key.key === "PageUp" ||
    key.key === "PageDown" ||
    key.key === "Home" ||
    key.key === "End" ||
    /^F([1-9]|1[0-2])$/.test(key.key)
  ) {
    effects.push({ kind: "passThrough" });
    return effects;
  }

  // Unknown unmodified keys: consume without editing and show a hint.
  clearTransient(state);
  unknownHint(state, key.key, effects);
  return effects;
}

export function reduceVimKey(
  state: VimState,
  key: VimKey,
  buffer: VimBuffer,
): { state: VimState; effects: VimEffect[] } {
  // Standalone modifier keydowns (real Shift/Control/etc.) pass through
  // without touching state or showing a hint.
  if (isModifierOnlyKey(key.key)) {
    return { state, effects: [{ kind: "passThrough" }] };
  }
  const next = cloneVimState(state);
  next.hint = null;

  if (next.mode === "insert") {
    const effects = reduceInsert(next, key, buffer);
    return { state: next, effects };
  }
  if (next.mode === "visual" || next.mode === "visual-line") {
    const effects = reduceVisual(next, key, buffer);
    if (effects.length === 0) effects.push({ kind: "noop" });
    return { state: next, effects };
  }
  const effects = reduceNormal(next, key, buffer);
  if (effects.length === 0) effects.push({ kind: "noop" });
  return { state: next, effects };
}

/** One replace step expressed relative to the start of the Insert session text. */
export interface InsertSessionEdit {
  /** Offset inside the recorded session text where the edit begins. */
  offset: number;
  /** Number of session-text characters removed at `offset`. */
  remove: number;
  /** Text inserted at `offset` in place of the removed characters. */
  insert: string;
}

export interface RecordInsertOptions {
  /**
   * Set when any deletion in the transaction reaches before the session start.
   * §3.6 then clears `insertText` so `.` replays only the deletion part.
   */
  crossesStart?: boolean;
  /** Positional edits relative to the session text (preferred when present). */
  edits?: InsertSessionEdit[];
}

/** Update the Insert session text from a real ProseMirror transaction. */
export function recordInsertText(
  state: VimState,
  inserted: string,
  deleted = 0,
  options: RecordInsertOptions = {},
): VimState {
  if (state.mode !== "insert" || !state.insertSession) return state;
  let text = state.insertSession.text;
  if (options.crossesStart) {
    text = "";
  } else if (options.edits) {
    for (const edit of options.edits) {
      const offset = Math.max(0, Math.min(text.length, edit.offset));
      const remove = Math.min(edit.remove, Math.max(0, text.length - offset));
      text = text.slice(0, offset) + edit.insert + text.slice(offset + remove);
    }
  } else {
    if (deleted > 0) {
      text = text.slice(0, Math.max(0, text.length - deleted));
    }
    if (inserted) text += inserted;
  }
  return {
    ...state,
    insertSession: { ...state.insertSession, text },
  };
}

export {
  createInitialVimState,
  hintFindCharMiss,
  findTextObject,
  VIM_HINT_MAX_KEY_LEN,
};
