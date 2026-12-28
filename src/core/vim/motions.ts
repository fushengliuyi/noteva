import {
  clampInsertPosition,
  clampNormalPosition,
  findLineByBlockPos,
  firstNonBlank,
  lineAt,
  lineColumn,
  lineIndexOf,
  lineIndexAtPosition,
} from "./buffer";
import type { VimBuffer, VimLine, VimMotionSpec } from "./types";
import { hintFindCharMiss } from "./types";

export interface MotionResult {
  kind: "char" | "line" | "none";
  target: number;
  lineIndex: number;
  range?: {
    from: number;
    to: number;
    linewise: boolean;
    inclusive?: boolean;
  };
  message?: string;
  /** For table vertical motion target line index. */
  targetLineIndex?: number;
}

export interface MotionOptions {
  /** Visual mode allows the head to rest on line end. */
  visual?: boolean;
  /** Character for f/F/t/T. */
  findChar?: string;
  /** Reverse for ;/,. */
  reverse?: boolean;
  /** True when a count was explicitly typed (matters for gg / G). */
  countExplicit?: boolean;
}

function codepointAt(text: string, offset: number): string {
  const code = text.charCodeAt(offset);
  if (Number.isNaN(code)) return "";
  return text[offset] ?? "";
}

export function isVimWordChar(ch: string): boolean {
  if (!ch) return false;
  if (/\s/.test(ch)) return false;
  if (/[A-Za-z0-9_]/.test(ch)) return true;
  const code = ch.codePointAt(0) ?? 0;
  // CJK, kana, hangul, fullwidth forms count as word characters.
  if (
    (code >= 0x3040 && code <= 0x30ff) ||
    (code >= 0x3400 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xff10 && code <= 0xff19) ||
    (code >= 0xff21 && code <= 0xff3a) ||
    (code >= 0xff41 && code <= 0xff5a) ||
    code === 0xfffc
  ) {
    return true;
  }
  return false;
}

export type CharClass = "space" | "word" | "punct";

export function charClassAt(ch: string): CharClass {
  if (!ch || /\s/.test(ch)) return "space";
  return isVimWordChar(ch) ? "word" : "punct";
}

function lineEndPos(line: VimLine, visual: boolean): number {
  if (line.kind === "atom") return line.from;
  if (visual) return line.to;
  return Math.max(line.from, line.to - 1);
}

function nonEmptyLineIndices(buffer: VimBuffer, from: number, dir: 1 | -1): number[] {
  const out: number[] = [];
  for (let i = from + dir; i >= 0 && i < buffer.lines.length; i += dir) {
    const line = buffer.lines[i];
    if (line.kind !== "atom" && line.text.trim().length > 0) out.push(i);
    else if (line.kind === "atom") out.push(i);
  }
  return out;
}

function nextLineIndexForWord(
  buffer: VimBuffer,
  from: number,
  dir: 1 | -1,
): number {
  const candidates = nonEmptyLineIndices(buffer, from, dir);
  return candidates.length > 0 ? candidates[0] : -1;
}

