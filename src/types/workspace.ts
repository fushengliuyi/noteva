export interface FileNode {
  name: string;
  relPath: string;
  isDir: boolean;
  /** Lowercase extension ("md", "py", "png"…); null for folders or extension-less files. */
  fileType: string | null;
  children?: FileNode[] | null;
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