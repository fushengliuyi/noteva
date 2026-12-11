export type FileEncoding = "utf-8" | "utf-8-bom" | "gb18030" | "utf-16le" | "utf-16be";
export type FileEol = "lf" | "crlf";
export type ThemeMode = "paper" | "mist" | "night";

/** Which editor renders a document: Markdown WYSIWYG, highlighted code, or plain prose. */
export type EditorKind = "md" | "code" | "text";

export type DocumentSaveState =
  | "clean"
  | "dirty"
  | "saving"
  | "saved"
  | "external_conflict"
  | "error";

export interface ReadDocumentPayload {
  content: string;
  sha256: string;
  encoding: FileEncoding;
  eol: FileEol;
  sizeBytes: number;
  isLargeFile: boolean;
}

export interface WriteDocumentPayload {
  sha256: string;
  sizeBytes: number;
}

export interface SavedImageAsset {
  relPath: string;
  markdownPath: string;
  absolutePath: string;
}

export interface CrashDraftRecord {
  path: string;
  content: string;
  baseDiskSha256: string;
  updatedAt: number;
}

export interface SearchMatch {
  rootPath: string;
  relPath: string;
  fileName: string;
  fileType: string;
  line: number;
  column: number;
  preview: string;
}

export interface DocumentSession {
  /** Absolute path, or `untitled:<n>` for a buffer that has never been saved. */
  key: string;
  path: string | null;
  fileName: string;
  extension: string;
  editorKind: EditorKind;
  content: string;
  diskSha256: string;
  encoding: FileEncoding;
  eol: FileEol;
  sizeBytes: number;
  isLargeFile: boolean;
  isDirty: boolean;
  reloadVersion: number;
  saveState: DocumentSaveState;
  lastSavedAt: number | null;
  errorMessage?: string;
}

export interface OutlineItem {
  id: string;
  label: string;
  level: number;
  line?: number;
  kind?: "heading" | "class" | "function" | "sql-section" | "sql-cte" | "sql-ddl";
}