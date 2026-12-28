import { charClassAt } from "./motions";
import { lineIndexAtPosition } from "./buffer";
import type { VimBuffer, VimLine, VimTextObjectKind, VimTextObjectSpec } from "./types";

export interface TextObjectRange {
  from: number;
  to: number;
  linewise: boolean;
  text: string;
  kind: VimTextObjectKind;
  /** For paragraph text objects: the line index they were resolved on. */
  lineIndex: number;
}

const OBJECT_KINDS: Record<VimTextObjectSpec, VimTextObjectKind> = {
  iw: "word-inner",
  aw: "word-a",
  'i"': "quote-double",
  'a"': "quote-double",
  "i'": "quote-single",
  "a'": "quote-single",
  "i(": "paren",
  "a(": "paren",
  "i[": "bracket",
  "a[": "bracket",
  "i{": "brace",
  "a{": "brace",
  ip: "para-inner",
  ap: "para-a",
};

export function isTextObjectSpec(value: string): value is VimTextObjectSpec {
  return value in OBJECT_KINDS;
}

export function textObjectKind(spec: VimTextObjectSpec): VimTextObjectKind {
  return OBJECT_KINDS[spec];
}

export function isInnerSpec(spec: VimTextObjectSpec): boolean {
  return spec.startsWith("i");
}

function wordObject(
  line: VimLine,
  pos: number,
  outer: boolean,
): { from: number; to: number } {
  const text = line.text;
  if (text.length === 0) return { from: line.from, to: line.from };
  const offset = Math.max(0, Math.min(pos - line.from, text.length - 1));
  const cls = charClassAt(text[offset] ?? "");
  const isSpaceClass = (i: number) => /\s/.test(text[i] ?? "");
  const matches = (i: number) =>
    cls === "space" ? isSpaceClass(i) : charClassAt(text[i] ?? "") === cls;

  let start = offset;
  let end = offset + 1;
  while (start > 0 && matches(start - 1)) start -= 1;
  while (end < text.length && matches(end)) end += 1;

  if (!outer) {
    return { from: line.from + start, to: line.from + end };
  }
  // `aw`: include following whitespace when available, else leading whitespace.
  if (cls !== "space") {
    let trailing = end;
    while (trailing < text.length && /\s/.test(text[trailing])) trailing += 1;
    if (trailing > end) {
      return { from: line.from + start, to: line.from + trailing };
    }
    let leading = start;
    while (leading > 0 && /\s/.test(text[leading - 1])) leading -= 1;
    return { from: line.from + leading, to: line.from + end };
  }
  // Cursor on whitespace: select the whitespace run itself.
  return { from: line.from + start, to: line.from + end };
}

function quoteObject(
  line: VimLine,
  pos: number,
  quote: string,
  outer: boolean,
): { from: number; to: number } | null {
  const text = line.text;
  if (!text.includes(quote)) return null;
  const offset = Math.max(0, Math.min(pos - line.from, text.length));
  // Find the pair enclosing the cursor (or immediately after it).
  let open = -1;
  let close = -1;
  let count = 0;
  let currentOpen = -1;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== quote) continue;
    if (count % 2 === 0) {
      currentOpen = i;
    } else if (currentOpen >= 0) {
      if (offset <= i && offset >= currentOpen) {
        open = currentOpen;
        close = i;
        break;
      }
    }
    count += 1;
  }
  if (open < 0) {
    // Try a pair starting at/after cursor.
    for (let i = Math.max(0, offset); i < text.length; i += 1) {
      if (text[i] === quote) {
        const partner = text.indexOf(quote, i + 1);
        if (partner > i) {
          open = i;
          close = partner;
          break;
        }
      }
    }
  }
  if (open < 0 || close < 0) return null;
  if (outer) return { from: line.from + open, to: line.from + close + 1 };
  return { from: line.from + open + 1, to: line.from + close };
}

