/** Display formatting for local comment timestamps. */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export function padCommentTimePart(value: number): string {
  return String(value).padStart(2, "0");
}

/** Absolute local timestamp used for hover titles: YYYY-MM-DD HH:mm. */
export function formatCommentDateTime(ms: number): string {
  const date = new Date(ms);
  return `${date.getFullYear()}-${padCommentTimePart(
    date.getMonth() + 1,
  )}-${padCommentTimePart(date.getDate())} ${padCommentTimePart(
    date.getHours(),
  )}:${padCommentTimePart(date.getMinutes())}`;
}

/**
 * Quiet relative time for cards and hover previews: 刚刚, N 分钟前, N 小时前,
 * then MM-DD HH:mm (or YYYY-MM-DD HH:mm when the year differs).
 */
export function formatCommentTime(ms: number, nowMs: number = Date.now()): string {
  const diff = nowMs - ms;
  if (diff < MINUTE) return "刚刚";
  if (diff < HOUR) return `${Math.floor(diff / MINUTE)} 分钟前`;
  if (diff < DAY) return `${Math.floor(diff / HOUR)} 小时前`;
  const date = new Date(ms);
  const now = new Date(nowMs);
  const time = `${padCommentTimePart(date.getHours())}:${padCommentTimePart(
    date.getMinutes(),
  )}`;
  const monthDay = `${padCommentTimePart(date.getMonth() + 1)}-${padCommentTimePart(
    date.getDate(),
  )}`;
  if (date.getFullYear() === now.getFullYear()) {
    return `${monthDay} ${time}`;
  }
  return `${date.getFullYear()}-${monthDay} ${time}`;
}
