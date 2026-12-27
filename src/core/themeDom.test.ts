// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  APPEARANCE_MIRROR_KEY,
  CUSTOM_THEME_CACHE_KEY,
  LEGACY_THEME_KEY,
} from "../app/appSupport";
import {
  THEME_EXPORT_TOKENS,
  parseThemeCss,
  type AppearanceSettings,
} from "./theme";
import {
  CUSTOM_STYLE_ELEMENT_ID,
  applyAppearanceToDocument,
  bootstrapAppearance,
  clearCustomStyle,
  collectThemeTokensFromDocument,
  getSystemPrefersDark,
  readMirroredAppearance,
  setCustomStyle,
} from "./themeDom";

function setMirror(settings: AppearanceSettings): void {
  localStorage.setItem(
    APPEARANCE_MIRROR_KEY,
    JSON.stringify({ v: 1, ...settings }),
  );
}

function setCache(id: string, sha256: string, css: string): void {
  localStorage.setItem(
    CUSTOM_THEME_CACHE_KEY,
    JSON.stringify({ id, sha256, css }),
  );
}

function htmlAttr(name: string): string | null {
  return document.documentElement.getAttribute(name);
}

function customStyle(): HTMLStyleElement | null {
  return document.getElementById(CUSTOM_STYLE_ELEMENT_ID) as HTMLStyleElement | null;
}

beforeEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("data-color-scheme");
  document.documentElement.removeAttribute("data-color-mode");
  customStyle()?.remove();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  customStyle()?.remove();
});

describe("applyAppearanceToDocument", () => {
  it("writes data-theme, resolved data-color-scheme and data-color-mode", () => {
    const light = applyAppearanceToDocument(
      { preset: "mist", colorScheme: "light" },
      true,
    );
    expect(light).toBe("light");
    expect(htmlAttr("data-theme")).toBe("mist");
    expect(htmlAttr("data-color-scheme")).toBe("light");
    expect(htmlAttr("data-color-mode")).toBe("light");

    const dark = applyAppearanceToDocument({ preset: "paper", colorScheme: "dark" }, false);
    expect(dark).toBe("dark");
    expect(htmlAttr("data-theme")).toBe("paper");
    expect(htmlAttr("data-color-scheme")).toBe("dark");
    expect(htmlAttr("data-color-mode")).toBe("dark");
  });

  it("resolves system mode against systemDark while storing mode separately", () => {
    const dark = applyAppearanceToDocument(
      { preset: "craft", colorScheme: "system" },
      true,
    );
    expect(dark).toBe("dark");
    expect(htmlAttr("data-theme")).toBe("craft");
    expect(htmlAttr("data-color-scheme")).toBe("dark");
    expect(htmlAttr("data-color-mode")).toBe("system");

    const light = applyAppearanceToDocument(
      { preset: "craft", colorScheme: "system" },
      false,
    );
    expect(light).toBe("light");
    expect(htmlAttr("data-color-scheme")).toBe("light");
    expect(htmlAttr("data-color-mode")).toBe("system");
  });

  it("keeps valid custom presets and normalizes invalid inputs", () => {
    applyAppearanceToDocument({ preset: "my-theme", colorScheme: "light" }, false);
    expect(htmlAttr("data-theme")).toBe("my-theme");

    applyAppearanceToDocument(
      { preset: "night", colorScheme: "bogus" } as unknown as AppearanceSettings,
      true,
    );
    expect(htmlAttr("data-theme")).toBe("paper");
    expect(htmlAttr("data-color-scheme")).toBe("light");
    expect(htmlAttr("data-color-mode")).toBe("light");
  });
});

