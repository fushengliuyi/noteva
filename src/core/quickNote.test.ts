import { describe, expect, it } from "vitest";
import {
  ACTIONS,
  buildResolvedKeymap,
  DEFAULT_KEYMAP,
  getAction,
  parseChord,
} from "./keybindings";
import {
  DEFAULT_QUICK_NOTE_SETTINGS,
  QUICK_NOTE_CONTENT_MAX_BYTES,
  QUICK_NOTE_DAILY_MAX_BYTES,
  QUICK_NOTE_EVENTS,
  QUICK_NOTE_TITLE_HEADING_MAX_CHARS,
  QUICK_NOTE_TITLE_MAX_CHARS,
  findApplicationConflict,
  formatQuickNoteError,
  formatTargetFolderName,
  isQuickNoteDraftEmpty,
  quickNoteInputError,
  quickNoteStatusSummary,
  shortcutDisplayLabel,
  validateQuickNoteShortcut,
} from "./quickNote";

describe("quick note constants", () => {
  it("matches the persisted default settings and limits", () => {
    expect(DEFAULT_QUICK_NOTE_SETTINGS).toEqual({
      v: 1,
      enabled: false,
      shortcut: "Mod+Alt+N",
      targetDir: null,
      saveMode: "newFile",
    });
    expect(QUICK_NOTE_CONTENT_MAX_BYTES).toBe(1048576);
    expect(QUICK_NOTE_TITLE_MAX_CHARS).toBe(200);
    expect(QUICK_NOTE_TITLE_HEADING_MAX_CHARS).toBe(120);
    expect(QUICK_NOTE_DAILY_MAX_BYTES).toBe(5 * 1024 * 1024);
    expect(QUICK_NOTE_EVENTS).toEqual({
      settingsChanged: "app:quick-note-settings-changed",
      statusChanged: "app:quick-note-status-changed",
      saved: "app:quick-note-saved",
      show: "app:quick-note-show",
    });
  });
});

describe("findApplicationConflict", () => {
  it("returns null for the free default quick-note shortcut", () => {
    expect(findApplicationConflict(DEFAULT_KEYMAP, "Mod+Alt+N")).toBeNull();
  });

  it("reports the first action using a chord with its Chinese label", () => {
    const quickOpen = getAction("view.quickOpen");
    expect(quickOpen).toBeDefined();
    expect(findApplicationConflict(DEFAULT_KEYMAP, "Mod+P")).toEqual({
      actionId: "view.quickOpen",
      label: quickOpen!.label,
    });
    const save = getAction("file.save");
    expect(findApplicationConflict(DEFAULT_KEYMAP, "Mod+S")).toEqual({
      actionId: "file.save",
      label: save!.label,
    });
  });

  it("detects a user rebinding into Mod+Alt+K", () => {
    const keymap = buildResolvedKeymap({ "view.quickOpen": "Mod+Alt+K" });
    expect(findApplicationConflict(keymap, "Mod+Alt+K")).toEqual({
      actionId: "view.quickOpen",
      label: getAction("view.quickOpen")!.label,
    });
    expect(findApplicationConflict(keymap, "Mod+P")).toBeNull();
  });

  it("detects active extra chords but ignores cleared actions", () => {
    const cycle = getAction("tabs.cycle");
    expect(findApplicationConflict(DEFAULT_KEYMAP, "Mod+Shift+Tab")).toEqual({
      actionId: "tabs.cycle",
      label: cycle!.label,
    });
    const cleared = buildResolvedKeymap({ "tabs.cycle": null, "file.save": null });
    expect(findApplicationConflict(cleared, "Mod+Shift+Tab")).toBeNull();
    expect(findApplicationConflict(cleared, "Mod+Tab")).toBeNull();
    expect(findApplicationConflict(cleared, "Mod+S")).toBeNull();
  });
});

describe("validateQuickNoteShortcut", () => {
  const expectFailure = (chord: string) => {
    const result = validateQuickNoteShortcut(chord, DEFAULT_KEYMAP);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    return result;
  };

  it("rejects unparseable candidates as invalid", () => {
    for (const chord of ["Alt+", "NotAChord+Q", "Mod+Alt+"]) {
      const result = expectFailure(chord);
      expect(result.reason).toBe("invalid");
      expect(result.label).toBe("无法识别的组合键");
    }
  });

  it("rejects system reserved chords", () => {
    const result = expectFailure("Alt+F4");
    expect(result.reason).toBe("system");
    expect(result.label).toBe("「Alt+F4」是系统保留快捷键，不能占用");
    expect(expectFailure("Alt+Tab")).toMatchObject({
      reason: "system",
      label: "「Alt+Tab」是系统保留快捷键，不能占用",
    });
  });

  it("rejects fixed keybindings", () => {
    const result = expectFailure("Mod+Shift+V");
    expect(result.reason).toBe("locked");
    expect(result.label).toContain("Ctrl+Shift+V");
    expect(result.label).toContain("纯文本粘贴");
  });

  it("rejects weak chords without Mod/Alt or F1-F12", () => {
    const result = expectFailure("N");
    expect(result.reason).toBe("weak");
    expect(result.label).toBe("全局快捷键必须包含 Ctrl 或 Alt（或使用 F1–F12）");
  });

  it("rejects plugin-unsupported keys", () => {
    for (const chord of ["Mod+Alt+*", "Super+N", "Win+N", "Meta+N"]) {
      const result = expectFailure(chord);
      expect(result.reason).toBe("unsupported");
      expect(result.label).toBe("该快捷键无法注册为全局快捷键，请换一个组合键");
    }
  });

  it("rejects conflicts with app actions and names the action", () => {
    const result = expectFailure("Mod+S");
    const label = getAction("file.save")!.label;
    expect(result).toEqual({
      ok: false,
      reason: "action",
      label: `该快捷键已被「${label}」使用，请先修改或清除那个动作，或换一个组合键`,
    });
  });

  it("accepts free and valid combinations", () => {
    for (const chord of [
      "Mod+Alt+N",
      "Mod+Alt+Shift+N",
      "F9",
      "Mod+Alt+K",
    ]) {
      expect(validateQuickNoteShortcut(chord, DEFAULT_KEYMAP)).toEqual({
        ok: true,
      });
    }
  });

  it("keeps ACTIONS at 42 entries", () => {
    expect(ACTIONS.length).toBe(42);
    expect(parseChord("Mod+Alt+N")).toBe("Mod+Alt+N");
  });
});

