// @vitest-environment node
import { describe, expect, it } from "vitest";
import { computeMotion, charClassAt, isVimWordChar } from "./motions";
import { buildVimBuffer, lineAt, lineIndexAtPosition } from "./buffer";
import { buf, codeBlock, docOf, h, hr, p, quote, schema, table, ul } from "./testHelpers";

function linePos(buffer: ReturnType<typeof buf>, index: number, column = 0): number {
  const line = buffer.lines[index];
  if (line.kind === "atom") return line.from;
  return line.from + Math.min(column, Math.max(0, line.text.length - 1));
}

describe("char class helpers", () => {
  it.each([
    ["a", "word"],
    ["Z", "word"],
    ["0", "word"],
    ["_", "word"],
    ["中", "word"],
    ["か", "word"],
    ["한", "word"],
    ["\uFFFC", "word"],
    [" ", "space"],
    ["\t", "space"],
    [".", "punct"],
    ["-", "punct"],
    ["（", "punct"],
  ] as const)("classifies %j as %s", (ch, expected) => {
    expect(charClassAt(ch)).toBe(expected);
    if (expected === "word") expect(isVimWordChar(ch)).toBe(true);
    if (expected === "punct") expect(isVimWordChar(ch)).toBe(false);
  });

  it("treats empty text as space class and false word char", () => {
    expect(charClassAt("")).toBe("space");
    expect(isVimWordChar("")).toBe(false);
  });
});

describe("horizontal motions", () => {
  const buffer = buf(docOf(p("abcdef")), 3);

  it("h moves one character left", () => {
    const r = computeMotion(buffer, 3, "h", 1);
    expect(r.kind).toBe("char");
    expect(r.target).toBe(2);
    expect(r.range).toEqual({ from: 2, to: 3, linewise: false });
  });

  it("l moves one character right", () => {
    const r = computeMotion(buffer, 3, "l", 1);
    expect(r.target).toBe(4);
    expect(r.range).toEqual({ from: 3, to: 4, linewise: false });
  });

  it("h stops at line start", () => {
    const r = computeMotion(buffer, 1, "h", 9);
    expect(r.target).toBe(1);
    expect(r.range).toEqual({ from: 1, to: 1, linewise: false });
  });

  it("l stops on the last character in Normal mode", () => {
    const r = computeMotion(buffer, 4, "l", 9);
    expect(r.target).toBe(6);
    expect(r.range).toEqual({ from: 4, to: 6, linewise: false });
  });

  it("l can rest on line end in Visual mode", () => {
    const r = computeMotion(buffer, 6, "l", 5, { visual: true });
    expect(r.target).toBe(7);
  });

  it.each([
    ["ArrowLeft", 2],
    ["ArrowRight", 4],
    ["Backspace", 2],
    ["Space", 4],
  ] as const)("%s maps to horizontal movement", (motion, target) => {
    const r = computeMotion(buffer, 3, motion, 1);
    expect(r.target).toBe(target);
  });

  it("h/l do not wrap across blocks", () => {
    const multi = buf(docOf(p("one"), p("two")), 1);
    expect(computeMotion(multi, 1, "h", 1).target).toBe(1);
    expect(computeMotion(multi, 3, "l", 5).target).toBe(3);
  });

  it("horizontal motion on an empty block stays at block start", () => {
    const empty = buf(docOf(p("")), 1);
    expect(computeMotion(empty, 1, "l", 1).target).toBe(1);
    expect(computeMotion(empty, 1, "h", 1).target).toBe(1);
  });
});

describe("line start and end", () => {
  const buffer = buf(docOf(p("  hello world  ")), 5);
  const line = buffer.lines[0];

  it("0 moves to the first column", () => {
    const r = computeMotion(buffer, 6, "0", 1);
    expect(r.target).toBe(line.from);
    expect(r.range).toEqual({ from: line.from, to: 6, linewise: false });
  });

  it("Home aliases 0", () => {
    expect(computeMotion(buffer, 8, "Home", 1).target).toBe(line.from);
  });

  it("^ moves to the first non-blank", () => {
    const r = computeMotion(buffer, 12, "^", 1);
    expect(r.target).toBe(line.from + 2);
  });

  it("^ on a blank line returns the line start", () => {
    const blank = buf(docOf(p("   ")), 2);
    expect(computeMotion(blank, 2, "^", 1).target).toBe(blank.lines[0].from);
  });

  it("$ moves to the last character", () => {
    const r = computeMotion(buffer, 3, "$", 1);
    expect(r.target).toBe(line.to - 1);
    expect(r.range).toEqual({
      from: 3,
      to: line.to,
      linewise: false,
      inclusive: true,
    });
  });

  it("$ in Visual mode reaches line end boundary", () => {
    expect(computeMotion(buffer, 3, "$", 1, { visual: true }).target).toBe(line.to);
  });

  it("End aliases $", () => {
    expect(computeMotion(buffer, 3, "End", 1).target).toBe(line.to - 1);
  });

  it("0 at line start produces an empty range", () => {
    const r = computeMotion(buffer, line.from, "0", 1);
    expect(r.target).toBe(line.from);
    expect(r.range).toEqual({ from: line.from, to: line.from, linewise: false });
  });
});