function verticalMove(
  buffer: VimBuffer,
  line: VimLine,
  pos: number,
  delta: number,
  count: number,
  visual: boolean,
): MotionResult {
  const startIndex = lineIndexOf(buffer.lines, line);
  if (line.table) {
    const table = line.table;
    const targetRow = Math.max(
      0,
      Math.min(table.rowCount - 1, table.row + delta * count),
    );
    if (targetRow === table.row) {
      return {
        kind: "char",
        target: clampVisualNormal(line, pos, visual),
        lineIndex: startIndex,
      };
    }
    const targetLineIndex = buffer.lines.findIndex(
      (l) =>
        l.table &&
        l.table.tableId === table.tableId &&
        l.table.row === targetRow &&
        l.table.col === table.col,
    );
    if (targetLineIndex < 0) {
      return {
        kind: "char",
        target: clampVisualNormal(line, pos, visual),
        lineIndex: startIndex,
      };
    }
    const targetLine = buffer.lines[targetLineIndex];
    const col = lineColumn(line, pos);
    const target = clampNormalPosition(
      targetLine,
      targetLine.from + Math.min(col, Math.max(0, targetLine.text.length - 1)),
    );
    return {
      kind: "char",
      target,
      lineIndex: targetLineIndex,
      targetLineIndex,
    };
  }
  const desiredCol = lineColumn(line, pos);
  let targetIndex = startIndex;
  for (let step = 0; step < count; step += 1) {
    let next = targetIndex + delta;
    // Atom blocks are not character lines: j/k skips over them silently.
    while (
      next >= 0 &&
      next < buffer.lines.length &&
      buffer.lines[next].kind === "atom"
    ) {
      next += delta;
    }
    if (next < 0 || next >= buffer.lines.length) break;
    targetIndex = next;
  }
  const targetLine = buffer.lines[targetIndex];
  const target = clampVisualNormal(
    targetLine,
    targetLine.from +
      Math.min(desiredCol, Math.max(0, targetLine.text.length)),
    visual,
  );
  return {
    kind: "char",
    target,
    lineIndex: targetIndex,
    targetLineIndex: targetIndex,
  };
}

function clampVisualNormal(line: VimLine, pos: number, visual: boolean): number {
  if (visual && line.kind !== "atom") {
    return Math.min(Math.max(pos, line.from), line.to);
  }
  return clampNormalPosition(line, pos);
}

function horizontalMove(
  buffer: VimBuffer,
  line: VimLine,
  pos: number,
  delta: number,
  count: number,
  visual: boolean,
): MotionResult {
  if (line.kind === "atom") {
    return { kind: "char", target: line.from, lineIndex: lineIndexOf(buffer.lines, line) };
  }
  const max = lineEndPos(line, visual);
  const target = Math.max(line.from, Math.min(max, pos + delta * count));
  return {
    kind: "char",
    target,
    lineIndex: lineIndexOf(buffer.lines, line),
  };
}

function wordForward(
  buffer: VimBuffer,
  startPos: number,
  count: number,
  whitespaceOnly: boolean,
  visual: boolean,
): MotionResult {
  let lineIndex = lineIndexAtPosition(buffer.lines, startPos);
  let pos = startPos;
  const startLineIndex = lineIndex;
  for (let step = 0; step < count; step += 1) {
    const line = buffer.lines[lineIndex];
    if (pos >= line.to) {
      const next = nextLineIndexForWord(buffer, lineIndex, 1);
      if (next < 0) {
        return { kind: "char", target: startPos, lineIndex: startLineIndex };
      }
      lineIndex = next;
      pos = firstNonBlank(buffer.lines[lineIndex]);
      continue;
    }
    let offset = Math.max(0, pos - line.from);
    const text = line.text;
    const className = (idx: number) => {
      const ch = codepointAt(text, idx);
      if (/\s/.test(ch) || ch === "") return "space";
      if (whitespaceOnly) return "word";
      return charClassAt(ch);
    };
    const initial = className(offset);
    if (initial !== "space") {
      while (offset < text.length && className(offset) === initial) offset += 1;
    }
    while (offset < text.length && /\s/.test(text[offset])) offset += 1;
    if (offset >= text.length) {
      const next = nextLineIndexForWord(buffer, lineIndex, 1);
      if (next < 0) {
        pos = clampVisualNormal(line, line.to, visual);
        break;
      }
      lineIndex = next;
      const nextLine = buffer.lines[lineIndex];
      pos = nextLine.kind === "atom"
        ? nextLine.from
        : firstNonBlank(nextLine);
    } else {
      pos = line.from + offset;
    }
  }
  const finalLine = buffer.lines[lineIndex];
  return {
    kind: "char",
    target: clampVisualNormal(finalLine, pos, visual),
    lineIndex,
    targetLineIndex: lineIndex,
  };
}

