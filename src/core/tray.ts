import type { TraySettingsPatch, TraySettingsView } from "../ipc/commands";

/** Tray "new document" events closer together than this are ignored. */
export const TRAY_NEW_DOCUMENT_THROTTLE_MS = 300;

export function defaultTraySettings(): TraySettingsView {
  return { enabled: true, firstHintShown: false, trayAvailable: false };
}

export function isTraySettingsView(value: unknown): value is TraySettingsView {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.enabled === "boolean" &&
    typeof record.firstHintShown === "boolean" &&
    typeof record.trayAvailable === "boolean"
  );
}

export function isTraySettingsPatch(value: unknown): value is TraySettingsPatch {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  for (const [key, field] of Object.entries(record)) {
    if (key !== "enabled" && key !== "firstHintShown") return false;
    if (typeof field !== "boolean") return false;
  }
  return Object.keys(record).length > 0;
}

export interface TraySettingsPreviewValues {
  enabled: boolean;
  firstHintShown: boolean;
}

const DEFAULT_PREVIEW_VALUES: TraySettingsPreviewValues = {
  enabled: true,
  firstHintShown: false,
};

/**
 * Browser-preview storage uses the same document shape as the desktop
 * `tray.settings` key. Bad JSON or wrong field types fall back to the defaults.
 */
export function parseTraySettingsPreview(
  raw: string | null,
): TraySettingsPreviewValues {
  if (!raw || raw.trim() === "") return { ...DEFAULT_PREVIEW_VALUES };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return { ...DEFAULT_PREVIEW_VALUES };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ...DEFAULT_PREVIEW_VALUES };
  }
  const record = parsed as Record<string, unknown>;
  if (record.enabled !== undefined && typeof record.enabled !== "boolean") {
    return { ...DEFAULT_PREVIEW_VALUES };
  }
  if (
    record.firstHintShown !== undefined &&
    typeof record.firstHintShown !== "boolean"
  ) {
    return { ...DEFAULT_PREVIEW_VALUES };
  }
  return {
    enabled: record.enabled ?? DEFAULT_PREVIEW_VALUES.enabled,
    firstHintShown:
      record.firstHintShown ?? DEFAULT_PREVIEW_VALUES.firstHintShown,
  };
}

export function serializeTraySettingsPreview(
  settings: TraySettingsPreviewValues,
): string {
  return JSON.stringify({
    v: 1,
    enabled: settings.enabled,
    firstHintShown: settings.firstHintShown,
  });
}

export function shouldShowFirstHint(firstHintShown: boolean): boolean {
  return !firstHintShown;
}

export interface TrayNewDocumentInput {
  lastTrayNewAt: number;
  now: number;
  hasActiveTab: boolean;
  activeIsBlankUntitled: boolean;
}

export type TrayNewDocumentDecision = "throttle" | "reuse" | "create";

export function newTrayDocumentDecision(
  input: TrayNewDocumentInput,
): TrayNewDocumentDecision {
  if (
    input.lastTrayNewAt > 0 &&
    input.now - input.lastTrayNewAt < TRAY_NEW_DOCUMENT_THROTTLE_MS
  ) {
    return "throttle";
  }
  if (input.hasActiveTab && input.activeIsBlankUntitled) return "reuse";
  return "create";
}

export function formatTraySettingsError(error: unknown): string {
  if (error instanceof Error) {
    return error.message.trim() || "未知错误";
  }
  if (typeof error === "string") return error.trim() || "未知错误";
  if (error && typeof error === "object" && "message" in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message.trim()) return message.trim();
  }
  const text = String(error);
  return text && text !== "[object Object]" ? text : "未知错误";
}