describe("vertical motions", () => {
  const doc = docOf(p("abcde"), p("xy"), p("  hello"), p(""));
  const buffer = buf(doc, 1);

  it("j moves to the same column on the next line", () => {
    const r = computeMotion(buffer, linePos(buffer, 0, 2), "j", 1);
    expect(r.target).toBe(linePos(buffer, 1, 1));
    expect(r.lineIndex).toBe(1);
  });

  it("j clamps the column to a shorter line", () => {
    const r = computeMotion(buffer, linePos(buffer, 0, 4), "j", 1);
    expect(r.target).toBe(buffer.lines[1].from + 1);
  });

  it("k restores the desired column only within the target line", () => {
    const from = buffer.lines[1].from + 1;
    expect(computeMotion(buffer, from, "k", 1).target).toBe(
      buffer.lines[0].from + 1,
    );
  });

  it("j with a count crosses multiple lines", () => {
    const r = computeMotion(buffer, linePos(buffer, 0, 2), "j", 2);
    expect(r.lineIndex).toBe(2);
    expect(r.target).toBe(buffer.lines[2].from + Math.min(2, buffer.lines[2].text.length - 1));
  });

  it("j stops at the last line", () => {
    const r = computeMotion(buffer, linePos(buffer, 3, 0), "j", 9);
    expect(r.target).toBe(buffer.lines[3].from);
    expect(r.lineIndex).toBe(3);
  });

  it("k stops at the first line", () => {
    const r = computeMotion(buffer, linePos(buffer, 0, 3), "k", 9);
    expect(r.target).toBe(buffer.lines[0].from + 3);
    expect(r.lineIndex).toBe(0);
  });

  it("j/k with line range flags linewise ranges", () => {
    const r = computeMotion(buffer, linePos(buffer, 0, 1), "j", 1);
    expect(r.kind).toBe("line");
    expect(r.range?.linewise).toBe(true);
    expect(r.range?.from).toBe(buffer.lines[0].textblockFrom);
    expect(r.range?.to).toBe(buffer.lines[1].textblockTo);
  });

  it("ArrowDown and ArrowUp alias j/k", () => {
    const p0 = linePos(buffer, 0, 1);
    expect(computeMotion(buffer, p0, "ArrowDown", 1).lineIndex).toBe(1);
    expect(
      computeMotion(buffer, buffer.lines[1].from, "ArrowUp", 1).lineIndex,
    ).toBe(0);
  });

  it("j/k on a table column stay inside the same column", () => {
    const tdoc = docOf(table([["a1", "b1"], ["a2", "b2"], ["a3", "b3"]]));
    const tb = buf(tdoc, 1);
    const row1Col1 = tb.lines.find(
      (l) => l.table?.row === 1 && l.table?.col === 1,
    )!;
    const down = computeMotion(tb, row1Col1.from, "j", 1);
    expect(down.lineIndex).toBe(tb.lines.indexOf(tb.lines.find((l) => l.table?.row === 2 && l.table?.col === 1)!));
    expect(lineAt(tb.lines, down.target).table?.col).toBe(1);
  });

  it("table j at last row and k at first row do not leave the table", () => {
    const tdoc = docOf(table([["a1", "b1"], ["a2", "b2"]]));
    const tb = buf(tdoc, 1);
    const first = tb.lines[0];
    const k = computeMotion(tb, first.from, "k", 1);
    expect(k.lineIndex).toBe(0);
    expect(k.target).toBe(first.from);
    const last = tb.lines[tb.lines.length - 1];
    const j = computeMotion(tb, last.from, "j", 1);
    expect(j.lineIndex).toBe(tb.lines.length - 1);
    expect(j.target).toBe(last.from);
  });

  it("j/k skip atom blocks and land on the next text block", () => {
    const adoc = docOf(p("top"), hr(), p("bottom"));
    const ab = buf(adoc, 1);
    const j = computeMotion(ab, ab.lines[0].from, "j", 1);
    expect(j.lineIndex).toBe(2);
    expect(j.target).toBe(ab.lines[2].from);
    const k = computeMotion(ab, ab.lines[2].from, "k", 1);
    expect(k.lineIndex).toBe(0);
    expect(k.target).toBe(ab.lines[0].from);
  });

  it("j across code logical lines moves line by line", () => {
    const cdoc = docOf(p("before"), codeBlock("l1\nl2\nl3"), p("after"));
    const cb = buf(cdoc, 1);
    const lines = cb.lines;
    const codeLines = lines.filter((l) => l.kind === "code_line");
    const j = computeMotion(cb, codeLines[0].from, "j", 1);
    expect(j.target).toBe(codeLines[1].from);
    expect(j.lineIndex).toBe(lines.indexOf(codeLines[1]));
  });

  it("k from the first code line reaches the previous block", () => {
    const cdoc = docOf(p("before"), codeBlock("l1\nl2"), p("after"));
    const cb = buf(cdoc, 1);
    const codeLines = cb.lines.filter((l) => l.kind === "code_line");
    const k = computeMotion(cb, codeLines[0].from, "k", 1);
    expect(k.lineIndex).toBe(0);
    expect(k.target).toBe(cb.lines[0].from);
  });

  it("j from the last code line reaches the next block", () => {
    const cdoc = docOf(p("before"), codeBlock("l1\nl2"), p("after"));
    const cb = buf(cdoc, 1);
    const codeLines = cb.lines.filter((l) => l.kind === "code_line");
    const j = computeMotion(cb, codeLines[codeLines.length - 1].from, "j", 1);
    const last = cb.lines[cb.lines.length - 1];
    expect(j.lineIndex).toBe(cb.lines.indexOf(last));
    expect(j.target).toBe(last.from);
  });

  it("Enter moves to the next line first non-blank as linewise", () => {
    const r = computeMotion(buffer, linePos(buffer, 0, 4), "Enter", 1);
    expect(r.lineIndex).toBe(1);
    expect(r.target).toBe(buffer.lines[1].from);
    expect(r.range?.linewise).toBe(true);
  });

  it("Enter on the last line stays put", () => {
    const last = buffer.lines[buffer.lines.length - 1];
    const r = computeMotion(buffer, last.from, "Enter", 1);
    expect(r.lineIndex).toBe(buffer.lines.length - 1);
  });
});