function bracketObject(
  line: VimLine,
  pos: number,
  open: string,
  close: string,
  outer: boolean,
): { from: number; to: number } | null {
  const text = line.text;
  const offset = Math.max(0, Math.min(pos - line.from, text.length - 1));
  // Find nearest unmatched opening at or before offset and its matching close.
  let openIndex = -1;
  let depth = 0;
  for (let i = offset; i >= 0; i -= 1) {
    if (text[i] === close) {
      // The closing bracket under the cursor is the pair we are resolving.
      if (i === offset) continue;
      depth += 1;
    } else if (text[i] === open) {
      if (depth === 0) {
        openIndex = i;
        break;
      }
      depth -= 1;
    }
  }
  if (openIndex < 0) {
    // Cursor might sit just outside before an opening bracket.
    for (let i = offset; i < text.length; i += 1) {
      if (text[i] === open) {
        openIndex = i;
        break;
      }
    }
  }
  if (openIndex < 0) return null;
  let nest = 0;
  let closeIndex = -1;
  for (let i = openIndex; i < text.length; i += 1) {
    if (text[i] === open) nest += 1;
    else if (text[i] === close) {
      nest -= 1;
      if (nest === 0) {
        closeIndex = i;
        break;
      }
    }
  }
  if (closeIndex < 0) return null;
  if (outer) return { from: line.from + openIndex, to: line.from + closeIndex + 1 };
  return { from: line.from + openIndex + 1, to: line.from + closeIndex };
}

export function findTextObject(
  buffer: VimBuffer,
  pos: number,
  spec: VimTextObjectSpec,
): TextObjectRange | null {
  const lineIndex = lineIndexAtPosition(buffer.lines, pos);
  const line = buffer.lines[lineIndex];
  if (!line || line.kind === "atom") return null;
  const kind = textObjectKind(spec);
  const inner = isInnerSpec(spec);
  let range: { from: number; to: number } | null = null;
  let linewise = false;

  switch (kind) {
    case "word-inner":
    case "word-a":
      range = wordObject(line, pos, kind === "word-a");
      break;
    case "quote-double":
      range = quoteObject(line, pos, '"', !inner);
      break;
    case "quote-single":
      range = quoteObject(line, pos, "'", !inner);
      break;
    case "paren":
      range = bracketObject(line, pos, "(", ")", !inner);
      if (!range) {
        range = bracketObject(line, pos, "（", "）", !inner);
      }
      break;
    case "bracket":
      range = bracketObject(line, pos, "[", "]", !inner);
      if (!range) range = bracketObject(line, pos, "【", "】", !inner);
      break;
    case "brace":
      range = bracketObject(line, pos, "{", "}", !inner);
      if (!range) range = bracketObject(line, pos, "｛", "｝", !inner);
      break;
    case "para-inner": {
      if (line.kind === "table_cell") return null;
      range = { from: line.from, to: line.to };
      linewise = false;
      break;
    }
    case "para-a": {
      if (line.kind === "table_cell") return null;
      const next = buffer.lines[lineIndex + 1];
      const includeNext =
        next &&
        next.kind !== "atom" &&
        !next.table &&
        next.isEmpty &&
        next.textblockFrom >= line.textblockTo;
      if (includeNext) {
        range = { from: line.textblockFrom, to: next.textblockTo };
        linewise = true;
      } else {
        range = { from: line.from, to: line.to };
        linewise = false;
      }
      break;
    }
  }

  if (!range || range.to < range.from) {
    if (range && range.to === range.from && kind !== "word-inner") {
      return null;
    }
    if (kind !== "word-inner" && kind !== "word-a") return null;
  }
  if (!range) return null;
  const text =
    kind === "para-a" && linewise
      ? buffer.lines
          .slice(lineIndex, lineIndex + 2)
          .map((l) => l.text)
          .join("\n")
      : rangeToText(buffer, range);
  return {
    from: range.from,
    to: range.to,
    linewise,
    text,
    kind,
    lineIndex,
  };
}

function rangeToText(buffer: VimBuffer, range: { from: number; to: number }): string {
  let out = "";
  for (const line of buffer.lines) {
    if (line.kind === "atom") continue;
    const a = Math.max(range.from, line.from);
    const b = Math.min(range.to, line.to);
    if (b <= a) continue;
    out += line.text.slice(a - line.from, b - line.from);
    if (range.to > line.to) out += "\n";
  }
  return out.replace(/\n$/, "");
}

export { wordObject };
