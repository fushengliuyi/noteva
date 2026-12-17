import { useEffect, useMemo, useState, type CSSProperties } from "react";
import {
  ChevronDown,
  ChevronRight,
  Clock,
  File,
  FileCode2,
  FilePlus,
  FilePlus2,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  Image as ImageIcon,
  Pencil,
  RefreshCw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { baseNameOf, extensionOf } from "../core/fileKind";
import { compactPath, joinFolderPath } from "../core/paths";
import type { AuthorizedPath, FileNode, RecentFile } from "../types/workspace";

interface SidebarProps {
  folder: AuthorizedPath | null;
  tree: FileNode[];
  recentFiles: RecentFile[];
  /** Absolute path of the active document, when it has one. */
  activePath: string | null;
  loading: boolean;
  width?: number;
  onOpenFile: () => void;
  onOpenFolder: () => void;
  onCloseFolder: () => void;
  /** Re-scan the open folder so external additions/removals show up. */
  onRefreshFolder: () => void;
  /** `split` is true on Ctrl/Cmd+click: open the file in the right pane. */
  onSelectFile: (relPath: string, split?: boolean) => void;
  onOpenRecent: (path: string, split?: boolean) => void;
  onRemoveRecent: (path: string) => void;
  onRenamePath: (relPath: string, newName: string) => void;
  onTrashPath: (relPath: string) => void;
  /** Create a document/folder inside `parentRelPath` ("" = folder root). */
  onCreateEntry: (
    parentRelPath: string,
    name: string,
    kind: "file" | "folder",
  ) => void;
}

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "svg"]);

function FileBadge({ ext }: { ext: string | null }) {
  const e = (ext ?? "").toLowerCase();
  if (e === "md" || e === "markdown") {
    return <FileText size={14} className="icon-md" />;
  }
  if (IMAGE_EXTS.has(e)) return <ImageIcon size={14} className="icon-image" />;
  if (e === "sql" || e === "py" || e === "pyw") {
    return <FileCode2 size={14} className="icon-code" />;
  }
  if (e && e !== "txt" && e !== "log") {
    return <FileCode2 size={14} className="icon-code" />;
  }
  return <File size={14} className="icon-txt" />;
}

function filterTree(nodes: FileNode[], keyword: string): FileNode[] {
  if (!keyword) return nodes;
  const q = keyword.toLowerCase();
  const result: FileNode[] = [];
  for (const node of nodes) {
    if (node.isDir) {
      const children = filterTree(node.children ?? [], keyword);
      if (children.length > 0 || node.name.toLowerCase().includes(q)) {
        result.push({ ...node, children });
      }
    } else if (node.name.toLowerCase().includes(q)) {
      result.push(node);
    }
  }
  return result;
}

