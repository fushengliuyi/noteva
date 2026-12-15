import { describe, expect, it } from "vitest";
import { slashMatchScore } from "./slashMatch";
import * as pinyin from "./pinyin";

const COMMANDS: Array<[id: string, label: string, keywords: string]> = [
  ["h1", "一级标题", "h1 heading title 标题 一级"],
  ["h2", "二级标题", "h2 heading title 标题 二级"],
  ["h3", "三级标题", "h3 heading title 标题 三级"],
  ["table", "可视化表格", "table grid sheet 表格 行列"],
  ["bullet", "无序列表", "ul bullet list 列表 无序"],
  ["ordered", "有序列表", "ol ordered number list 有序 编号"],
  ["todo", "待办清单", "todo task check 待办 清单"],
  ["quote", "引用块", "quote blockquote 引用"],
  ["callout-info", "提示块", "callout info note 提示 信息 高亮块"],
  ["callout-tip", "想法块", "callout tip hint 想法 技巧 高亮块"],
  ["callout-success", "成功块", "callout success check done 成功 完成 高亮块"],
  ["callout-warning", "注意块", "callout warning caution attention 注意 警告 高亮块"],
  ["callout-danger", "危险块", "callout danger error bug 危险 错误 高亮块"],
  ["code", "代码块", "code block sql py 代码"],
  ["divider", "分割线", "hr divider line 分割线"],
];

function best(query: string, withPinyin = true): string[] {
  return COMMANDS.map(([id, label, keywords], index) => ({
    id,
    index,
    score: slashMatchScore(label, keywords, query, withPinyin ? pinyin : null),
  }))
    .filter((entry) => entry.score >= 0)
    .sort((a, b) => a.score - b.score || a.index - b.index)
    .map((entry) => entry.id);
}

describe("slashMatchScore pinyin matching", () => {
  it("matches Chinese initials to the right block commands", () => {
    expect(best("bt").slice(0, 3)).toEqual(["h1", "h2", "h3"]);
    expect(best("dm")[0]).toBe("code");
    expect(best("bg")[0]).toBe("table");
    expect(best("db")[0]).toBe("todo");
    expect(best("yy")[0]).toBe("quote");
    expect(best("gl")[0]).toBe("callout-info");
    expect(best("fg")[0]).toBe("divider");
  });

  it("matches full pinyin readings", () => {
    expect(best("biaoti").slice(0, 3)).toEqual(["h1", "h2", "h3"]);
    expect(best("daimakuai")[0]).toBe("code");
    expect(best("fengexian")[0]).toBe("divider");
    expect(best("yinyong")[0]).toBe("quote");
  });

  it("keeps literal prefix matches ahead of pinyin matches", () => {
    // `/code` is a literal keyword prefix of 代码块, not just pinyin.
    expect(best("code")[0]).toBe("code");
    // `/h1` is a literal keyword prefix of 一级标题.
    expect(best("h1")[0]).toBe("h1");
  });

  it("returns no match for unrelated queries", () => {
    expect(best("zzzz")).toEqual([]);
    expect(best("xyz", false)).toEqual([]);
  });

  it("falls back to literal matching without the pinyin table", () => {
    expect(best("daimakuai", false)).toEqual([]);
    expect(best("biaoti", false)).toEqual([]);
    expect(best("code", false)[0]).toBe("code");
  });
});
