export interface FileNode {
  name: string;
  relPath: string;
  isDir: boolean;
  /** Lowercase extension ("md", "py", "png"…); null for folders or extension-less files. */
  fileType: string | null;
  /** Last-modified time (Unix ms); folders report the newest child file. */
  modifiedMs: number;
  /** True when the entry itself is a symbolic link (target may be valid or not). */
  isSymlink?: boolean;
  /** True when a symbolic link's target is missing; such entries are never opened. */
  linkBroken?: boolean;
  children?: FileNode[] | null;
}

/** An image under an `assets/` folder with no Markdown reference. */
export interface UnusedAsset {
  name: string;
  relPath: string;
  sizeBytes: number;
}

/** A top-level folder root opened in the sidebar (array order = open order). */
export interface FolderRoot {
  /** Authorized absolute path (canonical display path); also the stable identity. */
  path: string;
  /** Display name, directory name by default; same-name roots show a path hint. */
  name: string;
  /** Whether the sidebar group is collapsed (persisted across restarts). */
  collapsed: boolean;
  /** Pinned to the top of the sidebar (persisted across restarts). */
  pinned: boolean;
}

/** Runtime tree state, keyed by `rootKeyOf(root.path)`; never persisted in FolderRoot. */
export interface RootTreeState {
  tree: FileNode[];
  loading: boolean;
  error: string | null;
}

export interface AuthorizedPath {
  path: string;
  isDir: boolean;
  name: string;
}

export interface RecentFile {
  path: string;
  fileName: string;
  lastOpenedAt: number;
}
/** Markdown note in the opened folder, used for [[wiki-link]] completion. */
export interface WorkspaceNote {
  relPath: string;
  fileName: string;
  /** File name without the `.md` / `.markdown` extension. */
  title: string;
  absolutePath: string;
}
