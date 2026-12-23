/**
 * Derive the next sibling heading number from a heading's visible text.
 *
 * Recognised prefixes are 1–4 dot-separated ASCII numeric segments near the
 * start (leading whitespace allowed), with an optional single trailing dot
 * after the final segment. The last segment is incremented, its zero-padding
 * width and any trailing dot are preserved, and one trailing space is added.
 */
const HEADING_NUMBER_RE = /^\s*([0-9]+(?:\.[0-9]+){0,3})(\.?)/;

export function nextHeadingNumber(headingText: string): string | null {
  const match = HEADING_NUMBER_RE.exec(headingText);
  if (!match) return null;
  const body = match[1];
  const trailingDot = match[2] === ".";
  const nextChar = headingText.charAt(match[0].length);
  // Reject adjacent digits/dots: "1..2", "1.2.3.4.5", "1.2a" stays valid
  // (the number is followed by a title), but "1.2.3.4.5" must not be parsed
  // as a four-segment prefix.
  if (nextChar !== "" && /[0-9.]/.test(nextChar)) return null;
  const hasDot = body.includes(".");
  if (!hasDot && !trailingDot) return null;

  const segments = body.split(".");
  const last = segments[segments.length - 1];
  const incremented = (BigInt(last) + 1n).toString().padStart(last.length, "0");
  segments[segments.length - 1] = incremented;
  return `${segments.join(".")}${trailingDot ? "." : ""} `;
}
