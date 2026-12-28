// @vitest-environment node
import { describe, expect, it } from "vitest";
import { reduceVimKey, recordInsertText } from "./reducer";
import { isModifierOnlyKey } from "./keymap";
import {
  buf,
  codeBlock,
  docOf,
  feed,
  hr,
  initial,
  k,
  nestedList,
  p,
  quote,
  reduce,
  table,
  ul,
} from "./testHelpers";
import {
  VIM_HINTS,
  hintColonCommand,
  hintUnknownCommand,
  type VimState,
} from "./types";

function linesDoc() {
  return docOf(p("one two three"), p("four five"), p("six seven"));
}

describe("Normal mode entries and counts", () => {
  it("starts in Normal with empty count", () => {
    const s = initial();
    expect(s.mode).toBe("normal");
    expect(s.count).toBe("");
    expect(s.pending).toBeNull();
    expect(s.prefix).toBeNull();
  });

  it("i enters Insert at the cursor", () => {
    const b = buf(docOf(p("hello")), 3);
    const r = reduce(initial(), b, "i");
    expect(r.state.mode).toBe("insert");
    expect(r.state.insertSession).toMatchObject({ entry: "i", startPos: 3 });
    expect(r.effects).toContainEqual({ kind: "enterInsert", pos: 3, entry: "i" });
  });

  it("a moves one character right when entering Insert", () => {
    const b = buf(docOf(p("hello")), 2);
    const r = reduce(initial(), b, "a");
    expect(r.effects).toContainEqual({ kind: "enterInsert", pos: 3, entry: "a" });
  });

  it("a at line end enters Insert after the last character", () => {
    const b = buf(docOf(p("hi")), 2);
    const r = reduce(initial(), b, "a");
    expect(r.effects).toContainEqual({ kind: "enterInsert", pos: 3, entry: "a" });
  });

  it("I enters Insert at the first non-blank", () => {
    const b = buf(docOf(p("   hello")), 5);
    const r = reduce(initial(), b, "I");
    expect(r.effects).toContainEqual({ kind: "enterInsert", pos: 4, entry: "I" });
  });

  it("A enters Insert at line end", () => {
    const b = buf(docOf(p("hello")), 1);
    const r = reduce(initial(), b, "A");
    expect(r.effects).toContainEqual({ kind: "enterInsert", pos: 6, entry: "A" });
  });

  it("o opens a line below and enters Insert", () => {
    const b = buf(docOf(p("hello")), 1);
    const r = reduce(initial(), b, "o");
    expect(r.state.mode).toBe("insert");
    expect(r.effects).toContainEqual({
      kind: "openLine",
      lineIndex: 0,
      direction: "below",
      count: 1,
    });
  });

  it("O opens a line above with count", () => {
    const b = buf(docOf(p("hello")), 1);
    const r = feed(initial(), b, ["3", "O"]);
    expect(r.state.mode).toBe("insert");
    expect(r.effects).toContainEqual({
      kind: "openLine",
      lineIndex: 0,
      direction: "above",
      count: 3,
    });
  });

  it("o inside a table cell shows tableO hint", () => {
    const b = buf(docOf(table([["a", "b"]])), 1);
    const r = reduce(initial(), b, "o");
    expect(r.state.mode).toBe("normal");
    expect(r.state.hint).toBe(VIM_HINTS.tableO);
  });

  it("O inside a table cell shows tableO hint", () => {
    const b = buf(docOf(table([["a"]])), 1);
    const r = reduce(initial(), b, "O");
    expect(r.state.hint).toBe(VIM_HINTS.tableO);
  });

  it("insert entry on an atom block is rejected with a hint", () => {
    const b = buf(docOf(p("a"), hr(), p("b")), 1);
    const line = b.lines[1];
    const atomBuf = { ...b, cursor: line.from };
    const r = reduce(initial(), atomBuf, "i");
    expect(r.state.mode).toBe("normal");
    expect(r.state.hint).toBe(VIM_HINTS.unsupportedBlock);
  });

  it("v enters Visual at the cursor", () => {
    const b = buf(docOf(p("hello")), 3);
    const r = reduce(initial(), b, "v");
    expect(r.state.mode).toBe("visual");
    expect(r.effects).toContainEqual({
      kind: "enterVisual",
      linewise: false,
      anchor: 3,
      head: 3,
    });
  });

  it("V enters Visual-line at the line start", () => {
    const b = buf(docOf(p("hello")), 4);
    const r = reduce(initial(), b, "V");
    expect(r.state.mode).toBe("visual-line");
    expect(r.effects).toContainEqual({
      kind: "enterVisual",
      linewise: true,
      anchor: 1,
      head: 1,
    });
  });

  it("v on an atom block is unsupported", () => {
    const b = buf(docOf(p("a"), hr(), p("b")), 1);
    const atomBuf = { ...b, cursor: b.lines[1].from };
    const r = reduce(initial(), atomBuf, "v");
    expect(r.state.hint).toBe(VIM_HINTS.unsupportedBlock);
  });

  it("counts accumulate and multiply", () => {
    const b = buf(linesDoc(), 1);
    const first = reduce(initial(), b, "1");
    expect(first.state.count).toBe("1");
    const second = reduce(first.state, b, "2");
    expect(second.state.count).toBe("12");
    const third = reduce(second.state, b, "0");
    expect(third.state.count).toBe("120");
  });

  it("0 without a count is the line-start motion", () => {
    const b = buf(linesDoc(), 6);
    const r = reduce(initial(), b, "0");
    expect(r.state.count).toBe("");
    expect(r.effects).toEqual([{ kind: "moveTo", pos: 1 }]);
  });

  it("Esc clears pending state and count without a transaction", () => {
    const b = buf(linesDoc(), 1);
    const r = feed(initial(), b, ["2", "d", "Escape"]);
    expect(r.state.pending).toBeNull();
    expect(r.state.count).toBe("");
    expect(r.effects[r.effects.length - 1]).toEqual({ kind: "noop" });
  });

  it("u and Ctrl+r emit undo/redo effects", () => {
    const b = buf(linesDoc(), 1);
    expect(reduce(initial(), b, "u").effects).toEqual([{ kind: "undo", count: 1 }]);
    const r = reduce(initial(), b, k("r", { meta: true, alt: true }));
    expect(r.effects).toEqual([{ kind: "redo", count: 1 }]);
  });

  it("Modifier chords other than redo pass through", () => {
    const b = buf(linesDoc(), 1);
    expect(reduce(initial(), b, k("b", { meta: true })).effects).toEqual([
      { kind: "passThrough" },
    ]);
  });

  it("navigation keys pass through", () => {
    const b = buf(linesDoc(), 1);
    expect(reduce(initial(), b, "PageDown").effects).toEqual([
      { kind: "passThrough" },
    ]);
  });
});

