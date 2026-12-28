export const EXPRESSION_MAX_LENGTH = 200;
export const EXPRESSION_MAX_DEPTH = 32;
export const EXPRESSION_MAX_TOKENS = 128;

type Token =
  | { kind: "number"; value: number }
  | { kind: "op"; value: "+" | "-" | "*" | "/" | "^" }
  | { kind: "sqrt" }
  | { kind: "lparen" }
  | { kind: "rparen" };

class ExpressionError extends Error {}

function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      i += 1;
      continue;
    }
    if ((ch >= "0" && ch <= "9") || (ch === "." && i + 1 < input.length && input[i + 1] >= "0" && input[i + 1] <= "9")) {
      const start = i;
      let seenDot = false;
      while (i < input.length) {
        const c = input[i];
        if (c >= "0" && c <= "9") {
          i += 1;
        } else if (c === "." && !seenDot) {
          seenDot = true;
          i += 1;
        } else {
          break;
        }
      }
      const raw = input.slice(start, i);
      if (raw.endsWith(".")) throw new ExpressionError("bad number");
      const value = Number(raw);
      if (!Number.isFinite(value)) throw new ExpressionError("bad number");
      tokens.push({ kind: "number", value });
    } else if (
      ch === "+" ||
      ch === "-" ||
      ch === "*" ||
      ch === "/" ||
      ch === "^"
    ) {
      tokens.push({ kind: "op", value: ch });
      i += 1;
    } else if (ch === "√") {
      tokens.push({ kind: "sqrt" });
      i += 1;
    } else if (ch === "(") {
      tokens.push({ kind: "lparen" });
      i += 1;
    } else if (ch === ")") {
      tokens.push({ kind: "rparen" });
      i += 1;
    } else {
      throw new ExpressionError("unexpected character");
    }
    if (tokens.length > EXPRESSION_MAX_TOKENS) {
      throw new ExpressionError("too many tokens");
    }
  }
  return tokens;
}

class Parser {
  private index = 0;

  constructor(private readonly tokens: Token[]) {}

  private peek(): Token | undefined {
    return this.tokens[this.index];
  }

  private consume(): Token | undefined {
    return this.tokens[this.index++];
  }

  parse(): number {
    const value = this.parseExpr(0);
    if (this.peek() !== undefined) throw new ExpressionError("trailing input");
    return value;
  }

  private parseExpr(depth: number): number {
    if (depth > EXPRESSION_MAX_DEPTH) throw new ExpressionError("too deep");
    let value = this.parseTerm(depth);
    for (;;) {
      const tok = this.peek();
      if (tok?.kind === "op" && (tok.value === "+" || tok.value === "-")) {
        this.consume();
        const rhs = this.parseTerm(depth);
        value = tok.value === "+" ? value + rhs : value - rhs;
      } else {
        return value;
      }
    }
  }

  private parseTerm(depth: number): number {
    let value = this.parseUnary(depth);
    for (;;) {
      const tok = this.peek();
      if (tok?.kind === "op" && (tok.value === "*" || tok.value === "/")) {
        this.consume();
        const rhs = this.parseUnary(depth);
        value = tok.value === "*" ? value * rhs : value / rhs;
      } else {
        return value;
      }
    }
  }

  private parseUnary(depth: number): number {
    if (depth > EXPRESSION_MAX_DEPTH) throw new ExpressionError("too deep");
    const tok = this.peek();
    if (tok?.kind === "op" && (tok.value === "+" || tok.value === "-")) {
      this.consume();
      const value = this.parseUnary(depth + 1);
      return tok.value === "-" ? -value : value;
    }
    if (tok?.kind === "sqrt") {
      this.consume();
      const value = this.parseUnary(depth + 1);
      return Math.sqrt(value);
    }
    return this.parsePower(depth);
  }

  private parsePower(depth: number): number {
    const base = this.parsePrimary(depth);
    const tok = this.peek();
    if (tok?.kind === "op" && tok.value === "^") {
      this.consume();
      const exponent = this.parseUnary(depth + 1);
      return Math.pow(base, exponent);
    }
    return base;
  }

  private parsePrimary(depth: number): number {
    const tok = this.consume();
    if (!tok) throw new ExpressionError("unexpected end");
    if (tok.kind === "number") return tok.value;
    if (tok.kind === "lparen") {
      const value = this.parseExpr(depth + 1);
      const close = this.consume();
      if (close?.kind !== "rparen") throw new ExpressionError("missing paren");
      return value;
    }
    throw new ExpressionError("unexpected token");
  }
}

/** Evaluate a pure arithmetic expression; any invalid input returns null. */
export function evaluateExpression(expr: string): number | null {
  if (typeof expr !== "string") return null;
  const trimmed = expr.trim();
  if (trimmed.length === 0 || trimmed.length > EXPRESSION_MAX_LENGTH) return null;
  try {
    const tokens = tokenize(trimmed);
    if (tokens.length === 0 || tokens.length > EXPRESSION_MAX_TOKENS) return null;
    const value = new Parser(tokens).parse();
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

/** Format a finite number for inline display, or null when unsuitable. */
export function formatEvalNumber(value: number): string | null {
  if (!Number.isFinite(value)) return null;
  const rounded = Number(value.toPrecision(10));
  const text = Object.is(rounded, -0) ? "0" : String(rounded);
  return text.length > 32 ? null : text;
}

/** Convert a trimmed, pure expression prefix into its formatted result. */
export function tryInlineEval(prefix: string): string | null {
  if (typeof prefix !== "string") return null;
  const trimmed = prefix.trim();
  if (trimmed.length === 0 || trimmed.includes("=")) return null;
  const value = evaluateExpression(trimmed);
  if (value === null) return null;
  return formatEvalNumber(value);
}
