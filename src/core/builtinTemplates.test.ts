import { describe, expect, it } from "vitest";
import { BUILTIN_TEMPLATES } from "./builtinTemplates";
import { renderTemplateContent } from "./template";

const ALLOWED_PLACEHOLDERS = new Set(["title", "date", "time", "datetime"]);

describe("BUILTIN_TEMPLATES", () => {
  it("provides the seven built-in templates with unique ids and non-empty names", () => {
    expect(BUILTIN_TEMPLATES).toHaveLength(7);
    const ids = new Set(BUILTIN_TEMPLATES.map((template) => template.id));
    expect(ids.size).toBe(7);
    for (const template of BUILTIN_TEMPLATES) {
      expect(template.id).toMatch(/^builtin:[a-z-]+$/);
      expect(template.name.trim().length).toBeGreaterThan(0);
      expect(template.description.trim().length).toBeGreaterThan(0);
    }
    expect(BUILTIN_TEMPLATES.map((template) => template.name)).toEqual([
      "会议纪要",
      "周报",
      "日记",
      "读书笔记",
      "项目计划",
      "调研提纲",
      "复盘总结",
    ]);
  });

  it("gives every template a multi-section outline with {{title}} and only known placeholders", () => {
    for (const template of BUILTIN_TEMPLATES) {
      const { content } = template;
      expect(content.startsWith("# {{title}}\n")).toBe(true);
      expect(content.endsWith("\n")).toBe(true);
      expect(content).not.toContain("\r");
      expect(content).not.toContain("{{cursor}}");
      expect(content).not.toMatch(/!\[|\]\(https?:|\]\(http:|<img|src=/i);
      const lines = content.split("\n");
      expect(lines.length).toBeGreaterThanOrEqual(15);
      expect(lines.length).toBeLessThanOrEqual(45);
      const headings = lines.filter((line) => line.startsWith("## "));
      expect(headings.length).toBeGreaterThanOrEqual(3);

      const names = [...content.matchAll(/\{\{[ \t]*([A-Za-z]+)[ \t]*\}\}/g)].map(
        (match) => match[1],
      );
      for (const name of names) {
        expect(ALLOWED_PLACEHOLDERS.has(name)).toBe(true);
      }
      const rendered = renderTemplateContent(content, {
        title: "测试标题",
        now: new Date(2026, 11, 25, 9, 5),
      });
      expect(rendered.hasCursorMarker).toBe(false);
      expect(rendered.content.startsWith("# 测试标题\n")).toBe(true);
      expect(rendered.content).not.toMatch(/\{\{[ \t]*(title|date|time|datetime)[ \t]*\}\}/);
    }
  });

  it("covers the {{time}} and {{datetime}} placeholders in the journal and retrospective", () => {
    const byId = new Map(BUILTIN_TEMPLATES.map((template) => [template.id, template]));
    expect(byId.get("builtin:daily-journal")?.content).toContain("{{time}}");
    expect(byId.get("builtin:retrospective")?.content).toContain("{{datetime}}");
  });
});
