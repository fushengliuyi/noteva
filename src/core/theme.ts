/**
 * Quiet appearance theme model — pure helpers shared by the renderer, the
 * document bootstrap and the tests. Zero DOM / IPC / dependency access.
 *
 * Mirrors the Rust precheck in `src-tauri/src/fs/theme_css.rs` (PRD §5.5)
 * so the same shared fixtures (H-01..H-32, P-01..P-11) pass on both sides.
 */

export type ColorMode = "light" | "dark" | "system";
export type ResolvedColorScheme = "light" | "dark";

export interface AppearanceSettings {
  preset: string;
  colorScheme: ColorMode;
}

export interface CustomThemeFileInfo {
  id: string;
  fileName: string;
  sizeBytes: number;
  modifiedMs: number;
  sha256: string;
}

export interface IgnoredThemeFile {
  fileName: string;
  reason: string;
}

export interface CustomThemeListing {
  themes: CustomThemeFileInfo[];
  ignored: IgnoredThemeFile[];
}

export interface CustomThemeSource {
  id: string;
  css: string;
  sha256: string;
  sizeBytes: number;
  modifiedMs: number;
}

export interface ThemeChangedPayload {
  kind: "appearance" | "themes";
  settings?: AppearanceSettings;
  themeId?: string;
}

export const BUILTIN_PRESETS = ["paper", "mist", "craft", "plain"] as const;
export type BuiltinPresetId = (typeof BUILTIN_PRESETS)[number];

export const PRESET_ORDER: readonly string[] = BUILTIN_PRESETS;

export const PRESET_LABELS: Record<string, string> = {
  paper: "宣纸白",
  mist: "雾灰青",
  craft: "纸感",
  plain: "素简",
};

export const DEFAULT_APPEARANCE: AppearanceSettings = {
  preset: "paper",
  colorScheme: "light",
};

export const COLOR_MODES: readonly ColorMode[] = ["light", "dark", "system"];

export function isBuiltinPreset(value: unknown): value is BuiltinPresetId {
  return typeof value === "string" && (BUILTIN_PRESETS as readonly string[]).includes(value);
}

export function presetLabel(preset: string): string {
  return PRESET_LABELS[preset] ?? preset;
}

/** 42 pre-existing color tokens (fonts excluded — see THEME_FONT_TOKENS). */
export const EXISTING_COLOR_TOKENS = [
  "--bg-canvas",
  "--bg-sidebar",
  "--bg-elevated",
  "--bg-hover",
  "--bg-active",
  "--bg-code",
  "--border-subtle",
  "--divider-strong",
  "--text-primary",
  "--text-secondary",
  "--text-muted",
  "--accent",
  "--accent-soft",
  "--trust-bg",
  "--trust-fg",
  "--warning-bg",
  "--warning-fg",
  "--danger",
  "--danger-soft",
  "--icon-dir",
  "--tag-sql",
  "--tag-sql-bg",
  "--tag-py",
  "--tag-py-bg",
  "--scrollbar-thumb",
  "--scrollbar-thumb-hover",
  "--selection-bg",
  "--shadow-pop",
  "--shadow-modal",
  "--shadow-float",
  "--ring-hairline",
  "--plane-shadow",
  "--rail-hairline",
  "--syn-keyword",
  "--syn-string",
  "--syn-number",
  "--syn-comment",
  "--syn-function",
  "--syn-type",
  "--syn-variable",
  "--syn-operator",
  "--syn-meta",
] as const;

/** 20 new tokens required by v0.6.14 (PRD §4.4). */
export const NEW_COLOR_TOKENS = [
  "--text-on-accent",
  "--inline-code-fg",
  "--callout-info-accent",
  "--callout-info-bg",
  "--callout-info-border",
  "--callout-tip-accent",
  "--callout-tip-bg",
  "--callout-tip-border",
  "--callout-success-accent",
  "--callout-success-bg",
  "--callout-success-border",
  "--callout-warning-accent",
  "--callout-warning-bg",
  "--callout-warning-border",
  "--callout-danger-accent",
  "--callout-danger-bg",
  "--callout-danger-border",
  "--search-hit-bg",
  "--search-hit-active-bg",
  "--search-hit-active-ring",
] as const;

export const THEME_COLOR_TOKENS: readonly string[] = [
  ...EXISTING_COLOR_TOKENS,
  ...NEW_COLOR_TOKENS,
];

export const THEME_FONT_TOKENS = ["--font-sans", "--font-mono"] as const;

/** Full token name list used by export snapshots and block assertions. */
export const THEME_TOKEN_NAMES: readonly string[] = [
  ...THEME_COLOR_TOKENS,
  ...THEME_FONT_TOKENS,
];

/** Token names fetched from computed style for export (62 color + 2 fonts). */
export const THEME_EXPORT_TOKENS: readonly string[] = [...THEME_TOKEN_NAMES];

// ---------------------------------------------------------------------------
// Contrast helpers
// ---------------------------------------------------------------------------

function srgbChannelToLinear(value: number): number {
  const channel = value / 255;
  return channel <= 0.03928
    ? channel / 12.92
    : Math.pow((channel + 0.055) / 1.055, 2.4);
}