describe("custom style element", () => {
  it("creates a singleton style element and updates it via textContent", () => {
    const pending = parseThemeCss("h1 { color: red; }", "my-theme");
    expect(pending.ok).toBe(true);
    if (!pending.ok) return;

    const first = setCustomStyle(pending.css);
    expect(first.id).toBe(CUSTOM_STYLE_ELEMENT_ID);
    expect(first.parentElement).toBe(document.head);
    expect(first.textContent).toBe(pending.css);
    // textContent creates a single text node; no HTML parsing is involved.
    expect(first.childNodes).toHaveLength(1);
    expect(first.childNodes[0].nodeType).toBe(Node.TEXT_NODE);

    setCustomStyle("x < y & z");
    expect(first.textContent).toBe("x < y & z");
    expect(first.childNodes).toHaveLength(1);
    expect(first.childNodes[0].nodeType).toBe(Node.TEXT_NODE);
    expect(first.children).toHaveLength(0);

    const second = setCustomStyle("h1 { color: blue; }");
    expect(second).toBe(first);
    expect(document.querySelectorAll(`#${CUSTOM_STYLE_ELEMENT_ID}`)).toHaveLength(1);
    expect(second.textContent).toBe("h1 { color: blue; }");

    clearCustomStyle();
    expect(second.textContent).toBe("");
    expect(customStyle()).toBe(second);
  });

  it("clearCustomStyle is a no-op when nothing was injected", () => {
    expect(() => clearCustomStyle()).not.toThrow();
    expect(customStyle()).toBeNull();
  });
});

describe("getSystemPrefersDark", () => {
  it("returns the guarded matchMedia result", () => {
    const matchMedia = vi.fn((query: string) => ({
      matches: query === "(prefers-color-scheme: dark)",
      media: query,
    }));
    vi.stubGlobal("matchMedia", matchMedia);
    expect(getSystemPrefersDark()).toBe(true);
    expect(matchMedia).toHaveBeenCalledWith("(prefers-color-scheme: dark)");

    vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false })));
    expect(getSystemPrefersDark()).toBe(false);

    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => {
        throw new Error("boom");
      }),
    );
    expect(getSystemPrefersDark()).toBe(false);

    vi.stubGlobal("matchMedia", undefined);
    expect(getSystemPrefersDark()).toBe(false);
  });
});

describe("readMirroredAppearance", () => {
  it("returns defaults when storage is empty", () => {
    expect(readMirroredAppearance()).toEqual({ preset: "paper", colorScheme: "light" });
  });

  it("migrates the legacy noteva-theme key", () => {
    localStorage.setItem(LEGACY_THEME_KEY, "mist");
    expect(readMirroredAppearance()).toEqual({ preset: "mist", colorScheme: "light" });

    localStorage.setItem(LEGACY_THEME_KEY, "night");
    expect(readMirroredAppearance()).toEqual({ preset: "paper", colorScheme: "dark" });

    localStorage.setItem(LEGACY_THEME_KEY, "paper");
    expect(readMirroredAppearance()).toEqual({ preset: "paper", colorScheme: "light" });

    localStorage.setItem(LEGACY_THEME_KEY, "other");
    expect(readMirroredAppearance()).toEqual({ preset: "paper", colorScheme: "light" });
  });

  it("prefers a valid mirror key over the legacy key", () => {
    localStorage.setItem(LEGACY_THEME_KEY, "night");
    setMirror({ preset: "craft", colorScheme: "system" });
    expect(readMirroredAppearance()).toEqual({ preset: "craft", colorScheme: "system" });

    setMirror({ preset: "my-theme", colorScheme: "dark" });
    expect(readMirroredAppearance()).toEqual({ preset: "my-theme", colorScheme: "dark" });
  });

  it("falls back to the legacy key when the mirror is malformed or invalid", () => {
    localStorage.setItem(LEGACY_THEME_KEY, "mist");

    localStorage.setItem(APPEARANCE_MIRROR_KEY, "{not json");
    expect(readMirroredAppearance()).toEqual({ preset: "mist", colorScheme: "light" });

    localStorage.setItem(APPEARANCE_MIRROR_KEY, "[]");
    expect(readMirroredAppearance()).toEqual({ preset: "mist", colorScheme: "light" });

    localStorage.setItem(
      APPEARANCE_MIRROR_KEY,
      JSON.stringify({ v: 1, preset: "night", colorScheme: "dark" }),
    );
    expect(readMirroredAppearance()).toEqual({ preset: "mist", colorScheme: "light" });

    localStorage.setItem(
      APPEARANCE_MIRROR_KEY,
      JSON.stringify({ v: 1, preset: "craft", colorScheme: "bogus" }),
    );
    expect(readMirroredAppearance()).toEqual({ preset: "mist", colorScheme: "light" });
  });

  it("falls back to defaults when both keys are invalid", () => {
    localStorage.setItem(LEGACY_THEME_KEY, "bogus");
    localStorage.setItem(APPEARANCE_MIRROR_KEY, "null");
    expect(readMirroredAppearance()).toEqual({ preset: "paper", colorScheme: "light" });
  });
});

