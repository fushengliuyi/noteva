// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  applyOperator,
  linewiseDeleteCursor,
  operatorLastChange,
  operatorLinesForVertical,
  operatorTargetFromMotion,
  operatorTargetFromTextObject,
  operatorTargetSameLine,
} from "./operators";
import { buildLinewiseRegisterText, lineIndexAtPosition } from "./buffer";
import {
  buf,
  codeBlock,
  docOf,
  hr,
  image,
  initial,
  nestedList,
  p,
  quote,
  table,
  ul,
} from "./testHelpers";
import { VIM_HINTS, type VimState } from "./types";

function threeLines() {
  const doc = docOf(p("one two three"), p("four five"), p("six seven"));
  const buffer = buf(doc, 1);
  const [l0, l1, l2] = buffer.lines;
  return { doc, buffer, l0, l1, l2 };
}

describe("operatorTargetFromMotion", () => {
  it("dw is exclusive and includes trailing whitespace text", () => {
    const { buffer, l0 } = threeLines();
    const t = operatorTargetFromMotion(buffer, l0.from, "d", "w", 1);
    expect(t.from).toBe(l0.from);
    expect(t.to).toBe(l0.from + 4);
    expect(t.text).toBe("one ");
    expect(t.linewise).toBe(false);
    expect(t.source).toEqual({ type: "motion", motion: "w", count: 1 });
  });

  it("d2w covers two words", () => {
    const { buffer, l0 } = threeLines();
    const t = operatorTargetFromMotion(buffer, l0.from, "d", "w", 2);
    expect(t.from).toBe(l0.from);
    expect(t.to).toBe(l0.from + 8);
  });

  it("d$ covers to line end inclusive", () => {
    const { buffer, l0 } = threeLines();
    const t = operatorTargetFromMotion(buffer, l0.from + 4, "d", "$", 1);
    expect(t.from).toBe(l0.from + 4);
    expect(t.to).toBe(l0.to);
    expect(t.text).toBe("two three");
  });

  it("dh on the first character has an empty range", () => {
    const { buffer, l0 } = threeLines();
    const t = operatorTargetFromMotion(buffer, l0.from, "d", "h", 1);
    expect(t.to).toBe(t.from);
    expect(t.text).toBe("");
  });

  it("dl deletes the character under the cursor", () => {
    const { buffer, l0 } = threeLines();
    const t = operatorTargetFromMotion(buffer, l0.from + 2, "d", "l", 1);
    expect(t.from).toBe(l0.from + 2);
    expect(t.to).toBe(l0.from + 3);
    expect(t.text).toBe("e");
  });

  it("dj is linewise over two blocks", () => {
    const { buffer, l0, l1 } = threeLines();
    const t = operatorTargetFromMotion(buffer, l0.from + 2, "d", "j", 1);
    expect(t.linewise).toBe(true);
    expect(t.from).toBe(l0.textblockFrom);
    expect(t.to).toBe(l1.textblockTo);
    expect(t.lineIndexes).toEqual([0, 1]);
    expect(t.text).toBe("one two three\nfour five");
  });

  it("dk from the middle line is linewise upward", () => {
    const { buffer, l0, l1, l2 } = threeLines();
    const t = operatorTargetFromMotion(buffer, l1.from + 1, "d", "k", 1);
    expect(t.from).toBe(l0.textblockFrom);
    expect(t.to).toBe(l1.textblockTo);
    expect(t.lineIndexes).toEqual([0, 1]);
    void l2;
  });

  it("dj with count spans multiple lines", () => {
    const { buffer, l2 } = threeLines();
    const t = operatorTargetFromMotion(buffer, l2.from, "d", "j", 5);
    expect(t.lineIndexes).toEqual([2]);
  });

  it("dG spans from the cursor line to the last line", () => {
    const { buffer, l1, l2 } = threeLines();
    const t = operatorTargetFromMotion(buffer, l1.from, "d", "G", 1);
    expect(t.linewise).toBe(true);
    expect(t.from).toBe(l1.textblockFrom);
    expect(t.to).toBe(l2.textblockTo);
    expect(t.lineIndexes).toEqual([1, 2]);
  });

  it("dgg spans upward from the current line to the first line", () => {
    const { buffer, l1 } = threeLines();
    const t = operatorTargetFromMotion(buffer, l1.from, "d", "gg", 1);
    expect(t.from).toBe(buffer.lines[0].textblockFrom);
    expect(t.to).toBe(l1.textblockTo);
    expect(t.lineIndexes).toEqual([0, 1]);
  });

  it("d% deletes the bracket pair inclusive", () => {
    const b = buf(docOf(p("a(b)c")), 1);
    const l = b.lines[0];
    const t = operatorTargetFromMotion(b, l.from + 1, "d", "%", 1);
    expect(t.from).toBe(l.from + 1);
    expect(t.to).toBe(l.from + 4);
    expect(t.text).toBe("(b)");
  });

  it("dfx deletes through the character and includes it", () => {
    const { buffer, l0 } = threeLines();
    const t = operatorTargetFromMotion(buffer, l0.from, "d", "f", 1, "t");
    expect(t.from).toBe(l0.from);
    expect(t.to).toBe(l0.from + 5);
    expect(t.text).toBe("one t");
  });

  it("a missing find char returns a message and empty target", () => {
    const { buffer, l0 } = threeLines();
    const t = operatorTargetFromMotion(buffer, l0.from, "d", "f", 1, "z");
    expect(t.message).toBe('未找到字符 "z"');
    expect(t.from).toBe(l0.from);
    expect(t.to).toBe(l0.from);
  });

  it("% without a bracket returns a message", () => {
    const { buffer, l0 } = threeLines();
    const t = operatorTargetFromMotion(buffer, l0.from, "d", "%", 1);
    expect(t.message).toBe("未找到匹配的括号");
  });

  it("d in a code block deletes logical lines linewise", () => {
    const doc = docOf(p("top"), codeBlock("aa\nbb\ncc"), p("bottom"));
    const b = buf(doc, 1);
    const codeLines = b.lines.filter((l) => l.kind === "code_line");
    const t = operatorTargetFromMotion(b, codeLines[0].from, "d", "j", 2);
    expect(t.linewise).toBe(true);
    expect(t.from).toBe(codeLines[0].from);
    expect(t.to).toBe(codeLines[2].to);
    expect(t.lineIndexes).toEqual([
      b.lines.indexOf(codeLines[0]),
      b.lines.indexOf(codeLines[1]),
      b.lines.indexOf(codeLines[2]),
    ]);
    expect(t.text).toBe("aa\nbb\ncc");
  });

  it("dj from the first code line to the paragraph below deletes whole blocks", () => {
    const doc = docOf(p("top"), codeBlock("aa\nbb"), p("bottom"));
    const b = buf(doc, 1);
    const codeLines = b.lines.filter((l) => l.kind === "code_line");
    const t = operatorTargetFromMotion(b, codeLines[0].from, "d", "j", 3);
    expect(t.linewise).toBe(true);
    expect(t.from).toBe(codeLines[0].textblockFrom);
  });

  it("d in a table cell yields no range for vertical motion", () => {
    const doc = docOf(table([["a1", "b1"], ["a2", "b2"]]));
    const b = buf(doc, 1);
    const t = operatorTargetFromMotion(b, b.lines[0].from, "d", "j", 1);
    expect(t.to).toBe(t.from);
  });

  it("vertical motion linewise over table lines still records line indexes", () => {
    const doc = docOf(table([["a1"], ["a2"]]));
    const b = buf(doc, 1);
    expect(operatorLinesForVertical(b, b.lines[0].from, 1, 1)).toEqual([0, 1]);
  });
});