function parseColorForContrast(color: string): [number, number, number] | null {
  const value = color.trim().toLowerCase();
  if (value.startsWith("#")) {
    const hex = value.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      const r = hex[0] + hex[0];
      const g = hex[1] + hex[1];
      const b = hex[2] + hex[2];
      return [Number.parseInt(r, 16), Number.parseInt(g, 16), Number.parseInt(b, 16)];
    }
    if (hex.length === 6 || hex.length === 8) {
      return [
        Number.parseInt(hex.slice(0, 2), 16),
        Number.parseInt(hex.slice(2, 4), 16),
        Number.parseInt(hex.slice(4, 6), 16),
      ];
    }
    return null;
  }
  const rgbMatch = /^rgba?\(\s*([0-9]+(?:\.[0-9]+)?)\s*[, ]\s*([0-9]+(?:\.[0-9]+)?)\s*[, ]\s*([0-9]+(?:\.[0-9]+)?)/.exec(
    value,
  );
  if (!rgbMatch) return null;
  return [Number(rgbMatch[1]), Number(rgbMatch[2]), Number(rgbMatch[3])];
}

export function relativeLuminance(color: string): number {
  const rgb = parseColorForContrast(color);
  if (!rgb) return Number.NaN;
  const [r, g, b] = rgb.map((channel) => srgbChannelToLinear(channel));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio between two opaque colors (>= 1, NaN when unparsable). */
export function contrastRatio(foreground: string, background: string): number {
  const fg = relativeLuminance(foreground);
  const bg = relativeLuminance(background);
  if (Number.isNaN(fg) || Number.isNaN(bg)) return Number.NaN;
  const lighter = Math.max(fg, bg);
  const darker = Math.min(fg, bg);
  return (lighter + 0.05) / (darker + 0.05);
}

export interface TokenContrastResult {
  primary: number;
  secondary: number;
  muted: number;
  accent: number;
}

/**
 * Contrast ratios of the four text anchors against `--bg-canvas` for a token
 * table (e.g. a parsed token block from tests).
 */
export function tokenContrast(palette: Record<string, string>): TokenContrastResult {
  const background = palette["--bg-canvas"];
  return {
    primary: contrastRatio(palette["--text-primary"], background),
    secondary: contrastRatio(palette["--text-secondary"], background),
    muted: contrastRatio(palette["--text-muted"], background),
    accent: contrastRatio(palette["--accent"], background),
  };
}

// ---------------------------------------------------------------------------
// Legacy migration / normalization
// ---------------------------------------------------------------------------

export function migrateLegacyTheme(legacy: string | null | undefined): AppearanceSettings {
  if (legacy === "paper") return { preset: "paper", colorScheme: "light" };
  if (legacy === "mist") return { preset: "mist", colorScheme: "light" };
  if (legacy === "night") return { preset: "paper", colorScheme: "dark" };
  return { ...DEFAULT_APPEARANCE };
}

export function isColorMode(value: unknown): value is ColorMode {
  return value === "light" || value === "dark" || value === "system";
}

/**
 * Normalize arbitrary persisted data (mirror key or IPC payload) into a valid
 * AppearanceSettings. Invalid preset → paper, invalid colorScheme → light.
 * A valid-shaped unknown preset id is kept: it is self-healed at runtime when
 * no matching custom theme file exists (PRD §7.2).
 */
export function normalizeAppearance(raw: unknown): AppearanceSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...DEFAULT_APPEARANCE };
  }
  const record = raw as Record<string, unknown>;
  const preset =
    typeof record.preset === "string" && isValidThemeId(record.preset)
      ? record.preset
      : DEFAULT_APPEARANCE.preset;
  const colorScheme = isColorMode(record.colorScheme)
    ? record.colorScheme
    : DEFAULT_APPEARANCE.colorScheme;
  return { preset, colorScheme };
}

export type LegacyThemeValue = "paper" | "mist" | "night";

/**
 * Mapping to the legacy `noteva-theme` compat key (PRD §7.5):
 * paper·light → paper, mist·light → mist, any dark → night, other light → paper.
 */
export function legacyThemeFromAppearance(
  settings: AppearanceSettings,
  resolved: ResolvedColorScheme,
): LegacyThemeValue {
  if (resolved === "dark") return "night";
  return settings.preset === "mist" ? "mist" : "paper";
}

export function resolveColorScheme(
  mode: ColorMode,
  prefersDark: boolean,
): ResolvedColorScheme {
  if (mode === "system") return prefersDark ? "dark" : "light";
  return mode === "dark" ? "dark" : "light";
}

export type MermaidTheme = "default" | "neutral" | "dark";

export function resolveMermaidTheme(
  preset: string | null | undefined,
  resolvedScheme: ResolvedColorScheme | string | null | undefined,
): MermaidTheme {
  if (resolvedScheme === "dark") return "dark";
  if (preset === "mist") return "neutral";
  return "default";
}

// ---------------------------------------------------------------------------
// Theme ids
// ---------------------------------------------------------------------------

