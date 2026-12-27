/**
 * Appearance state, persistence, custom-theme reconciliation and multi-window
 * sync (PRD §6.4–§6.6 / §7 / §8.6). One hook per window; `App.tsx` owns the
 * instance and passes the derived state to `StatusBar` and the modals.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import {
  APPEARANCE_MIRROR_KEY,
  CUSTOM_THEME_CACHE_KEY,
  LEGACY_THEME_KEY,
} from "../app/appSupport";
import { confirmAction } from "../components/ConfirmDialog";
import type { ToastType } from "../core/toastStore";
import {
  DEFAULT_APPEARANCE,
  isBuiltinPreset,
  isValidThemeId,
  legacyThemeFromAppearance,
  normalizeAppearance,
  parseThemeCss,
  presetLabel,
  resolveColorScheme,
  suggestThemeId,
  type AppearanceSettings,
  type ColorMode,
  type CustomThemeFileInfo,
  type CustomThemeListing,
  type CustomThemeSource,
  type IgnoredThemeFile,
  type ResolvedColorScheme,
  type ThemeChangedPayload,
  type ThemeIssue,
  type ThemeParseFailure,
  type ThemeParseResult,
} from "../core/theme";
import {
  applyAppearanceToDocument,
  clearCustomStyle,
  collectThemeTokensFromDocument,
  getSystemPrefersDark,
  readMirroredAppearance,
  setCustomStyle,
} from "../core/themeDom";
import { ipc } from "../ipc/bridge";

export type AppearanceToast = (
  message: string,
  action?: { label: string; onClick: () => void } | null,
  options?: { type?: ToastType; detail?: string; duration?: number },
) => void;

export const APPEARANCE_DESKTOP_ONLY = "自定义 CSS 主题仅在桌面版可用";

interface CachedParse {
  sha256: string;
  modifiedMs: number;
  result: ThemeParseResult;
}

interface RefreshOptions {
  /** Toast used when the persisted custom preset no longer exists. */
  missingMessage?: "removed" | "not-exist" | null;
  /** Whether a missing custom preset should be written back to AppData. */
  persistHeal?: boolean;
}

export interface SaveThemeResult {
  ok: boolean;
  error?: string;
  info?: CustomThemeFileInfo;
}

interface ThemeErrorShape {
  code?: string;
  message?: string;
}

function errorShape(err: unknown): ThemeErrorShape {
  if (typeof err === "string") return { message: err };
  if (err instanceof Error) {
    const shape = err as Error & { code?: unknown };
    return {
      code: typeof shape.code === "string" ? shape.code : undefined,
      message: err.message,
    };
  }
  if (err && typeof err === "object") {
    const record = err as Record<string, unknown>;
    return {
      code: typeof record.code === "string" ? record.code : undefined,
      message: typeof record.message === "string" ? record.message : undefined,
    };
  }
  return {};
}

function errorText(err: unknown, fallback: string): string {
  return errorShape(err).message || fallback;
}

function readFailureResult(err: unknown): ThemeParseFailure {
  const { code, message } = errorShape(err);
  const text = message || "读取主题文件失败";
  if (code === "THEME_TOO_LARGE") {
    return { ok: false, reason: "too-large", message: text };
  }
  if (code === "THEME_INVALID_ENCODING") {
    return { ok: false, reason: "invalid-encoding", message: text };
  }
  return { ok: false, reason: "read-error", message: text };
}

function displayNameFromCache(cache: Map<string, CachedParse>, id: string): string {
  const entry = cache.get(id);
  if (entry && entry.result.ok) {
    const name = entry.result.meta.name;
    if (typeof name === "string" && name.trim()) return name.trim();
  }
  return id;
}

function writeMirror(settings: AppearanceSettings, resolved: ResolvedColorScheme): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(
      APPEARANCE_MIRROR_KEY,
      JSON.stringify({ v: 1, preset: settings.preset, colorScheme: settings.colorScheme }),
    );
    localStorage.setItem(LEGACY_THEME_KEY, legacyThemeFromAppearance(settings, resolved));
  } catch {
    // Storage may be unavailable (privacy mode / quota); ignore (B-19).
  }
}

function writeThemeCache(id: string, sha256: string, css: string): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(CUSTOM_THEME_CACHE_KEY, JSON.stringify({ id, sha256, css }));
  } catch {
    // ignore
  }
}

function removeThemeCache(): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.removeItem(CUSTOM_THEME_CACHE_KEY);
  } catch {
    // ignore
  }
}

