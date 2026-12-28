import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { isKeyRecording } from "../core/keyRecording";
import { createPortal } from "react-dom";
import {
  ChevronsRight,
  Columns2,
  Copy,
  FileCode2,
  FileText,
  FolderOpen,
  LayoutGrid,
  ListX,
  Pin,
  PinOff,
  X,
} from "lucide-react";
import type { PaneId, DropPlacement } from "../core/paneLayout";
import { overviewTabRootTag } from "../core/folderOverview";
import type { DocumentSession } from "../types/document";

interface TabBarProps {
  tabs: DocumentSession[];
  activeKey: string | null;
  /** Pane this strip belongs to; only used to word/enable the split action. */
  pane?: PaneId;
  /** In split view every pane keeps a full strip even with a single tab. */
  forceStrip?: boolean;
  onSelectTab: (key: string) => void;
  onCloseTab: (key: string) => void;
  onTogglePin?: (key: string) => void;
  onOpenInSplit?: (key: string) => void;
  onCloseOthers?: (key: string) => void;
  onCloseRight?: (key: string) => void;
  onRevealTab?: (key: string) => void;
  onCopyTabPath?: (key: string) => void;
  closeTabHint?: string | null;
  onReorder?: (
    sourceKey: string,
    targetKey: string,
    placement: DropPlacement,
  ) => void;
}

function TabIcon({ session }: { session: DocumentSession }) {
  if (session.kind === "overview") {
    return <LayoutGrid size={13} className="icon-overview" />;
  }
  if (session.editorKind === "md") {
    return <FileText size={13} className="icon-md" />;
  }
  if (session.editorKind === "code") {
    return <FileCode2 size={13} className="icon-code" />;
  }
  return <FileText size={13} className="icon-txt" />;
}

function parentFolderName(path: string | null): string {
  if (!path) return "";
  const parts = path.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts.length >= 2 ? parts[parts.length - 2] : "";
}

function tabTitle(tab: DocumentSession): string {
  if (tab.kind === "overview") return tab.fileName;
  return tab.path ?? `${tab.fileName}（未保存）`;
}

interface ContextMenuState {
  key: string;
  x: number;
  y: number;
}

/**
 * Tab strip: pinned-first ordering with a pin badge, drag reorder within a
 * pane, horizontal wheel scrolling that keeps the active tab in view, and a
 * portal context menu (fixed-position, never moves DOM inside React's tree).
 */