describe("Normal motions and boundaries", () => {
  it("h/l move within the line", () => {
    const b = buf(linesDoc(), 3);
    expect(feed(initial(), b, ["l"]).effects[0]).toMatchObject({ kind: "moveTo", pos: 4 });
    expect(feed(initial(), b, ["h"]).effects[0]).toMatchObject({ kind: "moveTo", pos: 2 });
  });

  it("l at line end is a noop with no transaction", () => {
    const b = buf(docOf(p("hi")), 2);
    const r = reduce(initial(), b, "l");
    expect(r.effects).toEqual([{ kind: "noop" }]);
  });

  it("h at line start is a noop", () => {
    const b = buf(docOf(p("hi")), 1);
    const r = reduce(initial(), b, "h");
    expect(r.effects).toEqual([{ kind: "noop" }]);
  });

  it("w moves to the next word", () => {
    const b = buf(linesDoc(), 1);
    const r = reduce(initial(), b, "w");
    expect(r.effects[0]).toMatchObject({ kind: "moveTo", pos: 5 });
  });

  it("3w uses the count", () => {
    const b = buf(linesDoc(), 1);
    const r = feed(initial(), b, ["3", "w"]);
    const move = r.effects.find((e) => e.kind === "moveTo");
    expect(move).toMatchObject({ kind: "moveTo", pos: 16 });
  });

  it("$ moves to the last character of the line", () => {
    const b = buf(linesDoc(), 1);
    const r = reduce(initial(), b, "$");
    expect(r.effects[0]).toMatchObject({ kind: "moveTo", pos: 13 });
  });

  it("j moves vertically preserving columns on plain text", () => {
    const b = buf(linesDoc(), 5);
    const down = reduce(initial(), b, "j");
    expect(down.effects[0]).toMatchObject({ kind: "moveTo", pos: 20 });
  });

  it("G moves to the last line", () => {
    const b = buf(linesDoc(), 1);
    const r = reduce(initial(), b, "G");
    expect(r.effects[0]).toMatchObject({ kind: "moveTo", pos: b.lines[2].from });
  });

  it("gg moves to the first line", () => {
    const b = buf(linesDoc(), 20);
    const r = feed(initial(), b, ["g", "g"]);
    const move = r.effects.find((e) => e.kind === "moveTo");
    expect(move).toMatchObject({ kind: "moveTo", pos: 1 });
  });

  it("g followed by an unknown key hints", () => {
    const b = buf(linesDoc(), 1);
    const r = feed(initial(), b, ["g", "z"]);
    expect(r.state.hint).toBe(hintUnknownCommand("gz"));
  });

  it("x deletes the character under the cursor and records lastChange", () => {
    const b = buf(docOf(p("abc")), 1);
    const r = reduce(initial(), b, "x");
    expect(r.effects).toContainEqual({
      kind: "deleteRange",
      from: 1,
      to: 2,
      linewise: false,
      text: "a",
      cursor: 1,
      count: 1,
    });
    expect(r.state.lastChange).toMatchObject({ kind: "simple", key: "x", count: 1 });
  });

  it("X deletes before the cursor", () => {
    const b = buf(docOf(p("abc")), 3);
    const r = reduce(initial(), b, "X");
    expect(r.effects[0]).toMatchObject({ kind: "deleteRange", from: 2, to: 3, text: "b" });
  });

  it("r replaces the character under the cursor", () => {
    const b = buf(docOf(p("abc")), 1);
    const r = feed(initial(), b, ["r", "z"]);
    expect(r.effects).toContainEqual({
      kind: "replaceRange",
      from: 1,
      to: 2,
      text: "z",
      cursor: 1,
      count: 1,
    });
    expect(r.state.lastChange).toEqual({
      kind: "simple",
      key: "r",
      count: 1,
      char: "z",
    });
  });

  it("r with Enter shows unsupported hint instead of hanging", () => {
    const b = buf(docOf(p("abc")), 1);
    const r = feed(initial(), b, ["r", "Enter"]);
    expect(r.state.prefix).toBeNull();
    expect(r.state.hint).toBe(VIM_HINTS.unsupportedBlock);
  });

  it("r followed by Esc cancels", () => {
    const b = buf(docOf(p("abc")), 1);
    const r = feed(initial(), b, ["r", "Escape"]);
    expect(r.state.prefix).toBeNull();
    expect(r.effects[r.effects.length - 1]).toEqual({ kind: "noop" });
  });

  it("~ toggles the case of the character under the cursor", () => {
    const b = buf(docOf(p("aBc")), 1);
    const r = reduce(initial(), b, "~");
    expect(r.effects[0]).toMatchObject({ kind: "replaceRange", from: 1, to: 2, text: "A" });
  });

  it("J joins the next line with a space", () => {
    const b = buf(linesDoc(), 1);
    const r = reduce(initial(), b, "J");
    expect(r.effects).toContainEqual({
      kind: "joinLines",
      lineIndex: 0,
      count: 2,
      separator: " ",
    });
  });

  it("p pastes after the cursor and P before it", () => {
    const b = buf(docOf(p("hello")), 1);
    const s: VimState = { ...initial(), register: { text: "XY", linewise: false } };
    const after = reduce(s, b, "p");
    expect(after.effects).toContainEqual({
      kind: "paste",
      text: "XY",
      linewise: false,
      count: 1,
      before: false,
      lineIndex: 0,
      cursor: 1,
    });
    const before = reduce(s, b, "P");
    expect(before.effects[0]).toMatchObject({ kind: "paste", before: true, cursor: 1 });
  });

  it("p with an empty register hints and dispatches nothing", () => {
    const b = buf(docOf(p("hello")), 1);
    const r = reduce(initial(), b, "p");
    expect(r.state.hint).toBe(VIM_HINTS.emptyRegister);
    expect(r.effects.every((e) => e.kind === "hint" || e.kind === "noop")).toBe(true);
  });

  it("linewise p pastes on the next line", () => {
    const b = buf(linesDoc(), 1);
    const s: VimState = { ...initial(), register: { text: "R", linewise: true } };
    const r = reduce(s, b, "p");
    expect(r.effects[0]).toMatchObject({
      kind: "paste",
      linewise: true,
      lineIndex: 0,
      before: false,
    });
  });

  it("unknown unmodified keys hint with the key name", () => {
    const b = buf(linesDoc(), 1);
    const r = reduce(initial(), b, "q");
    expect(r.state.hint).toBe(hintUnknownCommand("q"));
  });

  it("colon command hints to use save shortcut", () => {
    const b = buf(linesDoc(), 1);
    const r = reduce(initial(), b, ":");
    expect(r.state.hint).toBe(hintColonCommand("Ctrl+S"));
  });
});

