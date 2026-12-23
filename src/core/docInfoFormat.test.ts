import { describe, expect, it } from "vitest";
import { formatDocInfo } from "./docInfoFormat";

function localMs(
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
): number {
  return new Date(year, month - 1, day, hour, minute, second).getTime();
}

describe("formatDocInfo", () => {
  it("formats a recent modification as 刚刚 and an absolute creation time", () => {
    const now = localMs(2026, 12, 23, 12, 0, 0);
    const modified = now - 30_000;
    const created = localMs(2025, 1, 2, 3, 4, 5);
    const result = formatDocInfo(created, modified, now);
    expect(result.text).toBe("修改于 刚刚 · 创建于 2025-01-02 03:04");
    expect(result.title).toBe(
      "修改于 2026-12-23 11:59:30 · 创建于 2025-01-02 03:04:05",
    );
  });

  it("uses 今天 / 昨天 for local calendar days and absolute dates otherwise", () => {
    const now = localMs(2026, 12, 23, 12, 0, 0);
    const created = localMs(2026, 1, 2, 3, 4, 0);

    expect(
      formatDocInfo(created, localMs(2026, 12, 23, 9, 5), now).text,
    ).toBe("修改于 今天 09:05 · 创建于 2026-01-02 03:04");
    expect(
      formatDocInfo(created, localMs(2026, 12, 22, 23, 59), now).text,
    ).toBe("修改于 昨天 23:59 · 创建于 2026-01-02 03:04");
    expect(
      formatDocInfo(created, localMs(2026, 12, 20, 8, 0), now).text,
    ).toBe("修改于 2026-12-20 08:00 · 创建于 2026-01-02 03:04");
  });

  it("does not treat exactly one minute as 刚刚", () => {
    const now = localMs(2026, 12, 23, 12, 0, 0);
    const result = formatDocInfo(
      localMs(2026, 12, 1, 0, 0),
      now - 60_000,
      now,
    );
    expect(result.text).toBe("修改于 今天 11:59 · 创建于 2026-12-01 00:00");
  });

  it("handles the yesterday boundary across a year change", () => {
    const now = localMs(2026, 1, 1, 0, 30, 0);
    const result = formatDocInfo(
      localMs(2025, 1, 1, 0, 0),
      localMs(2025, 12, 31, 23, 59),
      now,
    );
    expect(result.text).toBe("修改于 昨天 23:59 · 创建于 2025-01-01 00:00");
  });

  it("shows only the available segment when one timestamp is missing", () => {
    const now = localMs(2026, 12, 23, 12, 0, 0);
    expect(formatDocInfo(null, localMs(2026, 12, 23, 10, 5), now)).toEqual({
      text: "修改于 今天 10:05",
      title: "修改于 2026-12-23 10:05:00 · 创建于 —",
    });
    expect(formatDocInfo(localMs(2025, 1, 2, 3, 4, 5), 0, now)).toEqual({
      text: "创建于 2025-01-02 03:04",
      title: "修改于 — · 创建于 2025-01-02 03:04:05",
    });
  });

  it("falls back to an em dash when both timestamps are missing", () => {
    const now = localMs(2026, 12, 23, 12, 0, 0);
    expect(formatDocInfo(null, undefined, now)).toEqual({
      text: "—",
      title: "修改于 — · 创建于 —",
    });
    expect(formatDocInfo(0, 0, now)).toEqual({
      text: "—",
      title: "修改于 — · 创建于 —",
    });
  });

  it("zero-pads local date and time fields", () => {
    const now = localMs(2026, 1, 1, 0, 0, 0);
    const result = formatDocInfo(
      localMs(2025, 2, 3, 4, 5, 6),
      localMs(2025, 2, 3, 4, 5, 6),
      now,
    );
    expect(result.text).toBe("修改于 2025-02-03 04:05 · 创建于 2025-02-03 04:05");
    expect(result.title).toBe(
      "修改于 2025-02-03 04:05:06 · 创建于 2025-02-03 04:05:06",
    );
  });
});
