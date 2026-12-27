import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import { labelWithShortcut } from "../app/keybindingHints";
import {
  ChevronDown,
  ChevronRight,
  Clock,
  Clock3,
  File,
  FileCode2,
  FilePlus,
  FilePlus2,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  Image as ImageIcon,
  ImageOff,
  ArrowDownAZ,
  Check,
  Link2,
  ListOrdered,
  MessageSquare,
  Pencil,
  Pin,
  PinOff,
  RefreshCw,
  Search,
  Trash2,
  Unlink,
  X,
} from "lucide-react";
import { baseNameOf, extensionOf } from "../core/fileKind";
import {
  getFolderOverride,
  getManualOrder,
  manualOrderEqual,
  moveManualOrderName,
  normalizeSortPrefs,
  normalizeTreePath,
  reconcileManualOrder,
  resolveFolderSortOrigin,
  resolvePinnedEntries,
  sortTreeWithPrefs,
  type FolderSortOverride,
  type SidebarSortMode,
  type SidebarSortPrefs,
} from "../core/fileTreeSort";
import { compactPath, joinFolderPath, parentDirOf } from "../core/paths";
import { normalizeImportPath } from "../core/importWizard";
import {
  DRAG_IMPORT_COPY,
  type DragImportJobState,
  type ExternalDropTarget,
} from "../core/dragImport";
import {
  decideFileRowClick,
  fileLinkBadge,
  fileLinkState,
  fileRowTitle,
} from "../core/symlinkPresentation";
import { pushToast } from "../core/toastStore";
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
  openFileShortcut?: string | null;
  openFolderShortcut?: string | null;
  onCloseFolder: () => void;
  /** Re-scan the open folder so external additions/removals show up. */
  onRefreshFolder: () => void;
  /** `split` is true on Ctrl/Cmd+click: open the file in the right pane. */
  onSelectFile: (relPath: string, split?: boolean) => void;
  onOpenRecent: (path: string, split?: boolean) => void;
  onRemoveRecent: (path: string) => void;
  onRenamePath: (relPath: string, newName: string) => void;
  onTrashPath: (relPath: string, isDir?: boolean) => void;
  /** Create a document/folder inside `parentRelPath` ("" = folder root). */
  onCreateEntry: (
    parentRelPath: string,
    name: string,
    kind: "file" | "folder",
  ) => void;
  /** Absolute paths pinned from the sidebar (persisted in AppData). */
  pinnedPaths: string[];
  /** Global sort mode, per-folder overrides and manual orders (AppData only). */
  sortPrefs: SidebarSortPrefs;
  onSetGlobalSortMode: (mode: SidebarSortMode) => void;
  onSetFolderSortOverride: (
    folderPath: string,
    mode: FolderSortOverride | null,
  ) => void;
  onSetManualSortOrder: (parentPath: string, names: string[]) => void;
  onTogglePinned: (absolutePath: string, pinned: boolean) => void;
  /** Drag a file onto a sub-folder (dest "" = folder root); App moves it. */
  onMovePath: (relPath: string, destRelDir: string) => void;
  /** Open the "clean unused images" confirmation flow for the open folder. */
  onCleanupUnusedAssets: () => void;
  /** Open the aggregated comments dialog for a folder (absolute path). */
  onShowFolderComments?: (folderPath: string) => void;
  /** External OS drag target (render-only highlight classes, #48). */
  externalDropTarget?: ExternalDropTarget | null;
  /** External OS drag is hovering the window (hides row actions). */
  externalDropActive?: boolean;
  /** Running sidebar drop-import job; renders the temporary progress strip. */
  dragImportJob?: DragImportJobState | null;
  onCancelDragImport?: () => void;
  /** Auto-expand a collapsed target directory after a drop import finishes. */
  expandDirRequest?: {
    folderPath: string;
    relPath: string;
    seq: number;
  } | null;
}

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "svg"]);

const SORT_MODE_LABEL: Record<SidebarSortMode, string> = {
  name: "名称 A→Z",
  modified: "最近修改",
  manual: "手动排序",
};

const SORT_MODE_SHORT_LABEL: Record<SidebarSortMode, string> = {
  name: "名称",
  modified: "最近修改",
  manual: "手动",
};

function SortModeIcon({ mode, size = 14 }: { mode: SidebarSortMode; size?: number }) {
  if (mode === "modified") return <Clock3 size={size} />;
  if (mode === "manual") return <ListOrdered size={size} />;
  return <ArrowDownAZ size={size} />;
}

function findDirChildren(nodes: FileNode[], relDir: string): FileNode[] | null {
  if (!relDir) return nodes;
  for (const node of nodes) {
    if (node.relPath === relDir && node.isDir) return node.children ?? [];
    if (node.isDir && node.children) {
      if (relDir === node.relPath) return node.children;
      if (relDir.startsWith(`${node.relPath}/`)) {
        const found = findDirChildren(node.children, relDir);
        if (found) return found;
      }
    }
  }
  return null;
}