export function useAppearance(showToast: AppearanceToast) {
  const [settings, setSettings] = useState<AppearanceSettings>(() =>
    readMirroredAppearance(),
  );
  const [effectivePreset, setEffectivePreset] = useState<string>(
    () => readMirroredAppearance().preset,
  );
  const [resolved, setResolved] = useState<ResolvedColorScheme>(() => {
    const initial = readMirroredAppearance();
    return resolveColorScheme(initial.colorScheme, getSystemPrefersDark());
  });
  const [customThemes, setCustomThemes] = useState<CustomThemeFileInfo[]>([]);
  const [ignored, setIgnored] = useState<IgnoredThemeFile[]>([]);
  const [parsed, setParsed] = useState<Map<string, ThemeParseResult>>(() => new Map());
  const [activeIssues, setActiveIssues] = useState<ThemeIssue[]>([]);
  const [activeIssueTotal, setActiveIssueTotal] = useState(0);
  const [activeResolved, setActiveResolved] = useState(true);
  const [activeThemeId, setActiveThemeId] = useState<string | null>(null);
  const [fallbackReason, setFallbackReason] = useState<string | null>(null);

  const settingsRef = useRef(settings);
  const fallbackRef = useRef<string | null>(null);
  const activeThemeIdRef = useRef<string | null>(null);
  const cacheRef = useRef<Map<string, CachedParse>>(new Map());
  const themesRef = useRef<CustomThemeFileInfo[]>([]);
  const ownWriteInFlightRef = useRef(0);
  const ownWriteUntilRef = useRef(0);
  const showToastRef = useRef(showToast);
  showToastRef.current = showToast;

  const beginOwnWrite = useCallback(() => {
    ownWriteInFlightRef.current += 1;
  }, []);

  const endOwnWrite = useCallback(() => {
    ownWriteInFlightRef.current = Math.max(0, ownWriteInFlightRef.current - 1);
    ownWriteUntilRef.current = Date.now() + 1000;
  }, []);

  /**
   * Apply `input` to state + DOM: resolve color scheme, pick the active custom
   * theme result (with fallbacks), inject/clear the singleton style element,
   * update the cache and mirror keys.
   */
  const applyState = useCallback(
    (
      input: AppearanceSettings,
      options: { mirror?: boolean } = {},
    ): {
      settings: AppearanceSettings;
      resolved: ResolvedColorScheme;
      effectivePreset: string;
      fallbackReason: string | null;
      activeThemeId: string | null;
    } => {
      const normalized = normalizeAppearance(input);
      const systemDark = getSystemPrefersDark();
      const resolvedScheme = resolveColorScheme(normalized.colorScheme, systemDark);
      const preset = normalized.preset;
      const builtin = isBuiltinPreset(preset);
      const entry = cacheRef.current.get(preset);

      let effective = preset;
      let reason: string | null = null;
      let activeId: string | null = null;
      let issues: ThemeIssue[] = [];
      let issueTotal = 0;
      let ok = true;
      let injectCss: string | null = null;
      let cachePayload: { id: string; sha256: string; css: string } | null = null;

      if (builtin) {
        if (entry) {
          if (entry.result.ok) {
            activeId = preset;
            issues = entry.result.issues;
            issueTotal = entry.result.issueTotal;
            injectCss = entry.result.css;
            cachePayload = { id: preset, sha256: entry.sha256, css: entry.result.css };
          } else {
            // Invalid override file: use the built-in preset untouched.
            ok = false;
          }
        }
      } else if (entry) {
        if (entry.result.ok) {
          activeId = preset;
          issues = entry.result.issues;
          issueTotal = entry.result.issueTotal;
          injectCss = entry.result.css;
          cachePayload = { id: preset, sha256: entry.sha256, css: entry.result.css };
        } else {
          effective = "paper";
          reason = entry.result.message || "主题文件无法加载";
          ok = false;
        }
      } else {
        // Missing custom preset; callers self-heal before reaching this path.
        effective = "paper";
        ok = false;
      }

      applyAppearanceToDocument(
        { preset: effective, colorScheme: normalized.colorScheme },
        systemDark,
      );
      if (injectCss !== null) {
        setCustomStyle(injectCss);
      } else {
        clearCustomStyle();
      }
      if (cachePayload) {
        writeThemeCache(cachePayload.id, cachePayload.sha256, cachePayload.css);
      } else {
        removeThemeCache();
      }
      if (options.mirror !== false) {
        writeMirror(normalized, resolvedScheme);
      }

      settingsRef.current = normalized;
      fallbackRef.current = reason;
      activeThemeIdRef.current = activeId;

      setSettings(normalized);
      setEffectivePreset(effective);
      setResolved(resolvedScheme);
      setFallbackReason(reason);
      setActiveThemeId(activeId);
      setActiveIssues(issues);
      setActiveIssueTotal(issueTotal);
      setActiveResolved(ok);

      return {
        settings: normalized,
        resolved: resolvedScheme,
        effectivePreset: effective,
        fallbackReason: reason,
        activeThemeId: activeId,
      };
    },
    [],
  );

  const persistApply = useCallback(
    async (next: AppearanceSettings): Promise<boolean> => {
      const normalized = normalizeAppearance(next);
      let saved: AppearanceSettings | null = null;
      try {
        const result = await ipc.setAppearanceSettings(normalized);
        saved = normalizeAppearance(result);
      } catch (err) {
        console.warn("保存外观设置失败", err);
        showToastRef.current("外观设置保存失败", null, { type: "error" });
      }
      // B-20: keep the in-memory selection even when persistence fails.
      applyState(saved ?? normalized, { mirror: true });
      return saved !== null;
    },
    [applyState],
  );

  const refreshThemes = useCallback(
    async (options: RefreshOptions = {}): Promise<boolean> => {
      if (!ipc.isDesktopRuntime) return false;
      let listing: CustomThemeListing;
      try {
        listing = await ipc.listCustomThemes();
      } catch (err) {
        console.warn("读取自定义主题列表失败", err);
        return false;
      }
      if (!listing || !Array.isArray(listing.themes)) {
        return false;
      }
      const prevCache = cacheRef.current;
      const nextCache = new Map<string, CachedParse>();
      for (const info of listing.themes) {
        const existing = prevCache.get(info.id);
        if (existing && existing.sha256 === info.sha256) {
          nextCache.set(info.id, existing);
          continue;
        }
        try {
          const source = await ipc.readCustomTheme(info.id);
          const result = parseThemeCss(source.css, info.id);
          nextCache.set(info.id, {
            sha256: source.sha256 || info.sha256,
            modifiedMs: typeof source.modifiedMs === "number" ? source.modifiedMs : info.modifiedMs,
            result,
          });
        } catch (err) {
          nextCache.set(info.id, {
            sha256: info.sha256,
            modifiedMs: info.modifiedMs,
            result: readFailureResult(err),
          });
        }
      }
      cacheRef.current = nextCache;
      themesRef.current = listing.themes;
      setCustomThemes(listing.themes);
      setIgnored(Array.isArray(listing.ignored) ? listing.ignored : []);
      setParsed(
        new Map(
          Array.from(nextCache, ([id, entry]) => [id, entry.result] as const),
        ),
      );

      const current = settingsRef.current;
      const currentId = current.preset;
      const builtin = isBuiltinPreset(currentId);
      const prevEntry = prevCache.get(currentId);
      const nextEntry = nextCache.get(currentId);

      if (!builtin && !nextEntry) {
        // The selected custom theme disappeared (deleted externally).
        const name =
          prevEntry && prevEntry.result.ok && prevEntry.result.meta.name
            ? prevEntry.result.meta.name
            : currentId;
        const healed: AppearanceSettings = {
          preset: "paper",
          colorScheme: current.colorScheme,
        };
        if (options.persistHeal !== false) {
          try {
            await ipc.setAppearanceSettings(healed);
          } catch (err) {
            console.warn("写入外观设置失败", err);
          }
        }
        applyState(healed, { mirror: true });
        const message =
          options.missingMessage === "removed"
            ? `自定义主题「${name}」已被移除，已切换回宣纸白`
            : `自定义主题「${currentId}」不存在，已切换回宣纸白`;
        showToastRef.current(message, null, { type: "warning" });
        return true;
      }

      const changed =
        prevEntry === undefined
          ? nextEntry !== undefined
          : nextEntry === undefined || prevEntry.sha256 !== nextEntry.sha256;
      if (!changed) return true;

      const wasFallback = fallbackRef.current !== null;
      applyState(current, { mirror: true });
      if (!builtin && nextEntry && !nextEntry.result.ok && !wasFallback) {
        const reason = nextEntry.result.message || "主题文件无法加载";
        showToastRef.current(`当前主题已回退为宣纸白：${reason}`, null, {
          type: "warning",
        });
      }
      return true;
    },
    [applyState],
  );

  const refreshCustomThemes = useCallback(
    (options?: RefreshOptions): Promise<boolean> =>
      refreshThemes(options ?? { missingMessage: "removed" }),
    [refreshThemes],
  );

  const refreshRef = useRef(refreshThemes);
  refreshRef.current = refreshThemes;
  const applyStateRef = useRef(applyState);
  applyStateRef.current = applyState;

  const setPreset = useCallback(
    async (preset: string): Promise<boolean> => {
      if (!isValidThemeId(preset)) return false;
      const current = settingsRef.current;
      return persistApply({ preset, colorScheme: current.colorScheme });
    },
    [persistApply],
  );

  const setColorScheme = useCallback(
    async (colorScheme: ColorMode): Promise<boolean> => {
      const current = settingsRef.current;
      return persistApply({ preset: current.preset, colorScheme });
    },
    [persistApply],
  );

  const resetAppearance = useCallback(async (): Promise<boolean> => {
    const ok = await persistApply({ ...DEFAULT_APPEARANCE });
    if (ok) showToastRef.current("已恢复默认外观");
    return ok;
  }, [persistApply]);

  const saveTheme = useCallback(
    async (
      id: string,
      css: string,
      options: { apply?: boolean } = {},
    ): Promise<SaveThemeResult> => {
      if (!ipc.isDesktopRuntime) {
        return { ok: false, error: APPEARANCE_DESKTOP_ONLY };
      }
      beginOwnWrite();
      let info: CustomThemeFileInfo;
      try {
        info = await ipc.saveCustomTheme(id, css);
      } catch (err) {
        endOwnWrite();
        const message = errorText(err, "保存主题失败");
        showToastRef.current(message, null, { type: "error" });
        return { ok: false, error: message };
      }
      endOwnWrite();
      await refreshThemes({ missingMessage: "removed" });
      if (options.apply) {
        const current = settingsRef.current;
        await persistApply({ preset: id, colorScheme: current.colorScheme });
      }
      const name = displayNameFromCache(cacheRef.current, id);
      showToastRef.current(`已保存主题「${name}」`);
      return { ok: true, info };
    },
    [beginOwnWrite, endOwnWrite, persistApply, refreshThemes],
  );

  const importTheme = useCallback(async (): Promise<boolean> => {
    if (!ipc.isDesktopRuntime) return false;
    beginOwnWrite();
    let path: string | null = null;
    try {
      path = await ipc.pickThemeCssFile();
    } catch (err) {
      endOwnWrite();
      showToastRef.current(errorText(err, "选择主题文件失败"), null, {
        type: "error",
      });
      return false;
    }
    if (!path) {
      endOwnWrite();
      return false;
    }
    const fileName = path.split(/[\\/]/).pop() ?? path;
    const id = suggestThemeId(fileName);
    const exists =
      themesRef.current.some((theme) => theme.id === id) || cacheRef.current.has(id);
    if (exists) {
      const confirmed = await confirmAction({
        title: "覆盖已存在的主题",
        message: `将覆盖已存在的主题「${id}」，继续？`,
      });
      if (!confirmed) {
        endOwnWrite();
        return false;
      }
    }
    try {
      await ipc.importThemeCss(path, id);
    } catch (err) {
      endOwnWrite();
      showToastRef.current(errorText(err, "导入主题失败"), null, {
        type: "error",
      });
      return false;
    }
    endOwnWrite();
    await refreshThemes({ missingMessage: "removed" });
    const current = settingsRef.current;
    await persistApply({ preset: id, colorScheme: current.colorScheme });
    showToastRef.current(`已导入主题「${id}」并应用`);
    return true;
  }, [beginOwnWrite, endOwnWrite, persistApply, refreshThemes]);

  const deleteTheme = useCallback(
    async (id: string): Promise<boolean> => {
      if (!ipc.isDesktopRuntime) return false;
      const builtin = isBuiltinPreset(id);
      const name = displayNameFromCache(cacheRef.current, id);
      const confirmed = await confirmAction({
        title: "删除自定义主题",
        message: `删除自定义主题「${name}」？此操作不可撤销。`,
        destructive: true,
      });
      if (!confirmed) return false;
      beginOwnWrite();
      try {
        await ipc.deleteCustomTheme(id);
      } catch (err) {
        endOwnWrite();
        showToastRef.current(errorText(err, "删除主题失败"), null, {
          type: "error",
        });
        return false;
      }
      endOwnWrite();
      const wasActive = settingsRef.current.preset === id;
      if (wasActive && !builtin) {
        const healed: AppearanceSettings = {
          preset: "paper",
          colorScheme: settingsRef.current.colorScheme,
        };
        try {
          await ipc.setAppearanceSettings(healed);
        } catch (err) {
          console.warn("写入外观设置失败", err);
        }
        applyState(healed, { mirror: true });
        await refreshThemes({ missingMessage: "removed", persistHeal: false });
        showToastRef.current(`已删除主题「${name}」，已切换回宣纸白`);
        return true;
      }
      await refreshThemes({ missingMessage: "removed", persistHeal: false });
      if (wasActive && builtin) {
        showToastRef.current(`已删除自定义覆盖，恢复内置「${presetLabel(id)}」`);
      }
      return true;
    },
    [applyState, beginOwnWrite, endOwnWrite, refreshThemes],
  );

  const readThemeSource = useCallback(
    async (id: string): Promise<CustomThemeSource | null> => {
      if (!ipc.isDesktopRuntime) return null;
      try {
        return await ipc.readCustomTheme(id);
      } catch (err) {
        showToastRef.current(errorText(err, "读取主题失败"), null, {
          type: "error",
        });
        return null;
      }
    },
    [],
  );

  const openThemesDir = useCallback(async (): Promise<void> => {
    if (!ipc.isDesktopRuntime) return;
    try {
      await ipc.openThemesDir();
    } catch (err) {
      showToastRef.current(errorText(err, "打开主题文件夹失败"), null, {
        type: "error",
      });
    }
  }, []);

  const reloadThemes = useCallback(async (): Promise<void> => {
    if (!ipc.isDesktopRuntime) return;
    const ok = await refreshThemes({ missingMessage: "removed" });
    if (ok) showToastRef.current("已重新加载主题");
  }, [refreshThemes]);

  const themeDisplayName = useCallback(
    (id: string): string => displayNameFromCache(cacheRef.current, id),
    [],
  );

  const getActiveExportThemeStyle = useCallback((): string => {
    const tokenStyle = collectThemeTokensFromDocument();
    const activeId = activeThemeIdRef.current;
    const entry = activeId ? cacheRef.current.get(activeId) : undefined;
    const customCss =
      entry && entry.result.ok ? entry.result.css.trim() : "";
    if (tokenStyle && customCss) return `${tokenStyle}\n${customCss}`;
    return tokenStyle || customCss;
  }, []);

  const handleThemeChanged = useCallback(
    async (payload: ThemeChangedPayload): Promise<void> => {
      if (!payload || typeof payload !== "object") return;
      if (payload.kind === "appearance") {
        if (!payload.settings) return;
        const next = normalizeAppearance(payload.settings);
        if (!isBuiltinPreset(next.preset) && !cacheRef.current.has(next.preset)) {
          await refreshThemes({ missingMessage: "removed" });
          if (!cacheRef.current.has(next.preset)) {
            const healed: AppearanceSettings = {
              preset: "paper",
              colorScheme: next.colorScheme,
            };
            try {
              await ipc.setAppearanceSettings(healed);
            } catch (err) {
              console.warn("写入外观设置失败", err);
            }
            applyState(healed, { mirror: true });
            showToastRef.current(
              `自定义主题「${next.preset}」不存在，已切换回宣纸白`,
              null,
              { type: "warning" },
            );
            return;
          }
        }
        const priorFallback = fallbackRef.current;
        const outcome = applyState(next, { mirror: true });
        if (outcome.fallbackReason && !priorFallback) {
          showToastRef.current(
            `当前主题已回退为宣纸白：${outcome.fallbackReason}`,
            null,
            { type: "warning" },
          );
        }
        return;
      }
      if (payload.kind === "themes") {
        await refreshThemes({ missingMessage: "removed" });
      }
    },
    [applyState, refreshThemes],
  );
  const handleThemeChangedRef = useRef(handleThemeChanged);
  handleThemeChangedRef.current = handleThemeChanged;

  // Boot reconciliation (PRD §7.3 steps 3–5).
  useEffect(() => {
    let cancelled = false;
    const boot = async (): Promise<void> => {
      let stored: AppearanceSettings | null = null;
      let gotStored = false;
      try {
        const raw = await ipc.getAppearanceSettings();
        gotStored = true;
        stored = raw === null ? null : normalizeAppearance(raw);
      } catch (err) {
        console.warn("读取外观设置失败", err);
      }
      if (cancelled) return;
      // PRD §7.3 step 6: on any IPC failure stay on the bootstrap mirror /
      // default state — never applyState, clear the valid theme cache, write
      // settings or show a fallback toast.
      if (!gotStored) return;
      const desired = stored ?? normalizeAppearance(readMirroredAppearance());
      if (stored === null) {
        try {
          await ipc.setAppearanceSettings(desired);
        } catch (err) {
          console.warn("写入迁移外观设置失败", err);
        }
        if (cancelled) return;
      }
      const priorSettings = settingsRef.current;
      settingsRef.current = desired;
      if (ipc.isDesktopRuntime) {
        const refreshed = await refreshThemes({ missingMessage: "not-exist" });
        if (cancelled) return;
        if (!refreshed) {
          // Keep the bootstrap mirror state untouched: no applyState, no
          // cache removal, no fallback toast, no settings self-heal write.
          settingsRef.current = priorSettings;
          console.warn("刷新自定义主题失败，保持启动镜像状态");
          return;
        }
      }
      applyState(settingsRef.current, { mirror: true });
    };
    void boot();
    return () => {
      cancelled = true;
    };
  }, [applyState, refreshThemes]);

  // app:theme-changed broadcast subscription (no echo writes).
  useEffect(() => {
    if (!ipc.isDesktopRuntime) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void Promise.resolve(
      ipc.onThemeChanged((payload) => {
        void handleThemeChangedRef.current(payload);
      }),
    )
      .then((fn) => {
        if (disposed) {
          try {
            fn();
          } catch {
            // ignore
          }
          return;
        }
        unlisten = fn;
      })
      .catch((err) => {
        console.warn("订阅主题变更失败", err);
      });
    return () => {
      disposed = true;
      if (unlisten) {
        try {
          unlisten();
        } catch {
          // ignore
        }
      }
    };
  }, []);

  // System color-scheme changes only affect `system` mode; no IPC/emit.
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    let media: MediaQueryList;
    try {
      media = window.matchMedia("(prefers-color-scheme: dark)");
    } catch {
      return;
    }
    const onChange = () => {
      const current = settingsRef.current;
      if (current.colorScheme !== "system") return;
      applyStateRef.current(current, { mirror: true });
    };
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", onChange);
      return () => media.removeEventListener("change", onChange);
    }
    if (typeof media.addListener === "function") {
      media.addListener(onChange);
      return () => media.removeListener(onChange);
    }
    return undefined;
  }, []);

  // Focus-triggered refresh with 300 ms debounce (PRD §6.4).
  useEffect(() => {
    if (!ipc.isDesktopRuntime || typeof window === "undefined") return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onFocus = () => {
      if (ownWriteInFlightRef.current > 0) return;
      if (Date.now() < ownWriteUntilRef.current) return;
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        if (ownWriteInFlightRef.current > 0) return;
        if (Date.now() < ownWriteUntilRef.current) return;
        void refreshRef.current({ missingMessage: "removed" });
      }, 300);
    };
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      if (timer !== null) clearTimeout(timer);
    };
  }, []);

  // Optional cross-tab preview sync via the mirror key.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onStorage = (event: StorageEvent) => {
      if (event.key !== APPEARANCE_MIRROR_KEY || !event.newValue) return;
      try {
        const raw = JSON.parse(event.newValue) as unknown;
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
        const record = raw as Record<string, unknown>;
        const presetOk = typeof record.preset === "string" && isValidThemeId(record.preset);
        const modeOk =
          record.colorScheme === "light" ||
          record.colorScheme === "dark" ||
          record.colorScheme === "system";
        if (!presetOk || !modeOk) return;
        applyStateRef.current(normalizeAppearance(record), { mirror: false });
      } catch {
        // ignore malformed mirror updates
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const customNotice = fallbackReason
    ? `当前主题已回退为宣纸白：${fallbackReason}`
    : null;

  return {
    settings,
    effectivePreset,
    resolved,
    customThemes,
    ignored,
    parsed,
    activeIssues,
    activeIssueTotal,
    activeResolved,
    activeThemeId,
    fallbackReason,
    customNotice,
    isDesktop: ipc.isDesktopRuntime,
    setPreset,
    setColorScheme,
    resetAppearance,
    saveTheme,
    importTheme,
    deleteTheme,
    readThemeSource,
    openThemesDir,
    reloadThemes,
    refreshCustomThemes,
    themeDisplayName,
    getActiveExportThemeStyle,
    handleThemeChanged,
  };
}

export type UseAppearanceResult = ReturnType<typeof useAppearance>;
