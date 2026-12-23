import { describe, expect, it } from "vitest";
import { nextHeadingNumber } from "./headingNumber";

describe("nextHeadingNumber", () => {
  it("increments the last segment and keeps the trailing-dot style", () => {
    expect(nextHeadingNumber("1. 概述")).toBe("2. ");
    expect(nextHeadingNumber("1.1 安装")).toBe("1.2 ");
    expect(nextHeadingNumber("1.1. 安装")).toBe("1.2. ");
    expect(nextHeadingNumber("1.2.1 依赖")).toBe("1.2.2 ");
    expect(nextHeadingNumber("1.1.1.1 项")).toBe("1.1.1.2 ");
    expect(nextHeadingNumber("1.1.1.1. 项")).toBe("1.1.1.2. ");
    expect(nextHeadingNumber("1.")).toBe("2. ");
    expect(nextHeadingNumber("1.1")).toBe("1.2 ");
    expect(nextHeadingNumber("1.5 倍速")).toBe("1.6 ");
  });

  it("recognizes a number directly followed by a title", () => {
    expect(nextHeadingNumber("1.概述")).toBe("2. ");
    expect(nextHeadingNumber("2024. 年度计划")).toBe("2025. ");
    expect(nextHeadingNumber("1.5 倍速")).toBe("1.6 ");
  });

  it("preserves zero padding in the incremented segment", () => {
    expect(nextHeadingNumber("01. 前言")).toBe("02. ");
    expect(nextHeadingNumber("09. 结语")).toBe("10. ");
    expect(nextHeadingNumber("1.001 项")).toBe("1.002 ");
    expect(nextHeadingNumber("1.009")).toBe("1.010 ");
  });

  it("allows leading whitespace and trailing text/spaces", () => {
    expect(nextHeadingNumber("  1.1 安装")).toBe("1.2 ");
    expect(nextHeadingNumber("1. 概述  ")).toBe("2. ");
    expect(nextHeadingNumber(" 2024.")).toBe("2025. ");
  });

  it("rejects numbers without a dot, too many segments and malformed forms", () => {
    expect(nextHeadingNumber("")).toBeNull();
    expect(nextHeadingNumber("概述")).toBeNull();
    expect(nextHeadingNumber("1")).toBeNull();
    expect(nextHeadingNumber("1 概述")).toBeNull();
    expect(nextHeadingNumber("1.2.3.4.5 项")).toBeNull();
    expect(nextHeadingNumber("1.2.3.4.5.")).toBeNull();
    expect(nextHeadingNumber("1..2")).toBeNull();
    expect(nextHeadingNumber("1.2.", )).toBe("1.3. ");
    expect(nextHeadingNumber("1.2..3")).toBeNull();
    expect(nextHeadingNumber("１. 概述")).toBeNull();
    expect(nextHeadingNumber("一. 概述")).toBeNull();
    expect(nextHeadingNumber("-1. 概述")).toBeNull();
  });
});