export const RESERVED_THEME_IDS: readonly string[] = [
  "night",
  "light",
  "dark",
  "system",
  "default",
  "custom",
  "noteva",
];

const WINDOWS_DEVICE_NAMES: readonly string[] = [
  "con",
  "prn",
  "aux",
  "nul",
  "com1",
  "com2",
  "com3",
  "com4",
  "com5",
  "com6",
  "com7",
  "com8",
  "com9",
  "lpt1",
  "lpt2",
  "lpt3",
  "lpt4",
  "lpt5",
  "lpt6",
  "lpt7",
  "lpt8",
  "lpt9",
];

const THEME_ID_SHAPE = /^[a-z0-9][a-z0-9-]{0,31}$/;

export function isValidThemeId(id: unknown): boolean {
  if (typeof id !== "string" || !THEME_ID_SHAPE.test(id)) return false;
  if (RESERVED_THEME_IDS.includes(id)) return false;
  if (WINDOWS_DEVICE_NAMES.includes(id)) return false;
  return true;
}

/** Derive a valid theme id from an imported file name (PRD §3.3). */
export function suggestThemeId(fileName: string): string {
  let base = String(fileName ?? "").trim();
  base = base.replace(/\.css$/i, "");
  base = base.toLowerCase();
  base = base.replace(/[^a-z0-9-]+/g, "-");
  base = base.replace(/-+/g, "-").replace(/^-+|-+$/g, "");
  if (!base) base = "custom";
  if (base.length > 32) base = base.slice(0, 32).replace(/-+$/g, "");
  if (!base) base = "custom";
  if (!isValidThemeId(base)) {
    const suffix = "-theme";
    base = base.slice(0, 32 - suffix.length).replace(/-+$/g, "") + suffix;
  }
  return base;
}

// ---------------------------------------------------------------------------
// CSS scan normalization (mirrors src-tauri/src/fs/theme_css.rs)
// ---------------------------------------------------------------------------

const MAX_THEME_CSS_BYTES = 64 * 1024;
export const THEME_CSS_MAX_BYTES = MAX_THEME_CSS_BYTES;
export const MAX_THEME_ISSUES = 100;
const MAX_VALUE_LENGTH = 200;

export type CssScanResult =
  | { ok: true; text: string; lines: number[] }
  | { ok: false; reason: "invalid"; line: number; message: string };

function stripBom(input: string): string {
  return input.startsWith("\uFEFF") ? input.slice(1) : input;
}

function isCssWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
}

function isControlChar(code: number): boolean {
  if (code === 0) return true;
  if (code <= 0x1f) return code !== 0x09 && code !== 0x0a && code !== 0x0d;
  return code >= 0x7f && code <= 0x9f;
}

function asciiLower(ch: string): string {
  const code = ch.charCodeAt(0);
  if (code >= 65 && code <= 90) return String.fromCharCode(code + 32);
  return ch;
}

interface MappedChar {
  ch: string;
  line: number;
}

function stripComments(chars: MappedChar[]): MappedChar[] {
  const out: MappedChar[] = [];
  let index = 0;
  let inComment = false;
  let quote: string | null = null;
  while (index < chars.length) {
    const current = chars[index];
    if (inComment) {
      if (current.ch === "*" && chars[index + 1]?.ch === "/") {
        inComment = false;
        index += 2;
      } else {
        index += 1;
      }
      continue;
    }
    if (quote) {
      out.push(current);
      index += 1;
      if (current.ch === "\\") {
        if (index < chars.length) {
          out.push(chars[index]);
          index += 1;
        }
      } else if (current.ch === quote) {
        quote = null;
      }
      continue;
    }
    if (current.ch === "/" && chars[index + 1]?.ch === "*") {
      inComment = true;
      index += 2;
      continue;
    }
    if (current.ch === '"' || current.ch === "'") quote = current.ch;
    out.push(current);
    index += 1;
  }
  return out;
}

function decodeEscapes(chars: MappedChar[]): MappedChar[] {
  const out: MappedChar[] = [];
  let index = 0;
  while (index < chars.length) {
    const current = chars[index];
    if (current.ch !== "\\") {
      out.push(current);
      index += 1;
      continue;
    }
    const next = chars[index + 1];
    if (!next) {
      // Trailing backslash cannot form an escape or a forbidden token.
      index += 1;
      continue;
    }
    if (next.ch === "\n" || next.ch === "\r") {
      index += 2;
      if (next.ch === "\r" && chars[index]?.ch === "\n") index += 1;
      continue;
    }
    if (/[0-9a-fA-F]/.test(next.ch)) {
      let value = 0;
      let consumed = 0;
      let cursor = index + 1;
      while (cursor < chars.length && consumed < 6) {
        const digit = chars[cursor].ch;
        if (!/[0-9a-fA-F]/.test(digit)) break;
        value = value * 16 + Number.parseInt(digit, 16);
        consumed += 1;
        cursor += 1;
      }
      if (cursor < chars.length && isCssWhitespace(chars[cursor].ch)) {
        const whitespace = chars[cursor].ch;
        cursor += 1;
        if (whitespace === "\r" && chars[cursor]?.ch === "\n") cursor += 1;
      }
      let decoded: string;
      if (value === 0 || value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff)) {
        decoded = "\uFFFD";
      } else {
        decoded = String.fromCodePoint(value);
      }
      out.push({ ch: decoded, line: current.line });
      index = cursor;
      continue;
    }
    out.push({ ch: next.ch, line: current.line });
    index += 2;
  }
  return out;
}

