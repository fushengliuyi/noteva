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
  Archive,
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
  LayoutGrid,
  Link2,
  ListOrdered,
  MessageSquare,
  MoreHorizontal,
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
import { findRootForPath, rootKeyOf, sortRootsForDisplay } from "../core/folderRoots";
import { compactPath, joinFolderPath, parentDirOf } from "../core/paths";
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
import type { FileNode, FolderRoot, RecentFile } from "../types/workspace";

export interface SidebarRootView {
  root: FolderRoot;
  tree: FileNode[];
  loading: boolean;
  error: string | null;
}

export interface SidebarProps {
  /** Roots in opening order with their scanned tree state. */
  roots: SidebarRootView[];
  /** Root owning the active document / last interaction. */
  activeRootKey: string | null;
  recentFiles: RecentFile[];
  /** Absolute path of the active document, when it has one. */
  activePath: string | null;
  width?: number;
  onOpenFile: () => void;
  onAddFolder: () => void;
  openFileShortcut?: string | null;
  openFolderShortcut?: string | null;
  /** `split` is true on Ctrl/Cmd+click: open the file in the right pane. */
  onSelectFile: (rootKey: string, relPath: string, split?: boolean) => void;
  onOpenRecent: (path: string, split?: boolean) => void;
  onRemoveRecent: (path: string) => void;
  onRenamePath: (rootKey: string, relPath: string, newName: string) => void;
  onTrashPath: (rootKey: string, relPath: string, isDir?: boolean) => void;
  /** Create a document/folder inside `parentRelPath` ("" = folder root). */
  onCreateEntry: (
    rootKey: string,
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
  /** Drag a file onto a folder/root; App moves it (cross-root allowed). */
  onMovePath: (
    source: { rootKey: string; relPath: string },
    dest: { rootKey: string; destRelDir: string },
  ) => void;
  onRefreshFolder: (rootKey: string) => void;
  onToggleRootPinned: (rootKey: string, pinned: boolean) => void;
  onToggleRootCollapsed: (rootKey: string, collapsed: boolean) => void;
  onRemoveRoot: (rootKey: string) => void;
  onRevealRoot?: (rootKey: string) => void;
  onExportRootZip?: (rootKey: string) => void;
  onCleanupUnusedAssets: (rootKey: string) => void;
  /** Open the aggregated comments dialog for a folder (absolute path). */
  onShowFolderComments?: (folderPath: string) => void;
  /** Open a folder overview tab for a directory inside a root ("" = root). */
  onOpenOverview?: (rootKey: string, relDir: string) => void;
  onToggleRootActive?: (rootKey: string) => void;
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
  rootKey?: string;
  relPath?: string;
  anchor: { left: number; right: number; top: number; bottom: number };
  trigger: HTMLButtonElement;
}

interface RootMenuState {
  rootKey: string;
  anchor: { left: number; right: number; top: number; bottom: number };
  trigger: HTMLButtonElement;
}

type DropTarget =
  | { type: "root"; rootKey: string }
  | { type: "dir"; rootKey: string; relPath: string };

interface GapDropState {
  rootKey: string;
  relPath: string;
  position: "before" | "after";
}

interface RootData {
  visibleTree: FileNode[];
  sortedTree: FileNode[];
  pinnedEntries: ReturnType<typeof resolvePinnedEntries>;
}

interface RootCtx {
  view: SidebarRootView;
  root: FolderRoot;
  rootKey: string;
  tree: FileNode[];
  data: RootData;
}

const EMPTY_ROOT_DATA: RootData = {
  visibleTree: [],
  sortedTree: [],
  pinnedEntries: [],
};

/** Namespaces per-root inline directory expansion keys. */
const dirKeyOf = (rootKey: string, relPath: string) => `${rootKey}::${relPath}`;

function useNarrowViewport(): boolean {
  const [narrow, setNarrow] = useState<boolean>(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return false;
    }
    try {
      return window.matchMedia("(max-width: 820px)").matches;
    } catch {
      return false;
    }
  });
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    let mql: MediaQueryList;
    try {
      mql = window.matchMedia("(max-width: 820px)");
    } catch {
      return;
    }
    const onChange = (event?: MediaQueryListEvent) => {
      setNarrow(
        typeof event?.matches === "boolean" ? event.matches : mql.matches,
      );
    };
    setNarrow(mql.matches);
    if (typeof mql.addEventListener === "function") {
      mql.addEventListener("change", onChange);
      return () => mql.removeEventListener("change", onChange);
    }
    if (typeof mql.addListener === "function") {
      mql.addListener(onChange);
      return () => mql.removeListener(onChange);
    }
  }, []);
  return narrow;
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
  roots,
  activeRootKey,
  recentFiles,
  activePath,
  width,
  onOpenFile,
  onAddFolder,
  openFileShortcut = null,
  openFolderShortcut = null,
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
  onRefreshFolder,
  onToggleRootPinned,
  onToggleRootCollapsed,
  onRemoveRoot,
  onRevealRoot,
  onExportRootZip,
  onCleanupUnusedAssets,
  onShowFolderComments,
  onOpenOverview,
  onToggleRootActive,
  externalDropTarget = null,
  externalDropActive = false,
  dragImportJob = null,
  onCancelDragImport,
  expandDirRequest = null,
}: SidebarProps) {
  const [filter, setFilter] = useState("");
  /**
   * Directories the user has opened, keyed `${rootKey}::${relPath}`. Everything
   * starts collapsed so opening a folder only shows its top level.
   */
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [renamingKey, setRenamingKey] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  /** Inline "new document/folder" input; `parent` is "" for the root folder. */
  const [creating, setCreating] = useState<{
    rootKey: string;
    parent: string;
    kind: "file" | "folder";
  } | null>(null);
  const [createValue, setCreateValue] = useState("");
  /** Root/relative path of the file/folder currently being dragged. */
  const [dragRootKey, setDragRootKey] = useState<string | null>(null);
  const [dragRelPath, setDragRelPath] = useState<string | null>(null);
  /** Row kind of the dragged path; folders may only reorder at same-level gaps. */
  const [dragKind, setDragKind] = useState<"dir" | "file" | null>(null);
  /** Folder/root currently under the drag; null = none. */
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null);
  /** Insertion line for manual reorder (upper/lower half of a row). */
  const [dropGap, setDropGap] = useState<GapDropState | null>(null);
  const [sortMenu, setSortMenu] = useState<SortMenuState | null>(null);
  const sortMenuRef = useRef<HTMLDivElement>(null);
  const [rootMenu, setRootMenu] = useState<RootMenuState | null>(null);
  const rootMenuRef = useRef<HTMLDivElement>(null);
  const dragEndedAtRef = useRef(0);
  const handledExpandSeqRef = useRef<number | null>(null);
  const narrow = useNarrowViewport();
  const [narrowExpandedKey, setNarrowExpandedKey] = useState<string | null>(null);

  const trimmedFilter = filter.trim();
  const isMultiRoot = roots.length >= 2;
  const single = roots.length === 1 ? roots[0] : null;
  const singleRoot = single?.root ?? null;
  const singleRootKey = single ? rootKeyOf(single.root.path) : null;

  const normalizedPrefs = useMemo(() => normalizeSortPrefs(sortPrefs), [sortPrefs]);
  const globalSortMode = normalizedPrefs.globalMode;

  const orderedViews = useMemo(() => {
    if (roots.length < 2) return roots;
    const byKey = new Map<string, SidebarRootView>();
    for (const view of roots) byKey.set(rootKeyOf(view.root.path), view);
    const out: SidebarRootView[] = [];
    for (const root of sortRootsForDisplay(roots.map((view) => view.root))) {
      const view = byKey.get(rootKeyOf(root.path));
      if (view) out.push(view);
    }
    return out;
  }, [roots]);

  const duplicateNames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const view of roots) {
      const key = (view.root.name || "").toLowerCase();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const dupes = new Set<string>();
    for (const [name, count] of counts) {
      if (count > 1) dupes.add(name);
    }
    return dupes;
  }, [roots]);

  const findView = (rootKey: string): SidebarRootView | null =>
    roots.find((view) => rootKeyOf(view.root.path) === rootKey) ?? null;
  const findRootByKey = (rootKey: string): FolderRoot | null =>
    findView(rootKey)?.root ?? null;
  const treeOf = (rootKey: string): FileNode[] =>
    findView(rootKey)?.tree ?? [];

  const rootData = useMemo(() => {
    const map = new Map<string, RootData>();
    const normalizedFilter = trimmedFilter.toLowerCase();
    for (const view of roots) {
      const root = view.root;
      const rootKey = rootKeyOf(root.path);
      const visibleTree = filterTree(view.tree, trimmedFilter);
      const sortedTree = sortTreeWithPrefs(visibleTree, root.path, normalizedPrefs);
      const resolved = resolvePinnedEntries(view.tree, root.path, pinnedPaths);
      const pinnedEntries = trimmedFilter
        ? resolved.filter((entry) =>
            entry.node.name.toLowerCase().includes(normalizedFilter),
          )
        : resolved;
      map.set(rootKey, { visibleTree, sortedTree, pinnedEntries });
    }
    return map;
  }, [roots, trimmedFilter, normalizedPrefs, pinnedPaths]);

  const makeCtx = (view: SidebarRootView): RootCtx => {
    const rootKey = rootKeyOf(view.root.path);
    return {
      view,
      root: view.root,
      rootKey,
      tree: view.tree,
      data: rootData.get(rootKey) ?? EMPTY_ROOT_DATA,
    };
  };

  useEffect(() => {
    if (!expandDirRequest || expandDirRequest.seq === handledExpandSeqRef.current) {
      return;
    }
    const requestedKey = rootKeyOf(expandDirRequest.folderPath);
    const view = roots.find((item) => rootKeyOf(item.root.path) === requestedKey);
    if (!view) return;
    const rootKey = rootKeyOf(view.root.path);
    const relPath = expandDirRequest.relPath.replace(/\\/g, "/");
    if (!relPath) {
      handledExpandSeqRef.current = expandDirRequest.seq;
      return;
    }
    // Wait for the refreshed tree if it has not rendered yet.
    const target = findNodeByRelPath(view.tree, relPath);
    if (!target || !target.isDir) return;
    handledExpandSeqRef.current = expandDirRequest.seq;
    // Do not expand when the active filter hides the target directory.
    const visibleTree = rootData.get(rootKey)?.visibleTree ?? [];
    const visibleTarget = findNodeByRelPath(visibleTree, relPath);
    if (!visibleTarget || !visibleTarget.isDir) return;
    setExpandedDirs((prev) => {
      const next = { ...prev };
      let current = relPath;
      while (current) {
        next[dirKeyOf(rootKey, current)] = true;
        const parent = parentDirOf(current);
        if (!parent || parent === current) break;
        current = parent;
      }
      return next;
    });
  }, [expandDirRequest, roots, rootData]);

  const normalizedActive = (activePath ?? "").replace(/\\/g, "/").toLowerCase();
  const isActive = (root: FolderRoot, relPath: string) =>
    joinFolderPath(root.path, relPath).toLowerCase() === normalizedActive;

  const absoluteOf = (root: FolderRoot, relPath: string) => {
    const base = root.path.replace(/[\\/]+$/, "");
    if (!relPath) return base;
    return `${base}/${relPath}`;
  };

  const pinnedKeySet = useMemo(
    () => new Set(pinnedPaths.map(normalizeTreePath)),
    [pinnedPaths],
  );
  const isPinned = (root: FolderRoot, relPath: string) =>
    pinnedKeySet.has(
      normalizeTreePath(absoluteOf(root, relPath)),
    );

  const dragSourceTree = dragRootKey ? treeOf(dragRootKey) : [];
  const dragSourceNode =
    dragRelPath && dragRootKey
      ? findNodeByRelPath(dragSourceTree, dragRelPath)
      : null;
  const dragSourceIsDirectory =
    dragKind === "dir" || dragSourceNode?.isDir === true;

  const clearDragState = () => {
    dragEndedAtRef.current = Date.now();
    setDragRootKey(null);
    setDragRelPath(null);
    setDragKind(null);
    setDropTarget(null);
    setDropGap(null);
  };

  const finishDropOn = (destRootKey: string, destRelDir: string) => {
    const sourceRootKey = dragRootKey;
    const source = dragRelPath;
    const isDirectory =
      dragKind === "dir" ||
      (sourceRootKey && source
        ? findNodeByRelPath(treeOf(sourceRootKey), source)?.isDir === true
        : false);
    clearDragState();
    if (!source || !sourceRootKey || isDirectory) return;
    if (sourceRootKey === destRootKey && parentDirOf(source) === destRelDir) {
      return;
    }
    onMovePath({ rootKey: sourceRootKey, relPath: source }, { rootKey: destRootKey, destRelDir });
  };

  const folderSortInfo = (root: FolderRoot, relDir: string) => {
    const abs = absoluteOf(root, relDir);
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
    rootKey: string | undefined,
    relPath: string | undefined,
    trigger: HTMLButtonElement,
  ) => {
    const rect = trigger.getBoundingClientRect();
    setRootMenu(null);
    setSortMenu({
      kind,
      rootKey,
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

  const openRootMenu = (rootKey: string, trigger: HTMLButtonElement) => {
    const rect = trigger.getBoundingClientRect();
    setSortMenu(null);
    setRootMenu({
      rootKey,
      trigger,
      anchor: {
        left: rect.left,
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom,
      },
    });
  };

  const closeRootMenu = (returnFocus = true) => {
    const trigger = rootMenu?.trigger;
    setRootMenu(null);
    if (returnFocus) {
      trigger?.focus();
    }
  };

  const runRootMenuAction = (action: () => void) => {
    const trigger = rootMenu?.trigger;
    setRootMenu(null);
    trigger?.focus();
    action();
  };

  const selectSortMenuItem = (
    mode: SidebarSortMode | null,
    isGlobal: boolean,
    rootKey?: string,
    relPath?: string,
  ) => {
    const trigger = sortMenu?.trigger;
    const menuRootKey = rootKey ?? sortMenu?.rootKey;
    setSortMenu(null);
    trigger?.focus();
    if (isGlobal) {
      if (mode && mode !== normalizedPrefs.globalMode) {
        onSetGlobalSortMode(mode);
      }
      return;
    }
    if (relPath === undefined || !menuRootKey) return;
    const root = findRootByKey(menuRootKey);
    if (!root) return;
    const abs = absoluteOf(root, relPath);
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

  const handleRootMenuKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeRootMenu(true);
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
      rootMenuRef.current?.querySelectorAll<HTMLButtonElement>(
        'button[role="menuitem"]:not(:disabled)',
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
    if (!rootMenu) return;
    const menu = rootMenuRef.current;
    if (!menu) return;
    const first = menu.querySelector<HTMLButtonElement>(
      'button[role="menuitem"]:not(:disabled)',
    );
    first?.focus();
  }, [rootMenu]);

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

  useEffect(() => {
    if (!rootMenu) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (
        target &&
        (rootMenuRef.current?.contains(target) ||
          rootMenu.trigger.contains(target))
      ) {
        return;
      }
      setRootMenu(null);
    };
    const closeForViewport = () => setRootMenu(null);
    document.addEventListener("mousedown", handlePointerDown, true);
    window.addEventListener("resize", closeForViewport);
    window.addEventListener("scroll", closeForViewport, true);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown, true);
      window.removeEventListener("resize", closeForViewport);
      window.removeEventListener("scroll", closeForViewport, true);
    };
  }, [rootMenu]);

  const startRowDrag = (
    e: React.DragEvent<HTMLDivElement>,
    rootKey: string,
    relPath: string,
    kind: "dir" | "file",
  ) => {
    const root = findRootByKey(rootKey);
    setDragRootKey(rootKey);
    setDragRelPath(relPath);
    setDragKind(kind);
    setDropTarget(null);
    setDropGap(null);
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData(
      "text/plain",
      root ? absoluteOf(root, relPath) : relPath,
    );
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
    targetRootKey: string,
    targetNode: FileNode,
    position: "before" | "after",
    sourceFallback?: string,
  ) => {
    const sourceRootKey = dragRootKey;
    const source = dragRelPath ?? sourceFallback ?? null;
    if (sourceRootKey !== targetRootKey) {
      // Cross-root gaps are ignored (manual order is per root).
      clearDragState();
      return;
    }
    clearDragState();
    if (!source || !sourceRootKey) return;
    if (source === targetNode.relPath) return;
    const root = findRootByKey(sourceRootKey);
    if (!root) return;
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
    const info = folderSortInfo(root, sourceParent);
    if (info.effective !== "manual") {
      pushToast({
        message: `当前目录使用「${SORT_MODE_LABEL[info.effective]}」自动排序，切换到手动排序后才能调整顺序`,
        type: "warning",
      });
      return;
    }
    const tree = treeOf(sourceRootKey);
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

  const toggleDir = (key: string) => {
    setExpandedDirs((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  // Reveal the active document by opening only its ancestor chain.
  useEffect(() => {
    if (!activePath || roots.length === 0) return;
    const owner = findRootForPath(
      roots.map((view) => view.root),
      activePath,
    );
    if (!owner) return;
    const rootKey = rootKeyOf(owner.path);
    const root = owner.path.replace(/\\/g, "/").replace(/\/+$/, "");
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
      ancestors[dirKeyOf(rootKey, prefix)] = true;
    }
    setExpandedDirs((prev) => ({ ...prev, ...ancestors }));
  }, [roots, activePath]);

  const startCreate = (
    rootKey: string,
    parent: string,
    kind: "file" | "folder",
  ) => {
    setCreating({ rootKey, parent, kind });
    setCreateValue("");
    if (parent) {
      setExpandedDirs((prev) => ({
        ...prev,
        [dirKeyOf(rootKey, parent)]: true,
      }));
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
    onCreateEntry(target.rootKey, target.parent, trimmed, target.kind);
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

  const commitRename = (rootKey: string, relPath: string) => {
    const trimmed = renameValue.trim();
    setRenamingKey(null);
    if (!trimmed) return;
    const oldName = baseNameOf(relPath);
    if (trimmed === oldName) return;
    onRenamePath(rootKey, relPath, trimmed);
  };

  const isDropIntoDir = (rootKey: string, relPath: string) =>
    dropTarget?.type === "dir" &&
    dropTarget.rootKey === rootKey &&
    dropTarget.relPath === relPath;

  const isDropRoot = (rootKey: string) =>
    dropTarget?.type === "root" && dropTarget.rootKey === rootKey;

  const showRootDropFor = (rootKey: string) =>
    !!dragRelPath &&
    !!dragRootKey &&
    !dragSourceIsDirectory &&
    (dragRootKey !== rootKey || parentDirOf(dragRelPath) !== "");

  const renderNodes = (ctx: RootCtx, nodes: FileNode[], depth = 0) =>
    nodes.map((node) => {
      const rowKey = dirKeyOf(ctx.rootKey, node.relPath);
      const isRenaming = renamingKey === rowKey;

      if (node.isDir) {
        const isCollapsed = !expandedDirs[rowKey] && !trimmedFilter;
        const sortInfo = folderSortInfo(ctx.root, node.relPath);
        const sortAria = sortInfo.ownOverride
          ? `排序：${SORT_MODE_SHORT_LABEL[sortInfo.effective]}（独立）`
          : sortInfo.inherited
            ? `排序：${SORT_MODE_SHORT_LABEL[sortInfo.inherited.mode]}（跟随上级 ${baseNameOf(sortInfo.inherited.fromPath)}）`
            : `排序：${SORT_MODE_SHORT_LABEL[sortInfo.effective]}（跟随全局）`;
        const gapClass =
          dropGap &&
          dropGap.rootKey === ctx.rootKey &&
          dropGap.relPath === node.relPath
            ? ` drop-${dropGap.position}`
            : "";
        const menuAnchor =
          sortMenu?.kind === "folder" &&
          sortMenu.rootKey === ctx.rootKey &&
          sortMenu.relPath === node.relPath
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
          <div key={`d:${rowKey}`} className="tree-branch">
            <div
              className={`tree-row-wrap dir-row${
                isDropIntoDir(ctx.rootKey, node.relPath) ? " drag-over" : ""
              }${dragRootKey === ctx.rootKey && dragRelPath === node.relPath ? " dragging" : ""}${gapClass}${menuAnchor}${externalInto}${externalGap}`}
              data-rel-path={node.relPath}
              data-row-kind="dir"
              style={{ paddingLeft: `${8 + depth * 14}px` }}
              draggable={!isRenaming}
              onDragStart={(e) => {
                if (isRenaming) return;
                startRowDrag(e, ctx.rootKey, node.relPath, "dir");
              }}
              onDragEnd={clearDragState}
              onDragOver={(e) => {
                if (!dragRelPath || !dragRootKey) return;
                const sameRoot = dragRootKey === ctx.rootKey;
                const self = sameRoot && dragRelPath === node.relPath;
                const position = gapPositionFor(e, node);
                if (dragSourceIsDirectory) {
                  if (!sameRoot || self || !position) {
                    if (isDropIntoDir(ctx.rootKey, node.relPath)) {
                      setDropTarget(null);
                    }
                    if (
                      dropGap &&
                      dropGap.rootKey === ctx.rootKey &&
                      dropGap.relPath === node.relPath
                    ) {
                      setDropGap(null);
                    }
                    return;
                  }
                  e.preventDefault();
                  e.stopPropagation();
                  e.dataTransfer.dropEffect = "move";
                  if (dropTarget !== null) setDropTarget(null);
                  setDropGap((prev) =>
                    prev &&
                    prev.rootKey === ctx.rootKey &&
                    prev.relPath === node.relPath &&
                    prev.position === position
                      ? prev
                      : { rootKey: ctx.rootKey, relPath: node.relPath, position },
                  );
                  return;
                }
                if (!sameRoot) {
                  // Cross-root file drags ignore gaps; the row body is an
                  // "into folder" target for the other root.
                  e.preventDefault();
                  e.stopPropagation();
                  e.dataTransfer.dropEffect = "move";
                  setDropGap((prev) => (prev ? null : prev));
                  if (!isDropIntoDir(ctx.rootKey, node.relPath)) {
                    setDropTarget({
                      type: "dir",
                      rootKey: ctx.rootKey,
                      relPath: node.relPath,
                    });
                  }
                  return;
                }
                if (self) return;
                if (position) {
                  e.preventDefault();
                  e.stopPropagation();
                  e.dataTransfer.dropEffect = "move";
                  if (dropTarget !== null) setDropTarget(null);
                  setDropGap((prev) =>
                    prev &&
                    prev.rootKey === ctx.rootKey &&
                    prev.relPath === node.relPath &&
                    prev.position === position
                      ? prev
                      : { rootKey: ctx.rootKey, relPath: node.relPath, position },
                  );
                  return;
                }
                setDropGap((prev) => (prev ? null : prev));
                if (parentDirOf(dragRelPath) === node.relPath) return;
                e.preventDefault();
                e.stopPropagation();
                e.dataTransfer.dropEffect = "move";
                if (!isDropIntoDir(ctx.rootKey, node.relPath)) {
                  setDropTarget({
                    type: "dir",
                    rootKey: ctx.rootKey,
                    relPath: node.relPath,
                  });
                }
              }}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                  setDropTarget((prev) =>
                    prev?.type === "dir" &&
                    prev.rootKey === ctx.rootKey &&
                    prev.relPath === node.relPath
                      ? null
                      : prev,
                  );
                  setDropGap((prev) =>
                    prev &&
                    prev.rootKey === ctx.rootKey &&
                    prev.relPath === node.relPath
                      ? null
                      : prev,
                  );
                }
              }}
              onDrop={(e) => {
                if (!dragRelPath || !dragRootKey) return;
                const sameRoot = dragRootKey === ctx.rootKey;
                const position = gapPositionFor(e, node);
                if (dragSourceIsDirectory && (!sameRoot || !position)) {
                  // Folder sources never move into a folder body: finishDropOn
                  // clears the drag and returns without invoking onMovePath.
                  finishDropOn(ctx.rootKey, node.relPath);
                  return;
                }
                e.preventDefault();
                e.stopPropagation();
                if (!sameRoot) {
                  finishDropOn(ctx.rootKey, node.relPath);
                } else if (position) {
                  handleGapDrop(ctx.rootKey, node, position, dragRelPath);
                } else {
                  finishDropOn(ctx.rootKey, node.relPath);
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
                  onBlur={() => commitRename(ctx.rootKey, node.relPath)}
                  onKeyDown={(e) => {
                    // Enter that confirms an IME candidate must not commit.
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === "Enter") commitRename(ctx.rootKey, node.relPath);
                    if (e.key === "Escape") setRenamingKey(null);
                  }}
                />
              ) : (
                <>
                  <button
                    type="button"
                    className="tree-row dir"
                    onClick={() => toggleDir(rowKey)}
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
                      title="打开概览"
                      aria-label="打开概览"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenOverview?.(ctx.rootKey, node.relPath);
                      }}
                    >
                      <LayoutGrid size={12} />
                    </button>
                    <button
                      type="button"
                      title="查看此文件夹的评论"
                      aria-label={`查看「${node.name}」的评论`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onShowFolderComments?.(
                          joinFolderPath(ctx.root.path, node.relPath),
                        );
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
                        sortMenu.rootKey === ctx.rootKey &&
                        sortMenu.relPath === node.relPath
                      }
                      onKeyDown={(e) => {
                        if (e.key === "ArrowDown") {
                          e.preventDefault();
                          e.stopPropagation();
                          openSortMenu(
                            "folder",
                            ctx.rootKey,
                            node.relPath,
                            e.currentTarget,
                          );
                        } else if (
                          e.key === "Escape" &&
                          sortMenu?.kind === "folder" &&
                          sortMenu.rootKey === ctx.rootKey &&
                          sortMenu.relPath === node.relPath
                        ) {
                          closeSortMenu(true);
                        }
                      }}
                      onClick={(e) => {
                        e.stopPropagation();
                        openSortMenu(
                          "folder",
                          ctx.rootKey,
                          node.relPath,
                          e.currentTarget,
                        );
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
                        startCreate(ctx.rootKey, node.relPath, "file");
                      }}
                    >
                      <FilePlus2 size={12} />
                    </button>
                    <button
                      type="button"
                      title="重命名文件夹"
                      onClick={(e) => {
                        e.stopPropagation();
                        setRenamingKey(rowKey);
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
                        onTrashPath(ctx.rootKey, node.relPath, true);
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
                (creating?.rootKey === ctx.rootKey &&
                  creating.parent === node.relPath)) && (
                <div
                  className="tree-children"
                  style={
                    { "--guide-left": `${17 + depth * 14}px` } as CSSProperties
                  }
                >
                  {creating?.rootKey === ctx.rootKey &&
                    creating.parent === node.relPath &&
                    renderCreateRow(depth + 1)}
                  {node.children && renderNodes(ctx, node.children, depth + 1)}
                </div>
              )}
          </div>
        );
      }

      const active = isActive(ctx.root, node.relPath);
      const linkState = fileLinkState(node);
      const externalGap =
        externalDropTarget?.kind === "gap" &&
        externalDropTarget.relPath === node.relPath
          ? ` external-drop-${externalDropTarget.position}`
          : "";
      const isDraggingSelf =
        dragRootKey === ctx.rootKey && dragRelPath === node.relPath;
      const gapHere =
        dropGap &&
        dropGap.rootKey === ctx.rootKey &&
        dropGap.relPath === node.relPath;
      return (
        <div
          key={`f:${rowKey}`}
          className={`tree-row-wrap file-row ${active ? "active" : ""}${
            isPinned(ctx.root, node.relPath) ? " is-pinned" : ""
          }${linkState === "symlink" ? " is-symlink" : ""}${
            linkState === "broken" ? " is-broken-link" : ""
          }${isDraggingSelf ? " dragging" : ""}${
            gapHere ? ` drop-${dropGap!.position}` : ""
          }${externalGap}`}
          data-rel-path={node.relPath}
          data-row-kind="file"
          style={{ paddingLeft: `${22 + depth * 14}px` }}
          draggable={!isRenaming}
          onDragStart={(e) => {
            if (isRenaming) return;
            startRowDrag(e, ctx.rootKey, node.relPath, "file");
          }}
          onDragEnd={clearDragState}
          onDragOver={(e) => {
            if (
              !dragRelPath ||
              !dragRootKey ||
              dragRootKey !== ctx.rootKey ||
              dragRelPath === node.relPath
            ) {
              return;
            }
            const position = gapPositionFor(e, node) ?? "after";
            e.preventDefault();
            e.stopPropagation();
            e.dataTransfer.dropEffect = "move";
            if (dropTarget !== null) setDropTarget(null);
            setDropGap((prev) =>
              prev &&
              prev.rootKey === ctx.rootKey &&
              prev.relPath === node.relPath &&
              prev.position === position
                ? prev
                : { rootKey: ctx.rootKey, relPath: node.relPath, position },
            );
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              setDropGap((prev) =>
                prev &&
                prev.rootKey === ctx.rootKey &&
                prev.relPath === node.relPath
                  ? null
                  : prev,
              );
            }
          }}
          onDrop={(e) => {
            if (!dragRelPath || !dragRootKey) return;
            if (dragRootKey !== ctx.rootKey) return;
            e.preventDefault();
            e.stopPropagation();
            const position = gapPositionFor(e, node) ?? "after";
            handleGapDrop(ctx.rootKey, node, position, dragRelPath);
          }}
        >
          {isRenaming ? (
            <input
              type="text"
              className="tree-rename-input"
              value={renameValue}
              autoFocus
              onChange={(e) => setRenameValue(e.target.value)}
              onBlur={() => commitRename(ctx.rootKey, node.relPath)}
              onKeyDown={(e) => {
                // Enter that confirms an IME candidate must not commit.
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Enter") commitRename(ctx.rootKey, node.relPath);
                if (e.key === "Escape") setRenamingKey(null);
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
                  onSelectFile(ctx.rootKey, node.relPath, decision.split);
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
                  title={
                    isPinned(ctx.root, node.relPath) ? "取消置顶" : "置顶文档"
                  }
                  onClick={(e) => {
                    e.stopPropagation();
                    onTogglePinned(
                      absoluteOf(ctx.root, node.relPath),
                      !isPinned(ctx.root, node.relPath),
                    );
                  }}
                >
                  {isPinned(ctx.root, node.relPath) ? (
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
                    setRenamingKey(rowKey);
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
                    onTrashPath(ctx.rootKey, node.relPath, false);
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

  const renderRootBody = (ctx: RootCtx) => {
    const { view, rootKey, tree, data } = ctx;
    if (view.loading && tree.length === 0) {
      return (
        <div className="tree-empty">
          <p>正在读取文件夹…</p>
        </div>
      );
    }
    const hasRootCreate =
      creating?.rootKey === rootKey && creating.parent === "";
    return (
      <>
        {view.error && (
          <div className="tree-empty root-error">
            <p>无法读取此文件夹：{view.error}</p>
          </div>
        )}
        {hasRootCreate && renderCreateRow(0)}
        {showRootDropFor(rootKey) && (
          <div
            className={`tree-root-drop${isDropRoot(rootKey) ? " drag-over" : ""}`}
            onDragOver={(e) => {
              if (!dragRelPath || !dragRootKey || dragSourceIsDirectory) return;
              if (dragRootKey === rootKey && parentDirOf(dragRelPath) === "") {
                return;
              }
              e.preventDefault();
              e.stopPropagation();
              e.dataTransfer.dropEffect = "move";
              setDropGap((prev) => (prev ? null : prev));
              if (!isDropRoot(rootKey)) {
                setDropTarget({ type: "root", rootKey });
              }
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setDropTarget((prev) =>
                  prev?.type === "root" && prev.rootKey === rootKey
                    ? null
                    : prev,
                );
              }
            }}
            onDrop={(e) => {
              if (!dragRelPath || !dragRootKey || dragSourceIsDirectory) return;
              e.preventDefault();
              e.stopPropagation();
              finishDropOn(rootKey, "");
            }}
          >
            拖到此处移到文件夹根目录
          </div>
        )}
        {data.pinnedEntries.length > 0 && (
          <div className="tree-pinned-section">
            <div className="tree-pinned-heading">
              <Pin size={11} />
              <span>置顶</span>
            </div>
            {data.pinnedEntries.map(({ node, absolutePath }) => {
              const active = isActive(ctx.root, node.relPath);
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
                      onSelectFile(ctx.rootKey, node.relPath, decision.split);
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
        {data.sortedTree.length > 0 ? (
          renderNodes(ctx, data.sortedTree)
        ) : view.error && tree.length === 0 ? null : (
          <div className="tree-empty">
            <p>{trimmedFilter ? "没有匹配的文件" : "此文件夹为空"}</p>
          </div>
        )}
      </>
    );
  };

  const renderSingleRootHeader = (root: FolderRoot, rootKey: string) => (
    <div className="sidebar-head">
      <span className="sidebar-head-title" title={root.path}>
        <FolderOpen size={14} />
        <span className="sidebar-head-name">{root.name}</span>
      </span>
      <span className="sidebar-head-actions">
        <button
          type="button"
          className="icon-btn subtle"
          title="在此文件夹新建文档"
          onClick={() => startCreate(rootKey, "", "file")}
        >
          <FilePlus size={14} />
        </button>
        <button
          type="button"
          className="icon-btn subtle"
          title="新建文件夹"
          onClick={() => startCreate(rootKey, "", "folder")}
        >
          <FolderPlus size={14} />
        </button>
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
          title={labelWithShortcut("添加文件夹", openFolderShortcut)}
          onClick={onAddFolder}
        >
          <FolderOpen size={14} />
        </button>
        <button
          type="button"
          className="icon-btn subtle"
          title="刷新文件列表"
          onClick={() => onRefreshFolder(rootKey)}
        >
          <RefreshCw size={14} />
        </button>
        <button
          type="button"
          className="icon-btn subtle"
          title="关闭文件夹（不删除本地文件）"
          onClick={() => onRemoveRoot(rootKey)}
        >
          <X size={14} />
        </button>
      </span>
    </div>
  );

  const renderMultiRootHeader = () => (
    <div className="sidebar-head">
      <span className="sidebar-head-title" title={`${roots.length} 个文件夹`}>
        <FolderOpen size={14} />
        <span className="sidebar-head-name">{roots.length} 个文件夹</span>
      </span>
      <span className="sidebar-head-actions">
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
          title={labelWithShortcut("添加文件夹", openFolderShortcut)}
          onClick={onAddFolder}
        >
          <FolderOpen size={14} />
        </button>
      </span>
    </div>
  );

  const renderRootMenu = () => {
    if (!rootMenu) return null;
    const root = findRootByKey(rootMenu.rootKey);
    if (!root) return null;
    const rootKey = rootMenu.rootKey;
    const menuLeft = Math.max(
      8,
      Math.min(rootMenu.anchor.left, Math.max(8, window.innerWidth - 240)),
    );
    const menuTop = Math.max(
      8,
      Math.min(rootMenu.anchor.bottom + 4, Math.max(8, window.innerHeight - 300)),
    );
    return createPortal(
      <div
        ref={rootMenuRef}
        className="sort-menu root-menu"
        role="menu"
        aria-label="文件夹操作"
        style={{
          position: "fixed",
          left: menuLeft,
          top: menuTop,
          zIndex: 1000,
        }}
        onKeyDown={handleRootMenuKeyDown}
      >
        <button
          type="button"
          role="menuitem"
          className="sort-menu-item root-menu-item"
          onClick={() =>
            runRootMenuAction(() => onToggleRootPinned(rootKey, !root.pinned))
          }
        >
          {root.pinned ? <PinOff size={13} /> : <Pin size={13} />}
          <span>{root.pinned ? "取消固定" : "固定到顶部"}</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="sort-menu-item root-menu-item"
          onClick={() =>
            runRootMenuAction(() => startCreate(rootKey, "", "file"))
          }
        >
          <FilePlus2 size={13} />
          <span>新建文档</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="sort-menu-item root-menu-item"
          onClick={() =>
            runRootMenuAction(() => startCreate(rootKey, "", "folder"))
          }
        >
          <FolderPlus size={13} />
          <span>新建文件夹</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="sort-menu-item root-menu-item"
          onClick={() =>
            runRootMenuAction(() => onRefreshFolder(rootKey))
          }
        >
          <RefreshCw size={13} />
          <span>刷新</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="sort-menu-item root-menu-item"
          onClick={() =>
            runRootMenuAction(() => onOpenOverview?.(rootKey, ""))
          }
        >
          <LayoutGrid size={13} />
          <span>打开文件夹概览</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="sort-menu-item root-menu-item"
          onClick={() =>
            runRootMenuAction(() => onRevealRoot?.(rootKey))
          }
        >
          <FolderOpen size={13} />
          <span>在资源管理器中显示</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="sort-menu-item root-menu-item"
          onClick={() =>
            runRootMenuAction(() => onExportRootZip?.(rootKey))
          }
        >
          <Archive size={13} />
          <span>导出文件夹为 ZIP…</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="sort-menu-item root-menu-item"
          onClick={() =>
            runRootMenuAction(() => onCleanupUnusedAssets(rootKey))
          }
        >
          <ImageOff size={13} />
          <span>清理未使用图片…</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="sort-menu-item root-menu-item"
          onClick={() =>
            runRootMenuAction(() => onShowFolderComments?.(root.path))
          }
        >
          <MessageSquare size={13} />
          <span>查看此文件夹的评论</span>
        </button>
        <div className="sort-menu-divider" role="separator" />
        <button
          type="button"
          role="menuitem"
          className="sort-menu-item root-menu-item is-destructive"
          onClick={() => runRootMenuAction(() => onRemoveRoot(rootKey))}
        >
          <Trash2 size={13} />
          <span>移除文件夹…</span>
        </button>
      </div>,
      document.body,
    );
  };

  return (
    <aside
      className={`sidebar${externalDropActive ? " external-drop-active" : ""}${
        externalDropTarget?.kind === "root" ? " external-drop-root" : ""
      }${dragRelPath !== null ? " internal-drag-active" : ""}`}
      data-internal-drag={dragRelPath !== null ? "true" : undefined}
      data-root-key={singleRootKey ?? undefined}
      style={width ? { width, minWidth: width, flex: "0 0 auto" } : undefined}
    >
      {isMultiRoot ? (
        renderMultiRootHeader()
      ) : singleRoot && singleRootKey ? (
        renderSingleRootHeader(singleRoot, singleRootKey)
      ) : (
        <div className="sidebar-head">
          <span className="sidebar-head-title" title="未打开文件夹">
            <Folder size={14} />
            <span className="sidebar-head-name">最近打开</span>
          </span>
          <span className="sidebar-head-actions">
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
              onClick={onAddFolder}
            >
              <FolderOpen size={14} />
            </button>
          </span>
        </div>
      )}

      {roots.length >= 1 && (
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
                openSortMenu("global", undefined, undefined, e.currentTarget);
              } else if (e.key === "Escape" && sortMenu?.kind === "global") {
                closeSortMenu(true);
              }
            }}
            onClick={(e) => {
              if (sortMenu?.kind === "global") {
                setSortMenu(null);
              } else {
                openSortMenu("global", undefined, undefined, e.currentTarget);
              }
            }}
          >
            <SortModeIcon mode={globalSortMode} size={14} />
            <span>{SORT_MODE_SHORT_LABEL[globalSortMode]}</span>
          </button>
          {single && singleRootKey && (
            <button
              type="button"
              className="sidebar-tool-btn"
              title="清理未使用图片（移入系统回收站）"
              aria-label="清理未使用图片"
              onClick={() => onCleanupUnusedAssets(singleRootKey)}
            >
              <ImageOff size={14} />
            </button>
          )}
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
        {single && singleRootKey ? (
          renderRootBody(makeCtx(single))
        ) : isMultiRoot ? (
          orderedViews.map((view) => {
            const root = view.root;
            const rootKey = rootKeyOf(root.path);
            const ctx = makeCtx(view);
            const expanded = narrow
              ? narrowExpandedKey === rootKey
              : !root.collapsed;
            const isActiveRoot = activeRootKey === rootKey;
            const nameConflict = duplicateNames.has((root.name || "").toLowerCase());
            const headerDragOver = isDropRoot(rootKey);
            const toggleRoot = () => {
              onToggleRootActive?.(rootKey);
              if (narrow) {
                setNarrowExpandedKey((prev) =>
                  prev === rootKey ? null : rootKey,
                );
              } else {
                onToggleRootCollapsed(rootKey, !root.collapsed);
              }
            };
            return (
              <div
                key={rootKey}
                className={`root-group${
                  narrow ? " root-group-segment" : ""
                }`}
                data-root-key={rootKey}
                data-active-root={isActiveRoot ? "true" : "false"}
              >
                <div
                  className={`root-group-head${headerDragOver ? " drag-over" : ""}`}
                  role="button"
                  tabIndex={0}
                  aria-expanded={expanded}
                  onClick={toggleRoot}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget) return;
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      toggleRoot();
                    }
                  }}
                  onDragOver={(e) => {
                    if (!dragRelPath || !dragRootKey || dragSourceIsDirectory) {
                      return;
                    }
                    if (dragRootKey === rootKey && parentDirOf(dragRelPath) === "") {
                      return;
                    }
                    e.preventDefault();
                    e.stopPropagation();
                    e.dataTransfer.dropEffect = "move";
                    setDropGap((prev) => (prev ? null : prev));
                    if (!isDropRoot(rootKey)) {
                      setDropTarget({ type: "root", rootKey });
                    }
                  }}
                  onDragLeave={(e) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                      setDropTarget((prev) =>
                        prev?.type === "root" && prev.rootKey === rootKey
                          ? null
                          : prev,
                      );
                    }
                  }}
                  onDrop={(e) => {
                    if (!dragRelPath || !dragRootKey) return;
                    e.preventDefault();
                    e.stopPropagation();
                    finishDropOn(rootKey, "");
                  }}
                >
                  <span className="root-chevron">
                    {expanded ? (
                      <ChevronDown size={13} />
                    ) : (
                      <ChevronRight size={13} />
                    )}
                  </span>
                  {expanded ? (
                    <FolderOpen size={14} className="icon-dir" />
                  ) : (
                    <Folder size={14} className="icon-dir" />
                  )}
                  <span className="root-group-name" title={root.path}>
                    {root.name}
                  </span>
                  {nameConflict && (
                    <span className="root-group-path" title={root.path}>
                      {compactPath(root.path)}
                    </span>
                  )}
                  {root.pinned && (
                    <span className="root-group-pin" aria-hidden="true">
                      <Pin size={11} />
                    </span>
                  )}
                  <span className="root-group-actions">
                    <button
                      type="button"
                      className="root-group-pin-btn"
                      title={root.pinned ? "取消固定" : "固定到顶部"}
                      aria-label={root.pinned ? "取消固定" : "固定到顶部"}
                      aria-pressed={root.pinned}
                      onClick={(e) => {
                        e.stopPropagation();
                        onToggleRootPinned(rootKey, !root.pinned);
                      }}
                    >
                      {root.pinned ? <PinOff size={12} /> : <Pin size={12} />}
                    </button>
                    <button
                      type="button"
                      className="root-group-menu-btn"
                      title="根操作"
                      aria-label={`${root.name} 的根操作`}
                      aria-haspopup="menu"
                      aria-expanded={rootMenu?.rootKey === rootKey}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (rootMenu?.rootKey === rootKey) {
                          closeRootMenu(true);
                        } else {
                          openRootMenu(rootKey, e.currentTarget);
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "ArrowDown") {
                          e.preventDefault();
                          e.stopPropagation();
                          openRootMenu(rootKey, e.currentTarget);
                        } else if (
                          e.key === "Escape" &&
                          rootMenu?.rootKey === rootKey
                        ) {
                          e.stopPropagation();
                          closeRootMenu(true);
                        }
                      }}
                    >
                      <MoreHorizontal size={12} />
                    </button>
                  </span>
                </div>
                {expanded && (
                  <div className="root-group-body">{renderRootBody(ctx)}</div>
                )}
              </div>
            );
          })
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
              <button type="button" onClick={onAddFolder}>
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
                  const menuRoot = sortMenu.rootKey
                    ? findRootByKey(sortMenu.rootKey)
                    : null;
                  if (!menuRoot) return null;
                  const info = folderSortInfo(menuRoot, relPath);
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
                        selectSortMenuItem(
                          item.mode,
                          false,
                          sortMenu.rootKey,
                          relPath,
                        )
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
      {renderRootMenu()}
    </aside>
  );
}

/**
 * App builds inline callback props every render; data props alone decide
 * whether the sidebar tree needs to update (the handlers close over refs).
 */
function areSidebarPropsEqual(prev: SidebarProps, next: SidebarProps): boolean {
  return (
    prev.roots === next.roots &&
    prev.activeRootKey === next.activeRootKey &&
    prev.recentFiles === next.recentFiles &&
    prev.activePath === next.activePath &&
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