describe("Normal operators and text objects", () => {
  it("dw deletes to the next word and records lastChange", () => {
    const b = buf(linesDoc(), 1);
    const r = feed(initial(), b, ["d", "w"]);
    const del = r.effects.find((e) => e.kind === "deleteRange");
    expect(del).toMatchObject({ kind: "deleteRange", from: 1, to: 5, text: "one " });
    expect(r.state.lastChange).toEqual({
      kind: "operator",
      op: "d",
      target: { type: "motion", motion: "w" },
      count: 1,
    });
  });

  it("2dw carries the count into the operator", () => {
    const b = buf(linesDoc(), 1);
    const r = feed(initial(), b, ["2", "d", "w"]);
    expect(r.effects.find((e) => e.kind === "deleteRange")).toMatchObject({
      from: 1,
      to: 9,
      text: "one two ",
    });
  });

  it("d2w carries a count after the operator", () => {
    const b = buf(linesDoc(), 1);
    const r = feed(initial(), b, ["d", "2", "w"]);
    expect(r.effects.find((e) => e.kind === "deleteRange")).toMatchObject({
      from: 1,
      to: 9,
    });
  });

  it("dd deletes the whole paragraph linewise", () => {
    const b = buf(linesDoc(), 2);
    const r = feed(initial(), b, ["d", "d"]);
    const del = r.effects.find((e) => e.kind === "deleteRange");
    expect(del).toMatchObject({ kind: "deleteRange", linewise: true, text: "one two three" });
    expect(r.state.register).toEqual({ text: "one two three", linewise: true });
  });

  it("2dd deletes two lines", () => {
    const b = buf(linesDoc(), 2);
    const r = feed(initial(), b, ["2", "d", "d"]);
    expect(r.effects.find((e) => e.kind === "deleteRange")).toMatchObject({
      text: "one two three\nfour five",
      linewise: true,
    });
  });

  it("D deletes from the cursor to the line end", () => {
    const b = buf(linesDoc(), 5);
    const r = reduce(initial(), b, "D");
    expect(r.effects.find((e) => e.kind === "deleteRange")).toMatchObject({
      from: 5,
      to: 14,
      text: "two three",
    });
  });

  it("C deletes to line end and enters Insert", () => {
    const b = buf(linesDoc(), 5);
    const r = reduce(initial(), b, "C");
    expect(r.state.mode).toBe("insert");
    expect(r.effects.filter((e) => e.kind !== "noop").map((e) => e.kind)).toEqual([
      "deleteRange",
      "enterInsert",
    ]);
  });

  it("Y yanks the current line linewise", () => {
    const b = buf(linesDoc(), 5);
    const r = reduce(initial(), b, "Y");
    expect(r.state.register).toEqual({ text: "one two three", linewise: true });
    expect(r.effects).toEqual([{ kind: "yank", text: "one two three", linewise: true }]);
  });

  it("diw deletes the inner word", () => {
    const b = buf(docOf(p("one two")), 5);
    const r = feed(initial(), b, ["d", "i", "w"]);
    expect(r.effects.find((e) => e.kind === "deleteRange")).toMatchObject({
      from: 5,
      to: 8,
      text: "two",
    });
    expect(r.state.lastChange).toMatchObject({
      kind: "operator",
      op: "d",
      target: { type: "textObject", spec: "iw" },
    });
  });

  it("ciw deletes and enters Insert at the word start", () => {
    const b = buf(docOf(p("one two")), 5);
    const r = feed(initial(), b, ["c", "i", "w"]);
    expect(r.state.mode).toBe("insert");
    expect(r.state.insertSession).toMatchObject({ entry: "c", startPos: 5 });
    expect(r.effects.filter((e) => e.kind !== "noop").map((e) => e.kind)).toEqual([
      "deleteRange",
      "enterInsert",
    ]);
  });

  it("cc clears the line and enters Insert at its start", () => {
    const b = buf(linesDoc(), 5);
    const r = feed(initial(), b, ["c", "c"]);
    expect(r.state.insertSession).toMatchObject({ entry: "c", startPos: b.lines[0].from });
    expect(r.effects.find((e) => e.kind === "deleteRange")).toMatchObject({
      from: b.lines[0].textblockFrom,
      to: b.lines[0].textblockTo,
      linewise: true,
    });
  });

  it("count before a text object is rejected with a hint", () => {
    const b = buf(docOf(p("one two")), 1);
    const r = feed(initial(), b, ["2", "d", "i", "w"]);
    expect(r.state.hint).toBe(VIM_HINTS.countTextObject);
    expect(r.effects.some((e) => e.kind === "deleteRange")).toBe(false);
  });

  it("count after i in a text object is rejected with a hint", () => {
    const b = buf(docOf(p("one two")), 1);
    const r = feed(initial(), b, ["d", "i", "2", "w"]);
    expect(r.effects).toContainEqual({
      kind: "hint",
      message: VIM_HINTS.countTextObject,
    });
    expect(r.effects.some((e) => e.kind === "deleteRange")).toBe(false);
  });

  it("unknown text object spec hints and clears pending", () => {
    const b = buf(docOf(p("one two")), 1);
    const r = feed(initial(), b, ["d", "i", "z"]);
    expect(r.state.hint).toBe(hintUnknownCommand("diz"));
    expect(r.state.pending).toBeNull();
  });

  it("unknown operator sequence hints", () => {
    const b = buf(docOf(p("one two")), 1);
    const r = feed(initial(), b, ["d", "q"]);
    expect(r.state.hint).toBe(hintUnknownCommand("dq"));
  });

  it("operator followed by another operator hints", () => {
    const b = buf(docOf(p("one two")), 1);
    const r = feed(initial(), b, ["d", "y"]);
    expect(r.state.hint).toBe(hintUnknownCommand("dy"));
  });

  it("d% deletes an enclosing bracket pair", () => {
    const b = buf(docOf(p("a(b)c")), 2);
    const r = feed(initial(), b, ["d", "%"]);
    expect(r.effects.find((e) => e.kind === "deleteRange")).toMatchObject({
      from: 2,
      to: 5,
      text: "(b)",
    });
  });

  it("dt finds the character through the operator and missing find hints", () => {
    const b = buf(docOf(p("one two")), 1);
    const ok = feed(initial(), b, ["d", "t", "o"]);
    expect(ok.effects.find((e) => e.kind === "deleteRange")).toMatchObject({ text: "one tw" });
    expect(ok.state.lastFind).toEqual({ char: "o", kind: "t" });
    const miss = feed(initial(), b, ["d", "f", "z"]);
    expect(miss.state.hint).toBe('未找到字符 "z"');
    expect(miss.state.pending).toBeNull();
    expect(miss.state.lastFind).toBeNull();
  });

  it("yy yanks the line linewise without deleting", () => {
    const b = buf(linesDoc(), 2);
    const r = feed(initial(), b, ["y", "y"]);
    expect(r.state.register).toEqual({ text: "one two three", linewise: true });
    expect(r.effects.some((e) => e.kind === "deleteRange")).toBe(false);
  });

  it(">> emits a quote blockOp and records a repeatable simple edit", () => {
    const b = buf(docOf(p("hello")), 1);
    const r = feed(initial(), b, [">", ">"]);
    expect(r.effects.find((e) => e.kind === "blockOp")).toEqual({
      kind: "blockOp",
      op: ">",
      from: 0,
      to: 7,
      lineIndexes: [0],
      kindHint: "quote",
    });
    expect(r.state.lastChange).toEqual({
      kind: "simple",
      key: ">>",
      count: 1,
    });
  });

  it("<< emits a quote blockOp", () => {
    const b = buf(docOf(p("hello")), 1);
    const r = feed(initial(), b, ["<", "<"]);
    expect(r.effects.find((e) => e.kind === "blockOp")).toMatchObject({ op: "<" });
  });

  it("> motion converts to a linewise quote blockOp", () => {
    const b = buf(linesDoc(), 1);
    const r = feed(initial(), b, [">", "j"]);
    expect(r.effects.find((e) => e.kind === "blockOp")).toMatchObject({
      op: ">",
      lineIndexes: [0, 1],
      kindHint: "quote",
    });
  });

  it("> on a table shows unsupported hint", () => {
    const b = buf(docOf(table([["a"]])), 1);
    const r = feed(initial(), b, [">", ">"]);
    expect(r.state.hint).toBe(VIM_HINTS.unsupportedBlock);
    expect(r.effects.some((e) => e.kind === "blockOp")).toBe(false);
  });

  it("dd on a nested list item deletes only that item", () => {
    const b = buf(docOf(nestedList("outer", "inner")), 2);
    const inner = b.lines[1];
    const innerBuf = { ...b, cursor: inner.from };
    const r = feed(initial(), innerBuf, ["d", "d"]);
    expect(r.effects.find((e) => e.kind === "deleteRange")).toMatchObject({
      from: inner.blockFrom,
      to: inner.blockTo,
      text: "inner",
    });
  });

  it("dd on the only block clears its text instead of removing the block", () => {
    const b = buf(docOf(p("solo")), 2);
    const r = feed(initial(), b, ["d", "d"]);
    expect(r.effects.find((e) => e.kind === "deleteRange")).toMatchObject({
      from: 1,
      to: 5,
      text: "solo",
      cursor: 1,
    });
  });

  it("dd inside a code block removes one logical line", () => {
    const b = buf(docOf(codeBlock("aa\nbb\ncc")), 1);
    const r = reduce(initial(), b, "d");
    expect(r.state.pending).toMatchObject({ op: "d" });
    const del = reduce(r.state, b, "d");
    expect(del.effects.find((e) => e.kind === "deleteRange")).toMatchObject({
      text: "aa",
      linewise: true,
    });
  });

  it("di( works on a bracket text object", () => {
    const b = buf(docOf(p("(abc)")), 2);
    const r = feed(initial(), b, ["d", "i", "("]);
    expect(r.effects.find((e) => e.kind === "deleteRange")).toMatchObject({ text: "abc" });
  });

  it("operators clear count and pending after applying", () => {
    const b = buf(linesDoc(), 2);
    const r = feed(initial(), b, ["2", "d", "d"]);
    expect(r.state.pending).toBeNull();
    expect(r.state.count).toBe("");
    expect(r.state.mode).toBe("normal");
  });
});

