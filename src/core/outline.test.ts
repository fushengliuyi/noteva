import { describe, expect, it } from "vitest";
import { extractOutline, outlineOccurrence } from "./outline";

describe("extractOutline", () => {
  it("extracts Markdown headings while ignoring frontmatter and fenced code blocks", () => {
    const md = [
      "---",
      "title: Test",
      "---",
      "",
      "# Title One",
      "```python",
      "# Not a heading comment",
      "```",
      "## Section Two",
      "### Sub Three",
    ].join("\n");

    const items = extractOutline(md, "md");
    expect(items.map((i) => ({ label: i.label, level: i.level }))).toEqual([
      { label: "Title One", level: 1 },
      { label: "Section Two", level: 2 },
      { label: "Sub Three", level: 3 },
    ]);
  });

  it("extracts Python classes and sync/async functions with accurate line numbers", () => {
    const py = [
      "class Pipeline:",
      "    def run(self):",
      "        pass",
      "",
      "async def fetch_data(url: str):",
      "    return url",
    ].join("\n");

    const items = extractOutline(py, "py");
    expect(items).toEqual([
      { id: "py-cls-0", label: "class Pipeline", level: 1, line: 1, kind: "class" },
      { id: "py-def-1", label: "run()", level: 2, line: 2, kind: "function" },
      { id: "py-def-4", label: "fetch_data()", level: 1, line: 5, kind: "function" },
    ]);
  });

  it("extracts SQL step comments, CTEs, and DDL objects", () => {
    const sql = [
      "-- Step 1: Build base orders",
      "WITH active_orders AS (",
      "    SELECT * FROM orders",
      ")",
      "CREATE VIEW v_summary AS SELECT * FROM active_orders;",
    ].join("\n");

    const items = extractOutline(sql, "sql");
    expect(items.map((i) => i.label)).toEqual([
      "Build base orders",
      "CTE active_orders",
      "VIEW v_summary",
    ]);
  });
});

describe("outlineOccurrence", () => {
  it("counts earlier items with the same label so duplicate headings jump correctly", () => {
    const items = extractOutline(
      ["# Intro", "", "## Notes", "", "## Notes", "", "## Notes"].join("\n"),
      "md",
    );
    expect(items).toHaveLength(4);
    expect(outlineOccurrence(items, 0)).toBe(0);
    expect(outlineOccurrence(items, 1)).toBe(0);
    expect(outlineOccurrence(items, 2)).toBe(1);
    expect(outlineOccurrence(items, 3)).toBe(2);
    expect(outlineOccurrence(items, -1)).toBe(0);
    expect(outlineOccurrence(items, 99)).toBe(0);
  });
});