function findNodeByRelPath(nodes: FileNode[], relPath: string): FileNode | null {
  for (const node of nodes) {
    if (node.relPath === relPath) return node;
    if (
      node.isDir &&
      node.children &&
      relPath.startsWith(`${node.relPath}/`)
    ) {
      const found = findNodeByRelPath(node.children, relPath);
      if (found) return found;
    }
  }
  return null;
}

interface SortMenuState {
  kind: "global" | "folder";
  relPath?: string;
  anchor: { left: number; right: number; top: number; bottom: number };
  trigger: HTMLButtonElement;
}

interface GapDropState {
  relPath: string;
  position: "before" | "after";
}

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

/** Quiet symlink / broken-link marker beside the file name (#68). */
function FileLinkBadge({ node }: { node: FileNode }) {
  const badge = fileLinkBadge(node);
  if (!badge) return null;
  return (
    <span
      className={`tree-link-badge ${badge.state}`}
      role="img"
      aria-label={badge.label}
      title={badge.label}
    >
      {badge.state === "broken" ? <Unlink size={11} /> : <Link2 size={11} />}
    </span>
  );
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

function SidebarComponent({
  folder,
  tree,
  recentFiles,
  activePath,
  loading,
  width,
  onOpenFile,
  onOpenFolder,
  openFileShortcut = null,
  openFolderShortcut = null,
  onCloseFolder,
  onRefreshFolder,
  onSelectFile,
  onOpenRecent,
  onRemoveRecent,
  onRenamePath,
  onTrashPath,
  onCreateEntry,
  pinnedPaths,
  sortPrefs,
  onSetGlobalSortMode,
  onSetFolderSortOverride,
  onSetManualSortOrder,
  onTogglePinned,
  onMovePath,
  onCleanupUnusedAssets,
  onShowFolderComments,
  externalDropTarget = null,
  externalDropActive = false,
  dragImportJob = null,
  onCancelDragImport,
  expandDirRequest = null,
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
  /** Relative path of the file/folder currently being dragged. */
  const [dragRelPath, setDragRelPath] = useState<string | null>(null);
  /** Row kind of the dragged path; folders may only reorder at same-level gaps. */
  const [dragKind, setDragKind] = useState<"dir" | "file" | null>(null);
  /** Relative path of the folder under the drag (" " for root); null = none. */
  const [dropDirRel, setDropDirRel] = useState<string | null>(null);
  /** Insertion line for manual reorder (upper/lower half of a row). */
  const [dropGap, setDropGap] = useState<GapDropState | null>(null);
  const [sortMenu, setSortMenu] = useState<SortMenuState | null>(null);
  const sortMenuRef = useRef<HTMLDivElement>(null);
  const dragEndedAtRef = useRef(0);
  const handledExpandSeqRef = useRef<number | null>(null);

  const trimmedFilter = filter.trim();
  const folderPath = folder?.path ?? null;

  const normalizedPrefs = useMemo(() => normalizeSortPrefs(sortPrefs), [sortPrefs]);
  const globalSortMode = normalizedPrefs.globalMode;

  const visibleTree = useMemo(
    () => filterTree(tree, trimmedFilter),
    [tree, trimmedFilter],
  );
  const sortedTree = useMemo(
    () =>
      folderPath
        ? sortTreeWithPrefs(visibleTree, folderPath, normalizedPrefs)
        : visibleTree,
    [visibleTree, folderPath, normalizedPrefs],
  );

  useEffect(() => {
    if (!expandDirRequest || expandDirRequest.seq === handledExpandSeqRef.current) {
      return;
    }
    const sameFolder =
      !!folderPath &&
      !!expandDirRequest.folderPath &&
      normalizeImportPath(folderPath) ===
        normalizeImportPath(expandDirRequest.folderPath);
    if (!sameFolder) {
      handledExpandSeqRef.current = expandDirRequest.seq;
      return;
    }
    const relPath = expandDirRequest.relPath.replace(/\\/g, "/");
    if (!relPath) {
      handledExpandSeqRef.current = expandDirRequest.seq;
      return;
    }
    // Wait for the refreshed tree if it has not rendered yet.
    const target = findNodeByRelPath(tree, relPath);
    if (!target || !target.isDir) return;
    handledExpandSeqRef.current = expandDirRequest.seq;
    // Do not expand when the active filter hides the target directory.
    const visibleTarget = findNodeByRelPath(visibleTree, relPath);
    if (!visibleTarget || !visibleTarget.isDir) return;
    setExpandedDirs((prev) => {
      const next = { ...prev };
      let current = relPath;
      while (current) {
        next[current] = true;
        const parent = parentDirOf(current);
        if (!parent || parent === current) break;
        current = parent;
      }
      return next;
    });
  }, [expandDirRequest, folderPath, tree, visibleTree]);

  const normalizedActive = (activePath ?? "").replace(/\\/g, "/").toLowerCase();
  const isActive = (relPath: string) => {
    if (!folder) return false;
    return (
      joinFolderPath(folder.path, relPath).toLowerCase() === normalizedActive
    );
  };

  const absoluteOf = (relPath: string) => {
    if (!folder) return "";
    const base = folder.path.replace(/[\\/]+$/, "");
    if (!relPath) return base;
    return `${base}/${relPath}`;
  };

  const pinnedKeySet = useMemo(
    () => new Set(pinnedPaths.map(normalizeTreePath)),
    [pinnedPaths],
  );
  const isPinned = (relPath: string) => {
    if (!folder) return false;
    return pinnedKeySet.has(
      normalizeTreePath(`${folder.path.replace(/[\\/]+$/, "")}/${relPath}`),
    );
  };
  const pinnedEntries = useMemo(() => {
    if (!folder) return [];
    const resolved = resolvePinnedEntries(tree, folder.path, pinnedPaths);
    if (!trimmedFilter) return resolved;
    const q = trimmedFilter.toLowerCase();
    return resolved.filter((entry) =>
      entry.node.name.toLowerCase().includes(q),
    );
  }, [folder, tree, pinnedPaths, trimmedFilter]);

  const dragSourceNode = dragRelPath
    ? findNodeByRelPath(tree, dragRelPath)
    : null;
  const dragSourceIsDirectory =
    dragKind === "dir" || dragSourceNode?.isDir === true;

  const clearDragState = () => {
    dragEndedAtRef.current = Date.now();
    setDragRelPath(null);
    setDragKind(null);
    setDropDirRel(null);
    setDropGap(null);
  };

  const finishDropOn = (destRelDir: string) => {
    const source = dragRelPath;
    const isDirectory =
      dragKind === "dir" ||
      (source ? findNodeByRelPath(tree, source)?.isDir === true : false);
    clearDragState();
    if (!source || isDirectory) return;
    if (parentDirOf(source) === destRelDir) return;
    onMovePath(source, destRelDir);
  };

  const folderSortInfo = (relDir: string) => {
    const abs = absoluteOf(relDir);
    return {
      absolutePath: abs,
      ...resolveFolderSortOrigin(
        abs,
        normalizedPrefs.globalMode,
        normalizedPrefs.folderOverrides,
      ),
    };
  };

  const openSortMenu = (
    kind: "global" | "folder",
    relPath: string | undefined,
    trigger: HTMLButtonElement,
  ) => {
    const rect = trigger.getBoundingClientRect();
    setSortMenu({
      kind,
      relPath,
      trigger,
      anchor: {
        left: rect.left,
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom,
      },
    });
  };

  const closeSortMenu = (returnFocus = true) => {
    const trigger = sortMenu?.trigger;
    setSortMenu(null);
    if (returnFocus) {
      trigger?.focus();
    }
  };

  const selectSortMenuItem = (
    mode: SidebarSortMode | null,
    isGlobal: boolean,
    relPath?: string,
  ) => {
    const trigger = sortMenu?.trigger;
    setSortMenu(null);
    trigger?.focus();
    if (isGlobal) {
      if (mode && mode !== normalizedPrefs.globalMode) {
        onSetGlobalSortMode(mode);
      }
      return;
    }
    if (relPath === undefined) return;
    const abs = absoluteOf(relPath);
    if (mode === null) {
      if (getFolderOverride(normalizedPrefs, abs) !== undefined) {
        onSetFolderSortOverride(abs, null);
      }
      return;
    }
    if (mode === "manual") {
      // Manual at folder level means "follow global manual": clear the override.
      // A folder inheriting an ancestor override cannot hand itself back to
      // manual until that ancestor is changed first.
      const origin = resolveFolderSortOrigin(
        abs,
        normalizedPrefs.globalMode,
        normalizedPrefs.folderOverrides,
      );
      if (
        normalizedPrefs.globalMode === "manual" &&
        !origin.inherited &&
        origin.ownOverride !== undefined
      ) {
        onSetFolderSortOverride(abs, null);
      }
      return;
    }
    if (getFolderOverride(normalizedPrefs, abs) !== mode) {
      onSetFolderSortOverride(abs, mode);
    }
  };

  const handleSortMenuKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeSortMenu(true);
      return;
    }
    if (
      e.key !== "ArrowDown" &&
      e.key !== "ArrowUp" &&
      e.key !== "Home" &&
      e.key !== "End"
    ) {
      return;
    }
    e.preventDefault();
    const buttons = Array.from(
      sortMenuRef.current?.querySelectorAll<HTMLButtonElement>(
        'button[role="menuitemradio"]:not(:disabled)',
      ) ?? [],
    );
    if (buttons.length === 0) return;
    const currentIndex = buttons.indexOf(
      document.activeElement as HTMLButtonElement,
    );
    let nextIndex = currentIndex;
    if (e.key === "Home") nextIndex = 0;
    else if (e.key === "End") nextIndex = buttons.length - 1;
    else if (e.key === "ArrowDown") nextIndex = (currentIndex + 1) % buttons.length;
    else nextIndex = (currentIndex - 1 + buttons.length) % buttons.length;
    buttons[nextIndex]?.focus();
  };

  useEffect(() => {
    if (!sortMenu) return;
    const menu = sortMenuRef.current;
    if (!menu) return;
    const buttons = Array.from(
      menu.querySelectorAll<HTMLButtonElement>(
        'button[role="menuitemradio"]:not(:disabled)',
      ),
    );
    const checked = buttons.find(
      (button) => button.getAttribute("aria-checked") === "true",
    );
    (checked ?? buttons[0])?.focus();
  }, [sortMenu]);

  useEffect(() => {
    if (!sortMenu) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (
        target &&
        (sortMenuRef.current?.contains(target) ||
          sortMenu.trigger.contains(target))
      ) {
        return;
      }
      setSortMenu(null);
    };
    const closeForViewport = () => setSortMenu(null);
    document.addEventListener("mousedown", handlePointerDown, true);
    window.addEventListener("resize", closeForViewport);
    window.addEventListener("scroll", closeForViewport, true);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown, true);
      window.removeEventListener("resize", closeForViewport);
      window.removeEventListener("scroll", closeForViewport, true);
    };
  }, [sortMenu]);

  const startRowDrag = (
    e: React.DragEvent<HTMLDivElement>,
    relPath: string,
    kind: "dir" | "file",
  ) => {
    setDragRelPath(relPath);
    setDragKind(kind);
    setDropDirRel(null);
    setDropGap(null);
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", relPath);
  };

  /** Upper/lower quarter of a folder row (or half of a file row) is a gap. */
  const gapPositionFor = (
    e: React.DragEvent<HTMLDivElement>,
    node: FileNode,
  ): "before" | "after" | null => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.height <= 0) return null;
    const ratio = (e.clientY - rect.top) / rect.height;
    if (node.isDir) {
      if (ratio <= 0.25) return "before";
      if (ratio >= 0.75) return "after";
      return null;
    }
    return ratio < 0.5 ? "before" : "after";
  };

  const handleGapDrop = (
    targetNode: FileNode,
    position: "before" | "after",
    sourceFallback?: string,
  ) => {
    const source = dragRelPath ?? sourceFallback ?? null;
    clearDragState();
    if (!source) return;
    if (source === targetNode.relPath) return;
    const sourceParent = parentDirOf(source);
    const targetParent = parentDirOf(targetNode.relPath);
    if (sourceParent !== targetParent) {
      pushToast({
        message: "手动排序仅支持同一层级的文件夹或文件，跨文件夹请拖到文件夹上移动",
        type: "warning",
      });
      return;
    }
    if (trimmedFilter) {
      pushToast({
        message: "筛选状态下不能拖拽排序，请先清空筛选",
        type: "warning",
      });
      return;
    }
    const info = folderSortInfo(sourceParent);
    if (info.effective !== "manual") {
      pushToast({
        message: `当前目录使用「${SORT_MODE_LABEL[info.effective]}」自动排序，切换到手动排序后才能调整顺序`,
        type: "warning",
      });
      return;
    }
    const children = findDirChildren(tree, sourceParent);
    if (!children) return;
    const sourceNode = children.find(
      (node) => node.name.toLowerCase() === baseNameOf(source).toLowerCase(),
    );
    if (!sourceNode || sourceNode.isDir !== targetNode.isDir) {
      pushToast({
        message: "文件夹与文件分组排序，不能混合插入",
        type: "warning",
      });
      return;
    }
    const stored = getManualOrder(normalizedPrefs, info.absolutePath);
    const current = reconcileManualOrder(children, stored);
    const next = moveManualOrderName(
      children,
      stored,
      sourceNode.name,
      targetNode.name,
      position,
    );
    if (!next || manualOrderEqual(next, current)) return;
    onSetManualSortOrder(info.absolutePath, next);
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
        const sortInfo = folderSortInfo(node.relPath);
        const sortAria = sortInfo.ownOverride
          ? `排序：${SORT_MODE_SHORT_LABEL[sortInfo.effective]}（独立）`
          : sortInfo.inherited
            ? `排序：${SORT_MODE_SHORT_LABEL[sortInfo.inherited.mode]}（跟随上级 ${baseNameOf(sortInfo.inherited.fromPath)}）`
            : `排序：${SORT_MODE_SHORT_LABEL[sortInfo.effective]}（跟随全局）`;
        const gapClass =
          dropGap?.relPath === node.relPath ? ` drop-${dropGap.position}` : "";
        const menuAnchor =
          sortMenu?.kind === "folder" && sortMenu.relPath === node.relPath
            ? " sort-menu-anchor"
            : "";
        const externalInto =
          externalDropTarget?.kind === "dir" &&
          externalDropTarget.relPath === node.relPath
            ? " external-drop-into"
            : "";
        const externalGap =
          externalDropTarget?.kind === "gap" &&
          externalDropTarget.relPath === node.relPath
            ? ` external-drop-${externalDropTarget.position}`
            : "";
        return (
          <div key={`d:${node.relPath}`} className="tree-branch">
            <div
              className={`tree-row-wrap dir-row${
                dropDirRel === node.relPath ? " drag-over" : ""
              }${dragRelPath === node.relPath ? " dragging" : ""}${gapClass}${menuAnchor}${externalInto}${externalGap}`}
              data-rel-path={node.relPath}
              data-row-kind="dir"
              style={{ paddingLeft: `${8 + depth * 14}px` }}
              draggable={!isRenaming}
              onDragStart={(e) => {
                if (isRenaming) return;
                startRowDrag(e, node.relPath, "dir");
              }}
              onDragEnd={clearDragState}
              onDragOver={(e) => {
                if (!dragRelPath) return;
                const position = gapPositionFor(e, node);
                if (dragSourceIsDirectory) {
                  if (!position || dragRelPath === node.relPath) {
                    setDropGap((prev) => (prev ? null : prev));
                    if (dropDirRel === node.relPath) setDropDirRel(null);
                    return;
                  }
                  e.preventDefault();
                  e.stopPropagation();
                  e.dataTransfer.dropEffect = "move";
                  if (dropDirRel !== null) setDropDirRel(null);
                  setDropGap((prev) =>
                    prev?.relPath === node.relPath &&
                    prev.position === position
                      ? prev
                      : { relPath: node.relPath, position },
                  );
                  return;
                }
                if (position) {
                  if (dragRelPath === node.relPath) return;
                  e.preventDefault();
                  e.stopPropagation();
                  e.dataTransfer.dropEffect = "move";
                  if (dropDirRel !== null) setDropDirRel(null);
                  setDropGap((prev) =>
                    prev?.relPath === node.relPath &&
                    prev.position === position
                      ? prev
                      : { relPath: node.relPath, position },
                  );
                  return;
                }
                setDropGap((prev) => (prev ? null : prev));
                if (parentDirOf(dragRelPath) === node.relPath) return;
                e.preventDefault();
                e.stopPropagation();
                e.dataTransfer.dropEffect = "move";
                if (dropDirRel !== node.relPath) setDropDirRel(node.relPath);
              }}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                  setDropDirRel((prev) =>
                    prev === node.relPath ? null : prev,
                  );
                  setDropGap((prev) =>
                    prev?.relPath === node.relPath ? null : prev,
                  );
                }
              }}
              onDrop={(e) => {
                if (!dragRelPath) return;
                const position = gapPositionFor(e, node);
                if (dragSourceIsDirectory && !position) {
                  // Folder sources never move into a folder body: no
                  // preventDefault, highlight or move; finishDropOn clears the
                  // drag and returns without invoking onMovePath.
                  finishDropOn(node.relPath);
                  return;
                }
                e.preventDefault();
                e.stopPropagation();
                if (position) {
                  handleGapDrop(node, position, dragRelPath);
                } else {
                  finishDropOn(node.relPath);
                }
              }}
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
                      title="查看此文件夹的评论"
                      aria-label={`查看「${node.name}」的评论`}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (folder) {
                          onShowFolderComments?.(
                            joinFolderPath(folder.path, node.relPath),
                          );
                        }
                      }}
                    >
                      <MessageSquare size={12} />
                    </button>
                    <button
                      type="button"
                      className={`folder-sort-action${
                        sortInfo.ownOverride ? " is-override" : ""
                      }`}
                      title={`${sortAria}；点击设置文件夹排序`}
                      aria-label={sortAria}
                      aria-haspopup="menu"
                      aria-expanded={
                        sortMenu?.kind === "folder" &&
                        sortMenu.relPath === node.relPath
                      }
                      onKeyDown={(e) => {
                        if (e.key === "ArrowDown") {
                          e.preventDefault();
                          e.stopPropagation();
                          openSortMenu("folder", node.relPath, e.currentTarget);
                        } else if (
                          e.key === "Escape" &&
                          sortMenu?.kind === "folder" &&
                          sortMenu.relPath === node.relPath
                        ) {
                          closeSortMenu(true);
                        }
                      }}
                      onClick={(e) => {
                        e.stopPropagation();
                        openSortMenu("folder", node.relPath, e.currentTarget);
                      }}
                    >
                      <SortModeIcon mode={sortInfo.effective} size={12} />
                      {sortInfo.ownOverride && (
                        <span className="folder-sort-override-dot" aria-hidden="true" />
                      )}
                    </button>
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
                      title="移入回收站"
                      onClick={(e) => {
                        e.stopPropagation();
                        onTrashPath(node.relPath, true);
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
      const linkState = fileLinkState(node);
      const externalGap =
        externalDropTarget?.kind === "gap" &&
        externalDropTarget.relPath === node.relPath
          ? ` external-drop-${externalDropTarget.position}`
          : "";
      return (
        <div
          key={`f:${node.relPath}`}
          className={`tree-row-wrap file-row ${active ? "active" : ""}${
            isPinned(node.relPath) ? " is-pinned" : ""
          }${linkState === "symlink" ? " is-symlink" : ""}${
            linkState === "broken" ? " is-broken-link" : ""
          }${dragRelPath === node.relPath ? " dragging" : ""}${
            dropGap?.relPath === node.relPath
              ? ` drop-${dropGap.position}`
              : ""
          }${externalGap}`}
          data-rel-path={node.relPath}
          data-row-kind="file"
          style={{ paddingLeft: `${22 + depth * 14}px` }}
          draggable={!isRenaming}
          onDragStart={(e) => {
            if (isRenaming) return;
            startRowDrag(e, node.relPath, "file");
          }}
          onDragEnd={clearDragState}
          onDragOver={(e) => {
            if (!dragRelPath || dragRelPath === node.relPath) return;
            const position = gapPositionFor(e, node) ?? "after";
            e.preventDefault();
            e.stopPropagation();
            e.dataTransfer.dropEffect = "move";
            if (dropDirRel !== null) setDropDirRel(null);
            setDropGap((prev) =>
              prev?.relPath === node.relPath && prev.position === position
                ? prev
                : { relPath: node.relPath, position },
            );
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              setDropGap((prev) =>
                prev?.relPath === node.relPath ? null : prev,
              );
            }
          }}
          onDrop={(e) => {
            if (!dragRelPath) return;
            e.preventDefault();
            e.stopPropagation();
            const position = gapPositionFor(e, node) ?? "after";
            handleGapDrop(node, position, dragRelPath);
          }}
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
                  if (Date.now() - dragEndedAtRef.current < 250) return;
                  if (isRenaming) return;
                  const decision = decideFileRowClick(node, {
                    split: e.ctrlKey || e.metaKey,
                  });
                  if (decision.kind === "blocked") {
                    pushToast({ message: decision.message, type: "warning" });
                    return;
                  }
                  onSelectFile(node.relPath, decision.split);
                }}
                title={fileRowTitle(node)}
              >
                <FileBadge ext={node.fileType} />
                <span className="tree-label">{node.name}</span>
                <FileLinkBadge node={node} />
              </button>
              <div className="tree-row-actions">
                <button
                  type="button"
                  title={isPinned(node.relPath) ? "取消置顶" : "置顶文档"}
                  onClick={(e) => {
                    e.stopPropagation();
                    onTogglePinned(
                      absoluteOf(node.relPath),
                      !isPinned(node.relPath),
                    );
                  }}
                >
                  {isPinned(node.relPath) ? (
                    <PinOff size={12} />
                  ) : (
                    <Pin size={12} />
                  )}
                </button>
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
                  title="移入回收站"
                  onClick={(e) => {
                    e.stopPropagation();
                    onTrashPath(node.relPath, false);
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
      className={`sidebar${externalDropActive ? " external-drop-active" : ""}${
        externalDropTarget?.kind === "root" ? " external-drop-root" : ""
      }${dragRelPath !== null ? " internal-drag-active" : ""}`}
      data-internal-drag={dragRelPath !== null ? "true" : undefined}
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
            title={labelWithShortcut("打开文件", openFileShortcut)}
            onClick={onOpenFile}
          >
            <FilePlus2 size={14} />
          </button>
          <button
            type="button"
            className="icon-btn subtle"
            title={labelWithShortcut("打开文件夹", openFolderShortcut)}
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
          <button
            type="button"
            className="sidebar-tool-btn sidebar-sort-btn"
            title={`全局排序：${SORT_MODE_LABEL[globalSortMode]}；点击更换`}
            aria-label={`排序：${SORT_MODE_LABEL[globalSortMode]}（全局），点击打开排序菜单`}
            aria-haspopup="menu"
            aria-expanded={sortMenu?.kind === "global"}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                openSortMenu("global", undefined, e.currentTarget);
              } else if (e.key === "Escape" && sortMenu?.kind === "global") {
                closeSortMenu(true);
              }
            }}
            onClick={(e) => {
              if (sortMenu?.kind === "global") {
                setSortMenu(null);
              } else {
                openSortMenu("global", undefined, e.currentTarget);
              }
            }}
          >
            <SortModeIcon mode={globalSortMode} size={14} />
            <span>{SORT_MODE_SHORT_LABEL[globalSortMode]}</span>
          </button>
          <button
            type="button"
            className="sidebar-tool-btn"
            title="清理未使用图片（移入系统回收站）"
            aria-label="清理未使用图片"
            onClick={onCleanupUnusedAssets}
          >
            <ImageOff size={14} />
          </button>
        </div>
      )}

      <div className="tree-scroll">
        {dragImportJob && (
          <div
            className="drag-import-strip"
            title={dragImportJob.currentRelPath ?? undefined}
          >
            <span
              className="drag-import-track"
              role="progressbar"
              aria-label={DRAG_IMPORT_COPY.progress.ariaLabel}
              aria-valuemin={dragImportJob.phase === "copying" ? 0 : undefined}
              aria-valuemax={
                dragImportJob.phase === "copying" ? dragImportJob.total : undefined
              }
              aria-valuenow={
                dragImportJob.phase === "copying"
                  ? dragImportJob.processed
                  : undefined
              }
              aria-valuetext={
                dragImportJob.phase === "scanning"
                  ? DRAG_IMPORT_COPY.progress.scanning
                  : undefined
              }
            >
              {dragImportJob.phase === "scanning" ? (
                <span className="spinner drag-import-spinner" aria-hidden="true" />
              ) : (
                <span className="drag-import-bar" aria-hidden="true">
                  <span
                    style={{
                      width: `${
                        dragImportJob.total > 0
                          ? Math.min(
                              100,
                              Math.max(
                                0,
                                (dragImportJob.processed / dragImportJob.total) * 100,
                              ),
                            )
                          : 0
                      }%`,
                    }}
                  />
                </span>
              )}
              <span className="drag-import-text">
                {dragImportJob.phase === "scanning"
                  ? DRAG_IMPORT_COPY.progress.scanning
                  : `${DRAG_IMPORT_COPY.progress.copying(dragImportJob.destName)} ${DRAG_IMPORT_COPY.progress.counter(
                      dragImportJob.processed,
                      dragImportJob.total,
                    )}`}
              </span>
            </span>
            <button
              type="button"
              className="drag-import-cancel"
              disabled={dragImportJob.cancelRequested}
              onClick={() => onCancelDragImport?.()}
            >
              {dragImportJob.cancelRequested
                ? DRAG_IMPORT_COPY.progress.cancelling
                : DRAG_IMPORT_COPY.progress.cancel}
            </button>
          </div>
        )}
        {folder ? (
          loading && tree.length === 0 ? (
            <div className="tree-empty">
              <p>正在读取文件夹...</p>
            </div>
          ) : (
            <>
              {creating?.parent === "" && renderCreateRow(0)}
              {dragRelPath &&
                !dragSourceIsDirectory &&
                parentDirOf(dragRelPath) !== "" && (
                <div
                  className={`tree-root-drop${
                    dropDirRel === "" ? " drag-over" : ""
                  }`}
                  onDragOver={(e) => {
                    if (!dragRelPath || dragSourceIsDirectory) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = "move";
                    setDropGap((prev) => (prev ? null : prev));
                    if (dropDirRel !== "") setDropDirRel("");
                  }}
                  onDragLeave={(e) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                      setDropDirRel((prev) => (prev === "" ? null : prev));
                    }
                  }}
                  onDrop={(e) => {
                    if (!dragRelPath || dragSourceIsDirectory) return;
                    e.preventDefault();
                    finishDropOn("");
                  }}
                >
                  拖到此处移到文件夹根目录
                </div>
              )}
              {pinnedEntries.length > 0 && (
                <div className="tree-pinned-section">
                  <div className="tree-pinned-heading">
                    <Pin size={11} />
                    <span>置顶</span>
                  </div>
                  {pinnedEntries.map(({ node, absolutePath }) => {
                    const active = isActive(node.relPath);
                    const linkState = fileLinkState(node);
                    return (
                      <div
                        key={`p:${node.relPath}`}
                        className={`tree-row-wrap file-row pinned-row${
                          active ? " active" : ""
                        }${linkState === "symlink" ? " is-symlink" : ""}${
                          linkState === "broken" ? " is-broken-link" : ""
                        }`}
                      >
                        <button
                          type="button"
                          className={`tree-row file ${active ? "active" : ""}`}
                          onClick={(e) => {
                            const decision = decideFileRowClick(node, {
                              split: e.ctrlKey || e.metaKey,
                            });
                            if (decision.kind === "blocked") {
                              pushToast({
                                message: decision.message,
                                type: "warning",
                              });
                              return;
                            }
                            onSelectFile(node.relPath, decision.split);
                          }}
                          title={fileRowTitle(node, { pinned: true })}
                        >
                          <Pin size={11} className="pin-mark" />
                          <FileBadge ext={node.fileType} />
                          <span className="tree-label">{node.name}</span>
                          <FileLinkBadge node={node} />
                        </button>
                        <div className="tree-row-actions">
                          <button
                            type="button"
                            title="取消置顶"
                            onClick={(e) => {
                              e.stopPropagation();
                              onTogglePinned(absolutePath, false);
                            }}
                          >
                            <PinOff size={12} />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
              {sortedTree.length > 0 ? (
                renderNodes(sortedTree)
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
      {sortMenu &&
        createPortal(
          <div
            ref={sortMenuRef}
            className="sort-menu"
            role="menu"
            aria-label={
              sortMenu.kind === "global" ? "全局排序方式" : "文件夹排序方式"
            }
            style={{
              position: "fixed",
              left: Math.max(
                8,
                Math.min(
                  sortMenu.anchor.left,
                  Math.max(8, window.innerWidth - 240),
                ),
              ),
              top: sortMenu.anchor.bottom + 4,
              zIndex: 1000,
            }}
            onKeyDown={handleSortMenuKeyDown}
          >
            {sortMenu.kind === "global"
              ? (["name", "modified", "manual"] as SidebarSortMode[]).map(
                  (mode) => (
                    <button
                      key={mode}
                      type="button"
                      role="menuitemradio"
                      aria-checked={globalSortMode === mode}
                      className={`sort-menu-item${
                        globalSortMode === mode ? " is-selected" : ""
                      }`}
                      onClick={() => selectSortMenuItem(mode, true)}
                    >
                      <span className="sort-menu-check" aria-hidden="true">
                        {globalSortMode === mode && <Check size={12} />}
                      </span>
                      <SortModeIcon mode={mode} size={13} />
                      <span>{SORT_MODE_LABEL[mode]}</span>
                    </button>
                  ),
                )
              : (() => {
                  const relPath = sortMenu.relPath ?? "";
                  const info = folderSortInfo(relPath);
                  const inherited = info.inherited;
                  const ancestorName = inherited
                    ? baseNameOf(inherited.fromPath)
                    : "";
                  const manualDisabled =
                    globalSortMode !== "manual" || inherited !== null;
                  const manualHint = manualDisabled
                    ? inherited
                      ? `上级文件夹正在使用${SORT_MODE_LABEL[inherited.mode]}（来自 ${ancestorName}），请先在上级文件夹改为跟随全局或手动排序`
                      : "全局排序不是手动排序，请先将全局切换为手动排序"
                    : undefined;
                  const items: {
                    key: string;
                    mode: SidebarSortMode | null;
                    label: string;
                    checked: boolean;
                    disabled?: boolean;
                    hint?: string;
                  }[] = [
                    {
                      key: "follow",
                      mode: null,
                      label: inherited
                        ? `跟随上级：${SORT_MODE_LABEL[inherited.mode]}（来自 ${ancestorName}）`
                        : `跟随全局（全局：${SORT_MODE_LABEL[globalSortMode]}）`,
                      checked: info.ownOverride === undefined,
                    },
                    {
                      key: "name",
                      mode: "name",
                      label: SORT_MODE_LABEL.name,
                      checked: info.ownOverride === "name",
                    },
                    {
                      key: "modified",
                      mode: "modified",
                      label: SORT_MODE_LABEL.modified,
                      checked: info.ownOverride === "modified",
                    },
                    {
                      key: "manual",
                      mode: "manual",
                      label: SORT_MODE_LABEL.manual,
                      checked: false,
                      disabled: manualDisabled,
                      hint: manualHint,
                    },
                  ];
                  return items.map((item) => (
                    <button
                      key={item.key}
                      type="button"
                      role="menuitemradio"
                      aria-checked={item.checked}
                      disabled={item.disabled}
                      title={item.hint}
                      className={`sort-menu-item${
                        item.checked ? " is-selected" : ""
                      }${item.disabled ? " is-disabled" : ""}`}
                      onClick={() =>
                        selectSortMenuItem(item.mode, false, relPath)
                      }
                    >
                      <span className="sort-menu-check" aria-hidden="true">
                        {item.checked && <Check size={12} />}
                      </span>
                      {item.mode ? (
                        <SortModeIcon mode={item.mode} size={13} />
                      ) : (
                        <FolderOpen size={13} />
                      )}
                      <span>{item.label}</span>
                      {item.hint && (
                        <span className="sort-menu-hint">{item.hint}</span>
                      )}
                    </button>
                  ));
                })()}
          </div>,
          document.body,
        )}
    </aside>
  );
}

/**
 * App builds inline callback props every render; data props alone decide
 * whether the sidebar tree needs to update (the handlers close over refs).
 */
function areSidebarPropsEqual(prev: SidebarProps, next: SidebarProps): boolean {
  return (
    prev.folder === next.folder &&
    prev.tree === next.tree &&
    prev.recentFiles === next.recentFiles &&
    prev.activePath === next.activePath &&
    prev.loading === next.loading &&
    prev.width === next.width &&
    prev.pinnedPaths === next.pinnedPaths &&
    prev.sortPrefs === next.sortPrefs &&
    prev.externalDropTarget === next.externalDropTarget &&
    prev.externalDropActive === next.externalDropActive &&
    prev.dragImportJob === next.dragImportJob &&
    prev.expandDirRequest === next.expandDirRequest
  );
}

export const Sidebar = memo(SidebarComponent, areSidebarPropsEqual);