describe("operatorTargetFromTextObject", () => {
  const b = buf(docOf(p('say "hello" world')), 1);
  const l = b.lines[0];

  it("ciw targets the inner word", () => {
    const t = operatorTargetFromTextObject(b, l.from + 1, "iw", 1);
    expect(t.from).toBe(l.from);
    expect(t.to).toBe(l.from + 3);
    expect(t.text).toBe("say");
    expect(t.source).toEqual({ type: "textObject", spec: "iw", count: 1 });
  });

  it("di\" targets the quoted content", () => {
    const t = operatorTargetFromTextObject(b, l.from + 6, 'i"', 1);
    expect(t.from).toBe(l.from + 5);
    expect(t.to).toBe(l.from + 10);
    expect(t.text).toBe("hello");
  });

  it("da\" includes the quotes", () => {
    const t = operatorTargetFromTextObject(b, l.from + 6, 'a"', 1);
    expect(t.text).toBe('"hello"');
    expect(t.to - t.from).toBe(7);
  });

  it("missing text object reports noTextObject", () => {
    const plain = buf(docOf(p("no quotes")), 1);
    const t = operatorTargetFromTextObject(plain, plain.lines[0].from, 'i"', 1);
    expect(t.message).toBe(VIM_HINTS.noTextObject);
    expect(t.to).toBe(t.from);
  });

  it("dip selects the current textblock content", () => {
    const dd = buf(docOf(p("alpha beta"), p("gamma")), 1);
    const first = dd.lines[0];
    const t = operatorTargetFromTextObject(dd, first.from + 1, "ip", 1);
    expect(t.from).toBe(first.from);
    expect(t.to).toBe(first.to);
    expect(t.linewise).toBe(false);
  });

  it("dap with an adjacent empty paragraph is linewise", () => {
    const dd = buf(docOf(p("alpha"), p(""), p("tail")), 1);
    const first = dd.lines[0];
    const t = operatorTargetFromTextObject(dd, first.from, "ap", 1);
    expect(t.linewise).toBe(true);
    expect(t.from).toBe(first.textblockFrom);
    expect(t.paragraphIncludeNext).toBe(true);
  });

  it("text object in a code block works", () => {
    const cb = buf(docOf(codeBlock("const foo = 1;")), 1);
    const line = cb.lines[0];
    const t = operatorTargetFromTextObject(cb, line.from + 6, "iw", 1);
    expect(t.text).toBe("foo");
  });

  it("yank source records the spec and count", () => {
    const t = operatorTargetFromTextObject(b, l.from + 1, "aw", 1);
    expect(t.text).toBe("say ");
    expect(operatorLastChange(t, "y")).toBeNull();
  });
});

