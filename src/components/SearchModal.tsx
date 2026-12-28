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
import { findRootForPath, rootKeyOf } from "../core/folderRoots";
import { joinFolderPath } from "../core/paths";
import { splitHighlightSegments } from "../core/searchHighlight";
import {
  extractTags,
  parseTagFilter,
  tagMatchesQuery,
  tagsMatchQuery,
} from "../core/tags";
import { ipc } from "../ipc/bridge";
import type { SearchMatch, SearchScope } from "../types/document";
import type { FileNode, RecentFile } from "../types/workspace";

export interface SearchRoot {
  /** Root identity (`rootKeyOf(root.path)`). */
  key: string;
  /** Absolute folder path. */
  path: string;
  /** Display name. */
  name: string;
  /** Current scanned tree for this root. */
  tree: FileNode[];
}

export interface SearchResultTarget {
  rootKey?: string;
  /** Relative path inside the owning root. */
  relPath?: string;
  /** Absolute path is always provided so the caller can open the file directly. */
  absPath: string;
  line?: number;
  keyword?: string;
}

export interface SearchModalProps {
  mode: "files" | "content";
  /** Roots in display order (pinned first) — App passes `sortRootsForDisplay`. */
  roots: SearchRoot[];
  activeRootKey: string | null;
  scope: SearchScope;
  onScopeChange: (scope: SearchScope) => void;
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
  /** Open any result (file hit, content hit, opened tab, recent file). */
  onSelectResult: (
    target: SearchResultTarget,
    options?: SearchResultOpenOptions,
  ) => void;
  /** Switch to an already-open tab (including untitled buffers). */
  onSelectTabKey: (
    key: string,
    options?: SearchResultOpenOptions,
  ) => void;
}

interface FlatFileItem {
  /** Relative path inside the owning root, or the absolute path for tabs/recent. */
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
  /** Owning root for folder files (absent on tab/recent items). */
  rootKey?: string;
  rootName?: string;
}

interface ContentHit extends SearchMatch {
  rootKey: string;
  rootName: string;
}

interface ContentState {
  hits: ContentHit[];
  failed: string[];
  truncated: boolean;
}

const EMPTY_CONTENT_STATE: ContentState = {
  hits: [],
  failed: [],
  truncated: false,
};

/** Display cap for merged content-search results across roots. */
const MAX_CONTENT_HITS = 300;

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

function flattenRootTree(root: SearchRoot): FlatFileItem[] {
  return flattenTree(root.tree).map((item) => ({
    ...item,
    absPath: joinFolderPath(root.path, item.relPath),
    rootKey: root.key,
    rootName: root.name,
  }));
}

const normalizeKey = (path: string) => path.replace(/\\/g, "/").toLowerCase();
const tabContentKey = (tab: { key: string; path: string | null }) =>
  tab.path ? normalizeKey(tab.path) : `untitled:${tab.key}`;
const isMarkdownName = (name: string) => /\.(?:md|markdown)$/i.test(name);