describe("bootstrapAppearance", () => {
  it("applies defaults and injects nothing when no keys exist", () => {
    vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: true })));
    const settings = bootstrapAppearance();
    expect(settings).toEqual({ preset: "paper", colorScheme: "light" });
    expect(htmlAttr("data-theme")).toBe("paper");
    expect(htmlAttr("data-color-scheme")).toBe("light");
    expect(htmlAttr("data-color-mode")).toBe("light");
    expect(customStyle()).toBeNull();
  });

  it("migrates legacy keys before first paint", () => {
    localStorage.setItem(LEGACY_THEME_KEY, "night");
    vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false })));
    const settings = bootstrapAppearance();
    expect(settings).toEqual({ preset: "paper", colorScheme: "dark" });
    expect(htmlAttr("data-theme")).toBe("paper");
    expect(htmlAttr("data-color-scheme")).toBe("dark");
    expect(htmlAttr("data-color-mode")).toBe("dark");
    expect(customStyle()).toBeNull();
  });

  it("uses mirror key and resolves system with matchMedia", () => {
    localStorage.setItem(LEGACY_THEME_KEY, "night");
    setMirror({ preset: "craft", colorScheme: "system" });
    vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: true })));
    const settings = bootstrapAppearance();
    expect(settings).toEqual({ preset: "craft", colorScheme: "system" });
    expect(htmlAttr("data-theme")).toBe("craft");
    expect(htmlAttr("data-color-scheme")).toBe("dark");
    expect(htmlAttr("data-color-mode")).toBe("system");
  });

  it("falls back to the legacy key on a bad mirror JSON", () => {
    localStorage.setItem(LEGACY_THEME_KEY, "mist");
    localStorage.setItem(APPEARANCE_MIRROR_KEY, "{oops");
    vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false })));
    expect(bootstrapAppearance()).toEqual({ preset: "mist", colorScheme: "light" });
    expect(htmlAttr("data-theme")).toBe("mist");
    expect(htmlAttr("data-color-scheme")).toBe("light");
  });

  it("re-validates and normalizes a cached custom theme before injecting", () => {
    setMirror({ preset: "my-theme", colorScheme: "dark" });
    const rawCss = "h1 { color: red !important; }\n:root { --accent: #2563eb; }";
    setCache("my-theme", "sha-abc", rawCss);
    vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false })));

    bootstrapAppearance();
    const parsed = parseThemeCss(rawCss, "my-theme");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const style = customStyle();
    expect(style).not.toBeNull();
    expect(style?.textContent).toBe(parsed.css);
    expect(style?.textContent).toContain('[data-theme="my-theme"]');
    expect(style?.textContent).not.toContain("!important");
    // The cache key stays in place when valid.
    expect(localStorage.getItem(CUSTOM_THEME_CACHE_KEY)).not.toBeNull();
  });

  it("drops a tampered cache containing url() and injects nothing", () => {
    setMirror({ preset: "my-theme", colorScheme: "light" });
    setCache("my-theme", "sha-1", "h1 { background: url(https://example.com/a.png); }");
    vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false })));
    setCustomStyle("stale injected css");

    const settings = bootstrapAppearance();
    expect(settings).toEqual({ preset: "my-theme", colorScheme: "light" });
    expect(htmlAttr("data-theme")).toBe("my-theme");
    expect(customStyle()?.textContent ?? "").toBe("");
    expect(localStorage.getItem(CUSTOM_THEME_CACHE_KEY)).toBeNull();
  });

  it("drops a tampered cache containing < and injects nothing", () => {
    setMirror({ preset: "my-theme", colorScheme: "light" });
    setCache("my-theme", "sha-2", "h1 { x: <script>; }");
    vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false })));

    bootstrapAppearance();
    expect(customStyle()?.textContent ?? "").toBe("");
    expect(localStorage.getItem(CUSTOM_THEME_CACHE_KEY)).toBeNull();
  });

  it("drops a malformed cache payload", () => {
    setMirror({ preset: "my-theme", colorScheme: "light" });
    localStorage.setItem(CUSTOM_THEME_CACHE_KEY, "{broken");
    vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false })));

    bootstrapAppearance();
    expect(customStyle()?.textContent ?? "").toBe("");
    expect(localStorage.getItem(CUSTOM_THEME_CACHE_KEY)).toBeNull();

    setMirror({ preset: "my-theme", colorScheme: "light" });
    localStorage.setItem(
      CUSTOM_THEME_CACHE_KEY,
      JSON.stringify({ id: "my-theme", css: "h1 { color: red; }" }),
    );
    bootstrapAppearance();
    expect(customStyle()?.textContent ?? "").toBe("");
    expect(localStorage.getItem(CUSTOM_THEME_CACHE_KEY)).toBeNull();
  });

  it("does not inject a cache belonging to another theme", () => {
    setMirror({ preset: "paper", colorScheme: "light" });
    setCache("other-theme", "sha-3", "h1 { color: red; }");
    vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false })));
    setCustomStyle("old css");

    bootstrapAppearance();
    expect(htmlAttr("data-theme")).toBe("paper");
    expect(customStyle()?.textContent ?? "").toBe("");
    // Mismatched cache is left alone (it does not belong to the active theme).
    expect(localStorage.getItem(CUSTOM_THEME_CACHE_KEY)).not.toBeNull();
  });

  it("uses a passed document instead of the global document", () => {
    vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false })));
    const fresh = document.implementation.createHTMLDocument("other");
    const settings = bootstrapAppearance(fresh);
    expect(settings).toEqual({ preset: "paper", colorScheme: "light" });
    expect(fresh.documentElement.getAttribute("data-theme")).toBe("paper");
    expect(fresh.documentElement.getAttribute("data-color-scheme")).toBe("light");
    expect(fresh.documentElement.getAttribute("data-color-mode")).toBe("light");
    expect(htmlAttr("data-theme")).toBeNull();
  });
});