describe("operatorTargetSameLine", () => {
  it("dd on a paragraph deletes the textblock node range", () => {
    const { buffer, l0 } = threeLines();
    const t = operatorTargetSameLine(buffer, l0.from + 1, 1);
    expect(t.from).toBe(l0.textblockFrom);
    expect(t.to).toBe(l0.textblockTo);
    expect(t.linewise).toBe(true);
    expect(t.lineIndexes).toEqual([0]);
    expect(t.text).toBe("one two three");
  });

  it("2dd spans two lines from the cursor", () => {
    const { buffer, l0, l1 } = threeLines();
    const t = operatorTargetSameLine(buffer, l0.from + 1, 2);
    expect(t.from).toBe(l0.textblockFrom);
    expect(t.to).toBe(l1.textblockTo);
    expect(t.lineIndexes).toEqual([0, 1]);
    expect(t.text).toBe("one two three\nfour five");
  });

  it("3dd clamps at the last line", () => {
    const { buffer, l2 } = threeLines();
    const t = operatorTargetSameLine(buffer, l2.from + 1, 3);
    expect(t.lineIndexes).toEqual([2]);
    expect(t.text).toBe("six seven");
  });

  it("dd on a single-block document keeps the block and clears text", () => {
    const b = buf(docOf(p("only line")), 1);
    const line = b.lines[0];
    const t = operatorTargetSameLine(b, line.from + 1, 1);
    expect(t.from).toBe(line.from);
    expect(t.to).toBe(line.to);
    expect(t.linewise).toBe(true);
    expect(t.text).toBe("only line");
  });

  it("dd on a code line with siblings deletes the logical line plus newline", () => {
    const b = buf(docOf(codeBlock("aa\nbb\ncc")), 1);
    const [a, bb, c] = b.lines;
    const first = operatorTargetSameLine(b, a.from, 1);
    expect(first.from).toBe(a.from);
    expect(first.to).toBe(a.to + 1);
    expect(first.text).toBe("aa");
    const middle = operatorTargetSameLine(b, bb.from, 1);
    expect(middle.from).toBe(bb.from);
    expect(middle.to).toBe(bb.to + 1);
    const last = operatorTargetSameLine(b, c.from, 1);
    expect(last.from).toBe(bb.to);
    expect(last.to).toBe(c.to);
  });

  it("dd on the only code line clears its content and keeps the node", () => {
    const b = buf(docOf(codeBlock("only")), 1);
    const line = b.lines[0];
    const t = operatorTargetSameLine(b, line.from, 1);
    expect(t.from).toBe(line.from);
    expect(t.to).toBe(line.to);
  });

  it("2dd on two code lines at the start of the block removes both with newline", () => {
    const b = buf(docOf(codeBlock("aa\nbb\ncc")), 1);
    const [a, bb, c] = b.lines;
    const t = operatorTargetSameLine(b, a.from, 2);
    expect(t.from).toBe(a.from);
    expect(t.to).toBe(bb.to + 1);
    expect(t.text).toBe("aa\nbb");
    void c;
  });

  it("2dd on the last two code lines deletes the preceding newline and the last line", () => {
    const b = buf(docOf(codeBlock("aa\nbb\ncc")), 1);
    const [a, bb, c] = b.lines;
    const t = operatorTargetSameLine(b, bb.from, 2);
    expect(t.from).toBe(a.to);
    expect(t.to).toBe(c.to);
    void c;
  });

  it("dd on a list item covers the item including nested children", () => {
    const b = buf(docOf(nestedList("outer", "inner")), 1);
    const outer = b.lines[0];
    const t = operatorTargetSameLine(b, outer.from, 1);
    expect(t.from).toBe(outer.blockFrom);
    expect(t.to).toBe(outer.blockTo);
    expect(t.text).toBe("outer\ninner");
  });

  it("dd on a nested list item covers only that item", () => {
    const b = buf(docOf(nestedList("outer", "inner")), 1);
    const inner = b.lines[1];
    const t = operatorTargetSameLine(b, inner.from, 1);
    expect(t.from).toBe(inner.blockFrom);
    expect(t.to).toBe(inner.blockTo);
    expect(t.from).toBeGreaterThan(b.lines[0].from);
  });

  it("dd in a quote deletes only the quote paragraph", () => {
    const b = buf(docOf(quote(p("first"), p("second"))), 1);
    const first = b.lines[0];
    const t = operatorTargetSameLine(b, first.from, 1);
    expect(t.from).toBe(first.textblockFrom);
    expect(t.to).toBe(first.textblockTo);
    expect(t.text).toBe("first");
  });

  it("dd on a table cell is unsupported", () => {
    const b = buf(docOf(table([["a", "b"]])), 1);
    const t = operatorTargetSameLine(b, b.lines[0].from, 1);
    expect(t.message).toBe(VIM_HINTS.unsupportedBlock);
  });

  it("dd on an atom block is unsupported", () => {
    const b = buf(docOf(p("x"), hr(), p("y")), 1);
    const atom = b.lines[1];
    const t = operatorTargetSameLine(b, atom.from, 1);
    expect(t.message).toBe(VIM_HINTS.unsupportedBlock);
  });

  it("a multi-line range crossing into a table is unsupported", () => {
    const b = buf(docOf(p("head"), table([["a"]])), 1);
    const t = operatorTargetSameLine(b, b.lines[0].from, 2);
    expect(t.message).toBe(VIM_HINTS.unsupportedBlock);
  });

  it("image atom line also reports unsupported", () => {
    const b = buf(docOf(p("head"), image(), p("tail")), 1);
    const t = operatorTargetSameLine(b, b.lines[1].from, 1);
    expect(t.message).toBe(VIM_HINTS.unsupportedBlock);
  });
});

