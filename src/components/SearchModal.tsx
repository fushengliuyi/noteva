import { useEffect, useMemo, useState } from "react";
import { FileSearch, FileText, Search, X } from "lucide-react";
import { ipc } from "../ipc/bridge";
import type { SearchMatch } from "../types/document";
import type { AuthorizedPath, FileNode } from "../types/workspace";

interface SearchModalProps {
  mode: "files" | "content";
  folder: AuthorizedPath | null;
  tree: FileNode[];
  onClose: () => void;
  onSwitchMode: (mode: "files" | "content") => void;
  onSelectFile: (relPath: string, jumpLine?: number) => void;
}

interface FlatFileItem {
  relPath: string;
  name: string;
}

type PinyinModule = typeof import("../core/pinyin");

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

export function SearchModal({
  mode,
  folder,
  tree,
  onClose,
  onSwitchMode,
  onSelectFile,
}: SearchModalProps) {
  const [query, setQuery] = useState("");
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [textMatches, setTextMatches] = useState<SearchMatch[]>([]);
  const [searching, setSearching] = useState(false);
  const [pinyin, setPinyin] = useState<PinyinModule | null>(null);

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

  const allFiles = useMemo(() => flattenTree(tree), [tree]);

  const matchedFiles = useMemo(() => {
    const q = query.trim();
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
      const score = Math.max(nameScore, pathScore);
      if (score > 0) scored.push({ item, score });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, 40).map((entry) => entry.item);
  }, [allFiles, query, pinyin]);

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

  const commitIndex = (idx: number) => {
    if (mode === "files") {
      const target = matchedFiles[idx];
      if (target) {
        onSelectFile(target.relPath);
        onClose();
      }
    } else {
      const hit = textMatches[idx];
      if (hit) {
        onSelectFile(hit.relPath, hit.line);
        onClose();
      }
    }
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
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
        commitIndex(selectedIdx);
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
            <span>文件速开 (Ctrl+P)</span>
          </button>
          <button
            type="button"
            className={mode === "content" ? "active" : ""}
            onClick={() => onSwitchMode("content")}
          >
            <FileSearch size={14} />
            <span>全文检索 (Ctrl+Shift+F)</span>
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
                ? "输入文件名、路径或拼音（hyjy / huiyijiyao）跳转..."
                : "在已打开的文件夹内搜索文件内容..."
            }
          />
        </div>

        <div className="search-modal-results">
          {mode === "files" ? (
            !folder ? (
              noFolderHint
            ) : matchedFiles.length === 0 ? (
              <div className="panel-empty">没有匹配的文件</div>
            ) : (
              matchedFiles.map((item, idx) => (
                <button
                  key={item.relPath}
                  type="button"
                  className={`search-result-row ${
                    idx === selectedIdx ? "selected" : ""
                  }`}
                  onClick={() => commitIndex(idx)}
                >
                  <span className="result-title">{item.name}</span>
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
                onClick={() => commitIndex(idx)}
              >
                <div className="result-meta-line">
                  <span className="result-title">{hit.relPath}</span>
                  <span className="outline-line">第 {hit.line} 行</span>
                </div>
                <div className="result-preview">{hit.preview}</div>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}