describe("word motions", () => {
  const buffer = buf(docOf(p("one two-three  four")), 1);
  const line = buffer.lines[0];

  it("w moves to the start of the next word", () => {
    expect(computeMotion(buffer, line.from, "w", 1).target).toBe(line.from + 4);
  });

  it("w walks punctuation and words according to Vim classes", () => {
    const atTwo = line.from + 4;
    const dash = computeMotion(buffer, atTwo, "w", 1).target;
    expect(dash).toBe(line.from + 7);
    expect(computeMotion(buffer, dash, "w", 1).target).toBe(line.from + 8);
    expect(computeMotion(buffer, line.from + 8, "w", 1).target).toBe(line.from + 15);
  });

  it("W treats punctuation as part of the WORD", () => {
    expect(computeMotion(buffer, line.from, "W", 1).target).toBe(line.from + 4);
  });

  it("w with count lands on the nth word", () => {
    expect(computeMotion(buffer, line.from, "w", 3).target).toBe(line.from + 8);
  });

  it("w at the final word moves to the last character", () => {
    const last = buf(docOf(p("one two")), 1);
    const l0 = last.lines[0];
    expect(computeMotion(last, l0.from + 4, "w", 1).target).toBe(l0.to - 1);
  });

  it("w crosses to the next block", () => {
    const multi = buf(docOf(p("one"), p("two")), 1);
    const r = computeMotion(multi, multi.lines[0].from + 1, "w", 1);
    expect(r.lineIndex).toBe(1);
    expect(r.target).toBe(multi.lines[1].from);
  });

  it("w crosses code logical lines", () => {
    const cdoc = docOf(codeBlock("aa bb\ncc dd"));
    const cb = buf(cdoc, 1);
    const lines = cb.lines;
    expect(computeMotion(cb, lines[0].from, "w", 1).target).toBe(lines[0].from + 3);
    expect(computeMotion(cb, lines[0].from + 3, "w", 1).target).toBe(lines[1].from);
    expect(computeMotion(cb, lines[1].from, "w", 1).target).toBe(lines[1].from + 3);
  });

  it("b moves to the start of the previous word", () => {
    const atFour = line.from + 15;
    expect(computeMotion(buffer, atFour, "b", 1).target).toBe(line.from + 8);
  });

  it("b walks back over punctuation classes", () => {
    const atThree = line.from + 8;
    expect(computeMotion(buffer, atThree, "b", 1).target).toBe(line.from + 7);
    expect(computeMotion(buffer, line.from + 7, "b", 1).target).toBe(line.from + 4);
  });

  it("B moves by WORD backward", () => {
    const atFour = line.from + 15;
    expect(computeMotion(buffer, atFour, "B", 1).target).toBe(line.from + 4);
    expect(computeMotion(buffer, line.from + 4, "B", 1).target).toBe(line.from);
  });

  it("b at the start of the first word stays", () => {
    expect(computeMotion(buffer, line.from, "b", 3).target).toBe(line.from);
  });

  it("b crosses to the previous block end", () => {
    const multi = buf(docOf(p("one"), p("two")), 1);
    const r = computeMotion(multi, multi.lines[1].from, "b", 1);
    expect(r.lineIndex).toBe(0);
    expect(r.target).toBe(multi.lines[0].to - 1);
  });

  it("e moves to the end of the current word", () => {
    const e1 = buf(docOf(p("one two three")), 1);
    const l = e1.lines[0];
    expect(computeMotion(e1, l.from, "e", 1).target).toBe(l.from + 2);
  });

  it("e moves to the end of the next word with a count", () => {
    const e1 = buf(docOf(p("one two three")), 1);
    const l = e1.lines[0];
    expect(computeMotion(e1, l.from, "e", 2).target).toBe(l.from + 6);
    expect(computeMotion(e1, l.from, "e", 3).target).toBe(l.from + 12);
  });

  it("e range is inclusive", () => {
    const e1 = buf(docOf(p("one two")), 1);
    const l = e1.lines[0];
    const r = computeMotion(e1, l.from, "e", 1);
    expect(r.range).toEqual({
      from: l.from,
      to: l.from + 3,
      linewise: false,
      inclusive: true,
    });
  });

  it("E moves by WORD end", () => {
    expect(computeMotion(buffer, line.from, "E", 1).target).toBe(line.from + 2);
    expect(computeMotion(buffer, line.from, "E", 2).target).toBe(line.from + 12);
    expect(computeMotion(buffer, line.from, "E", 3).target).toBe(line.from + 18);
  });

  it("e at the last word end stays or clamps at line end", () => {
    const e1 = buf(docOf(p("one")), 1);
    const l = e1.lines[0];
    expect(computeMotion(e1, l.from + 2, "e", 5).target).toBe(l.from + 2);
  });

  it("word motions treat Chinese text as word characters", () => {
    const cn = buf(docOf(p("中文 hello世界")), 1);
    const l = cn.lines[0];
    expect(computeMotion(cn, l.from, "w", 1).target).toBe(l.from + 3);
    expect(computeMotion(cn, l.from + 3, "w", 1).target).toBe(l.from + 9);
    expect(computeMotion(cn, l.from + 9, "b", 1).target).toBe(l.from + 3);
  });
});

