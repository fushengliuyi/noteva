import { describe, expect, it } from "vitest";
import { pinyinMatchScore, pinyinOf, syllableOf } from "./pinyin";

describe("pinyin", () => {
  it("reads tone-less syllables from the checked-in table", () => {
    expect(syllableOf("会")).toBe("hui");
    expect(syllableOf("议")).toBe("yi");
    expect(syllableOf("a")).toBe("");
    expect(pinyinOf("会议纪要")).toBe("huiyijiyao");
  });

  it("drops whitespace so separated names match contiguous queries", () => {
    expect(pinyinOf("会议 纪要")).toBe("huiyijiyao");
  });

  it("normalises ü to v", () => {
    expect(syllableOf("旅")).toBe("lv");
    expect(pinyinMatchScore("lvxing", "旅行计划")).toBeGreaterThan(0);
  });

  it("matches initials, full pinyin, and mixtures", () => {
    expect(pinyinMatchScore("hyjy", "会议纪要")).toBeGreaterThan(0);
    expect(pinyinMatchScore("huiyijiyao", "会议纪要")).toBeGreaterThan(0);
    expect(pinyinMatchScore("hyjiyao", "会议纪要")).toBeGreaterThan(0);
    expect(pinyinMatchScore("会议jiyao", "会议纪要")).toBeGreaterThan(0);
    expect(pinyinMatchScore("会议纪要", "会议纪要")).toBe(100);
  });

  it("ranks literal matches above pinyin matches", () => {
    const literal = pinyinMatchScore("huiyi", "huiyi.md");
    const pinyin = pinyinMatchScore("huiyi", "会议.md");
    expect(literal).toBeGreaterThan(pinyin);
  });

  it("rejects unrelated queries and keeps ASCII fuzzy matching literal", () => {
    expect(pinyinMatchScore("xyz", "会议纪要")).toBe(0);
    expect(pinyinMatchScore("rdm", "README.md")).toBe(0);
    expect(pinyinMatchScore("readme", "README.md")).toBe(100);
  });
});
