/**
 * Slash-command matching for the `/` insert menu (issue #26).
 *
 * Lower score is better:
 * 0   a label/keyword token starts with the query (e.g. `/code` → 代码块)
 * 0.5 exact pinyin-initials prefix of a CJK token (e.g. `/bt` → 标题,
 *     `/dm` → 代码块, `/gl` → 高亮块); ranked above loose literal hits so
 *     initials always pick the intuitive block
 * 1   the query appears as a substring anywhere
 * 1.5 contiguous pinyin reading (e.g. `/biaoti` → 标题)
 * 1.8 pinyin initials / mixed subsequence (e.g. `/bt` → 标题, `/dm` → 代码块)
 * 2   loose literal subsequence across the label/keywords
 * -1  no match
 *
 * The pinyin matcher is passed in so the caller can lazy-load the ~43 KB
 * table as a separate chunk; without it matching falls back to literal text.
 */
export interface PinyinMatcher {
  pinyinMatchScore: (query: string, text: string) => number;
  /** Tone-less reading of one CJK character (used for initials matching). */
  syllableOf?: (char: string) => string;
}

const CJK = /[一-龥]/;

function initialsOf(
  text: string,
  syllableOf: (char: string) => string,
): string {
  let out = "";
  for (const ch of text) {
    if (CJK.test(ch)) {
      const syllable = syllableOf(ch);
      if (syllable) out += syllable[0];
    } else if (/[a-z0-9]/i.test(ch)) {
      out += ch.toLowerCase();
    }
  }
  return out;
}

export function slashMatchScore(
  label: string,
  keywords: string,
  query: string,
  pinyin?: PinyinMatcher | null,
): number {
  if (!query) return 0;
  const q = query.toLowerCase();
  const labelLower = label.toLowerCase();
  const keywordsLower = keywords.toLowerCase();
  const tokens = `${labelLower} ${keywordsLower}`
    .split(/[\s,，、/]+/)
    .filter(Boolean);
  if (labelLower.startsWith(q) || tokens.some((token) => token.startsWith(q))) {
    return 0;
  }
  if (labelLower.includes(q) || keywordsLower.includes(q)) return 1;
  if (pinyin) {
    // Score each token on its own so a reading never spans unrelated words.
    let best = Infinity;
    for (const token of [labelLower, ...tokens]) {
      if (!CJK.test(token)) continue;
      let tokenScore = Infinity;
      if (pinyin.syllableOf) {
        const initials = initialsOf(token, pinyin.syllableOf);
        if (initials && initials.startsWith(q)) tokenScore = 0.5;
      }
      const score = pinyin.pinyinMatchScore(q, token);
      if (score >= 60) tokenScore = Math.min(tokenScore, 1.5);
      else if (score > 0) tokenScore = Math.min(tokenScore, 1.8);
      best = Math.min(best, tokenScore);
    }
    if (best < Infinity) return best;
  }
  const hay = `${labelLower} ${keywordsLower}`;
  let cursor = 0;
  for (const ch of hay) {
    if (ch === q[cursor]) cursor += 1;
    if (cursor >= q.length) return 2;
  }
  return -1;
}
