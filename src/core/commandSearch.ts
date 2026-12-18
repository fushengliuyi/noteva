export interface CommandCandidate {
  id: string;
  title: string;
  keywords?: string[];
}

export type MatchScorer = (query: string, text: string) => number;

/** Literal fallback used before the lazy pinyin table finishes loading. */
export function literalMatchScore(query: string, text: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  const lower = text.toLowerCase();
  if (lower.startsWith(q)) return 100;
  if (lower.includes(q)) return 90;
  return 0;
}

/**
 * Rank palette/search commands by the best score across title and keywords.
 * Ties keep their original declaration order.
 */
export function rankCommands<T extends CommandCandidate>(
  query: string,
  commands: readonly T[],
  score: MatchScorer = literalMatchScore,
): T[] {
  const q = query.trim();
  if (!q) return [...commands];
  const scored: Array<{ command: T; score: number; index: number }> = [];
  commands.forEach((command, index) => {
    let best = score(q, command.title);
    for (const keyword of command.keywords ?? []) {
      best = Math.max(best, score(q, keyword));
    }
    if (best > 0) scored.push({ command, score: best, index });
  });
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.map((entry) => entry.command);
}
