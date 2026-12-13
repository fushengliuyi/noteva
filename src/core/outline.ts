import type { OutlineItem } from "../types/document";
import { extractFrontmatter } from "./frontmatter";

/** `fileType` is the lowercase extension of the file being edited. */
export function extractOutline(content: string, fileType: string): OutlineItem[] {
  const ft = fileType.toLowerCase();
  if (ft === "md" || ft === "markdown") return extractMarkdownOutline(content);
  if (ft === "py" || ft === "pyw") return extractPythonOutline(content);
  if (ft === "sql") return extractSqlOutline(content);
  return extractTextOutline(content);
}

/**
 * How many earlier outline items share the label of item `index`. The WYSIWYG
 * outline jump uses this to land on the n-th matching heading instead of always
 * scrolling to the first one.
 */
export function outlineOccurrence(items: OutlineItem[], index: number): number {
  if (index <= 0 || index >= items.length) return 0;
  const label = items[index].label;
  let count = 0;
  for (let i = 0; i < index; i += 1) {
    if (items[i].label === label) count += 1;
  }
  return count;
}

function extractMarkdownOutline(content: string): OutlineItem[] {
  const { frontmatter, body } = extractFrontmatter(content);
  const frontmatterLineOffset = frontmatter
    ? frontmatter.split("\n").length + 3
    : 0;
  const items: OutlineItem[] = [];
  const lines = body.split("\n");
  let inFence = false;

  lines.forEach((line, idx) => {
    const trimmed = line.trim();
    if (/^`{3,}|^~{3,}/.test(trimmed)) {
      inFence = !inFence;
      return;
    }
    if (inFence) return;

    const match = trimmed.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (match) {
      items.push({
        id: `md-${idx}`,
        label: match[2].replace(/[*_`~]/g, ""),
        level: match[1].length,
        line: frontmatterLineOffset + idx + 1,
        kind: "heading",
      });
    }
  });

  return items;
}

function extractPythonOutline(content: string): OutlineItem[] {
  const items: OutlineItem[] = [];
  const lines = content.split("\n");

  lines.forEach((line, idx) => {
    const classMatch = line.match(/^(\s*)class\s+([A-Za-z_][A-Za-z0-9_]*)/);
    if (classMatch) {
      items.push({
        id: `py-cls-${idx}`,
        label: `class ${classMatch[2]}`,
        level: classMatch[1].length === 0 ? 1 : 2,
        line: idx + 1,
        kind: "class",
      });
      return;
    }

    const defMatch = line.match(
      /^(\s*)(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/,
    );
    if (defMatch) {
      items.push({
        id: `py-def-${idx}`,
        label: `${defMatch[2]}()`,
        level: defMatch[1].length === 0 ? 1 : 2,
        line: idx + 1,
        kind: "function",
      });
    }
  });

  return items;
}

function extractSqlOutline(content: string): OutlineItem[] {
  const items: OutlineItem[] = [];
  const lines = content.split("\n");

  lines.forEach((line, idx) => {
    const trimmed = line.trim();
    const commentSection = trimmed.match(/^--\s*(?:Step\s*\d+[:：]?\s*|#+\s*|={2,}\s*)?(.+)$/i);
    if (
      commentSection &&
      (trimmed.startsWith("-- Step") ||
        trimmed.startsWith("-- #") ||
        trimmed.startsWith("-- ===") ||
        idx === 0)
    ) {
      const label = commentSection[1].replace(/=+$/g, "").trim();
      if (label.length >= 2) {
        items.push({
          id: `sql-sec-${idx}`,
          label,
          level: 1,
          line: idx + 1,
          kind: "sql-section",
        });
      }
      return;
    }

    const cteMatch = trimmed.match(/^(?:WITH|,)\s*([A-Za-z_][A-Za-z0-9_]*)\s+AS\s*\(/i);
    if (cteMatch) {
      items.push({
        id: `sql-cte-${idx}`,
        label: `CTE ${cteMatch[1]}`,
        level: 2,
        line: idx + 1,
        kind: "sql-cte",
      });
      return;
    }

    const ddlMatch = trimmed.match(
      /^CREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMP(?:ORARY)?\s+)?(TABLE|VIEW|FUNCTION|INDEX)\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_."`]+)/i,
    );
    if (ddlMatch) {
      items.push({
        id: `sql-ddl-${idx}`,
        label: `${ddlMatch[1].toUpperCase()} ${ddlMatch[2]}`,
        level: 1,
        line: idx + 1,
        kind: "sql-ddl",
      });
    }
  });

  return items;
}

function extractTextOutline(content: string): OutlineItem[] {
  const items: OutlineItem[] = [];
  content.split("\n").forEach((line, idx) => {
    const trimmed = line.trim();
    if (/^(?:[一二三四五六七八九十]+[、.]|\d+\.)\s+\S+/.test(trimmed)) {
      items.push({
        id: `txt-${idx}`,
        label: trimmed.slice(0, 60),
        level: 1,
        line: idx + 1,
        kind: "heading",
      });
    }
  });
  return items;
}
