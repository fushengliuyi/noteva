import { describe, expect, it } from "vitest";
import type { TrashEntry } from "../ipc/commands";
import {
  filterAndSortTrash,
  formatTrashDeletedAt,
  formatTrashSize,
  shouldRunDailyCleanup,
  trashErrorMessage,
  trashLocalDay,
  trashRemainingLabel,
} from "./trashUtils";

function entry(overrides: Partial<TrashEntry>): TrashEntry {
  return {
    id: "id-1",
    displayName: "note.md",
    originalPath: "F:/Notes/note.md",
    kind: "file",
    rootPath: "F:/Notes",
    deletedAt: 1_000,
    expiresAt: 2_000,
    sizeBytes: 100,
    childCount: 0,
    payloadMissing: false,
    canRestoreInPlace: true,
    ...overrides,
  };
}

describe("formatTrashSize", () => {
  it("formats zero, bytes, KB, MB and GB boundaries", () => {
    expect(formatTrashSize(0)).toBe("0 B");
    expect(formatTrashSize(-5)).toBe("0 B");
    expect(formatTrashSize(1023)).toBe("1023 B");
    expect(formatTrashSize(1024)).toBe("1.0 KB");
    expect(formatTrashSize(1536)).toBe("1.5 KB");
    expect(formatTrashSize(1024 * 1024)).toBe("1.00 MB");
    expect(formatTrashSize(1024 * 1024 * 1.5)).toBe("1.50 MB");
    expect(formatTrashSize(1024 * 1024 * 1024)).toBe("1.00 GB");
  });
});

describe("trashRemainingLabel", () => {
  const now = 1_000_000_000;
  const day = 86_400_000;

  it("reports never when expiry is null", () => {
    expect(trashRemainingLabel(null, now)).toBe("不自动清理");
  });

  it("reports expired at and below the boundary", () => {
    expect(trashRemainingLabel(now, now)).toBe("已过期");
    expect(trashRemainingLabel(now - 1, now)).toBe("已过期");
  });

  it("reports less than one day, then rounds whole days up", () => {
    expect(trashRemainingLabel(now + 1, now)).toBe("不足 1 天");
    expect(trashRemainingLabel(now + day - 1, now)).toBe("不足 1 天");
    expect(trashRemainingLabel(now + day, now)).toBe("剩余 1 天");
    expect(trashRemainingLabel(now + day + 1, now)).toBe("剩余 2 天");
    expect(trashRemainingLabel(now + day * 7, now)).toBe("剩余 7 天");
  });
});

describe("formatTrashDeletedAt and local day", () => {
  it("formats local YYYY-MM-DD HH:mm with zero padding", () => {
    const ms = new Date(2026, 0, 2, 3, 4, 5).getTime();
    expect(formatTrashDeletedAt(ms)).toBe("2026-01-02 03:04");
    expect(trashLocalDay(new Date(ms))).toBe("2026-01-02");
  });
});

describe("shouldRunDailyCleanup", () => {
  it("runs on first launch and when the local day changes", () => {
    expect(shouldRunDailyCleanup(null, "2026-12-24")).toBe(true);
    expect(shouldRunDailyCleanup("", "2026-12-24")).toBe(true);
    expect(shouldRunDailyCleanup("2026-12-23", "2026-12-24")).toBe(true);
    expect(shouldRunDailyCleanup("2026-12-24", "2026-12-24")).toBe(false);
    expect(shouldRunDailyCleanup("2026-12-24", "")).toBe(false);
  });
});

describe("filterAndSortTrash", () => {
  const entries = [
    entry({ id: "a", displayName: "Alpha.md", originalPath: "F:/Notes/Project/Alpha.md", deletedAt: 100 }),
    entry({ id: "b", displayName: "Beta.txt", originalPath: "F:/Notes/Beta.txt", deletedAt: 300 }),
    entry({ id: "c", displayName: "Gamma.md", originalPath: "F:/Notes/Project/Gamma.md", deletedAt: 200 }),
    entry({ id: "d", displayName: "Delta.md", originalPath: "F:/Other/Delta.md", deletedAt: 300 }),
  ];

  it("filters display name and original path case-insensitively", () => {
    expect(filterAndSortTrash(entries, "PROJECT", "newest").map((e) => e.id)).toEqual(["c", "a"]);
    expect(filterAndSortTrash(entries, "beta", "newest").map((e) => e.id)).toEqual(["b"]);
    expect(filterAndSortTrash(entries, "  ", "newest")).toHaveLength(4);
  });

  it("sorts newest or oldest first and keeps equal times stable", () => {
    expect(filterAndSortTrash(entries, "", "newest").map((e) => e.id)).toEqual(["b", "d", "c", "a"]);
    expect(filterAndSortTrash(entries, "", "oldest").map((e) => e.id)).toEqual(["a", "c", "b", "d"]);
    const copy = [...entries];
    filterAndSortTrash(copy, "", "oldest");
    expect(copy.map((e) => e.id)).toEqual(["a", "b", "c", "d"]);
  });
});

describe("trashErrorMessage", () => {
  it("prefers the backend raw message", () => {
    expect(
      trashErrorMessage({ code: "TRASH_IO_ERROR", message: "回收站操作失败：文件被占用" }, "删除失败"),
    ).toBe("回收站操作失败：文件被占用");
    expect(trashErrorMessage(new Error("自定义失败"), "删除失败")).toBe("自定义失败");
  });

  it("maps known error codes when no raw message exists", () => {
    expect(trashErrorMessage({ code: "TRASH_CONFLICT" }, "还原失败")).toBe(
      "目标位置同名项目过多，无法自动重命名",
    );
    expect(trashErrorMessage({ code: "TRASH_NOT_FOUND", message: "" }, "操作失败")).toBe(
      "回收站条目不存在或已被删除",
    );
  });

  it("falls back for unknown or empty errors", () => {
    expect(trashErrorMessage({ code: "SOMETHING_ELSE" }, "删除失败")).toBe("删除失败");
    expect(trashErrorMessage(null, "删除失败")).toBe("删除失败");
  });
});