function finalizeScanText(chars: MappedChar[]): { text: string; lines: number[] } {
  let text = "";
  const lines: number[] = [];
  let pendingSpaceLine: number | null = null;
  const push = (ch: string, line: number) => {
    text += ch;
    for (let i = 0; i < ch.length; i += 1) lines.push(line);
  };
  for (const item of chars) {
    if (isCssWhitespace(item.ch)) {
      if (pendingSpaceLine === null) pendingSpaceLine = item.line;
      continue;
    }
    if (pendingSpaceLine !== null) {
      push(" ", pendingSpaceLine);
      pendingSpaceLine = null;
    }
    push(asciiLower(item.ch), item.line);
  }
  if (pendingSpaceLine !== null) push(" ", pendingSpaceLine);
  return { text, lines };
}

/**
 * PRD §5.5 steps 1–4: strip BOM, reject control characters (except \t \n \r),
 * strip comments quote-aware, decode CSS escapes, ASCII-lowercase and collapse
 * whitespace runs. Keeps an original 1-based line for every output char.
 */
export function normalizeCssForScan(source: string): CssScanResult {
  const raw = stripBom(source);
  const chars: MappedChar[] = [];
  let line = 1;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    const code = raw.charCodeAt(i);
    if (isControlChar(code)) {
      return {
        ok: false,
        reason: "invalid",
        line,
        message: `主题文件包含不允许的控制字符（第 ${line} 行）`,
      };
    }
    chars.push({ ch, line });
    if (ch === "\n") line += 1;
  }
  return { ok: true, ...finalizeScanText(decodeEscapes(stripComments(chars))) };
}

// ---------------------------------------------------------------------------
// Hard-forbidden precheck (mirrors Rust PATTERNS)
// ---------------------------------------------------------------------------

interface ForbiddenPattern {
  construct: string;
  kind: "at-import" | "keyword" | "literal";
  keyword?: string;
  follower?: string;
}

const FORBIDDEN_PATTERNS: readonly ForbiddenPattern[] = [
  { construct: "@import", kind: "at-import" },
  { construct: "url()", kind: "keyword", keyword: "url", follower: "(" },
  { construct: "image-set()", kind: "keyword", keyword: "image-set", follower: "(" },
  {
    construct: "-webkit-image-set()",
    kind: "keyword",
    keyword: "-webkit-image-set",
    follower: "(",
  },
  { construct: "cross-fade()", kind: "keyword", keyword: "cross-fade", follower: "(" },
  { construct: "src()", kind: "keyword", keyword: "src", follower: "(" },
  { construct: "expression()", kind: "keyword", keyword: "expression", follower: "(" },
  { construct: "javascript:", kind: "literal", keyword: "javascript:" },
  { construct: "vbscript:", kind: "literal", keyword: "vbscript:" },
  { construct: "-moz-binding", kind: "literal", keyword: "-moz-binding" },
  { construct: "behavior:", kind: "keyword", keyword: "behavior", follower: ":" },
  { construct: "<", kind: "literal", keyword: "<" },
];

function findForbiddenIndex(text: string, pattern: ForbiddenPattern): number {
  if (pattern.kind === "at-import") {
    let from = 0;
    while (from < text.length) {
      const index = text.indexOf("@", from);
      if (index < 0) return -1;
      const rest = text.slice(index + 1).replace(/^ +/, "");
      if (rest.startsWith("import")) return index;
      from = index + 1;
    }
    return -1;
  }
  if (pattern.kind === "keyword") {
    const keyword = pattern.keyword as string;
    const follower = pattern.follower as string;
    let from = 0;
    while (from < text.length) {
      const index = text.indexOf(keyword, from);
      if (index < 0) return -1;
      const rest = text.slice(index + keyword.length).replace(/^ +/, "");
      if (rest.startsWith(follower)) return index;
      from = index + 1;
    }
    return -1;
  }
  return text.indexOf(pattern.keyword as string);
}

function forbiddenMessage(construct: string, line: number): string {
  if (construct === "<") return `自定义主题不允许包含 < 字符（第 ${line} 行）`;
  if (construct === "@import") return `自定义主题不允许 @import（第 ${line} 行）`;
  if (construct === "url()") {
    return `自定义主题不允许 url() 资源引用（第 ${line} 行）；图片请使用文档自身资源，主题只改样式`;
  }
  if (construct === "expression()" || construct === "javascript:" || construct === "vbscript:") {
    return `自定义主题包含不允许的脚本表达式（第 ${line} 行，命中 ${construct}）`;
  }
  if (construct === "-moz-binding" || construct === "behavior:") {
    return `自定义主题包含不允许的属性（第 ${line} 行，命中 ${construct}）`;
  }
  return `自定义主题不允许 ${construct}（第 ${line} 行）`;
}

