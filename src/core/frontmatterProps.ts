/**
 * Lightweight, line-preserving YAML frontmatter editor used by the property
 * card. Only flat scalar fields and the `tags` list are structured; anything
 * else (nested maps, block scalars, other lists) is surfaced as read-only raw
 * text so comments, key order and unknown fields survive untouched.
 */

export type FrontmatterFieldType =
  | "text"
  | "tags"
  | "number"
  | "checkbox"
  | "date"
  | "complex";

export type FrontmatterValue = string | number | boolean | string[];

export interface FrontmatterField {
  key: string;
  type: FrontmatterFieldType;
  /** Null for complex fields, which are edited only in YAML source mode. */
  value: FrontmatterValue | null;
  /** Raw lines belonging to this field, exactly as written in the file. */
  rawLines: string[];
  /** How a tags list was originally written, so edits keep the same style. */
  listStyle?: "inline" | "block";
}

interface RawSegment {
  kind: "raw";
  lines: string[];
}

interface FieldSegment {
  kind: "field";
  field: FrontmatterField;
}

type Segment = RawSegment | FieldSegment;

const KEY_LINE_RE = /^([^\s#\-][^:]*?):(?:[ \t]+(.*))?$/;
const LIST_ITEM_RE = /^[ \t]*-(?:[ \t]+(.*))?$/;
const NUMBER_RE = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isContinuation(line: string): boolean {
  return /^[ \t]/.test(line) || LIST_ITEM_RE.test(line);
}

function isKeyLine(line: string): RegExpMatchArray | null {
  if (/^[ \t]/.test(line)) return null;
  return line.match(KEY_LINE_RE);
}

function unquoteScalar(raw: string): { text: string; quoted: boolean } {
  const value = raw.trim();
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed === "string") return { text: parsed, quoted: true };
    } catch {
      // Fall through to a conservative unquote.
    }
    return { text: value.slice(1, -1), quoted: true };
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return { text: value.slice(1, -1).replace(/''/g, "'"), quoted: true };
  }
  return { text: value, quoted: false };
}

