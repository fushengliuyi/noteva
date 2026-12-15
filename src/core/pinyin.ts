import { PINYIN_DICTIONARY, PINYIN_INDEX, PINYIN_START } from "./pinyinTable";

/**
 * Pinyin quick-open matching for Ctrl+P (issue #25).
 *
 * Matching runs against full tone-less pinyin: because every syllable starts
 * with its initial, any initials-subsequence (hyjy → 会议纪要) is also a
 * subsequence of the full reading huiyijiyao, so one matcher serves initials,
 * full pinyin, and mixtures (hyjiyao). Everything is local — the table is
 * checked in and no network or runtime dependency is involved.
 */

let dictionary: string[] | null = null;
let slots: Int32Array | null = null;

function ensureDecoded(): { dictionary: string[]; slots: Int32Array } {
  if (!dictionary || !slots) {
    dictionary = PINYIN_DICTIONARY.split(" ");
    const next = new Int32Array(PINYIN_INDEX.length / 2);
    for (let i = 0; i < next.length; i += 1) {
      next[i] = Number.parseInt(PINYIN_INDEX.slice(i * 2, i * 2 + 2), 36);
    }
    slots = next;
  }
  return { dictionary, slots };
}

/** Tone-less reading of one character, or "" when it is not a known CJK ideograph. */
export function syllableOf(char: string): string {
  const code = char.codePointAt(0);
  if (code === undefined) return "";
  const { dictionary: words, slots: table } = ensureDecoded();
  const offset = code - PINYIN_START;
  if (offset < 0 || offset >= table.length) return "";
  const slot = table[offset];
  // Slot 0 means "no reading"; real slots are 1-based so the empty slot can
  // use it.
  return slot === 0 ? "" : words[slot - 1];
}

const CJK = /[一-龥]/;
const CACHE_LIMIT = 4096;
const pinyinCache = new Map<string, string>();

/**
 * Full tone-less pinyin of a string: CJK ideographs become their reading,
 * everything else stays literally (lowercased), whitespace is dropped so
 * "会议 纪要" still matches the contiguous query "huiyijiyao".
 */
export function pinyinOf(text: string): string {
  const cached = pinyinCache.get(text);
  if (cached !== undefined) return cached;
  let out = "";
  for (const char of text) {
    const lower = char.toLowerCase();
    if (/\s/.test(lower)) continue;
    out += syllableOf(lower) || lower;
  }
  if (pinyinCache.size >= CACHE_LIMIT) pinyinCache.clear();
  pinyinCache.set(text, out);
  return out;
}

function normalizeQuery(query: string): string {
  return query.toLowerCase().replace(/\s+/g, "").replace(/ü/g, "v");
}

function isSubsequence(needle: string, haystack: string): boolean {
  let idx = 0;
  for (let i = 0; i < haystack.length && idx < needle.length; i += 1) {
    if (haystack[i] === needle[idx]) idx += 1;
  }
  return idx === needle.length;
}

/**
 * Relevance of `text` for a quick-open query; 0 means no match.
 *
 * 90–100 literal substring (100 when the text starts with it)
 * 60–70   contiguous pinyin substring (70 when the reading starts with it)
 * 40      pinyin/initials subsequence
 */
export function pinyinMatchScore(query: string, text: string): number {
  const q = normalizeQuery(query);
  if (!q) return 0;
  const lower = text.toLowerCase().replace(/ü/g, "v");
  if (lower.includes(q)) return lower.startsWith(q) ? 100 : 90;
  // Plain ASCII names only match literally; fuzzy subsequences are reserved
  // for names that actually contain Chinese text, where they encode pinyin.
  if (!CJK.test(text)) return 0;
  const reading = pinyinOf(text);
  if (reading.includes(q)) return reading.startsWith(q) ? 70 : 60;
  // A query that mixes characters and pinyin ("会议jiyao") is compared with
  // both sides as readings, so it behaves like the all-pinyin spelling.
  const qReading = pinyinOf(q).replace(/ü/g, "v");
  if (qReading !== q && reading.includes(qReading)) {
    return reading.startsWith(qReading) ? 70 : 60;
  }
  return isSubsequence(qReading, reading) ? 40 : 0;
}