// ---------------------------------------------------------------------------
// Restricted parser (PRD §5.4)
// ---------------------------------------------------------------------------

export type ThemeIssueKind =
  | "unsupported-at-rule"
  | "unsupported-selector"
  | "unsupported-property"
  | "unsupported-value"
  | "invalid-declaration";

export interface ThemeIssue {
  line: number;
  selector?: string;
  property?: string;
  kind: ThemeIssueKind;
  message: string;
}

export interface ThemeMeta {
  name?: string;
  description?: string;
}

export interface ThemePreviewColors {
  canvas?: string;
  text?: string;
  accent?: string;
}

export interface ThemeParseOk {
  ok: true;
  css: string;
  issues: ThemeIssue[];
  /** Total issues before the 100-item display cap. */
  issueTotal: number;
  /** Number of emitted output rules. */
  ruleCount: number;
  meta: ThemeMeta;
  previewColors?: ThemePreviewColors;
}

export interface ThemeParseFailure {
  ok: false;
  reason: "forbidden" | "invalid" | "too-large" | "invalid-encoding" | "read-error";
  message: string;
  line?: number;
}

export type ThemeParseResult = ThemeParseOk | ThemeParseFailure;

/** One-line display form of a non-effective declaration (PRD §5.9 / §8.3). */
export function formatThemeIssue(issue: ThemeIssue): string {
  const parts: string[] = [`第 ${issue.line} 行`];
  if (issue.selector) parts.push(issue.selector);
  if (issue.property) parts.push(issue.property);
  return `${parts.join(" · ")}：${issue.message}`;
}

export const TYPE_SELECTORS: readonly string[] = [
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "p",
  "a",
  "strong",
  "b",
  "em",
  "i",
  "del",
  "s",
  "mark",
  "code",
  "pre",
  "blockquote",
  "hr",
  "ul",
  "ol",
  "li",
  "table",
  "thead",
  "tbody",
  "tr",
  "th",
  "td",
  "img",
  "figure",
  "figcaption",
];

export const CLASS_ATTR_SELECTORS: readonly string[] = [
  ".noteva-prose",
  ".noteva-callout",
  ".noteva-codeblock",
  ".callout-header",
  ".callout-body",
  ".callout-info",
  ".callout-tip",
  ".callout-success",
  ".callout-warning",
  ".callout-danger",
  'blockquote[data-callout]',
  'blockquote[data-callout="info"]',
  'blockquote[data-callout="tip"]',
  'blockquote[data-callout="success"]',
  'blockquote[data-callout="warning"]',
  'blockquote[data-callout="danger"]',
  // Scope marker from §5.4 (needed for the single-scope `.cm-editor` branch).
  ".cm-editor",
];

export const ALLOWED_PROPERTIES: readonly string[] = [
  "color",
  "background",
  "background-color",
  "border",
  "border-color",
  "border-style",
  "border-width",
  "border-radius",
  "border-top",
  "border-right",
  "border-bottom",
  "border-left",
  "border-top-color",
  "border-right-color",
  "border-bottom-color",
  "border-left-color",
  "border-top-width",
  "border-right-width",
  "border-bottom-width",
  "border-left-width",
  "border-top-style",
  "border-right-style",
  "border-bottom-style",
  "border-left-style",
  "border-top-left-radius",
  "border-top-right-radius",
  "border-bottom-left-radius",
  "border-bottom-right-radius",
  "box-shadow",
  "text-decoration",
  "text-decoration-color",
  "text-decoration-style",
  "text-decoration-thickness",
  "text-underline-offset",
  "text-shadow",
  "caret-color",
  "outline-color",
  "accent-color",
  "font-weight",
  "font-style",
  "letter-spacing",
  "padding",
  "padding-top",
  "padding-right",
  "padding-bottom",
  "padding-left",
  "margin",
  "margin-top",
  "margin-right",
  "margin-bottom",
  "margin-left",
  "fill",
  "stroke",
];

const TYPOGRAPHY_PREFERENCE_PROPERTIES: readonly string[] = [
  "font-family",
  "font-size",
  "line-height",
  "text-indent",
];

const ALLOWED_SIMPLE_SELECTORS: ReadonlySet<string> = new Set([
  ...TYPE_SELECTORS,
  ...CLASS_ATTR_SELECTORS,
]);

const ALLOWED_PROPERTY_SET: ReadonlySet<string> = new Set(ALLOWED_PROPERTIES);

const CUSTOM_PROPERTY_NAME = /^--[a-z0-9-]{1,48}$/;

