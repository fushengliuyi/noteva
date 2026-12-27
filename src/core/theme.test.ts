import { describe, expect, it } from "vitest";
// @ts-expect-error Vitest runs on Node; this repo has no @types/node dependency.
import { readFileSync } from "node:fs";
import {
  ALLOWED_PROPERTIES,
  BUILTIN_PRESETS,
  CLASS_ATTR_SELECTORS,
  COLOR_MODES,
  DEFAULT_APPEARANCE,
  EXISTING_COLOR_TOKENS,
  MAX_THEME_ISSUES,
  NEW_COLOR_TOKENS,
  PRESET_LABELS,
  PRESET_ORDER,
  RESERVED_THEME_IDS,
  THEME_COLOR_TOKENS,
  THEME_CSS_MAX_BYTES,
  THEME_EXPORT_TOKENS,
  THEME_FONT_TOKENS,
  THEME_TOKEN_NAMES,
  TYPE_SELECTORS,
  buildExportThemeStyle,
  contrastRatio,
  formatThemeIssue,
  isAllowedDocumentSelector,
  isBuiltinPreset,
  isColorMode,
  isValidThemeId,
  legacyThemeFromAppearance,
  migrateLegacyTheme,
  normalizeAppearance,
  normalizeCssForScan,
  parseThemeCss,
  presetLabel,
  relativeLuminance,
  resolveColorScheme,
  resolveMermaidTheme,
  suggestThemeId,
  tokenContrast,
} from "./theme";

const DEMO_ID = "demo-theme";
const tokensCss: string = readFileSync("src/styles/tokens.css", "utf8");

// ---------------------------------------------------------------------------
// Presets, token names, contrast
// ---------------------------------------------------------------------------

