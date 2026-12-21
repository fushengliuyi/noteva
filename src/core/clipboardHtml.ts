import DOMPurify from "dompurify";

/**
 * Normalize rich clipboard HTML (`text/html`) before it is handed to the
 * editor's ProseMirror parser.
 *
 * The function is a pure string -> string transformation: it parses the
 * fragment in an inert DOMParser document, never attaches it to the live DOM,
 * never loads images or issues network requests, and returns DOMPurify-
 * sanitized HTML.
 */
export interface ClipboardHtmlOptions {
  /** Recover lazy-loaded image URLs from data-* attributes. Default: true. */
  applyClipboardImages?: boolean;
  /** Merge split header/body tables (e.g. Kimi). Default: true. */
  mergeSplitTables?: boolean;
}

const ZERO_WIDTH_RE = /[\u200b\ufeff\u2060]/g;

const BLOCK_TAGS = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "center",
  "details",
  "dialog",
  "dd",
  "div",
  "dl",
  "dt",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hgroup",
  "hr",
  "li",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "summary",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
  "ul",
]);

const BLOCK_SELECTOR = Array.from(BLOCK_TAGS).join(", ");

const INLINE_TAGS = new Set([
  "a",
  "abbr",
  "b",
  "bdi",
  "bdo",
  "br",
  "cite",
  "code",
  "data",
  "del",
  "dfn",
  "em",
  "i",
  "img",
  "ins",
  "kbd",
  "mark",
  "q",
  "rp",
  "rt",
  "ruby",
  "s",
  "samp",
  "small",
  "span",
  "strong",
  "sub",
  "sup",
  "time",
  "u",
  "var",
  "wbr",
]);

const LAYOUT_WRAPPER_TAGS = new Set([
  "address",
  "article",
  "aside",
  "div",
  "figcaption",
  "figure",
  "footer",
  "header",
  "hgroup",
  "main",
  "nav",
  "section",
]);

const SKIP_TAGS = [
  "audio",
  "base",
  "button",
  "canvas",
  "embed",
  "head",
  "iframe",
  "input",
  "link",
  "map",
  "meta",
  "noscript",
  "object",
  "option",
  "script",
  "select",
  "source",
  "style",
  "svg",
  "template",
  "textarea",
  "title",
  "track",
  "video",
];

const MEDIA_SELECTOR =
  'img, table, pre, hr, [data-type="inline-math"], [data-type="block-math"]';

const MERGE_LINE_EXCLUDED_PARENTS = new Set([
  "td",
  "th",
  "tr",
  "tbody",
  "thead",
  "tfoot",
  "table",
  "li",
  "ul",
  "ol",
  "pre",
  "code",
]);

const INLINE_PARENT_TAGS = new Set([
  "a",
  "b",
  "code",
  "em",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "i",
  "kbd",
  "mark",
  "p",
  "q",
  "s",
  "small",
  "span",
  "strong",
  "sub",
  "sup",
  "u",
]);

const REMOVABLE_BLOCKS =
  "p, div, section, article, header, footer, main, aside, nav, figure, figcaption, center, address, blockquote, li, h1, h2, h3, h4, h5, h6, ul, ol";

const REMOVABLE_INLINES =
  "span, strong, em, b, i, u, s, del, ins, a, code, mark, sub, sup, small, kbd";

const BREAK_OWNER_SELECTOR =
  "p, div, h1, h2, h3, h4, h5, h6, li, td, th, blockquote, figcaption, summary, address, center";

const LAZY_SRC_ATTRS = [
  "data-src",
  "data-original",
  "data-actualsrc",
  "data-lazy-src",
  "data-original-src",
];