describe("linewiseDeleteCursor and landing", () => {
  it("lands on the next line after deleting a middle line", () => {
    const { buffer } = threeLines();
    expect(linewiseDeleteCursor(buffer, [0])).toBe(buffer.lines[1].from);
  });

  it("lands on the previous line end when deleting the last line", () => {
    const { buffer } = threeLines();
    expect(linewiseDeleteCursor(buffer, [2])).toBe(buffer.lines[1].to - 1);
  });

  it("lands on the previous line end when deleting multiple lines at the end", () => {
    const { buffer } = threeLines();
    expect(linewiseDeleteCursor(buffer, [1, 2])).toBe(buffer.lines[0].to - 1);
  });

  it("lands on the first line start when deleting all lines", () => {
    const { buffer, l0 } = threeLines();
    expect(linewiseDeleteCursor(buffer, [0, 1, 2])).toBe(l0.from);
  });

  it("empty line indexes return the current cursor", () => {
    const { buffer } = threeLines();
    expect(linewiseDeleteCursor(buffer, [])).toBe(buffer.cursor);
  });

  it("landing skips atom lines by using their position", () => {
    const b = buf(docOf(p("top"), hr()), 1);
    expect(linewiseDeleteCursor(b, [0])).toBe(b.lines[1].from);
  });

  it("landing scans back to the last non-empty line", () => {
    const b = buf(docOf(p("top"), p(""), p("")), 1);
    expect(linewiseDeleteCursor(b, [1, 2])).toBe(b.lines[0].to - 1);
  });
});

