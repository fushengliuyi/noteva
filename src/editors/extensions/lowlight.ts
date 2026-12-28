import { createLowlight } from "lowlight";

// Curated grammar set: the languages people actually put inside notes, kept small
// so the Markdown bundle stays lean. Add more here if a new language becomes common.
import bash from "highlight.js/lib/languages/bash";
import css from "highlight.js/lib/languages/css";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import markdown from "highlight.js/lib/languages/markdown";
import python from "highlight.js/lib/languages/python";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";

export const mdLowlight = createLowlight({
  bash,
  css,
  javascript,
  json,
  markdown,
  python,
  sql,
  typescript,
  xml,
  yaml,
});

export const CODE_LANGUAGES: Array<{ value: string; label: string }> = [
  { value: "", label: "纯文本" },
  { value: "sql", label: "SQL" },
  { value: "python", label: "Python" },
  { value: "javascript", label: "JavaScript" },
  { value: "typescript", label: "TypeScript" },
  { value: "json", label: "JSON" },
  { value: "bash", label: "Shell" },
  { value: "yaml", label: "YAML" },
  { value: "xml", label: "HTML/XML" },
  { value: "css", label: "CSS" },
  { value: "markdown", label: "Markdown" },
  { value: "mermaid", label: "Mermaid" },
];

const PLAIN_ALIASES = new Set(["", "text", "plaintext", "txt", "plain"]);

/**
 * Human-facing language label for the code-block picker. Only the option text
 * changes; the node's `language` attribute and serialized fence stay as typed.
 */
export function languageDisplayLabel(language: string): string {
  const lower = language.toLowerCase();
  if (PLAIN_ALIASES.has(lower)) return "纯文本";
  const known = CODE_LANGUAGES.find((item) => item.value === language);
  return known ? known.label : language;
}