const PLACEHOLDER_IMAGE_RE =
  /(?:^|\/)(?:spacer|blank|placeholder|loading|pixel|transparent|grey|gray)\.(?:gif|png)(?:[?#]|$)/i;

const LANGUAGE_TOKEN_RE = /^[A-Za-z][A-Za-z0-9_+#-]{0,23}$/;

const LANGUAGE_ALIASES: Record<string, string | null> = {
  text: null,
  plain: null,
  plaintext: null,
  txt: null,
  py: "python",
  js: "javascript",
  ts: "typescript",
  sh: "bash",
  shell: "bash",
  zsh: "bash",
  html: "xml",
  htm: "xml",
};

const CODE_HEADER_NOISE_WORDS = new Set([
  "copy",
  "复制",
  "download",
  "下载",
  "run",
  "运行",
  "wrap",
  "expand",
  "collapse",
  "open",
  "close",
  "preview",
  "预览",
  "code",
  "代码",
]);

const CODE_HEADER_SELECTOR = [
  '[class*="code-block-banner"]',
  '[class*="code-block-decoration"]',
  '[class*="code-block-header"]',
  '[class*="code-header"]',
  '[class*="code-toolbar"]',
  '[class*="code-block-toolbar"]',
  ".hyc-common-markdown__code__hd",
  ".md-code-block-banner-wrap",
].join(", ");

const TEX_SYMBOLS: Record<string, string> = {
  α: "\\alpha",
  β: "\\beta",
  γ: "\\gamma",
  δ: "\\delta",
  ε: "\\epsilon",
  ϵ: "\\epsilon",
  ζ: "\\zeta",
  η: "\\eta",
  θ: "\\theta",
  ι: "\\iota",
  κ: "\\kappa",
  λ: "\\lambda",
  μ: "\\mu",
  ν: "\\nu",
  ξ: "\\xi",
  π: "\\pi",
  ρ: "\\rho",
  σ: "\\sigma",
  τ: "\\tau",
  υ: "\\upsilon",
  φ: "\\phi",
  ϕ: "\\phi",
  χ: "\\chi",
  ψ: "\\psi",
  ω: "\\omega",
  Γ: "\\Gamma",
  Δ: "\\Delta",
  Θ: "\\Theta",
  Λ: "\\Lambda",
  Ξ: "\\Xi",
  Π: "\\Pi",
  Σ: "\\Sigma",
  Φ: "\\Phi",
  Ψ: "\\Psi",
  Ω: "\\Omega",
  "≤": "\\le",
  "≥": "\\ge",
  "≠": "\\neq",
  "≈": "\\approx",
  "≡": "\\equiv",
  "×": "\\times",
  "÷": "\\div",
  "·": "\\cdot",
  "⋅": "\\cdot",
  "±": "\\pm",
  "∓": "\\mp",
  "→": "\\to",
  "←": "\\leftarrow",
  "⇒": "\\Rightarrow",
  "⇔": "\\Leftrightarrow",
  "∞": "\\infty",
  "∑": "\\sum",
  "∏": "\\prod",
  "∫": "\\int",
  "∮": "\\oint",
  "∂": "\\partial",
  "∇": "\\nabla",
  "√": "\\surd",
  "∈": "\\in",
  "∉": "\\notin",
  "⊂": "\\subset",
  "⊆": "\\subseteq",
  "∪": "\\cup",
  "∩": "\\cap",
  "∅": "\\emptyset",
  "∀": "\\forall",
  "∃": "\\exists",
  "¬": "\\neg",
  "∧": "\\wedge",
  "∨": "\\vee",
  "⌊": "\\lfloor",
  "⌋": "\\rfloor",
  "⌈": "\\lceil",
  "⌉": "\\rceil",
  "⟨": "\\langle",
  "⟩": "\\rangle",
  "…": "\\ldots",
  "⋯": "\\cdots",
  "∘": "\\circ",
  "∝": "\\propto",
  "∼": "\\sim",
  "′": "'",
  "{": "\\{",
  "}": "\\}",
  "%": "\\%",
  "#": "\\#",
  "&": "\\&",
  _: "\\_",
  "\u2061": "",
  "\u2062": "",
  "\u2063": "",
  "\u200b": "",
};

const MATH_FUNCTIONS = new Set([
  "sin",
  "cos",
  "tan",
  "cot",
  "sec",
  "csc",
  "log",
  "ln",
  "lg",
  "exp",
  "lim",
  "max",
  "min",
  "sup",
  "inf",
  "det",
  "arg",
  "deg",
  "gcd",
  "sinh",
  "cosh",
  "tanh",
  "arcsin",
  "arccos",
]);

const MATH_ACCENTS: Record<string, string> = {
  "^": "hat",
  "ˆ": "hat",
  "¯": "bar",
  "‾": "bar",
  "―": "bar",
  "~": "tilde",
  "˜": "tilde",
  "→": "vec",
  "⃗": "vec",
  "˙": "dot",
  "¨": "ddot",
};

const ALLOWED_OUTPUT_ATTRS = new Set([
  "alt",
  "class",
  "colspan",
  "data-align",
  "data-callout",
  "data-callout-collapsed",
  "data-hard-break-style",
  "data-height",
  "data-latex",
  "data-md-src",
  "data-md-syntax",
  "data-type",
  "data-width",
  "height",
  "href",
  "open",
  "rel",
  "rowspan",
  "src",
  "start",
  "target",
  "title",
  "width",
]);

const CLIPBOARD_PURIFY_CONFIG = {
  USE_PROFILES: { html: true },
  ADD_TAGS: [
    "center",
    "details",
    "figcaption",
    "figure",
    "ins",
    "kbd",
    "mark",
    "sub",
    "summary",
    "sup",
  ],
  ADD_ATTR: [
    "align",
    "alt",
    "class",
    "colspan",
    "data-align",
    "data-callout",
    "data-callout-collapsed",
    "data-hard-break-style",
    "data-height",
    "data-latex",
    "data-md-src",
    "data-md-syntax",
    "data-type",
    "data-width",
    "height",
    "open",
    "rel",
    "rowspan",
    "start",
    "target",
    "title",
    "width",
  ],
  FORBID_TAGS: [
    "area",
    "audio",
    "base",
    "button",
    "canvas",
    "embed",
    "form",
    "iframe",
    "input",
    "link",
    "map",
    "math",
    "meta",
    "noscript",
    "object",
    "option",
    "script",
    "select",
    "source",
    "style",
    "svg",
    "template",
    "textarea",
    "track",
    "video",
  ],
  FORBID_ATTR: [
    "style",
    "id",
    "srcdoc",
    "formaction",
    "xlink:href",
    "srcset",
    "onerror",
    "onload",
    "onclick",
    "onmouseover",
  ],
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
};

function tagOf(el: Element): string {
  return el.tagName.toLowerCase();
}

function stripZeroWidth(value: string): string {
  return value.replace(ZERO_WIDTH_RE, "");
}

function textOf(el: Element): string {
  return stripZeroWidth(el.textContent ?? "").replace(/\u00a0/g, " ");
}

function trimmedText(el: Element): string {
  return textOf(el).trim();
}

function isMeaningful(el: Element): boolean {
  if (el.matches(MEDIA_SELECTOR)) return true;
  if (trimmedText(el).length > 0) return true;
  return Boolean(el.querySelector(MEDIA_SELECTOR));
}

function hasDirectText(el: Element): boolean {
  for (const node of Array.from(el.childNodes)) {
    if (
      node.nodeType === Node.TEXT_NODE &&
      stripZeroWidth(node.textContent ?? "").trim()
    ) {
      return true;
    }
  }
  return false;
}

function inlineStyle(el: Element): string {
  return (el.getAttribute("style") ?? "").toLowerCase();
}

// ---------------------------------------------------------------------------
// Code blocks
// ---------------------------------------------------------------------------

function parseLanguageToken(raw: string | null): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/^language-/i, "");
  if (!LANGUAGE_TOKEN_RE.test(cleaned)) return null;
  const lower = cleaned.toLowerCase();
  if (lower in LANGUAGE_ALIASES) return LANGUAGE_ALIASES[lower];
  return lower;
}

function classLanguage(className: string | null): string | null {
  if (!className) return null;
  const match = /\blanguage-([A-Za-z0-9_+#-]+)\b/i.exec(className);
  return match ? match[1] : null;
}

function detectPreLanguage(pre: Element): string | null {
  const fromPre = parseLanguageToken(
    pre.getAttribute("data-language") ??
      pre.getAttribute("data-lang") ??
      classLanguage(pre.getAttribute("class")),
  );
  if (fromPre) return fromPre;
  const code = pre.querySelector("code");
  if (code) {
    const fromCode = parseLanguageToken(
      code.getAttribute("data-language") ??
        code.getAttribute("data-lark-language") ??
        code.getAttribute("data-lang") ??
        classLanguage(code.getAttribute("class")),
    );
    if (fromCode) return fromCode;
  }
  return null;
}

function extractLanguageFromHeader(header: Element): string | null {
  const candidates: string[] = [];
  for (const el of Array.from(header.querySelectorAll("span, div, p, strong, b"))) {
    if (el.children.length > 0) continue;
    const value = trimmedText(el);
    if (value) candidates.push(value);
  }
  if (candidates.length === 0) {
    const value = trimmedText(header);
    if (value) candidates.push(value);
  }
  for (const candidate of candidates) {
    const lower = candidate.toLowerCase();
    if (CODE_HEADER_NOISE_WORDS.has(lower)) continue;
    if (!LANGUAGE_TOKEN_RE.test(candidate)) continue;
    return parseLanguageToken(candidate);
  }
  return null;
}

function extractCodeText(root: Element): string {
  let out = "";
  const visit = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      out += (node.textContent ?? "").replace(/\u00a0/g, " ");
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as Element;
    const tag = tagOf(el);
    if (tag === "br") {
      out += "\n";
      return;
    }
    if (
      tag === "script" ||
      tag === "style" ||
      tag === "svg" ||
      tag === "button" ||
      tag === "select" ||
      tag === "textarea" ||
      tag === "input" ||
      el.getAttribute("role") === "button"
    ) {
      return;
    }
    const block = tag === "div" || tag === "p" || tag === "li" || tag === "tr";
    if (block && out && !out.endsWith("\n")) out += "\n";
    for (const child of Array.from(el.childNodes)) visit(child);
    if (block && out && !out.endsWith("\n")) out += "\n";
  };
  visit(root);
  return out
    .replace(/\r\n?/g, "\n")
    .replace(/^\n+/, "")
    .replace(/\n+$/, "");
}

function normalizeCodeBlocks(doc: Document, body: HTMLElement): void {
  // Lift the innermost <pre> out of nested code wrappers (e.g. Yuanbao).
  for (const pre of Array.from(body.querySelectorAll("pre"))) {
    if (!pre.isConnected) continue;
    let current: Element = pre;
    let inner = current.querySelector("pre");
    while (inner) {
      current.replaceWith(inner);
      current = inner;
      inner = current.querySelector("pre");
    }
  }

  const headers = Array.from(body.querySelectorAll(CODE_HEADER_SELECTOR));
  for (const header of headers) {
    if (!header.isConnected) continue;
    const wrapper = header.parentElement;
    const pre = wrapper?.querySelector("pre");
    if (pre && !pre.hasAttribute("data-language")) {
      const language = extractLanguageFromHeader(header);
      if (language) pre.setAttribute("data-language", language);
    }
  }

  for (const pre of Array.from(body.querySelectorAll("pre"))) {
    if (!pre.isConnected) continue;
    const language = detectPreLanguage(pre);
    const text = extractCodeText(pre);
    const code = doc.createElement("code");
    if (language) code.setAttribute("class", `language-${language}`);
    code.textContent = text;
    const replacement = doc.createElement("pre");
    replacement.appendChild(code);
    pre.replaceWith(replacement);
  }

  for (const header of headers) {
    if (!header.isConnected) continue;
    if (header.querySelector("pre, table")) continue;
    header.remove();
  }
}

// ---------------------------------------------------------------------------
// Math (KaTeX / MathJax / MathML -> Noteva math nodes)
// ---------------------------------------------------------------------------

function mathmlToTex(root: Element): string | null {
  const elementText = (el: Element): string =>
    (el.textContent ?? "").replace(/\u00a0/g, " ").trim();

  function chars(input: string): string {
    let out = "";
    for (const ch of input) {
      const mapped = TEX_SYMBOLS[ch];
      if (mapped !== undefined) {
        out += mapped;
        if (/^\\[A-Za-z]+$/.test(mapped)) out += " ";
      } else if (ch === "\u00a0") {
        out += " ";
      } else {
        out += ch;
      }
    }
    return out;
  }

  function kids(el: Element | undefined): Element[] {
    return el ? Array.from(el.children) : [];
  }

  function walkOrEmpty(el: Element | undefined): string {
    return el ? walk(el) : "";
  }

  function group(el: Element | undefined): string {
    if (!el) return "";
    const value = walk(el).trim();
    if ([...value].length === 1 || /^\\[A-Za-z]+$/.test(value)) return value;
    return `{${value}}`;
  }

  function walk(el: Element): string {
    const tag = tagOf(el);
    const children = kids(el);
    switch (tag) {
      case "mi": {
        const value = elementText(el).replace(/\s+/g, " ");
        if (MATH_FUNCTIONS.has(value)) return `\\${value} `;
        if (
          [...value].length > 1 &&
          /^[A-Za-z]+$/.test(value) &&
          el.getAttribute("mathvariant") === "normal"
        ) {
          return `\\mathrm{${value}}`;
        }
        return chars(value);
      }
      case "mn":
        return elementText(el);
      case "mo":
        return chars(elementText(el));
      case "mtext": {
        const value = elementText(el);
        return value ? `\\text{${value}}` : "";
      }
      case "mspace":
        return " ";
      case "annotation":
      case "annotation-xml":
      case "mphantom":
        return "";
      case "msub":
        return `${group(children[0])}_${group(children[1])}`;
      case "msup":
        return `${group(children[0])}^${group(children[1])}`;
      case "msubsup":
      case "munderover":
        return `${group(children[0])}_${group(children[1])}^${group(children[2])}`;
      case "munder": {
        const base = group(children[0]);
        if (/^\\(?:sum|prod|lim|max|min)\b/.test(base.trim())) {
          return `${base.trimEnd()}_${group(children[1])}`;
        }
        return `\\underset{${walkOrEmpty(children[1]).trim()}}{${walkOrEmpty(children[0]).trim()}}`;
      }
      case "mover": {
        if (children.length >= 2) {
          const accent = MATH_ACCENTS[elementText(children[1])];
          if (accent) {
            return `\\${accent}{${walkOrEmpty(children[0]).trim()}}`;
          }
          return `\\overset{${walkOrEmpty(children[1]).trim()}}{${walkOrEmpty(children[0]).trim()}}`;
        }
        return walk(el);
      }
      case "mfrac":
        return `\\frac{${walkOrEmpty(children[0]).trim()}}{${walkOrEmpty(children[1]).trim()}}`;
      case "msqrt":
        return `\\sqrt{${children.map(walk).join("").trim()}}`;
      case "mroot":
        return `\\sqrt[${walkOrEmpty(children[1]).trim()}]{${walkOrEmpty(children[0]).trim()}}`;
      case "mtable": {
        const rows = children.map((row) =>
          kids(row)
            .map((cell) => walk(cell).trim())
            .join(" & "),
        );
        return `\\begin{matrix} ${rows.join(" \\\\ ")} \\end{matrix}`;
      }
      default:
        return children.map(walk).join("");
    }
  }

  const raw = walk(root);
  const tex = raw.replace(/\s+/g, " ").trim();
  return tex || null;
}

function normalizeMathDelimiters(raw: string): string {
  const value = raw.trim();
  const pairs: Array<[RegExp, RegExp]> = [
    [/^\$\$/, /\$\$$/],
    [/^\\\[/, /\\\]$/],
    [/^\\\(/, /\\\)$/],
    [/^\$/, /\$$/],
  ];
  for (const [open, close] of pairs) {
    if (open.test(value) && close.test(value)) {
      const inner = value.replace(open, "").replace(close, "").trim();
      if (inner) return inner;
    }
  }
  return value;
}

function dataMathLatex(el: Element): string | null {
  const attrs = ["data-math", "data-latex", "data-tex", "data-formula"];
  for (const attr of attrs) {
    const value = el.getAttribute(attr);
    if (value && value.trim()) return normalizeMathDelimiters(value);
  }
  const nested = el.querySelector(
    "[data-math], [data-latex], [data-tex], [data-formula]",
  );
  if (nested) {
    for (const attr of attrs) {
      const value = nested.getAttribute(attr);
      if (value && value.trim()) return normalizeMathDelimiters(value);
    }
  }
  return null;
}

function extractMathLatex(el: Element): string | null {
  const data = dataMathLatex(el);
  if (data) return data;
  for (const annotation of Array.from(el.querySelectorAll("annotation"))) {
    const encoding = (annotation.getAttribute("encoding") ?? "").toLowerCase();
    if (!encoding.includes("tex")) continue;
    const value = normalizeMathDelimiters(annotation.textContent ?? "");
    if (value) return value;
  }
  const math = tagOf(el) === "math" ? el : el.querySelector("math");
  if (math) {
    const tex = mathmlToTex(math);
    if (tex) return normalizeMathDelimiters(tex);
  }
  return null;
}

function isBlockMathElement(el: Element): boolean {
  const dataType = el.getAttribute("data-type");
  if (dataType === "block-math") return true;
  if (dataType === "inline-math") return false;
  const cls = ` ${(el.getAttribute("class") ?? "").toLowerCase()} `;
  if (cls.includes("math-inline") || cls.includes("inline-math")) return false;
  if (
    cls.includes("katex-display") ||
    cls.includes("math-display") ||
    cls.includes("math-block") ||
    cls.includes("mathjax_display")
  ) {
    return true;
  }
  const display = (el.getAttribute("display") ?? "").toLowerCase();
  if (display === "block" || display === "true") return true;
  if (el.querySelector('math[display="block"]')) return true;
  return tagOf(el) === "div";
}

function replaceWithMathNode(
  doc: Document,
  target: Element,
  latexRaw: string,
  display: boolean,
): void {
  const latex = normalizeMathDelimiters(latexRaw);
  if (!latex) {
    target.remove();
    return;
  }
  const node = doc.createElement(display ? "div" : "span");
  node.setAttribute("data-type", display ? "block-math" : "inline-math");
  node.setAttribute("data-latex", latex);
  target.replaceWith(node);
}

function normalizeMath(doc: Document, body: HTMLElement): void {
  const selector = [
    'script[type^="math/tex"]',
    'span[data-type="inline-math"]',
    'div[data-type="block-math"]',
    "[data-math]",
    "[data-latex]",
    "[data-tex]",
    "[data-formula]",
    ".katex-display",
    ".katex",
    "mjx-container",
    "math",
  ].join(", ");

  for (const el of Array.from(body.querySelectorAll(selector))) {
    if (!el.isConnected) continue;
    if (el.closest("pre, code")) continue;
    const tag = tagOf(el);
    const dataType = el.getAttribute("data-type");

    if (dataType === "inline-math" || dataType === "block-math") {
      const latex =
        extractMathLatex(el) ??
        normalizeMathDelimiters(el.textContent ?? "");
      if (!latex) {
        el.remove();
        continue;
      }
      el.setAttribute("data-latex", latex);
      el.textContent = "";
      continue;
    }

    if (tag === "script") {
      const type = (el.getAttribute("type") ?? "").toLowerCase();
      if (!type.startsWith("math/tex")) continue;
      const latex = normalizeMathDelimiters(el.textContent ?? "");
      if (latex) {
        replaceWithMathNode(doc, el, latex, type.includes("mode=display"));
      } else {
        el.remove();
      }
      continue;
    }

    if (
      el.hasAttribute("data-math") ||
      el.hasAttribute("data-latex") ||
      el.hasAttribute("data-tex") ||
      el.hasAttribute("data-formula")
    ) {
      const latex = dataMathLatex(el);
      if (latex) {
        replaceWithMathNode(doc, el, latex, isBlockMathElement(el));
        continue;
      }
    }

    const latex = extractMathLatex(el);
    if (latex) {
      replaceWithMathNode(doc, el, latex, isBlockMathElement(el));
      continue;
    }

    // Unknown formula markup: keep one readable copy instead of duplicated
    // KaTeX HTML + MathML text.
    const visible = el.querySelector(".katex-html, mjx-container, math") ?? el;
    const visibleText = (visible.textContent ?? "").replace(/\s+/g, " ").trim();
    if (visibleText) {
      const span = doc.createElement("span");
      span.textContent = visibleText;
      el.replaceWith(span);
    } else {
      el.remove();
    }
  }

  for (const html of Array.from(body.querySelectorAll(".katex-html"))) {
    if (!html.isConnected) continue;
    if (html.closest("pre, code")) continue;
    const holder = html.parentElement;
    if (
      holder?.querySelector('[data-type="inline-math"], [data-type="block-math"]')
    ) {
      html.remove();
    }
  }
}

// ---------------------------------------------------------------------------
// Non-content removal
// ---------------------------------------------------------------------------

function removeNonContent(doc: Document, body: HTMLElement): void {
  const comments: Node[] = [];
  const walker = doc.createTreeWalker(body, NodeFilter.SHOW_COMMENT);
  while (walker.nextNode()) comments.push(walker.currentNode);
  for (const comment of comments) comment.parentNode?.removeChild(comment);

  for (const el of Array.from(
    body.querySelectorAll(SKIP_TAGS.join(", ")),
  )) {
    el.remove();
  }

  for (const el of Array.from(body.querySelectorAll("[hidden], [style]"))) {
    if (!el.isConnected) continue;
    if (el.hasAttribute("hidden")) {
      el.remove();
      continue;
    }
    const style = inlineStyle(el);
    if (
      /(?:^|;)\s*display\s*:\s*none\b/.test(style) ||
      /(?:^|;)\s*visibility\s*:\s*hidden\b/.test(style)
    ) {
      el.remove();
    }
  }

  for (const el of Array.from(body.querySelectorAll('[role="button"]'))) {
    if (!el.querySelector("img, table, pre")) el.remove();
  }
}

// ---------------------------------------------------------------------------
// Images
// ---------------------------------------------------------------------------

function webImageUrl(raw: string | null): string | null {
  if (!raw) return null;
  let value = raw.trim();
  if (!value) return null;
  if (value.startsWith("//")) value = `https:${value}`;
  return /^https?:\/\//i.test(value) ? value : null;
}

function isPlaceholderImageSrc(src: string | null): boolean {
  if (!src) return true;
  const value = src.trim();
  if (!value) return true;
  const lower = value.toLowerCase();
  if (lower.startsWith("data:image/svg") || lower.startsWith("data:image/gif")) {
    return true;
  }
  return PLACEHOLDER_IMAGE_RE.test(lower);
}

function firstSrcsetCandidate(raw: string | null): string | null {
  if (!raw) return null;
  const first = raw.split(",")[0]?.trim() ?? "";
  const url = first.split(/\s+/)[0] ?? "";
  return webImageUrl(url);
}

function cssProperty(style: string, prop: string): string | null {
  const match = new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`, "i").exec(style);
  return match ? match[1].trim() : null;
}

function normalizeImageDimension(
  raw: string | null,
  allowPercent: boolean,
): string | null {
  if (!raw) return null;
  const value = raw.trim().toLowerCase();
  const percent = /^(\d+(?:\.\d+)?)%$/.exec(value);
  if (percent && allowPercent) {
    const n = Math.round(Number(percent[1]));
    return n >= 1 && n <= 99 ? `${n}%` : null;
  }
  const px = /^(\d+(?:\.\d+)?)(?:px)?$/.exec(value);
  if (px) {
    const n = Math.round(Number(px[1]));
    return n >= 1 && n <= 4096 ? String(n) : null;
  }
  return null;
}

function normalizeImages(body: HTMLElement): void {
  for (const img of Array.from(body.querySelectorAll("img"))) {
    if (!img.isConnected) continue;
    let src = img.getAttribute("src")?.trim() ?? "";
    if (!src || isPlaceholderImageSrc(src)) {
      let recovered: string | null = null;
      for (const attr of LAZY_SRC_ATTRS) {
        recovered = webImageUrl(img.getAttribute(attr));
        if (recovered) break;
      }
      if (!recovered) recovered = firstSrcsetCandidate(img.getAttribute("srcset"));
      if (!recovered) {
        recovered = firstSrcsetCandidate(img.getAttribute("data-srcset"));
      }
      if (recovered) src = recovered;
    }
    if (src.startsWith("//")) src = `https:${src}`;
    if (/^\s*(?:javascript|vbscript):/i.test(src)) src = "";
    if (!src) {
      img.remove();
      continue;
    }

    const style = img.getAttribute("style") ?? "";
    const rawWidth =
      img.getAttribute("width") ??
      img.getAttribute("data-width") ??
      cssProperty(style, "width");
    const rawHeight =
      img.getAttribute("height") ??
      img.getAttribute("data-height") ??
      cssProperty(style, "height");
    const width = normalizeImageDimension(rawWidth, true);
    const height = normalizeImageDimension(rawHeight, false);
    const alt = img.getAttribute("alt");
    const title = img.getAttribute("title");

    for (const attr of Array.from(img.attributes)) {
      img.removeAttribute(attr.name);
    }
    img.setAttribute("src", src);
    if (alt !== null) img.setAttribute("alt", alt);
    if (title) img.setAttribute("title", title);
    if (width) img.setAttribute("width", width);
    if (height) img.setAttribute("height", height);
  }
}

// ---------------------------------------------------------------------------
// Inline containers & Notion blocks
// ---------------------------------------------------------------------------

function normalizeInlineContainers(doc: Document, body: HTMLElement): void {
  for (const el of Array.from(body.querySelectorAll("div, p, section"))) {
    if (!el.isConnected) continue;
    const tag = tagOf(el);
    const cls = el.getAttribute("class") ?? "";
    if (/\bnotion-inline-code-container\b/.test(cls)) {
      const code = doc.createElement("code");
      while (el.firstChild) code.appendChild(el.firstChild);
      el.replaceWith(code);
      continue;
    }
    if (tag === "div" && /\bdisplay\s*:\s*inline/.test(inlineStyle(el))) {
      if (el.querySelector(BLOCK_SELECTOR)) continue;
      const span = doc.createElement("span");
      while (el.firstChild) span.appendChild(el.firstChild);
      el.replaceWith(span);
    }
  }
}

function moveChildren(source: Element, target: Element): void {
  while (source.firstChild) target.appendChild(source.firstChild);
}

function normalizeNotionBlocks(doc: Document, body: HTMLElement): void {
  const selectors =
    ".notion-header-block, .notion-sub_header-block, .notion-sub_sub_header-block";
  for (const el of Array.from(body.querySelectorAll(selectors))) {
    if (!el.isConnected) continue;
    if (el.closest(".notion-selectable") !== el) continue;
    const level = el.classList.contains("notion-header-block")
      ? 2
      : el.classList.contains("notion-sub_header-block")
        ? 3
        : 4;
    const inner = el.querySelector("h1, h2, h3, h4, h5, h6");
    const heading = doc.createElement(
      inner ? tagOf(inner) : `h${level}`,
    );
    moveChildren(inner ?? el.querySelector(".content-editable-leaf-rtl") ?? el, heading);
    el.replaceWith(heading);
  }

  for (const el of Array.from(body.querySelectorAll(".notion-text-block"))) {
    if (!el.isConnected) continue;
    if (el.closest(".notion-selectable") !== el) continue;
    const leaf = el.querySelector(".content-editable-leaf-rtl") ?? el;
    const p = doc.createElement("p");
    moveChildren(leaf, p);
    el.replaceWith(p);
  }

  const listKinds: Array<[string, string, string]> = [
    ["notion-bulleted_list-block", "ul", "_clipboard-list-ul"],
    ["notion-numbered_list-block", "ol", "_clipboard-list-ol"],
  ];
  for (const [selector, listTag, marker] of listKinds) {
    for (const el of Array.from(body.querySelectorAll(`.${selector}`))) {
      if (!el.isConnected) continue;
      if (el.closest(".notion-selectable") !== el) continue;
      const leaf = el.querySelector(".content-editable-leaf-rtl") ?? el;
      const p = doc.createElement("p");
      moveChildren(leaf, p);
      const list = doc.createElement(listTag);
      list.className = marker;
      if (isMeaningful(p)) {
        const li = doc.createElement("li");
        li.appendChild(p);
        list.appendChild(li);
      }
      el.replaceWith(list);
    }
  }

  for (const el of Array.from(body.querySelectorAll(".notion-code-block"))) {
    if (!el.isConnected) continue;
    if (el.closest(".notion-selectable") !== el) continue;
    const pre = el.querySelector("pre");
    if (pre) {
      el.replaceWith(pre);
      continue;
    }
    const text = extractCodeText(el);
    if (!text) {
      el.remove();
      continue;
    }
    const replacement = doc.createElement("pre");
    const code = doc.createElement("code");
    code.textContent = text;
    replacement.appendChild(code);
    el.replaceWith(replacement);
  }
}

// ---------------------------------------------------------------------------
// Layout wrapper flattening
// ---------------------------------------------------------------------------

function isLayoutWrapper(el: Element): boolean {
  if (!LAYOUT_WRAPPER_TAGS.has(tagOf(el))) return false;
  if (hasDirectText(el)) return false;
  const hasBlockChild = Array.from(el.children).some((child) =>
    BLOCK_TAGS.has(tagOf(child)),
  );
  if (!hasBlockChild) {
    if (el.querySelector("br")) return false;
    if (isMeaningful(el)) return false;
    return true;
  }
  return true;
}

function flattenLayoutWrappers(body: HTMLElement): void {
  for (const el of Array.from(body.querySelectorAll("*"))) {
    if (!el.isConnected) continue;
    if (!isLayoutWrapper(el)) continue;
    const parent = el.parentNode;
    if (!parent) continue;
    while (el.firstChild) parent.insertBefore(el.firstChild, el);
    el.remove();
  }
}

function groupNotionLists(body: HTMLElement): void {
  for (const marker of ["_clipboard-list-ul", "_clipboard-list-ol"]) {
    for (const list of Array.from(body.querySelectorAll(`.${marker}`))) {
      if (!list.isConnected) continue;
      let next = list.nextElementSibling;
      while (next && next.classList.contains(marker)) {
        const toMove = next;
        next = next.nextElementSibling;
        while (toMove.firstChild) list.appendChild(toMove.firstChild);
        toMove.remove();
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

function rowCells(row: Element): Element[] {
  return Array.from(row.children).filter((cell) => {
    const tag = tagOf(cell);
    return tag === "th" || tag === "td";
  });
}

function tableRows(table: Element): Element[] {
  return Array.from(table.querySelectorAll("tr")).filter(
    (row) => row.closest("table") === table,
  );
}

function columnCount(cells: Element[]): number {
  let total = 0;
  for (const cell of cells) {
    const raw = Number.parseInt(cell.getAttribute("colspan") ?? "1", 10);
    total += Number.isFinite(raw) && raw > 0 ? raw : 1;
  }
  return total;
}

function normalizeTableCell(cell: Element): void {
  const align =
    (cell.getAttribute("align") ?? "").trim().toLowerCase() ||
    (cssProperty(cell.getAttribute("style") ?? "", "text-align") ?? "")
      .trim()
      .toLowerCase();
  if (align === "left" || align === "center" || align === "right") {
    cell.setAttribute("data-align", align);
  }
  cell.removeAttribute("align");
}

function tryMergeSplitTable(doc: Document, first: Element): void {
  let cursor: Node | null = first.nextSibling;
  const emptyBetween: Element[] = [];
  let second: Element | null = null;
  while (cursor) {
    if (cursor.nodeType === Node.TEXT_NODE) {
      if (stripZeroWidth(cursor.textContent ?? "").trim()) return;
      cursor = cursor.nextSibling;
      continue;
    }
    if (cursor.nodeType !== Node.ELEMENT_NODE) {
      cursor = cursor.nextSibling;
      continue;
    }
    const el = cursor as Element;
    if (tagOf(el) === "table") {
      second = el;
      break;
    }
    if (
      isMeaningful(el) ||
      el.querySelector("table, img, pre, hr")
    ) {
      return;
    }
    emptyBetween.push(el);
    cursor = cursor.nextSibling;
  }
  if (!second) return;
  if (first.querySelector("caption") || second.querySelector("caption")) return;

  const rows1 = tableRows(first);
  const rows2 = tableRows(second);
  if (rows1.length !== 1 || rows2.length === 0) return;
  const cells1 = rowCells(rows1[0]);
  const cells2 = rowCells(rows2[0]);
  if (cells1.length === 0 || cells2.length === 0) return;

  const allHeaderCells = cells1.every((cell) => tagOf(cell) === "th");
  const inThead =
    rows1[0].parentElement !== null &&
    tagOf(rows1[0].parentElement) === "thead";
  if (!allHeaderCells && !inThead) return;
  if (second.querySelector("thead") || second.querySelector("th")) return;
  if (columnCount(cells1) !== columnCount(cells2)) return;

  const merged = doc.createElement("table");
  const thead = doc.createElement("thead");
  const headRow = doc.createElement("tr");
  for (const cell of cells1) {
    let th = cell;
    if (tagOf(cell) !== "th") {
      const replacement = doc.createElement("th");
      for (const attr of Array.from(cell.attributes)) {
        if (
          attr.name === "colspan" ||
          attr.name === "rowspan" ||
          attr.name === "data-align" ||
          attr.name === "align"
        ) {
          replacement.setAttribute(attr.name, attr.value);
        }
      }
      moveChildren(cell, replacement);
      th = replacement;
    }
    headRow.appendChild(th);
  }
  thead.appendChild(headRow);
  merged.appendChild(thead);

  const tbody = doc.createElement("tbody");
  for (const row of rows2) {
    if (row.parentElement && tagOf(row.parentElement) === "thead") continue;
    tbody.appendChild(row);
  }
  merged.appendChild(tbody);

  first.replaceWith(merged);
  second.remove();
  for (const el of emptyBetween) el.remove();
}

function normalizeTables(
  doc: Document,
  body: HTMLElement,
  mergeSplit: boolean,
): void {
  for (const el of Array.from(body.querySelectorAll("colgroup, col"))) {
    el.remove();
  }
  for (const cell of Array.from(body.querySelectorAll("th, td"))) {
    normalizeTableCell(cell);
  }
  if (!mergeSplit) return;
  for (const table of Array.from(body.querySelectorAll("table"))) {
    if (!table.isConnected) continue;
    tryMergeSplitTable(doc, table);
  }
}

// ---------------------------------------------------------------------------
// Inline fragment merging (Notion inline code split across blocks)
// ---------------------------------------------------------------------------

const CLOSING_PUNCTUATION = new Set(
  Array.from("，。！？、；：,.!?;:)]}）】》」』”’…"),
);
const OPENING_PUNCTUATION = new Set(Array.from("（([【《「『“‘"));
const CJK_PUNCTUATION_RE =
  /[\u3000-\u303f\uff00-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65“”‘’…—]/;

function isWideChar(ch: string): boolean {
  const code = ch.codePointAt(0) ?? 0;
  return (
    (code >= 0x2e80 && code <= 0x9fff) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xff00 && code <= 0xffef) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0x3000 && code <= 0x303f)
  );
}

function needsInlineSpace(prev: string | null, next: string | null): boolean {
  if (!prev || !next) return false;
  if (/\s/.test(prev) || /\s/.test(next)) return false;
  if (CLOSING_PUNCTUATION.has(next) || OPENING_PUNCTUATION.has(prev)) {
    return false;
  }
  if (
    (isWideChar(prev) && isWideChar(next)) ||
    CJK_PUNCTUATION_RE.test(prev) ||
    CJK_PUNCTUATION_RE.test(next)
  ) {
    return false;
  }
  return true;
}

function lastTextChar(el: Element): string | null {
  const value = textOf(el);
  return value ? (value[value.length - 1] ?? null) : null;
}

function firstTextChar(el: Element): string | null {
  const value = textOf(el);
  return value ? (value[0] ?? null) : null;
}

function appendInlineContent(
  doc: Document,
  target: Element,
  source: Element,
): void {
  if (needsInlineSpace(lastTextChar(target), firstTextChar(source))) {
    target.appendChild(doc.createTextNode(" "));
  }
  moveChildren(source, target);
}

function endsWithSentencePunctuation(value: string): boolean {
  let text = value.trimEnd();
  while (text && /[”’」』）》】\]]/.test(text[text.length - 1])) {
    text = text.slice(0, -1).trimEnd();
  }
  if (!text) return false;
  return /[。！？.!?…:：]/.test(text[text.length - 1]);
}

function isCodeOnlyFragment(el: Element): boolean {
  const codes = Array.from(el.querySelectorAll("code"));
  if (codes.length !== 1) return false;
  const codeText = trimmedText(codes[0]);
  if (!codeText) return false;
  return trimmedText(el) === codeText;
}

function convertElementToParagraph(doc: Document, el: Element): Element {
  if (tagOf(el) === "p") return el;
  const p = doc.createElement("p");
  moveChildren(el, p);
  el.replaceWith(p);
  return p;
}

function mergeFragmentsInParent(doc: Document, parent: Element): void {
  let run: Element[] = [];

  const mergeGroup = (group: Element[]): void => {
    if (group.length < 2 || !group.some(isCodeOnlyFragment)) return;
    let target = group[0];
    if (!target.isConnected) return;
    target = convertElementToParagraph(doc, target);
    for (let i = 1; i < group.length; i += 1) {
      const next = group[i];
      if (!next.isConnected) continue;
      appendInlineContent(doc, target, next);
      next.remove();
    }
  };

  const flushRun = (): void => {
    if (run.length < 2) {
      run = [];
      return;
    }
    const items = run;
    run = [];
    let group: Element[] = [];
    for (const item of items) {
      if (!item.isConnected) continue;
      if (group.length > 0) {
        const prev = group[group.length - 1];
        if (
          endsWithSentencePunctuation(trimmedText(prev)) ||
          prev.querySelector("br") ||
          item.querySelector("br")
        ) {
          mergeGroup(group);
          group = [];
        }
      }
      group.push(item);
    }
    mergeGroup(group);
  };

  for (const node of Array.from(parent.childNodes)) {
    if (node.nodeType === Node.TEXT_NODE) {
      if (stripZeroWidth(node.textContent ?? "").trim()) flushRun();
      continue;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) continue;
    const el = node as Element;
    const tag = tagOf(el);
    if (
      (tag === "p" || tag === "div") &&
      !el.querySelector(BLOCK_SELECTOR) &&
      trimmedText(el)
    ) {
      run.push(el);
    } else {
      flushRun();
    }
  }
  flushRun();
}

function mergeInlineFragments(doc: Document, body: HTMLElement): void {
  for (const parent of [body, ...Array.from(body.querySelectorAll("*"))]) {
    if (!parent.isConnected) continue;
    const tag = tagOf(parent);
    if (
      tag === "pre" ||
      tag === "code" ||
      tag === "table" ||
      tag === "td" ||
      tag === "th" ||
      tag === "tr"
    ) {
      continue;
    }
    mergeFragmentsInParent(doc, parent);
  }
}

// ---------------------------------------------------------------------------
// Wrapped single-line <div> normalization
// ---------------------------------------------------------------------------

function startsWithBlockMarker(value: string): boolean {
  const text = value.trimStart();
  return /^(?:#{1,6}\s|[-*+]\s|\d{1,9}[.)]\s|>\s|\||```|~~~|\[[ xX]\]\s)/.test(
    text,
  );
}

function canMergeDivLines(prev: Element, next: Element): boolean {
  const a = trimmedText(prev);
  const b = trimmedText(next);
  if (!a || !b) return false;
  if (prev.querySelector("img, hr, pre, table, [data-type]")) return false;
  if (next.querySelector("img, hr, pre, table, [data-type]")) return false;
  if (prev.querySelector("br") || next.querySelector("br")) return false;
  if (endsWithSentencePunctuation(a)) return false;
  if (startsWithBlockMarker(b)) return false;
  return true;
}

function replaceWithSpan(doc: Document, el: Element): Element {
  const span = doc.createElement("span");
  moveChildren(el, span);
  el.replaceWith(span);
  return span;
}

function normalizeDivChildren(doc: Document, parent: Element): void {
  const parentTag = tagOf(parent);
  const inlineParent = INLINE_PARENT_TAGS.has(parentTag);
  const mergeAllowed = !MERGE_LINE_EXCLUDED_PARENTS.has(parentTag);
  let run: Element[] = [];

  const flushRun = (): void => {
    if (run.length === 0) return;
    const items = run;
    run = [];
    let current: Element | null = null;
    for (const div of items) {
      if (!div.isConnected) continue;
      const text = trimmedText(div);
      const hasMedia = Boolean(div.querySelector("img, hr, pre, table, [data-type]"));
      if (!text && !hasMedia) {
        div.remove();
        current = null;
        continue;
      }
      if (inlineParent) {
        replaceWithSpan(doc, div);
        current = null;
        continue;
      }
      const paragraph =
        tagOf(div) === "p" ? div : convertElementToParagraph(doc, div);
      if (
        mergeAllowed &&
        current &&
        !hasMedia &&
        canMergeDivLines(current, paragraph)
      ) {
        appendInlineContent(doc, current, paragraph);
        paragraph.remove();
      } else {
        current = hasMedia ? null : paragraph;
      }
    }
  };

  for (const node of Array.from(parent.childNodes)) {
    if (node.nodeType === Node.TEXT_NODE) {
      if (stripZeroWidth(node.textContent ?? "").trim()) flushRun();
      continue;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) continue;
    const el = node as Element;
    if (
      tagOf(el) === "div" &&
      !el.hasAttribute("data-type") &&
      !el.querySelector(BLOCK_SELECTOR)
    ) {
      run.push(el);
      continue;
    }
    flushRun();
  }
  flushRun();
}

function normalizeDivLines(doc: Document, body: HTMLElement): void {
  for (const parent of [body, ...Array.from(body.querySelectorAll("*"))]) {
    if (!parent.isConnected) continue;
    const tag = tagOf(parent);
    if (
      tag === "pre" ||
      tag === "code" ||
      tag === "table" ||
      tag === "thead" ||
      tag === "tbody" ||
      tag === "tfoot" ||
      tag === "tr" ||
      tag === "ul" ||
      tag === "ol"
    ) {
      continue;
    }
    normalizeDivChildren(doc, parent);
  }
}

// ---------------------------------------------------------------------------
// Whitespace, hard breaks & empty blocks
// ---------------------------------------------------------------------------

function clearZeroWidthText(body: HTMLElement): void {
  const doc = body.ownerDocument;
  const walker = doc.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  let current = walker.nextNode();
  while (current) {
    const node = current as Text;
    if (!node.parentElement?.closest("pre, code")) {
      const cleaned = node.data.replace(ZERO_WIDTH_RE, "");
      if (cleaned !== node.data) node.data = cleaned;
    }
    current = walker.nextNode();
  }
}

function firstMeaningfulEdge(root: Element, fromEnd: boolean): Node | null {
  function visit(node: Node): Node | null {
    if (node.nodeType === Node.TEXT_NODE) {
      return stripZeroWidth(node.textContent ?? "").trim() ? node : null;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return null;
    const el = node as Element;
    const tag = tagOf(el);
    if (tag === "br") return el;
    if (
      tag === "img" ||
      tag === "hr" ||
      BLOCK_TAGS.has(tag) ||
      el.hasAttribute("data-type")
    ) {
      return el;
    }
    if (INLINE_TAGS.has(tag)) {
      const kids = fromEnd
        ? [...Array.from(el.childNodes)].reverse()
        : Array.from(el.childNodes);
      for (const kid of kids) {
        const found = visit(kid);
        if (found) return found;
      }
      return null;
    }
    return el;
  }

  const top = fromEnd
    ? [...Array.from(root.childNodes)].reverse()
    : Array.from(root.childNodes);
  for (const node of top) {
    const found = visit(node);
    if (found) return found;
  }
  return null;
}

function pruneEmptyInline(node: Node | null, stop: Element): void {
  let current = node;
  while (
    current &&
    current !== stop &&
    current.nodeType === Node.ELEMENT_NODE
  ) {
    const el = current as Element;
    if (!INLINE_TAGS.has(tagOf(el))) break;
    if (trimmedText(el) || el.querySelector("img")) break;
    const parent = el.parentNode;
    el.remove();
    current = parent;
  }
}

function trimEdgeBreaks(block: Element): void {
  for (let i = 0; i < 100; i += 1) {
    const first = firstMeaningfulEdge(block, false);
    if (
      first &&
      first.nodeType === Node.ELEMENT_NODE &&
      tagOf(first as Element) === "br"
    ) {
      const parent = first.parentNode;
      (first as Element).remove();
      pruneEmptyInline(parent, block);
      continue;
    }
    const last = firstMeaningfulEdge(block, true);
    if (
      last &&
      last.nodeType === Node.ELEMENT_NODE &&
      tagOf(last as Element) === "br"
    ) {
      const parent = last.parentNode;
      (last as Element).remove();
      pruneEmptyInline(parent, block);
      continue;
    }
    break;
  }
}

function nextMeaningfulNode(node: Node, root: Element): Node | null {
  let current: Node | null = node;
  while (current && current !== root) {
    let sibling: Node | null = current.nextSibling;
    while (sibling) {
      if (sibling.nodeType === Node.TEXT_NODE) {
        if (stripZeroWidth(sibling.textContent ?? "").trim()) return sibling;
        sibling = sibling.nextSibling;
        continue;
      }
      if (sibling.nodeType === Node.ELEMENT_NODE) {
        const el = sibling as Element;
        const tag = tagOf(el);
        if (tag === "br") return el;
        if (
          trimmedText(el) ||
          el.querySelector("img, hr, table, pre, [data-type]")
        ) {
          return el;
        }
        sibling = sibling.nextSibling;
        continue;
      }
      sibling = sibling.nextSibling;
    }
    current = current.parentNode;
    if (
      current &&
      current !== root &&
      current.nodeType === Node.ELEMENT_NODE &&
      BLOCK_TAGS.has(tagOf(current as Element))
    ) {
      return null;
    }
  }
  return null;
}

function collapseConsecutiveBreaks(root: Element, body: HTMLElement): void {
  const breaks = Array.from(root.querySelectorAll("br")).filter((br) => {
    if (br.closest("pre, code")) return false;
    const owner = br.parentElement?.closest(BLOCK_SELECTOR) ?? null;
    return owner === root || (owner === null && root === body);
  });
  for (const br of breaks) {
    if (!br.isConnected) continue;
    const next = nextMeaningfulNode(br, root);
    if (
      next &&
      next.nodeType === Node.ELEMENT_NODE &&
      tagOf(next as Element) === "br"
    ) {
      (next as Element).remove();
    }
  }
}

function cleanupBreaksAndEmptyBlocks(body: HTMLElement): void {
  for (const block of Array.from(
    body.querySelectorAll(BREAK_OWNER_SELECTOR),
  )) {
    if (!block.isConnected) continue;
    trimEdgeBreaks(block);
    collapseConsecutiveBreaks(block, body);
  }
  for (const br of Array.from(body.children)) {
    if (tagOf(br) === "br") br.remove();
  }

  for (const el of Array.from(body.querySelectorAll(REMOVABLE_BLOCKS)).reverse()) {
    if (!el.isConnected) continue;
    if (!isMeaningful(el)) el.remove();
  }
  for (const el of Array.from(body.querySelectorAll(REMOVABLE_INLINES)).reverse()) {
    if (!el.isConnected) continue;
    if (!trimmedText(el) && !el.querySelector("img") && !el.matches(MEDIA_SELECTOR)) {
      el.remove();
    }
  }
}

// ---------------------------------------------------------------------------
// Attribute cleanup & sanitization
// ---------------------------------------------------------------------------

function stripFormattingNoise(body: HTMLElement): void {
  for (const el of Array.from(body.querySelectorAll("*"))) {
    const tag = tagOf(el);
    const keepLanguage =
      tag === "code" || tag === "pre"
        ? parseLanguageToken(
            classLanguage(el.getAttribute("class")) ??
              el.getAttribute("data-language"),
          )
        : null;
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (name === "class") continue;
      if (!ALLOWED_OUTPUT_ATTRS.has(name)) el.removeAttribute(attr.name);
    }
    if (keepLanguage) {
      el.setAttribute("class", `language-${keepLanguage}`);
    } else {
      el.removeAttribute("class");
    }
  }
}

function sanitizeClipboardOutput(html: string): string {
  const sanitized = DOMPurify.sanitize(html, CLIPBOARD_PURIFY_CONFIG);
  const doc = new DOMParser().parseFromString(sanitized, "text/html");
  for (const el of Array.from(doc.querySelectorAll("a, img, area"))) {
    for (const attr of ["href", "src", "xlink:href"]) {
      const value = el.getAttribute(attr);
      if (
        value &&
        /^\s*(?:javascript|vbscript|data:text\/html)/i.test(value)
      ) {
        el.removeAttribute(attr);
      }
    }
  }
  for (const img of Array.from(doc.querySelectorAll("img"))) {
    if (!img.getAttribute("src")) img.remove();
  }
  for (const link of Array.from(doc.querySelectorAll("a"))) {
    if (!link.getAttribute("href")) {
      link.replaceWith(...Array.from(link.childNodes));
    }
  }
  return doc.body.innerHTML;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export function normalizeClipboardHtml(
  html: string,
  options: ClipboardHtmlOptions = {},
): string {
  if (!html || !html.trim()) return "";
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, "text/html");
  const body = doc.body;
  if (!body) return "";

  normalizeCodeBlocks(doc, body);
  normalizeMath(doc, body);
  removeNonContent(doc, body);
  if (options.applyClipboardImages !== false) {
    normalizeImages(body);
  }
  normalizeInlineContainers(doc, body);
  normalizeNotionBlocks(doc, body);
  flattenLayoutWrappers(body);
  groupNotionLists(body);
  normalizeTables(doc, body, options.mergeSplitTables !== false);
  mergeInlineFragments(doc, body);
  normalizeDivLines(doc, body);
  clearZeroWidthText(body);
  cleanupBreaksAndEmptyBlocks(body);
  stripFormattingNoise(body);
  return sanitizeClipboardOutput(body.innerHTML);
}