describe("Find character and search commands", () => {
  it("f finds the next occurrence and stores lastFind", () => {
    const b = buf(docOf(p("abcabc")), 1);
    const r = feed(initial(), b, ["f", "c"]);
    expect(r.effects.filter((e) => e.kind !== "noop")).toEqual([
      { kind: "moveTo", pos: 3 },
    ]);
    expect(r.state.lastFind).toEqual({ char: "c", kind: "f" });
  });

  it("F finds the previous occurrence", () => {
    const b = buf(docOf(p("abcabc")), 6);
    const r = feed(initial(), b, ["F", "c"]);
    expect(r.effects.filter((e) => e.kind !== "noop")).toEqual([
      { kind: "moveTo", pos: 3 },
    ]);
  });

  it("t stops before the character and T stops after it", () => {
    const b = buf(docOf(p("abcabc")), 1);
    const r = feed(initial(), b, ["t", "c"]);
    expect(r.effects.filter((e) => e.kind !== "noop")).toEqual([
      { kind: "moveTo", pos: 2 },
    ]);
    const back = feed(initial(), b, ["T", "c"]);
    expect(back.state.hint).toBe('未找到字符 "c"');
  });

  it("a missing f target hints and does not update lastFind", () => {
    const b = buf(docOf(p("abc")), 1);
    const r = feed(initial(), b, ["f", "z"]);
    expect(r.state.hint).toBe('未找到字符 "z"');
    expect(r.state.lastFind).toBeNull();
  });

  it("Esc cancels a pending find prefix", () => {
    const b = buf(docOf(p("abc")), 1);
    const r = feed(initial(), b, ["f", "Escape"]);
    expect(r.state.prefix).toBeNull();
    expect(r.state.mode).toBe("normal");
    expect(r.effects[r.effects.length - 1]).toEqual({ kind: "noop" });
  });

  it("; repeats the last find forward and , backward", () => {
    const b = buf(docOf(p("abcabc")), 1);
    const first = feed(initial(), b, ["f", "c"]);
    const second = feed(first.state, first.buffer, [";"]);
    expect(second.effects).toEqual([{ kind: "moveTo", pos: 6 }]);
    const back = feed(second.state, second.buffer, [","]);
    expect(back.effects).toEqual([{ kind: "moveTo", pos: 3 }]);
  });

  it("; without a previous find is a noop", () => {
    const b = buf(docOf(p("abc")), 1);
    const r = reduce(initial(), b, ";");
    expect(r.effects).toEqual([{ kind: "noop" }]);
  });

  it("df repeats through the operator using the find prefix", () => {
    const b = buf(docOf(p("abcabc")), 1);
    const r = feed(initial(), b, ["d", "f", "c"]);
    expect(r.effects.find((e) => e.kind === "deleteRange")).toMatchObject({
      from: 1,
      to: 4,
      text: "abc",
    });
    expect(r.state.lastFind).toEqual({ char: "c", kind: "f" });
  });

  it("d; reuses the last find under an operator", () => {
    const b = buf(docOf(p("abcabc")), 1);
    const s: VimState = { ...initial(), lastFind: { char: "c", kind: "f" } };
    const r = feed(s, b, ["d", ";"]);
    expect(r.effects.find((e) => e.kind === "deleteRange")).toMatchObject({
      from: 1,
      to: 4,
      text: "abc",
    });
  });

  it("/ emits openFind and leaves Normal mode intact", () => {
    const b = buf(docOf(p("abc")), 1);
    const r = reduce(initial(), b, "/");
    expect(r.effects).toEqual([{ kind: "openFind" }]);
    expect(r.state.mode).toBe("normal");
  });

  it("n and N emit searchStep in opposite directions", () => {
    const b = buf(docOf(p("abc")), 1);
    expect(reduce(initial(), b, "n").effects).toEqual([
      { kind: "searchStep", delta: 1 },
    ]);
    expect(reduce(initial(), b, "N").effects).toEqual([
      { kind: "searchStep", delta: -1 },
    ]);
  });
});