function TabBarComponent({
  tabs,
  activeKey,
  pane = "left",
  forceStrip = false,
  onSelectTab,
  onCloseTab,
  onTogglePin,
  onOpenInSplit,
  onCloseOthers,
  onCloseRight,
  onRevealTab,
  onCopyTabPath,
  onReorder,
  closeTabHint = null,
}: TabBarProps) {
  const [draggingKey, setDraggingKey] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{
    key: string;
    placement: DropPlacement;
  } | null>(null);
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);
  const tabRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const menuRef = useRef<HTMLDivElement | null>(null);

  const duplicateNames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const t of tabs) {
      counts.set(t.fileName, (counts.get(t.fileName) ?? 0) + 1);
    }
    return new Set(
      Array.from(counts.entries())
        .filter(([, n]) => n > 1)
        .map(([name]) => name),
    );
  }, [tabs]);

  const fullStrip = tabs.length > 1 || forceStrip;

  // Keep the active tab visible when it is selected by keyboard or by code.
  useEffect(() => {
    if (!fullStrip || !activeKey) return;
    const bar = barRef.current;
    const el = tabRefs.current.get(activeKey);
    if (!bar || !el) return;
    const barRect = bar.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    if (elRect.left < barRect.left) {
      bar.scrollBy({ left: elRect.left - barRect.left - 8, behavior: "smooth" });
    } else if (elRect.right > barRect.right) {
      bar.scrollBy({ left: elRect.right - barRect.right + 8, behavior: "smooth" });
    }
  }, [activeKey, tabs.length, fullStrip]);

  // Vertical wheel scrolls a crowded strip horizontally.
  useEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    const onWheel = (event: WheelEvent) => {
      if (bar.scrollWidth <= bar.clientWidth) return;
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      event.preventDefault();
      bar.scrollLeft += event.deltaY;
    };
    bar.addEventListener("wheel", onWheel, { passive: false });
    return () => bar.removeEventListener("wheel", onWheel);
  }, [fullStrip, tabs.length]);

  const closeMenu = () => setMenu(null);

  // Dismiss the context menu on outside click, Escape, scroll or resize.
  useEffect(() => {
    if (!menu) return;
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target;
      if (target instanceof Node && menuRef.current?.contains(target)) return;
      setMenu(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (isKeyRecording()) return;
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setMenu(null);
    };
    const onAnyScroll = () => setMenu(null);
    window.addEventListener("mousedown", onMouseDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onAnyScroll, true);
    window.addEventListener("resize", closeMenu);
    window.addEventListener("blur", closeMenu);
    return () => {
      window.removeEventListener("mousedown", onMouseDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onAnyScroll, true);
      window.removeEventListener("resize", closeMenu);
      window.removeEventListener("blur", closeMenu);
    };
  }, [menu]);

  // Position the menu fully inside the viewport before its first paint.
  useLayoutEffect(() => {
    if (!menu) return;
    const el = menuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    let left = menu.x;
    let top = menu.y;
    if (left + rect.width > window.innerWidth - 6) {
      left = Math.max(6, window.innerWidth - rect.width - 6);
    }
    if (top + rect.height > window.innerHeight - 6) {
      top = Math.max(6, window.innerHeight - rect.height - 6);
    }
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
  }, [menu]);

  // The menu points at a tab that may disappear after a bulk close.
  useEffect(() => {
    if (menu && !tabs.some((t) => t.key === menu.key)) setMenu(null);
  }, [menu, tabs]);

  if (tabs.length === 0) return <div className="tab-bar-placeholder" />;

  const openMenu = (event: React.MouseEvent, key: string) => {
    event.preventDefault();
    event.stopPropagation();
    setMenu({ key, x: event.clientX, y: event.clientY });
  };

  const renderMenu = () => {
    if (!menu) return null;
    const tab = tabs.find((t) => t.key === menu.key);
    if (!tab) return null;
    const idx = tabs.findIndex((t) => t.key === menu.key);
    const hasRight = idx >= 0 && idx < tabs.length - 1;
    const run = (action?: (key: string) => void) => {
      setMenu(null);
      action?.(tab.key);
    };
    const item = (
      label: string,
      icon: React.ReactNode,
      action: ((key: string) => void) | undefined,
      opts?: { disabled?: boolean; danger?: boolean; hint?: string; title?: string },
    ) => (
      <button
        type="button"
        role="menuitem"
        className={`tab-menu-item${opts?.danger ? " danger" : ""}`}
        disabled={opts?.disabled || !action}
        title={opts?.title}
        onClick={() => run(action)}
      >
        <span className="tab-menu-icon">{icon}</span>
        <span className="tab-menu-label">{label}</span>
        {opts?.hint && <span className="tab-menu-hint">{opts.hint}</span>}
      </button>
    );

    return createPortal(
      <div
        ref={menuRef}
        className="tab-menu"
        role="menu"
        style={{ left: menu.x, top: menu.y }}
        onContextMenu={(e) => e.preventDefault()}
      >
        {item(
          tab.pinned ? "取消固定" : "固定标签页",
          tab.pinned ? <PinOff size={14} /> : <Pin size={14} />,
          onTogglePin,
        )}
        {item(
          "向右分屏打开",
          <Columns2 size={14} />,
          onOpenInSplit,
          {
            disabled: pane === "right",
            title: pane === "right" ? "该标签页已在右侧窗格" : undefined,
          },
        )}
        {item("关闭", <X size={14} />, onCloseTab, {
          disabled: tab.pinned,
          hint: closeTabHint ?? undefined,
          title: tab.pinned ? "固定标签页需先取消固定才能关闭" : undefined,
          danger: true,
        })}
        {item("关闭其他标签页", <ListX size={14} />, onCloseOthers)}
        {item("关闭右侧标签页", <ChevronsRight size={14} />, onCloseRight, {
          disabled: !hasRight,
        })}
        <div className="tab-menu-sep" role="separator" />
        {item("在资源管理器中显示", <FolderOpen size={14} />, onRevealTab, {
          disabled: !tab.path,
        })}
        {item("复制文件路径", <Copy size={14} />, onCopyTabPath, {
          disabled: !tab.path,
        })}
      </div>,
      document.body,
    );
  };

  // Quiet top bar: a single open buffer needs no tab strip. Show just the
  // document title and dirty dot; split panes and the second tab show the strip.
  if (tabs.length === 1 && !forceStrip) {
    const only = tabs[0];
    return (
      <>
        <div
          className="tab-bar-single"
          title={
            only.pinned
              ? `${tabTitle(only)}（已固定）`
              : tabTitle(only)
          }
          onContextMenu={(event) => openMenu(event, only.key)}
        >
          <TabIcon session={only} />
          {only.pinned && (
            <button
              type="button"
              className="tab-pin-mark"
              aria-label="取消固定"
              title="取消固定"
              onClick={(event) => {
                event.stopPropagation();
                onTogglePin?.(only.key);
              }}
            >
              <Pin size={11} />
            </button>
          )}
          <span className="tab-title">{only.fileName}</span>
          {only.isDirty && <span className="dirty-dot" title="未保存更改" />}
        </div>
        {renderMenu()}
      </>
    );
  }

  return (
    <>
      <div
        ref={barRef}
        className={`tab-bar${draggingKey ? " is-dragging-tab" : ""}`}
        role="tablist"
      >
        {tabs.map((tab) => {
          const isActive = tab.key === activeKey;
          const showDisambiguator =
            duplicateNames.has(tab.fileName) &&
            (tab.path !== null || tab.kind === "overview");
          const dropClass =
            dropTarget?.key === tab.key ? ` drop-${dropTarget.placement}` : "";

          return (
            <div
              key={tab.key}
              ref={(el) => {
                if (el) tabRefs.current.set(tab.key, el);
                else tabRefs.current.delete(tab.key);
              }}
              role="tab"
              aria-selected={isActive}
              draggable
              className={`tab-item ${isActive ? "active" : ""}${
                tab.pinned ? " pinned" : ""
              }${draggingKey === tab.key ? " is-dragging" : ""}${dropClass}`}
              onClick={() => onSelectTab(tab.key)}
              onAuxClick={(e) => {
                if (e.button === 1) {
                  e.preventDefault();
                  onCloseTab(tab.key);
                }
              }}
              onContextMenu={(event) => openMenu(event, tab.key)}
              onDragStart={(event) => {
                if (
                  event.target instanceof Element &&
                  event.target.closest(".tab-close-btn, .tab-pin-mark")
                ) {
                  event.preventDefault();
                  return;
                }
                event.dataTransfer.effectAllowed = "move";
                event.dataTransfer.setData("text/plain", tab.key);
                setDraggingKey(tab.key);
              }}
              onDragOver={(event) => {
                if (!draggingKey || draggingKey === tab.key) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = "move";
                const rect = event.currentTarget.getBoundingClientRect();
                const placement: DropPlacement =
                  event.clientX < rect.left + rect.width / 2
                    ? "before"
                    : "after";
                setDropTarget((prev) =>
                  prev?.key === tab.key && prev.placement === placement
                    ? prev
                    : { key: tab.key, placement },
                );
              }}
              onDrop={(event) => {
                event.preventDefault();
                const source =
                  draggingKey || event.dataTransfer.getData("text/plain");
                const rect = event.currentTarget.getBoundingClientRect();
                const placement =
                  dropTarget?.key === tab.key
                    ? dropTarget.placement
                    : event.clientX < rect.left + rect.width / 2
                      ? "before"
                      : "after";
                if (source && source !== tab.key) {
                  onReorder?.(source, tab.key, placement);
                }
                setDraggingKey(null);
                setDropTarget(null);
              }}
              onDragEnd={() => {
                setDraggingKey(null);
                setDropTarget(null);
              }}
              title={
                tab.pinned
                  ? `${tabTitle(tab)}（已固定）`
                  : tabTitle(tab)
              }
            >
              <TabIcon session={tab} />
              <span className="tab-title">{tab.fileName}</span>
              {showDisambiguator && (
                <span className="tab-root-tag">
                  {tab.kind === "overview"
                    ? (overviewTabRootTag(tab) ?? "")
                    : parentFolderName(tab.path)}
                </span>
              )}
              {tab.isDirty && <span className="dirty-dot" title="未保存更改" />}
              {tab.pinned ? (
                <button
                  type="button"
                  className="tab-pin-mark"
                  aria-label="取消固定"
                  title="取消固定"
                  onClick={(e) => {
                    e.stopPropagation();
                    onTogglePin?.(tab.key);
                  }}
                >
                  <Pin size={11} />
                </button>
              ) : (
                <button
                  type="button"
                  className="tab-close-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    onCloseTab(tab.key);
                  }}
                  aria-label={`关闭 ${tab.fileName}`}
                >
                  <X size={12} />
                </button>
              )}
            </div>
          );
        })}
      </div>
      {renderMenu()}
    </>
  );
}

export function sameTabDisplay(a: DocumentSession, b: DocumentSession): boolean {
  return (
    a.key === b.key &&
    a.fileName === b.fileName &&
    a.isDirty === b.isDirty &&
    a.pinned === b.pinned &&
    a.path === b.path &&
    a.editorKind === b.editorKind &&
    a.kind === b.kind &&
    a.overview?.rootPath === b.overview?.rootPath &&
    a.overview?.relDir === b.overview?.relDir
  );
}

/**
 * Content-only tab state updates (deferred markdown sync, save metadata) do
 * not change what the strip displays; skip re-rendering in that case.
 */
function areTabBarPropsEqual(prev: TabBarProps, next: TabBarProps): boolean {
  if (
    prev.activeKey !== next.activeKey ||
    prev.pane !== next.pane ||
    prev.forceStrip !== next.forceStrip
  ) {
    return false;
  }
  const a = prev.tabs;
  const b = next.tabs;
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!sameTabDisplay(a[i], b[i])) return false;
  }
  return true;
}

export const TabBar = memo(TabBarComponent, areTabBarPropsEqual);
