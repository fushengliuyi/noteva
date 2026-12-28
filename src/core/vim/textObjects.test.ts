// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  findTextObject,
  isInnerSpec,
  isTextObjectSpec,
  textObjectKind,
  wordObject,
} from "./textObjects";
import {
  buf,
  codeBlock,
  docOf,
  p,
  schema,
  table,
  ul,
} from "./testHelpers";

describe("text object spec helpers", () => {
  it.each([
    ["iw", "word-inner", true],
    ["aw", "word-a", false],
    ['i"', "quote-double", true],
    ['a"', "quote-double", false],
    ["i'", "quote-single", true],
    ["a'", "quote-single", false],
    ["i(", "paren", true],
    ["a(", "paren", false],
    ["i[", "bracket", true],
    ["a[", "bracket", false],
    ["i{", "brace", true],
    ["a{", "brace", false],
    ["ip", "para-inner", true],
    ["ap", "para-a", false],
  ] as const)("resolves %s", (spec, kind, inner) => {
    expect(isTextObjectSpec(spec)).toBe(true);
    expect(textObjectKind(spec)).toBe(kind);
    expect(isInnerSpec(spec)).toBe(inner);
  });

  it.each(["q", "ii", "i]", "a<", "iP", "d", ""])(
    "rejects invalid spec %j",
    (spec) => {
      expect(isTextObjectSpec(spec)).toBe(false);
    },
  );
});

describe("word objects", () => {
  const buffer = buf(docOf(p("say hello world")), 1);
  const line = buffer.lines[0];
  const at = (offset: number) => line.from + offset;

  it("iw selects the word under the cursor", () => {
    const r = findTextObject(buffer, at(5), "iw")!;
    expect(r.from).toBe(at(4));
    expect(r.to).toBe(at(9));
    expect(r.text).toBe("hello");
    expect(r.linewise).toBe(false);
  });

  it("aw includes the trailing space", () => {
    const r = findTextObject(buffer, at(5), "aw")!;
    expect(r.from).toBe(at(4));
    expect(r.to).toBe(at(10));
    expect(r.text).toBe("hello ");
  });

  it("aw at the line end includes the leading space", () => {
    const r = findTextObject(buffer, at(12), "aw")!;
    expect(r.from).toBe(at(9));
    expect(r.to).toBe(at(15));
    expect(r.text).toBe(" world");
  });

  it("iw on whitespace selects the whitespace run", () => {
    const r = findTextObject(buffer, at(3), "iw")!;
    expect(r.from).toBe(at(3));
    expect(r.to).toBe(at(4));
    expect(r.text).toBe(" ");
  });

  it("aw on whitespace selects the whitespace run", () => {
    const r = findTextObject(buffer, at(3), "aw")!;
    expect(r.from).toBe(at(3));
    expect(r.to).toBe(at(4));
  });

  it("iw treats punctuation as its own class", () => {
    const punct = buf(docOf(p("foo.bar")), 1);
    const l = punct.lines[0];
    expect(findTextObject(punct, l.from + 3, "iw")!.text).toBe(".");
    expect(findTextObject(punct, l.from + 4, "iw")!.text).toBe("bar");
  });

  it("iw handles Chinese words as word characters", () => {
    const cn = buf(docOf(p("你好 世界 abc")), 1);
    const l = cn.lines[0];
    expect(findTextObject(cn, l.from, "iw")!.text).toBe("你好");
    expect(findTextObject(cn, l.from + 3, "iw")!.text).toBe("世界");
    expect(findTextObject(cn, l.from + 6, "iw")!.text).toBe("abc");
  });

  it("iw on an empty paragraph returns null range", () => {
    const empty = buf(docOf(p("")), 1);
    const r = findTextObject(empty, 1, "iw")!;
    expect(r.from).toBe(1);
    expect(r.to).toBe(1);
    expect(r.text).toBe("");
  });

  it("wordObject direct helper covers outer variants", () => {
    expect(wordObject(line, at(0), false)).toEqual({
      from: at(0),
      to: at(3),
    });
    expect(wordObject(line, at(0), true)).toEqual({
      from: at(0),
      to: at(4),
    });
  });

  it("word object on a single-character line works", () => {
    const one = buf(docOf(p("x")), 1);
    const l = one.lines[0];
    expect(findTextObject(one, l.from, "iw")!.text).toBe("x");
    expect(findTextObject(one, l.from, "aw")!.text).toBe("x");
  });

  it("word object on punctuation run picks the whole run", () => {
    const sym = buf(docOf(p("a -- b")), 1);
    const l = sym.lines[0];
    expect(findTextObject(sym, l.from + 2, "iw")!.text).toBe("--");
    expect(findTextObject(sym, l.from + 2, "aw")!.text).toBe("-- ");
  });
});