describe("document jumps gg and G", () => {
  const buffer = buf(docOf(h(1, "Title"), p("mid1"), p("  mid2"), p("end")), 1);
  const firstNonBlank = (i: number) => {
    const l = buffer.lines[i];
    const m = /\S/.exec(l.text);
    return l.from + (m ? m.index : 0);
  };

  it("gg goes to the first block", () => {
    const r = computeMotion(buffer, buffer.lines[2].from + 1, "gg", 1);
    expect(r.lineIndex).toBe(0);
    expect(r.target).toBe(firstNonBlank(0));
    expect(r.range?.linewise).toBe(true);
  });

  it("G goes to the last block", () => {
    const r = computeMotion(buffer, buffer.lines[1].from, "G", 1);
    expect(r.lineIndex).toBe(buffer.lines.length - 1);
    expect(r.target).toBe(firstNonBlank(buffer.lines.length - 1));
  });

  it("count gg jumps to the nth block", () => {
    expect(computeMotion(buffer, 1, "gg", 3, { countExplicit: true }).lineIndex).toBe(2);
  });

  it("count gg clamps past the document end", () => {
    expect(computeMotion(buffer, 1, "gg", 99, { countExplicit: true }).lineIndex).toBe(
      buffer.lines.length - 1,
    );
  });

  it("gg without explicit count always goes to the first block", () => {
    expect(computeMotion(buffer, 9, "gg", 1).lineIndex).toBe(0);
  });

  it("count G jumps to the nth block", () => {
    const r = computeMotion(buffer, 1, "G", 2, { countExplicit: true });
    expect(r.lineIndex).toBe(1);
    expect(r.target).toBe(firstNonBlank(1));
  });

  it("G with count past the end clamps to the last block", () => {
    expect(
      computeMotion(buffer, 1, "G", 99, { countExplicit: true }).lineIndex,
    ).toBe(buffer.lines.length - 1);
  });

  it("G range spans from the cursor block to the target linewise", () => {
    const r = computeMotion(buffer, buffer.lines[1].from, "G", 1);
    expect(r.range).toEqual({
      from: buffer.lines[1].textblockFrom,
      to: buffer.lines[3].textblockTo,
      linewise: true,
    });
  });
});

