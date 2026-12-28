// @vitest-environment node
import { describe, expect, it } from "vitest";
import { buildSimpleEdit, repeatLastChange } from "./repeat";
import {
  buf,
  codeBlock,
  docOf,
  feed,
  hr,
  initial,
  p,
  reduce,
  table,
} from "./testHelpers";
import { VIM_HINTS, type VimState } from "./types";

describe("buildSimpleEdit", () => {
  it("x deletes count characters and stores register", () => {
    const b = buf(docOf(p("abcdef")), 2);
    const r = buildSimpleEdit(initial(), b, "x", 3);
    expect(r.effects).toEqual([
      {
        kind: "deleteRange",
        from: 2,
        to: 5,
        linewise: false,
        text: "bcd",
        cursor: 2,
        count: 3,
      },
    ]);
    expect(r.state.register).toEqual({ text: "bcd", linewise: false });
    expect(r.state.lastChange).toEqual({ kind: "simple", key: "x", count: 3 });
  });

  it("x at the last character deletes the last character", () => {
    const b = buf(docOf(p("abc")), 3);
    const r = buildSimpleEdit(initial(), b, "x", 5);
    expect(r.effects[0]).toMatchObject({ from: 3, to: 4, text: "c" });
  });

  it("x on an atom block hints unsupported", () => {
    const b = buf(docOf(p("a"), hr()), 1);
    const atomBuf = { ...b, cursor: b.lines[1].from };
    const r = buildSimpleEdit(initial(), atomBuf, "x", 1);
    expect(r.state.hint).toBe(VIM_HINTS.unsupportedBlock);
    expect(r.effects).toEqual([{ kind: "hint", message: VIM_HINTS.unsupportedBlock }]);
  });

  it("X deletes before the cursor and clamps at line start", () => {
    const b = buf(docOf(p("abc")), 3);
    const r = buildSimpleEdit(initial(), b, "X", 5);
    expect(r.effects[0]).toMatchObject({ from: 1, to: 3, text: "ab" });
  });

  it("X at line start is a noop", () => {
    const b = buf(docOf(p("abc")), 1);
    const r = buildSimpleEdit(initial(), b, "X", 1);
    expect(r.effects).toEqual([{ kind: "noop" }]);
  });

  it("r replaces count characters with the given char", () => {
    const b = buf(docOf(p("abcd")), 2);
    const r = buildSimpleEdit(initial(), b, "r", 2, "z");
    expect(r.effects).toEqual([
      {
        kind: "replaceRange",
        from: 2,
        to: 4,
        text: "zz",
        cursor: 2,
        count: 2,
      },
    ]);
    expect(r.state.lastChange).toEqual({ kind: "simple", key: "r", count: 2, char: "z" });
  });

  it("r without a char is a noop", () => {
    const b = buf(docOf(p("abcd")), 2);
    expect(buildSimpleEdit(initial(), b, "r", 1).effects).toEqual([{ kind: "noop" }]);
  });

  it("r on an atom hints", () => {
    const b = buf(docOf(p("a"), hr()), 1);
    const atomBuf = { ...b, cursor: b.lines[1].from };
    const r = buildSimpleEdit(initial(), atomBuf, "r", 1, "x");
    expect(r.state.hint).toBe(VIM_HINTS.unsupportedBlock);
  });

  it("~ swaps case across count characters", () => {
    const b = buf(docOf(p("aBc")), 1);
    const r = buildSimpleEdit(initial(), b, "~", 3);
    expect(r.effects[0]).toMatchObject({ kind: "replaceRange", text: "AbC" });
  });

  it("~ clamps at the end of line", () => {
    const b = buf(docOf(p("ab")), 2);
    const r = buildSimpleEdit(initial(), b, "~", 5);
    expect(r.effects[0]).toMatchObject({ from: 2, to: 3, text: "B" });
  });

  it("J joins the current line with the next", () => {
    const b = buf(docOf(p("one"), p("two"), p("three")), 1);
    const r = buildSimpleEdit(initial(), b, "J", 1);
    expect(r.effects).toEqual([
      { kind: "joinLines", lineIndex: 0, count: 2, separator: " " },
    ]);
    expect(r.state.lastChange).toEqual({ kind: "simple", key: "J", count: 2 });
  });

  it("J with count joins count lines", () => {
    const b = buf(docOf(p("one"), p("two"), p("three")), 1);
    const r = buildSimpleEdit(initial(), b, "J", 3);
    expect(r.effects[0]).toMatchObject({ lineIndex: 0, count: 3 });
  });

  it("J on the last line is a noop", () => {
    const b = buf(docOf(p("one"), p("two")), 1);
    const last = { ...b, cursor: b.lines[1].from };
    expect(buildSimpleEdit(initial(), last, "J", 1).effects).toEqual([{ kind: "noop" }]);
  });

  it("J refuses to cross code, table, atom or blockquote boundaries", () => {
    const code = buf(docOf(codeBlock("a\nb")), 1);
    expect(buildSimpleEdit(initial(), code, "J", 1).state.hint).toBe(
      VIM_HINTS.unsupportedBlock,
    );
    const tbl = buf(docOf(table([["a"]])), 1);
    expect(buildSimpleEdit(initial(), tbl, "J", 1).state.hint).toBe(
      VIM_HINTS.unsupportedBlock,
    );
    const atom = buf(docOf(p("a"), hr()), 1);
    expect(buildSimpleEdit(initial(), atom, "J", 1).state.hint).toBe(
      VIM_HINTS.unsupportedBlock,
    );
  });

  it("p and P paste register text with count and before flag", () => {
    const b = buf(docOf(p("hello")), 2);
    const s: VimState = { ...initial(), register: { text: "zz", linewise: false } };
    const after = buildSimpleEdit(s, b, "p", 2);
    expect(after.effects[0]).toEqual({
      kind: "paste",
      text: "zz",
      linewise: false,
      count: 2,
      before: false,
      lineIndex: 0,
      cursor: 2,
    });
    const before = buildSimpleEdit(s, b, "P", 1);
    expect(before.effects[0]).toMatchObject({ before: true });
  });

  it("p with an empty register hints", () => {
    const b = buf(docOf(p("hello")), 1);
    const r = buildSimpleEdit(initial(), b, "p", 1);
    expect(r.state.hint).toBe(VIM_HINTS.emptyRegister);
    expect(r.effects).toEqual([{ kind: "hint", message: VIM_HINTS.emptyRegister }]);
  });

  it("p on an atom block hints unsupported", () => {
    const b = buf(docOf(p("a"), hr()), 1);
    const atomBuf = { ...b, cursor: b.lines[1].from };
    const s: VimState = { ...initial(), register: { text: "x", linewise: false } };
    expect(buildSimpleEdit(s, atomBuf, "p", 1).state.hint).toBe(
      VIM_HINTS.unsupportedBlock,
    );
  });

  it(">> and << emit blockOp with kind hint by context", () => {
    const code = buf(docOf(codeBlock("a")), 1);
    expect(buildSimpleEdit(initial(), code, ">>", 1).effects[0]).toMatchObject({
      kind: "blockOp",
      op: ">",
      kindHint: "code",
    });
    const plain = buf(docOf(p("a")), 1);
    expect(buildSimpleEdit(initial(), plain, "<<", 1).effects[0]).toMatchObject({
      kind: "blockOp",
      op: "<",
      kindHint: "quote",
    });
  });

  it(">> on an atom or table hints unsupported", () => {
    const tbl = buf(docOf(table([["a"]])), 1);
    expect(buildSimpleEdit(initial(), tbl, ">>", 1).state.hint).toBe(
      VIM_HINTS.unsupportedBlock,
    );
    const atom = buf(docOf(hr()), 1);
    expect(buildSimpleEdit(initial(), atom, ">>", 1).state.hint).toBe(
      VIM_HINTS.unsupportedBlock,
    );
  });
});

