/**
 * Pure comment anchoring helpers shared by the editor and the tests.
 *
 * Nothing in this module imports ProseMirror: callers build an
 * `AnchorSnapshot` (plain text + top-level blocks) and resolve anchors against
 * it. Offsets are UTF-16 code units, matching JavaScript strings and
 * ProseMirror positions.
 */

export type CommentKind = "selection" | "block" | "document";

export interface CommentAnchor {
  version: 1;
  quote: string;
  prefix: string;
  suffix: string;
  offset: number;
  blockOrdinal?: number;
  blockType?: string;
}

export interface AnchorBlock {
  from: number;
  to: number;
  type: string;
  text: string;
}

export interface AnchorSnapshot {
  text: string;
  blocks: AnchorBlock[];
}

export type AnchorMatch = "exact" | "normalized" | "fuzzy" | "context" | "document";

export type AnchorUnlocatedReason =
  | "invalid-anchor"
  | "quote-missing"
  | "empty-selection"
  | "fuzzy-too-short";

export type AnchorResolution =
  | {
      status: "located";
      from: number;
      to: number;
      match: AnchorMatch;
      confidence: number;
    }
  | {
      status: "unlocated";
      reason: AnchorUnlocatedReason;
    };

export interface CommentAnchorSource {
  id: string;
  parentId: string | null;
  kind: CommentKind;
  anchor: CommentAnchor;
}

export const COMMENT_ANCHOR_VERSION = 1 as const;
export const COMMENT_CONTEXT_LEN = 32;
export const COMMENT_QUOTE_MAX = 1000;
export const COMMENT_BODY_MAX = 4000;
export const FUZZY_MIN_SIMILARITY = 0.62;
export const FUZZY_MIN_QUOTE = 4;
export const CONTEXT_FALLBACK_MIN = 12;

const FUZZY_CONTEXT_LEN = 16;
const FUZZY_CONTEXT_MIN = 6;
const FUZZY_CANDIDATE_LIMIT = 64;
const FUZZY_OFFSET_RADII = [32, 64, 128, 256];
const BLOCK_CONTEXT_MIN = 8;

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Take the trailing context without exposing half a surrogate pair. */
function trailingContext(text: string, count: number): string {
  if (count <= 0) return "";
  let start = Math.max(0, text.length - count);
  if (
    start > 0 &&
    isLowSurrogate(text.charCodeAt(start)) &&
    isHighSurrogate(text.charCodeAt(start - 1))
  ) {
    start += 1;
  }
  return text.slice(start);
}

/** Take the leading context without exposing half a surrogate pair. */
function leadingContext(text: string, count: number): string {
  if (count <= 0) return "";
  let end = Math.min(text.length, count);
  if (
    end > 0 &&
    end < text.length &&
    isHighSurrogate(text.charCodeAt(end - 1)) &&
    isLowSurrogate(text.charCodeAt(end))
  ) {
    end -= 1;
  }
  return text.slice(0, end);
}

function truncateQuote(quote: string): string {
  if (quote.length <= COMMENT_QUOTE_MAX) return quote;
  return leadingContext(quote, COMMENT_QUOTE_MAX);
}

export function extractSelectionAnchor(
  text: string,
  from: number,
  to: number,
): CommentAnchor | null {
  if (
    !Number.isInteger(from) ||
    !Number.isInteger(to) ||
    from < 0 ||
    to > text.length ||
    to <= from
  ) {
    return null;
  }
  const rawQuote = text.slice(from, to);
  if (rawQuote.trim().length === 0) return null;
  return {
    version: COMMENT_ANCHOR_VERSION,
    quote: truncateQuote(rawQuote),
    prefix: trailingContext(text.slice(0, from), COMMENT_CONTEXT_LEN),
    suffix: leadingContext(text.slice(to), COMMENT_CONTEXT_LEN),
    offset: from,
  };
}

export function extractBlockAnchor(
  snapshot: AnchorSnapshot,
  blockOrdinal: number,
): CommentAnchor | null {
  if (
    !Number.isInteger(blockOrdinal) ||
    blockOrdinal < 0 ||
    blockOrdinal >= snapshot.blocks.length
  ) {
    return null;
  }
  const block = snapshot.blocks[blockOrdinal];
  if (!block) return null;
  return {
    version: COMMENT_ANCHOR_VERSION,
    quote: truncateQuote(block.text),
    prefix: trailingContext(snapshot.text.slice(0, block.from), COMMENT_CONTEXT_LEN),
    suffix: leadingContext(snapshot.text.slice(block.to), COMMENT_CONTEXT_LEN),
    offset: block.from,
    blockOrdinal,
    blockType: block.type,
  };
}