describe("percent matching", () => {
  const buffer = buf(docOf(p("foo (bar [baz] qux) end")), 1);
  const l = buffer.lines[0];
  const at = (column: number) => l.from + column;

  it("matches an opening paren to its closing paren", () => {
    const r = computeMotion(buffer, at(4), "%", 1);
    expect(r.target).toBe(at(18));
    expect(r.range?.inclusive).toBe(true);
  });

  it("matches a closing bracket back to its opening bracket", () => {
    const r = computeMotion(buffer, at(13), "%", 1);
    expect(r.target).toBe(at(9));
  });

  it("matches nested braces", () => {
    const nested = buf(docOf(p("a{b{c}d}e")), 1);
    const nl = nested.lines[0];
    expect(computeMotion(nested, nl.from + 1, "%", 1).target).toBe(nl.from + 7);
    expect(computeMotion(nested, nl.from + 3, "%", 1).target).toBe(nl.from + 5);
  });

  it("matches square brackets inside parens", () => {
    expect(computeMotion(buffer, at(9), "%", 1).target).toBe(at(13));
  });

  it("returns a hint when not on a bracket", () => {
    const r = computeMotion(buffer, at(0), "%", 1);
    expect(r.target).toBe(at(0));
    expect(r.message).toBe("未找到匹配的括号");
  });

  it("returns a hint for an unmatched bracket", () => {
    const bad = buf(docOf(p("foo (bar")), 1);
    const bl = bad.lines[0];
    const r = computeMotion(bad, bl.from + 4, "%", 1);
    expect(r.message).toBe("未找到匹配的括号");
    expect(r.target).toBe(bl.from + 4);
  });

  it("matches only within the current table cell", () => {
    const tdoc = docOf(table([["(a)", "x)"]]));
    const tb = buf(tdoc, 1);
    const cell = tb.lines[0];
    expect(computeMotion(tb, cell.from, "%", 1).target).toBe(cell.from + 2);
  });
});