describe("quote objects", () => {
  const buffer = buf(docOf(p('a "hello" b')), 1);
  const line = buffer.lines[0];
  const at = (offset: number) => line.from + offset;

  it("i\" selects the inner text", () => {
    const r = findTextObject(buffer, at(3), 'i"')!;
    expect(r.from).toBe(at(3));
    expect(r.to).toBe(at(8));
    expect(r.text).toBe("hello");
  });

  it("a\" includes the quotes", () => {
    const r = findTextObject(buffer, at(3), 'a"')!;
    expect(r.from).toBe(at(2));
    expect(r.to).toBe(at(9));
    expect(r.text).toBe('"hello"');
  });

  it("quote object from the opening quote position works", () => {
    expect(findTextObject(buffer, at(2), 'i"')!.text).toBe("hello");
  });

  it("quote object from just before the quote works", () => {
    const r = findTextObject(buffer, at(1), 'i"')!;
    expect(r.text).toBe("hello");
  });

  it("chooses the pair containing the cursor in multi-quote lines", () => {
    const multi = buf(docOf(p('x "one" and "two" y')), 1);
    const l = multi.lines[0];
    expect(findTextObject(multi, l.from + 12, 'i"')!.text).toBe("two");
    expect(findTextObject(multi, l.from + 4, 'i"')!.text).toBe("one");
    expect(findTextObject(multi, l.from + 5, 'a"')!.text).toBe('"one"');
  });

  it("supports single quotes", () => {
    const single = buf(docOf(p("it 'is' fine")), 1);
    const l = single.lines[0];
    expect(findTextObject(single, l.from + 5, "i'")!.text).toBe("is");
    expect(findTextObject(single, l.from + 3, "a'")!.text).toBe("'is'");
  });

  it("returns null without a matching quote pair", () => {
    const lone = buf(docOf(p('only "one quote')), 1);
    expect(findTextObject(lone, lone.lines[0].from + 6, 'i"')).toBeNull();
    const none = buf(docOf(p("no quotes here")), 1);
    expect(findTextObject(none, none.lines[0].from, 'i"')).toBeNull();
    expect(findTextObject(none, none.lines[0].from, "i'")).toBeNull();
  });

  it("works when the cursor is on the closing quote", () => {
    const after = buf(docOf(p('a "hi" tail')), 1);
    const l = after.lines[0];
    expect(findTextObject(after, l.from + 5, 'i"')!.text).toBe("hi");
    expect(findTextObject(after, l.from + 7, 'i"')).toBeNull();
  });

  it("empty quote pair yields empty range", () => {
    const empty = buf(docOf(p('""')), 1);
    const l = empty.lines[0];
    expect(findTextObject(empty, l.from, 'i"')!.text).toBe("");
    expect(findTextObject(empty, l.from, 'a"')!.text).toBe('""');
  });
});