export function createDocumentAnchor(): CommentAnchor {
  return {
    version: COMMENT_ANCHOR_VERSION,
    quote: "",
    prefix: "",
    suffix: "",
    offset: 0,
  };
}

export function anchorQuote(anchor: CommentAnchor): string {
  return anchor.quote;
}

function isValidAnchor(anchor: unknown): anchor is CommentAnchor {
  if (!anchor || typeof anchor !== "object") return false;
  const candidate = anchor as Record<string, unknown>;
  if (candidate.version !== COMMENT_ANCHOR_VERSION) return false;
  if (
    typeof candidate.quote !== "string" ||
    typeof candidate.prefix !== "string" ||
    typeof candidate.suffix !== "string"
  ) {
    return false;
  }
  if (
    typeof candidate.offset !== "number" ||
    !Number.isInteger(candidate.offset) ||
    candidate.offset < 0
  ) {
    return false;
  }
  if (
    candidate.blockOrdinal !== undefined &&
    (typeof candidate.blockOrdinal !== "number" ||
      !Number.isInteger(candidate.blockOrdinal) ||
      candidate.blockOrdinal < 0)
  ) {
    return false;
  }
  if (
    candidate.blockType !== undefined &&
    typeof candidate.blockType !== "string"
  ) {
    return false;
  }
  return true;
}

function commonSuffixLen(a: string, b: string): number {
  let i = a.length - 1;
  let j = b.length - 1;
  let count = 0;
  while (i >= 0 && j >= 0 && a.charCodeAt(i) === b.charCodeAt(j)) {
    count += 1;
    i -= 1;
    j -= 1;
  }
  return count;
}

function commonPrefixLen(a: string, b: string): number {
  let i = 0;
  let count = 0;
  while (i < a.length && i < b.length && a.charCodeAt(i) === b.charCodeAt(i)) {
    count += 1;
    i += 1;
  }
  return count;
}

function contextScoreAt(
  text: string,
  pos: number,
  length: number,
  prefix: string,
  suffix: string,
): number {
  return (
    commonSuffixLen(prefix, text.slice(0, pos)) +
    commonPrefixLen(suffix, text.slice(pos + length))
  );
}

interface FoldedText {
  folded: string;
  /** Original UTF-16 start offset for each folded character. */
  starts: number[];
  /** Original UTF-16 exclusive end offset for each folded character. */
  ends: number[];
}

function foldWhitespaceWithMap(text: string): FoldedText {
  const chars: string[] = [];
  const starts: number[] = [];
  const ends: number[] = [];
  let index = 0;
  while (index < text.length) {
    const isWhitespace = /\s/.test(text.charAt(index));
    if (isWhitespace) {
      let runEnd = index + 1;
      while (runEnd < text.length && /\s/.test(text.charAt(runEnd))) {
        runEnd += 1;
      }
      if (chars.length > 0) {
        chars.push(" ");
        starts.push(index);
        ends.push(runEnd);
      }
      index = runEnd;
      continue;
    }
    // Fold per UTF-16 code unit so indexOf positions and the start/end maps
    // share one coordinate system; bigram comparison still works on characters.
    chars.push(text.charAt(index));
    starts.push(index);
    ends.push(index + 1);
    index += 1;
  }
  // Collapsed runs at the tail produce one trailing space; trim it.
  if (chars.length > 0 && chars[chars.length - 1] === " ") {
    chars.pop();
    starts.pop();
    ends.pop();
  }
  return { folded: chars.join(""), starts, ends };
}

function foldWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

interface Candidate {
  pos: number;
  context: number;
  distance: number;
}

function pickBestCandidate<T extends Candidate>(candidates: T[]): T | null {
  if (candidates.length === 0) return null;
  return [...candidates].sort((a, b) => {
    if (b.context !== a.context) return b.context - a.context;
    if (a.distance !== b.distance) return a.distance - b.distance;
    return a.pos - b.pos;
  })[0];
}

function findLiteral(text: string, needle: string): number[] {
  const positions: number[] = [];
  if (!needle) return positions;
  let cursor = 0;
  while (cursor <= text.length - needle.length) {
    const found = text.indexOf(needle, cursor);
    if (found < 0) break;
    positions.push(found);
    cursor = found + needle.length;
  }
  return positions;
}

