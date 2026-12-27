/**
 * Document template picker (#63). A portal modal that lists built-in templates
 * plus the `.md` files directly inside the opened root's top-level `模板/`
 * folder, previews the rendered result against the title being typed, predicts
 * the collision-free file name, and hands the final request to
 * `useNotevaApp.handleCreateFromTemplate`. All disk work, tabs, toasts and
 * errors after creation live in the hook; this component only closes on
 * success and shows inline failures in place.
 */
import { isKeyRecording } from "../core/keyRecording";
import {
  useDeferredValue,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { AlertCircle, FilePlus2, RefreshCw, X } from "lucide-react";
import { BUILTIN_TEMPLATES } from "../core/builtinTemplates";
import { renderNotePreviewHtml } from "../core/notePreview";
import { parentDirOf } from "../core/paths";
import {
  listTemplateTargets,
  renderTemplateContent,
  selectFolderTemplates,
  TEMPLATE_FOLDER_NAME,
  templateCreateErrorText,
  uniqueTemplateFileName,
  validateTemplateTitle,
} from "../core/template";
import { ipc } from "../ipc/bridge";
import type { AuthorizedPath, FileNode } from "../types/workspace";

export interface TemplateCreateRequest {
  /** Trimmed title that passed `validateTemplateTitle`. */
  title: string;
  /** `buildTemplateFileName(title)`; predicted name, Rust stays authoritative. */
  fileName: string;
  /** `""` = folder root; always `""` when no folder is open. */
  targetRelDir: string;
  /** `renderTemplateContent` output rendered at the moment of confirmation. */
  content: string;
  templateId: string;
  templateName: string;
}

export type TemplateCreateOutcome =
  | { ok: true; message?: string }
  | { ok: false; message: string };

export interface TemplatePickerModalProps {
  folder: AuthorizedPath | null;
  tree: FileNode[];
  activePath: string | null;
  refreshFolder: (rootPath: string) => Promise<void>;
  onClose: () => void;
  onCreate: (request: TemplateCreateRequest) => Promise<TemplateCreateOutcome>;
}

type PreviewMode = "preview" | "source";
type SourceEntry =
  | { status: "loading" }
  | { status: "ready"; content: string }
  | { status: "failed" };
type SourceStatus = SourceEntry["status"];

interface PickerItem {
  kind: "builtin" | "folder";
  id: string;
  name: string;
  /** Built-in description or `模板/<fileName>` for folder templates. */
  description: string;
  /** Known content for built-ins; folder templates load on demand. */
  content: string;
  relPath: string | null;
  absPath: string | null;
}

const FOLDER_READ_FAILED_TEXT =
  "无法读取此模板：仅支持 256 KiB 以内的 UTF-8 Markdown 文件";
const EMPTY_TEMPLATE_HINT = "把 .md 文件放进此文件夹即可作为模板";
const MISSING_TEMPLATE_FOLDER_HINT =
  "未找到「模板」文件夹（在根目录新建 `模板` 文件夹）";
const NO_FOLDER_HINT =
  "未打开文件夹：将创建未命名缓冲，首次保存时再选择位置";
const LOADING_TEMPLATE_TEXT = "正在读取模板…";
/** PRD §7.6 wording for the modal's own name-preview exhaustion guard. */
const PREVIEW_NAME_EXHAUSTED_TEXT = "目标位置同名文件过多，无法自动重命名";
const PREVIEW_TICK_MS = 30_000;

/** Root-relative path of `activePath` when it lives inside `folder`; else null. */
function relativeToFolder(
  folder: AuthorizedPath | null,
  activePath: string | null,
): string | null {
  if (!folder || !activePath) return null;
  const root = folder.path.replace(/\\/g, "/").replace(/\/+$/, "");
  const active = activePath.replace(/\\/g, "/").replace(/\/+$/, "");
  const lowerRoot = root.toLowerCase();
  const lowerActive = active.toLowerCase();
  if (lowerActive === lowerRoot) return "";
  if (!lowerActive.startsWith(`${lowerRoot}/`)) return null;
  return active.slice(root.length + 1);
}

function findDirNode(nodes: readonly FileNode[], relPath: string): FileNode | null {
  for (const node of nodes) {
    if (!node.isDir) continue;
    if (node.relPath === relPath) return node;
    if (node.children) {
      const found = findDirNode(node.children, relPath);
      if (found) return found;
    }
  }
  return null;
}

/** Existing entry names (files and folders) directly inside the target dir. */
function childNamesOf(tree: readonly FileNode[], targetRelDir: string): string[] {
  if (!targetRelDir) return tree.map((node) => node.name);
  const dir = findDirNode(tree, targetRelDir);
  return (dir?.children ?? []).map((child) => child.name);
}

/** Default target: the active document's directory, else (or if excluded) root. */
function defaultTargetRelDir(
  folder: AuthorizedPath | null,
  activePath: string | null,
  tree: readonly FileNode[],
): string {
  if (!folder) return "";
  const rel = relativeToFolder(folder, activePath);
  if (!rel) return "";
  const parent = parentDirOf(rel);
  if (!parent) return "";
  return listTemplateTargets(tree).some((target) => target.relPath === parent)
    ? parent
    : "";
}

export function TemplatePickerModal({
  folder,
  tree,
  activePath,
  refreshFolder,
  onClose,
  onCreate,
}: TemplatePickerModalProps) {
  const titleId = useId();
  const titleInputId = useId();
  const titleMessageId = useId();
  const titleRef = useRef<HTMLInputElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const creatingRef = useRef(false);
  const optionRefs = useRef(new Map<string, HTMLButtonElement>());
  const refreshFolderRef = useRef(refreshFolder);
  refreshFolderRef.current = refreshFolder;

  const folderPath = folder?.path ?? null;
  const targets = useMemo(() => listTemplateTargets(tree), [tree]);
  const folderTemplates = useMemo(
    () => selectFolderTemplates(tree, folderPath),
    [tree, folderPath],
  );
  const hasTemplateFolder = useMemo(
    () =>
      tree.some(
        (node) =>
          node.isDir &&
          node.name === TEMPLATE_FOLDER_NAME &&
          node.isSymlink !== true &&
          node.linkBroken !== true,
      ),
    [tree],
  );

  const [title, setTitle] = useState("");
  const [titleTouched, setTitleTouched] = useState(false);
  const [selectedId, setSelectedId] = useState<string>(
    () => BUILTIN_TEMPLATES[0]?.id ?? "",
  );
  const [mode, setMode] = useState<PreviewMode>("preview");
  const [targetRelDir, setTargetRelDir] = useState<string>(() =>
    defaultTargetRelDir(folder, activePath, tree),
  );
  const [sources, setSources] = useState<Record<string, SourceEntry>>({});
  const [refreshPending, setRefreshPending] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [now, setNow] = useState(() => new Date());

  const items = useMemo<PickerItem[]>(() => {
    const builtin: PickerItem[] = BUILTIN_TEMPLATES.map((template) => ({
      kind: "builtin",
      id: template.id,
      name: template.name,
      description: template.description,
      content: template.content,
      relPath: null,
      absPath: null,
    }));
    const folderItems: PickerItem[] = folderTemplates.map((template) => ({
      kind: "folder",
      id: template.id,
      name: template.name,
      description: `模板/${template.fileName}`,
      content: "",
      relPath: template.relPath,
      absPath: template.absPath,
    }));
    return [...builtin, ...folderItems];
  }, [folderTemplates]);

  const builtinItems = useMemo(
    () => items.filter((item) => item.kind === "builtin"),
    [items],
  );
  const folderItems = useMemo(
    () => items.filter((item) => item.kind === "folder"),
    [items],
  );
  const selected = items.find((item) => item.id === selectedId) ?? items[0] ?? null;
  const selectedAbsPath = selected?.kind === "folder" ? selected.absPath : null;

  // A selected folder template that disappeared after a refresh falls back to
  // the first available template (the first built-in).
  useEffect(() => {
    if (items.length === 0) return;
    if (!items.some((item) => item.id === selectedId)) {
      setSelectedId(items[0].id);
    }
  }, [items, selectedId]);

  // Target folder fallback: root when the chosen directory vanished (or the
  // folder was closed while mounted).
  useEffect(() => {
    if (!folder) {
      if (targetRelDir !== "") setTargetRelDir("");
      return;
    }
    if (
      targetRelDir !== "" &&
      !targets.some((target) => target.relPath === targetRelDir)
    ) {
      setTargetRelDir("");
    }
  }, [folder, targetRelDir, targets]);

  // Initial focus on the title input; restore the trigger on close.
  useEffect(() => {
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const timer = window.setTimeout(() => titleRef.current?.focus(), 0);
    return () => {
      window.clearTimeout(timer);
      const previous = previousFocusRef.current;
      if (previous && previous.isConnected) previous.focus();
    };
  }, []);

  // Refresh the folder tree once per opened folder (non-blocking).
  useEffect(() => {
    if (!folderPath) return;
    let active = true;
    setRefreshPending(true);
    void Promise.resolve(refreshFolderRef.current(folderPath))
      .catch(() => {})
      .finally(() => {
        if (active) setRefreshPending(false);
      });
    return () => {
      active = false;
    };
  }, [folderPath]);

  // Keep the preview clock fresh while the modal stays open.
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), PREVIEW_TICK_MS);
    return () => window.clearInterval(timer);
  }, []);

  // Lazy-read the selected folder template once and cache it for this modal.
  useEffect(() => {
    if (!selectedAbsPath) return;
    if (sources[selectedAbsPath] !== undefined) return;
    setSources((prev) =>
      prev[selectedAbsPath]
        ? prev
        : { ...prev, [selectedAbsPath]: { status: "loading" } },
    );
    void ipc
      .readNotePreview(selectedAbsPath)
      .then((content) => {
        setSources((prev) => ({
          ...prev,
          [selectedAbsPath]:
            content === null
              ? { status: "failed" }
              : { status: "ready", content },
        }));
      })
      .catch(() => {
        setSources((prev) => ({
          ...prev,
          [selectedAbsPath]: { status: "failed" },
        }));
      });
  }, [selectedAbsPath, sources]);

  let sourceStatus: SourceStatus = "failed";
  let sourceContent = "";
  if (selected?.kind === "builtin") {
    sourceStatus = "ready";
    sourceContent = selected.content;
  } else if (selected?.kind === "folder") {
    const entry = selectedAbsPath ? sources[selectedAbsPath] : undefined;
    sourceStatus = entry?.status ?? "loading";
    sourceContent = entry?.status === "ready" ? entry.content : "";
  }

  const validation = validateTemplateTitle(title);
  const blankTitle = title.trim().length === 0;
  const showTitleError = !validation.ok && (!blankTitle || titleTouched);
  const titleMessage = validation.ok ? null : validation.message;

  const childNames = useMemo(
    () => (folder ? childNamesOf(tree, targetRelDir) : []),
    [folder, tree, targetRelDir],
  );
  const finalFileName = validation.ok
    ? uniqueTemplateFileName(validation.fileName, childNames)
    : null;
  const conflictRenamed =
    validation.ok && finalFileName !== null && finalFileName !== validation.fileName;
  const exhausted = validation.ok && finalFileName === null;

  const targetPreviewPath =
    finalFileName === null
      ? null
      : folder
        ? `${folder.name}/${targetRelDir ? `${targetRelDir}/` : ""}${finalFileName}`
        : finalFileName;

  const canCreate =
    !creating &&
    sourceStatus === "ready" &&
    validation.ok &&
    finalFileName !== null;

  const deferredTitle = useDeferredValue(title);
  const previewHtml = useMemo(() => {
    if (mode !== "preview" || sourceStatus !== "ready") return "";
    const rendered = renderTemplateContent(sourceContent, {
      title: deferredTitle,
      now,
    });
    return renderNotePreviewHtml(rendered.content);
  }, [mode, sourceStatus, sourceContent, deferredTitle, now]);

  const handleCancel = () => {
    if (creatingRef.current) return;
    onClose();
  };

  const handleSelect = (id: string) => {
    setSelectedId(id);
    setCreateError(null);
  };

  const handleCreate = async () => {
    if (creatingRef.current) return;
    if (!selected) return;
    if (sourceStatus !== "ready") return;
    if (!validation.ok || finalFileName === null) {
      setTitleTouched(true);
      titleRef.current?.focus();
      return;
    }
    creatingRef.current = true;
    setCreating(true);
    setCreateError(null);
    let failure: string | null = null;
    try {
      // Time is taken at confirmation, not when the modal opened.
      const rendered = renderTemplateContent(sourceContent, {
        title: validation.title,
        now: new Date(),
      });
      const outcome = await onCreate({
        title: validation.title,
        fileName: validation.fileName,
        targetRelDir: folder ? targetRelDir : "",
        content: rendered.content,
        templateId: selected.id,
        templateName: selected.name,
      });
      if (outcome.ok) {
        onClose();
        return;
      }
      failure = outcome.message;
    } catch (err) {
      failure = templateCreateErrorText(err);
    } finally {
      creatingRef.current = false;
      setCreating(false);
    }
    if (failure !== null) {
      setCreateError(failure);
      window.setTimeout(() => titleRef.current?.focus(), 0);
    }
  };

  // Keyboard: Esc close, ↑/↓ move selection outside form controls, Enter
  // creates from the title input, template list or blank dialog surfaces.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isKeyRecording()) return;
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        if (creatingRef.current) return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }
      const targetEl = event.target instanceof HTMLElement ? event.target : null;
      const tagName = targetEl?.tagName ?? "";
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        if (tagName === "INPUT" || tagName === "TEXTAREA" || tagName === "SELECT") {
          return;
        }
        if (items.length === 0) return;
        event.preventDefault();
        const currentIndex = items.findIndex((item) => item.id === selectedId);
        const delta = event.key === "ArrowDown" ? 1 : -1;
        const nextIndex =
          (Math.max(currentIndex, 0) + delta + items.length) % items.length;
        const nextId = items[nextIndex].id;
        setSelectedId(nextId);
        setCreateError(null);
        window.setTimeout(() => {
          const node = optionRefs.current.get(nextId);
          node?.focus();
          node?.scrollIntoView?.({ block: "nearest" });
        }, 0);
        return;
      }
      if (event.key !== "Enter") return;
      if (creatingRef.current) return;
      if (tagName === "INPUT" || tagName === "TEXTAREA") {
        event.preventDefault();
        void handleCreate();
        return;
      }
      if (tagName === "SELECT") return;
      if (tagName === "BUTTON") {
        const inTemplateList = targetEl?.getAttribute("role") === "option";
        if (!inTemplateList) return;
        event.preventDefault();
        void handleCreate();
        return;
      }
      event.preventDefault();
      void handleCreate();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  const renderOption = (item: PickerItem) => {
    const isSelected = item.id === selectedId;
    const failed =
      item.kind === "folder" &&
      item.absPath !== null &&
      sources[item.absPath]?.status === "failed";
    return (
      <button
        key={item.id}
        ref={(el) => {
          if (el) optionRefs.current.set(item.id, el);
          else optionRefs.current.delete(item.id);
        }}
        type="button"
        role="option"
        aria-selected={isSelected}
        className={`template-option${isSelected ? " is-selected" : ""}`}
        onClick={() => handleSelect(item.id)}
        onDoubleClick={() => {
          handleSelect(item.id);
          window.setTimeout(() => titleRef.current?.focus(), 0);
        }}
      >
        <span className="template-option-name">
          <span className="template-option-label">{item.name}</span>
          {failed && (
            <AlertCircle
              size={12}
              className="template-option-warning"
              aria-label="读取失败"
            />
          )}
        </span>
        <span
          className="template-option-sub"
          title={item.kind === "folder" ? item.description : undefined}
        >
          {item.description}
        </span>
      </button>
    );
  };

  return createPortal(
    <div
      className="modal-backdrop"
      onClick={() => {
        if (!creatingRef.current) onClose();
      }}
    >
      <div
        className="modal-card template-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="template-header modal-header">
          <div className="modal-title-row">
            <FilePlus2 size={16} />
            <h3 id={titleId}>从模板新建</h3>
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={handleCancel}
            disabled={creating}
            aria-label="关闭"
          >
            <X size={15} />
          </button>
        </div>

        <div className="template-body">
          <div className="template-list-pane">
            <div className="template-listbox" role="listbox" aria-label="模板">
              <div className="template-group" role="group" aria-label="内置">
                <div className="template-group-title" role="presentation">
                  内置
                </div>
                {builtinItems.map(renderOption)}
              </div>
              {folder && (
                <div className="template-group" role="group" aria-label="模板文件夹">
                  <div
                    className="template-group-title"
                    role="presentation"
                    aria-busy={refreshPending ? "true" : undefined}
                  >
                    <span>模板文件夹</span>
                    {refreshPending && (
                      <RefreshCw
                        size={12}
                        className="spin"
                        aria-hidden="true"
                      />
                    )}
                  </div>
                  {folderItems.length === 0 ? (
                    <div className="template-group-empty">
                      <span>{EMPTY_TEMPLATE_HINT}</span>
                      {!hasTemplateFolder && (
                        <span className="template-group-hint">
                          {MISSING_TEMPLATE_FOLDER_HINT}
                        </span>
                      )}
                    </div>
                  ) : (
                    folderItems.map(renderOption)
                  )}
                </div>
              )}
            </div>
          </div>

          <div className="template-preview-pane">
            <div className="template-preview-header">
              <div className="template-preview-heading">
                <strong className="template-preview-name">
                  {selected?.name ?? ""}
                </strong>
                {selected?.relPath && (
                  <span
                    className="template-preview-relpath"
                    title={selected.relPath}
                  >
                    {selected.relPath}
                  </span>
                )}
              </div>
              <div
                className="template-mode-toggle"
                role="group"
                aria-label="显示方式"
              >
                <button
                  type="button"
                  className={mode === "preview" ? "active" : ""}
                  aria-pressed={mode === "preview"}
                  onClick={() => setMode("preview")}
                >
                  预览
                </button>
                <button
                  type="button"
                  className={mode === "source" ? "active" : ""}
                  aria-pressed={mode === "source"}
                  onClick={() => setMode("source")}
                >
                  源码
                </button>
              </div>
            </div>
            <div className="template-preview-body">
              {sourceStatus === "loading" ? (
                <div className="template-preview-state" role="status">
                  {LOADING_TEMPLATE_TEXT}
                </div>
              ) : sourceStatus === "failed" ? (
                <div className="template-preview-state is-error" role="alert">
                  {FOLDER_READ_FAILED_TEXT}
                </div>
              ) : mode === "preview" ? (
                <div
                  className="template-preview-content noteva-note-embed-preview-content"
                  dangerouslySetInnerHTML={{ __html: previewHtml }}
                />
              ) : (
                <pre className="template-source">
                  <code>{sourceContent}</code>
                </pre>
              )}
            </div>
          </div>
        </div>

        <div className="template-footer">
          <div className="template-title-field">
            <label htmlFor={titleInputId}>标题</label>
            <input
              ref={titleRef}
              id={titleInputId}
              type="text"
              value={title}
              placeholder="输入新文档标题"
              autoComplete="off"
              spellCheck={false}
              aria-invalid={showTitleError ? "true" : undefined}
              aria-describedby={titleMessageId}
              disabled={creating}
              onChange={(event) => {
                setTitle(event.target.value);
                setCreateError(null);
              }}
              onBlur={() => setTitleTouched(true)}
            />
            <div
              id={titleMessageId}
              className="template-title-message"
              aria-live="polite"
            >
              {titleMessage && (
                <span className={showTitleError ? "is-error" : "is-hint"}>
                  {titleMessage}
                </span>
              )}
            </div>
          </div>

          <div className="template-target-row">
            {folder ? (
              <label className="template-target-field">
                <span>位置</span>
                <select
                  aria-label="保存位置"
                  value={targetRelDir}
                  disabled={creating}
                  onChange={(event) => {
                    setTargetRelDir(event.target.value);
                    setCreateError(null);
                  }}
                >
                  <option value="">根文件夹（{folder.name}）</option>
                  {targets.map((target) => (
                    <option key={target.relPath} value={target.relPath}>
                      {target.label}
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              <span className="template-no-folder-hint">{NO_FOLDER_HINT}</span>
            )}
            <span
              className="template-path-preview"
              title={targetPreviewPath ?? undefined}
            >
              {targetPreviewPath}
            </span>
          </div>

          {conflictRenamed && (
            <div className="template-conflict-hint">
              同名文件已存在，将自动保存为「{finalFileName}」
            </div>
          )}
          {exhausted && (
            <div className="template-conflict-error" role="alert">
              {PREVIEW_NAME_EXHAUSTED_TEXT}
            </div>
          )}
          {createError && (
            <div className="template-create-error" role="alert">
              {createError}
            </div>
          )}

          <div className="template-footer-actions">
            <button type="button" onClick={handleCancel} disabled={creating}>
              取消
            </button>
            <button
              type="button"
              className="primary-btn"
              onClick={() => void handleCreate()}
              disabled={!canCreate}
              aria-busy={creating ? "true" : undefined}
            >
              {creating ? "正在创建…" : "创建"}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