describe("collectThemeTokensFromDocument", () => {
  it("collects trimmed non-empty tokens from computed style into :root{}", () => {
    const getPropertyValue = vi.fn((name: string) => {
      if (name === "--bg-canvas") return "  #fcfcfb  ";
      if (name === "--text-primary") return "#1f1e1b";
      if (name === "--accent") return "";
      if (name === "--font-sans") return "  system-ui, sans-serif ";
      if (name === "--text-secondary") return "   ";
      return "";
    });
    const getComputedStyle = vi
      .spyOn(window, "getComputedStyle")
      .mockReturnValue({
        getPropertyValue,
      } as unknown as CSSStyleDeclaration);

    const style = collectThemeTokensFromDocument();
    expect(getComputedStyle).toHaveBeenCalledWith(document.documentElement);
    expect(getPropertyValue).toHaveBeenCalledTimes(THEME_EXPORT_TOKENS.length);
    expect(getPropertyValue).toHaveBeenCalledWith("--bg-canvas");
    expect(getPropertyValue).toHaveBeenCalledWith("--font-mono");
    expect(style).toBe(
      ":root{--bg-canvas:#fcfcfb;--text-primary:#1f1e1b;--font-sans:system-ui, sans-serif;}",
    );
  });

  it("returns an empty string when no token has a computed value", () => {
    vi.spyOn(window, "getComputedStyle").mockReturnValue({
      getPropertyValue: vi.fn(() => "   "),
    } as unknown as CSSStyleDeclaration);
    expect(collectThemeTokensFromDocument()).toBe("");
  });

  it("returns an empty string when getComputedStyle throws or is unavailable", () => {
    vi.spyOn(window, "getComputedStyle").mockImplementation(() => {
      throw new Error("boom");
    });
    expect(collectThemeTokensFromDocument()).toBe("");

    vi.restoreAllMocks();
    vi.stubGlobal("getComputedStyle", undefined);
    expect(collectThemeTokensFromDocument()).toBe("");
  });
});