function wordBackward(
  buffer: VimBuffer,
  startPos: number,
  count: number,
  whitespaceOnly: boolean,
  visual: boolean,
): MotionResult {
  let lineIndex = lineIndexAtPosition(buffer.lines, startPos);
  let pos = startPos;
  const startLineIndex = lineIndex;
  for (let step = 0; step < count; step += 1) {
    const line = buffer.lines[lineIndex];
    let offset = Math.max(0, pos - line.from);
    if (offset <= 0) {
      const prev = nextLineIndexForWord(buffer, lineIndex, -1);
      if (prev < 0) {
        return { kind: "char", target: startPos, lineIndex: startLineIndex };
      }
      lineIndex = prev;
      const prevLine = buffer.lines[lineIndex];
      pos =
        prevLine.kind === "atom"
          ? prevLine.from
          : Math.max(prevLine.from, prevLine.to - 1);
      continue;
    }
    const text = line.text;
    const classOf = (idx: number) => {
      const ch = codepointAt(text, idx);
      if (/\s/.test(ch) || ch === "") return "space";
      if (whitespaceOnly) return "word";
      return charClassAt(ch);
    };
    offset -= 1;
    while (offset > 0 && classOf(offset) === "space") offset -= 1;
    if (classOf(offset) === "space") {
      // Only whitespace before cursor on this line: jump to previous word end.
      const prev = nextLineIndexForWord(buffer, lineIndex, -1);
      if (prev < 0) {
        pos = line.from;
        break;
      }
      lineIndex = prev;
      const prevLine = buffer.lines[lineIndex];
      pos =
        prevLine.kind === "atom"
          ? prevLine.from
          : Math.max(prevLine.from, prevLine.to - 1);
      continue;
    }
    const cls = classOf(offset);
    while (offset > 0 && classOf(offset - 1) === cls) offset -= 1;
    pos = line.from + offset;
  }
  const finalLine = buffer.lines[lineIndex];
  return {
    kind: "char",
    target: clampVisualNormal(finalLine, pos, visual),
    lineIndex,
    targetLineIndex: lineIndex,
  };
}

function wordEnd(
  buffer: VimBuffer,
  startPos: number,
  count: number,
  whitespaceOnly: boolean,
  visual: boolean,
): MotionResult {
  let lineIndex = lineIndexAtPosition(buffer.lines, startPos);
  let pos = startPos;
  const startLineIndex = lineIndex;
  for (let step = 0; step < count; step += 1) {
    let line = buffer.lines[lineIndex];
    let offset = Math.max(0, pos - line.from);
    const classOf = (text: string, idx: number) => {
      const ch = codepointAt(text, idx);
      if (/\s/.test(ch) || ch === "") return "space";
      if (whitespaceOnly) return "word";
      return charClassAt(ch);
    };
    offset += 1;
    while (offset < line.text.length && classOf(line.text, offset) === "space") {
      offset += 1;
    }
    if (offset >= line.text.length) {
      const next = nextLineIndexForWord(buffer, lineIndex, 1);
      if (next < 0) {
        if (step === 0) {
          return { kind: "char", target: startPos, lineIndex: startLineIndex };
        }
        break;
      }
      lineIndex = next;
      line = buffer.lines[lineIndex];
      if (line.kind === "atom") {
        pos = line.from;
        break;
      }
      offset = Math.max(0, firstNonBlank(line) - line.from);
      while (
        offset < line.text.length &&
        classOf(line.text, offset) === "space"
      ) {
        offset += 1;
      }
      if (offset >= line.text.length) {
        continue;
      }
    }
    const cls = classOf(line.text, offset);
    while (
      offset + 1 < line.text.length &&
      classOf(line.text, offset + 1) === cls
    ) {
      offset += 1;
    }
    pos = line.from + offset;
  }
  const finalLine = buffer.lines[lineIndex];
  return {
    kind: "char",
    target: clampVisualNormal(finalLine, pos, visual),
    lineIndex,
    targetLineIndex: lineIndex,
  };
}

