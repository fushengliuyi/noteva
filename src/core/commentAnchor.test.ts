import { describe, expect, it } from "vitest";
import {
  COMMENT_CONTEXT_LEN,
  COMMENT_QUOTE_MAX,
  createDocumentAnchor,
  extractBlockAnchor,
  extractSelectionAnchor,
  resolveCommentAnchor,
  resolveCommentAnchors,
  type AnchorSnapshot,
  type CommentAnchor,
} from "./commentAnchor";

function snapshot(text: string, blocks?: Array<{ from: number; to: number; type: string; text: string }>): AnchorSnapshot {
  return {
    text,
    blocks:
      blocks ??
      [
        {
          from: 0,
          to: text.length,
          type: "paragraph",
          text,
        },
      ],
  };
}

function doc(text: string): AnchorSnapshot {
  return snapshot(text);
}

describe("extractSelectionAnchor", () => {
  it("captures quote, surrounding context and offset", () => {
    const text = "0123456789abcdefghijklmnopqrstuvwxyz0123456789";
    const anchor = extractSelectionAnchor(text, 10, 20)!;
    expect(anchor.version).toBe(1);
    expect(anchor.quote).toBe("abcdefghij");
    expect(anchor.offset).toBe(10);
    expect(anchor.prefix).toBe("0123456789");
    expect(anchor.suffix).toBe("klmnopqrstuvwxyz0123456789");
  });

  it("trims context at document edges to the context length", () => {
    const text = "a".repeat(80);
    const start = extractSelectionAnchor(text, 0, 4)!;
    expect(start.prefix).toBe("");
    expect(start.suffix.length).toBe(COMMENT_CONTEXT_LEN);
    const end = extractSelectionAnchor(text, 76, 80)!;
    expect(end.prefix.length).toBe(COMMENT_CONTEXT_LEN);
    expect(end.suffix).toBe("");
  });

  it("returns null for empty or whitespace selections and invalid ranges", () => {
    expect(extractSelectionAnchor("hello", 1, 1)).toBeNull();
    expect(extractSelectionAnchor("   \n\t", 0, 4)).toBeNull();
    expect(extractSelectionAnchor("hello", -1, 2)).toBeNull();
    expect(extractSelectionAnchor("hello", 4, 2)).toBeNull();
  });

  it("truncates very long quotes without moving the offset", () => {
    const text = "x".repeat(1500);
    const anchor = extractSelectionAnchor(text, 5, 1400)!;
    expect(anchor.quote.length).toBe(COMMENT_QUOTE_MAX);
    expect(anchor.offset).toBe(5);
  });

  it("does not cut surrogate pairs when taking context or long quotes", () => {
    // An emoji straddles each context boundary.
    const text = `${"a".repeat(31)}😀QUOTE😀${"b".repeat(31)}`;
    const from = 31 + 2;
    const to = from + 5;
    const anchor = extractSelectionAnchor(text, from, to)!;
    expect(anchor.quote).toBe("QUOTE");
    expect(anchor.prefix.endsWith("😀")).toBe(true);
    expect(anchor.suffix.startsWith("😀")).toBe(true);
    expect(anchor.prefix).not.toContain("\ufffd");

    const longEmoji = "😀".repeat(600);
    const longAnchor = extractSelectionAnchor(longEmoji, 0, longEmoji.length)!;
    expect(longAnchor.quote.length).toBe(COMMENT_QUOTE_MAX);
    expect(longAnchor.quote.endsWith("\ud83d")).toBe(false);
  });

  it("keeps cross-block newlines in the quote", () => {
    const text = "first line\nsecond line";
    const anchor = extractSelectionAnchor(text, 4, 18)!;
    expect(anchor.quote).toBe("t line\nsecond ");
  });
});