describe("find character motions", () => {
  const buffer = buf(docOf(p("abcabcabc")), 1);
  const l = buffer.lines[0];

  it("f finds the next occurrence forward", () => {
    expect(computeMotion(buffer, l.from, "f", 1, { findChar: "b" }).target).toBe(
      l.from + 1,
    );
  });

  it("f with count finds the nth occurrence", () => {
    expect(computeMotion(buffer, l.from, "f", 3, { findChar: "b" }).target).toBe(
      l.from + 7,
    );
  });

  it("F finds the previous occurrence", () => {
    expect(computeMotion(buffer, l.from + 8, "F", 1, { findChar: "a" }).target).toBe(
      l.from + 6,
    );
  });

  it("t lands just before the target", () => {
    expect(computeMotion(buffer, l.from, "t", 1, { findChar: "c" }).target).toBe(
      l.from + 1,
    );
  });

  it("T lands just after the target to the left", () => {
    expect(computeMotion(buffer, l.from + 6, "T", 1, { findChar: "b" }).target).toBe(
      l.from + 5,
    );
  });

  it("f range is inclusive", () => {
    const r = computeMotion(buffer, l.from, "f", 1, { findChar: "b" });
    expect(r.range).toEqual({
      from: l.from,
      to: l.from + 2,
      linewise: false,
      inclusive: true,
    });
  });

  it("reverse lookup flips direction for semicolon/comma", () => {
    expect(
      computeMotion(buffer, l.from, "f", 1, { findChar: "b", reverse: true }).message,
    ).toBe('未找到字符 "b"');
  });

  it("reverse F repeated moves forward", () => {
    const r = computeMotion(buffer, l.from + 4, "F", 1, {
      findChar: "a",
      reverse: true,
    });
    expect(r.target).toBe(l.from + 6);
  });

  it("returns a hint when the character is missing", () => {
    const r = computeMotion(buffer, l.from, "f", 1, { findChar: "z" });
    expect(r.target).toBe(l.from);
    expect(r.message).toBe('未找到字符 "z"');
  });

  it("f does not cross the current line", () => {
    const multi = buf(docOf(p("abc"), p("abc")), 1);
    const r = computeMotion(multi, multi.lines[0].from, "f", 1, { findChar: "c" });
    expect(r.target).toBe(multi.lines[0].from + 2);
    const miss = computeMotion(multi, multi.lines[1].from + 2, "f", 1, {
      findChar: "a",
    });
    expect(miss.message).toBe('未找到字符 "a"');
  });

  it("t at adjacent character stays on the cursor", () => {
    const r = computeMotion(buffer, l.from, "t", 1, { findChar: "b" });
    expect(r.target).toBe(l.from);
  });
});

describe("visual options and misc", () => {
  const buffer = buf(docOf(p("  abc  "), p("xyz")), 1);

  it("visual h/l can include the line end boundary", () => {
    const line = buffer.lines[0];
    expect(computeMotion(buffer, line.to, "h", 1, { visual: true }).target).toBe(
      line.to - 1,
    );
    expect(computeMotion(buffer, line.to, "l", 1, { visual: true }).target).toBe(
      line.to,
    );
  });

  it("$ at line end in Normal has empty range", () => {
    const line = buffer.lines[0];
    const r = computeMotion(buffer, line.to - 1, "$", 1);
    expect(r.target).toBe(line.to - 1);
    expect(r.range?.from).toBe(line.to - 1);
  });

  it("unknown motion returns kind none", () => {
    const r = computeMotion(buffer, 3, "zz", 1);
    expect(r.kind).toBe("none");
    expect(r.target).toBe(3);
  });

  it("clamps startPos to valid character position", () => {
    const r = computeMotion(buffer, 999, "l", 1);
    expect(r.target).toBe(buffer.lines[buffer.lines.length - 1].to - 1);
  });

  it("buildVimBuffer line lookup handles positions at boundaries", () => {
    expect(lineIndexAtPosition(buffer.lines, buffer.lines[0].to)).toBe(0);
    expect(lineIndexAtPosition(buffer.lines, buffer.lines[1].from)).toBe(1);
  });

  it("quote/list context preserves Quote block lines", () => {
    const q = buf(docOf(quote(p("inside"), p("second"))), 1);
    expect(q.lines).toHaveLength(2);
    expect(q.lines.every((l) => l.inBlockquote)).toBe(true);
    expect(computeMotion(q, q.lines[0].from + 1, "w", 1).lineIndex).toBe(1);
  });

  it("list lines expose list depth and textblock positions", () => {
    const listDoc = docOf(ul(p("item one"), p("item two")));
    const lb = buf(listDoc, 1);
    expect(lb.lines).toHaveLength(2);
    expect(lb.lines[0].kind).toBe("list_para");
    expect(lb.lines[0].listDepth).toBe(1);
    expect(lb.lines[0].inListItem).toBe(true);
  });

  it("code lines expose logical metadata", () => {
    const cb = buf(docOf(codeBlock("aa\nbb\ncc")), 1);
    expect(cb.lines).toHaveLength(3);
    expect(cb.lines[0].code?.lineCount).toBe(3);
    expect(cb.lines[2].code?.lineIndex).toBe(2);
  });

  it("schema exposes expected nodes", () => {
    expect(schema.nodes.paragraph).toBeTruthy();
    expect(schema.nodes.table).toBeTruthy();
    expect(buildVimBuffer(docOf(p("x")), { cursor: 1 }).docSize).toBe(3);
  });
});