function findCharOnLine(
  line: VimLine,
  pos: number,
  char: string,
  kind: "f" | "F" | "t" | "T",
  count: number,
  reverse: boolean,
): number | null {
  if (line.kind === "atom") return null;
  const text = line.text;
  if (!char || char.length === 0) return null;
  const cursorOffset = Math.max(0, pos - line.from);
  const forward = kind === "f" || kind === "t";
  // `reverse` flips the lookup direction when repeating with `,`.
  const actualForward = reverse ? !forward : forward;
  let idx = cursorOffset;
  for (let step = 0; step < count; step += 1) {
    let found = -1;
    if (actualForward) {
      for (let i = idx + 1; i < text.length; i += 1) {
        if (text[i] === char) {
          found = i;
          break;
        }
      }
    } else {
      for (let i = idx - 1; i >= 0; i -= 1) {
        if (text[i] === char) {
          found = i;
          break;
        }
      }
    }
    if (found < 0) return null;
    idx = found;
  }
  const isTill = kind === "t" || kind === "T";
  const logicalForward = reverse
    ? !(kind === "f" || kind === "t")
    : kind === "f" || kind === "t";
  if (isTill) {
    return line.from + idx + (logicalForward ? -1 : 1);
  }
  return line.from + idx;
}

function bracketMatch(
  _buffer: VimBuffer,
  line: VimLine,
  pos: number,
): number | null {
  return percentWithinText(line, pos);
}

function percentWithinText(line: VimLine, pos: number): number | null {
  const pairs: Record<string, string> = {
    "(": ")",
    ")": "(",
    "[": "]",
    "]": "[",
    "{": "}",
    "}": "{",
  };
  const text = line.text;
  const offset = Math.max(0, Math.min(pos - line.from, text.length - 1));
  const ch = text[offset];
  if (!ch || !(ch in pairs)) return null;
  const open = "([{".includes(ch);
  const match = pairs[ch];
  if (open) {
    let depth = 0;
    for (let i = offset; i < text.length; i += 1) {
      if (text[i] === ch) depth += 1;
      else if (text[i] === match) {
        depth -= 1;
        if (depth === 0) return line.from + i;
      }
    }
  } else {
    let depth = 0;
    for (let i = offset; i >= 0; i -= 1) {
      if (text[i] === ch) depth += 1;
      else if (text[i] === match) {
        depth -= 1;
        if (depth === 0) return line.from + i;
      }
    }
  }
  return null;
}