describe("Insert mode", () => {
  function insertState(entry: "i" | "c" = "i"): VimState {
    return {
      ...initial("insert"),
      insertSession: { text: "", count: 1, entry, startPos: 1 },
    };
  }

  it("printable keys, space and Enter emit insertText and record session text", () => {
    const b = buf(docOf(p("")), 1);
    const r = feed(insertState(), b, ["a", "Space", "b", "Enter", "c"]);
    expect(r.effects).toEqual([
      { kind: "insertText", text: "a" },
      { kind: "insertText", text: " " },
      { kind: "insertText", text: "b" },
      { kind: "insertText", text: "\n" },
      { kind: "insertText", text: "c" },
    ]);
    expect(r.state.insertSession?.text).toBe("a b\nc");
  });

  it("Backspace and Delete emit editing effects and shrink session text", () => {
    const b = buf(docOf(p("")), 1);
    const s: VimState = {
      ...insertState(),
      insertSession: { text: "ab", count: 1, entry: "i", startPos: 1 },
    };
    const back = reduce(s, b, "Backspace");
    expect(back.effects).toEqual([{ kind: "backspace" }]);
    expect(back.state.insertSession?.text).toBe("a");
    const del = reduce(s, b, "Delete");
    expect(del.effects).toEqual([{ kind: "deleteForward" }]);
  });

  it("modified chords pass through in Insert", () => {
    const b = buf(docOf(p("")), 1);
    const r = reduce(insertState(), b, k("b", { meta: true }));
    expect(r.effects).toEqual([{ kind: "passThrough" }]);
  });

  it("Insert without a session passes through", () => {
    const b = buf(docOf(p("")), 1);
    const r = reduce(initial("insert"), b, "a");
    expect(r.effects).toEqual([{ kind: "passThrough" }]);
  });

  it("Esc leaves Insert, moves left one character and records lastChange", () => {
    const b = buf(docOf(p("abcd")), 1);
    const s: VimState = {
      ...insertState(),
      insertSession: { text: "xy", count: 1, entry: "i", startPos: 1 },
    };
    const withHead = {
      ...b,
      cursor: 3,
      selection: { from: 3, to: 3, anchor: 3, head: 3, empty: true },
    };
    const r = reduce(s, withHead, "Escape");
    expect(r.state.mode).toBe("normal");
    expect(r.state.insertSession).toBeNull();
    expect(r.effects).toEqual([{ kind: "moveTo", pos: 2 }]);
    expect(r.state.lastChange).toEqual({ kind: "insert", text: "xy", newlineSplit: false });
  });

  it("Esc at the line start stays on the first character", () => {
    const b = buf(docOf(p("abcd")), 1);
    const r = reduce(insertState(), b, "Escape");
    expect(r.effects).toEqual([{ kind: "moveTo", pos: 1 }]);
  });

  it("Esc marks newline inserts with newlineSplit", () => {
    const b = buf(docOf(p("abcd")), 1);
    const s: VimState = {
      ...insertState(),
      insertSession: { text: "a\nb", count: 1, entry: "i", startPos: 1 },
    };
    const r = reduce(s, b, "Escape");
    expect(r.state.lastChange).toEqual({ kind: "insert", text: "a\nb", newlineSplit: true });
  });

  it("Esc after an empty insert does not overwrite lastChange", () => {
    const b = buf(docOf(p("abcd")), 1);
    const prev = { kind: "simple" as const, key: "x", count: 1 };
    const s: VimState = { ...insertState(), lastChange: prev };
    const r = reduce(s, b, "Escape");
    expect(r.state.lastChange).toEqual(prev);
  });

  it("Esc after c stores insertText on the operator lastChange", () => {
    const b = buf(docOf(p("abcd")), 1);
    const base = feed(initial(), b, ["c", "i", "w"]).state;
    const typed = recordInsertText(base, "hello");
    const withHead = {
      ...b,
      cursor: 3,
      selection: { from: 3, to: 3, anchor: 3, head: 3, empty: true },
    };
    const r = reduce(typed, withHead, "Escape");
    expect(r.state.lastChange).toMatchObject({
      kind: "operator",
      op: "c",
      target: { type: "textObject", spec: "iw" },
      insertText: "hello",
    });
  });

  it("recordInsertText tracks additions and deletions for c", () => {
    const s: VimState = {
      ...initial("insert"),
      insertSession: { text: "ab", count: 1, entry: "c", startPos: 1 },
    };
    expect(recordInsertText(s, "c").insertSession?.text).toBe("abc");
    expect(recordInsertText(s, "", 1).insertSession?.text).toBe("a");
    expect(recordInsertText(initial(), "x")).toEqual(initial());
  });

  it("recordInsertText applies positional edits inside the session text", () => {
    const s: VimState = {
      ...initial("insert"),
      insertSession: { text: "abc", count: 1, entry: "i", startPos: 1 },
    };
    // Delete the middle character (start-internal deletion).
    expect(
      recordInsertText(s, "", 1, {
        edits: [{ offset: 1, remove: 1, insert: "" }],
      }).insertSession?.text,
    ).toBe("ac");
    // Insert in the middle without deleting.
    expect(
      recordInsertText(s, "X", 0, {
        edits: [{ offset: 1, remove: 0, insert: "X" }],
      }).insertSession?.text,
    ).toBe("aXbc");
    // Multiple edits in one transaction use evolving offsets.
    expect(
      recordInsertText(s, "", 2, {
        edits: [
          { offset: 0, remove: 1, insert: "" },
          { offset: 1, remove: 1, insert: "" },
        ],
      }).insertSession?.text,
    ).toBe("b");
  });

  it("recordInsertText clears the session when a deletion crosses its start", () => {
    const s: VimState = {
      ...initial("insert"),
      insertSession: { text: "abc", count: 1, entry: "c", startPos: 5 },
    };
    // Cross-start backspace with no insertion.
    expect(
      recordInsertText(s, "", 1, { crossesStart: true }).insertSession?.text,
    ).toBe("");
    // Cross-start selection delete that also inserted text.
    expect(
      recordInsertText(s, "x", 3, {
        crossesStart: true,
        edits: [{ offset: 0, remove: 3, insert: "x" }],
      }).insertSession?.text,
    ).toBe("");
    // Cross-start deletion keeps the session metadata but empties text.
    const cleared = recordInsertText(s, "", 2, { crossesStart: true });
    expect(cleared.insertSession).toMatchObject({
      text: "",
      count: 1,
      entry: "c",
      startPos: 5,
    });
  });
});

