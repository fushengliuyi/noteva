/**
 * Pure helpers and constants for the quiet quick-note window (#64).
 *
 * This module has no React or DOM dependencies beyond `TextEncoder` so the
 * same rules can be unit-tested in isolation and reused by the second entry
 * and the main-window settings panel.
 */

import {
  ACTIONS,
  classifyStatic,
  fixedBindingLabel,
  formatChord,
  parseChord,
  type Chord,
  type ResolvedKeymap,
} from "./keybindings";
import type {
  QuickNoteSaveMode,
  QuickNoteSettings,
  QuickNoteRuntimeStatus,
} from "../ipc/commands";

export const QUICK_NOTE_DRAFT_DEBOUNCE_MS = 400;
export const QUICK_NOTE_EMPTY_HINT_MS = 1500;

export const QUICK_NOTE_CONTENT_MAX_BYTES = 1048576;
export const QUICK_NOTE_TITLE_MAX_CHARS = 200;
export const QUICK_NOTE_TITLE_HEADING_MAX_CHARS = 120;
export const QUICK_NOTE_DAILY_MAX_BYTES = 5 * 1024 * 1024;

export const DEFAULT_QUICK_NOTE_SETTINGS: QuickNoteSettings = Object.freeze({
  v: 1,
  enabled: false,
  shortcut: "Mod+Alt+N",
  targetDir: null,
  saveMode: "newFile",
});

export const DEFAULT_QUICK_NOTE_RUNTIME_STATUS: QuickNoteRuntimeStatus =
  Object.freeze({
    hotkeyActive: false,
    lastError: null,
  });

export const QUICK_NOTE_EVENTS = Object.freeze({
  settingsChanged: "app:quick-note-settings-changed",
  statusChanged: "app:quick-note-status-changed",
  saved: "app:quick-note-saved",
  show: "app:quick-note-show",
});

export type QuickNoteShortcutFailureReason =
  | "invalid"
  | "system"
  | "locked"
  | "weak"
  | "action"
  | "unsupported";

export type QuickNoteShortcutValidation =
  | { ok: true }
  | {
      ok: false;
      reason: QuickNoteShortcutFailureReason;
      label: string;
    };

export interface QuickNoteActionConflict {
  actionId: string;
  label: string;
}

export interface QuickNoteInputError {
  kind: "empty" | "tooLarge";
  message: string;
}

const UNSUPPORTED_SHORTCUT_TOKENS = new Set([
  "super",
  "win",
  "meta",
  "cmd",
  "command",
  "os",
]);

function hasUnsupportedShortcutToken(candidate: string): boolean {
  const tokens = candidate.split("+").map((token) => token.trim().toLowerCase());
  if (tokens.length === 0) return false;
  const key = tokens[tokens.length - 1];
  if (key === "*" || UNSUPPORTED_SHORTCUT_TOKENS.has(key)) return true;
  return tokens
    .slice(0, -1)
    .some((token) => UNSUPPORTED_SHORTCUT_TOKENS.has(token));
}

/**
 * Find any app action (out of the 40 registered actions) currently using
 * `chord`, regardless of scope. Unlike `findConflict` this does not ignore an
 * unknown action id via an early return.
 */
export function findApplicationConflict(
  keymap: ResolvedKeymap,
  chord: Chord,
): QuickNoteActionConflict | null {
  const canonical = parseChord(chord) ?? chord;
  for (const action of ACTIONS) {
    const effective = keymap.effective[action.id];
    if (effective === canonical) {
      return { actionId: action.id, label: action.label };
    }
    if ((keymap.extras[action.id] ?? []).includes(canonical)) {
      return { actionId: action.id, label: action.label };
    }
  }
  return null;
}

