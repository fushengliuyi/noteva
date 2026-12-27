// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  APPEARANCE_MIRROR_KEY,
  CUSTOM_THEME_CACHE_KEY,
  LEGACY_THEME_KEY,
} from "../app/appSupport";
import {
  parseThemeCss,
  type AppearanceSettings,
  type CustomThemeFileInfo,
  type ThemeChangedPayload,
} from "../core/theme";
import {
  CUSTOM_STYLE_ELEMENT_ID,
  applyAppearanceToDocument,
  setCustomStyle,
} from "../core/themeDom";
import { APPEARANCE_DESKTOP_ONLY, useAppearance, type UseAppearanceResult } from "./useAppearance";

const mocks = vi.hoisted(() => ({
  handlers: [] as Array<(payload: ThemeChangedPayload) => void>,
  confirmAction: vi.fn(),
  showToast: vi.fn(),
  ipc: {
    isDesktopRuntime: true,
    getAppearanceSettings: vi.fn(),
    setAppearanceSettings: vi.fn(),
    listCustomThemes: vi.fn(),
    readCustomTheme: vi.fn(),
    saveCustomTheme: vi.fn(),
    importThemeCss: vi.fn(),
    pickThemeCssFile: vi.fn(),
    deleteCustomTheme: vi.fn(),
    openThemesDir: vi.fn(),
    onThemeChanged: vi.fn(),
  },
}));

vi.mock("../ipc/bridge", () => ({ ipc: mocks.ipc }));
vi.mock("../components/ConfirmDialog", () => ({ confirmAction: mocks.confirmAction }));

interface MediaStub {
  media: MediaQueryList;
  matchMedia: ReturnType<typeof vi.fn>;
  listeners: Set<() => void>;
  setMatches(next: boolean): void;
  emitChange(): void;
}

function createMatchMedia(initial: boolean): MediaStub {
  const listeners = new Set<() => void>();
  const media = {
    matches: initial,
    media: "(prefers-color-scheme: dark)",
    addEventListener: vi.fn((type: string, listener: () => void) => {
      if (type === "change") listeners.add(listener);
    }),
    removeEventListener: vi.fn((type: string, listener: () => void) => {
      if (type === "change") listeners.delete(listener);
    }),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  } as unknown as MediaQueryList;
  const stub: MediaStub = {
    media,
    matchMedia: vi.fn(() => media),
    listeners,
    setMatches(next: boolean) {
      (media as unknown as { matches: boolean }).matches = next;
    },
    emitChange() {
      for (const listener of [...listeners]) listener();
    },
  };
  return stub;
}

let media: MediaStub;
let root: Root | null = null;
let container: HTMLDivElement | null = null;
let current: UseAppearanceResult | null = null;

function api(): UseAppearanceResult {
  if (!current) throw new Error("hook not mounted");
  return current;
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

async function mountAppearance(): Promise<UseAppearanceResult> {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  function Harness() {
    current = useAppearance(mocks.showToast);
    return null;
  }
  await act(async () => {
    root!.render(createElement(Harness));
    await flush();
  });
  return api();
}

function fileInfo(
  id: string,
  sha256: string,
  extra: Partial<CustomThemeFileInfo> = {},
): CustomThemeFileInfo {
  return {
    id,
    fileName: `${id}.css`,
    sizeBytes: 100,
    modifiedMs: 10,
    sha256,
    ...extra,
  };
}

interface ThemeFile {
  info: CustomThemeFileInfo;
  css: string;
  ignored?: Array<{ fileName: string; reason: string }>;
}

function setThemeFiles(files: ThemeFile[]): void {
  mocks.ipc.listCustomThemes.mockResolvedValue({
    themes: files.map((file) => file.info),
    ignored: files.flatMap((file) => file.ignored ?? []),
  });
  mocks.ipc.readCustomTheme.mockImplementation(async (id: string) => {
    const file = files.find((entry) => entry.info.id === id);
    if (!file) throw new Error(`missing theme ${id}`);
    return {
      id: file.info.id,
      css: file.css,
      sha256: file.info.sha256,
      sizeBytes: file.info.sizeBytes,
      modifiedMs: file.info.modifiedMs,
    };
  });
}

function setMirror(settings: AppearanceSettings): void {
  localStorage.setItem(
    APPEARANCE_MIRROR_KEY,
    JSON.stringify({ v: 1, preset: settings.preset, colorScheme: settings.colorScheme }),
  );
}

function customStyle(): HTMLStyleElement | null {
  return document.getElementById(CUSTOM_STYLE_ELEMENT_ID) as HTMLStyleElement | null;
}

function attrs(): { theme: string | null; scheme: string | null; mode: string | null } {
  return {
    theme: document.documentElement.getAttribute("data-theme"),
    scheme: document.documentElement.getAttribute("data-color-scheme"),
    mode: document.documentElement.getAttribute("data-color-mode"),
  };
}

function setSelected(
  preset: string,
  css: string,
  sha = "sha-1",
  extra: Partial<CustomThemeFileInfo> = {},
): ThemeFile[] {
  return [{ info: fileInfo(preset, sha, extra), css }];
}

const VALID_THEME_CSS = "/* noteva-theme name: 我的主题 */\nh1 { color: red; }";
const THEME_BLUE_CSS = "h1 { color: blue; }";

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("data-color-scheme");
  document.documentElement.removeAttribute("data-color-mode");
  customStyle()?.remove();
  document.body.innerHTML = "";
  current = null;

  mocks.handlers.length = 0;
  mocks.showToast.mockReset();
  mocks.confirmAction.mockReset().mockResolvedValue(true);

  mocks.ipc.isDesktopRuntime = true;
  mocks.ipc.getAppearanceSettings.mockReset().mockResolvedValue(null);
  mocks.ipc.setAppearanceSettings.mockReset().mockImplementation(async (settings) => settings);
  mocks.ipc.listCustomThemes.mockReset().mockResolvedValue({ themes: [], ignored: [] });
  mocks.ipc.readCustomTheme.mockReset().mockRejectedValue(new Error("unexpected read"));
  mocks.ipc.saveCustomTheme.mockReset();
  mocks.ipc.importThemeCss.mockReset();
  mocks.ipc.pickThemeCssFile.mockReset().mockResolvedValue(null);
  mocks.ipc.deleteCustomTheme.mockReset().mockResolvedValue(undefined);
  mocks.ipc.openThemesDir.mockReset().mockResolvedValue(undefined);
  mocks.ipc.onThemeChanged.mockReset().mockImplementation(async (handler) => {
    mocks.handlers.push(handler);
    return () => {
      const index = mocks.handlers.indexOf(handler);
      if (index >= 0) mocks.handlers.splice(index, 1);
    };
  });

  media = createMatchMedia(false);
  vi.stubGlobal("matchMedia", media.matchMedia);
});

