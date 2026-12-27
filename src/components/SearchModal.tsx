import { isKeyRecording } from "../core/keyRecording";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { FileSearch, FileText, Hash, Search, X } from "lucide-react";
import { labelWithShortcut } from "../app/keybindingHints";
import {
  resolveSearchResultOpenIntent,
  searchResultOpenOptions,
  type SearchResultOpenOptions,
} from "../core/linkOpenAction";
import { joinFolderPath } from "../core/paths";
import { splitHighlightSegments } from "../core/searchHighlight";
import {
  extractTags,
  parseTagFilter,
  tagMatchesQuery,
  tagsMatchQuery,
} from "../core/tags";
import { ipc } from "../ipc/bridge";
import type { SearchMatch } from "../types/document";
import type {
  AuthorizedPath,
  FileNode,
  RecentFile,
} from "../types/workspace";

interface SearchModalProps {
  mode: "files" | "content";
  folder: AuthorizedPath | null;
  tree: FileNode[];
  /** Open tabs, searched even when no folder is open. */
  tabs: Array<{
    key: string;
    path: string | null;
    fileName: string;
    content?: string;
  }>;
  recentFiles: RecentFile[];
  /** Pre-filled query (e.g. `#tag` after clicking a tag pill). */
  initialQuery?: string;
  quickOpenShortcut?: string | null;
  fullTextShortcut?: string | null;
  onClose: () => void;
  onSwitchMode: (mode: "files" | "content") => void;
  onSelectFile: (
    relPath: string,
    jumpLine?: number,
    keyword?: string,
    options?: SearchResultOpenOptions,
  ) => void;
  onSelectAbsolutePath: (
    path: string,
    options?: SearchResultOpenOptions,
  ) => void;
  /** Switch to an already-open tab (including untitled buffers). */
  onSelectTabKey: (
    key: string,
    options?: SearchResultOpenOptions,
  ) => void;
}

interface FlatFileItem {
  /** Relative path inside the open folder, or the absolute path for tabs/recent. */
  relPath: string;
  name: string;
  absPath?: string;
  /** Present for already-open tabs; untitled buffers have no absPath. */
  tabKey?: string;
  contentKey?: string;
  badge?: "已打开" | "最近";
  /** Ranking bonus so open tabs and recents win over unrelated folder files. */
  boost?: number;
  /** Tags indexed from frontmatter and body `#tag` mentions. */
  tags?: string[];
}

type PinyinModule = typeof import("../core/pinyin");
type TagCount = { tag: string; count: number };

// The pinyin table is ~43 KB; load it as a separate chunk the first time quick
// open is used, and share the promise across modal opens.
let pinyinModulePromise: Promise<PinyinModule> | null = null;
function loadPinyin(): Promise<PinyinModule> {
  pinyinModulePromise ??= import("../core/pinyin");
  return pinyinModulePromise;
}

function flattenTree(nodes: FileNode[]): FlatFileItem[] {
  const out: FlatFileItem[] = [];
  const walk = (list: FileNode[]) => {
    for (const node of list) {
      if (!node.isDir) {
        out.push({ relPath: node.relPath, name: node.name });
      } else if (node.children) {
        walk(node.children);
      }
    }
  };
  walk(nodes);
  return out;
}

const normalizeKey = (path: string) => path.replace(/\\/g, "/").toLowerCase();
const tabContentKey = (tab: { key: string; path: string | null }) =>
  tab.path ? normalizeKey(tab.path) : `untitled:${tab.key}`;
const isMarkdownName = (name: string) => /\.(?:md|markdown)$/i.test(name);

