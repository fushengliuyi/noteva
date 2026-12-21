import { describe, expect, it } from "vitest";
import { formatNoteEmbed, matchNoteEmbedLine } from "./noteEmbed";

describe("matchNoteEmbedLine", () => {
  it("accepts a standalone embed with optional spaces and heading/alias", () => {
    expect(matchNoteEmbedLine("![[周报]]\n")).toMatchObject({
      target: "周报",
      label: null,
      heading: null,
      source: "![[周报]]",
    });
    expect(matchNoteEmbedLine("  ![[周报|摘要]]  \n")).toMatchObject({
      target: "周报",
      label: "摘要",
      source: "  ![[周报|摘要]]  ",
    });
    expect(matchNoteEmbedLine("![[周报#进展|摘要]]")).toMatchObject({
      target: "周报",
      label: "摘要",
      heading: "进展",
    });
  });

  it("rejects inline text, image embeds and malformed targets", () => {
    expect(matchNoteEmbedLine("前 ![[周报]]")).toBeNull();
    expect(matchNoteEmbedLine("![[周报]] 后")).toBeNull();
    expect(matchNoteEmbedLine("![[图片.png]]")).toBeNull();
    expect(matchNoteEmbedLine("![[图片.png|300]]")).toBeNull();
    expect(matchNoteEmbedLine("![[#只有标题]]")).toBeNull();
    expect(matchNoteEmbedLine("![[ ]]")).toBeNull();
  });

  it("rejects tab and 4+ space indented code", () => {
    expect(matchNoteEmbedLine("    ![[周报]]")).toBeNull();
    expect(matchNoteEmbedLine("\t![[周报]]")).toBeNull();
    expect(matchNoteEmbedLine("![[周报]]")).toMatchObject({
      source: "![[周报]]",
    });
    expect(matchNoteEmbedLine("   ![[周报]]")).toMatchObject({
      source: "   ![[周报]]",
    });
    expect(matchNoteEmbedLine("  ![[周报]]  ")).toMatchObject({
      source: "  ![[周报]]  ",
    });
  });

  it("formats an embed from a note title", () => {
    expect(formatNoteEmbed("周报")).toBe("![[周报]]");
  });
});