afterEach(async () => {
  if (root) {
    const mounted = root;
    root = null;
    await act(async () => {
      mounted.unmount();
      await flush();
    });
  }
  container?.remove();
  container = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  customStyle()?.remove();
  document.body.innerHTML = "";
});

// ---------------------------------------------------------------------------
// Boot reconciliation (PRD §7.3 steps 3-6)
// ---------------------------------------------------------------------------

describe("boot reconciliation", () => {
  it("Some: adopts stored settings over mirror, writes mirror and applies DOM", async () => {
    localStorage.setItem(LEGACY_THEME_KEY, "night");
    setMirror({ preset: "mist", colorScheme: "dark" });
    mocks.ipc.getAppearanceSettings.mockResolvedValue({
      preset: "craft",
      colorScheme: "system",
    });

    const result = await mountAppearance();
    expect(mocks.ipc.getAppearanceSettings).toHaveBeenCalledTimes(1);
    expect(mocks.ipc.setAppearanceSettings).not.toHaveBeenCalled();
    expect(mocks.ipc.listCustomThemes).toHaveBeenCalledTimes(1);
    expect(result.settings).toEqual({ preset: "craft", colorScheme: "system" });
    expect(result.effectivePreset).toBe("craft");
    expect(result.resolved).toBe("light");
    expect(result.activeResolved).toBe(true);
    expect(result.isDesktop).toBe(true);
    expect(attrs()).toEqual({ theme: "craft", scheme: "light", mode: "system" });
    expect(JSON.parse(localStorage.getItem(APPEARANCE_MIRROR_KEY) ?? "{}")).toEqual({
      v: 1,
      preset: "craft",
      colorScheme: "system",
    });
    expect(localStorage.getItem(LEGACY_THEME_KEY)).toBe("paper");
  });

  it("None: migrates the mirror settings and persists them once", async () => {
    localStorage.setItem(LEGACY_THEME_KEY, "mist");
    setMirror({ preset: "craft", colorScheme: "dark" });
    mocks.ipc.getAppearanceSettings.mockResolvedValue(null);

    const result = await mountAppearance();
    expect(mocks.ipc.setAppearanceSettings).toHaveBeenCalledTimes(1);
    expect(mocks.ipc.setAppearanceSettings).toHaveBeenCalledWith({
      preset: "craft",
      colorScheme: "dark",
    });
    expect(mocks.ipc.listCustomThemes).toHaveBeenCalledTimes(1);
    expect(result.settings).toEqual({ preset: "craft", colorScheme: "dark" });
    expect(attrs()).toEqual({ theme: "craft", scheme: "dark", mode: "dark" });
    expect(JSON.parse(localStorage.getItem(APPEARANCE_MIRROR_KEY) ?? "{}")).toEqual({
      v: 1,
      preset: "craft",
      colorScheme: "dark",
    });
    expect(localStorage.getItem(LEGACY_THEME_KEY)).toBe("night");
  });

  it("None with empty storage migrates defaults", async () => {
    mocks.ipc.getAppearanceSettings.mockResolvedValue(null);
    const result = await mountAppearance();
    expect(mocks.ipc.setAppearanceSettings).toHaveBeenCalledWith({
      preset: "paper",
      colorScheme: "light",
    });
    expect(result.settings).toEqual({ preset: "paper", colorScheme: "light" });
    expect(attrs()).toEqual({ theme: "paper", scheme: "light", mode: "light" });
  });

  it("browser preview (non-desktop) skips theme listing and subscriptions", async () => {
    mocks.ipc.isDesktopRuntime = false;
    mocks.ipc.getAppearanceSettings.mockResolvedValue({
      preset: "mist",
      colorScheme: "system",
    });
    media.setMatches(true);

    const result = await mountAppearance();
    expect(result.isDesktop).toBe(false);
    expect(mocks.ipc.listCustomThemes).not.toHaveBeenCalled();
    expect(mocks.ipc.onThemeChanged).not.toHaveBeenCalled();
    expect(attrs()).toEqual({ theme: "mist", scheme: "dark", mode: "system" });
  });

  it("keeps the bootstrap mirror state, cache and injected style when listing themes fails", async () => {
    setMirror({ preset: "demo", colorScheme: "light" });
    const parsed = parseThemeCss(VALID_THEME_CSS, "demo");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    applyAppearanceToDocument({ preset: "demo", colorScheme: "light" }, false);
    setCustomStyle(parsed.css);
    localStorage.setItem(
      CUSTOM_THEME_CACHE_KEY,
      JSON.stringify({ id: "demo", sha256: "sha-demo", css: parsed.css }),
    );
    mocks.ipc.getAppearanceSettings.mockResolvedValue({
      preset: "demo",
      colorScheme: "light",
    });
    mocks.ipc.listCustomThemes.mockRejectedValueOnce(new Error("list boom"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await mountAppearance();
    expect(mocks.ipc.getAppearanceSettings).toHaveBeenCalledTimes(1);
    expect(mocks.ipc.listCustomThemes).toHaveBeenCalledTimes(1);
    expect(result.settings).toEqual({ preset: "demo", colorScheme: "light" });
    expect(result.effectivePreset).toBe("demo");
    expect(result.fallbackReason).toBeNull();
    expect(attrs()).toEqual({ theme: "demo", scheme: "light", mode: "light" });
    expect(customStyle()?.textContent).toBe(parsed.css);
    expect(localStorage.getItem(CUSTOM_THEME_CACHE_KEY)).not.toBeNull();
    expect(mocks.ipc.setAppearanceSettings).not.toHaveBeenCalled();
    expect(mocks.showToast).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
  });

  it("keeps the bootstrap mirror state and cache when reading stored settings fails", async () => {
    setMirror({ preset: "demo", colorScheme: "light" });
    const parsed = parseThemeCss(VALID_THEME_CSS, "demo");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    applyAppearanceToDocument({ preset: "demo", colorScheme: "light" }, false);
    setCustomStyle(parsed.css);
    localStorage.setItem(
      CUSTOM_THEME_CACHE_KEY,
      JSON.stringify({ id: "demo", sha256: "sha-demo", css: parsed.css }),
    );
    mocks.ipc.getAppearanceSettings.mockRejectedValueOnce(new Error("get boom"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await mountAppearance();
    expect(result.settings).toEqual({ preset: "demo", colorScheme: "light" });
    expect(result.effectivePreset).toBe("demo");
    expect(attrs()).toEqual({ theme: "demo", scheme: "light", mode: "light" });
    expect(customStyle()?.textContent).toBe(parsed.css);
    expect(localStorage.getItem(CUSTOM_THEME_CACHE_KEY)).not.toBeNull();
    expect(mocks.ipc.setAppearanceSettings).not.toHaveBeenCalled();
    expect(mocks.ipc.listCustomThemes).not.toHaveBeenCalled();
    expect(mocks.showToast).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
  });

  it("self-heals a stored custom preset that no longer exists", async () => {
    mocks.ipc.getAppearanceSettings.mockResolvedValue({
      preset: "gone-theme",
      colorScheme: "dark",
    });
    setThemeFiles([]);

    const result = await mountAppearance();
    expect(mocks.ipc.setAppearanceSettings).toHaveBeenCalledWith({
      preset: "paper",
      colorScheme: "dark",
    });
    expect(result.settings).toEqual({ preset: "paper", colorScheme: "dark" });
    expect(attrs()).toEqual({ theme: "paper", scheme: "dark", mode: "dark" });
    expect(mocks.showToast).toHaveBeenCalledWith(
      "自定义主题「gone-theme」不存在，已切换回宣纸白",
      null,
      { type: "warning" },
    );
  });

  it("falls back with a banner when the stored custom theme file is invalid", async () => {
    mocks.ipc.getAppearanceSettings.mockResolvedValue({
      preset: "my-theme",
      colorScheme: "light",
    });
    setThemeFiles(setSelected("my-theme", "h1 { background: url(x); }"));

    const result = await mountAppearance();
    const reason =
      "自定义主题不允许 url() 资源引用（第 1 行）；图片请使用文档自身资源，主题只改样式";
    expect(result.settings).toEqual({ preset: "my-theme", colorScheme: "light" });
    expect(result.effectivePreset).toBe("paper");
    expect(result.fallbackReason).toBe(reason);
    expect(result.customNotice).toBe(`当前主题已回退为宣纸白：${reason}`);
    expect(attrs()).toEqual({ theme: "paper", scheme: "light", mode: "light" });
    expect(customStyle()?.textContent ?? "").toBe("");
    expect(mocks.ipc.setAppearanceSettings).not.toHaveBeenCalled();
    expect(mocks.showToast).toHaveBeenCalledWith(
      `当前主题已回退为宣纸白：${reason}`,
      null,
      { type: "warning" },
    );
  });

  it("injects a valid custom theme, caches it and exposes export style", async () => {
    mocks.ipc.getAppearanceSettings.mockResolvedValue({
      preset: "my-theme",
      colorScheme: "dark",
    });
    setThemeFiles(setSelected("my-theme", VALID_THEME_CSS, "sha-1"));
    const getComputedStyle = vi.spyOn(window, "getComputedStyle").mockReturnValue({
      getPropertyValue: vi.fn((name: string) => {
        if (name === "--bg-canvas") return " #fcfcfb ";
        if (name === "--font-sans") return "Inter";
        return "";
      }),
    } as unknown as CSSStyleDeclaration);

    const result = await mountAppearance();
    const parsed = parseThemeCss(VALID_THEME_CSS, "my-theme");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(result.effectivePreset).toBe("my-theme");
    expect(result.activeThemeId).toBe("my-theme");
    expect(result.customThemes).toHaveLength(1);
    expect(result.parsed.get("my-theme")).toEqual(parsed);
    expect(result.activeResolved).toBe(true);
    expect(attrs()).toEqual({ theme: "my-theme", scheme: "dark", mode: "dark" });
    expect(customStyle()?.textContent).toBe(parsed.css);
    expect(JSON.parse(localStorage.getItem(CUSTOM_THEME_CACHE_KEY) ?? "{}")).toEqual({
      id: "my-theme",
      sha256: "sha-1",
      css: parsed.css,
    });

    expect(result.themeDisplayName("my-theme")).toBe("我的主题");
    expect(result.themeDisplayName("unknown-theme")).toBe("unknown-theme");
    expect(result.getActiveExportThemeStyle()).toBe(
      `:root{--bg-canvas:#fcfcfb;--font-sans:Inter;}\n${parsed.css}`,
    );
    expect(getComputedStyle).toHaveBeenCalled();
  });

  it("keeps built-in presets untouched when an override file is invalid", async () => {
    mocks.ipc.getAppearanceSettings.mockResolvedValue({
      preset: "paper",
      colorScheme: "light",
    });
    setThemeFiles(setSelected("paper", "h1 { x: <bad>; }"));

    const result = await mountAppearance();
    expect(result.effectivePreset).toBe("paper");
    expect(result.fallbackReason).toBeNull();
    expect(result.customNotice).toBeNull();
    expect(result.activeIssueTotal).toBe(0);
    expect(attrs()).toEqual({ theme: "paper", scheme: "light", mode: "light" });
    expect(customStyle()?.textContent ?? "").toBe("");
    expect(mocks.showToast).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Broadcast handling (appearance / themes branches)
// ---------------------------------------------------------------------------

describe("handleThemeChanged", () => {
  it("appearance branch applies settings without echoing an IPC write", async () => {
    mocks.ipc.getAppearanceSettings.mockResolvedValue({
      preset: "paper",
      colorScheme: "light",
    });
    await mountAppearance();
    expect(mocks.handlers).toHaveLength(1);

    await act(async () => {
      await api().handleThemeChanged({
        kind: "appearance",
        settings: { preset: "mist", colorScheme: "system" },
      });
      await flush();
    });
    expect(api().settings).toEqual({ preset: "mist", colorScheme: "system" });
    expect(attrs()).toEqual({ theme: "mist", scheme: "light", mode: "system" });
    expect(JSON.parse(localStorage.getItem(APPEARANCE_MIRROR_KEY) ?? "{}")).toEqual({
      v: 1,
      preset: "mist",
      colorScheme: "system",
    });
    expect(localStorage.getItem(LEGACY_THEME_KEY)).toBe("mist");
    expect(mocks.ipc.setAppearanceSettings).not.toHaveBeenCalled();

    // matchMedia change only matters in system mode, and never triggers IPC.
    await act(async () => {
      media.setMatches(true);
      media.emitChange();
      await flush();
    });
    expect(attrs()).toEqual({ theme: "mist", scheme: "dark", mode: "system" });
    expect(api().resolved).toBe("dark");
    expect(localStorage.getItem(LEGACY_THEME_KEY)).toBe("night");
    expect(mocks.ipc.setAppearanceSettings).not.toHaveBeenCalled();

    // Switching to explicit light ignores subsequent system changes.
    await act(async () => {
      await api().handleThemeChanged({
        kind: "appearance",
        settings: { preset: "mist", colorScheme: "light" },
      });
      await flush();
    });
    expect(attrs()).toEqual({ theme: "mist", scheme: "light", mode: "light" });
    await act(async () => {
      media.setMatches(false);
      media.emitChange();
      await flush();
    });
    expect(api().resolved).toBe("light");
    expect(mocks.ipc.setAppearanceSettings).not.toHaveBeenCalled();
  });

  it("handles a broadcast through the subscribed listener and ignores invalid payloads", async () => {
    mocks.ipc.getAppearanceSettings.mockResolvedValue({
      preset: "paper",
      colorScheme: "light",
    });
    await mountAppearance();
    const handler = mocks.handlers[0];

    await act(async () => {
      handler({ kind: "appearance", settings: { preset: "plain", colorScheme: "dark" } });
      await flush();
    });
    expect(api().settings).toEqual({ preset: "plain", colorScheme: "dark" });
    expect(attrs()).toEqual({ theme: "plain", scheme: "dark", mode: "dark" });

    await act(async () => {
      handler({ kind: "appearance" });
      handler(null as unknown as ThemeChangedPayload);
      await api().handleThemeChanged({ kind: "appearance", settings: { preset: "Paper", colorScheme: "nope" } as unknown as AppearanceSettings });
      await flush();
    });
    // normalizeAppearance maps invalid preset/mode to defaults.
    expect(api().settings).toEqual({ preset: "paper", colorScheme: "light" });
    expect(mocks.ipc.setAppearanceSettings).not.toHaveBeenCalled();
  });

  it("heals to paper when an appearance broadcast names a missing custom theme", async () => {
    mocks.ipc.getAppearanceSettings.mockResolvedValue({
      preset: "paper",
      colorScheme: "light",
    });
    await mountAppearance();

    await act(async () => {
      await api().handleThemeChanged({
        kind: "appearance",
        settings: { preset: "missing-theme", colorScheme: "dark" },
      });
      await flush();
    });
    expect(mocks.ipc.setAppearanceSettings).toHaveBeenCalledTimes(1);
    expect(mocks.ipc.setAppearanceSettings).toHaveBeenCalledWith({
      preset: "paper",
      colorScheme: "dark",
    });
    expect(api().settings).toEqual({ preset: "paper", colorScheme: "dark" });
    expect(attrs()).toEqual({ theme: "paper", scheme: "dark", mode: "dark" });
    expect(mocks.showToast).toHaveBeenCalledWith(
      "自定义主题「missing-theme」不存在，已切换回宣纸白",
      null,
      { type: "warning" },
    );
  });

  it("themes branch refreshes custom theme listings", async () => {
    mocks.ipc.getAppearanceSettings.mockResolvedValue({
      preset: "paper",
      colorScheme: "light",
    });
    await mountAppearance();
    expect(api().customThemes).toEqual([]);

    setThemeFiles([
      {
        info: fileInfo("custom-a", "sha-a"),
        css: "/* noteva-theme name: 甲 */\nh1 { color: red; }",
        ignored: [{ fileName: "bad.txt", reason: "不是 .css 文件" }],
      },
    ]);
    await act(async () => {
      await api().handleThemeChanged({ kind: "themes" });
      await flush();
    });
    expect(api().customThemes).toHaveLength(1);
    expect(api().customThemes[0].id).toBe("custom-a");
    expect(api().ignored).toEqual([{ fileName: "bad.txt", reason: "不是 .css 文件" }]);
    expect(api().parsed.get("custom-a")?.ok).toBe(true);
    expect(mocks.ipc.readCustomTheme).toHaveBeenCalledWith("custom-a");
    // Builtin selection is untouched by listing refresh.
    expect(api().settings.preset).toBe("paper");
  });

  it("does not toast again while already displaying a fallback banner", async () => {
    mocks.ipc.getAppearanceSettings.mockResolvedValue({
      preset: "my-theme",
      colorScheme: "light",
    });
    setThemeFiles(setSelected("my-theme", "h1 { background: url(x); }"));
    await mountAppearance();
    expect(mocks.showToast).toHaveBeenCalledTimes(1);

    // Same invalid content, new sha → refresh happens but remains in fallback.
    setThemeFiles(setSelected("my-theme", "h1 { background: url(y); }", "sha-2"));
    await act(async () => {
      await api().handleThemeChanged({ kind: "themes" });
      await flush();
    });
    expect(mocks.showToast).toHaveBeenCalledTimes(1);
    expect(api().customNotice).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Focus refresh, debounce, sha256 and own-write skip (PRD §6.4)
// ---------------------------------------------------------------------------

describe("focus-triggered refresh", () => {
  it("debounces 300 ms and skips re-reading unchanged sha256", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    mocks.ipc.getAppearanceSettings.mockResolvedValue({
      preset: "my-theme",
      colorScheme: "light",
    });
    setThemeFiles(setSelected("my-theme", VALID_THEME_CSS, "sha-1"));
    await mountAppearance();
    expect(mocks.ipc.listCustomThemes).toHaveBeenCalledTimes(1);
    expect(mocks.ipc.readCustomTheme).toHaveBeenCalledTimes(1);

    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      vi.advanceTimersByTime(299);
      await flush();
    });
    expect(mocks.ipc.listCustomThemes).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(1);
      await flush();
    });
    expect(mocks.ipc.listCustomThemes).toHaveBeenCalledTimes(2);
    expect(mocks.ipc.readCustomTheme).toHaveBeenCalledTimes(1);

    // Repeated focus resets the debounce timer.
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      vi.advanceTimersByTime(200);
      window.dispatchEvent(new Event("focus"));
      vi.advanceTimersByTime(299);
      await flush();
    });
    expect(mocks.ipc.listCustomThemes).toHaveBeenCalledTimes(2);
    await act(async () => {
      vi.advanceTimersByTime(1);
      await flush();
    });
    expect(mocks.ipc.listCustomThemes).toHaveBeenCalledTimes(3);
    expect(mocks.ipc.readCustomTheme).toHaveBeenCalledTimes(1);
  });

  it("keeps the existing custom theme list when a refresh fails", async () => {
    mocks.ipc.getAppearanceSettings.mockResolvedValue({
      preset: "my-theme",
      colorScheme: "light",
    });
    setThemeFiles(setSelected("my-theme", VALID_THEME_CSS, "sha-1"));
    await mountAppearance();
    expect(api().customThemes).toHaveLength(1);
    expect(api().parsed.get("my-theme")?.ok).toBe(true);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.ipc.listCustomThemes.mockRejectedValueOnce(new Error("list boom"));
    let refreshed = true;
    await act(async () => {
      refreshed = await api().refreshCustomThemes();
      await flush();
    });
    expect(refreshed).toBe(false);
    expect(api().customThemes).toEqual([fileInfo("my-theme", "sha-1")]);
    expect(api().parsed.get("my-theme")?.ok).toBe(true);
    expect(api().effectivePreset).toBe("my-theme");
    expect(customStyle()?.textContent).not.toBe("");
    expect(mocks.showToast).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
  });

  it("re-reads when sha256 changes and updates the injected style and cache", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(2_000_000);
    mocks.ipc.getAppearanceSettings.mockResolvedValue({
      preset: "my-theme",
      colorScheme: "light",
    });
    setThemeFiles(setSelected("my-theme", VALID_THEME_CSS, "sha-1"));
    await mountAppearance();

    setThemeFiles(setSelected("my-theme", THEME_BLUE_CSS, "sha-2"));
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      vi.advanceTimersByTime(300);
      await flush();
    });
    expect(mocks.ipc.listCustomThemes).toHaveBeenCalledTimes(2);
    expect(mocks.ipc.readCustomTheme).toHaveBeenCalledTimes(2);
    const parsed = parseThemeCss(THEME_BLUE_CSS, "my-theme");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(customStyle()?.textContent).toBe(parsed.css);
    expect(JSON.parse(localStorage.getItem(CUSTOM_THEME_CACHE_KEY) ?? "{}").sha256).toBe(
      "sha-2",
    );
    expect(api().activeResolved).toBe(true);
  });

  it("skips focus refresh while an own write is in flight or within 1 s after it", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(3_000_000);
    mocks.ipc.getAppearanceSettings.mockResolvedValue({
      preset: "paper",
      colorScheme: "light",
    });
    await mountAppearance();
    expect(mocks.ipc.listCustomThemes).toHaveBeenCalledTimes(1);

    let resolveSave: ((info: CustomThemeFileInfo) => void) | null = null;
    mocks.ipc.saveCustomTheme.mockReturnValue(
      new Promise<CustomThemeFileInfo>((resolve) => {
        resolveSave = resolve;
      }),
    );
    setThemeFiles(setSelected("written-theme", "h1 { color: red; }", "sha-w"));
    let pending: Promise<unknown> | undefined;
    act(() => {
      pending = api().saveTheme("written-theme", "h1 { color: red; }");
    });

    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      vi.advanceTimersByTime(300);
      await flush();
    });
    expect(mocks.ipc.listCustomThemes).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveSave!(fileInfo("written-theme", "sha-w"));
      await pending;
      await flush();
    });
    // saveTheme itself refreshed once after writing.
    expect(mocks.ipc.listCustomThemes).toHaveBeenCalledTimes(2);

    // Focus within 1 s of endOwnWrite is ignored; no timer is scheduled.
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      vi.advanceTimersByTime(999);
      await flush();
    });
    expect(mocks.ipc.listCustomThemes).toHaveBeenCalledTimes(2);

    // Once the 1 s window has passed, focus schedules a refresh again.
    await act(async () => {
      vi.advanceTimersByTime(10);
      window.dispatchEvent(new Event("focus"));
      vi.advanceTimersByTime(300);
      await flush();
    });
    expect(mocks.ipc.listCustomThemes).toHaveBeenCalledTimes(3);
  });

  it("falls back to paper on external invalid edit, keeps persisted preset, and recovers on next focus", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(4_000_000);
    mocks.ipc.getAppearanceSettings.mockResolvedValue({
      preset: "my-theme",
      colorScheme: "light",
    });
    setThemeFiles(setSelected("my-theme", VALID_THEME_CSS, "sha-1"));
    await mountAppearance();
    const parsed = parseThemeCss(VALID_THEME_CSS, "my-theme");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(customStyle()?.textContent).toBe(parsed.css);
    expect(attrs().theme).toBe("my-theme");

    // External edit breaks the file: hard-forbidden url().
    setThemeFiles(setSelected("my-theme", "h1 { background: url(x); }", "sha-2"));
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      vi.advanceTimersByTime(300);
      await flush();
    });
    const reason =
      "自定义主题不允许 url() 资源引用（第 1 行）；图片请使用文档自身资源，主题只改样式";
    expect(api().settings).toEqual({ preset: "my-theme", colorScheme: "light" });
    expect(api().effectivePreset).toBe("paper");
    expect(api().fallbackReason).toBe(reason);
    expect(api().customNotice).toBe(`当前主题已回退为宣纸白：${reason}`);
    expect(attrs()).toEqual({ theme: "paper", scheme: "light", mode: "light" });
    expect(customStyle()?.textContent ?? "").toBe("");
    expect(localStorage.getItem(CUSTOM_THEME_CACHE_KEY)).toBeNull();
    expect(JSON.parse(localStorage.getItem(APPEARANCE_MIRROR_KEY) ?? "{}").preset).toBe(
      "my-theme",
    );
    expect(mocks.ipc.setAppearanceSettings).not.toHaveBeenCalled();
    expect(mocks.showToast).toHaveBeenCalledWith(
      `当前主题已回退为宣纸白：${reason}`,
      null,
      { type: "warning" },
    );

    // External fix: next focus restores the original selected theme.
    const fixedCss = "/* noteva-theme name: 我的主题 */\n" + THEME_BLUE_CSS;
    setThemeFiles(setSelected("my-theme", fixedCss, "sha-3"));
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      vi.advanceTimersByTime(300);
      await flush();
    });
    const fixed = parseThemeCss(fixedCss, "my-theme");
    expect(fixed.ok).toBe(true);
    if (!fixed.ok) return;
    expect(api().settings.preset).toBe("my-theme");
    expect(api().effectivePreset).toBe("my-theme");
    expect(api().fallbackReason).toBeNull();
    expect(api().customNotice).toBeNull();
    expect(attrs()).toEqual({ theme: "my-theme", scheme: "light", mode: "light" });
    expect(customStyle()?.textContent).toBe(fixed.css);
    expect(mocks.ipc.setAppearanceSettings).not.toHaveBeenCalled();
  });

  it("heals to paper when the selected custom theme disappears externally", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(5_000_000);
    mocks.ipc.getAppearanceSettings.mockResolvedValue({
      preset: "my-theme",
      colorScheme: "dark",
    });
    setThemeFiles(setSelected("my-theme", VALID_THEME_CSS, "sha-1"));

    await mountAppearance();
    expect(attrs().theme).toBe("my-theme");

    setThemeFiles([]);
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      vi.advanceTimersByTime(300);
      await flush();
    });
    expect(mocks.ipc.setAppearanceSettings).toHaveBeenCalledWith({
      preset: "paper",
      colorScheme: "dark",
    });
    expect(api().settings).toEqual({ preset: "paper", colorScheme: "dark" });
    expect(api().effectivePreset).toBe("paper");
    expect(attrs()).toEqual({ theme: "paper", scheme: "dark", mode: "dark" });
    expect(customStyle()?.textContent ?? "").toBe("");
    expect(api().customThemes).toEqual([]);
    expect(api().parsed.size).toBe(0);
    expect(localStorage.getItem(CUSTOM_THEME_CACHE_KEY)).toBeNull();
    expect(mocks.showToast).toHaveBeenCalledWith(
      "自定义主题「我的主题」已被移除，已切换回宣纸白",
      null,
      { type: "warning" },
    );
  });

  it("clears a builtin override injection when the override file disappears without toast", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(6_000_000);
    mocks.ipc.getAppearanceSettings.mockResolvedValue({
      preset: "paper",
      colorScheme: "light",
    });
    setThemeFiles(setSelected("paper", "h1 { color: red; }", "sha-1"));
    await mountAppearance();
    expect(api().activeThemeId).toBe("paper");
    expect(customStyle()?.textContent).toContain("color: red;");

    setThemeFiles([]);
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      vi.advanceTimersByTime(300);
      await flush();
    });
    expect(api().activeThemeId).toBeNull();
    expect(api().effectivePreset).toBe("paper");
    expect(api().fallbackReason).toBeNull();
    expect(attrs()).toEqual({ theme: "paper", scheme: "light", mode: "light" });
    expect(customStyle()?.textContent ?? "").toBe("");
    expect(mocks.showToast).not.toHaveBeenCalled();
    expect(mocks.ipc.setAppearanceSettings).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Selection, reset and persistence failure (B-20)