function resolveExact(
  snapshot: AnchorSnapshot,
  anchor: CommentAnchor,
): AnchorResolution | null {
  if (!anchor.quote) return null;
  const { text } = snapshot;
  const candidates: Candidate[] = [];
  for (const pos of findLiteral(text, anchor.quote)) {
    candidates.push({
      pos,
      context: contextScoreAt(
        text,
        pos,
        anchor.quote.length,
        anchor.prefix,
        anchor.suffix,
      ),
      distance: Math.abs(pos - anchor.offset),
    });
  }
  const best = pickBestCandidate(candidates);
  if (!best) return null;
  return {
    status: "located",
    from: best.pos,
    to: best.pos + anchor.quote.length,
    match: "exact",
    confidence: 1,
  };
}

function resolveNormalized(
  snapshot: AnchorSnapshot,
  anchor: CommentAnchor,
): AnchorResolution | null {
  if (!anchor.quote) return null;
  const foldedQuote = foldWhitespace(anchor.quote);
  if (!foldedQuote) return null;
  const foldedDoc = foldWhitespaceWithMap(snapshot.text);
  if (foldedDoc.folded === snapshot.text && foldedQuote === anchor.quote) return null;
  const positions = findLiteral(foldedDoc.folded, foldedQuote);
  if (positions.length === 0) return null;
  const candidates: Array<Candidate & { from: number; to: number }> = [];
  for (const start of positions) {
    const end = start + foldedQuote.length;
    const from = foldedDoc.starts[start];
    const to = foldedDoc.ends[end - 1];
    if (from === undefined || to === undefined) continue;
    candidates.push({
      pos: from,
      from,
      to,
      context: contextScoreAt(
        snapshot.text,
        from,
        to - from,
        anchor.prefix,
        anchor.suffix,
      ),
      distance: Math.abs(from - anchor.offset),
    });
  }
  const best = pickBestCandidate(candidates);
  if (!best) return null;
  const total = anchor.prefix.length + anchor.suffix.length;
  const ratio = total > 0 ? Math.max(0, Math.min(1, best.context / total)) : 0;
  const confidence = Math.max(0.7, Math.min(0.95, 0.7 + 0.25 * ratio));
  return {
    status: "located",
    from: best.from,
    to: best.to,
    match: "normalized",
    confidence,
  };
}

function bigrams(value: string): Map<string, number> {
  const chars = Array.from(value.toLowerCase());
  const out = new Map<string, number>();
  for (let i = 0; i + 1 < chars.length; i += 1) {
    const gram = chars[i] + chars[i + 1];
    out.set(gram, (out.get(gram) ?? 0) + 1);
  }
  return out;
}

function diceSimilarity(a: Map<string, number>, b: Map<string, number>): number {
  let totalA = 0;
  let totalB = 0;
  let overlap = 0;
  for (const count of a.values()) totalA += count;
  for (const [gram, countB] of b) {
    totalB += countB;
    const countA = a.get(gram);
    if (countA !== undefined) overlap += Math.min(countA, countB);
  }
  if (totalA + totalB === 0) return 0;
  return (2 * overlap) / (totalA + totalB);
}