describe("applyOperator", () => {
  it("yank writes the register and emits no delete", () => {
    const { buffer, l0 } = threeLines();
    const target = operatorTargetFromMotion(buffer, l0.from, "y", "w", 1);
    const result = applyOperator(initial(), buffer, "y", target);
    expect(result.state.register).toEqual({ text: "one ", linewise: false });
    expect(result.state.mode).toBe("normal");
    expect(result.effects).toEqual([
      { kind: "yank", text: "one ", linewise: false },
    ]);
    expect(result.state.pending).toBeNull();
    expect(result.state.count).toBe("");
  });

  it("linewise yank stores text and linewise flag", () => {
    const { buffer, l0 } = threeLines();
    const target = operatorTargetSameLine(buffer, l0.from, 1);
    const result = applyOperator(initial(), buffer, "y", target);
    expect(result.state.register).toEqual({
      text: "one two three",
      linewise: true,
    });
  });

  it("yank in Visual exits Visual", () => {
    const { buffer, l0 } = threeLines();
    const target = operatorTargetFromMotion(buffer, l0.from, "y", "w", 1);
    const state: VimState = { ...initial("visual"), visualAnchor: l0.from };
    const result = applyOperator(state, buffer, "y", target, {
      fromVisual: true,
    });
    expect(result.state.mode).toBe("normal");
    expect(result.state.visualAnchor).toBeNull();
    expect(result.effects).toContainEqual({ kind: "exitVisual", pos: l0.from });
  });

  it("d deletes the range and writes the register", () => {
    const { buffer, l0 } = threeLines();
    const target = operatorTargetFromMotion(buffer, l0.from, "d", "w", 1);
    const result = applyOperator(initial(), buffer, "d", target);
    expect(result.state.register.text).toBe("one ");
    expect(result.effects).toEqual([
      {
        kind: "deleteRange",
        from: l0.from,
        to: l0.from + 4,
        linewise: false,
        text: "one ",
        cursor: l0.from,
        count: 1,
      },
    ]);
    expect(result.state.mode).toBe("normal");
  });

  it("linewise delete cursor lands after the removed block", () => {
    const { buffer, l0, l1 } = threeLines();
    const target = operatorTargetFromMotion(buffer, l0.from, "d", "j", 1);
    const result = applyOperator(initial(), buffer, "d", target);
    expect(result.state.register.linewise).toBe(true);
    expect(result.effects[0].kind).toBe("deleteRange");
    if (result.effects[0].kind === "deleteRange") {
      expect(result.effects[0].cursor).toBe(buffer.lines[2].from);
      expect(result.effects[0].linewise).toBe(true);
      expect(result.effects[0].from).toBe(l0.textblockFrom);
      expect(result.effects[0].to).toBe(l1.textblockTo);
    }
  });

  it("empty target does not write the register or dispatch effects", () => {
    const { buffer, l0 } = threeLines();
    const target = operatorTargetFromMotion(buffer, l0.from, "d", "h", 1);
    const before: VimState = {
      ...initial(),
      register: { text: "keep", linewise: false },
      pending: { op: "d", count: 1 },
      count: "3",
      prefix: null,
    };
    const result = applyOperator(before, buffer, "d", target);
    expect(result.effects).toEqual([]);
    expect(result.state.register).toEqual({ text: "keep", linewise: false });
    expect(result.state.pending).toBeNull();
    expect(result.state.count).toBe("");
  });

  it("c enters insert and records the start position", () => {
    const { buffer, l0 } = threeLines();
    const target = operatorTargetFromMotion(buffer, l0.from, "c", "w", 1);
    const result = applyOperator(initial(), buffer, "c", target);
    expect(result.state.mode).toBe("insert");
    expect(result.state.insertSession).toMatchObject({
      entry: "c",
      startPos: l0.from,
      text: "",
    });
    expect(result.effects.map((e) => e.kind)).toEqual([
      "deleteRange",
      "enterInsert",
    ]);
    expect(result.effects[0]).toMatchObject({ enterInsert: true, cursor: l0.from });
    expect(result.effects[1]).toEqual({
      kind: "enterInsert",
      pos: l0.from,
      entry: "c",
    });
  });

  it("cc on a single line enters insert at the line start", () => {
    const { buffer, l0 } = threeLines();
    const target = operatorTargetSameLine(buffer, l0.from + 2, 1);
    const result = applyOperator(initial(), buffer, "c", target);
    expect(result.state.insertSession?.startPos).toBe(l0.from);
    if (result.effects[0].kind === "deleteRange") {
      expect(result.effects[0].cursor).toBe(l0.from);
      expect(result.effects[0].linewise).toBe(true);
    }
  });

  it("message target returns a hint and leaves the register untouched", () => {
    const { buffer } = threeLines();
    const target = operatorTargetFromMotion(buffer, 1, "d", "%", 1);
    const before: VimState = {
      ...initial(),
      register: { text: "keep", linewise: false },
      pending: { op: "d", count: 1 },
    };
    const result = applyOperator(before, buffer, "d", target);
    expect(result.state.hint).toBe("未找到匹配的括号");
    expect(result.state.pending).toBeNull();
    expect(result.state.register.text).toBe("keep");
    expect(result.effects).toEqual([
      { kind: "hint", message: "未找到匹配的括号" },
    ]);
  });

  it("fallback normal mode when message on visual", () => {
    const { buffer } = threeLines();
    const target = operatorTargetSameLine(buffer, buffer.lines[0].from, 1);
    const messageTarget = { ...target, message: VIM_HINTS.unsupportedBlock };
    const result = applyOperator(initial("visual"), buffer, "d", messageTarget, {
      fromVisual: true,
    });
    expect(result.state.mode).toBe("normal");
    expect(result.state.hint).toBe(VIM_HINTS.unsupportedBlock);
  });

  it("> with line indexes emits a blockOp with quote kind", () => {
    const { buffer, l0 } = threeLines();
    const target = operatorTargetSameLine(buffer, l0.from, 1);
    const result = applyOperator(initial(), buffer, ">", target);
    expect(result.state.mode).toBe("normal");
    expect(result.effects).toEqual([
      {
        kind: "blockOp",
        op: ">",
        from: l0.textblockFrom,
        to: l0.textblockTo,
        lineIndexes: [0],
        kindHint: "quote",
      },
    ]);
  });

  it("< with code lines reports code kindHint", () => {
    const b = buf(docOf(codeBlock("aa\nbb")), 1);
    const target = operatorTargetSameLine(b, b.lines[0].from, 1);
    const result = applyOperator(initial(), b, "<", target);
    expect(result.effects[0]).toMatchObject({ kind: "blockOp", kindHint: "code" });
  });

  it("> over list lines reports list kindHint", () => {
    const b = buf(docOf(ul(p("one"), p("two"))), 1);
    const target = operatorTargetSameLine(b, b.lines[0].from, 1);
    const result = applyOperator(initial(), b, ">", target);
    expect(result.effects[0]).toMatchObject({ kind: "blockOp", kindHint: "list" });
  });

  it("> over mixed quote and list lines reports mixed", () => {
    const b = buf(docOf(quote(p("q")), ul(p("item"))), 1);
    const result = applyOperator(initial(), b, ">", {
      from: b.lines[0].from,
      to: b.lines[1].to,
      text: "",
      linewise: true,
      lineIndexes: [0, 1],
      source: { type: "same-line", count: 1 },
    });
    expect(result.effects[0]).toMatchObject({ kind: "blockOp", kindHint: "mixed" });
  });

  it("> on table lines hints unsupported and does not dispatch blockOp", () => {
    const b = buf(docOf(table([["a", "b"]])), 1);
    const result = applyOperator(initial(), b, ">", {
      from: b.lines[0].from,
      to: b.lines[0].to,
      text: "a",
      linewise: true,
      lineIndexes: [0],
      source: { type: "same-line", count: 1 },
    });
    expect(result.state.hint).toBe(VIM_HINTS.unsupportedBlock);
    expect(result.effects).toEqual([
      { kind: "hint", message: VIM_HINTS.unsupportedBlock },
    ]);
  });

  it("> without line indexes returns no effects", () => {
    const { buffer, l0 } = threeLines();
    const result = applyOperator(initial(), buffer, ">", {
      from: l0.from,
      to: l0.to,
      text: "one two three",
      linewise: false,
      source: { type: "motion", motion: "w", count: 1 },
    });
    expect(result.effects).toEqual([]);
    expect(result.state.mode).toBe("normal");
  });

  it("Visual d clears visual anchor and exits with normal mode", () => {
    const { buffer, l0 } = threeLines();
    const target = operatorTargetFromMotion(buffer, l0.from, "d", "w", 1);
    const state: VimState = {
      ...initial("visual"),
      visualAnchor: l0.from,
      count: "2",
    };
    const result = applyOperator(state, buffer, "d", target, { fromVisual: true });
    expect(result.state.mode).toBe("normal");
    expect(result.state.visualAnchor).toBeNull();
    expect(result.state.count).toBe("");
  });

  it("operators clear pending prefix and count", () => {
    const { buffer, l0 } = threeLines();
    const target = operatorTargetFromMotion(buffer, l0.from, "d", "w", 1);
    const state: VimState = {
      ...initial(),
      pending: { op: "d", count: 2 },
      prefix: "c",
      count: "9",
    };
    const result = applyOperator(state, buffer, "d", target);
    expect(result.state.pending).toBeNull();
    expect(result.state.prefix).toBeNull();
    expect(result.state.count).toBe("");
  });
});

