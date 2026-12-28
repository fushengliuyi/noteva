import { describe, expect, it } from "vitest";
import {
  EXPRESSION_MAX_DEPTH,
  EXPRESSION_MAX_LENGTH,
  EXPRESSION_MAX_TOKENS,
  evaluateExpression,
  formatEvalNumber,
  tryInlineEval,
} from "./expressionEval";

describe("evaluateExpression — grammar and precedence", () => {
  it("evaluates the issue example", () => {
    expect(evaluateExpression("3.14*2.5+144^0.5")).toBe(19.85);
  });

  it.each([
    ["2^10", 1024],
    ["√16+1", 5],
    ["2^3^2", 512],
    ["2^-3", 0.125],
    ["-2^2", -4],
    ["(-2)^2", 4],
    ["√(16+9)", 5],
    ["√(3*3)^2", 9],
    ["(1+2)*3", 9],
    [".5+.5", 1],
    ["+3", 3],
    ["--2", 2],
    ["  1 +  2 * 3  ", 7],
    ["4-1-1", 2],
    ["8/4/2", 1],
  ])("%s → %s", (expr, expected) => {
    expect(evaluateExpression(expr)).toBe(expected);
  });

  it("converges floating point noise via formatting", () => {
    expect(formatEvalNumber(evaluateExpression("0.1+0.2") as number)).toBe("0.3");
  });
});

describe("evaluateExpression — invalid input returns null", () => {
  it.each([
    "1/0",
    "0/0",
    "√-4",
    "2^1024",
    "1+",
    "(1+2",
    "1)",
    "()",
    "1 2",
    "1..2",
    "1.",
    "3*4=12",
    "计算：3*4",
    "3×4",
    "（1+2）",
    '"a"',
    "",
    "   ",
    "1+",
    "÷2",
    "2π",
    "50%",
    "sin(1)",
    "1e3",
    "1,000+1",
  ])("%j → null", (expr) => {
    expect(evaluateExpression(expr)).toBeNull();
  });

  it("enforces length, depth and token limits without throwing", () => {
    const longExpr = "1+".repeat(EXPRESSION_MAX_LENGTH) + "1";
    expect(evaluateExpression(longExpr)).toBeNull();
    const exactMax = "0." + "1".repeat(196) + "+0";
    expect(exactMax.length).toBe(EXPRESSION_MAX_LENGTH);
    expect(evaluateExpression(exactMax)).not.toBeNull();
    expect(evaluateExpression(exactMax + "0")).toBeNull();
    expect(
      evaluateExpression("(".repeat(EXPRESSION_MAX_DEPTH + 1) + "1" + ")".repeat(EXPRESSION_MAX_DEPTH + 1)),
    ).toBeNull();
    expect(evaluateExpression("(".repeat(EXPRESSION_MAX_DEPTH) + "1" + ")".repeat(EXPRESSION_MAX_DEPTH))).toBe(1);
    expect(evaluateExpression("-".repeat(EXPRESSION_MAX_DEPTH + 1) + "1")).toBeNull();
    expect(evaluateExpression(Array(EXPRESSION_MAX_TOKENS + 1).fill("1").join("+"))).toBeNull();
  });

  it("never throws on arbitrary strings", () => {
    expect(() => evaluateExpression("\u0000(((√√--^")).not.toThrow();
    expect(evaluateExpression("\u0000(((√√--^")).toBeNull();
  });
});

describe("formatEvalNumber", () => {
  it("formats clean numbers with up to 10 significant digits", () => {
    expect(formatEvalNumber(19.85)).toBe("19.85");
    expect(formatEvalNumber(1024)).toBe("1024");
    expect(formatEvalNumber(4 - 4)).toBe("0");
    expect(formatEvalNumber(-0)).toBe("0");
    expect(formatEvalNumber(0.1 + 0.2)).toBe("0.3");
    expect(formatEvalNumber(1 / 3)).toBe("0.3333333333");
    expect(formatEvalNumber(123456789012)).toBe("123456789000");
    expect(formatEvalNumber(1e21)).toBe("1e+21");
    expect(formatEvalNumber(1e-30)).toBe("1e-30");
  });

  it("returns null for non-finite values", () => {
    expect(formatEvalNumber(NaN)).toBeNull();
    expect(formatEvalNumber(Infinity)).toBeNull();
    expect(formatEvalNumber(-Infinity)).toBeNull();
  });
});

describe("tryInlineEval", () => {
  it("accepts trimmed pure expressions and ignores whitespace", () => {
    expect(tryInlineEval("3.14*2.5+144^0.5")).toBe("19.85");
    expect(tryInlineEval("  2^10  ")).toBe("1024");
  });

  it("rejects empty input, existing equals and non-expressions", () => {
    expect(tryInlineEval("")).toBeNull();
    expect(tryInlineEval("   ")).toBeNull();
    expect(tryInlineEval("3*4=12")).toBeNull();
    expect(tryInlineEval("3*4=")).toBeNull();
    expect(tryInlineEval("a=b")).toBeNull();
    expect(tryInlineEval("长度 3*4")).toBeNull();
  });
});