// ---------------------------------------------------------------------------

describe("setPreset / setColorScheme / resetAppearance", () => {
  it("persists selection, applies DOM, and writes mirror + legacy keys", async () => {
    mocks.ipc.getAppearanceSettings.mockResolvedValue({
      preset: "paper",
      colorScheme: "light",
    });
    await mountAppearance();

    await act(async () => {
      expect(await api().setPreset("mist")).toBe(true);
      await flush();
    });
    expect(mocks.ipc.setAppearanceSettings).toHaveBeenLastCalledWith({
      preset: "mist",
      colorScheme: "light",
    });
    expect(api().settings).toEqual({ preset: "mist", colorScheme: "light" });
    expect(attrs()).toEqual({ theme: "mist", scheme: "light", mode: "light" });
    expect(JSON.parse(localStorage.getItem(APPEARANCE_MIRROR_KEY) ?? "{}")).toEqual({
      v: 1,
      preset: "mist",
      colorScheme: "light",
    });
    expect(localStorage.getItem(LEGACY_THEME_KEY)).toBe("mist");

    await act(async () => {
      expect(await api().setColorScheme("dark")).toBe(true);
      await flush();
    });
    expect(mocks.ipc.setAppearanceSettings).toHaveBeenLastCalledWith({
      preset: "mist",
      colorScheme: "dark",
    });
    expect(attrs()).toEqual({ theme: "mist", scheme: "dark", mode: "dark" });
    expect(localStorage.getItem(LEGACY_THEME_KEY)).toBe("night");

    media.setMatches(true);
    await act(async () => {
      expect(await api().setColorScheme("system")).toBe(true);
      await flush();
    });
    expect(mocks.ipc.setAppearanceSettings).toHaveBeenLastCalledWith({
      preset: "mist",
      colorScheme: "system",
    });
    expect(api().resolved).toBe("dark");
    expect(attrs()).toEqual({ theme: "mist", scheme: "dark", mode: "system" });

    await act(async () => {
      expect(await api().setPreset("night")).toBe(false);
    });
    expect(mocks.ipc.setAppearanceSettings).toHaveBeenCalledTimes(3);
  });

  it("keeps the in-memory selection and toasts when persistence fails (B-20)", async () => {
    mocks.ipc.getAppearanceSettings.mockResolvedValue({
      preset: "paper",
      colorScheme: "light",
    });
    await mountAppearance();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.ipc.setAppearanceSettings.mockRejectedValueOnce(new Error("disk full"));

    await act(async () => {
      expect(await api().setPreset("craft")).toBe(false);
      await flush();
    });
    expect(warn).toHaveBeenCalled();
    expect(api().settings).toEqual({ preset: "craft", colorScheme: "light" });
    expect(api().effectivePreset).toBe("craft");
    expect(attrs()).toEqual({ theme: "craft", scheme: "light", mode: "light" });
    expect(mocks.showToast).toHaveBeenCalledWith("外观设置保存失败", null, {
      type: "error",
    });
    expect(JSON.parse(localStorage.getItem(APPEARANCE_MIRROR_KEY) ?? "{}").preset).toBe(
      "craft",
    );
  });

  it("resets to defaults and only toasts on success", async () => {
    mocks.ipc.getAppearanceSettings.mockResolvedValue({
      preset: "craft",
      colorScheme: "dark",
    });
    await mountAppearance();

    await act(async () => {
      expect(await api().resetAppearance()).toBe(true);
      await flush();
    });
    expect(mocks.ipc.setAppearanceSettings).toHaveBeenLastCalledWith({
      preset: "paper",
      colorScheme: "light",
    });
    expect(api().settings).toEqual({ preset: "paper", colorScheme: "light" });
    expect(attrs()).toEqual({ theme: "paper", scheme: "light", mode: "light" });
    expect(mocks.showToast).toHaveBeenCalledWith("已恢复默认外观");

    mocks.showToast.mockClear();
    mocks.ipc.setAppearanceSettings.mockRejectedValueOnce(new Error("fail"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await act(async () => {
      expect(await api().resetAppearance()).toBe(false);
      await flush();
    });
    expect(warn).toHaveBeenCalled();
    expect(mocks.showToast).toHaveBeenCalledTimes(1);
    expect(mocks.showToast).toHaveBeenCalledWith("外观设置保存失败", null, {
      type: "error",
    });
    expect(mocks.showToast).not.toHaveBeenCalledWith("已恢复默认外观");
  });

  it("syncs across tabs through the storage event without rewriting the mirror", async () => {
    mocks.ipc.getAppearanceSettings.mockResolvedValue({
      preset: "paper",
      colorScheme: "light",
    });
    await mountAppearance();

    await act(async () => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: APPEARANCE_MIRROR_KEY,
          newValue: JSON.stringify({
            v: 1,
            preset: "craft",
            colorScheme: "dark",
          }),
        }),
      );
      await flush();
    });
    expect(api().settings).toEqual({ preset: "craft", colorScheme: "dark" });
    expect(attrs()).toEqual({ theme: "craft", scheme: "dark", mode: "dark" });
    expect(mocks.ipc.setAppearanceSettings).not.toHaveBeenCalled();
    // mirror:false keeps the existing mirror payload untouched by this tab.
    expect(JSON.parse(localStorage.getItem(APPEARANCE_MIRROR_KEY) ?? "{}")).toEqual({
      v: 1,
      preset: "paper",
      colorScheme: "light",
    });

    await act(async () => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: APPEARANCE_MIRROR_KEY,
          newValue: "{broken",
        }),
      );
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "other-key",
          newValue: "x",
        }),
      );
      await flush();
    });
    expect(api().settings).toEqual({ preset: "craft", colorScheme: "dark" });
  });
});