describe("repeatLastChange", () => {
  it("no lastChange yields a noop", () => {
    const b = buf(docOf(p("abc")), 1);
    expect(repeatLastChange(initial(), b).effects).toEqual([{ kind: "noop" }]);
  });

  it("repeats a motion operator at the current cursor", () => {
    const b = buf(docOf(p("one two three")), 5);
    const s: VimState = {
      ...initial(),
      lastChange: {
        kind: "operator",
        op: "d",
        target: { type: "motion", motion: "w" },
        count: 1,
      },
    };
    const r = repeatLastChange(s, b);
    expect(r.effects[0]).toMatchObject({ kind: "deleteRange", from: 5, to: 9, text: "two " });
  });

  it("uses override count for operator repeat", () => {
    const b = buf(docOf(p("a b c d e")), 1);
    const s: VimState = {
      ...initial(),
      lastChange: {
        kind: "operator",
        op: "d",
        target: { type: "motion", motion: "w" },
        count: 1,
      },
    };
    const r = repeatLastChange(s, b, 2);
    expect(r.effects[0]).toMatchObject({ text: "a b " });
  });

  it("repeats a text object operator", () => {
    const b = buf(docOf(p("one two")), 5);
    const s: VimState = {
      ...initial(),
      lastChange: {
        kind: "operator",
        op: "d",
        target: { type: "textObject", spec: "iw" },
        count: 1,
      },
    };
    expect(repeatLastChange(s, b).effects[0]).toMatchObject({ text: "two" });
  });

  it("repeats a same-line operator (dd)", () => {
    const b = buf(docOf(p("one"), p("two")), 1);
    const s: VimState = {
      ...initial(),
      lastChange: {
        kind: "operator",
        op: "d",
        target: { type: "same-line" },
        count: 1,
      },
    };
    const r = repeatLastChange(s, b);
    expect(r.effects[0]).toMatchObject({ kind: "deleteRange", linewise: true, text: "one" });
  });

  it("repeats f-based operator using lastFind char", () => {
    const b = buf(docOf(p("abcabc")), 1);
    const s: VimState = {
      ...initial(),
      lastFind: { char: "c", kind: "f" },
      lastChange: {
        kind: "operator",
        op: "d",
        target: { type: "motion", motion: "f" },
        count: 1,
      },
    };
    expect(repeatLastChange(s, b).effects[0]).toMatchObject({ text: "abc" });
  });

  it("repeats c with recorded insertText as a replaceRange", () => {
    const b = buf(docOf(p("one two")), 5);
    const s: VimState = {
      ...initial(),
      lastChange: {
        kind: "operator",
        op: "c",
        target: { type: "textObject", spec: "iw" },
        count: 1,
        insertText: "X",
      },
    };
    const r = repeatLastChange(s, b);
    expect(r.effects).toEqual([
      {
        kind: "replaceRange",
        from: 5,
        to: 8,
        text: "X",
        cursor: 5,
        linewise: false,
      },
    ]);
    expect(r.state.mode).toBe("normal");
  });

  it("c repeat cursor lands on the last inserted character", () => {
    const b = buf(docOf(p("one two")), 5);
    const s: VimState = {
      ...initial(),
      lastChange: {
        kind: "operator",
        op: "c",
        target: { type: "textObject", spec: "iw" },
        count: 1,
        insertText: "hello",
      },
    };
    expect(repeatLastChange(s, b).effects[0]).toMatchObject({ cursor: 9 });
  });

  it("c repeat with empty text and empty target is a noop", () => {
    const b = buf(docOf(p("")), 1);
    const s: VimState = {
      ...initial(),
      lastChange: {
        kind: "operator",
        op: "c",
        target: { type: "textObject", spec: "iw" },
        count: 1,
        insertText: "",
      },
    };
    expect(repeatLastChange(s, b).effects).toEqual([{ kind: "noop" }]);
  });

  it("c repeat reports target message", () => {
    const b = buf(docOf(p("abc")), 1);
    const s: VimState = {
      ...initial(),
      lastChange: {
        kind: "operator",
        op: "c",
        target: { type: "textObject", spec: 'i"' },
        count: 1,
        insertText: "x",
      },
    };
    const r = repeatLastChange(s, b);
    expect(r.hint).toBe(VIM_HINTS.noTextObject);
  });

  it("repeats insert text with count and newlineSplit", () => {
    const b = buf(docOf(p("abc")), 2);
    const s: VimState = {
      ...initial(),
      lastChange: { kind: "insert", text: "a\nb", newlineSplit: true },
    };
    expect(repeatLastChange(s, b, 3).effects).toEqual([
      {
        kind: "repeatInsertText",
        text: "a\nb",
        count: 3,
        lineIndex: 0,
        newlineSplit: true,
      },
    ]);
  });

  it("repeats insert text once by default", () => {
    const b = buf(docOf(p("abc")), 1);
    const s: VimState = {
      ...initial(),
      lastChange: { kind: "insert", text: "z", newlineSplit: false },
    };
    expect(repeatLastChange(s, b).effects[0]).toMatchObject({ count: 1, text: "z" });
  });

  it("repeats simple edits with recorded count and override", () => {
    const b = buf(docOf(p("abcdef")), 1);
    const s: VimState = {
      ...initial(),
      lastChange: { kind: "simple", key: "x", count: 2 },
    };
    expect(repeatLastChange(s, b).effects[0]).toMatchObject({ text: "ab" });
    expect(repeatLastChange(s, b, 4).effects[0]).toMatchObject({ text: "abcd" });
  });

  it("repeats r with the stored char", () => {
    const b = buf(docOf(p("abc")), 1);
    const s: VimState = {
      ...initial(),
      lastChange: { kind: "simple", key: "r", count: 1, char: "Z" },
    };
    expect(repeatLastChange(s, b).effects[0]).toMatchObject({ text: "Z" });
  });

  it("repeats p using the register", () => {
    const b = buf(docOf(p("abc")), 1);
    const s: VimState = {
      ...initial(),
      register: { text: "Z", linewise: false },
      lastChange: { kind: "simple", key: "p", count: 1 },
    };
    expect(repeatLastChange(s, b).effects[0]).toMatchObject({ kind: "paste", text: "Z" });
  });

  it("repeats >> and << block operations", () => {
    const b = buf(docOf(p("abc")), 1);
    const s: VimState = {
      ...initial(),
      lastChange: { kind: "simple", key: ">>", count: 1 },
    };
    expect(repeatLastChange(s, b).effects[0]).toMatchObject({ kind: "blockOp", op: ">" });
  });

  it("dot in the reducer replays lastChange and clears counts", () => {
    const b = buf(docOf(p("abc")), 1);
    const s: VimState = {
      ...initial(),
      lastChange: { kind: "simple", key: "x", count: 1 },
    };
    const r = reduce(s, b, ".");
    expect(r.effects).toEqual([
      {
        kind: "deleteRange",
        from: 1,
        to: 2,
        linewise: false,
        text: "a",
        cursor: 1,
        count: 1,
      },
    ]);
    expect(r.state.count).toBe("");
    expect(r.state.mode).toBe("normal");
  });

  it("dot with no lastChange is a noop", () => {
    const b = buf(docOf(p("abc")), 1);
    expect(reduce(initial(), b, ".").effects).toEqual([{ kind: "noop" }]);
  });

  it("dot uses a leading count as override", () => {
    const b = buf(docOf(p("abc")), 1);
    const s: VimState = {
      ...initial(),
      lastChange: { kind: "simple", key: "x", count: 1 },
    };
    const r = feed(s, b, ["3", "."]);
    const del = r.effects.find((e) => e.kind === "deleteRange");
    expect(del).toMatchObject({ from: 1, to: 4, text: "abc" });
  });

  it("dot after dd records the same linewise change", () => {
    const b = buf(docOf(p("one"), p("two")), 1);
    const first = feed(initial(), b, ["d", "d"]);
    expect(first.state.lastChange).toEqual({
      kind: "operator",
      op: "d",
      target: { type: "same-line" },
      count: 1,
    });
    const second = reduce(first.state, first.buffer, ".");
    expect(second.effects[0]).toMatchObject({
      kind: "deleteRange",
      linewise: true,
      text: "two",
    });
  });
});
