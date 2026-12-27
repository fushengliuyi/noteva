/**
 * DOM side of the appearance system: `<html>` attribute writes, the singleton
 * custom-theme `<style>` element (textContent only) and the synchronous
 * first-paint bootstrap (PRD §3.4 / §5.6 / §7.3).
 */

import {
  APPEARANCE_MIRROR_KEY,
  CUSTOM_THEME_CACHE_KEY,
  LEGACY_THEME_KEY,
} from "../app/appSupport";
import {
  DEFAULT_APPEARANCE,
  THEME_EXPORT_TOKENS,
  buildExportThemeStyle,
  isValidThemeId,
  migrateLegacyTheme,
  normalizeAppearance,
  parseThemeCss,
  resolveColorScheme,
  type AppearanceSettings,
  type ResolvedColorScheme,
} from "./theme";

export const CUSTOM_STYLE_ELEMENT_ID = "noteva-custom-theme";

/** Guarded `matchMedia` — missing API or thrown errors resolve to false. */
export function getSystemPrefersDark(): boolean {
  try {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return false;
    }
    return window.matchMedia("(prefers-color-scheme: dark)").matches === true;
  } catch {
    return false;
  }
}

/**
 * Write `data-theme`, `data-color-scheme` (resolved light/dark, never
 * `system`) and `data-color-mode` (UI only) onto `<html>`.
 */
export function applyAppearanceToDocument(
  settings: AppearanceSettings,
  systemDark: boolean,
  doc: Document = document,
): ResolvedColorScheme {
  const normalized = normalizeAppearance(settings);
  const resolved = resolveColorScheme(normalized.colorScheme, systemDark);
  const root = doc.documentElement;
  root.setAttribute("data-theme", normalized.preset);
  root.setAttribute("data-color-scheme", resolved);
  root.setAttribute("data-color-mode", normalized.colorScheme);
  return resolved;
}

/** Inject normalized custom CSS through the singleton style element. */
export function setCustomStyle(css: string, doc: Document = document): HTMLStyleElement {
  let element = doc.getElementById(CUSTOM_STYLE_ELEMENT_ID) as HTMLStyleElement | null;
  if (!element) {
    element = doc.createElement("style");
    element.id = CUSTOM_STYLE_ELEMENT_ID;
    (doc.head ?? doc.documentElement).appendChild(element);
  }
  element.textContent = css;
  return element;
}

export function clearCustomStyle(doc: Document = document): void {
  const element = doc.getElementById(CUSTOM_STYLE_ELEMENT_ID) as HTMLStyleElement | null;
  if (element) element.textContent = "";
}

function readStorage(key: string): string | null {
  try {
    if (typeof localStorage === "undefined") return null;
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function removeStorage(key: string): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.removeItem(key);
  } catch {
    // ignore
  }
}

/**
 * Read the mirrored appearance from localStorage (PRD §3.4):
 * `noteva-appearance` JSON `{v:1, preset, colorScheme}` if valid, else the
 * legacy `noteva-theme` key migrated through §3.4's mapping, else defaults.
 */
export function readMirroredAppearance(): AppearanceSettings {
  const mirrorRaw = readStorage(APPEARANCE_MIRROR_KEY);
  if (mirrorRaw) {
    try {
      const parsed = JSON.parse(mirrorRaw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        const colorOk =
          record.colorScheme === "light" ||
          record.colorScheme === "dark" ||
          record.colorScheme === "system";
        const presetOk = typeof record.preset === "string" && isValidThemeId(record.preset);
        if (colorOk && presetOk) {
          return normalizeAppearance(record);
        }
      }
    } catch {
      // Fall through to the legacy key.
    }
  }
  const legacy = readStorage(LEGACY_THEME_KEY);
  return migrateLegacyTheme(legacy);
}

interface CachedThemePayload {
  id: string;
  sha256: string;
  css: string;
}

function readCachedTheme(): CachedThemePayload | null {
  const raw = readStorage(CUSTOM_THEME_CACHE_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (
      typeof record.id === "string" &&
      typeof record.sha256 === "string" &&
      typeof record.css === "string"
    ) {
      return { id: record.id, sha256: record.sha256, css: record.css };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Synchronous pre-render bootstrap (PRD §7.3 step 1): migrate/read settings,
 * write the html attributes, then inject the cached custom CSS only after it
 * passes `parseThemeCss` again. A tampered cache is dropped (key removed) and
 * never injected (E-13 / B-34).
 */
export function bootstrapAppearance(doc: Document = document): AppearanceSettings {
  const settings = readMirroredAppearance();
  const systemDark = getSystemPrefersDark();
  applyAppearanceToDocument(settings, systemDark, doc);

  const rawCache = readStorage(CUSTOM_THEME_CACHE_KEY);
  if (rawCache === null) {
    clearCustomStyle(doc);
    return settings;
  }
  const cached = readCachedTheme();
  if (!cached) {
    removeStorage(CUSTOM_THEME_CACHE_KEY);
    clearCustomStyle(doc);
    return settings;
  }
  if (cached.id !== settings.preset) {
    // Cache belongs to another theme; nothing to inject for the current one.
    clearCustomStyle(doc);
    return settings;
  }
  const parsed = parseThemeCss(cached.css, cached.id);
  if (!parsed.ok) {
    removeStorage(CUSTOM_THEME_CACHE_KEY);
    clearCustomStyle(doc);
    return settings;
  }
  setCustomStyle(parsed.css, doc);
  return settings;
}

/**
 * Collect the current theme token values from computed style for the
 * standalone HTML export (PRD §9.1). Empty values are skipped.
 */
export function collectThemeTokensFromDocument(doc: Document = document): string {
  if (typeof window === "undefined" || typeof window.getComputedStyle !== "function") {
    return "";
  }
  let computed: CSSStyleDeclaration;
  try {
    computed = window.getComputedStyle(doc.documentElement);
  } catch {
    return "";
  }
  if (!computed || typeof computed.getPropertyValue !== "function") return "";
  const tokens: Record<string, string> = {};
  for (const name of THEME_EXPORT_TOKENS) {
    const value = computed.getPropertyValue(name);
    const trimmed = typeof value === "string" ? value.trim() : "";
    if (!trimmed) continue;
    tokens[name] = trimmed;
  }
  return buildExportThemeStyle(tokens);
}

export { DEFAULT_APPEARANCE };