describe("operatorLastChange", () => {
  it("records motions with motion kind and count", () => {
    const { buffer, l0 } = threeLines();
    const target = operatorTargetFromMotion(buffer, l0.from, "d", "w", 2);
    expect(operatorLastChange(target, "d")).toEqual({
      kind: "operator",
      op: "d",
      target: { type: "motion", motion: "w" },
      count: 2,
    });
  });

  it("records text objects without count", () => {
    const { buffer, l0 } = threeLines();
    const target = operatorTargetFromTextObject(buffer, l0.from, "iw", 1);
    expect(operatorLastChange(target, "c")).toEqual({
      kind: "operator",
      op: "c",
      target: { type: "textObject", spec: "iw" },
      count: 1,
    });
  });

  it("records same-line doubles using source count", () => {
    const { buffer, l0 } = threeLines();
    const target = operatorTargetSameLine(buffer, l0.from, 2);
    expect(operatorLastChange(target, "d")).toEqual({
      kind: "operator",
      op: "d",
      target: { type: "same-line" },
      count: 2,
    });
  });

  it("returns null for yank/indent operations", () => {
    const { buffer, l0 } = threeLines();
    const target = operatorTargetFromMotion(buffer, l0.from, "d", "w", 1);
    expect(operatorLastChange(target, "y")).toBeNull();
    expect(operatorLastChange(target, ">")).toBeNull();
    expect(operatorLastChange(target, "<")).toBeNull();
  });

  it("buildLinewiseRegisterText joins lines cleanly", () => {
    const { buffer } = threeLines();
    expect(buildLinewiseRegisterText(buffer.lines, 0, 1)).toBe(
      "one two three\nfour five",
    );
    expect(lineIndexAtPosition(buffer.lines, buffer.lines[1].from)).toBe(1);
  });
});
