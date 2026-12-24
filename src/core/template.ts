/**
 * Document template pure functions (#63). No DOM, no IPC: placeholder
 * rendering, title validation, unique file naming and template discovery from
 * the already-loaded folder tree. Mirrors the Rust rules in
 * `commands/paths.rs::validate_entry_name` and `fs/trash.rs::unique_conflict_name`.
 */
import type { FileNode } from "../types/workspace";
import { joinFolderPath } from "./paths";
import { errorCodeOf, rawErrorMessage } from "./symlinkPresentation";

/** Exact top-level folder name holding user templates (PM ruling D2). */
export const TEMPLATE_FOLDER_NAME = "模板";
/** UI title length cap (Unicode code points); Rust allows up to 200. */
export const MAX_TEMPLATE_TITLE_CHARS = 120;

const MAX_CONFLICT_INDEX = 9_999;
const RESERVED_WINDOWS_NAMES = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "COM1",
  "COM2",
  "COM3",
  "COM4",
  "COM5",
  "COM6",
  "COM7",
  "COM8",
  "COM9",
  "LPT1",
  "LPT2",
  "LPT3",
  "LPT4",
  "LPT5",
  "LPT6",
  "LPT7",
  "LPT8",
  "LPT9",
]);

export interface TemplateRenderInput {
  title: string;
  /** Clock injection for tests; defaults to `new Date()`. */
  now?: Date;
}
export interface TemplateRenderResult {
  content: string;
  hasCursorMarker: boolean;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** Local YYYY-MM-DD, zero-padded. */
export function formatTemplateDate(now: Date): string {
  return `${String(now.getFullYear()).padStart(4, "0")}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
}

/** Local HH:mm, 24-hour clock, zero-padded. */
export function formatTemplateTime(now: Date): string {
  return `${pad2(now.getHours())}:${pad2(now.getMinutes())}`;
}

/** Local "YYYY-MM-DD HH:mm", matching `formatTrashDeletedAt`. */
export function formatTemplateDateTime(now: Date): string {
  return `${formatTemplateDate(now)} ${formatTemplateTime(now)}`;
}

const PLACEHOLDER_RE = /\{\{[ \t]*([A-Za-z]+)[ \t]*\}\}/g;
const FALLBACK_TITLE = "未命名";

/**
 * Single-pass placeholder replacement. Unknown or differently-cased names are
 * preserved verbatim; replacement values are never re-expanded. The source is
 * never mutated; output is BOM-free and LF-normalized. Replacement is plain
 * text — placeholders inside code blocks and inline code are replaced too (E7).
 */
export function renderTemplateContent(
  source: string,
  input: TemplateRenderInput,
): TemplateRenderResult {
  const now = input.now ?? new Date();
  const title = input.title.trim() || FALLBACK_TITLE;
  const date = formatTemplateDate(now);
  const time = formatTemplateTime(now);
  const datetime = formatTemplateDateTime(now);
  let hasCursorMarker = false;
  const normalized = source.replace(/^\uFEFF/, "").replace(/\r\n|\r/g, "\n");
  const content = normalized.replace(PLACEHOLDER_RE, (match, rawName: string) => {
    switch (rawName) {
      case "title":
        return title;
      case "date":
        return date;
      case "time":
        return time;
      case "datetime":
        return datetime;
      case "cursor":
        hasCursorMarker = true;
        return "";
      default:
        return match;
    }
  });
  return { content, hasCursorMarker };
}

export type TemplateTitleError =
  | "empty"
  | "too-long"
  | "invalid-char"
  | "reserved-name"
  | "trailing-dot";
export type TemplateTitleResult =
  | { ok: true; title: string; fileName: string }
  | { ok: false; code: TemplateTitleError; message: string };

const INVALID_TITLE_CHARS_RE = /[\u0000-\u001F\u007F-\u009F<>:"/\\|?*]/;

/** Trimmed title + filename, or a user-facing Chinese error. Mirrors Rust `validate_entry_name`. */
export function validateTemplateTitle(raw: string): TemplateTitleResult {
  const title = raw.trim();
  if (!title) {
    return { ok: false, code: "empty", message: "请输入标题" };
  }
  if ([...title].length > MAX_TEMPLATE_TITLE_CHARS) {
    return { ok: false, code: "too-long", message: "标题不能超过 120 个字符" };
  }
  if (INVALID_TITLE_CHARS_RE.test(title)) {
    return {
      ok: false,
      code: "invalid-char",
      message: '标题不能包含 \\ / : * ? " < > | 或控制字符',
    };
  }
  const stem = title.split(".")[0] ?? "";
  if (RESERVED_WINDOWS_NAMES.has(stem.toUpperCase())) {
    return {
      ok: false,
      code: "reserved-name",
      message: "该名称为 Windows 保留名，请换一个标题",
    };
  }
  if (title.endsWith(".")) {
    return { ok: false, code: "trailing-dot", message: "标题不能以句点结尾" };
  }
  return { ok: true, title, fileName: buildTemplateFileName(title) };
}

const MARKDOWN_SUFFIX_RE = /\.(md|markdown)$/i;

/**
 * `<title>.md`; a title already ending in `.md` or `.markdown` (any case) is
 * kept as-is (PM ruling E3, explicit suffix check like the Rust command).
 */
export function buildTemplateFileName(title: string): string {
  const trimmed = title.trim();
  if (MARKDOWN_SUFFIX_RE.test(trimmed)) return trimmed;
  return `${trimmed}.md`;
}

/**
 * Case-insensitive `X (2).md` picker mirroring `fs::trash::unique_conflict_name`:
 * `{stem} ({index}).{ext}` with a space and half-width parentheses (E6), index
 * 2..=9999, extension case preserved; null when every candidate is taken.
 */
export function uniqueTemplateFileName(
  fileName: string,
  existingNames: Iterable<string>,
): string | null {
  const existing = new Set<string>();
  for (const name of existingNames) existing.add(name.toLowerCase());
  if (!existing.has(fileName.toLowerCase())) return fileName;
  const dot = fileName.lastIndexOf(".");
  const hasExt = dot > 0 && dot < fileName.length - 1;
  const stem = hasExt ? fileName.slice(0, dot) : fileName;
  const ext = hasExt ? fileName.slice(dot + 1) : null;
  for (let index = 2; index <= MAX_CONFLICT_INDEX; index += 1) {
    const candidate = ext !== null ? `${stem} (${index}).${ext}` : `${stem} (${index})`;
    if (!existing.has(candidate.toLowerCase())) return candidate;
  }
  return null;
}

/** Display name = filename without one trailing `.md` (any case). */
export function templateDisplayName(fileName: string): string {
  return /\.md$/i.test(fileName) ? fileName.slice(0, -3) : fileName;
}

export interface FolderTemplateMeta {
  /** `"folder:" + relPath` — selection key distinct from builtin ids. */
  id: string;
  /** Display name without the `.md` suffix. */
  name: string;
  /** Original file name including `.md`, case preserved. */
  fileName: string;
  /** Root-relative path, e.g. `模板/周报模板.md`. */
  relPath: string;
  /** Absolute display path built with `joinFolderPath(rootPath, relPath)`. */
  absPath: string;
}

const MD_SUFFIX_RE = /\.md$/i;

/**
 * Top-level `模板/` direct `.md` children from an opened root's tree; []
 * when the folder is absent, not a directory or no root is opened. Hidden
 * files, symlinks, broken links, other extensions and nested folders are
 * skipped. Sorted by display name (numeric, pinyin-aware, case-insensitive),
 * ties broken by `relPath`.
 */
export function selectFolderTemplates(
  tree: readonly FileNode[],
  rootPath: string | null,
): FolderTemplateMeta[] {
  if (!rootPath) return [];
  const folder = tree.find((node) => node.isDir && node.name === TEMPLATE_FOLDER_NAME);
  if (!folder || folder.isSymlink === true || folder.linkBroken === true) return [];
  const templates: FolderTemplateMeta[] = [];
  for (const child of folder.children ?? []) {
    if (child.isDir) continue;
    if (child.isSymlink === true || child.linkBroken === true) continue;
    if (child.name.startsWith(".")) continue;
    if (!MD_SUFFIX_RE.test(child.name)) continue;
    const name = templateDisplayName(child.name);
    if (!name) continue;
    templates.push({
      id: `folder:${child.relPath}`,
      name,
      fileName: child.name,
      relPath: child.relPath,
      absPath: joinFolderPath(rootPath, child.relPath),
    });
  }
  templates.sort(
    (a, b) =>
      a.name.localeCompare(b.name, "zh-Hans-CN", {
        numeric: true,
        sensitivity: "base",
      }) || a.relPath.localeCompare(b.relPath),
  );
  return templates;
}

export interface TemplateTarget {
  relPath: string;
  /** Option label: full-width-space indented relative path by depth. */
  label: string;
  /** 0 for directories directly under the root, +1 per nested level. */
  depth: number;
}

/**
 * Flat depth-first list of every directory in the tree for the "save to"
 * picker. The top-level exact `模板` directory and its whole subtree are
 * excluded so a new document is never pre-targeted into the template folder.
 */
export function listTemplateTargets(tree: readonly FileNode[]): TemplateTarget[] {
  const targets: TemplateTarget[] = [];
  const visit = (nodes: readonly FileNode[], depth: number) => {
    for (const node of nodes) {
      if (!node.isDir) continue;
      if (depth === 0 && node.name === TEMPLATE_FOLDER_NAME) continue;
      if (node.isSymlink === true || node.linkBroken === true) continue;
      targets.push({
        relPath: node.relPath,
        label: `${"\u3000".repeat(depth)}${node.relPath}`,
        depth,
      });
      if (node.children) visit(node.children, depth + 1);
    }
  };
  visit(tree, 0);
  return targets;
}

export const TEMPLATE_NAME_CONFLICT_MESSAGE = "目标位置同名项目过多，无法自动重命名";

/** Rust serializes `AppError::InvalidPath` as `Invalid path: <detail>`. */
const RUST_INVALID_PATH_PREFIX = "Invalid path: ";

/**
 * Chinese text for an `INVALID_PATH` rejection from `create_template_document`:
 * non-folder targets map to the location hint (no English/path leak), title
 * failures mirror the Rust `validate_entry_name` detail in Chinese, and any
 * unknown detail keeps the raw text as a last resort.
 */
function invalidPathCreateMessage(raw: string): string {
  const detail = raw.startsWith(RUST_INVALID_PATH_PREFIX)
    ? raw.slice(RUST_INVALID_PATH_PREFIX.length).trim()
    : raw;
  if (detail.startsWith("Not a folder:")) return "目标位置不可用，请重新打开文件夹";
  if (detail === "Name cannot be empty") return "标题无效：标题不能为空";
  if (detail === "Name is too long") return "标题无效：标题过长";
  if (detail.startsWith("Name is not allowed:")) {
    return "标题无效：不能为 . 或 ..，且不能以 . 结尾";
  }
  if (detail.startsWith("Name contains characters that are not allowed:")) {
    return "标题无效：包含不允许的字符";
  }
  if (detail.startsWith("Name is reserved by Windows:")) {
    return "标题无效：使用了 Windows 保留名称";
  }
  return `标题无效：${raw}`;
}

/** IPC error -> Chinese message for the create flow. */
export function templateCreateErrorText(err: unknown): string {
  const code = errorCodeOf(err);
  if (code === "NAME_CONFLICT") return TEMPLATE_NAME_CONFLICT_MESSAGE;
  if (code === "PATH_OUTSIDE_WORKSPACE") return "目标位置不可用，请重新打开文件夹";
  if (code === "INVALID_PATH") return invalidPathCreateMessage(rawErrorMessage(err));
  return rawErrorMessage(err);
}

/** Generic alias shared by other create-entry flows (e.g. import subfolders). */
export function createEntryErrorText(err: unknown): string {
  return templateCreateErrorText(err);
}