function resolveFuzzy(
  snapshot: AnchorSnapshot,
  anchor: CommentAnchor,
): AnchorResolution | null {
  const foldedQuote = foldWhitespace(anchor.quote);
  if (Array.from(foldedQuote).length < FUZZY_MIN_QUOTE) return null;
  const foldedDoc = foldWhitespaceWithMap(snapshot.text);
  const { folded, starts, ends } = foldedDoc;
  // Folded positions are measured in UTF-16 code units here; candidate offsets
  // are approximate windows and the bigram comparison uses real characters.
  const quoteLength = foldedQuote.length;
  if (quoteLength === 0 || folded.length < quoteLength) return null;

  const candidatePositions = new Set<number>();
  const addPosition = (pos: number) => {
    if (pos >= 0 && pos <= folded.length) candidatePositions.add(pos);
  };

  const addOccurrences = (needle: string) => {
    if (needle.length === 0) return;
    let cursor = 0;
    while (cursor <= folded.length - needle.length) {
      const found = folded.indexOf(needle, cursor);
      if (found < 0) break;
      addPosition(found);
      addPosition(found + needle.length);
      cursor = found + 1;
    }
  };

  const foldedPrefix = foldWhitespace(anchor.prefix);
  const foldedSuffix = foldWhitespace(anchor.suffix);
  for (
    let len = FUZZY_CONTEXT_MIN;
    len <= Math.min(FUZZY_CONTEXT_LEN, foldedPrefix.length);
    len += 1
  ) {
    const tail = foldedPrefix.slice(foldedPrefix.length - len);
    if (tail) {
      addOccurrences(tail);
      // Quote normally starts right after the prefix occurrence; also try
      // windows that contain the tail near their head.
      let cursor = 0;
      while (cursor <= folded.length - tail.length) {
        const found = folded.indexOf(tail, cursor);
        if (found < 0) break;
        addPosition(Math.max(0, found - (quoteLength - len)));
        cursor = found + 1;
      }
    }
  }
  for (
    let len = FUZZY_CONTEXT_MIN;
    len <= Math.min(FUZZY_CONTEXT_LEN, foldedSuffix.length);
    len += 1
  ) {
    const head = foldedSuffix.slice(0, len);
    if (head) {
      addOccurrences(head);
      let cursor = 0;
      while (cursor <= folded.length - head.length) {
        const found = folded.indexOf(head, cursor);
        if (found < 0) break;
        addPosition(Math.max(0, found - len));
        cursor = found + 1;
      }
    }
  }
  for (const radius of FUZZY_OFFSET_RADII) {
    addPosition(anchor.offset + radius);
    addPosition(anchor.offset - radius);
  }
  addOccurrences(foldedQuote.slice(0, FUZZY_CONTEXT_MIN));

  const limited = [...candidatePositions]
    .sort((a, b) => {
      const da = Math.abs(a - anchor.offset);
      const db = Math.abs(b - anchor.offset);
      if (da !== db) return da - db;
      return a - b;
    })
    .slice(0, FUZZY_CANDIDATE_LIMIT);

  const quoteGrams = bigrams(foldedQuote);
  const scored: Array<Candidate & { from: number; to: number; similarity: number }> = [];
  for (const start of limited) {
    if (start + quoteLength > folded.length) continue;
    const window = folded.slice(start, start + quoteLength);
    const similarity = diceSimilarity(quoteGrams, bigrams(window));
    if (similarity < FUZZY_MIN_SIMILARITY) continue;
    const from = starts[start];
    const to = ends[start + quoteLength - 1];
    if (from === undefined || to === undefined) continue;
    scored.push({
      pos: from,
      from,
      to,
      similarity,
      context: contextScoreAt(
        snapshot.text,
        from,
        to - from,
        anchor.prefix,
        anchor.suffix,
      ),
      distance: Math.abs(from - anchor.offset),
    });
  }
  if (scored.length === 0) return null;
  scored.sort((a, b) => {
    if (b.similarity !== a.similarity) return b.similarity - a.similarity;
    if (b.context !== a.context) return b.context - a.context;
    if (a.distance !== b.distance) return a.distance - b.distance;
    return a.pos - b.pos;
  });
  const best = scored[0];
  return {
    status: "located",
    from: best.from,
    to: best.to,
    match: "fuzzy",
    confidence: best.similarity,
  };
}

function resolveContextFallback(
  snapshot: AnchorSnapshot,
  anchor: CommentAnchor,
): AnchorResolution | null {
  if (
    anchor.prefix.length < CONTEXT_FALLBACK_MIN ||
    anchor.suffix.length < CONTEXT_FALLBACK_MIN
  ) {
    return null;
  }
  const { text } = snapshot;
  const prefixTail = trailingContext(anchor.prefix, FUZZY_CONTEXT_LEN);
  const suffixHead = leadingContext(anchor.suffix, FUZZY_CONTEXT_LEN);
  if (!prefixTail || !suffixHead) return null;
  const maxGap = Math.max(200, anchor.quote.length * 2);
  const matches: Array<{ from: number; to: number; score: number; distance: number; order: number }> = [];
  let order = 0;
  for (const p of findLiteral(text, prefixTail)) {
    const pe = p + prefixTail.length;
    for (const s of findLiteral(text, suffixHead)) {
      if (s < pe || s > pe + maxGap) continue;
      const gap = s - pe;
      if (gap <= 0) continue;
      const gapDistance = Math.abs(gap - Math.max(anchor.quote.length, 1));
      const distance = Math.abs(pe - anchor.offset);
      const proximity = 1 - Math.min(1, gapDistance / Math.max(anchor.quote.length, 1));
      matches.push({
        from: pe,
        to: s,
        score: proximity,
        distance,
        order: order++,
      });
    }
  }
  if (matches.length === 0) return null;
  matches.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.distance !== b.distance) return a.distance - b.distance;
    return a.order - b.order;
  });
  const best = matches[0];
  return {
    status: "located",
    from: best.from,
    to: best.to,
    match: "context",
    confidence: Math.max(0.55, Math.min(0.75, 0.55 + 0.2 * best.score)),
  };
}

