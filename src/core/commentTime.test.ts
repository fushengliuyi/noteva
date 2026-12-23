import { describe, expect, it } from "vitest";
import {
  formatCommentDateTime,
  formatCommentTime,
  padCommentTimePart,
} from "./commentTime";

describe("commentTime", () => {
  it("pads time parts", () => {
    expect(padCommentTimePart(0)).toBe("00");
    expect(padCommentTimePart(7)).toBe("07");
    expect(padCommentTimePart(42)).toBe("42");
  });

  it("formats relative values quietly across the minute/hour/day thresholds", () => {
    const base = new Date(2026, 5, 24, 12, 30, 0).getTime();
    expect(formatCommentTime(base + 5000, base)).toBe("刚刚");
    expect(formatCommentTime(base, base)).toBe("刚刚");
    expect(formatCommentTime(base - 59_000, base)).toBe("刚刚");
    expect(formatCommentTime(base - 60_000, base)).toBe("1 分钟前");
    expect(formatCommentTime(base - 59 * 60_000, base)).toBe("59 分钟前");
    expect(formatCommentTime(base - 60 * 60_000, base)).toBe("1 小时前");
    expect(formatCommentTime(base - 23 * 60 * 60_000, base)).toBe("23 小时前");
    expect(formatCommentTime(base - 24 * 60 * 60_000, base)).toBe("06-23 12:30");
  });

  it("uses the full year when the timestamp is from another year", () => {
    const now = new Date(2026, 0, 2, 9, 5, 0).getTime();
    const old = new Date(2025, 11, 31, 23, 59, 0).getTime();
    expect(formatCommentTime(old, now)).toBe("2025-12-31 23:59");
    expect(formatCommentDateTime(old)).toBe("2025-12-31 23:59");
  });
});
