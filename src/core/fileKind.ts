import type { EditorKind } from "../types/document";

const MARKDOWN_EXTS = new Set(["md", "markdown"]);
const CODE_EXTS = new Set([
  "sql",
  "py",
  "pyw",
  "js",
  "mjs",
  "cjs",
  "jsx",
  "ts",
  "tsx",
  "json",
  "jsonc",
  "html",
  "htm",
  "xml",
  "svg",
  "css",
  "scss",
  "less",
  "yaml",
  "yml",
  "toml",
  "ini",
  "conf",
  "sh",
  "bash",
  "zsh",
  "bat",
  "ps1",
  "java",
  "kt",
  "go",
  "rs",
  "c",
  "h",
  "cpp",
  "hpp",
  "cs",
  "php",
  "rb",
  "swift",
  "lua",
  "r",
  "vue",
  "svelte",
  "dockerfile",
  "makefile",
]);

export function extensionOf(pathOrName: string): string {
  const base = pathOrName.split(/[\\/]/).pop() ?? pathOrName;
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return base.toLowerCase();
  return base.slice(dot + 1).toLowerCase();
}

export function baseNameOf(pathOrName: string): string {
  return pathOrName.split(/[\\/]/).pop() || pathOrName;
}

export function editorKindFor(extension: string): EditorKind {
  const ext = extension.toLowerCase();
  if (MARKDOWN_EXTS.has(ext)) return "md";
  if (CODE_EXTS.has(ext)) return "code";
  return "text";
}

export function isMarkdownPath(pathOrName: string): boolean {
  return MARKDOWN_EXTS.has(extensionOf(pathOrName));
}

/** CodeMirror language id used by the code editor. */
export function languageFor(extension: string): string {
  const ext = extension.toLowerCase();
  if (ext === "sql") return "sql";
  if (ext === "py" || ext === "pyw") return "python";
  if (["js", "mjs", "cjs", "jsx", "ts", "tsx", "json", "jsonc"].includes(ext)) {
    return "javascript";
  }
  if (["html", "htm", "xml", "svg", "vue", "svelte"].includes(ext)) return "html";
  if (["css", "scss", "less"].includes(ext)) return "css";
  return "plain";
}