function resolveBlockFallback(
  snapshot: AnchorSnapshot,
  anchor: CommentAnchor,
): AnchorResolution | null {
  const blocks = snapshot.blocks;
  if (!blocks || blocks.length === 0) return null;
  const ordinal = anchor.blockOrdinal;
  if (
    ordinal !== undefined &&
    Number.isInteger(ordinal) &&
    ordinal >= 0 &&
    ordinal < blocks.length
  ) {
    const block = blocks[ordinal];
    const typeMatches =
      anchor.blockType === undefined || block.type === anchor.blockType;
    if (typeMatches && block.text === anchor.quote) {
      return {
        status: "located",
        from: block.from,
        to: block.to,
        match: anchor.quote.length > 0 ? "exact" : "context",
        confidence: anchor.quote.length > 0 ? 1 : 0.7,
      };
    }
  }
  if (anchor.blockType === undefined && ordinal === undefined) return null;
  let best:
    | { block: AnchorBlock; score: number; distance: number; index: number }
    | null = null;
  blocks.forEach((block, index) => {
    if (anchor.blockType !== undefined && block.type !== anchor.blockType) {
      return;
    }
    if (anchor.quote.length > 0 && block.text === anchor.quote) {
      const distance =
        ordinal === undefined ? index : Math.abs(index - ordinal);
      const candidate = { block, score: anchor.quote.length + 32, distance, index };
      if (
        !best ||
        candidate.score > best.score ||
        (candidate.score === best.score && candidate.distance < best.distance) ||
        (candidate.score === best.score &&
          candidate.distance === best.distance &&
          candidate.index < best.index)
      ) {
        best = candidate;
      }
      return;
    }
    const score =
      commonSuffixLen(anchor.prefix, snapshot.text.slice(0, block.from)) +
      commonPrefixLen(anchor.suffix, snapshot.text.slice(block.to));
    if (score < BLOCK_CONTEXT_MIN) return;
    const distance = ordinal === undefined ? index : Math.abs(index - ordinal);
    if (
      !best ||
      score > best.score ||
      (score === best.score && distance < best.distance) ||
      (score === best.score && distance === best.distance && index < best.index)
    ) {
      best = { block, score, distance, index };
    }
  });
  if (!best) return null;
  const top: { block: AnchorBlock; score: number } = best;
  return {
    status: "located",
    from: top.block.from,
    to: top.block.to,
    match: "context",
    confidence: Math.max(0.55, Math.min(0.7, 0.55 + top.score / 80)),
  };
}

export function resolveCommentAnchor(
  snapshot: AnchorSnapshot,
  anchor: CommentAnchor,
  kind?: CommentKind,
): AnchorResolution {
  if (kind === "document") {
    return {
      status: "located",
      from: 0,
      to: 0,
      match: "document",
      confidence: 1,
    };
  }
  if (kind !== undefined && kind !== "selection" && kind !== "block") {
    return { status: "unlocated", reason: "invalid-anchor" };
  }
  if (!isValidAnchor(anchor)) {
    return { status: "unlocated", reason: "invalid-anchor" };
  }
  if (kind === "selection" && anchor.quote.trim().length === 0) {
    return { status: "unlocated", reason: "empty-selection" };
  }
  const exact = resolveExact(snapshot, anchor);
  if (exact) return exact;
  const normalized = resolveNormalized(snapshot, anchor);
  if (normalized) return normalized;
  const fuzzy = resolveFuzzy(snapshot, anchor);
  if (fuzzy) return fuzzy;
  const context = resolveContextFallback(snapshot, anchor);
  if (context) return context;
  if (kind === "block") {
    const block = resolveBlockFallback(snapshot, anchor);
    if (block) return block;
  }
  return { status: "unlocated", reason: "quote-missing" };
}

export function resolveCommentAnchors(
  snapshot: AnchorSnapshot,
  comments: Array<Pick<CommentAnchorSource, "id" | "parentId" | "kind" | "anchor">>,
): Map<string, AnchorResolution> {
  const out = new Map<string, AnchorResolution>();
  for (const comment of comments) {
    if (comment.parentId !== null) continue;
    out.set(
      comment.id,
      resolveCommentAnchor(snapshot, comment.anchor, comment.kind),
    );
  }
  return out;
}