export function validateQuickNoteShortcut(
  candidate: string,
  keymap: ResolvedKeymap,
): QuickNoteShortcutValidation {
  const raw = typeof candidate === "string" ? candidate.trim() : "";
  // Plugin-unsupported keys (bare `*`, Super/Win/Meta) must be rejected even
  // before `parseChord`, because `parseChord` only understands Mod/Alt/Shift.
  if (hasUnsupportedShortcutToken(raw)) {
    return {
      ok: false,
      reason: "unsupported",
      label: "该快捷键无法注册为全局快捷键，请换一个组合键",
    };
  }
  const canonical = parseChord(raw);
  if (!canonical) {
    return { ok: false, reason: "invalid", label: "无法识别的组合键" };
  }
  const rejection = classifyStatic("quickNote.toggle", canonical);
  if (rejection) {
    switch (rejection.code) {
      case "invalid":
        return { ok: false, reason: "invalid", label: "无法识别的组合键" };
      case "system":
        return {
          ok: false,
          reason: "system",
          label: `「${formatChord(rejection.chord)}」是系统保留快捷键，不能占用`,
        };
      case "locked":
        return {
          ok: false,
          reason: "locked",
          label: `「${formatChord(rejection.chord)}」已被固定键位「${fixedBindingLabel(rejection.fixedId)}」占用`,
        };
      case "weak":
        return {
          ok: false,
          reason: "weak",
          label: "全局快捷键必须包含 Ctrl 或 Alt（或使用 F1–F12）",
        };
    }
  }
  const conflict = findApplicationConflict(keymap, canonical);
  if (conflict) {
    return {
      ok: false,
      reason: "action",
      label: `该快捷键已被「${conflict.label}」使用，请先修改或清除那个动作，或换一个组合键`,
    };
  }
  return { ok: true };
}

interface QuickNoteErrorShape {
  code?: string;
  message?: string;
}

function quickNoteErrorShape(error: unknown): QuickNoteErrorShape {
  if (typeof error === "string") return { message: error };
  if (error && typeof error === "object") {
    const record = error as Record<string, unknown>;
    return {
      code: typeof record.code === "string" ? record.code : undefined,
      message: typeof record.message === "string" ? record.message : undefined,
    };
  }
  return {};
}

const QUICK_NOTE_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  PATH_OUTSIDE_WORKSPACE: "尚未授权该文件夹，请重新选择",
  EXTERNAL_CONFLICT: "当日日志刚被其他程序修改，请重试",
  NAME_CONFLICT: "同名文件过多，无法自动重命名",
};

const CJK_PATTERN = /[\u3400-\u9fff]/;

function hasChinese(text: string): boolean {
  return CJK_PATTERN.test(text);
}

export function formatQuickNoteError(error: unknown): string {
  const { code, message } = quickNoteErrorShape(error);
  const trimmed = message?.trim() ?? "";
  if (code && Object.prototype.hasOwnProperty.call(QUICK_NOTE_ERROR_MESSAGES, code)) {
    return QUICK_NOTE_ERROR_MESSAGES[code];
  }
  if (trimmed) {
    if (hasChinese(trimmed) || code) return trimmed;
    return `操作失败：${trimmed}`;
  }
  if (code) return code;
  return "操作失败：未知错误";
}

export function quickNoteStatusSummary(
  settings: QuickNoteSettings,
  runtime: QuickNoteRuntimeStatus,
): string {
  if (!settings.enabled) return "未启用";
  if (!runtime.hotkeyActive || settings.shortcut === null) return "未生效";
  return `已启用 · ${formatChord(settings.shortcut)}`;
}

export function isQuickNoteDraftEmpty(title: string, body: string): boolean {
  return title.trim() === "" && body.trim() === "";
}

export function quickNoteInputError(
  title: string,
  body: string,
  mode: QuickNoteSaveMode,
): QuickNoteInputError | null {
  void mode;
  if (isQuickNoteDraftEmpty(title, body)) {
    return { kind: "empty", message: "没有可保存的内容" };
  }
  if (Array.from(title).length > QUICK_NOTE_TITLE_MAX_CHARS) {
    return {
      kind: "tooLarge",
      message: `速记内容过长（标题上限 ${QUICK_NOTE_TITLE_MAX_CHARS} 字符）`,
    };
  }
  if (new TextEncoder().encode(body).length > QUICK_NOTE_CONTENT_MAX_BYTES) {
    return { kind: "tooLarge", message: "速记内容过长（正文上限 1 MiB）" };
  }
  return null;
}

export function formatTargetFolderName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/u, "");
  if (!trimmed) return path;
  const parts = trimmed.split(/[\\/]+/u).filter(Boolean);
  if (parts.length === 0) return path;
  return parts[parts.length - 1];
}

export function shortcutDisplayLabel(chord: Chord | null): string {
  if (chord === null) return "未设置";
  return formatChord(chord) || chord;
}
