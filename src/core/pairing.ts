export type PairDecision =
  | { kind: "pair"; open: string; close: string }
  | { kind: "wrap"; open: string; close: string }
  | { kind: "skip" }
  | { kind: "plain" };

export const PAIR_OPEN: Readonly<Record<string, string>> = {
  "(": ")",
  "[": "]",
  "{": "}",
};

export const QUOTE_CHARS: readonly string[] = ['"', "'"];

const PAIR_CLOSE = new Set([")", "]", "}"]);

export function isWordChar(ch: string): boolean {
  if (!ch) return false;
  return /[\p{L}\p{N}_]/u.test(ch);
}

export interface AutoPairInput {
  char: string;
  selectionEmpty: boolean;
  before: string;
  after: string;
  inCode: boolean;
  singleBlockSelection?: boolean;
}

export function decideAutoPair(input: AutoPairInput): PairDecision {
  const { char, selectionEmpty, before, after, inCode } = input;
  if (inCode) return { kind: "plain" };
  if (PAIR_CLOSE.has(char)) {
    return selectionEmpty && after.startsWith(char)
      ? { kind: "skip" }
      : { kind: "plain" };
  }
  if (QUOTE_CHARS.includes(char)) {
    if (selectionEmpty && after.startsWith(char)) return { kind: "skip" };
    if (!selectionEmpty && input.singleBlockSelection !== false) {
      return { kind: "wrap", open: char, close: char };
    }
    if (
      selectionEmpty &&
      isWordChar(before.slice(-1)) &&
      isWordChar(after.slice(0, 1))
    ) {
      return { kind: "plain" };
    }
    return { kind: "pair", open: char, close: char };
  }
  const close = PAIR_OPEN[char];
  if (close !== undefined) {
    if (!selectionEmpty && input.singleBlockSelection !== false) {
      return { kind: "wrap", open: char, close };
    }
    return { kind: "pair", open: char, close };
  }
  return { kind: "plain" };
}

export function isPairedBackspace(before: string, after: string): boolean {
  const b = before.slice(-1);
  const a = after.slice(0, 1);
  if (!b || !a) return false;
  const openClose = PAIR_OPEN[b];
  if (openClose !== undefined) return a === openClose;
  return QUOTE_CHARS.includes(b) && a === b;
}