// ---------------------------------------------------------------------------
// Theme file operations
// ---------------------------------------------------------------------------

describe("saveTheme / importTheme / deleteTheme and file helpers", () => {
  it("saveTheme writes, refreshes, applies and toasts", async () => {
    mocks.ipc.getAppearanceSettings.mockResolvedValue({
      preset: "paper",
      colorScheme: "light",
    });
    await mountAppearance();

    setThemeFiles([{ info: fileInfo("my-theme", "sha-1"), css: VALID_THEME_CSS }]);
    mocks.ipc.saveCustomTheme.mockResolvedValue(fileInfo("my-theme", "sha-1"));
    let saved: { ok: boolean; info?: CustomThemeFileInfo } | undefined;
    await act(async () => {
      saved = await api().saveTheme("my-theme", VALID_THEME_CSS, { apply: true });
      await flush();
    });
    expect(mocks.ipc.saveCustomTheme).toHaveBeenCalledWith("my-theme", VALID_THEME_CSS);
    expect(saved?.ok).toBe(true);
    expect(saved?.info?.id).toBe("my-theme");
    expect(mocks.ipc.setAppearanceSettings).toHaveBeenCalledWith({
      preset: "my-theme",
      colorScheme: "light",
    });
    expect(api().settings.preset).toBe("my-theme");
    expect(attrs().theme).toBe("my-theme");
    expect(customStyle()?.textContent).toContain("color: red;");
    expect(mocks.showToast).toHaveBeenCalledWith("已保存主题「我的主题」");
  });

  it("saveTheme without apply keeps the current selection and handles failures", async () => {
    mocks.ipc.getAppearanceSettings.mockResolvedValue({
      preset: "paper",
      colorScheme: "light",
    });
    await mountAppearance();

    setThemeFiles([{ info: fileInfo("new-theme", "sha-2"), css: "h1 { color: red; }" }]);
    mocks.ipc.saveCustomTheme.mockResolvedValue(fileInfo("new-theme", "sha-2"));
    await act(async () => {
      await api().saveTheme("new-theme", "h1 { color: red; }", {
        apply: false,
      });
      await flush();
    });
    expect(mocks.ipc.setAppearanceSettings).not.toHaveBeenCalled();
    expect(api().settings.preset).toBe("paper");
    expect(mocks.showToast).toHaveBeenCalledWith("已保存主题「new-theme」");

    mocks.showToast.mockClear();
    mocks.ipc.saveCustomTheme.mockRejectedValueOnce(new Error("写入失败"));
    let failed: { ok: boolean; error?: string } | undefined;
    await act(async () => {
      failed = await api().saveTheme("new-theme", "x");
      await flush();
    });
    expect(failed).toEqual({ ok: false, error: "写入失败" });
    expect(mocks.showToast).toHaveBeenCalledWith("写入失败", null, { type: "error" });

    mocks.ipc.isDesktopRuntime = false;
    mocks.ipc.saveCustomTheme.mockClear();
    await act(async () => {
      const blocked = await api().saveTheme("new-theme", "x");
      expect(blocked).toEqual({ ok: false, error: APPEARANCE_DESKTOP_ONLY });
    });
    expect(mocks.ipc.saveCustomTheme).not.toHaveBeenCalled();
  });

  it("importTheme suggests an id, confirms overwrite and applies the theme", async () => {
    mocks.ipc.getAppearanceSettings.mockResolvedValue({
      preset: "paper",
      colorScheme: "light",
    });
    await mountAppearance();

    const importCss = "/* noteva-theme name: 导入主题 */\nh1 { color: red; }";
    setThemeFiles([{ info: fileInfo("my-theme", "sha-i"), css: importCss }]);
    mocks.ipc.pickThemeCssFile.mockResolvedValue("C:\\themes\\My Theme.CSS");
    mocks.ipc.importThemeCss.mockResolvedValue(fileInfo("my-theme", "sha-i"));

    let imported: boolean | undefined;
    await act(async () => {
      imported = await api().importTheme();
      await flush();
    });
    expect(imported).toBe(true);
    expect(mocks.ipc.importThemeCss).toHaveBeenCalledWith(
      "C:\\themes\\My Theme.CSS",
      "my-theme",
    );
    expect(mocks.confirmAction).not.toHaveBeenCalled();
    expect(mocks.ipc.setAppearanceSettings).toHaveBeenCalledWith({
      preset: "my-theme",
      colorScheme: "light",
    });
    expect(api().settings.preset).toBe("my-theme");
    expect(attrs().theme).toBe("my-theme");
    expect(mocks.showToast).toHaveBeenCalledWith("已导入主题「my-theme」并应用");
  });

  it("importTheme handles cancel, overwrite confirm, and errors", async () => {
    mocks.ipc.getAppearanceSettings.mockResolvedValue({
      preset: "paper",
      colorScheme: "light",
    });
    await mountAppearance();

    mocks.ipc.pickThemeCssFile.mockResolvedValueOnce(null);
    await act(async () => {
      expect(await api().importTheme()).toBe(false);
    });
    expect(mocks.ipc.importThemeCss).not.toHaveBeenCalled();

    // Existing id requires confirmation; declining skips the import.
    setThemeFiles([{ info: fileInfo("my-theme", "sha-1"), css: "h1 { color: red; }" }]);
    await act(async () => {
      await api().refreshCustomThemes();
      await flush();
    });
    mocks.ipc.pickThemeCssFile.mockResolvedValue("C:\\themes\\my-theme.css");
    mocks.confirmAction.mockResolvedValueOnce(false);
    await act(async () => {
      expect(await api().importTheme()).toBe(false);
      await flush();
    });
    expect(mocks.confirmAction).toHaveBeenCalledWith({
      title: "覆盖已存在的主题",
      message: "将覆盖已存在的主题「my-theme」，继续？",
    });
    expect(mocks.ipc.importThemeCss).not.toHaveBeenCalled();

    // Confirming overwrites and applies.
    setThemeFiles([{ info: fileInfo("my-theme", "sha-2"), css: "h1 { color: blue; }" }]);
    mocks.confirmAction.mockResolvedValueOnce(true);
    mocks.ipc.importThemeCss.mockResolvedValue(fileInfo("my-theme", "sha-2"));
    await act(async () => {
      expect(await api().importTheme()).toBe(true);
      await flush();
    });
    expect(mocks.ipc.importThemeCss).toHaveBeenCalledWith(
      "C:\\themes\\my-theme.css",
      "my-theme",
    );

    mocks.ipc.pickThemeCssFile.mockRejectedValueOnce(new Error("选择失败"));
    await act(async () => {
      expect(await api().importTheme()).toBe(false);
    });
    expect(mocks.showToast).toHaveBeenCalledWith("选择失败", null, { type: "error" });

    setThemeFiles([{ info: fileInfo("other-theme", "sha-3"), css: "h1 { color: red; }" }]);
    mocks.ipc.pickThemeCssFile.mockResolvedValue("C:\\themes\\other-theme.css");
    mocks.confirmAction.mockResolvedValueOnce(true);
    mocks.ipc.importThemeCss.mockRejectedValueOnce(new Error("导入失败"));
    await act(async () => {
      expect(await api().importTheme()).toBe(false);
    });
    expect(mocks.showToast).toHaveBeenCalledWith("导入失败", null, { type: "error" });
  });

  it("deleteTheme of the active custom theme switches back to paper", async () => {
    mocks.ipc.getAppearanceSettings.mockResolvedValue({
      preset: "my-theme",
      colorScheme: "dark",
    });
    setThemeFiles(setSelected("my-theme", VALID_THEME_CSS, "sha-1"));
    await mountAppearance();

    setThemeFiles([]);
    mocks.ipc.deleteCustomTheme.mockResolvedValue(undefined);
    let deleted: boolean | undefined;
    await act(async () => {
      deleted = await api().deleteTheme("my-theme");
      await flush();
    });
    expect(deleted).toBe(true);
    expect(mocks.confirmAction).toHaveBeenCalledWith({
      title: "删除自定义主题",
      message: "删除自定义主题「我的主题」？此操作不可撤销。",
      destructive: true,
    });
    expect(mocks.ipc.deleteCustomTheme).toHaveBeenCalledWith("my-theme");
    expect(mocks.ipc.setAppearanceSettings).toHaveBeenCalledWith({
      preset: "paper",
      colorScheme: "dark",
    });
    expect(api().settings).toEqual({ preset: "paper", colorScheme: "dark" });
    expect(attrs()).toEqual({ theme: "paper", scheme: "dark", mode: "dark" });
    expect(customStyle()?.textContent ?? "").toBe("");
    expect(mocks.showToast).toHaveBeenCalledWith(
      "已删除主题「我的主题」，已切换回宣纸白",
    );
  });

  it("deleteTheme of a builtin override restores builtin without changing selection", async () => {
    mocks.ipc.getAppearanceSettings.mockResolvedValue({
      preset: "paper",
      colorScheme: "light",
    });
    setThemeFiles(setSelected("paper", "h1 { color: red; }", "sha-1"));
    await mountAppearance();
    expect(customStyle()?.textContent).toContain("color: red;");

    setThemeFiles([]);
    mocks.ipc.deleteCustomTheme.mockResolvedValue(undefined);
    await act(async () => {
      expect(await api().deleteTheme("paper")).toBe(true);
      await flush();
    });
    expect(mocks.confirmAction).toHaveBeenCalledWith({
      title: "删除自定义主题",
      message: "删除自定义主题「paper」？此操作不可撤销。",
      destructive: true,
    });
    expect(mocks.ipc.setAppearanceSettings).not.toHaveBeenCalled();
    expect(api().settings).toEqual({ preset: "paper", colorScheme: "light" });
    expect(customStyle()?.textContent ?? "").toBe("");
    expect(mocks.showToast).toHaveBeenCalledWith(
      "已删除自定义覆盖，恢复内置「宣纸白」",
    );
  });

  it("deleteTheme handles decline and delete failure", async () => {
    mocks.ipc.getAppearanceSettings.mockResolvedValue({
      preset: "paper",
      colorScheme: "light",
    });
    setThemeFiles([{ info: fileInfo("custom-a", "sha"), css: "h1 { color: red; }" }]);
    await mountAppearance();
    await act(async () => {
      await api().refreshCustomThemes();
      await flush();
    });

    mocks.confirmAction.mockResolvedValueOnce(false);
    await act(async () => {
      expect(await api().deleteTheme("custom-a")).toBe(false);
    });
    expect(mocks.ipc.deleteCustomTheme).not.toHaveBeenCalled();

    mocks.confirmAction.mockResolvedValueOnce(true);
    mocks.ipc.deleteCustomTheme.mockRejectedValueOnce(new Error("删除失败"));
    await act(async () => {
      expect(await api().deleteTheme("custom-a")).toBe(false);
    });
    expect(mocks.showToast).toHaveBeenCalledWith("删除失败", null, { type: "error" });
  });

  it("readThemeSource, openThemesDir, reloadThemes and guards", async () => {
    mocks.ipc.getAppearanceSettings.mockResolvedValue({
      preset: "paper",
      colorScheme: "light",
    });
    await mountAppearance();

    setThemeFiles([{ info: fileInfo("custom-a", "sha"), css: "h1 { color: red; }" }]);
    await act(async () => {
      await api().refreshCustomThemes();
      await flush();
    });

    const source = await api().readThemeSource("custom-a");
    expect(source).toMatchObject({ id: "custom-a", css: "h1 { color: red; }", sha256: "sha" });

    mocks.ipc.readCustomTheme.mockRejectedValueOnce(new Error("读取失败"));
    expect(await api().readThemeSource("missing")).toBeNull();
    expect(mocks.showToast).toHaveBeenCalledWith("读取失败", null, { type: "error" });

    await api().openThemesDir();
    expect(mocks.ipc.openThemesDir).toHaveBeenCalledTimes(1);
    mocks.ipc.openThemesDir.mockRejectedValueOnce(new Error("打开失败"));
    await api().openThemesDir();
    expect(mocks.showToast).toHaveBeenCalledWith("打开失败", null, { type: "error" });

    await act(async () => {
      await api().reloadThemes();
      await flush();
    });
    expect(mocks.showToast).toHaveBeenCalledWith("已重新加载主题");

    mocks.ipc.isDesktopRuntime = false;
    mocks.ipc.readCustomTheme.mockClear();
    mocks.ipc.openThemesDir.mockClear();
    mocks.ipc.deleteCustomTheme.mockClear();
    mocks.ipc.listCustomThemes.mockClear();
    expect(await api().readThemeSource("custom-a")).toBeNull();
    await api().openThemesDir();
    expect(await api().deleteTheme("custom-a")).toBe(false);
    expect(await api().importTheme()).toBe(false);
    expect(await api().refreshCustomThemes()).toBe(false);
    await api().reloadThemes();
    expect(mocks.ipc.readCustomTheme).not.toHaveBeenCalled();
    expect(mocks.ipc.openThemesDir).not.toHaveBeenCalled();
    expect(mocks.ipc.deleteCustomTheme).not.toHaveBeenCalled();
    expect(mocks.ipc.listCustomThemes).not.toHaveBeenCalled();
  });

});