export function SearchModal({
  mode,
  roots,
  activeRootKey,
  scope,
  onScopeChange,
  tabs,
  recentFiles,
  initialQuery = "",
  quickOpenShortcut = null,
  fullTextShortcut = null,
  onClose,
  onSwitchMode,
  onSelectResult,
  onSelectTabKey,
}: SearchModalProps) {
  const [query, setQuery] = useState(initialQuery);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [contentState, setContentState] =
    useState<ContentState>(EMPTY_CONTENT_STATE);
  const [searching, setSearching] = useState(false);
  const [pinyin, setPinyin] = useState<PinyinModule | null>(null);
  const [diskTags, setDiskTags] = useState<Record<string, string[]>>({});
  const resultsRef = useRef<HTMLDivElement | null>(null);

  const rootsRef = useRef(roots);
  rootsRef.current = roots;
  const searchSeqRef = useRef(0);
  const lastContentQueryRef = useRef<string | null>(null);

  const isMultiRoot = roots.length >= 2;
  const activeRoot = useMemo(
    () => roots.find((root) => root.key === activeRootKey) ?? roots[0] ?? null,
    [roots, activeRootKey],
  );
  const effectiveScope: SearchScope = isMultiRoot ? scope : "active";
  const rootsToSearch = useMemo(() => {
    if (!isMultiRoot) return roots;
    if (effectiveScope === "all") return roots;
    return roots.filter((root) => root.key === activeRootKey);
  }, [roots, isMultiRoot, effectiveScope, activeRootKey]);
  const contentRoots = useMemo(() => {
    if (effectiveScope === "all") return roots;
    return activeRoot ? [activeRoot] : [];
  }, [effectiveScope, roots, activeRoot]);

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

  // Open tabs and recently opened files stay globally reachable regardless of
  // the search scope; folder files follow the selected roots.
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
    for (const root of rootsToSearch) {
      for (const item of flattenRootTree(root)) {
        const abs = item.absPath;
        if (!abs) continue;
        // Nested roots surface the same file in more than one tree; keep the
        // deepest owning root only (matches tab/comment ownership rules).
        const owner = findRootForPath(roots, abs);
        if (!owner || owner.key !== root.key) continue;
        const key = normalizeKey(abs);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(item);
      }
    }
    return out;
  }, [tabs, recentFiles, roots, rootsToSearch]);

  const absPathOf = (item: FlatFileItem): string | null =>
    item.absPath ?? null;

  // Index frontmatter + body tags for the searched roots' Markdown files. Open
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
  }, [baseFiles, tabContents, diskTags]);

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
  }, [baseFiles, tabContents, diskTags]);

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
  }, [query, mode, scope]);

  useEffect(() => {
    searchSeqRef.current += 1;
    const seq = searchSeqRef.current;
    const queryChanged =
      lastContentQueryRef.current === null ||
      lastContentQueryRef.current !== query;
    lastContentQueryRef.current = query;
    if (mode !== "content") {
      setContentState(EMPTY_CONTENT_STATE);
      setSearching(false);
      return;
    }
    const trimmed = query.trim();
    if (!trimmed || contentRoots.length === 0) {
      setContentState(EMPTY_CONTENT_STATE);
      setSearching(false);
      return;
    }
    // A slower request for an older query must not overwrite results for the
    // current one, and must not touch state after the modal closed. Query
    // edits debounce; scope/root changes run immediately.
    let cancelled = false;
    const delay = queryChanged ? 180 : 0;
    const timer = window.setTimeout(() => {
      if (cancelled) return;
      setSearching(true);
      setContentState((prev) => ({ ...prev, failed: [] }));
      const requested = contentRoots;
      const tasks = requested.map(async (root) => {
        try {
          const matches = await ipc.searchFolder(root.path, trimmed);
          return { root, ok: true as const, matches };
        } catch {
          return { root, ok: false as const, matches: [] as SearchMatch[] };
        }
      });
      void Promise.all(tasks).then((settled) => {
        if (cancelled || seq !== searchSeqRef.current) return;
        const liveRoots = rootsRef.current;
        const hits: ContentHit[] = [];
        const failed: string[] = [];
        for (const entry of settled) {
          // A root removed while the request was in flight is dropped entirely.
          const current = liveRoots.find((r) => r.key === entry.root.key);
          if (!current) continue;
          if (!entry.ok) {
            failed.push(current.name);
            continue;
          }
          for (const hit of entry.matches) {
            // Attribute each hit to a live root by its reported root path.
            const ownerKey = hit.rootPath ? rootKeyOf(hit.rootPath) : "";
            const owner =
              liveRoots.find((r) => r.key === ownerKey) ??
              roots.find((r) => r.key === ownerKey) ??
              null;
            if (!owner) continue;
            hits.push({ ...hit, rootKey: owner.key, rootName: owner.name });
          }
        }
        const truncated = hits.length > MAX_CONTENT_HITS;
        setContentState({
          hits: truncated ? hits.slice(0, MAX_CONTENT_HITS) : hits,
          failed,
          truncated,
        });
        setSearching(false);
      });
    }, delay);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, query, effectiveScope, roots, contentRoots]);

  const itemCount =
    mode === "files" ? matchedFiles.length : contentState.hits.length;

  const fileKeyOf = (item: FlatFileItem): string =>
    item.contentKey ??
    (item.rootKey ? `${item.rootKey}:${item.relPath}` : item.relPath);

  const commitIndex = (idx: number, options?: SearchResultOpenOptions) => {
    if (mode === "files") {
      const target = matchedFiles[idx];
      if (!target) return;
      if (target.tabKey) {
        onSelectTabKey(target.tabKey, options);
      } else {
        const absPath = absPathOf(target);
        if (!absPath) return;
        onSelectResult(
          {
            rootKey: target.rootKey,
            relPath: target.rootKey ? target.relPath : undefined,
            absPath,
          },
          options,
        );
      }
      onClose();
    } else {
      const hit = contentState.hits[idx];
      if (!hit) return;
      const owner = roots.find((root) => root.key === hit.rootKey);
      if (!owner) return;
      onSelectResult(
        {
          rootKey: owner.key,
          relPath: hit.relPath,
          absPath: joinFolderPath(owner.path, hit.relPath),
          line: hit.line,
          keyword: query.trim(),
        },
        options,
      );
      onClose();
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
  }, [
    itemCount,
    selectedIdx,
    mode,
    matchedFiles,
    contentState.hits,
    roots,
    query,
    scope,
    activeRootKey,
  ]);

  const noRootHint = (
    <div className="panel-empty">打开一个文件夹后即可使用此功能</div>
  );
  const showRootLabel = isMultiRoot;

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

        {isMultiRoot && (
          <div className="search-scope-row" role="radiogroup" aria-label="搜索范围">
            <button
              type="button"
              role="radio"
              aria-checked={effectiveScope === "active"}
              className={`search-scope-btn${
                effectiveScope === "active" ? " active" : ""
              }`}
              onClick={() => onScopeChange("active")}
            >
              当前根（{activeRoot?.name ?? ""}）
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={effectiveScope === "all"}
              className={`search-scope-btn${
                effectiveScope === "all" ? " active" : ""
              }`}
              onClick={() => onScopeChange("all")}
            >
              所有根（{roots.length}）
            </button>
          </div>
        )}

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
                  key={fileKeyOf(item)}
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
                  <span className="result-sub">
                    {showRootLabel && item.rootName && (
                      <>
                        <span className="result-root">{item.rootName}</span>
                        <span className="result-sep"> · </span>
                      </>
                    )}
                    <span className="result-path">{item.relPath}</span>
                  </span>
                </button>
              ))
            )
          ) : contentRoots.length === 0 ? (
            noRootHint
          ) : searching ? (
            <div className="panel-empty">正在检索本地文件...</div>
          ) : query.trim().length === 0 ? (
            <div className="panel-empty">输入关键词开始本地极速全文检索</div>
          ) : (
            <>
              {contentState.failed.length > 0 && (
                <div className="search-warning">
                  部分文件夹检索失败：{contentState.failed.join("、")}
                </div>
              )}
              {contentState.hits.length === 0 ? (
                <div className="panel-empty">未找到匹配内容</div>
              ) : (
                <>
                  {contentState.hits.map((hit, idx) => (
                    <button
                      key={`${hit.rootKey}:${hit.relPath}:${hit.line}:${idx}`}
                      type="button"
                      className={`search-result-row column ${
                        idx === selectedIdx ? "selected" : ""
                      }`}
                      onMouseDown={guardMiddleMouseDown}
                      onClick={(event) =>
                        openResultFromPointer(idx, event)
                      }
                      onAuxClick={(event) =>
                        openResultFromMiddleButton(idx, event)
                      }
                    >
                      <div className="result-meta-line">
                        {showRootLabel && (
                          <>
                            <span className="result-root">{hit.rootName}</span>
                            <span className="result-sep"> · </span>
                          </>
                        )}
                        <span className="result-title">{hit.relPath}</span>
                        <span className="outline-line">第 {hit.line} 行</span>
                      </div>
                      <div className="result-preview">
                        {splitHighlightSegments(hit.preview, query).map(
                          (seg, segIdx) =>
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
                  ))}
                  {contentState.truncated && (
                    <div className="search-truncated">结果已截断</div>
                  )}
                </>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
