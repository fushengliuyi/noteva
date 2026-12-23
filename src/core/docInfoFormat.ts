/** Display formatting for a saved document's created/modified timestamps. */

export interface DocInfoText {
  text: string;
  title: string;
}

function isUsableTime(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function dateParts(ms: number): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
} {
  const date = new Date(ms);
  return {
    year: date.getFullYear(),
    month: date.getMonth() + 1,
    day: date.getDate(),
    hour: date.getHours(),
    minute: date.getMinutes(),
    second: date.getSeconds(),
  };
}

function localDateKey(ms: number): string {
  const parts = dateParts(ms);
  return `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}`;
}

function formatDateTime(ms: number): string {
  const parts = dateParts(ms);
  return `${localDateKey(ms)} ${pad2(parts.hour)}:${pad2(parts.minute)}`;
}

function formatPrecise(ms: number): string {
  const parts = dateParts(ms);
  return `${localDateKey(ms)} ${pad2(parts.hour)}:${pad2(parts.minute)}:${pad2(parts.second)}`;
}

function modifiedLabel(modifiedMs: number, nowMs: number): string {
  if (nowMs - modifiedMs < 60_000) return "刚刚";
  const now = new Date(nowMs);
  const yesterday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() - 1,
  );
  const modifiedKey = localDateKey(modifiedMs);
  if (modifiedKey === localDateKey(nowMs)) {
    const parts = dateParts(modifiedMs);
    return `今天 ${pad2(parts.hour)}:${pad2(parts.minute)}`;
  }
  if (modifiedKey === localDateKey(yesterday.getTime())) {
    const parts = dateParts(modifiedMs);
    return `昨天 ${pad2(parts.hour)}:${pad2(parts.minute)}`;
  }
  return formatDateTime(modifiedMs);
}

/**
 * Format the document info row in local time.
 * Missing or zero timestamps fall back to an em dash per segment.
 */
export function formatDocInfo(
  createdMs: number | null | undefined,
  modifiedMs: number | null | undefined,
  nowMs: number,
): DocInfoText {
  const hasCreated = isUsableTime(createdMs);
  const hasModified = isUsableTime(modifiedMs);

  const segments: string[] = [];
  if (hasModified) segments.push(`修改于 ${modifiedLabel(modifiedMs, nowMs)}`);
  if (hasCreated) segments.push(`创建于 ${formatDateTime(createdMs)}`);
  const text = segments.length > 0 ? segments.join(" · ") : "—";

  const modifiedTitle = hasModified ? formatPrecise(modifiedMs) : "—";
  const createdTitle = hasCreated ? formatPrecise(createdMs) : "—";
  const title = `修改于 ${modifiedTitle} · 创建于 ${createdTitle}`;
  return { text, title };
}