export function computeMotion(
  buffer: VimBuffer,
  startPos: number,
  motion: VimMotionSpec | string,
  count: number,
  options: MotionOptions = {},
): MotionResult {
  const visual = options.visual ?? false;
  const lineIndex = lineIndexAtPosition(buffer.lines, startPos);
  const line = buffer.lines[Math.max(0, lineIndex)];
  if (!line) {
    return { kind: "none", target: startPos, lineIndex: 0 };
  }
  const start = visual
    ? clampVisualNormal(line, startPos, true)
    : clampNormalPosition(line, startPos);

  switch (motion) {
    case "h":
    case "ArrowLeft":
    case "Backspace":
      return rangeResult(
        horizontalMove(buffer, line, start, -1, count, visual),
        start,
        "exclusive-back",
      );
    case "l":
    case "ArrowRight":
    case "Space":
      return rangeResult(
        horizontalMove(buffer, line, start, 1, count, visual),
        start,
        "exclusive-forward",
      );
    case "j":
    case "ArrowDown":
      return verticalOpResult(buffer, line, start, 1, count, visual);
    case "k":
    case "ArrowUp":
      return verticalOpResult(buffer, line, start, -1, count, visual);
    case "Enter": {
      const target = verticalMove(buffer, line, start, 1, 1, visual);
      const targetLine = buffer.lines[target.lineIndex];
      const pos = targetLine.kind === "atom"
        ? targetLine.from
        : firstNonBlank(targetLine);
      return {
        kind: "char",
        target: clampVisualNormal(targetLine, pos, visual),
        lineIndex: target.lineIndex,
        targetLineIndex: target.lineIndex,
        range: {
          from: line.textblockFrom,
          to: targetLine.textblockTo,
          linewise: true,
        },
      };
    }
    case "0":
    case "Home":
      return {
        kind: "char",
        target: line.from,
        lineIndex,
        range: opRangeForChar(line.from, start),
      };
    case "^": {
      const pos = firstNonBlank(line);
      return {
        kind: "char",
        target: pos,
        lineIndex,
        range: opRangeForChar(pos, start),
      };
    }
    case "$":
    case "End":
    case "ArrowDown$": {
      const pos = lineEndPos(line, visual);
      const endTo = line.to;
      return {
        kind: "char",
        target: pos,
        lineIndex,
        range:
          endTo > start
            ? { from: start, to: endTo, linewise: false, inclusive: true }
            : { from: start, to: start, linewise: false },
      };
    }
    case "w":
      return rangeResult(
        wordForward(buffer, start, count, false, visual),
        start,
        "exclusive-forward",
      );
    case "W":
      return rangeResult(
        wordForward(buffer, start, count, true, visual),
        start,
        "exclusive-forward",
      );
    case "b":
      return rangeResult(
        wordBackward(buffer, start, count, false, visual),
        start,
        "exclusive-back",
      );
    case "B":
      return rangeResult(
        wordBackward(buffer, start, count, true, visual),
        start,
        "exclusive-back",
      );
    case "e":
      return rangeResult(
        wordEnd(buffer, start, count, false, visual),
        start,
        "inclusive-forward",
      );
    case "E":
      return rangeResult(
        wordEnd(buffer, start, count, true, visual),
        start,
        "inclusive-forward",
      );
    case "gg":
    case "G": {
      const explicit = options.countExplicit ?? count > 1;
      const targetIndex =
        motion === "gg"
          ? Math.max(
              0,
              Math.min(
                buffer.lines.length - 1,
                (explicit ? count : 1) - 1,
              ),
            )
          : Math.max(
              0,
              Math.min(
                buffer.lines.length - 1,
                explicit ? count - 1 : buffer.lines.length - 1,
              ),
            );
      const targetLine = buffer.lines[Math.max(0, targetIndex)];
      const pos =
        targetLine.kind === "atom"
          ? targetLine.from
          : firstNonBlank(targetLine);
      return {
        kind: "line",
        target: pos,
        lineIndex: targetIndex,
        targetLineIndex: targetIndex,
        range: {
          from: Math.min(line.textblockFrom, targetLine.textblockFrom),
          to: Math.max(line.textblockTo, targetLine.textblockTo),
          linewise: true,
        },
      };
    }
    case "%": {
      const pos = bracketMatch(buffer, line, start);
      if (pos === null) {
        return {
          kind: "char",
          target: start,
          lineIndex,
          message: "未找到匹配的括号",
        };
      }
      return {
        kind: "char",
        target: pos,
        lineIndex,
        range: {
          from: Math.min(start, pos),
          to: Math.max(start, pos) + 1,
          linewise: false,
          inclusive: true,
        },
      };
    }
    case "f":
    case "F":
    case "t":
    case "T": {
      const char = options.findChar ?? "";
      const pos = findCharOnLine(
        line,
        start,
        char,
        motion,
        count,
        options.reverse ?? false,
      );
      if (pos === null) {
        return {
          kind: "char",
          target: start,
          lineIndex,
          message: hintFindCharMiss(char),
        };
      }
      const forward = motion === "f" || motion === "t";
      return {
        kind: "char",
        target: clampVisualNormal(line, pos, visual),
        lineIndex,
        range: forward
          ? { from: start, to: Math.max(start, pos + 1), linewise: false, inclusive: true }
          : { from: pos, to: start + 1, linewise: false, inclusive: true },
      };
    }
    case "ArrowLeft$":
      return {
        kind: "char",
        target: line.from,
        lineIndex,
      };
    default:
      return { kind: "none", target: start, lineIndex };
  }
}