export function Sidebar({
  folder,
  tree,
  recentFiles,
  activePath,
  loading,
  width,
  onOpenFile,
  onOpenFolder,
  onCloseFolder,
  onRefreshFolder,
  onSelectFile,
  onOpenRecent,
  onRemoveRecent,
  onRenamePath,
  onTrashPath,
  onCreateEntry,
}: SidebarProps) {
  const [filter, setFilter] = useState("");
  /**
   * Directories the user has opened. Everything starts collapsed so opening a
   * folder only shows its top level instead of dumping the whole tree.
   */
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [renamingPath, setRenamingPath] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  /** Inline "new document/folder" input; `parent` is "" for the folder root. */
  const [creating, setCreating] = useState<{
    parent: string;
    kind: "file" | "folder";
  } | null>(null);
  const [createValue, setCreateValue] = useState("");

  const trimmedFilter = filter.trim();
  const folderPath = folder?.path ?? null;

  const visibleTree = useMemo(
    () => filterTree(tree, trimmedFilter),
    [tree, trimmedFilter],
  );

  const normalizedActive = (activePath ?? "").replace(/\\/g, "/").toLowerCase();
  const isActive = (relPath: string) => {
    if (!folder) return false;
    return (
      joinFolderPath(folder.path, relPath).toLowerCase() === normalizedActive
    );
  };

  const toggleDir = (dirKey: string) => {
    setExpandedDirs((prev) => ({ ...prev, [dirKey]: !prev[dirKey] }));
  };

  // A different folder starts from a clean, fully collapsed tree.
  useEffect(() => {
    setExpandedDirs({});
  }, [folderPath]);

  // Reveal the active document by opening only its ancestor chain.
  useEffect(() => {
    if (!folderPath || !activePath) return;
    const root = folderPath.replace(/\\/g, "/").replace(/\/+$/, "");
    const active = activePath.replace(/\\/g, "/");
    if (!active.toLowerCase().startsWith(`${root.toLowerCase()}/`)) return;
    // Keep the real casing: relPath keys come from the scanned tree.
    const segments = active.slice(root.length + 1).split("/");
    segments.pop();
    if (segments.length === 0) return;
    let prefix = "";
    const ancestors: Record<string, boolean> = {};
    for (const segment of segments) {
      prefix = prefix ? `${prefix}/${segment}` : segment;
      ancestors[prefix] = true;
    }
    setExpandedDirs((prev) => ({ ...prev, ...ancestors }));
  }, [folderPath, activePath]);

  const startCreate = (parent: string, kind: "file" | "folder") => {
    setCreating({ parent, kind });
    setCreateValue("");
    if (parent) {
      setExpandedDirs((prev) => ({ ...prev, [parent]: true }));
    }
  };

  const cancelCreate = () => {
    setCreating(null);
    setCreateValue("");
  };

  const commitCreate = () => {
    const target = creating;
    const trimmed = createValue.trim();
    if (!target) return;
    cancelCreate();
    if (!trimmed) return;
    onCreateEntry(target.parent, trimmed, target.kind);
  };

  const renderCreateRow = (depth: number) => (
    <div
      className="tree-row-wrap tree-create-row"
      style={{ paddingLeft: `${22 + depth * 14}px` }}
    >
      <input
        type="text"
        className="tree-rename-input"
        value={createValue}
        autoFocus
        placeholder={
          creating?.kind === "folder" ? "新建文件夹…" : "新建文档…"
        }
        onChange={(e) =>
          setCreateValue(e.target.value.replace(/[\\/:*?"<>|]/g, ""))
        }
        onBlur={cancelCreate}
        onKeyDown={(e) => {
          // Enter that confirms an IME candidate must not submit the name.
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === "Enter") commitCreate();
          if (e.key === "Escape") cancelCreate();
        }}
      />
    </div>
  );

  const commitRename = (relPath: string) => {
    const trimmed = renameValue.trim();
    setRenamingPath(null);
    if (!trimmed) return;
    const oldName = baseNameOf(relPath);
    if (trimmed === oldName) return;
    onRenamePath(relPath, trimmed);
  };

  const renderNodes = (nodes: FileNode[], depth = 0) =>
    nodes.map((node) => {
      const isRenaming = renamingPath === node.relPath;

      if (node.isDir) {
        const isCollapsed = !expandedDirs[node.relPath] && !trimmedFilter;
        return (
          <div key={`d:${node.relPath}`} className="tree-branch">
            <div
              className="tree-row-wrap dir-row"
              style={{ paddingLeft: `${8 + depth * 14}px` }}
            >
              {isRenaming ? (
                <input
                  type="text"
                  className="tree-rename-input"
                  value={renameValue}
                  autoFocus
                  onChange={(e) => setRenameValue(e.target.value)}
                  onBlur={() => commitRename(node.relPath)}
                  onKeyDown={(e) => {
                    // Enter that confirms an IME candidate must not commit.
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === "Enter") commitRename(node.relPath);
                    if (e.key === "Escape") setRenamingPath(null);
                  }}
                />
              ) : (
                <>
                  <button
                    type="button"
                    className="tree-row dir"
                    onClick={() => toggleDir(node.relPath)}
                    title={node.relPath}
                  >
                    <span className="tree-chevron">
                      {isCollapsed ? (
                        <ChevronRight size={13} />
                      ) : (
                        <ChevronDown size={13} />
                      )}
                    </span>
                    <Folder size={14} className="icon-dir" />
                    <span className="tree-label">{node.name}</span>
                  </button>
                  <div className="tree-row-actions">
                    <button
                      type="button"
                      title="在此新建文档"
                      onClick={(e) => {
                        e.stopPropagation();
                        startCreate(node.relPath, "file");
                      }}
                    >
                      <FilePlus2 size={12} />
                    </button>
                    <button
                      type="button"
                      title="重命名文件夹"
                      onClick={(e) => {
                        e.stopPropagation();
                        setRenamingPath(node.relPath);
                        setRenameValue(node.name);
                      }}
                    >
                      <Pencil size={12} />
                    </button>
                    <button
                      type="button"
                      title="移入系统回收站"
                      onClick={(e) => {
                        e.stopPropagation();
                        onTrashPath(node.relPath);
                      }}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </>
              )}
            </div>
            {!isCollapsed &&
              ((node.children && node.children.length > 0) ||
                creating?.parent === node.relPath) && (
                <div
                  className="tree-children"
                  style={
                    { "--guide-left": `${17 + depth * 14}px` } as CSSProperties
                  }
                >
                  {creating?.parent === node.relPath &&
                    renderCreateRow(depth + 1)}
                  {node.children && renderNodes(node.children, depth + 1)}
                </div>
              )}
          </div>
        );
      }

      const active = isActive(node.relPath);
      return (
        <div
          key={`f:${node.relPath}`}
          className={`tree-row-wrap file-row ${active ? "active" : ""}`}
          style={{ paddingLeft: `${22 + depth * 14}px` }}
        >
          {isRenaming ? (
            <input
              type="text"
              className="tree-rename-input"
              value={renameValue}
              autoFocus
              onChange={(e) => setRenameValue(e.target.value)}
              onBlur={() => commitRename(node.relPath)}
              onKeyDown={(e) => {
                // Enter that confirms an IME candidate must not commit.
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Enter") commitRename(node.relPath);
                if (e.key === "Escape") setRenamingPath(null);
              }}
            />
          ) : (
            <>
              <button
                type="button"
                className={`tree-row file ${active ? "active" : ""}`}
                onClick={(e) => {
                  if (!isRenaming) {
                    onSelectFile(node.relPath, e.ctrlKey || e.metaKey);
                  }
                }}
                title={`${node.relPath}（Ctrl+点击在右侧分屏打开）`}
              >
                <FileBadge ext={node.fileType} />
                <span className="tree-label">{node.name}</span>
              </button>
              <div className="tree-row-actions">
                <button
                  type="button"
                  title="重命名"
                  onClick={(e) => {
                    e.stopPropagation();
                    setRenamingPath(node.relPath);
                    setRenameValue(node.name);
                  }}
                >
                  <Pencil size={12} />
                </button>
                <button
                  type="button"
                  title="移入系统回收站"
                  onClick={(e) => {
                    e.stopPropagation();
                    onTrashPath(node.relPath);
                  }}
                >
                  <Trash2 size={12} />
                </button>
              </div>
            </>
          )}
        </div>
      );
    });

  return (
    <aside
      className="sidebar"
      style={width ? { width, minWidth: width, flex: "0 0 auto" } : undefined}
    >
      <div className="sidebar-head">
        <span className="sidebar-head-title" title={folder?.path ?? "未打开文件夹"}>
          {folder ? <FolderOpen size={14} /> : <Folder size={14} />}
          <span className="sidebar-head-name">
            {folder ? folder.name : "最近打开"}
          </span>
        </span>
        <span className="sidebar-head-actions">
          {folder && (
            <>
              <button
                type="button"
                className="icon-btn subtle"
                title="在此文件夹新建文档"
                onClick={() => startCreate("", "file")}
              >
                <FilePlus size={14} />
              </button>
              <button
                type="button"
                className="icon-btn subtle"
                title="新建文件夹"
                onClick={() => startCreate("", "folder")}
              >
                <FolderPlus size={14} />
              </button>
            </>
          )}
          <button
            type="button"
            className="icon-btn subtle"
            title="打开文件 (Ctrl+O)"
            onClick={onOpenFile}
          >
            <FilePlus2 size={14} />
          </button>
          <button
            type="button"
            className="icon-btn subtle"
            title="打开文件夹 (Ctrl+Shift+O)"
            onClick={onOpenFolder}
          >
            <FolderOpen size={14} />
          </button>
          {folder && (
            <button
              type="button"
              className="icon-btn subtle"
              title="刷新文件列表"
              onClick={onRefreshFolder}
            >
              <RefreshCw size={14} />
            </button>
          )}
          {folder && (
            <button
              type="button"
              className="icon-btn subtle"
              title="关闭文件夹（不删除本地文件）"
              onClick={onCloseFolder}
            >
              <X size={14} />
            </button>
          )}
        </span>
      </div>

      {folder && (
        <div className="sidebar-tools">
          <div className="search-input-wrap">
            <Search size={13} />
            <input
              type="text"
              placeholder="筛选文件..."
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
            {filter && (
              <button
                type="button"
                className="search-clear-btn"
                onClick={() => setFilter("")}
                aria-label="清空筛选"
              >
                <X size={12} />
              </button>
            )}
          </div>
        </div>
      )}

      <div className="tree-scroll">
        {folder ? (
          loading && tree.length === 0 ? (
            <div className="tree-empty">
              <p>正在读取文件夹...</p>
            </div>
          ) : (
            <>
              {creating?.parent === "" && renderCreateRow(0)}
              {visibleTree.length > 0 ? (
                renderNodes(visibleTree)
              ) : (
                <div className="tree-empty">
                  <p>
                    {trimmedFilter ? "没有匹配的文件" : "此文件夹为空"}
                  </p>
                </div>
              )}
            </>
          )
        ) : recentFiles.length > 0 ? (
          <div className="recent-list">
            {recentFiles.map((item) => (
              <div
                key={item.path}
                className={`recent-row ${
                  item.path.toLowerCase() === normalizedActive &&
                  activePath !== null
                    ? "active"
                    : ""
                }`}
              >
                <button
                  type="button"
                  className="recent-main"
                  onClick={(e) => onOpenRecent(item.path, e.ctrlKey || e.metaKey)}
                  title={`${item.path}（Ctrl+点击在右侧分屏打开）`}
                >
                  <span className="recent-icon">
                    <FileBadge ext={extensionOf(item.fileName)} />
                  </span>
                  <span className="recent-text">
                    <span className="recent-name">{item.fileName}</span>
                    <span className="recent-path">{compactPath(item.path)}</span>
                  </span>
                </button>
                <button
                  type="button"
                  className="recent-remove"
                  title="从最近列表移除（不删除文件）"
                  onClick={(e) => {
                    e.stopPropagation();
                    onRemoveRecent(item.path);
                  }}
                >
                  <X size={12} />
                </button>
              </div>
            ))}
          </div>
        ) : (
          <div className="tree-empty tree-empty-start">
            <Clock size={22} className="tree-empty-icon" />
            <p>还没有最近打开的文件</p>
            <p className="tree-empty-sub">
              打开任意 .md 文档即可在这里预览与编辑
            </p>
            <div className="sidebar-empty-actions">
              <button type="button" onClick={onOpenFile}>
                打开文件…
              </button>
              <button type="button" onClick={onOpenFolder}>
                打开文件夹…
              </button>
            </div>
          </div>
        )}
      </div>
    </aside>
  );
}