import { describe, expect, it } from "vitest";
import type { TraySettingsPatch } from "../ipc/commands";
import {
  TRAY_NEW_DOCUMENT_THROTTLE_MS,
  defaultTraySettings,
  formatTraySettingsError,
  isTraySettingsPatch,
  isTraySettingsView,
  newTrayDocumentDecision,
  parseTraySettingsPreview,
  serializeTraySettingsPreview,
  shouldShowFirstHint,
} from "./tray";

describe("defaultTraySettings", () => {
  it("returns the documented defaults and a fresh object each call", () => {
    const first = defaultTraySettings();
    expect(first).toEqual({
      enabled: true,
      firstHintShown: false,
      trayAvailable: false,
    });
    first.enabled = false;
    expect(defaultTraySettings().enabled).toBe(true);
    expect(defaultTraySettings()).not.toBe(first);
  });
});

describe("isTraySettingsView", () => {
  it("accepts complete views and tolerates extra fields", () => {
    expect(
      isTraySettingsView({
        enabled: false,
        firstHintShown: true,
        trayAvailable: false,
      }),
    ).toBe(true);
    expect(
      isTraySettingsView({
        enabled: true,
        firstHintShown: false,
        trayAvailable: true,
        extra: "ignored",
      }),
    ).toBe(true);
  });

  it("rejects missing or mistyped fields and non-objects", () => {
    for (const value of [
      null,
      undefined,
      "enabled",
      [],
      {},
      { enabled: true, firstHintShown: false },
      { enabled: true, firstHintShown: false, trayAvailable: "yes" },
      { enabled: "true", firstHintShown: false, trayAvailable: true },
      { enabled: true, firstHintShown: 1, trayAvailable: true },
    ]) {
      expect(isTraySettingsView(value)).toBe(false);
    }
  });
});

describe("isTraySettingsPatch", () => {
  it("accepts boolean patches with at least one known field", () => {
    for (const patch of [
      { enabled: true },
      { enabled: false },
      { firstHintShown: true },
      { firstHintShown: false },
      { enabled: false, firstHintShown: true },
    ]) {
      expect(isTraySettingsPatch(patch)).toBe(true);
    }
  });

  it("rejects empty, unknown, mistyped and non-object patches", () => {
    const invalid: unknown[] = [
      null,
      undefined,
      "enabled",
      [],
      {},
      { enabled: "yes" },
      { firstHintShown: 1 },
      { enabled: undefined },
      { firstHintShown: undefined },
      { enabled: true, unknown: true },
      { unknown: true },
      { enabled: true, firstHintShown: true, extra: false },
    ];
    for (const patch of invalid) {
      expect(isTraySettingsPatch(patch)).toBe(false);
    }
    expect(
      isTraySettingsPatch({ enabled: "yes" } as unknown as TraySettingsPatch),
    ).toBe(false);
  });
});

describe("tray settings preview storage", () => {
  it("round-trips the desktop JSON schema", () => {
    const raw = serializeTraySettingsPreview({
      enabled: false,
      firstHintShown: true,
    });
    expect(raw).toBe('{"v":1,"enabled":false,"firstHintShown":true}');
    expect(parseTraySettingsPreview(raw)).toEqual({
      enabled: false,
      firstHintShown: true,
    });
  });

  it("falls back to defaults for empty, invalid and non-object input", () => {
    for (const raw of [
      null,
      "",
      "   ",
      "{bad",
      "null",
      "[]",
      '"text"',
      "42",
      '{"enabled":"yes"}',
      '{"firstHintShown":1}',
      '{"v":1,"enabled":true,"firstHintShown":"no"}',
    ]) {
      expect(parseTraySettingsPreview(raw)).toEqual({
        enabled: true,
        firstHintShown: false,
      });
    }
  });

  it("fills missing fields individually and preserves explicit false", () => {
    expect(parseTraySettingsPreview("{}")).toEqual({
      enabled: true,
      firstHintShown: false,
    });
    expect(parseTraySettingsPreview('{"enabled":false}')).toEqual({
      enabled: false,
      firstHintShown: false,
    });
    expect(parseTraySettingsPreview('{"firstHintShown":true}')).toEqual({
      enabled: true,
      firstHintShown: true,
    });
  });

  it("ignores unknown fields and tolerates missing or newer schema versions", () => {
    expect(
      parseTraySettingsPreview(
        '{"v":1,"enabled":false,"firstHintShown":true,"future":1}',
      ),
    ).toEqual({ enabled: false, firstHintShown: true });
    expect(
      parseTraySettingsPreview('{"enabled":false,"firstHintShown":true}'),
    ).toEqual({ enabled: false, firstHintShown: true });
    expect(
      parseTraySettingsPreview(
        '{"v":2,"enabled":false,"firstHintShown":true,"nested":{"a":1}}',
      ),
    ).toEqual({ enabled: false, firstHintShown: true });
  });
});

describe("shouldShowFirstHint", () => {
  it("shows only while the flag is false", () => {
    expect(shouldShowFirstHint(false)).toBe(true);
    expect(shouldShowFirstHint(true)).toBe(false);
  });
});

describe("newTrayDocumentDecision", () => {
  const base = {
    lastTrayNewAt: 0,
    now: 10_000,
    hasActiveTab: true,
    activeIsBlankUntitled: false,
  };

  it("throttles repeats within 300ms and allows exactly 300ms", () => {
    expect(TRAY_NEW_DOCUMENT_THROTTLE_MS).toBe(300);
    expect(
      newTrayDocumentDecision({
        ...base,
        lastTrayNewAt: 10_000,
        now: 10_299,
      }),
    ).toBe("throttle");
    expect(
      newTrayDocumentDecision({
        ...base,
        lastTrayNewAt: 10_000,
        now: 10_300,
      }),
    ).toBe("create");
  });

  it("does not throttle when no tray event has been recorded yet", () => {
    expect(
      newTrayDocumentDecision({
        ...base,
        lastTrayNewAt: 0,
        now: 1,
      }),
    ).toBe("create");
  });

  it("reuses an active blank untitled tab", () => {
    expect(
      newTrayDocumentDecision({
        ...base,
        lastTrayNewAt: 10_000,
        now: 13_000,
        hasActiveTab: true,
        activeIsBlankUntitled: true,
      }),
    ).toBe("reuse");
  });

  it("creates a new document when there is no active tab or it is not blank untitled", () => {
    expect(
      newTrayDocumentDecision({
        ...base,
        lastTrayNewAt: 10_000,
        now: 13_000,
        hasActiveTab: false,
        activeIsBlankUntitled: true,
      }),
    ).toBe("create");
    expect(
      newTrayDocumentDecision({
        ...base,
        lastTrayNewAt: 10_000,
        now: 13_000,
        hasActiveTab: true,
        activeIsBlankUntitled: false,
      }),
    ).toBe("create");
  });
});

describe("formatTraySettingsError", () => {
  it("returns trimmed messages and falls back for empty or opaque values", () => {
    expect(formatTraySettingsError(new Error(" database locked "))).toBe(
      "database locked",
    );
    expect(formatTraySettingsError(" 磁盘已满 ")).toBe("磁盘已满");
    expect(formatTraySettingsError({ message: " 无法写入 " })).toBe("无法写入");
    expect(formatTraySettingsError(new Error("   "))).toBe("未知错误");
    expect(formatTraySettingsError({})).toBe("未知错误");
    expect(formatTraySettingsError(null)).toBe("null");
  });
});