describe("bracket objects", () => {
  const buffer = buf(docOf(p("foo(bar, baz) end")), 1);
  const line = buffer.lines[0];
  const at = (offset: number) => line.from + offset;

  it("i( selects inside parens", () => {
    const r = findTextObject(buffer, at(5), "i(")!;
    expect(r.from).toBe(at(4));
    expect(r.to).toBe(at(12));
    expect(r.text).toBe("bar, baz");
  });

  it("a( includes parens", () => {
    const r = findTextObject(buffer, at(5), "a(")!;
    expect(r.from).toBe(at(3));
    expect(r.to).toBe(at(13));
    expect(r.text).toBe("(bar, baz)");
  });

  it("works from the opening paren", () => {
    expect(findTextObject(buffer, at(3), "i(")!.text).toBe("bar, baz");
  });

  it("works from the closing paren", () => {
    expect(findTextObject(buffer, at(12), "i(")!.text).toBe("bar, baz");
  });

  it("selects the nearest enclosing nested pair", () => {
    const nested = buf(docOf(p("f(g(h(i))j)k)")), 1);
    const l = nested.lines[0];
    expect(findTextObject(nested, l.from + 5, "i(")!.text).toBe("i");
    expect(findTextObject(nested, l.from + 7, "i(")!.text).toBe("i");
    expect(findTextObject(nested, l.from + 8, "i(")!.text).toBe("h(i)");
    expect(findTextObject(nested, l.from + 2, "i(")!.text).toBe("g(h(i))j");
    expect(findTextObject(nested, l.from + 2, "a(")!.text).toBe("(g(h(i))j)");
  });

  it("supports square brackets with nesting", () => {
    const sq = buf(docOf(p("a[b[c]d]e")), 1);
    const l = sq.lines[0];
    expect(findTextObject(sq, l.from + 3, "i[")!.text).toBe("c");
    expect(findTextObject(sq, l.from + 1, "i[")!.text).toBe("b[c]d");
    expect(findTextObject(sq, l.from + 1, "a[")!.text).toBe("[b[c]d]");
  });

  it("supports braces", () => {
    const br = buf(docOf(p("x{y{z}w}v")), 1);
    const l = br.lines[0];
    expect(findTextObject(br, l.from + 3, "i{")!.text).toBe("z");
    expect(findTextObject(br, l.from, "i{")!.text).toBe("y{z}w");
    expect(findTextObject(br, l.from, "a{")!.text).toBe("{y{z}w}");
  });

  it("finds a pair to the right when cursor is before the opening bracket", () => {
    const ahead = buf(docOf(p("foo (bar)")), 1);
    const l = ahead.lines[0];
    expect(findTextObject(ahead, l.from, "i(")!.text).toBe("bar");
  });

  it("uses full-width fallbacks for CJK brackets", () => {
    const cn = buf(docOf(p("测试（括号）结束")), 1);
    const l = cn.lines[0];
    expect(findTextObject(cn, l.from + 4, "i(")!.text).toBe("括号");
    expect(findTextObject(cn, l.from + 4, "a(")!.text).toBe("（括号）");
    const sq = buf(docOf(p("测试【括号】结束")), 1);
    expect(findTextObject(sq, sq.lines[0].from + 4, "i[")!.text).toBe("括号");
    const br = buf(docOf(p("测试｛括号｝结束")), 1);
    expect(findTextObject(br, br.lines[0].from + 4, "i{")!.text).toBe("括号");
  });

  it("returns null for unclosed or missing brackets", () => {
    const bad = buf(docOf(p("foo(bar")), 1);
    expect(findTextObject(bad, bad.lines[0].from + 5, "i(")).toBeNull();
    const none = buf(docOf(p("foo bar")), 1);
    expect(findTextObject(none, none.lines[0].from, "i(")).toBeNull();
    expect(findTextObject(none, none.lines[0].from, "i[")).toBeNull();
    expect(findTextObject(none, none.lines[0].from, "i{")).toBeNull();
  });

  it("empty bracket pair yields an empty inner range", () => {
    const empty = buf(docOf(p("f()")), 1);
    const l = empty.lines[0];
    const inner = findTextObject(empty, l.from + 2, "i(")!;
    expect(inner.from).toBe(inner.to);
    expect(inner.text).toBe("");
    expect(findTextObject(empty, l.from + 2, "a(")!.text).toBe("()");
  });

  it("brackets do not cross lines", () => {
    const multi = buf(docOf(p("foo(bar"), p("baz)")), 1);
    expect(findTextObject(multi, multi.lines[0].from + 5, "i(")).toBeNull();
  });
});

