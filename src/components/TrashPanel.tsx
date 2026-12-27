import { isKeyRecording } from "../core/keyRecording";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  FileText,
  Folder,
  RefreshCw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { chooseAction, confirmAction } from "./ConfirmDialog";
import { compactPath, parentDirOf } from "../core/paths";
import { errorCodeOf } from "../core/symlinkPresentation";
import { pushToast } from "../core/toastStore";
import {
  filterAndSortTrash,
  formatTrashDeletedAt,
  formatTrashSize,
  trashErrorMessage,
  trashRemainingLabel,
  type TrashSortOrder,
} from "../core/trashUtils";
import { ipc } from "../ipc/bridge";
import type {
  RestoreTrashPayload,
  TrashEntry,
  TrashRetentionDays,
} from "../ipc/commands";
import type { AuthorizedPath } from "../types/workspace";

interface TrashPanelProps {
  open: boolean;
  onClose: () => void;
  retentionDays: TrashRetentionDays;
  onRetentionDaysChange: (days: TrashRetentionDays) => void;
  /** Increment when a sidebar deletion succeeds while the panel is open. */
  refreshKey?: number;
  onFolderOpened?: (folder: AuthorizedPath) => void | Promise<void>;
  onRestored: (
    payload: RestoreTrashPayload,
    targetDir: string | null,
  ) => void | Promise<void>;
}

type BusyState =
  | { kind: "restore"; id: string }
  | { kind: "purge"; id: string }
  | { kind: "empty" }
  | null;

type RestoreChoice = "new-location" | "open-original" | "cancel";