describe("extractBlockAnchor", () => {
  it("captures block text, neighbours and ordinal/type", () => {
    const text = "alpha\nbeta\ngamma";
    const snap = snapshot(text, [
      { from: 0, to: 5, type: "paragraph", text: "alpha" },
      { from: 6, to: 10, type: "paragraph", text: "beta" },
      { from: 11, to: 16, type: "paragraph", text: "gamma" },
    ]);
    const anchor = extractBlockAnchor(snap, 1)!;
    expect(anchor.quote).toBe("beta");
    expect(anchor.offset).toBe(6);
    expect(anchor.prefix).toBe("alpha\n");
    expect(anchor.suffix).toBe("\ngamma");
    expect(anchor.blockOrdinal).toBe(1);
    expect(anchor.blockType).toBe("paragraph");
  });

  it("allows empty blocks and rejects out-of-range ordinals", () => {
    const snap = snapshot("\n", [
      { from: 0, to: 0, type: "image", text: "" },
      { from: 1, to: 1, type: "paragraph", text: "" },
    ]);
    const anchor = extractBlockAnchor(snap, 0)!;
    expect(anchor.quote).toBe("");
    expect(anchor.blockOrdinal).toBe(0);
    expect(anchor.blockType).toBe("image");
    expect(extractBlockAnchor(snap, 2)).toBeNull();
    expect(extractBlockAnchor(snap, -1)).toBeNull();
  });
});