describe("paragraph objects", () => {
  const buffer = buf(docOf(p("alpha beta"), p("gamma delta")), 1);
  const l0 = buffer.lines[0];

  it("ip selects the current textblock content", () => {
    const r = findTextObject(buffer, l0.from + 2, "ip")!;
    expect(r.from).toBe(l0.from);
    expect(r.to).toBe(l0.to);
    expect(r.text).toBe("alpha beta");
    expect(r.linewise).toBe(false);
  });

  it("ap without an adjacent empty paragraph equals ip", () => {
    const r = findTextObject(buffer, l0.from + 2, "ap")!;
    expect(r.from).toBe(l0.from);
    expect(r.to).toBe(l0.to);
    expect(r.linewise).toBe(false);
  });

  it("ap includes a following empty textblock as linewise", () => {
    const pdoc = docOf(p("alpha"), p(""), p("tail"));
    const pb = buf(pdoc, 1);
    const first = pb.lines[0];
    const r = findTextObject(pb, first.from + 1, "ap")!;
    expect(r.from).toBe(first.textblockFrom);
    expect(r.to).toBe(pb.lines[1].textblockTo);
    expect(r.linewise).toBe(true);
    expect(r.text).toBe("alpha\n");
  });

  it("ap does not include an earlier empty paragraph", () => {
    const pdoc = docOf(p(""), p("alpha"));
    const pb = buf(pdoc, 1);
    const last = pb.lines[1];
    const r = findTextObject(pb, last.from + 1, "ap")!;
    expect(r.from).toBe(last.from);
    expect(r.to).toBe(last.to);
    expect(r.linewise).toBe(false);
  });

  it("ip is available inside list items", () => {
    const ldoc = docOf(ul(p("item one"), p("item two")));
    const lb = buf(ldoc, 1);
    const r = findTextObject(lb, lb.lines[0].from + 1, "ip")!;
    expect(r.text).toBe("item one");
    expect(r.to).toBe(lb.lines[0].to);
  });

  it("ap inside a list item with nested child does not include the child as empty line", () => {
    const pdoc = docOf(ul(p("item"), p("")));
    const pb = buf(pdoc, 1);
    const r = findTextObject(pb, pb.lines[0].from, "ap")!;
    expect(r.linewise).toBe(true);
    expect(r.to).toBe(pb.lines[1].textblockTo);
  });

  it("ip works in code lines", () => {
    const cb = buf(docOf(codeBlock("line one\nline two")), 1);
    const r = findTextObject(cb, cb.lines[0].from + 2, "ip")!;
    expect(r.text).toBe("line one");
  });

  it("paragraph objects return null in table cells", () => {
    const tb = buf(docOf(table([["cell one", "cell two"]])), 1);
    expect(findTextObject(tb, tb.lines[0].from, "ip")).toBeNull();
    expect(findTextObject(tb, tb.lines[0].from, "ap")).toBeNull();
  });

  it("atom lines return null for every text object", () => {
    const empty = buf(docOf(p("")), 1);
    const synthetic = {
      ...empty,
      lines: [
        {
          ...empty.lines[0],
          kind: "atom" as const,
          nodeType: "horizontalRule",
          text: "\uFFFC",
        },
      ],
    };
    expect(findTextObject(synthetic, 1, "iw")).toBeNull();
    expect(findTextObject(synthetic, 1, "ip")).toBeNull();
    expect(findTextObject(synthetic, 1, 'i"')).toBeNull();
  });

  it("paragraph object on a single empty paragraph returns empty range", () => {
    const empty = buf(docOf(p("")), 1);
    const r = findTextObject(empty, 1, "ip")!;
    expect(r.from).toBe(1);
    expect(r.to).toBe(1);
    expect(r.text).toBe("");
  });

  it("ap on last paragraph just returns its content", () => {
    const last = buffer.lines[1];
    const r = findTextObject(buffer, last.from + 1, "ap")!;
    expect(r.from).toBe(last.from);
    expect(r.to).toBe(last.to);
    expect(r.linewise).toBe(false);
  });

  it("text object lineIndex reflects the resolved line", () => {
    const r = findTextObject(buffer, buffer.lines[1].from + 1, "iw")!;
    expect(r.lineIndex).toBe(1);
  });

  it("schema sanity: table helper builds two rows", () => {
    expect(schema.nodes.table.create).toBeTruthy();
    const tb = buf(docOf(table([["a", "b"], ["c", "d"]])), 1);
    expect(tb.lines).toHaveLength(4);
  });
});