export function TrashPanel({
  open,
  onClose,
  retentionDays,
  onRetentionDaysChange,
  refreshKey = 0,
  onFolderOpened,
  onRestored,
}: TrashPanelProps) {
  const titleId = useId();
  const searchRef = useRef<HTMLInputElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const busyRef = useRef<BusyState>(null);
  const retentionBusyRef = useRef(false);

  const [entries, setEntries] = useState<TrashEntry[]>([]);
  const [retention, setRetention] =
    useState<TrashRetentionDays>(retentionDays);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [sortOrder, setSortOrder] = useState<TrashSortOrder>("newest");
  const [busy, setBusyState] = useState<BusyState>(null);
  const [retentionBusy, setRetentionBusyState] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const setBusy = useCallback((next: BusyState) => {
    busyRef.current = next;
    setBusyState(next);
  }, []);
  const setRetentionBusy = useCallback((next: boolean) => {
    retentionBusyRef.current = next;
    setRetentionBusyState(next);
  }, []);
  const isBusy = useCallback(
    () => busyRef.current !== null || retentionBusyRef.current,
    [],
  );

  useEffect(() => {
    setRetention(retentionDays);
  }, [retentionDays]);

  useEffect(() => {
    if (!open) return;
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const focusTimer = window.setTimeout(() => searchRef.current?.focus(), 0);
    return () => {
      window.clearTimeout(focusTimer);
      const previous = previousFocusRef.current;
      if (previous && previous.isConnected) previous.focus();
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, [open]);

  const loadTrash = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [list, settings] = await Promise.all([
        ipc.listTrash(),
        ipc.getTrashSettings(),
      ]);
      setEntries(list);
      setRetention(settings.retentionDays);
      onRetentionDaysChange(settings.retentionDays);
    } catch (err) {
      setLoadError(trashErrorMessage(err, "加载回收站失败"));
    } finally {
      setLoading(false);
    }
  }, [onRetentionDaysChange]);

  useEffect(() => {
    if (!open) return;
    void loadTrash();
  }, [open, refreshKey, loadTrash]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (isKeyRecording()) return;
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) {
        return;
      }
      // A confirm/choice dialog is layered above the panel and owns Escape.
      if (document.querySelector(".confirm-dialog")) return;
      if (isBusy()) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isBusy, open, onClose]);

  const busyNow = busy !== null || retentionBusy;
  const totalBytes = useMemo(
    () => entries.reduce((sum, entry) => sum + entry.sizeBytes, 0),
    [entries],
  );
  const visibleEntries = useMemo(
    () => filterAndSortTrash(entries, query, sortOrder),
    [entries, query, sortOrder],
  );

  const handleRetentionChange = async (raw: string) => {
    if (busyRef.current || retentionBusyRef.current) return;
    const next: TrashRetentionDays =
      raw === "never" ? null : (Number(raw) as TrashRetentionDays);
    const previous = retention;
    setRetention(next);
    setRetentionBusy(true);
    try {
      const saved = await ipc.setTrashSettings(next);
      setRetention(saved.retentionDays);
      onRetentionDaysChange(saved.retentionDays);
      pushToast({
        message:
          saved.retentionDays === null
            ? "已设为不自动清理"
            : `已设为保留 ${saved.retentionDays} 天`,
        type: "success",
      });
      try {
        setEntries(await ipc.listTrash());
      } catch (err) {
        console.warn("刷新回收站列表失败", err);
      }
    } catch (err) {
      setRetention(previous);
      pushToast({
        message: trashErrorMessage(err, "操作失败"),
        type: "error",
      });
    } finally {
      setRetentionBusy(false);
    }
  };

  const handlePurge = async (entry: TrashEntry) => {
    if (busyRef.current) return;
    const confirmed = await confirmAction({
      title: "彻底删除？",
      message: `将永久删除「${entry.displayName}」，此操作无法恢复。`,
      confirmLabel: "彻底删除",
      destructive: true,
    });
    if (!confirmed || busyRef.current) return;
    setBusy({ kind: "purge", id: entry.id });
    try {
      await ipc.purgeTrash(entry.id);
      setEntries((prev) => prev.filter((item) => item.id !== entry.id));
    } catch (err) {
      pushToast({
        message: trashErrorMessage(err, "操作失败"),
        type: "error",
      });
    } finally {
      setBusy(null);
    }
  };

  const handleEmpty = async () => {
    if (busyRef.current || entries.length === 0) return;
    const count = entries.length;
    const bytes = totalBytes;
    const confirmed = await confirmAction({
      title: "清空回收站？",
      message: `将永久删除回收站中的 ${count} 个条目（共 ${formatTrashSize(bytes)}），此操作无法恢复。卸载 Noteva 不会附带恢复这些文件。`,
      confirmLabel: "清空回收站",
      destructive: true,
    });
    if (!confirmed || busyRef.current) return;
    setBusy({ kind: "empty" });
    try {
      const result = await ipc.emptyTrash();
      if (result.failedCount > 0) {
        pushToast({
          message: `已删除 ${result.purgedCount} 条，${result.failedCount} 条失败`,
          type: "warning",
        });
        try {
          setEntries(await ipc.listTrash());
        } catch (err) {
          console.warn("刷新回收站列表失败", err);
        }
      } else {
        setEntries([]);
      }
    } catch (err) {
      pushToast({
        message: trashErrorMessage(err, "操作失败"),
        type: "error",
      });
    } finally {
      setBusy(null);
    }
  };

  const handleRestore = async (entry: TrashEntry) => {
    if (busyRef.current) return;
    setBusy({ kind: "restore", id: entry.id });
    try {
      let payload: RestoreTrashPayload | null = null;
      let targetDir: string | null = null;
      try {
        payload = await ipc.restoreTrash(entry.id, null);
      } catch (firstErr) {
        const code = errorCodeOf(firstErr);
        if (code !== "TRASH_PARENT_MISSING" && code !== "TRASH_NOT_AUTHORIZED") {
          throw firstErr;
        }
        const reason =
          code === "TRASH_PARENT_MISSING"
            ? "原位置文件夹已不存在。"
            : "Noteva 尚未获得原位置的访问授权。";
        const actions: Array<{
          value: RestoreChoice;
          label: string;
          tone?: "primary";
        }> = [{ value: "new-location", label: "选择新位置…", tone: "primary" }];
        if (code === "TRASH_NOT_AUTHORIZED") {
          actions.push({ value: "open-original", label: "打开原文件夹…" });
        }
        actions.push({ value: "cancel", label: "取消" });
        const choice = await chooseAction<RestoreChoice>({
          title: "无法还原到原位置",
          message: `${reason}\n可打开原文件夹重新授权，或选择新位置还原。`,
          actions,
        });
        if (!choice || choice === "cancel") return;
        if (choice === "new-location") {
          const dir = await ipc.pickRestoreFolder();
          if (!dir) return;
          targetDir = dir;
          payload = await ipc.restoreTrash(entry.id, dir);
        } else {
          const picked = await ipc.pickOpenFolder();
          if (!picked) return;
          try {
            payload = await ipc.restoreTrash(entry.id, null);
          } catch (retryErr) {
            if (errorCodeOf(retryErr) === "TRASH_NOT_AUTHORIZED") {
              pushToast({
                message:
                  "所选文件夹未包含原位置，请重新选择或使用“选择新位置…”",
                type: "warning",
              });
              return;
            }
            throw retryErr;
          }
          try {
            await onFolderOpened?.(picked);
          } catch (err) {
            console.warn("打开还原后的文件夹失败", err);
          }
        }
      }
      if (!payload) return;
      setEntries((prev) => prev.filter((item) => item.id !== entry.id));
      try {
        await onRestored(payload, targetDir);
      } catch (err) {
        console.warn("刷新还原结果失败", err);
      }
    } catch (err) {
      pushToast({
        message: trashErrorMessage(err, "还原失败"),
        type: "error",
      });
    } finally {
      setBusy(null);
    }
  };

  if (!open) return null;

  return createPortal(
    <div
      className="modal-backdrop"
      onClick={() => {
        if (!isBusy()) onClose();
      }}
    >
      <div
        className={`modal-card trash-modal${busyNow ? " is-busy" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-busy={busyNow}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="trash-header modal-header">
          <div className="modal-title-row">
            <Trash2 size={16} />
            <h3 id={titleId}>回收站</h3>
          </div>
          <div className="trash-header-actions">
            <label className="trash-retention-label">
              <span>保留天数</span>
              <select
                className="trash-retention-select"
                aria-label="保留天数"
                value={retention === null ? "never" : String(retention)}
                disabled={busyNow}
                onChange={(event) => void handleRetentionChange(event.target.value)}
              >
                <option value="7">7 天</option>
                <option value="30">30 天</option>
                <option value="90">90 天</option>
                <option value="never">不自动清理</option>
              </select>
            </label>
            <button
              type="button"
              className="icon-btn"
              onClick={onClose}
              disabled={busyNow}
              aria-label="关闭"
            >
              <X size={15} />
            </button>
          </div>
        </div>

        <div className="trash-toolbar">
          <div className="trash-search">
            <Search size={14} />
            <input
              ref={searchRef}
              type="search"
              placeholder="搜索文件名或原位置"
              aria-label="搜索回收站"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
          <div className="trash-sort" role="group" aria-label="排序">
            <button
              type="button"
              className={sortOrder === "newest" ? "active" : ""}
              aria-pressed={sortOrder === "newest"}
              onClick={() => setSortOrder("newest")}
            >
              删除时间：最新在前
            </button>
            <button
              type="button"
              className={sortOrder === "oldest" ? "active" : ""}
              aria-pressed={sortOrder === "oldest"}
              onClick={() => setSortOrder("oldest")}
            >
              最早在前
            </button>
          </div>
          <div className="trash-toolbar-end">
            <span className="trash-stats">
              共 {entries.length} 项 · 共 {formatTrashSize(totalBytes)}
            </span>
            <button
              type="button"
              className="danger-btn trash-empty-btn"
              disabled={busyNow || loading || entries.length === 0}
              onClick={() => void handleEmpty()}
            >
              {busy?.kind === "empty" ? "正在清空…" : "清空回收站"}
            </button>
          </div>
        </div>

        <div className="trash-list">
          {loading ? (
            <div className="trash-state" role="status">
              <RefreshCw size={16} className="spin" />
              <span>正在加载回收站…</span>
            </div>
          ) : loadError ? (
            <div className="trash-state trash-error">
              <span>{loadError}</span>
              <button
                type="button"
                className="trash-retry-btn"
                onClick={() => void loadTrash()}
              >
                重试
              </button>
            </div>
          ) : entries.length === 0 ? (
            <div className="trash-state trash-empty">
              <Trash2 size={24} />
              <strong>回收站是空的</strong>
              <span>
                在侧栏删除的文件和文件夹会暂存在这里，可以还原或彻底删除。
              </span>
            </div>
          ) : visibleEntries.length === 0 ? (
            <div className="trash-state trash-empty">
              <strong>没有匹配的条目</strong>
              <button
                type="button"
                className="trash-clear-search"
                onClick={() => setQuery("")}
              >
                清除搜索
              </button>
            </div>
          ) : (
            visibleEntries.map((entry) => {
              const parent = parentDirOf(entry.originalPath);
              const remaining = trashRemainingLabel(entry.expiresAt, now);
              const remainingClass =
                entry.expiresAt === null
                  ? " never"
                  : remaining === "已过期"
                    ? " expired"
                    : remaining === "不足 1 天"
                      ? " soon"
                      : "";
              const restoring =
                busy?.kind === "restore" && busy.id === entry.id;
              const purging = busy?.kind === "purge" && busy.id === entry.id;
              return (
                <div
                  key={entry.id}
                  className={`trash-row${entry.payloadMissing ? " is-missing" : ""}`}
                >
                  <span className="trash-row-icon" aria-hidden="true">
                    {entry.kind === "dir" ? (
                      <Folder size={17} />
                    ) : (
                      <FileText size={17} />
                    )}
                  </span>
                  <div className="trash-row-main">
                    <div className="trash-row-title-line">
                      <span
                        className="trash-row-name"
                        title={entry.originalPath}
                      >
                        {entry.displayName}
                      </span>
                      {entry.payloadMissing && (
                        <span className="trash-badge danger">文件内容缺失</span>
                      )}
                      {!entry.canRestoreInPlace && !entry.payloadMissing && (
                        <span className="trash-badge subtle">需选择位置</span>
                      )}
                    </div>
                    <div
                      className="trash-row-location"
                      title={entry.originalPath}
                    >
                      {compactPath(parent || entry.originalPath)}
                    </div>
                    <div className="trash-row-meta">
                      <span>
                        删除于 {formatTrashDeletedAt(entry.deletedAt)}
                      </span>
                      <span className={`trash-remaining${remainingClass}`}>
                        {remaining}
                      </span>
                      <span>
                        {formatTrashSize(entry.sizeBytes)}
                        {entry.kind === "dir"
                          ? ` · ${entry.childCount} 个文件`
                          : ""}
                      </span>
                    </div>
                  </div>
                  <div className="trash-row-actions">
                    <button
                      type="button"
                      className="trash-restore-btn"
                      disabled={busyNow || entry.payloadMissing}
                      title={
                        entry.payloadMissing
                          ? "文件内容缺失，无法还原"
                          : "还原到原位置"
                      }
                      onClick={() => void handleRestore(entry)}
                    >
                      {restoring ? "正在还原…" : "还原"}
                    </button>
                    <button
                      type="button"
                      className="trash-purge-btn"
                      disabled={busyNow}
                      onClick={() => void handlePurge(entry)}
                    >
                      {purging ? "正在删除…" : "彻底删除"}
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>

        <div className="trash-footer">
          回收站保存在本机 Noteva 数据目录（AppData）中。卸载 Noteva
          不会附带恢复这里的文件；超过保留天数的条目会自动永久删除。
        </div>
      </div>
    </div>,
    document.body,
  );
}