/** Quote a scalar only when plain YAML would be ambiguous or re-parsed. */
export function formatYamlScalar(value: string): string {
  const plainSafe =
    value.length > 0 &&
    value === value.trim() &&
    !/[:#\[\]{}&*!|>'"%@`,]/.test(value) &&
    !/^[-?]/.test(value) &&
    !/^(?:true|false|null|yes|no|on|off|~)$/i.test(value) &&
    !NUMBER_RE.test(value) &&
    !DATE_RE.test(value);
  return plainSafe ? value : JSON.stringify(value);
}

function parseInlineList(raw: string): string[] | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return null;
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return [];
  const items: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (quote) {
      current += ch;
      if (ch === quote) {
        if (quote === "'" && inner[i + 1] === "'") {
          current += inner[i + 1];
          i += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === ",") {
      items.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (quote) return null;
  if (current.trim() || items.length > 0) items.push(current.trim());
  const parsed: string[] = [];
  for (const item of items) {
    if (!item) continue;
    const { text, quoted } = unquoteScalar(item);
    // Tags with flow indicators or nested collections are not plain lists.
    if (!quoted && /[\[\]{}]/.test(item)) return null;
    if (item.startsWith("{") || item.startsWith("[")) return null;
    const cleaned = text.replace(/^#/, "").trim();
    if (cleaned) parsed.push(cleaned);
  }
  return parsed;
}

function normalizeTag(tag: string): string {
  return tag.trim().replace(/^#+/, "").trim();
}

export function normalizeTags(tags: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const tag = normalizeTag(raw);
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  return out;
}

function isTagsKey(key: string): boolean {
  return /^tags?$/i.test(key);
}

function parseField(key: string, rawLines: string[]): FrontmatterField {
  const firstValue =
    rawLines[0].match(KEY_LINE_RE)?.[2]?.trim() ?? "";
  const continuation = rawLines.slice(1);

  if (continuation.length > 0) {
    const allListItems = continuation.every((line) => LIST_ITEM_RE.test(line));
    if (isTagsKey(key) && allListItems && firstValue === "") {
      const items: string[] = [];
      for (const line of continuation) {
        const item = line.match(LIST_ITEM_RE)?.[1] ?? "";
        const { text } = unquoteScalar(item);
        const cleaned = normalizeTag(text);
        if (cleaned) items.push(cleaned);
      }
      return {
        key,
        type: "tags",
        value: normalizeTags(items),
        rawLines,
        listStyle: "block",
      };
    }
    return { key, type: "complex", value: null, rawLines };
  }

  if (isTagsKey(key)) {
    if (firstValue === "") {
      return {
        key,
        type: "tags",
        value: [],
        rawLines,
        listStyle: "inline",
      };
    }
    if (firstValue.startsWith("[")) {
      const parsed = parseInlineList(firstValue);
      if (parsed) {
        return {
          key,
          type: "tags",
          value: normalizeTags(parsed),
          rawLines,
          listStyle: "inline",
        };
      }
    }
    if (firstValue.startsWith("-")) {
      const cleaned = normalizeTag(unquoteScalar(firstValue.slice(1)).text);
      return {
        key,
        type: "tags",
        value: cleaned ? [cleaned] : [],
        rawLines,
        listStyle: "block",
      };
    }
    // A tags value written as a plain scalar is left raw to avoid guessing.
    return { key, type: "complex", value: null, rawLines };
  }

  if (firstValue === "") {
    return { key, type: "text", value: "", rawLines };
  }
  // Anchors, aliases, tags, block scalars, flow maps and trailing comments
  // are YAML features the card does not model: keep them read-only.
  if (/^[&*!|>{]/.test(firstValue)) {
    return { key, type: "complex", value: null, rawLines };
  }
  const { text, quoted } = unquoteScalar(firstValue);
  if (!quoted && /\s#/.test(firstValue)) {
    return { key, type: "complex", value: null, rawLines };
  }
  if (!quoted) {
    if (firstValue === "true" || firstValue === "false") {
      return {
        key,
        type: "checkbox",
        value: firstValue === "true",
        rawLines,
      };
    }
    if (NUMBER_RE.test(firstValue)) {
      return {
        key,
        type: "number",
        value: Number(firstValue),
        rawLines,
      };
    }
    if (DATE_RE.test(firstValue)) {
      return { key, type: "date", value: firstValue, rawLines };
    }
  }
  return { key, type: "text", value: text, rawLines };
}

function splitSegments(frontmatter: string): Segment[] {
  const lines = frontmatter.replace(/\r\n/g, "\n").split("\n");
  const segments: Segment[] = [];
  let i = 0;
  while (i < lines.length) {
    const keyMatch = isKeyLine(lines[i]);
    if (keyMatch) {
      const key = keyMatch[1].trim();
      const rawLines = [lines[i]];
      i += 1;
      while (i < lines.length && isContinuation(lines[i])) {
        rawLines.push(lines[i]);
        i += 1;
      }
      segments.push({
        kind: "field",
        field: parseField(key, rawLines),
      });
    } else {
      const raw: string[] = [];
      while (i < lines.length && !isKeyLine(lines[i])) {
        raw.push(lines[i]);
        i += 1;
      }
      segments.push({ kind: "raw", lines: raw });
    }
  }
  return segments;
}

function joinSegments(segments: Segment[]): string {
  const lines: string[] = [];
  for (const segment of segments) {
    if (segment.kind === "raw") lines.push(...segment.lines);
    else lines.push(...segment.field.rawLines);
  }
  return lines.join("\n");
}

export function parseFrontmatterFields(frontmatter: string): FrontmatterField[] {
  if (!frontmatter.trim()) return [];
  return splitSegments(frontmatter)
    .filter((segment): segment is FieldSegment => segment.kind === "field")
    .map((segment) => segment.field);
}

function formatTagItem(tag: string): string {
  return formatYamlScalar(tag);
}

function serializeField(
  key: string,
  type: Exclude<FrontmatterFieldType, "complex">,
  value: FrontmatterValue,
  listStyle: "inline" | "block" = "inline",
): string[] {
  switch (type) {
    case "tags": {
      const tags = normalizeTags(Array.isArray(value) ? value : []);
      if (listStyle === "block") {
        if (tags.length === 0) return [`${key}: []`];
        return [`${key}:`, ...tags.map((tag) => `  - ${formatTagItem(tag)}`)];
      }
      return [`${key}: [${tags.map(formatTagItem).join(", ")}]`];
    }
    case "number": {
      const num = typeof value === "number" ? value : Number(value);
      if (!Number.isFinite(num)) return [`${key}: `];
      return [`${key}: ${num}`];
    }
    case "checkbox":
      return [`${key}: ${value === true ? "true" : "false"}`];
    case "date": {
      const date = String(value ?? "").trim();
      return [`${key}: ${date}`];
    }
    default: {
      const text = String(value ?? "");
      if (text === "") return [`${key}: ""`];
      return [`${key}: ${formatYamlScalar(text)}`];
    }
  }
}

export function updateFrontmatterField(
  frontmatter: string,
  key: string,
  value: FrontmatterValue,
): string {
  const segments = splitSegments(frontmatter);
  let changed = false;
  for (const segment of segments) {
    if (segment.kind !== "field" || segment.field.key !== key) continue;
    const field = segment.field;
    if (field.type === "complex") return frontmatter;
    field.rawLines = serializeField(
      key,
      field.type,
      value,
      field.listStyle ?? "inline",
    );
    field.value = value;
    changed = true;
    break;
  }
  return changed ? joinSegments(segments) : frontmatter;
}

export function addFrontmatterField(
  frontmatter: string,
  key: string,
  type: Exclude<FrontmatterFieldType, "complex">,
  value: FrontmatterValue,
): string {
  const cleanKey = key.trim();
  if (!cleanKey || /[:#\n]/.test(cleanKey)) return frontmatter;
  if (parseFrontmatterFields(frontmatter).some((f) => f.key === cleanKey)) {
    return updateFrontmatterField(frontmatter, cleanKey, value);
  }
  const lines = serializeField(cleanKey, type, value);
  const base = frontmatter.replace(/\s+$/, "");
  return base ? `${base}\n${lines.join("\n")}` : lines.join("\n");
}

/** Removes a field's lines; returns "" when the block has no fields left. */
export function removeFrontmatterField(
  frontmatter: string,
  key: string,
): string {
  const segments = splitSegments(frontmatter);
  const filtered = segments.filter(
    (segment) => !(segment.kind === "field" && segment.field.key === key),
  );
  const remainingFields = filtered.filter(
    (segment): segment is FieldSegment => segment.kind === "field",
  );
  if (remainingFields.length === 0) return "";
  return joinSegments(filtered).replace(/\n+$/, "");
}

export function addFrontmatterTag(
  frontmatter: string,
  key: string,
  tag: string,
): string {
  const cleaned = normalizeTag(tag);
  if (!cleaned) return frontmatter;
  const fields = parseFrontmatterFields(frontmatter);
  const field = fields.find((f) => f.key === key);
  if (!field) return addFrontmatterField(frontmatter, key, "tags", [cleaned]);
  if (field.type !== "tags") return frontmatter;
  const current = (field.value as string[] | null) ?? [];
  return updateFrontmatterField(
    frontmatter,
    key,
    normalizeTags([...current, cleaned]),
  );
}

export function removeFrontmatterTag(
  frontmatter: string,
  key: string,
  tag: string,
): string {
  const fields = parseFrontmatterFields(frontmatter);
  const field = fields.find((f) => f.key === key);
  if (!field || field.type !== "tags") return frontmatter;
  const current = (field.value as string[] | null) ?? [];
  const next = current.filter(
    (item) => item.toLowerCase() !== normalizeTag(tag).toLowerCase(),
  );
  return updateFrontmatterField(frontmatter, key, next);
}

/** Starter block for the "添加文档属性" command. */
export function starterFrontmatter(docTitle?: string | null): string {
  const title = (docTitle ?? "").trim();
  if (!title) return "tags: []";
  return `title: ${formatYamlScalar(title)}`;
}