describe("formatQuickNoteError", () => {
  it("maps legacy English codes to Chinese", () => {
    expect(
      formatQuickNoteError({
        code: "PATH_OUTSIDE_WORKSPACE",
        message: "Path access denied outside authorized workspace: F:/x",
      }),
    ).toBe("尚未授权该文件夹，请重新选择");
    expect(
      formatQuickNoteError({
        code: "EXTERNAL_CONFLICT",
        message: "External conflict detected",
      }),
    ).toBe("当日日志刚被其他程序修改，请重试");
    const nameConflict = formatQuickNoteError({
      code: "NAME_CONFLICT",
      message: "Too many files with the same name",
    });
    expect(nameConflict).toContain("同名文件过多");
  });

  it("keeps Chinese backend/plain messages intact", () => {
    expect(
      formatQuickNoteError({
        code: "QUICK_NOTE_PERMISSION_DENIED",
        message: "没有写入权限，请检查文件夹权限",
      }),
    ).toBe("没有写入权限，请检查文件夹权限");
    expect(formatQuickNoteError("速记与全局快捷键仅在桌面版可用")).toBe(
      "速记与全局快捷键仅在桌面版可用",
    );
  });

  it("wraps non-Chinese errors without a code", () => {
    expect(formatQuickNoteError(new Error("boom"))).toBe("操作失败：boom");
    expect(formatQuickNoteError({ message: "network down" })).toBe(
      "操作失败：network down",
    );
    expect(formatQuickNoteError({})).toBe("操作失败：未知错误");
  });
});

describe("quick note status and labels", () => {
  const base = { v: 1 as const, targetDir: null, saveMode: "newFile" as const };
  const runtime = (hotkeyActive: boolean, lastError: string | null = null) => ({
    hotkeyActive,
    lastError,
  });

  it("summarizes disabled, active and inactive states", () => {
    expect(
      quickNoteStatusSummary(
        { ...base, enabled: false, shortcut: "Mod+Alt+N" },
        runtime(false),
      ),
    ).toBe("未启用");
    expect(
      quickNoteStatusSummary(
        { ...base, enabled: true, shortcut: "Mod+Alt+N" },
        runtime(true),
      ),
    ).toBe("已启用 · Ctrl+Alt+N");
    expect(
      quickNoteStatusSummary(
        { ...base, enabled: true, shortcut: "Mod+Alt+N" },
        runtime(false, "被占用"),
      ),
    ).toBe("未生效");
    expect(
      quickNoteStatusSummary(
        { ...base, enabled: false, shortcut: null },
        runtime(false),
      ),
    ).toBe("未启用");
  });

  it("formats shortcut display labels through formatChord", () => {
    expect(shortcutDisplayLabel("Mod+Alt+N")).toBe("Ctrl+Alt+N");
    expect(shortcutDisplayLabel(null)).toBe("未设置");
  });

  it("formats target folder names from Windows and POSIX paths", () => {
    expect(formatTargetFolderName("F:/Notes/速记")).toBe("速记");
    expect(formatTargetFolderName("F:\\Notes\\Quick\\")).toBe("Quick");
    expect(formatTargetFolderName("F:/Notes")).toBe("Notes");
    expect(formatTargetFolderName("")).toBe("");
  });
});

describe("draft and input validation", () => {
  it("detects empty draft after trimming", () => {
    expect(isQuickNoteDraftEmpty("", "")).toBe(true);
    expect(isQuickNoteDraftEmpty("  \n", "\t ")).toBe(true);
    expect(isQuickNoteDraftEmpty("t", "")).toBe(false);
    expect(isQuickNoteDraftEmpty("", "body")).toBe(false);
  });

  it("returns null for valid content in both modes", () => {
    expect(quickNoteInputError("", "hello", "newFile")).toBeNull();
    expect(quickNoteInputError("title", "", "append")).toBeNull();
    expect(quickNoteInputError("", "", "newFile")).toEqual({
      kind: "empty",
      message: "没有可保存的内容",
    });
  });

  it("rejects an overlong title or body", () => {
    expect(quickNoteInputError("a".repeat(200), "ok", "newFile")).toBeNull();
    const titleError = quickNoteInputError(
      "a".repeat(201),
      "ok",
      "newFile",
    );
    expect(titleError?.kind).toBe("tooLarge");
    expect(titleError?.message).toContain("标题上限 200 字符");

    expect(
      quickNoteInputError(
        "",
        "x".repeat(QUICK_NOTE_CONTENT_MAX_BYTES),
        "newFile",
      ),
    ).toBeNull();
    const bodyError = quickNoteInputError(
      "",
      "x".repeat(QUICK_NOTE_CONTENT_MAX_BYTES + 1),
      "append",
    );
    expect(bodyError?.kind).toBe("tooLarge");
    expect(bodyError?.message).toBe("速记内容过长（正文上限 1 MiB）");
  });
});