export function SearchModal({
  mode,
  folder,
  tree,
  tabs,
  recentFiles,
  initialQuery = "",
  quickOpenShortcut = null,
  fullTextShortcut = null,
  onClose,
  onSwitchMode,
  onSelectFile,
  onSelectAbsolutePath,
  onSelectTabKey,
}: SearchModalProps) {
  const [query, setQuery] = useState(initialQuery);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [textMatches, setTextMatches] = useState<SearchMatch[]>([]);
  const [searching, setSearching] = useState(false);
  const [pinyin, setPinyin] = useState<PinyinModule | null>(null);
  const [diskTags, setDiskTags] = useState<Record<string, string[]>>({});
  const resultsRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    loadPinyin()
      .then((mod) => {
        if (!cancelled) setPinyin(mod);
      })
      .catch(() => {
        // Without the table, quick open falls back to literal matching.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Live contents of open tabs, used for instant tag indexing/updates.
  const tabContents = useMemo(() => {
    const map = new Map<string, string>();
    for (const tab of tabs) {
      map.set(tabContentKey(tab), tab.content ?? "");
    }
    return map;
  }, [tabs]);

  // Open tabs and recently opened files stay reachable in single-file mode.
  const baseFiles = useMemo(() => {
    const out: FlatFileItem[] = [];
    const seen = new Set<string>();
    for (const tab of tabs) {
      const key = tabContentKey(tab);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        relPath: tab.path ?? tab.fileName,
        name: tab.fileName,
        absPath: tab.path ?? undefined,
        tabKey: tab.key,
        contentKey: key,
        badge: "已打开",
        boost: 20,
      });
    }
    for (const recent of recentFiles) {
      const key = normalizeKey(recent.path);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        relPath: recent.path,
        name: recent.fileName,
        absPath: recent.path,
        badge: "最近",
        boost: 10,
      });
    }
    if (folder) {
      for (const item of flattenTree(tree)) {
        const abs = joinFolderPath(folder.path, item.relPath);
        if (seen.has(normalizeKey(abs))) continue;
        out.push(item);
      }
    }
    return out;
  }, [tabs, recentFiles, tree, folder]);

  const absPathOf = (item: FlatFileItem): string | null => {
    if (item.absPath) return item.absPath;
    if (folder) return joinFolderPath(folder.path, item.relPath);
    return null;
  };

  // Index frontmatter + body tags for the open folder's Markdown files. Open
  // tabs use their live buffer; everything else is read lazily in parallel.
  useEffect(() => {
    let cancelled = false;
    const missing: Array<{ key: string; abs: string }> = [];
    for (const item of baseFiles) {
      if (item.tabKey || !isMarkdownName(item.name)) continue;
      const abs = absPathOf(item);
      if (!abs) continue;
      const key = normalizeKey(abs);
      if (tabContents.has(key)) continue;
      if (key in diskTags) continue;
      missing.push({ key, abs });
    }
    if (missing.length === 0) return;
    let cursor = 0;
    const found: Record<string, string[]> = {};
    const worker = async () => {
      for (;;) {
        if (cancelled) return;
        const index = cursor;
        cursor += 1;
        if (index >= missing.length) return;
        const { key, abs } = missing[index];
        try {
          const doc = await ipc.readDocument(abs);
          if (cancelled) return;
          found[key] = extractTags(doc.content ?? "");
        } catch {
          found[key] = [];
        }
        if (Object.keys(found).length % 12 === 0) {
          setDiskTags((prev) => ({ ...prev, ...found }));
        }
      }
    };
    const concurrency = Math.min(6, missing.length);
    void Promise.all(Array.from({ length: concurrency }, () => worker())).then(
      () => {
        if (!cancelled) setDiskTags((prev) => ({ ...prev, ...found }));
      },
    );
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [baseFiles, folder, tabContents, diskTags]);

  const allFiles = useMemo(() => {
    const readTags = (item: FlatFileItem): string[] => {
      if (item.contentKey && tabContents.has(item.contentKey)) {
        return extractTags(tabContents.get(item.contentKey) ?? "");
      }
      const abs = absPathOf(item);
      if (!abs) return [];
      const key = normalizeKey(abs);
      const live = tabContents.get(key);
      if (live !== undefined) return extractTags(live);
      return diskTags[key] ?? [];
    };
    return baseFiles.map((item) => ({
      ...item,
      tags: isMarkdownName(item.name) ? readTags(item) : [],
    }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [baseFiles, tabContents, diskTags, folder]);

  const allTags = useMemo<TagCount[]>(() => {
    const counts = new Map<string, { tag: string; count: number }>();
    for (const item of allFiles) {
      for (const tag of item.tags ?? []) {
        const key = tag.toLowerCase();
        const existing = counts.get(key);
        if (existing) existing.count += 1;
        else counts.set(key, { tag, count: 1 });
      }
    }
    return Array.from(counts.values()).sort(
      (a, b) => b.count - a.count || a.tag.localeCompare(b.tag),
    );
  }, [allFiles]);

  const tagFilter = parseTagFilter(query);
  const tagQuery = tagFilter?.query ?? "";
  const tagFiltering = tagFilter !== null && tagQuery.length > 0;
  const showTagSuggestions =
    mode === "files" &&
    (query.trim() === "" ||
      query.trim().startsWith("#") ||
      /^tag:/i.test(query.trim()));
  const suggestedTags = useMemo(() => {
    if (!showTagSuggestions) return [];
    if (!tagQuery) return allTags.slice(0, 12);
    return allTags
      .filter((entry) => tagMatchesQuery(entry.tag, tagQuery))
      .slice(0, 12);
  }, [showTagSuggestions, tagQuery, allTags]);

  const matchedFiles = useMemo(() => {
    const q = query.trim();
    if (tagFiltering) {
      return allFiles
        .filter((item) => tagsMatchQuery(item.tags ?? [], tagQuery))
        .slice(0, 60);
    }
    if (!q) return allFiles.slice(0, 40);
    if (!pinyin) {
      const lower = q.toLowerCase();
      return allFiles
        .filter(
          (item) =>
            item.name.toLowerCase().includes(lower) ||
            item.relPath.toLowerCase().includes(lower),
        )
        .slice(0, 40);
    }
    const scored: Array<{ item: FlatFileItem; score: number }> = [];
    for (const item of allFiles) {
      const nameScore = pinyin.pinyinMatchScore(q, item.name);
      // Matches on the path (folders included) rank slightly below name hits.
      const pathScore = pinyin.pinyinMatchScore(q, item.relPath) * 0.8;
      const score = Math.max(nameScore, pathScore) + (item.boost ?? 0);
      if (score > (item.boost ?? 0)) scored.push({ item, score });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, 40).map((entry) => entry.item);
  }, [allFiles, query, pinyin, tagFiltering, tagQuery]);

  useEffect(() => {
    setSelectedIdx(0);
  }, [query, mode]);

  useEffect(() => {
    if (mode !== "content") {
      setSearching(false);
      return;
    }
    const trimmed = query.trim();
    if (!trimmed || !folder) {
      setTextMatches([]);
      setSearching(false);
      return;
    }
    // A slower request for an older query must not overwrite results for the
    // current one, and must not touch state after the modal closed.
    let cancelled = false;
    const timer = window.setTimeout(() => {
      setSearching(true);
      void ipc
        .searchFolder(folder.path, trimmed)
        .then((res) => {
          if (!cancelled) setTextMatches(res);
        })
        .catch(() => {
          if (!cancelled) setTextMatches([]);
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [mode, query, folder]);

  const itemCount =
    mode === "files" ? matchedFiles.length : textMatches.length;

  const commitIndex = (idx: number, options?: SearchResultOpenOptions) => {
    if (mode === "files") {
      const target = matchedFiles[idx];
      if (target) {
        if (target.tabKey) {
          onSelectTabKey(target.tabKey, options);
        } else if (target.absPath) {
          onSelectAbsolutePath(target.absPath, options);
        } else {
          onSelectFile(target.relPath, undefined, undefined, options);
        }
        onClose();
      }
    } else {
      const hit = textMatches[idx];
      if (hit) {
        onSelectFile(hit.relPath, hit.line, query.trim(), options);
        onClose();
      }
    }
  };

  /** Left click (optionally Ctrl/Cmd split) or middle click (background tab). */
  const openResultFromPointer = (idx: number, event: ReactMouseEvent) => {
    const options = searchResultOpenOptions(
      resolveSearchResultOpenIntent({
        button: event.button,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
      }),
    );
    commitIndex(idx, options);
  };

  const openResultFromMiddleButton = (idx: number, event: ReactMouseEvent) => {
    if (event.button !== 1) return;
    event.preventDefault();
    commitIndex(idx, searchResultOpenOptions("background"));
  };

  // Suppress the browser's middle-click autoscroll before auxclick fires.
  const guardMiddleMouseDown = (event: ReactMouseEvent) => {
    if (event.button === 1) event.preventDefault();
  };

  useEffect(() => {
    const selected = resultsRef.current?.querySelector(
      ".search-result-row.selected",
    );
    if (selected && typeof selected.scrollIntoView === "function") {
      selected.scrollIntoView({ block: "nearest" });
    }
  }, [selectedIdx, itemCount, mode]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isKeyRecording()) return;
      // Let the IME own Enter/arrows while composing Chinese input.
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "ArrowDown" && itemCount > 0) {
        e.preventDefault();
        setSelectedIdx((prev) => (prev + 1) % itemCount);
      } else if (e.key === "ArrowUp" && itemCount > 0) {
        e.preventDefault();
        setSelectedIdx((prev) => (prev - 1 + itemCount) % itemCount);
      } else if (e.key === "Enter" && itemCount > 0) {
        e.preventDefault();
        commitIndex(
          selectedIdx,
          searchResultOpenOptions(
            resolveSearchResultOpenIntent({
              ctrlKey: e.ctrlKey,
              metaKey: e.metaKey,
            }),
          ),
        );
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [itemCount, selectedIdx, mode, matchedFiles, textMatches]);

  const noFolderHint = (
    <div className="panel-empty">打开一个文件夹后即可使用此功能</div>
  );

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card search-modal" onClick={(e) => e.stopPropagation()}>
        <div className="search-modal-tabs">
          <button
            type="button"
            className={mode === "files" ? "active" : ""}
            onClick={() => onSwitchMode("files")}
          >
            <FileText size={14} />
            <span>{labelWithShortcut("文件速开", quickOpenShortcut)}</span>
          </button>
          <button
            type="button"
            className={mode === "content" ? "active" : ""}
            onClick={() => onSwitchMode("content")}
          >
            <FileSearch size={14} />
            <span>{labelWithShortcut("全文检索", fullTextShortcut)}</span>
          </button>
          <button type="button" className="icon-btn right" onClick={onClose}>
            <X size={15} />
          </button>
        </div>

        <div className="search-modal-input">
          <Search size={15} />
          <input
            type="text"
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={
              mode === "files"
                ? "输入文件名、拼音，或 #标签 / tag:标签 筛选..."
                : "在已打开的文件夹内搜索文件内容..."
            }
          />
        </div>

        {mode === "files" && showTagSuggestions && (
          <div className="tag-suggest-row">
            <span className="tag-suggest-label">
              <Hash size={12} />
              标签
            </span>
            {suggestedTags.length === 0 ? (
              <span className="tag-suggest-empty">文档中暂无标签</span>
            ) : (
              suggestedTags.map(({ tag, count }) => (
                <button
                  key={tag}
                  type="button"
                  className={`tag-suggest-chip${
                    tagQuery && tag.toLowerCase() === tagQuery.toLowerCase()
                      ? " active"
                      : ""
                  }`}
                  onClick={() => setQuery(`#${tag}`)}
                >
                  #{tag}
                  <em>{count}</em>
                </button>
              ))
            )}
          </div>
        )}

        <div className="search-modal-results" ref={resultsRef}>
          {mode === "files" ? (
            matchedFiles.length === 0 ? (
              <div className="panel-empty">
                {tagFiltering
                  ? "没有带该标签的文档"
                  : query.trim()
                    ? "没有匹配的文件"
                    : "没有已打开或最近的文件"}
              </div>
            ) : (
              matchedFiles.map((item, idx) => (
                <button
                  key={item.contentKey ?? item.relPath}
                  type="button"
                  className={`search-result-row ${
                    idx === selectedIdx ? "selected" : ""
                  }`}
                  onMouseDown={guardMiddleMouseDown}
                  onClick={(event) => openResultFromPointer(idx, event)}
                  onAuxClick={(event) =>
                    openResultFromMiddleButton(idx, event)
                  }
                >
                  <span className="result-title">
                    {item.name}
                    {item.badge && (
                      <em className="result-badge">{item.badge}</em>
                    )}
                    {item.tags && item.tags.length > 0 && (
                      <span className="result-tags">
                        {item.tags.slice(0, 3).map((tag) => (
                          <span key={tag} className="result-tag">
                            #{tag}
                          </span>
                        ))}
                      </span>
                    )}
                  </span>
                  <span className="result-sub">{item.relPath}</span>
                </button>
              ))
            )
          ) : !folder ? (
            noFolderHint
          ) : searching ? (
            <div className="panel-empty">正在检索本地文件...</div>
          ) : query.trim().length === 0 ? (
            <div className="panel-empty">输入关键词开始本地极速全文检索</div>
          ) : textMatches.length === 0 ? (
            <div className="panel-empty">未找到匹配内容</div>
          ) : (
            textMatches.map((hit, idx) => (
              <button
                key={`${hit.relPath}:${hit.line}:${idx}`}
                type="button"
                className={`search-result-row column ${
                  idx === selectedIdx ? "selected" : ""
                }`}
                onMouseDown={guardMiddleMouseDown}
                onClick={(event) => openResultFromPointer(idx, event)}
                onAuxClick={(event) =>
                  openResultFromMiddleButton(idx, event)
                }
              >
                <div className="result-meta-line">
                  <span className="result-title">{hit.relPath}</span>
                  <span className="outline-line">第 {hit.line} 行</span>
                </div>
                <div className="result-preview">
                  {splitHighlightSegments(hit.preview, query).map((seg, segIdx) =>
                    seg.match ? (
                      <mark key={segIdx} className="search-hit">
                        {seg.text}
                      </mark>
                    ) : (
                      <span key={segIdx}>{seg.text}</span>
                    ),
                  )}
                </div>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