function rangeResult(
  moved: MotionResult,
  start: number,
  mode: "exclusive-forward" | "exclusive-back" | "inclusive-forward",
): MotionResult {
  const target = moved.target;
  if (mode === "exclusive-forward") {
    return {
      ...moved,
      range:
        target > start
          ? { from: start, to: target, linewise: false }
          : { from: start, to: start, linewise: false },
    };
  }
  if (mode === "exclusive-back") {
    return {
      ...moved,
      range:
        target < start
          ? { from: target, to: start, linewise: false }
          : { from: start, to: start, linewise: false },
    };
  }
  return {
    ...moved,
    range:
      target >= start
        ? { from: start, to: target + 1, linewise: false, inclusive: true }
        : { from: target, to: start + 1, linewise: false, inclusive: true },
  };
}

function verticalOpResult(
  buffer: VimBuffer,
  line: VimLine,
  start: number,
  delta: number,
  count: number,
  visual: boolean,
): MotionResult {
  const moved = verticalMove(buffer, line, start, delta, count, visual);
  const targetLine = buffer.lines[moved.lineIndex];
  if (isTable(line) || targetLine?.table) {
    return moved;
  }
  const startIndex = lineIndexOf(buffer.lines, line);
  const from = Math.min(startIndex, moved.lineIndex);
  const to = Math.max(startIndex, moved.lineIndex);
  return {
    ...moved,
    kind: "line",
    range: {
      from: buffer.lines[from].textblockFrom,
      to: buffer.lines[to].textblockTo,
      linewise: true,
    },
  };
}

function isTable(line: VimLine): boolean {
  return !!line.table;
}

function opRangeForChar(target: number, start: number): MotionResult["range"] {
  if (target < start) return { from: target, to: start, linewise: false };
  if (target > start) return { from: start, to: target, linewise: false };
  return { from: start, to: start, linewise: false };
}

/** Resolve a vertical target line index (table aware). */
export function resolveVerticalTarget(
  buffer: VimBuffer,
  line: VimLine,
  delta: number,
  count: number,
): number {
  const startIndex = lineIndexOf(buffer.lines, line);
  if (line.table) {
    const table = line.table;
    const targetRow = Math.max(
      0,
      Math.min(table.rowCount - 1, table.row + delta * count),
    );
    const idx = buffer.lines.findIndex(
      (l) =>
        l.table &&
        l.table.tableId === table.tableId &&
        l.table.row === targetRow &&
        l.table.col === table.col,
    );
    return idx < 0 ? startIndex : idx;
  }
  let target = startIndex;
  for (let step = 0; step < count; step += 1) {
    let next = target + delta;
    while (
      next >= 0 &&
      next < buffer.lines.length &&
      buffer.lines[next].kind === "atom"
    ) {
      next += delta;
    }
    if (next < 0 || next >= buffer.lines.length) break;
    target = next;
  }
  return target;
}

export function linewiseMotionLines(
  buffer: VimBuffer,
  startPos: number,
  motion: string,
  count: number,
): number[] | null {
  if (motion !== "j" && motion !== "k") return null;
  const lineIndex = lineIndexAtPosition(buffer.lines, startPos);
  const target = resolveVerticalTarget(
    buffer,
    buffer.lines[lineIndex],
    motion === "j" ? 1 : -1,
    count,
  );
  const lo = Math.min(lineIndex, target);
  const hi = Math.max(lineIndex, target);
  const out: number[] = [];
  for (let i = lo; i <= hi; i += 1) out.push(i);
  return out;
}

/** Return the first nonblank target position for linewise deletes. */
export function landingAfterDelete(
  buffer: VimBuffer,
  startIndex: number,
  endIndex: number,
): number {
  const next = buffer.lines[endIndex + 1];
  if (next) {
    return next.kind === "atom" ? next.from : firstNonBlank(next);
  }
  for (let i = startIndex - 1; i >= 0; i -= 1) {
    const prev = buffer.lines[i];
    if (prev.kind === "atom") return prev.from;
    if (!prev.isEmpty) return Math.max(prev.from, prev.to - 1);
  }
  return buffer.lines[0]?.from ?? 1;
}

export {
  clampInsertPosition,
  clampNormalPosition,
  findLineByBlockPos,
  lineAt,
  lineColumn,
};
