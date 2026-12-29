import { assignPastedLines } from "../multiCursor";
import { collectLogicalLines, logicalLineAt } from "./lines";
import { textBetween } from "./ranges";
import type { DocRange, PasteEdit, PastePlan, TextDocument } from "./types";

export { assignPastedLines };

/**
 * Copy payload: ranges in document order joined by "\n". Non-empty ranges use
 * `textBetween` (blocks joined by "\n"); an empty caret copies the full text of
 * its logical line (without the trailing line break), de-duplicated per line.
 */
export function layoutCopyText(
  doc: TextDocument,
  ranges: readonly DocRange[],
): string {
  const ordered = ranges
    .map((range) => ({
      from: Math.min(range.from, range.to),
      to: Math.max(range.from, range.to),
    }))
    .sort((a, b) => a.from - b.from || a.to - b.to);
  const lines = collectLogicalLines(doc);
  const seenLines = new Set<string>();
  const parts: string[] = [];
  for (const range of ordered) {
    if (range.from !== range.to) {
      parts.push(textBetween(doc, range.from, range.to));
      continue;
    }
    const line = logicalLineAt(lines, range.from);
    if (!line) continue;
    const key = `${line.from}:${line.to}`;
    if (seenLines.has(key)) continue;
    seenLines.add(key);
    parts.push(textBetween(doc, line.from, line.to));
  }
  return parts.join("\n");
}

/** Normalize CRLF/CR to LF and forgive one trailing newline. */
export function normalizeClipboardText(text: string): string {
  if (typeof text !== "string") return "";
  let normalized = text.replace(/\r\n?/g, "\n");
  if (normalized.endsWith("\n")) normalized = normalized.slice(0, -1);
  return normalized;
}

/**
 * Plan a multi-cursor paste:
 * - empty clipboard text → `fallback` (the regular paste path handles files or
 *   rich content);
 * - normalized line count equals the range count (and there are ≥ 2 ranges) →
 *   `lines`, one line per range in document order (empty lines allowed);
 * - otherwise → `whole`, the normalized text inserted into every range.
 * "\n" inside an edit is turned into `hardBreak` by the editor adapter.
 */
export function planPasteEdits(
  _doc: TextDocument,
  ranges: readonly DocRange[],
  clipboardText: string,
): PastePlan {
  const normalized = normalizeClipboardText(
    typeof clipboardText === "string" ? clipboardText : "",
  );
  const ordered = ranges
    .map((range) => ({
      from: Math.min(range.from, range.to),
      to: Math.max(range.from, range.to),
    }))
    .sort((a, b) => a.from - b.from || a.to - b.to);
  if (normalized.length === 0 || ordered.length === 0) {
    return { kind: "fallback", edits: [] };
  }
  const lines = normalized.split("\n");
  if (ordered.length >= 2 && lines.length === ordered.length) {
    const edits: PasteEdit[] = ordered.map((range, index) => ({
      from: range.from,
      to: range.to,
      insert: lines[index],
    }));
    return { kind: "lines", edits };
  }
  const edits: PasteEdit[] = ordered.map((range) => ({
    from: range.from,
    to: range.to,
    insert: normalized,
  }));
  return { kind: "whole", edits };
}