describe("Visual mode", () => {
  it("Esc exits Visual at the selection head", () => {
    const b = buf(docOf(p("hello")), 1);
    const r = feed(initial(), b, ["v", "l", "Escape"]);
    expect(r.state.mode).toBe("normal");
    expect(r.effects[r.effects.length - 1]).toEqual({ kind: "exitVisual", pos: 2 });
  });

  it("v toggles back to Normal and V switches to Visual-line", () => {
    const b = buf(linesDoc(), 3);
    const off = feed(initial(), b, ["v", "v"]);
    expect(off.state.mode).toBe("normal");
    const line = feed(initial(), b, ["v", "V"]);
    expect(line.state.mode).toBe("visual-line");
  });

  it("motions update the head and emit visualSelect", () => {
    const b = buf(linesDoc(), 1);
    const r = feed(initial(), b, ["v", "l"]);
    expect(r.effects[r.effects.length - 1]).toEqual({
      kind: "visualSelect",
      anchor: 1,
      head: 2,
      linewise: false,
    });
  });

  it("Visual d deletes the inclusive character selection", () => {
    const b = buf(docOf(p("hello")), 1);
    const r = feed(initial(), b, ["v", "l", "l", "d"]);
    const del = r.effects.find((e) => e.kind === "deleteRange");
    expect(del).toMatchObject({ from: 1, to: 4, text: "hel" });
    expect(r.state.mode).toBe("normal");
  });

  it("Visual x is an alias for d", () => {
    const b = buf(docOf(p("hello")), 1);
    const r = feed(initial(), b, ["v", "x"]);
    expect(r.effects.find((e) => e.kind === "deleteRange")).toMatchObject({ text: "h" });
  });

  it("Visual y yanks and exits", () => {
    const b = buf(docOf(p("hello")), 1);
    const r = feed(initial(), b, ["v", "l", "y"]);
    expect(r.state.register).toEqual({ text: "he", linewise: false });
    expect(r.state.mode).toBe("normal");
    expect(r.effects.some((e) => e.kind === "exitVisual")).toBe(true);
  });

  it("Visual c deletes and enters Insert", () => {
    const b = buf(docOf(p("hello")), 1);
    const r = feed(initial(), b, ["v", "l", "c"]);
    expect(r.state.mode).toBe("insert");
    expect(r.state.insertSession).toMatchObject({ entry: "c", startPos: 1 });
  });

  it("V d deletes the whole line linewise", () => {
    const b = buf(linesDoc(), 2);
    const r = feed(initial(), b, ["V", "d"]);
    expect(r.effects.find((e) => e.kind === "deleteRange")).toMatchObject({
      from: b.lines[0].textblockFrom,
      to: b.lines[0].textblockTo,
      linewise: true,
      text: "one two three",
    });
    expect(r.state.register.linewise).toBe(true);
  });

  it("Vj d covers two lines", () => {
    const b = buf(linesDoc(), 1);
    const r = feed(initial(), b, ["V", "j", "d"]);
    expect(r.effects.find((e) => e.kind === "deleteRange")).toMatchObject({
      linewise: true,
      text: "one two three\nfour five",
    });
  });

  it("V on a table selects only the current cell text and d clears it", () => {
    const b = buf(docOf(table([["a", "b"], ["c", "d"]])), 1);
    const r = feed(initial(), b, ["V", "d"]);
    const del = r.effects.find((e) => e.kind === "deleteRange");
    expect(del).toMatchObject({
      from: b.lines[0].from,
      to: b.lines[0].to,
      text: "a",
      linewise: false,
    });
  });

  it("V on a code line deletes that logical line without breaking the block", () => {
    const b = buf(docOf(codeBlock("aa\nbb")), 1);
    const lines = b.lines;
    const pos = lines[1].from;
    const second = {
      ...b,
      cursor: pos,
      selection: { from: pos, to: pos, anchor: pos, head: pos, empty: true },
    };
    const r = feed(initial(), second, ["V", "d"]);
    const del = r.effects.find((e) => e.kind === "deleteRange");
    expect(del).toMatchObject({ from: lines[0].to, to: lines[1].to, text: "bb", linewise: true });
  });

  it("Visual > wraps the selected lines as quote and returns to Normal", () => {
    const b = buf(docOf(p("hello")), 1);
    const r = feed(initial(), b, ["v", "j", ">"]);
    expect(r.effects.find((e) => e.kind === "blockOp")).toMatchObject({
      op: ">",
      kindHint: "quote",
    });
    expect(r.state.mode).toBe("normal");
  });

  it("Visual < emits a blockOp", () => {
    const b = buf(docOf(p("hello")), 1);
    const r = feed(initial(), b, ["v", "<"]);
    expect(r.effects.find((e) => e.kind === "blockOp")).toMatchObject({ op: "<" });
  });

  it("Visual text object iw selects the word range", () => {
    const b = buf(docOf(p("one two")), 6);
    const r = feed(initial(), b, ["v", "i", "w"]);
    expect(r.effects[r.effects.length - 1]).toEqual({
      kind: "visualSelect",
      anchor: 5,
      head: 7,
      linewise: false,
    });
  });

  it("Visual text object aw selects trailing space and missing reports", () => {
    const b = buf(docOf(p("one two")), 1);
    const aw = feed(initial(), b, ["v", "a", "w"]);
    expect(aw.effects[aw.effects.length - 1]).toMatchObject({ kind: "visualSelect", anchor: 1 });
    const missing = feed(initial(), b, ["v", "i", '"']);
    expect(missing.state.hint).toBe(VIM_HINTS.noTextObject);
  });

  it("Visual text object with a count is rejected", () => {
    const b = buf(docOf(p("one two")), 1);
    const r = feed(initial(), b, ["v", "2", "i", "w"]);
    expect(r.state.hint).toBe(VIM_HINTS.countTextObject);
  });

  it("Visual f finds within the selection", () => {
    const b = buf(docOf(p("abcabc")), 1);
    const r = feed(initial(), b, ["v", "f", "c"]);
    expect(r.effects[r.effects.length - 1]).toMatchObject({
      kind: "visualSelect",
      anchor: 1,
      head: 3,
    });
    expect(r.state.lastFind).toEqual({ char: "c", kind: "f" });
  });

  it("Visual gg moves the selection to line one", () => {
    const b = buf(linesDoc(), 1 + 14 + 15);
    const r = feed(initial(), b, ["v", "g", "g"]);
    expect(r.effects[r.effects.length - 1]).toMatchObject({
      kind: "visualSelect",
      head: 1,
    });
  });

  it("Visual ; repeats find and a failed repeat keeps the selection", () => {
    const b = buf(docOf(p("abcabc")), 1);
    const first = feed(initial(), b, ["v", "f", "c"]);
    const second = feed(first.state, first.buffer, [";"]);
    expect(second.effects[second.effects.length - 1]).toMatchObject({
      kind: "visualSelect",
      head: 6,
    });
    const miss: VimState = {
      ...initial("visual"),
      visualAnchor: 1,
      lastFind: { char: "z", kind: "f" },
    };
    const r = reduce(miss, b, ";");
    expect(r.state.hint).toBe('未找到字符 "z"');
    expect(r.state.mode).toBe("visual");
  });

  it("Visual / and n leave Visual mode", () => {
    const b = buf(docOf(p("abc")), 1);
    expect(
      feed(initial(), b, ["v", "/"]).effects.filter((e) => e.kind !== "noop"),
    ).toEqual([{ kind: "enterVisual", linewise: false, anchor: 1, head: 1 }, { kind: "openFind" }]);
    expect(
      feed(initial(), b, ["v", "n"]).effects.filter((e) => e.kind !== "noop"),
    ).toEqual([
      { kind: "enterVisual", linewise: false, anchor: 1, head: 1 },
      { kind: "searchStep", delta: 1 },
    ]);
  });

  it("Visual : hints the colon command and returns to Normal", () => {
    const b = buf(docOf(p("abc")), 1);
    const r = feed(initial(), b, ["v", ":"]);
    expect(r.state.mode).toBe("normal");
    expect(r.state.hint).toBe(hintColonCommand("Ctrl+S"));
  });

  it("Visual on a table can still move within the table with j", () => {
    const b = buf(docOf(table([["a", "b"], ["c", "d"]])), 1);
    const r = feed(initial(), b, ["V", "j"]);
    expect(r.effects[r.effects.length - 1]).toMatchObject({ kind: "visualSelect" });
  });

  it("Visual in quote and list uses block structure for linewise selections", () => {
    const b = buf(docOf(quote(p("q")), ul(p("item"))), 1);
    const r = feed(initial(), b, ["V", "j", "d"]);
    expect(r.effects.find((e) => e.kind === "deleteRange")).toMatchObject({
      linewise: true,
      text: "q\nitem",
    });
  });

  it("reduceVimKey returns noop instead of empty effects for consumed Visual keys", () => {
    const b = buf(linesDoc(), 1);
    const s: VimState = { ...initial("visual"), visualAnchor: 1 };
    const r = reduceVimKey(s, k("h"), b);
    expect(r.effects.length).toBeGreaterThan(0);
  });
});