const COLOR_VALUE_RE =
  /^(?:#[0-9a-f]{3,8}|(?:rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|color|color-mix|light-dark)\([^;{}<>]*\)|[a-z]+)$/;

function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

function extractMeta(source: string): ThemeMeta {
  const raw = stripBom(source);
  const match = /^\s*\/\*([\s\S]*?)\*\//.exec(raw);
  if (!match) return {};
  const inner = match[1];
  const head = /^\s*noteva-theme(?:$|\s)/i.exec(inner);
  if (!head) return {};
  const rest = inner.slice(head[0].length);
  const meta: ThemeMeta = {};
  const keyPattern = /\b(name|description)\s*[:：]\s*([\s\S]*?)(?=(?:\s+(?:name|description)\s*[:：])|$)/gi;
  let keyMatch: RegExpExecArray | null;
  while ((keyMatch = keyPattern.exec(rest)) !== null) {
    const key = keyMatch[1].toLowerCase();
    const value = keyMatch[2].replace(/\s+/g, " ").trim();
    if (!value) continue;
    if (key === "name" && meta.name === undefined) meta.name = value.slice(0, 24).trim();
    if (key === "description" && meta.description === undefined) {
      meta.description = value.slice(0, 60).trim();
    }
  }
  return meta;
}

interface Declaration {
  prop: string;
  value: string;
  pos: number;
}

interface BlockParseOutcome {
  declarations: Declaration[];
  next: number;
}

interface BlockEnd {
  end: number;
  closed: boolean;
}

function findBlockEnd(text: string, openIndex: number): BlockEnd {
  let depth = 0;
  let quote: string | null = null;
  let i = openIndex;
  while (i < text.length) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return { end: i + 1, closed: true };
    }
    i += 1;
  }
  return { end: text.length, closed: false };
}

function parseDeclarations(
  text: string,
  start: number,
  end: number,
  addIssue: (issue: Omit<ThemeIssue, "line"> & { pos: number }) => void,
): BlockParseOutcome {
  const declarations: Declaration[] = [];
  let i = start;
  while (i < end) {
    while (i < end && (text[i] === " " || text[i] === ";")) i += 1;
    if (i >= end) break;
    const declStart = i;
    let j = i;
    let quote: string | null = null;
    let paren = 0;
    while (j < end) {
      const ch = text[j];
      if (quote) {
        if (ch === "\\") j += 1;
        else if (ch === quote) quote = null;
        j += 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        j += 1;
        continue;
      }
      if (ch === "(") paren += 1;
      else if (ch === ")") paren = Math.max(0, paren - 1);
      if (paren === 0 && (ch === ";" || ch === "{" || ch === "}")) break;
      j += 1;
    }
    if (j < end && text[j] === "{") {
      // Nested rule / CSS Nesting: ignore the inner rule and report it.
      const nestedEnd = findBlockEnd(text, j).end;
      const nestedSel = text.slice(declStart, j).trim();
      addIssue({
        pos: declStart,
        kind: "invalid-declaration",
        selector: nestedSel || undefined,
        message: "不支持嵌套规则",
      });
      i = Math.min(nestedEnd, end);
      continue;
    }
    const segment = text.slice(declStart, j).trim();
    if (segment) {
      const colon = segment.indexOf(":");
      if (colon < 0) {
        addIssue({
          pos: declStart,
          kind: "invalid-declaration",
          property: segment.slice(0, 60),
          message: "声明缺少冒号",
        });
      } else {
        const prop = segment.slice(0, colon).trim();
        let value = segment.slice(colon + 1).trim();
        value = value.replace(/\s*!\s*important\s*$/i, "").trim();
        if (!prop) {
          addIssue({
            pos: declStart,
            kind: "invalid-declaration",
            message: "声明缺少属性名",
          });
        } else if (!value) {
          addIssue({
            pos: declStart,
            kind: "invalid-declaration",
            property: prop.slice(0, 60),
            message: "声明缺少值",
          });
        } else {
          declarations.push({ prop, value, pos: declStart });
        }
      }
    }
    i = j < end ? j + 1 : end;
  }
  return { declarations, next: i };
}

function rootScopeSelector(id: string): string {
  return `[data-theme="${id}"][data-color-scheme="light"], [data-theme="${id}"][data-color-scheme="dark"]`;
}

function darkRootSelector(id: string): string {
  return `[data-theme="${id}"][data-color-scheme="dark"]`;
}

function formatRule(selector: string, entries: [string, string][]): string {
  const body = entries.map(([prop, value]) => `${prop}: ${value};`).join(" ");
  return `${selector} { ${body} }`;
}

/** Validate a document selector against the §5.4 whitelist (max 2 segments). */
export function isAllowedDocumentSelector(selector: string): boolean {
  const trimmed = selector.trim();
  if (!trimmed) return false;
  const segments = trimmed.split(" ");
  if (segments.length > 2) return false;
  return segments.every((segment) => ALLOWED_SIMPLE_SELECTORS.has(segment));
}

/**
 * Parse and normalize a custom theme CSS source (PRD §5.4). Pure: returns the
 * scoped, re-serialized CSS plus structured issues; hard-forbidden constructs
 * reject the whole file.
 */