describe("theme presets and token names", () => {
  it("defines the four builtin presets in order with Chinese labels", () => {
    expect(BUILTIN_PRESETS).toEqual(["paper", "mist", "craft", "plain"]);
    expect(PRESET_ORDER).toEqual(["paper", "mist", "craft", "plain"]);
    expect(PRESET_LABELS).toEqual({
      paper: "宣纸白",
      mist: "雾灰青",
      craft: "纸感",
      plain: "素简",
    });
    expect(COLOR_MODES).toEqual(["light", "dark", "system"]);
    expect(DEFAULT_APPEARANCE).toEqual({ preset: "paper", colorScheme: "light" });
    expect(isBuiltinPreset("craft")).toBe(true);
    expect(isBuiltinPreset("custom-x")).toBe(false);
    expect(isBuiltinPreset(null)).toBe(false);
    expect(presetLabel("paper")).toBe("宣纸白");
    expect(presetLabel("my-theme")).toBe("my-theme");
  });

  it("keeps token lists at 42 existing + 20 new = 62 color, + 2 fonts = 64", () => {
    expect(EXISTING_COLOR_TOKENS).toHaveLength(42);
    expect(NEW_COLOR_TOKENS).toHaveLength(20);
    expect(THEME_COLOR_TOKENS).toHaveLength(62);
    expect(THEME_FONT_TOKENS).toEqual(["--font-sans", "--font-mono"]);
    expect(THEME_TOKEN_NAMES).toHaveLength(64);
    expect(THEME_EXPORT_TOKENS).toEqual(THEME_TOKEN_NAMES);
    expect(new Set(THEME_TOKEN_NAMES).size).toBe(64);
    for (const name of [
      "--text-on-accent",
      "--inline-code-fg",
      "--callout-info-accent",
      "--callout-tip-border",
      "--callout-success-bg",
      "--callout-warning-accent",
      "--callout-danger-border",
      "--search-hit-bg",
      "--search-hit-active-bg",
      "--search-hit-active-ring",
    ]) {
      expect(THEME_COLOR_TOKENS).toContain(name);
    }
    expect(TYPE_SELECTORS).toHaveLength(31);
    expect(CLASS_ATTR_SELECTORS).toHaveLength(17);
    expect(CLASS_ATTR_SELECTORS).toContain(".cm-editor");
    expect(ALLOWED_PROPERTIES).toHaveLength(53);
    expect(RESERVED_THEME_IDS).toEqual([
      "night",
      "light",
      "dark",
      "system",
      "default",
      "custom",
      "noteva",
    ]);
  });

  it("computes WCAG contrast and compares anchors on canvas and elevated surfaces", () => {
    expect(relativeLuminance("#000000")).toBeCloseTo(0, 5);
    expect(relativeLuminance("#ffffff")).toBeCloseTo(1, 5);
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 2);
    expect(contrastRatio("#ffffff", "#ffffff")).toBeCloseTo(1, 5);
    expect(relativeLuminance("var(--bg-canvas)")).toBeNaN();
    expect(contrastRatio("nope", "#ffffff")).toBeNaN();

    // Self-contained token constants (the tokens.css text check below verifies
    // the same values are present in the stylesheet).
    const blocks: Record<string, Record<string, string>> = {
      "paper-light": {
        "--bg-canvas": "#fcfcfb",
        "--bg-elevated": "#ffffff",
        "--text-primary": "#1f1e1b",
        "--text-secondary": "#5c5a54",
        "--text-muted": "#8c8980",
        "--accent": "#2563eb",
        "--text-on-accent": "#ffffff",
      },
      "paper-dark": {
        "--bg-canvas": "#16171a",
        "--bg-elevated": "#23262c",
        "--text-primary": "#e8e9ec",
        "--text-secondary": "#adb2bc",
        "--text-muted": "#7a818e",
        "--accent": "#60a5fa",
        "--text-on-accent": "#ffffff",
      },
      "mist-light": {
        "--bg-canvas": "#f2f4f3",
        "--bg-elevated": "#f8faf9",
        "--text-primary": "#212624",
        "--text-secondary": "#515955",
        "--text-muted": "#7c8580",
        "--accent": "#1d4ed8",
        "--text-on-accent": "#ffffff",
      },
      "mist-dark": {
        "--bg-canvas": "#151a18",
        "--bg-elevated": "#212925",
        "--text-primary": "#e6ece9",
        "--text-secondary": "#aab6b0",
        "--text-muted": "#7c8a84",
        "--accent": "#6aa8ff",
        "--text-on-accent": "#0f172a",
      },
      "craft-light": {
        "--bg-canvas": "#f7f1e6",
        "--bg-elevated": "#fffaf0",
        "--text-primary": "#2b241c",
        "--text-secondary": "#5c5142",
        "--text-muted": "#8a7d6a",
        "--accent": "#a5532a",
        "--text-on-accent": "#ffffff",
      },
      "craft-dark": {
        "--bg-canvas": "#1b1814",
        "--bg-elevated": "#2a2520",
        "--text-primary": "#ece4d8",
        "--text-secondary": "#bdb2a2",
        "--text-muted": "#8b8172",
        "--accent": "#e08a5a",
        "--text-on-accent": "#24140b",
      },
      "plain-light": {
        "--bg-canvas": "#ffffff",
        "--bg-elevated": "#ffffff",
        "--text-primary": "#37352f",
        "--text-secondary": "#66655f",
        "--text-muted": "#86857f",
        "--accent": "#1f6fd0",
        "--text-on-accent": "#ffffff",
      },
      "plain-dark": {
        "--bg-canvas": "#191919",
        "--bg-elevated": "#252525",
        "--text-primary": "#ebebeb",
        "--text-secondary": "#b5b5b2",
        "--text-muted": "#80807d",
        "--accent": "#4a9eea",
        "--text-on-accent": "#0d1b2a",
      },
    };

    for (const [name, palette] of Object.entries(blocks)) {
      const onCanvas = tokenContrast(palette);
      expect(onCanvas.primary, `${name} primary vs canvas`).toBeGreaterThanOrEqual(7);
      expect(onCanvas.secondary, `${name} secondary vs canvas`).toBeGreaterThanOrEqual(4.5);
      expect(onCanvas.muted, `${name} muted vs canvas`).toBeGreaterThanOrEqual(3);
      expect(onCanvas.accent, `${name} accent vs canvas`).toBeGreaterThanOrEqual(4.5);

      const onElevated = {
        primary: contrastRatio(palette["--text-primary"], palette["--bg-elevated"]),
        secondary: contrastRatio(palette["--text-secondary"], palette["--bg-elevated"]),
        muted: contrastRatio(palette["--text-muted"], palette["--bg-elevated"]),
        accent: contrastRatio(palette["--accent"], palette["--bg-elevated"]),
      };
      expect(onElevated.primary, `${name} primary vs elevated`).toBeGreaterThanOrEqual(7);
      expect(onElevated.secondary, `${name} secondary vs elevated`).toBeGreaterThanOrEqual(4.5);
      expect(onElevated.muted, `${name} muted vs elevated`).toBeGreaterThanOrEqual(3);
      expect(onElevated.accent, `${name} accent vs elevated`).toBeGreaterThanOrEqual(4.5);

      // PRD anchor values for the five newly added palettes (paper light/dark
      // keep their existing values).
      const expectedNew: Record<string, [number, number, number, number]> = {
        "mist-dark": [14.7, 8.41, 4.88, 7.26],
        "craft-light": [13.62, 6.89, 3.58, 4.83],
        "craft-dark": [14.03, 8.47, 4.62, 6.7],
        "plain-light": [12.26, 5.85, 3.7, 4.95],
        "plain-dark": [14.75, 8.55, 4.44, 6.17],
      };
      const expected = expectedNew[name];
      if (expected) {
        expect(onCanvas.primary.toFixed(2)).toBe(expected[0].toFixed(2));
        expect(onCanvas.secondary.toFixed(2)).toBe(expected[1].toFixed(2));
        expect(onCanvas.muted.toFixed(2)).toBe(expected[2].toFixed(2));
        expect(onCanvas.accent.toFixed(2)).toBe(expected[3].toFixed(2));
      }
    }

    // text-on-accent: all new palettes keep >= 4.5; paper dark intentionally
    // retains #ffffff (PRD token table; documented deviation: 2.54).
    for (const [name, palette] of Object.entries(blocks)) {
      const ratio = contrastRatio(palette["--text-on-accent"], palette["--accent"]);
      if (name === "paper-dark") {
        expect(ratio.toFixed(2)).toBe("2.54");
      } else {
        expect(ratio, `${name} text-on-accent`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("tokens.css smoke: 8 blocks, 62/64 props, no night theme, print replay", () => {
    expect(tokensCss.startsWith(":root,")).toBe(true);
    expect(tokensCss).not.toContain('data-theme="night"');

    const printIndex = tokensCss.indexOf("@media print");
    expect(printIndex).toBeGreaterThan(0);
    const mainCss = tokensCss.slice(0, printIndex);
    const printCss = tokensCss.slice(printIndex);

    const blocks = new Map<string, string>();
    const blockRe = /([^{}]+)\{([^{}]*)\}/g;
    let blockMatch: RegExpExecArray | null;
    while ((blockMatch = blockRe.exec(mainCss)) !== null) {
      const selector = blockMatch[1].trim().replace(/\s+/g, " ");
      if (!selector.includes("data-theme")) continue;
      blocks.set(selector, blockMatch[2]);
    }
    expect(blocks.size).toBe(8);

    for (const preset of BUILTIN_PRESETS) {
      for (const scheme of ["light", "dark"] as const) {
        const bare = `[data-theme="${preset}"][data-color-scheme="${scheme}"]`;
        const key =
          preset === "paper" && scheme === "light"
            ? `:root, ${bare}`
            : bare;
        const body = blocks.get(key);
        expect(body, `missing block ${key}`).toBeDefined();
        const value = body as string;
        expect(value).toContain(`color-scheme: ${scheme};`);
        expect(value).toContain("--bg-canvas:");
        const propCount = (value.match(/^\s*--[a-z0-9-]+:/gm) ?? []).length;
        expect(propCount, `${key} prop count`).toBe(
          preset === "paper" && scheme === "light" ? 64 : 62,
        );
        for (const token of THEME_COLOR_TOKENS) {
          expect(value, `${key} missing ${token}`).toContain(`${token}:`);
        }
        if (preset === "paper" && scheme === "light") {
          for (const token of THEME_FONT_TOKENS) {
            expect(value, `${key} missing ${token}`).toContain(`${token}:`);
          }
        } else {
          for (const token of THEME_FONT_TOKENS) {
            expect(value, `${key} unexpected ${token}`).not.toContain(`${token}:`);
          }
        }
      }
    }

    for (const preset of BUILTIN_PRESETS) {
      const replaySelector = new RegExp(
        `\\[data-theme="${preset}"\\]\\[data-color-scheme="light"\\],\\s*\\[data-theme="${preset}"\\]\\[data-color-scheme="dark"\\]\\s*\\{[^{}]*--bg-canvas:`,
      );
      expect(printCss, `print replay ${preset}`).toMatch(replaySelector);
    }
  });
});

// ---------------------------------------------------------------------------
// Migration / normalization / resolution
// ---------------------------------------------------------------------------

describe("legacy migration and appearance normalization", () => {
  it("migrates legacy noteva-theme values to preset/colorScheme", () => {
    expect(migrateLegacyTheme("paper")).toEqual({ preset: "paper", colorScheme: "light" });
    expect(migrateLegacyTheme("mist")).toEqual({ preset: "mist", colorScheme: "light" });
    expect(migrateLegacyTheme("night")).toEqual({ preset: "paper", colorScheme: "dark" });
    expect(migrateLegacyTheme("unknown")).toEqual({ preset: "paper", colorScheme: "light" });
    expect(migrateLegacyTheme("")).toEqual({ preset: "paper", colorScheme: "light" });
    expect(migrateLegacyTheme(null)).toEqual({ preset: "paper", colorScheme: "light" });
    expect(migrateLegacyTheme(undefined)).toEqual({ preset: "paper", colorScheme: "light" });
  });

  it("normalizes arbitrary appearance payloads", () => {
    expect(isColorMode("system")).toBe(true);
    expect(isColorMode("auto")).toBe(false);
    expect(normalizeAppearance(null)).toEqual(DEFAULT_APPEARANCE);
    expect(normalizeAppearance(undefined)).toEqual(DEFAULT_APPEARANCE);
    expect(normalizeAppearance([])).toEqual(DEFAULT_APPEARANCE);
    expect(normalizeAppearance("paper")).toEqual(DEFAULT_APPEARANCE);
    expect(normalizeAppearance({})).toEqual(DEFAULT_APPEARANCE);
    expect(normalizeAppearance({ preset: "mist", colorScheme: "system" })).toEqual({
      preset: "mist",
      colorScheme: "system",
    });
    expect(normalizeAppearance({ preset: "my-custom-1", colorScheme: "dark" })).toEqual({
      preset: "my-custom-1",
      colorScheme: "dark",
    });
    expect(normalizeAppearance({ preset: "night", colorScheme: "bogus" })).toEqual({
      preset: "paper",
      colorScheme: "light",
    });
    expect(normalizeAppearance({ preset: "custom", colorScheme: "dark" })).toEqual({
      preset: "paper",
      colorScheme: "dark",
    });
    expect(normalizeAppearance({ preset: "Paper", colorScheme: "system" })).toEqual({
      preset: "paper",
      colorScheme: "system",
    });
    expect(normalizeAppearance({ preset: "a".repeat(33), colorScheme: "dark" })).toEqual({
      preset: "paper",
      colorScheme: "dark",
    });
    expect(normalizeAppearance({ preset: "craft", colorScheme: "dark", extra: 1 })).toEqual({
      preset: "craft",
      colorScheme: "dark",
    });
  });

  it("maps appearance back to the legacy noteva-theme compat key", () => {
    const cases: Array<[string, "light" | "dark", string]> = [
      ["paper", "light", "paper"],
      ["mist", "light", "mist"],
      ["craft", "light", "paper"],
      ["plain", "light", "paper"],
      ["my-custom", "light", "paper"],
      ["paper", "dark", "night"],
      ["mist", "dark", "night"],
      ["craft", "dark", "night"],
      ["my-custom", "dark", "night"],
    ];
    for (const [preset, resolved, expected] of cases) {
      expect(
        legacyThemeFromAppearance({ preset, colorScheme: "light" }, resolved),
        `${preset}/${resolved}`,
      ).toBe(expected);
    }
  });

  it("resolves light/dark/system against prefersDark", () => {
    expect(resolveColorScheme("light", false)).toBe("light");
    expect(resolveColorScheme("light", true)).toBe("light");
    expect(resolveColorScheme("dark", false)).toBe("dark");
    expect(resolveColorScheme("dark", true)).toBe("dark");
    expect(resolveColorScheme("system", false)).toBe("light");
    expect(resolveColorScheme("system", true)).toBe("dark");
  });

  it("resolves Mermaid themes for every preset/scheme combination", () => {
    for (const preset of [...BUILTIN_PRESETS, "my-custom"]) {
      expect(resolveMermaidTheme(preset, "dark")).toBe("dark");
    }
    expect(resolveMermaidTheme("mist", "light")).toBe("neutral");
    expect(resolveMermaidTheme("mist", null)).toBe("neutral");
    expect(resolveMermaidTheme("mist", undefined)).toBe("neutral");
    for (const preset of ["paper", "craft", "plain", "my-custom"]) {
      expect(resolveMermaidTheme(preset, "light")).toBe("default");
    }
    expect(resolveMermaidTheme(null, "light")).toBe("default");
    expect(resolveMermaidTheme(undefined, "dark")).toBe("dark");
  });
});

// ---------------------------------------------------------------------------
// Theme ids
// ---------------------------------------------------------------------------

describe("theme ids", () => {
  it("validates id shape, reserved names and Windows device names", () => {
    expect(isValidThemeId("paper")).toBe(true);
    expect(isValidThemeId("my-theme-1")).toBe(true);
    expect(isValidThemeId("a")).toBe(true);
    expect(isValidThemeId("a-")).toBe(true);
    expect(isValidThemeId("0abc")).toBe(true);
    expect(isValidThemeId("a" + "b".repeat(31))).toBe(true);
    expect(isValidThemeId("a" + "b".repeat(32))).toBe(false);
    expect(isValidThemeId("")).toBe(false);
    expect(isValidThemeId("-abc")).toBe(false);
    expect(isValidThemeId("My-Theme")).toBe(false);
    expect(isValidThemeId("my_theme")).toBe(false);
    expect(isValidThemeId("my theme")).toBe(false);
    expect(isValidThemeId("中文")).toBe(false);
    expect(isValidThemeId(null)).toBe(false);
    expect(isValidThemeId(42)).toBe(false);
    for (const reserved of RESERVED_THEME_IDS) {
      expect(isValidThemeId(reserved), reserved).toBe(false);
    }
    for (const device of [
      "con",
      "prn",
      "aux",
      "nul",
      "com1",
      "com9",
      "lpt1",
      "lpt9",
    ]) {
      expect(isValidThemeId(device), device).toBe(false);
    }
    expect(isValidThemeId("con-theme")).toBe(true);
    expect(isValidThemeId("console")).toBe(true);
    expect(isValidThemeId("noteva-theme")).toBe(true);
  });

  it("suggests valid ids from imported file names", () => {
    expect(suggestThemeId("My Theme.css")).toBe("my-theme");
    expect(suggestThemeId("A--B.CSS")).toBe("a-b");
    expect(suggestThemeId("night.css")).toBe("night-theme");
    expect(suggestThemeId("custom.css")).toBe("custom-theme");
    expect(suggestThemeId("con.css")).toBe("con-theme");
    expect(suggestThemeId("Com1.CSS")).toBe("com1-theme");
    expect(suggestThemeId("")).toBe("custom-theme");
    expect(suggestThemeId(".css")).toBe("custom-theme");
    expect(suggestThemeId("我的 主题!.css")).toBe("custom-theme");
    expect(suggestThemeId("a".repeat(40) + ".css")).toBe("a".repeat(32));
    expect(suggestThemeId("a".repeat(31) + "-b.css")).toBe("a".repeat(31));
    const suggested = suggestThemeId("@@@.css");
    expect(suggested).toBe("custom-theme");
    for (const sample of ["My Theme.css", "night.css", "a".repeat(40), "con.css"]) {
      expect(isValidThemeId(suggestThemeId(sample)), sample).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Scan normalization
// ---------------------------------------------------------------------------

describe("normalizeCssForScan", () => {
  it("strips BOM, lowercases ASCII, strips comments and decodes escapes", () => {
    const bom = normalizeCssForScan("\uFEFFH1 { COLOR: RED; }");
    expect(bom.ok).toBe(true);
    if (bom.ok) {
      expect(bom.text).toBe("h1 { color: red; }");
      expect(bom.lines[0]).toBe(1);
    }

    const comment = normalizeCssForScan('a { content: "/*"; color: red; }');
    expect(comment.ok).toBe(true);
    if (comment.ok) expect(comment.text).toContain('"/*"');

    const stripped = normalizeCssForScan("/* < */ H1 { color: red; }");
    expect(stripped.ok).toBe(true);
    if (stripped.ok) {
      expect(stripped.text).toBe(" h1 { color: red; }");
      expect(stripped.text.trim()).toBe("h1 { color: red; }");
      expect(stripped.text).not.toContain("<");
    }

    const escaped = normalizeCssForScan("@\\69 mport \\75 rl(x) \\000075rl(y) u\\72 l(z)");
    expect(escaped.ok).toBe(true);
    if (escaped.ok) {
      expect(escaped.text).toBe("@import url(x) url(y) url(z)");
    }

    const collapsed = normalizeCssForScan("h1 {\n\n   color:\tred;\r\n}");
    expect(collapsed.ok).toBe(true);
    if (collapsed.ok) {
      expect(collapsed.text).toBe("h1 { color: red; }");
    }
  });

  it("rejects control characters except tab, LF and CR, tracking lines", () => {
    expect(normalizeCssForScan("h1 {\tcolor: red;\r\n}").ok).toBe(true);
    const nul = normalizeCssForScan("h1 { color: red; }\n\u0000");
    expect(nul).toEqual({
      ok: false,
      reason: "invalid",
      line: 2,
      message: "主题文件包含不允许的控制字符（第 2 行）",
    });
    const bel = normalizeCssForScan("h1 { color: red; }\n\u0007");
    expect(bel.ok).toBe(false);
    if (!bel.ok) expect(bel.line).toBe(2);
    expect(normalizeCssForScan("h1 {\n\u007f}").ok).toBe(false);
    expect(normalizeCssForScan("h1 {\n\u0085}").ok).toBe(false);
  });

  it("tracks original lines across comments, escapes and escaped newlines", () => {
    const result = normalizeCssForScan(
      "/* line 1\nline 2 */\nh1 {\n  color: red;\n  x: \\75 rl;\n}",
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      const index = result.text.indexOf("url");
      expect(index).toBeGreaterThan(0);
      expect(result.lines[index]).toBe(5);
    }
  });
});

// ---------------------------------------------------------------------------
// Shared fixtures H-01..H-32 (reject)
// ---------------------------------------------------------------------------

interface HFixture {
  id: string;
  source: string;
  reason: "forbidden" | "invalid";
  line?: number;
}

const H_FIXTURES: HFixture[] = [
  { id: "H-01", source: '@import "x.css";', reason: "forbidden", line: 1 },
  { id: "H-02", source: '@IMPORT "x.css";', reason: "forbidden" },
  { id: "H-03", source: '@\\69 mport "x.css";', reason: "forbidden" },
  { id: "H-04", source: '@\\000069mport "x.css";', reason: "forbidden" },
  {
    id: "H-05",
    source: "h1 { background: url(http://example.com/a.png); }",
    reason: "forbidden",
  },
  {
    id: "H-06",
    source: "h1 { background: URL(https://example.com/a.png); }",
    reason: "forbidden",
  },
  {
    id: "H-07",
    source: "h1 { background: \\75 rl(https://example.com/a.png); }",
    reason: "forbidden",
  },
  {
    id: "H-08",
    source: "h1 { background: \\000075rl(https://example.com/a.png); }",
    reason: "forbidden",
  },
  {
    id: "H-09",
    source: "h1 { background: u\\72 l(https://example.com/a.png); }",
    reason: "forbidden",
  },
  {
    id: "H-10",
    source: "h1 { background: ur/**/l(https://example.com/a.png); }",
    reason: "forbidden",
  },
  {
    id: "H-11",
    source: "h1 { background: url (http://example.com/a.png); }",
    reason: "forbidden",
  },
  {
    id: "H-12",
    source: "h1 { background: url\n(http://example.com/a.png); }",
    reason: "forbidden",
    line: 1,
  },
  {
    id: "H-13",
    source: "h1 { background: ur\\\nl(http://example.com/a.png); }",
    reason: "forbidden",
  },
  {
    id: "H-14",
    source: "h1 { background: url(data:image/png;base64,AAAA); }",
    reason: "forbidden",
  },
  {
    id: "H-15",
    source: "h1 { background: url(file:///C:/x.png); }",
    reason: "forbidden",
  },
  { id: "H-16", source: "h1 { background: url(#frag); }", reason: "forbidden" },
  {
    id: "H-17",
    source: 'h1 { background: image-set("https://example.com/x.png" 1x); }',
    reason: "forbidden",
  },
  {
    id: "H-18",
    source: 'h1 { background: -webkit-image-set("https://example.com/x.png" 1x); }',
    reason: "forbidden",
  },
  {
    id: "H-19",
    source: "h1 { background: cross-fade(a, b); }",
    reason: "forbidden",
  },
  { id: "H-20", source: "h1 { x: src(foo); }", reason: "forbidden" },
  { id: "H-21", source: "h1 { width: expression(alert(1)); }", reason: "forbidden" },
  { id: "H-22", source: "h1 { x: javascript:alert(1); }", reason: "forbidden" },
  { id: "H-23", source: "h1 { x: vbscript:msgbox(1); }", reason: "forbidden" },
  { id: "H-24", source: "a { behavior: x; }", reason: "forbidden" },
  { id: "H-25", source: "a { -moz-binding: x; }", reason: "forbidden" },
  {
    id: "H-26",
    source: "@font-face { font-family: x; src: url(https://example.com/f.woff2); }",
    reason: "forbidden",
  },
  { id: "H-27", source: "h1 { color: red; }\n</style>", reason: "forbidden", line: 2 },
  { id: "H-28", source: "<!-- x -->", reason: "forbidden", line: 1 },
  { id: "H-29", source: "h1 { x: <sCrIpT>; }", reason: "forbidden", line: 1 },
  { id: "H-30", source: "h1 { color: red; }\n\u0000", reason: "invalid" },
  { id: "H-31", source: "h1 { color: red; }\n\u0007", reason: "invalid" },
  {
    id: "H-32",
    source: "/* noteva-theme name: x */\nh1 { color: red; }\n</style>",
    reason: "forbidden",
    line: 3,
  },
];

describe("shared reject fixtures H-01..H-32", () => {
  for (const fixture of H_FIXTURES) {
    it(`${fixture.id} rejects as ${fixture.reason}`, () => {
      const result = parseThemeCss(fixture.source, DEMO_ID);
      expect(result.ok, fixture.id).toBe(false);
      if (result.ok) return;
      expect(result.reason, fixture.id).toBe(fixture.reason);
      if (fixture.line !== undefined) {
        expect(result.line, fixture.id).toBe(fixture.line);
      }
      expect(result.message.length).toBeGreaterThan(0);
      expect(result.message).toMatch(/[\u4e00-\u9fff]/);
    });
  }

  it("uses the PRD Chinese messages for each forbidden construct", () => {
    const cases: Array<[string, string]> = [
      ['@import "x.css";', "自定义主题不允许 @import（第 1 行）"],
      [
        "h1 { background: url(http://example.com/a.png); }",
        "自定义主题不允许 url() 资源引用（第 1 行）；图片请使用文档自身资源，主题只改样式",
      ],
      [
        "h1 { width: expression(alert(1)); }",
        "自定义主题包含不允许的脚本表达式（第 1 行，命中 expression()）",
      ],
      [
        "h1 { x: javascript:alert(1); }",
        "自定义主题包含不允许的脚本表达式（第 1 行，命中 javascript:）",
      ],
      [
        "a { -moz-binding: x; }",
        "自定义主题包含不允许的属性（第 1 行，命中 -moz-binding）",
      ],
      [
        "a { behavior: x; }",
        "自定义主题包含不允许的属性（第 1 行，命中 behavior:）",
      ],
      ["<!-- x -->", "自定义主题不允许包含 < 字符（第 1 行）"],
      ["h1 { x: src(foo); }", "自定义主题不允许 src()（第 1 行）"],
    ];
    for (const [source, expected] of cases) {
      const result = parseThemeCss(source, DEMO_ID);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.message).toBe(expected);
    }
  });

  it("reports the earliest forbidden hit and accepts whitespace after @", () => {
    const firstUrl = parseThemeCss(
      "h1 { background: url(x); }\n</style>",
      DEMO_ID,
    );
    expect(firstUrl.ok).toBe(false);
    if (!firstUrl.ok) {
      expect(firstUrl.line).toBe(1);
      expect(firstUrl.message).toContain("url()");
    }
    const spacedImport = parseThemeCss('@   import "x.css";', DEMO_ID);
    expect(spacedImport.ok).toBe(false);
    if (!spacedImport.ok) expect(spacedImport.reason).toBe("forbidden");
    const escapedOnLine2 = parseThemeCss(
      'h1 { color: red; }\n@\\69 mport "x.css";',
      DEMO_ID,
    );
    expect(escapedOnLine2.ok).toBe(false);
    if (!escapedOnLine2.ok) expect(escapedOnLine2.line).toBe(2);
  });

  it("rejects invalid ids, oversized sources and non-string sources", () => {
    const badId = parseThemeCss("h1 { color: red; }", "night");
    expect(badId).toEqual({
      ok: false,
      reason: "invalid",
      message: "主题标识无效（仅允许小写字母、数字与连字符，且不能是保留名）",
    });
    expect(parseThemeCss("h1 { color: red; }", "Bad_Id").ok).toBe(false);
    const tooLarge = parseThemeCss("a".repeat(THEME_CSS_MAX_BYTES + 1), DEMO_ID);
    expect(tooLarge).toEqual({
      ok: false,
      reason: "too-large",
      message: "主题文件超过 64 KiB 上限，请精简后再试",
    });
    // Multi-byte content counts UTF-8 bytes, not UTF-16 code units.
    const multibyte = parseThemeCss("中".repeat(22_000), DEMO_ID);
    expect(multibyte.ok).toBe(false);
    if (!multibyte.ok) expect(multibyte.reason).toBe("too-large");
    const notString = parseThemeCss(123 as unknown as string, DEMO_ID);
    expect(notString.ok).toBe(false);
    if (!notString.ok) expect(notString.reason).toBe("invalid-encoding");
  });
});

// ---------------------------------------------------------------------------
// Shared accept fixtures P-01..P-11
// ---------------------------------------------------------------------------

describe("shared accept fixtures P-01..P-11", () => {
  it("P-01 root variables emit a scoped light/dark block", () => {
    const result = parseThemeCss(
      ":root { --bg-canvas: #ffffff; --accent: rgb(37, 99, 235); }",
      DEMO_ID,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.css).toBe(
      `[data-theme="${DEMO_ID}"][data-color-scheme="light"], [data-theme="${DEMO_ID}"][data-color-scheme="dark"] { --bg-canvas: #ffffff; --accent: rgb(37, 99, 235); }`,
    );
    expect(result.issues).toEqual([]);
    expect(result.issueTotal).toBe(0);
    expect(result.ruleCount).toBe(1);
    expect(result.previewColors).toEqual({
      canvas: "#ffffff",
      accent: "rgb(37, 99, 235)",
    });
  });

  it("P-02 document selector is scoped to prose and CodeMirror", () => {
    const result = parseThemeCss("h1 { color: var(--text-primary); }", DEMO_ID);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.css).toBe(
      `[data-theme="${DEMO_ID}"] .noteva-prose h1, [data-theme="${DEMO_ID}"] .cm-editor h1 { color: var(--text-primary); }`,
    );
    expect(result.ruleCount).toBe(1);
  });

  it("P-03 dark :root wraps in @media screen", () => {
    const result = parseThemeCss(
      ':root[data-color-scheme="dark"] { --bg-canvas: #1c1c1e; --text-primary: #f5f5f4; }',
      DEMO_ID,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.css).toBe(
      `@media screen { [data-theme="${DEMO_ID}"][data-color-scheme="dark"] { --bg-canvas: #1c1c1e; --text-primary: #f5f5f4; } }`,
    );
    expect(result.issues).toEqual([]);
  });

  it("P-04 @media is accepted with an unsupported-at-rule issue", () => {
    const result = parseThemeCss(
      "@media (prefers-color-scheme: dark) { h1 { color: #ffffff; } }",
      DEMO_ID,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.issues.length).toBeGreaterThanOrEqual(1);
    expect(result.issues[0].kind).toBe("unsupported-at-rule");
    expect(result.issues[0].message).toBe(
      '@media 不支持；深色请用 :root[data-color-scheme="dark"]',
    );
    expect(result.css).toBe("");
    expect(result.ruleCount).toBe(0);
  });

  it("P-05 @font-face is accepted with an issue", () => {
    const result = parseThemeCss(
      "@font-face { font-family: x; src: local(x); }",
      DEMO_ID,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.issues.length).toBeGreaterThanOrEqual(1);
    expect(result.issues[0].kind).toBe("unsupported-at-rule");
    expect(result.issues[0].message).toBe("@font-face 不支持；自定义主题不能加载字体");
  });

  it("P-06 strips comments before the < scan", () => {
    const result = parseThemeCss("/* < */ h1 { color: #ffffff; }", DEMO_ID);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.css).not.toBe("");
    expect(result.css).toContain("color: #ffffff;");
  });

  it("P-07 extracts metadata only from the first token comment", () => {
    const result = parseThemeCss(
      "/* noteva-theme name: 夹具主题 */\n:root { --accent: #2563eb; }",
      DEMO_ID,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.meta.name).toBe("夹具主题");
    expect(result.css).toContain("--accent: #2563eb;");
  });

  it("P-08 preserves color-mix values", () => {
    const result = parseThemeCss(
      "h1 { color: color-mix(in srgb, #ffffff 50%, #000000); }",
      DEMO_ID,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.css).toContain("color: color-mix(in srgb, #ffffff 50%, #000000);");
    expect(result.issues).toEqual([]);
  });

  it("P-09 silently ignores @charset", () => {
    const result = parseThemeCss(
      '@charset "utf-8";\n:root { --accent: #2563eb; }',
      DEMO_ID,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.issues).toEqual([]);
    expect(result.issueTotal).toBe(0);
    expect(result.css).toContain("--accent: #2563eb;");
  });

  it("P-10 empty string is accepted with empty output", () => {
    const result = parseThemeCss("", DEMO_ID);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.css).toBe("");
    expect(result.issues).toEqual([]);
    expect(result.issueTotal).toBe(0);
    expect(result.ruleCount).toBe(0);
    expect(result.meta).toEqual({});
  });

  it("P-11 comment-only source is accepted with empty output", () => {
    const result = parseThemeCss("/* only comment */", DEMO_ID);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.css).toBe("");
    expect(result.issues).toEqual([]);
    expect(result.issueTotal).toBe(0);
    expect(result.ruleCount).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Parser ignored categories, snapshots and boundaries
// ---------------------------------------------------------------------------

describe("parseThemeCss ignored categories", () => {
  it("ignores unsupported at-rules with specific Chinese messages", () => {
    const keyframes = parseThemeCss(
      "@keyframes spin { from { opacity: 0; } to { opacity: 1; } }\nh1 { color: red; }",
      DEMO_ID,
    );
    expect(keyframes.ok).toBe(true);
    if (!keyframes.ok) return;
    expect(keyframes.issues[0]).toMatchObject({
      kind: "unsupported-at-rule",
      line: 1,
      message: "不支持的 @ 规则：@keyframes",
    });
    expect(keyframes.css).toContain("h1 { color: red; }");
    expect(keyframes.ruleCount).toBe(1);

    const other = parseThemeCss("@supports (display: grid) { h1 { color: red; } }", DEMO_ID);
    expect(other.ok).toBe(true);
    if (other.ok) {
      expect(other.issues[0].message).toBe("不支持的 @ 规则：@supports");
      expect(other.css).toBe("");
    }

    const webkit = parseThemeCss("@-webkit-keyframes x { from { opacity: 0; } }", DEMO_ID);
    expect(webkit.ok).toBe(true);
    if (webkit.ok) expect(webkit.issues[0].message).toBe("不支持的 @ 规则：@keyframes");
  });

  it("rejects non-whitelisted selectors", () => {
    const selectors = [
      "body",
      ".status-bar",
      "*",
      "h1:hover",
      "h1 > span",
      "h1, h2",
      ":root .modal-card",
      "h1 + p",
      "h1:hov",
    ];
    for (const selector of selectors) {
      const result = parseThemeCss(`${selector} { color: red; }`, DEMO_ID);
      expect(result.ok, selector).toBe(true);
      if (!result.ok) continue;
      expect(result.css, selector).toBe("");
      expect(result.issues.length, selector).toBeGreaterThanOrEqual(1);
      expect(result.issues[0].kind, selector).toBe("unsupported-selector");
      expect(result.issues[0].message, selector).toBe("选择器不在允许列表");
      expect(result.issues[0].selector, selector).toBe(selector);
    }
  });

  it("accepts whitelisted single and two-segment selectors with correct scoping", () => {
    const single = parseThemeCss(".noteva-prose h1 { color: red; }", DEMO_ID);
    expect(single.ok).toBe(true);
    if (single.ok) {
      expect(single.css).toBe(
        `[data-theme="${DEMO_ID}"] .noteva-prose h1 { color: red; }`,
      );
    }
    const cm = parseThemeCss(".cm-editor h1 { color: red; }", DEMO_ID);
    expect(cm.ok).toBe(true);
    if (cm.ok) {
      expect(cm.css).toBe(`[data-theme="${DEMO_ID}"] .cm-editor h1 { color: red; }`);
    }
    const callout = parseThemeCss(
      'blockquote[data-callout="info"] .callout-body { color: red; }',
      DEMO_ID,
    );
    expect(callout.ok).toBe(true);
    if (callout.ok) {
      expect(callout.css).toBe(
        `[data-theme="${DEMO_ID}"] .noteva-prose blockquote[data-callout="info"] .callout-body, [data-theme="${DEMO_ID}"] .cm-editor blockquote[data-callout="info"] .callout-body { color: red; }`,
      );
    }
    expect(isAllowedDocumentSelector("h1")).toBe(true);
    expect(isAllowedDocumentSelector(".noteva-prose h1")).toBe(true);
    expect(isAllowedDocumentSelector("blockquote[data-callout]")).toBe(true);
    expect(isAllowedDocumentSelector("h1 p")).toBe(true);
    expect(isAllowedDocumentSelector("")).toBe(false);
    expect(isAllowedDocumentSelector("h1:hover")).toBe(false);
  });

  it("rejects non-whitelisted properties and typography preferences", () => {
    const result = parseThemeCss(
      "h1 { position: fixed; z-index: 9999; pointer-events: auto; color: red; }",
      DEMO_ID,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.css).toContain("color: red;");
    expect(result.css).not.toContain("position");
    expect(result.issues.map((issue) => issue.kind)).toEqual([
      "unsupported-property",
      "unsupported-property",
      "unsupported-property",
    ]);
    for (const issue of result.issues) {
      expect(issue.message).toBe("属性不在允许列表");
      expect(issue.line).toBe(1);
    }

    const typography = parseThemeCss(
      "h1 { font-family: serif; font-size: 14px; line-height: 1.5; text-indent: 2em; }",
      DEMO_ID,
    );
    expect(typography.ok).toBe(true);
    if (!typography.ok) return;
    expect(typography.css).toBe("");
    expect(typography.issues).toHaveLength(4);
    for (const issue of typography.issues) {
      expect(issue.kind).toBe("unsupported-property");
      expect(issue.message).toBe("属于排版偏好，本批不支持");
    }
  });

  it("reports malformed declarations: nested rule, missing colon/prop/value, missing block", () => {
    const nested = parseThemeCss("h1 { color: red; span { color: blue; } }", DEMO_ID);
    expect(nested.ok).toBe(true);
    if (nested.ok) {
      expect(nested.issues).toEqual([
        {
          line: 1,
          selector: "span",
          kind: "invalid-declaration",
          message: "不支持嵌套规则",
        },
      ]);
      expect(nested.css).toContain("color: red;");
      expect(nested.css).not.toContain("color: blue;");
    }

    const noColon = parseThemeCss("h1 { color red; }", DEMO_ID);
    expect(noColon.ok).toBe(true);
    if (noColon.ok) {
      expect(noColon.issues[0]).toMatchObject({
        kind: "invalid-declaration",
        property: "color red",
        message: "声明缺少冒号",
      });
      expect(noColon.css).toBe("");
    }

    const noProp = parseThemeCss("h1 { : red; }", DEMO_ID);
    expect(noProp.ok).toBe(true);
    if (noProp.ok) {
      expect(noProp.issues[0]).toMatchObject({
        kind: "invalid-declaration",
        message: "声明缺少属性名",
      });
    }

    const noValue = parseThemeCss("h1 { color: ; }", DEMO_ID);
    expect(noValue.ok).toBe(true);
    if (noValue.ok) {
      expect(noValue.issues[0]).toMatchObject({
        kind: "invalid-declaration",
        property: "color",
        message: "声明缺少值",
      });
      expect(noValue.css).toBe("");
    }

    const trailing = parseThemeCss("h1 { color: red; } trailing", DEMO_ID);
    expect(trailing.ok).toBe(true);
    if (trailing.ok) {
      expect(trailing.issues[0]).toMatchObject({
        kind: "invalid-declaration",
        property: "trailing",
        message: "缺少规则块（选择器后应为 { ... }）",
      });
      expect(trailing.css).toContain("h1");
    }
  });

  it("restricts root blocks to valid custom properties and length limits", () => {
    const nonCustom = parseThemeCss(":root { color: red; }", DEMO_ID);
    expect(nonCustom.ok).toBe(true);
    if (nonCustom.ok) {
      expect(nonCustom.css).toBe("");
      expect(nonCustom.issues[0]).toMatchObject({
        kind: "unsupported-property",
        property: "color",
        message: "根变量块只允许自定义属性（--name）",
      });
    }

    const badName = parseThemeCss(":root { --x_y: red; }", DEMO_ID);
    expect(badName.ok).toBe(true);
    if (badName.ok) {
      expect(badName.css).toBe("");
      expect(badName.issues[0]).toMatchObject({
        kind: "unsupported-property",
        property: "--x_y",
        message: "自定义属性名不合法（-- 后仅允许 1–48 位小写字母、数字、连字符）",
      });
    }

    const tooLongName = parseThemeCss(`:root { --${"a".repeat(49)}: red; }`, DEMO_ID);
    expect(tooLongName.ok).toBe(true);
    if (tooLongName.ok) {
      expect(tooLongName.css).toBe("");
      expect(tooLongName.issues[0].message).toBe(
        "自定义属性名不合法（-- 后仅允许 1–48 位小写字母、数字、连字符）",
      );
    }

    const maxName = parseThemeCss(`:root { --${"a".repeat(48)}: red; }`, DEMO_ID);
    expect(maxName.ok).toBe(true);
    if (maxName.ok) expect(maxName.ruleCount).toBe(1);

    const longValue = parseThemeCss(`:root { --x: ${"b".repeat(201)}; }`, DEMO_ID);
    expect(longValue.ok).toBe(true);
    if (longValue.ok) {
      expect(longValue.css).toBe("");
      expect(longValue.issues[0]).toMatchObject({
        kind: "unsupported-value",
        property: "--x",
        message: "值超过 200 字符",
      });
    }

    const docLongValue = parseThemeCss(`h1 { color: ${"a".repeat(201)}; }`, DEMO_ID);
    expect(docLongValue.ok).toBe(true);
    if (docLongValue.ok) {
      expect(docLongValue.css).toBe("");
      expect(docLongValue.issues[0]).toMatchObject({
        kind: "unsupported-value",
        property: "color",
        message: "值超过 200 字符",
      });
    }

    const braces = parseThemeCss('h1 { color: "a{b}"; }', DEMO_ID);
    expect(braces.ok).toBe(true);
    if (braces.ok) {
      expect(braces.css).toBe("");
      expect(braces.issues[0]).toMatchObject({
        kind: "unsupported-value",
        property: "color",
        message: "值包含不允许的字符",
      });
    }
  });

  it("keeps var()/rgb()/hsl() values and strips !important", () => {
    const result = parseThemeCss(
      "h1 { color: var(--text-primary) !important; background: rgb(1, 2, 3); border-color: hsl(210 50% 40%); }",
      DEMO_ID,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.css).toContain("color: var(--text-primary);");
    expect(result.css).toContain("background: rgb(1, 2, 3);");
    expect(result.css).toContain("border-color: hsl(210 50% 40%);");
    expect(result.css).not.toContain("important");
  });

  it("normalizes duplicate declarations with later value winning", () => {
    const doc = parseThemeCss("h1 { color: red; color: blue; }", DEMO_ID);
    expect(doc.ok).toBe(true);
    if (doc.ok) {
      expect(doc.css).toBe(
        `[data-theme="${DEMO_ID}"] .noteva-prose h1, [data-theme="${DEMO_ID}"] .cm-editor h1 { color: blue; }`,
      );
    }
    const root = parseThemeCss(":root { --accent: red; --accent: blue; }", DEMO_ID);
    expect(root.ok).toBe(true);
    if (root.ok) {
      expect(root.css).toContain("--accent: blue;");
      expect(root.css).not.toContain("--accent: red;");
    }
  });

  it("normalizes metadata comments (present, absent, non-first, overlong)", () => {
    const withDescription = parseThemeCss(
      `/* noteva-theme name: 我的主题 description: ${"描".repeat(80)} */\n:root { --accent: #2563eb; }`,
      DEMO_ID,
    );
    expect(withDescription.ok).toBe(true);
    if (withDescription.ok) {
      expect(withDescription.meta.name).toBe("我的主题");
      expect(withDescription.meta.description).toHaveLength(60);
      expect(withDescription.meta.description).toBe("描".repeat(60));
    }

    const longName = parseThemeCss(
      `/* noteva-theme name: ${"名".repeat(30)} */\n:root { --accent: #2563eb; }`,
      DEMO_ID,
    );
    expect(longName.ok).toBe(true);
    if (longName.ok) {
      expect(longName.meta.name).toBe("名".repeat(24));
    }

    const absent = parseThemeCss(":root { --accent: #2563eb; }", DEMO_ID);
    expect(absent.ok).toBe(true);
    if (absent.ok) expect(absent.meta).toEqual({});

    const nonFirst = parseThemeCss(
      "h1 { color: red; }\n/* noteva-theme name: x */",
      DEMO_ID,
    );
    expect(nonFirst.ok).toBe(true);
    if (nonFirst.ok) expect(nonFirst.meta).toEqual({});

    const notMarker = parseThemeCss(
      "/* other name: x */\n:root { --accent: #2563eb; }",
      DEMO_ID,
    );
    expect(notMarker.ok).toBe(true);
    if (notMarker.ok) expect(notMarker.meta).toEqual({});

    const unknownKeys = parseThemeCss(
      "/* noteva-theme author: someone name: 只有名称 */\n:root { --accent: #2563eb; }",
      DEMO_ID,
    );
    expect(unknownKeys.ok).toBe(true);
    if (unknownKeys.ok) {
      expect(unknownKeys.meta.name).toBe("只有名称");
      expect(Object.keys(unknownKeys.meta)).toEqual(["name"]);
    }
  });

  it("computes previewColors only from valid color values on :root", () => {
    const result = parseThemeCss(
      ":root { --bg-canvas: #ffffff; --text-primary: #111111; --accent: rgb(1, 2, 3); }",
      DEMO_ID,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.previewColors).toEqual({
        canvas: "#ffffff",
        text: "#111111",
        accent: "rgb(1, 2, 3)",
      });
    }

    const invalidColors = parseThemeCss(
      ":root { --bg-canvas: red; --text-primary: 1px solid red; --accent: var(--x); }",
      DEMO_ID,
    );
    expect(invalidColors.ok).toBe(true);
    if (invalidColors.ok) {
      expect(invalidColors.previewColors).toEqual({ canvas: "red" });
    }

    const noRoot = parseThemeCss("h1 { color: red; }", DEMO_ID);
    expect(noRoot.ok).toBe(true);
    if (noRoot.ok) expect(noRoot.previewColors).toBeUndefined();
  });

  it("merges previewColors from every top-level :root block in source order (later wins)", () => {
    const split = parseThemeCss(
      ":root { --bg-canvas: #111111; }\n:root { --accent: #222222; }",
      DEMO_ID,
    );
    expect(split.ok).toBe(true);
    if (!split.ok) return;
    expect(split.previewColors).toEqual({
      canvas: "#111111",
      accent: "#222222",
    });
    // Every :root rule is still emitted in the normalized CSS.
    expect(split.ruleCount).toBe(2);
    expect(split.css.split("\n")).toHaveLength(2);

    const emptyFirst = parseThemeCss(
      ":root {}\n:root { --accent: #2563eb; }",
      DEMO_ID,
    );
    expect(emptyFirst.ok).toBe(true);
    if (!emptyFirst.ok) return;
    expect(emptyFirst.previewColors).toEqual({ accent: "#2563eb" });

    const laterWins = parseThemeCss(
      ":root { --accent: #111111; --bg-canvas: #ffffff; }\n:root { --accent: #222222; }",
      DEMO_ID,
    );
    expect(laterWins.ok).toBe(true);
    if (!laterWins.ok) return;
    expect(laterWins.previewColors).toEqual({
      canvas: "#ffffff",
      accent: "#222222",
    });

    const darkOnly = parseThemeCss(
      ':root[data-color-scheme="dark"] { --bg-canvas: #1c1c1e; --accent: #7aa7ff; }',
      DEMO_ID,
    );
    expect(darkOnly.ok).toBe(true);
    if (!darkOnly.ok) return;
    expect(darkOnly.previewColors).toBeUndefined();
  });

  it("keeps the final character and reports an issue for unclosed rule blocks", () => {
    const doc = parseThemeCss("h1 { color: red", DEMO_ID);
    expect(doc.ok).toBe(true);
    if (!doc.ok) return;
    expect(doc.css).toContain("color: red;");
    expect(doc.issues.some((issue) => issue.kind === "invalid-declaration")).toBe(true);
    expect(doc.issues.find((issue) => issue.kind === "invalid-declaration")?.message).toBe(
      "规则块缺少闭合的 }",
    );

    const root = parseThemeCss(":root { --accent: #123456", DEMO_ID);
    expect(root.ok).toBe(true);
    if (!root.ok) return;
    expect(root.previewColors?.accent).toBe("#123456");
    expect(root.issues.filter((issue) => issue.kind === "invalid-declaration")).toHaveLength(1);
    expect(root.issues.find((issue) => issue.kind === "invalid-declaration")?.message).toBe(
      "规则块缺少闭合的 }",
    );

    const dark = parseThemeCss(
      ':root[data-color-scheme="dark"] { --accent: #123456',
      DEMO_ID,
    );
    expect(dark.ok).toBe(true);
    if (!dark.ok) return;
    expect(dark.css).toContain("--accent: #123456;");
    expect(dark.issues.some((issue) => issue.kind === "invalid-declaration")).toBe(true);
  });

  it("reports original line numbers across multiline comments", () => {
    const result = parseThemeCss(
      "/* line1\nline2 */\nh1 {\n  color: red;\n  position: fixed;\n}",
      DEMO_ID,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]).toMatchObject({
      line: 5,
      kind: "unsupported-property",
      property: "position",
    });
    expect(result.issues[0].selector).toBeUndefined();
  });

  it("caps displayed issues at 100 while counting the total and ruleCount", () => {
    const declarations = Array.from({ length: 120 }, (_, i) => `p${i}: x;`).join(" ");
    const result = parseThemeCss(`h1 { ${declarations} }`, DEMO_ID);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.issues).toHaveLength(MAX_THEME_ISSUES);
    expect(result.issueTotal).toBe(120);
    expect(result.css).toBe("");
    expect(result.ruleCount).toBe(0);
    for (const issue of result.issues) {
      expect(issue.kind).toBe("unsupported-property");
      expect(issue.message).toBe("属性不在允许列表");
    }
  });

  it("counts ruleCount for emitted rules only", () => {
    const result = parseThemeCss(
      ':root { --accent: #2563eb; }\n:root[data-color-scheme="dark"] { --accent: #60a5fa; }\nbody { color: red; }\nh1 { color: red; }\n',
      DEMO_ID,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.ruleCount).toBe(3);
    expect(result.css.split("\n")).toHaveLength(3);
    expect(result.issueTotal).toBe(1);
  });
});

describe("formatThemeIssue", () => {
  it("formats line, optional selector and optional property", () => {
    expect(
      formatThemeIssue({
        line: 3,
        kind: "unsupported-selector",
        selector: "body",
        message: "选择器不在允许列表",
      }),
    ).toBe("第 3 行 · body：选择器不在允许列表");
    expect(
      formatThemeIssue({
        line: 5,
        kind: "unsupported-property",
        selector: "h1",
        property: "position",
        message: "属性不在允许列表",
      }),
    ).toBe("第 5 行 · h1 · position：属性不在允许列表");
    expect(
      formatThemeIssue({
        line: 1,
        kind: "unsupported-at-rule",
        message: "@media 不支持；深色请用 :root[data-color-scheme=\"dark\"]",
      }),
    ).toBe('第 1 行：@media 不支持；深色请用 :root[data-color-scheme="dark"]');
  });
});

// ---------------------------------------------------------------------------
// Export style assembly
// ---------------------------------------------------------------------------

describe("buildExportThemeStyle", () => {
  it("emits :root with non-empty tokens then appended custom CSS", () => {
    const style = buildExportThemeStyle(
      {
        "--bg-canvas": "#ffffff",
        "--empty": "",
        "--accent": "  rgb(37, 99, 235)  ",
        "not-a-token": "x",
        "--blank": "   ",
      },
      "  h1 { color: red; }  ",
    );
    expect(style).toBe(":root{--bg-canvas:#ffffff;--accent:rgb(37, 99, 235);}\nh1 { color: red; }");
  });

  it("handles missing/empty parts", () => {
    expect(buildExportThemeStyle({ "--a": "#fff" }, undefined)).toBe(":root{--a:#fff;}");
    expect(buildExportThemeStyle({ "--a": "#fff" }, null)).toBe(":root{--a:#fff;}");
    expect(buildExportThemeStyle({ "--a": "" }, "h1 { color: red; }")).toBe(
      "h1 { color: red; }",
    );
    expect(buildExportThemeStyle({}, "  ")).toBe("");
    expect(buildExportThemeStyle({})).toBe("");
  });
});