describe("Standalone modifier keys (G-1)", () => {
  it("isModifierOnlyKey recognizes modifier/lock names and rejects command keys", () => {
    const modifiers = [
      "Shift",
      "Control",
      "Alt",
      "Meta",
      "AltGraph",
      "CapsLock",
      "OS",
      "Super",
      "Hyper",
      "Fn",
      "FnLock",
      "NumLock",
      "ScrollLock",
      "Symbol",
      "SymbolLock",
    ];
    for (const name of modifiers) {
      expect(isModifierOnlyKey(name), name).toBe(true);
    }
    const commands = [
      "a",
      "A",
      "1",
      "$",
      "(",
      '"',
      "Tab",
      "Enter",
      "Escape",
      "ArrowLeft",
      "ArrowUp",
      "F1",
      "F8",
      "F12",
      " ",
      "",
    ];
    for (const name of commands) {
      expect(isModifierOnlyKey(name), name).toBe(false);
    }
  });

  it("reduceVimKey passes through a standalone Shift without changing state or hint", () => {
    const b = buf(docOf(p("hello")), 3);
    const state: VimState = {
      ...initial(),
      pending: { op: "d", count: 1 },
      prefix: "f",
      count: "3",
      hint: "keep me",
    };
    const r = reduceVimKey(state, k("Shift", { shift: true }), b);
    expect(r.state).toBe(state);
    expect(r.state.pending).toEqual({ op: "d", count: 1 });
    expect(r.state.prefix).toBe("f");
    expect(r.state.count).toBe("3");
    expect(r.state.hint).toBe("keep me");
    expect(r.effects).toEqual([{ kind: "passThrough" }]);
  });
});
