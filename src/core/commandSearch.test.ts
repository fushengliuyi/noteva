import { describe, expect, it } from "vitest";
import { literalMatchScore, rankCommands } from "./commandSearch";
import { pinyinMatchScore } from "./pinyin";

const commands = [
  { id: "theme", title: "切换主题", keywords: ["theme", "palette"] },
  { id: "source", title: "切换源码视图", keywords: ["source", "yuanma", "ym"] },
  { id: "export", title: "导出 HTML", keywords: ["export", "html"] },
  { id: "pdf", title: "打印 PDF", keywords: ["print", "pdf"] },
];

describe("rankCommands", () => {
  it("matches English keywords and literal title substrings", () => {
    expect(rankCommands("theme", commands).map((c) => c.id)).toEqual(["theme"]);
    expect(rankCommands("pdf", commands).map((c) => c.id)).toEqual(["pdf"]);
  });

  it("matches pinyin initials and full pinyin through the scorer", () => {
    expect(rankCommands("qhzt", commands, pinyinMatchScore).map((c) => c.id)).toEqual([
      "theme",
    ]);
    expect(rankCommands("zhuti", commands, pinyinMatchScore).map((c) => c.id)).toEqual([
      "theme",
    ]);
    expect(rankCommands("yuanma", commands, pinyinMatchScore).map((c) => c.id)).toEqual([
      "source",
    ]);
    expect(rankCommands("daochu", commands, pinyinMatchScore).map((c) => c.id)).toEqual([
      "export",
    ]);
  });

  it("returns everything for an empty query and drops non-matches", () => {
    expect(rankCommands("", commands)).toHaveLength(4);
    expect(rankCommands("zzzz-no-match", commands, pinyinMatchScore)).toEqual([]);
  });

  it("keeps declaration order on ties", () => {
    const same = [
      { id: "a", title: "保存文件" },
      { id: "b", title: "保存全部" },
    ];
    expect(rankCommands("保存", same, literalMatchScore).map((c) => c.id)).toEqual([
      "a",
      "b",
    ]);
  });
});