export function parseThemeCss(source: string, id: string): ThemeParseResult {
  if (typeof source !== "string") {
    return { ok: false, reason: "invalid-encoding", message: "主题文件无法读取（不是有效的文本）" };
  }
  if (!isValidThemeId(id)) {
    return { ok: false, reason: "invalid", message: "主题标识无效（仅允许小写字母、数字与连字符，且不能是保留名）" };
  }
  if (utf8ByteLength(source) > MAX_THEME_CSS_BYTES) {
    return {
      ok: false,
      reason: "too-large",
      message: "主题文件超过 64 KiB 上限，请精简后再试",
    };
  }
  const scan = normalizeCssForScan(source);
  if (!scan.ok) {
    return { ok: false, reason: "invalid", message: scan.message, line: scan.line };
  }
  const { text, lines } = scan;
  const lineAt = (index: number): number => lines[Math.min(index, lines.length - 1)] ?? 1;

  let bestIndex = -1;
  let bestConstruct = "";
  for (const pattern of FORBIDDEN_PATTERNS) {
    const index = findForbiddenIndex(text, pattern);
    if (index < 0) continue;
    if (bestIndex < 0 || index < bestIndex) {
      bestIndex = index;
      bestConstruct = pattern.construct;
    }
  }
  if (bestIndex >= 0) {
    const line = lineAt(bestIndex);
    return {
      ok: false,
      reason: "forbidden",
      message: forbiddenMessage(bestConstruct, line),
      line,
    };
  }

  const meta = extractMeta(source);
  const issues: ThemeIssue[] = [];
  let issueTotal = 0;
  const pushIssue = (issue: Omit<ThemeIssue, "line"> & { pos: number }) => {
    issueTotal += 1;
    if (issues.length >= MAX_THEME_ISSUES) return;
    const { pos, ...rest } = issue;
    issues.push({ ...rest, line: lineAt(pos) });
  };

  const rules: string[] = [];
  // Merge all top-level `:root` blocks in source order (later values win);
  // `:root[data-color-scheme="dark"]` does not contribute to previewColors.
  const lightRootProps = new Map<string, string>();

  const parseRootBlock = (
    blockStart: number,
    blockEnd: number,
  ): Map<string, string> => {
    const props = new Map<string, string>();
    const outcome = parseDeclarations(text, blockStart, blockEnd, (issue) => pushIssue(issue));
    for (const decl of outcome.declarations) {
      const { prop, value, pos } = decl;
      if (!prop.startsWith("--")) {
        pushIssue({
          pos,
          kind: "unsupported-property",
          property: prop.slice(0, 60),
          message: "根变量块只允许自定义属性（--name）",
        });
        continue;
      }
      if (!CUSTOM_PROPERTY_NAME.test(prop)) {
        pushIssue({
          pos,
          kind: "unsupported-property",
          property: prop.slice(0, 60),
          message: "自定义属性名不合法（-- 后仅允许 1–48 位小写字母、数字、连字符）",
        });
        continue;
      }
      if (value.length > MAX_VALUE_LENGTH) {
        pushIssue({
          pos,
          kind: "unsupported-value",
          property: prop,
          message: "值超过 200 字符",
        });
        continue;
      }
      props.set(prop, value);
    }
    return props;
  };

  let i = 0;
  while (i < text.length) {
    if (text[i] === " " || text[i] === ";") {
      i += 1;
      continue;
    }
    if (text[i] === "@") {
      const atStart = i;
      let j = i + 1;
      while (j < text.length && /[a-z0-9-]/.test(text[j])) j += 1;
      const name = text.slice(atStart + 1, j);
      let quote: string | null = null;
      let paren = 0;
      while (j < text.length) {
        const ch = text[j];
        if (quote) {
          if (ch === "\\") j += 1;
          else if (ch === quote) quote = null;
          j += 1;
          continue;
        }
        if (ch === '"' || ch === "'") {
          quote = ch;
          j += 1;
          continue;
        }
        if (ch === "(") paren += 1;
        else if (ch === ")") paren = Math.max(0, paren - 1);
        if (paren === 0 && (ch === ";" || ch === "{" || ch === "}")) break;
        j += 1;
      }
      if (j < text.length && text[j] === "{") {
        i = findBlockEnd(text, j).end;
      } else {
        i = j < text.length ? j + 1 : j;
      }
      if (name === "charset") continue;
      let message: string;
      if (name === "font-face") {
        message = "@font-face 不支持；自定义主题不能加载字体";
      } else if (name === "media") {
        message = '@media 不支持；深色请用 :root[data-color-scheme="dark"]';
      } else if (name === "keyframes" || name === "-webkit-keyframes" || name === "-moz-keyframes") {
        message = "不支持的 @ 规则：@keyframes";
      } else {
        message = `不支持的 @ 规则：@${name || "(empty)"}`;
      }
      pushIssue({
        pos: atStart,
        kind: "unsupported-at-rule",
        message,
      });
      continue;
    }

    const ruleStart = i;
    let j = i;
    let quote: string | null = null;
    let paren = 0;
    while (j < text.length) {
      const ch = text[j];
      if (quote) {
        if (ch === "\\") j += 1;
        else if (ch === quote) quote = null;
        j += 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        j += 1;
        continue;
      }
      if (ch === "(") paren += 1;
      else if (ch === ")") paren = Math.max(0, paren - 1);
      if (paren === 0 && (ch === "{" || ch === "}" || ch === ";")) break;
      j += 1;
    }
    if (j >= text.length || text[j] !== "{") {
      const junk = text.slice(ruleStart, j).trim();
      if (junk) {
        pushIssue({
          pos: ruleStart,
          kind: "invalid-declaration",
          property: junk.slice(0, 60),
          message: "缺少规则块（选择器后应为 { ... }）",
        });
      }
      i = j < text.length ? j + 1 : j;
      continue;
    }
    const selector = text.slice(ruleStart, j).trim();
    const blockStart = j + 1;
    const block = findBlockEnd(text, j);
    // An unclosed block runs to EOF; keep every character instead of dropping
    // the last one, and report the missing `}` in the issue summary.
    const blockEnd = block.closed ? block.end - 1 : block.end;
    if (!block.closed) {
      pushIssue({
        pos: ruleStart,
        kind: "invalid-declaration",
        selector: selector.slice(0, 80),
        message: "规则块缺少闭合的 }",
      });
    }

    if (selector === ":root") {
      const props = parseRootBlock(blockStart, blockEnd);
      if (props.size > 0) {
        rules.push(formatRule(rootScopeSelector(id), Array.from(props.entries())));
      }
      for (const [prop, value] of props) lightRootProps.set(prop, value);
    } else if (selector === ':root[data-color-scheme="dark"]') {
      const props = parseRootBlock(blockStart, blockEnd);
      if (props.size > 0) {
        rules.push(`@media screen { ${formatRule(darkRootSelector(id), Array.from(props.entries()))} }`);
      }
    } else if (!isAllowedDocumentSelector(selector)) {
      const selectorIssue = selector.slice(0, 80);
      pushIssue({
        pos: ruleStart,
        kind: "unsupported-selector",
        selector: selectorIssue,
        message: "选择器不在允许列表",
      });
    } else {
      const props = new Map<string, string>();
      const outcome = parseDeclarations(text, blockStart, blockEnd, (issue) => pushIssue(issue));
      for (const decl of outcome.declarations) {
        const { prop, value, pos } = decl;
        if (!ALLOWED_PROPERTY_SET.has(prop)) {
          const message = TYPOGRAPHY_PREFERENCE_PROPERTIES.includes(prop)
            ? "属于排版偏好，本批不支持"
            : "属性不在允许列表";
          pushIssue({
            pos,
            kind: "unsupported-property",
            property: prop.slice(0, 60),
            message,
          });
          continue;
        }
        if (value.length > MAX_VALUE_LENGTH) {
          pushIssue({
            pos,
            kind: "unsupported-value",
            property: prop,
            message: "值超过 200 字符",
          });
          continue;
        }
        if (value.includes("{") || value.includes("}")) {
          pushIssue({
            pos,
            kind: "unsupported-value",
            property: prop,
            message: "值包含不允许的字符",
          });
          continue;
        }
        props.set(prop, value);
      }
      if (props.size > 0) {
        const segments = selector.split(" ");
        let scoped: string;
        if (segments[0] === ".noteva-prose" || segments[0] === ".cm-editor") {
          scoped = `[data-theme="${id}"] ${selector}`;
        } else {
          scoped = `[data-theme="${id}"] .noteva-prose ${selector}, [data-theme="${id}"] .cm-editor ${selector}`;
        }
        rules.push(formatRule(scoped, Array.from(props.entries())));
      }
    }
    i = block.end;
  }

  const css = rules.join("\n");
  const sourceForPreview = lightRootProps;
  const previewColors: ThemePreviewColors = {};
  const takeColor = (token: string): string | undefined => {
    const value = sourceForPreview.get(token);
    if (!value || value.length > MAX_VALUE_LENGTH) return undefined;
    return COLOR_VALUE_RE.test(value) ? value : undefined;
  };
  const canvas = takeColor("--bg-canvas");
  const textColorValue = takeColor("--text-primary");
  const accent = takeColor("--accent");
  if (canvas) previewColors.canvas = canvas;
  if (textColorValue) previewColors.text = textColorValue;
  if (accent) previewColors.accent = accent;

  return {
    ok: true,
    css,
    issues,
    issueTotal,
    ruleCount: rules.length,
    meta,
    ...(Object.keys(previewColors).length > 0 ? { previewColors } : {}),
  };
}

// ---------------------------------------------------------------------------
// Export style assembly
// ---------------------------------------------------------------------------

/**
 * Build the standalone export theme style: a `:root{…}` block from the token
 * values (empty values skipped) followed by normalized custom CSS.
 */
export function buildExportThemeStyle(
  tokens: Record<string, string>,
  customCss?: string | null,
): string {
  const declarations: string[] = [];
  for (const [name, value] of Object.entries(tokens)) {
    if (!name.startsWith("--")) continue;
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!trimmed) continue;
    declarations.push(`${name}:${trimmed};`);
  }
  const rootBlock = declarations.length > 0 ? `:root{${declarations.join("")}}` : "";
  const custom = typeof customCss === "string" ? customCss.trim() : "";
  if (rootBlock && custom) return `${rootBlock}\n${custom}`;
  return rootBlock || custom;
}