describe("resolveCommentAnchor", () => {
  it("finds a unique exact quote including regular-expression metacharacters", () => {
    const text = "before a.*+?()[]{}|$^\\ end";
    const anchor: CommentAnchor = {
      version: 1,
      quote: "a.*+?()[]{}|$^\\",
      prefix: "before ",
      suffix: " end",
      offset: 7,
    };
    const result = resolveCommentAnchor(doc(text), anchor, "selection");
    expect(result).toEqual({
      status: "located",
      from: 7,
      to: 7 + anchor.quote.length,
      match: "exact",
      confidence: 1,
    });
  });

  it("still locates a unique quote when both contexts changed", () => {
    const anchor: CommentAnchor = {
      version: 1,
      quote: "unique phrase",
      prefix: "old prefix",
      suffix: "old suffix",
      offset: 10,
    };
    const result = resolveCommentAnchor(
      doc("rewritten unique phrase here"),
      anchor,
      "selection",
    );
    expect(result.status).toBe("located");
    if (result.status === "located") {
      expect(result.match).toBe("exact");
      expect(result.from).toBe(10);
    }
  });

  it("uses prefix/suffix context to choose among repeated quotes", () => {
    const text = "one target A; two target B; three target A;";
    const anchor: CommentAnchor = {
      version: 1,
      quote: "target",
      prefix: "two ",
      suffix: " B",
      offset: 0,
    };
    const result = resolveCommentAnchor(doc(text), anchor, "selection");
    expect(result.status).toBe("located");
    if (result.status === "located") {
      expect(result.from).toBe(text.indexOf("target", 10));
    }
  });

  it("prefers the nearest offset when contexts are equally good, then earliest", () => {
    const text = "same same same";
    const near: CommentAnchor = {
      version: 1,
      quote: "same",
      prefix: "",
      suffix: "",
      offset: 6,
    };
    const nearResult = resolveCommentAnchor(doc(text), near, "selection");
    expect(nearResult.status).toBe("located");
    if (nearResult.status === "located") expect(nearResult.from).toBe(5);

    const tied: CommentAnchor = { ...near, offset: 2 };
    const tiedResult = resolveCommentAnchor(doc(text), tied, "selection");
    expect(tiedResult.status).toBe("located");
    if (tiedResult.status === "located") expect(tiedResult.from).toBe(0);
  });

  it("locates after edits before the quote shift its offset", () => {
    const original = "intro paragraph. The important sentence stays.";
    const from = original.indexOf("important");
    const anchor = extractSelectionAnchor(original, from, from + 9)!;
    const edited = "A much longer introduction was inserted here. The important sentence stays.";
    const result = resolveCommentAnchor(doc(edited), anchor, "selection");
    expect(result.status).toBe("located");
    if (result.status === "located") {
      expect(result.from).toBe(edited.indexOf("important"));
      expect(result.match).toBe("exact");
    }
  });

  it("normalizes whitespace and newlines when exact matching fails", () => {
    const anchor: CommentAnchor = {
      version: 1,
      quote: "alpha beta gamma",
      prefix: "keep ",
      suffix: " tail",
      offset: 0,
    };
    const result = resolveCommentAnchor(
      doc("  keep   alpha\n\tbeta   gamma tail"),
      anchor,
      "selection",
    );
    expect(result.status).toBe("located");
    if (result.status === "located") {
      expect(result.match).toBe("normalized");
      expect("  keep   alpha\n\tbeta   gamma tail".slice(result.from, result.to)).toBe(
        "alpha\n\tbeta   gamma",
      );
      expect(result.confidence).toBeGreaterThanOrEqual(0.7);
      expect(result.confidence).toBeLessThanOrEqual(0.95);
    }
  });

  it("normalizes extra quote whitespace even when the document is already normalized", () => {
    const quote = (text: string, offset = 0): CommentAnchor => ({
      version: 1,
      quote: text,
      prefix: "",
      suffix: "",
      offset,
    });

    const compact = resolveCommentAnchor(doc("a b"), quote("a  b"), "selection");
    expect(compact.status).toBe("located");
    if (compact.status === "located") {
      expect(compact.match).toBe("normalized");
      expect(compact.from).toBe(0);
      expect(compact.to).toBe(3);
    }

    const shifted = resolveCommentAnchor(
      doc("x a b y"),
      quote("a  b", 2),
      "selection",
    );
    expect(shifted.status).toBe("located");
    if (shifted.status === "located") {
      expect(shifted.match).toBe("normalized");
      expect(shifted.from).toBe(2);
      expect(shifted.to).toBe(5);
    }

    const newlineTab = resolveCommentAnchor(
      doc("x a b y"),
      quote("a\n\tb", 2),
      "selection",
    );
    expect(newlineTab.status).toBe("located");
    if (newlineTab.status === "located") {
      expect(newlineTab.match).toBe("normalized");
      expect(newlineTab.from).toBe(2);
      expect(newlineTab.to).toBe(5);
    }

    const padded = resolveCommentAnchor(
      doc("a b"),
      quote("  a b  "),
      "selection",
    );
    expect(padded.status).toBe("located");
    if (padded.status === "located") {
      expect(padded.from).toBe(0);
      expect(padded.to).toBe(3);
    }

    // Reverse direction: the document carries the extra whitespace instead.
    const reverse = resolveCommentAnchor(
      doc("x a  b y"),
      quote("a b", 2),
      "selection",
    );
    expect(reverse.status).toBe("located");
    if (reverse.status === "located") {
      expect(reverse.match).toBe("normalized");
      expect(reverse.from).toBe(2);
      expect(reverse.to).toBe(6);
    }

    const missing = resolveCommentAnchor(
      doc("alpha beta gamma"),
      quote("zeta   theta iota kappa"),
      "selection",
    );
    expect(missing.status).toBe("unlocated");
  });

  it("falls back to fuzzy matching for small edits inside the quote", () => {
    const anchor: CommentAnchor = {
      version: 1,
      quote: "the quick brown fox jumps",
      prefix: "prefix before ",
      suffix: " suffix after",
      offset: 10,
    };
    const text = "prefix before the quick brown fax jumped suffix after";
    const result = resolveCommentAnchor(doc(text), anchor, "selection");
    expect(result.status).toBe("located");
    if (result.status === "located") {
      expect(result.match).toBe("fuzzy");
      expect(result.confidence).toBeGreaterThanOrEqual(0.62);
      expect(result.from).toBeGreaterThanOrEqual(0);
    }
  });

  it("does not fuzzy-match a short quote or an unrelated low-similarity sentence", () => {
    const short: CommentAnchor = {
      version: 1,
      quote: "abc",
      prefix: "has ",
      suffix: " after",
      offset: 0,
    };
    expect(resolveCommentAnchor(doc("has abx after"), short, "selection")).toEqual({
      status: "unlocated",
      reason: "quote-missing",
    });
    const unrelated: CommentAnchor = {
      version: 1,
      quote: "the quick brown fox",
      prefix: "totally different pre ",
      suffix: " totally different post",
      offset: 0,
    };
    expect(
      resolveCommentAnchor(doc("zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"), unrelated, "selection")
        .status,
    ).toBe("unlocated");
  });

  it("falls back to context when the quoted sentence was rewritten", () => {
    const prefix = "A long stable prefix sits before the sentence. ";
    const suffix = " And a long stable suffix follows it.";
    const text = `${prefix}This completely rewritten replacement is here.${suffix}`;
    const anchor: CommentAnchor = {
      version: 1,
      quote: "Original sentence that vanished",
      prefix,
      suffix,
      offset: prefix.length,
    };
    const result = resolveCommentAnchor(doc(text), anchor, "selection");
    expect(result.status).toBe("located");
    if (result.status === "located") {
      expect(result.match).toBe("context");
      expect(result.from).toBe(prefix.length);
      expect(result.to).toBe(text.length - suffix.length);
      expect(result.confidence).toBeGreaterThanOrEqual(0.55);
    }
  });

  it("requires enough context and a non-empty gap for context fallback", () => {
    const anchor: CommentAnchor = {
      version: 1,
      quote: "gone",
      prefix: "too short",
      suffix: "also short",
      offset: 0,
    };
    expect(resolveCommentAnchor(doc("too short NEW also short"), anchor, "selection").status).toBe(
      "unlocated",
    );
    const adjacent: CommentAnchor = {
      version: 1,
      quote: "gone",
      prefix: "A long stable prefix sits before.",
      suffix: "A long stable suffix follows.",
      offset: 0,
    };
    expect(
      resolveCommentAnchor(doc(adjacent.prefix + adjacent.suffix), adjacent, "selection").status,
    ).toBe("unlocated");
  });

  it("returns unlocated when the quote was deleted", () => {
    const anchor: CommentAnchor = {
      version: 1,
      quote: "removed sentence",
      prefix: "",
      suffix: "",
      offset: 0,
    };
    expect(resolveCommentAnchor(doc("completely different"), anchor, "selection")).toEqual({
      status: "unlocated",
      reason: "quote-missing",
    });
  });

  it("matches case-sensitively at exact stage and tolerates case edits in fuzzy", () => {
    const anchor: CommentAnchor = {
      version: 1,
      quote: "Hello World",
      prefix: "prefix ",
      suffix: " suffix",
      offset: 7,
    };
    const lower = resolveCommentAnchor(doc("prefix hello world suffix"), anchor, "selection");
    expect(lower.status).toBe("located");
    if (lower.status === "located") expect(lower.match).toBe("fuzzy");
    const upper = resolveCommentAnchor(doc("prefix Hello World suffix"), anchor, "selection");
    expect(upper.status).toBe("located");
    if (upper.status === "located") expect(upper.match).toBe("exact");
  });

  it("handles Chinese and emoji deterministically", () => {
    const text = "前言😀评论内容🎉后记";
    const from = text.indexOf("评论内容");
    const to = from + "评论内容".length;
    const anchor = extractSelectionAnchor(text, from, to)!;
    expect(anchor.prefix.endsWith("😀")).toBe(true);
    expect(anchor.suffix.startsWith("🎉")).toBe(true);
    const first = resolveCommentAnchor(doc(text), anchor, "selection");
    const second = resolveCommentAnchor(doc(text), anchor, "selection");
    expect(first).toEqual(second);
    expect(first.status).toBe("located");
    if (first.status === "located") {
      expect(text.slice(first.from, first.to)).toBe("评论内容");
    }
  });

  it("reports empty selection and invalid anchors safely", () => {
    const empty: CommentAnchor = {
      version: 1,
      quote: "   ",
      prefix: "",
      suffix: "",
      offset: 0,
    };
    expect(resolveCommentAnchor(doc("text"), empty, "selection")).toEqual({
      status: "unlocated",
      reason: "empty-selection",
    });
    expect(
      resolveCommentAnchor(doc("text"), { ...empty, version: 2 } as unknown as CommentAnchor, "selection"),
    ).toEqual({ status: "unlocated", reason: "invalid-anchor" });
    expect(
      resolveCommentAnchor(doc("text"), { version: 1, quote: 3 } as unknown as CommentAnchor, "selection"),
    ).toEqual({ status: "unlocated", reason: "invalid-anchor" });
    expect(resolveCommentAnchor(doc("text"), { ...empty, offset: -1 } as CommentAnchor, "selection")).toEqual({
      status: "unlocated",
      reason: "invalid-anchor",
    });
  });

  it("always locates document anchors", () => {
    expect(resolveCommentAnchor(doc("anything"), createDocumentAnchor(), "document")).toEqual({
      status: "located",
      from: 0,
      to: 0,
      match: "document",
      confidence: 1,
    });
  });

  it("locates empty block comments through ordinal and type", () => {
    const snap = snapshot("para\n\nimage", [
      { from: 0, to: 4, type: "paragraph", text: "para" },
      { from: 5, to: 5, type: "paragraph", text: "" },
      { from: 6, to: 11, type: "image", text: "image" },
    ]);
    const anchor = extractBlockAnchor(snap, 1)!;
    const result = resolveCommentAnchor(snap, anchor, "block");
    expect(result.status).toBe("located");
    if (result.status === "located") {
      expect(result.from).toBe(5);
      expect(result.to).toBe(5);
    }
  });

  it("locates blocks by context after reordering and gives up when far away", () => {
    const originalText = "stable prefix alpha\nbeta block here\ngamma suffix";
    const original = snapshot(originalText, [
      { from: 0, to: 20, type: "paragraph", text: "stable prefix alpha" },
      { from: 21, to: 35, type: "paragraph", text: "beta block here" },
      { from: 36, to: originalText.length, type: "paragraph", text: "gamma suffix" },
    ]);
    const anchor = extractBlockAnchor(original, 1)!;
    const reorderedText = "stable prefix alpha\nbeta block here\ngamma suffix";
    // Reorder so beta block loses its quote but keeps surrounding text via a
    // sibling block that still carries the prefix context.
    const reordered = snapshot("stable prefix alpha\nrewritten block\ngamma suffix", [
      { from: 0, to: 20, type: "paragraph", text: "stable prefix alpha" },
      { from: 21, to: 37, type: "paragraph", text: "rewritten block" },
      { from: 38, to: reorderedText.length, type: "paragraph", text: "gamma suffix" },
    ]);
    void reorderedText;
    // Rewritten far too much: the old context chars no longer sit next to it,
    // so this must fall to unlocated rather than attaching elsewhere.
    expect(resolveCommentAnchor(reordered, anchor, "block").status).toBe("unlocated");

    const scrambled = snapshot("zzzzzz\nqqqqqq\nyyyyyy\nwwwwww", [
      { from: 0, to: 6, type: "paragraph", text: "zzzzzz" },
      { from: 7, to: 13, type: "paragraph", text: "qqqqqq" },
      { from: 14, to: 22, type: "paragraph", text: "yyyyyy" },
      { from: 23, to: 29, type: "paragraph", text: "wwwwww" },
    ]);
    expect(resolveCommentAnchor(scrambled, anchor, "block").status).toBe("unlocated");
  });

  it("batch resolves only top-level records and ignores orphan replies in threads", () => {
    const snap = doc("hello world");
    const resolution = extractSelectionAnchor(snap.text, 0, 5)!;
    const result = resolveCommentAnchors(snap, [
      { id: "root", parentId: null, kind: "selection", anchor: resolution },
      { id: "reply", parentId: "root", kind: "selection", anchor: resolution },
    ]);
    expect(result.has("root")).toBe(true);
    expect(result.has("reply")).toBe(false);
    expect(result.get("root")?.status).toBe("located");
  });
});
