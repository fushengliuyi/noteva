import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import { confirmAction } from "../components/ConfirmDialog";
import {
  COMMENT_BODY_MAX,
  createDocumentAnchor,
  type AnchorResolution,
  type CommentAnchor,
  type CommentKind,
} from "../core/commentAnchor";
import { docPathKey } from "../core/paths";
import {
  loadCommentsOpenMode,
  replacePathPrefix,
  pathIsUnder,
  saveCommentsOpenMode,
  type CommentsOpenMode,
  type RightPanelTab,
} from "../app/appSupport";
import type {
  CommentRecord,
  FolderCommentsResult,
} from "../ipc/commands";
import { ipc } from "../ipc/bridge";
import { rawErrorMessage } from "../core/symlinkPresentation";
import type { DocumentSession } from "../types/document";

export { COMMENT_BODY_MAX };

export interface CommentDraft {
  docKey: string;
  docPath: string;
  kind: CommentKind;
  anchor: CommentAnchor;
  preview: string;
  body: string;
}

export interface PendingCommentFocus {
  docKey: string;
  commentId: string;
  seq: number;
}

export interface CreateCommentPayload {
  kind: CommentKind;
  anchor: CommentAnchor;
  preview: string;
}

export interface FolderCommentsState {
  root: string | null;
  loading: boolean;
  error: string | null;
  data: FolderCommentsResult | null;
}

type ToastFn = (
  message: string,
  action?: { label: string; onClick: () => void } | null,
  options?: { type?: "info" | "success" | "warning" | "error"; detail?: string },
) => void;

export interface UseCommentsOptions {
  activeSession: DocumentSession | null;
  activeSessionRef: MutableRefObject<DocumentSession | null>;
  tabs: DocumentSession[];
  rightPanel: RightPanelTab;
  setRightPanel: Dispatch<SetStateAction<RightPanelTab>>;
  readingMode: boolean;
  markdownSourceMode: boolean;
  focusMode: boolean;
  showToast: ToastFn;
  openPath: (path: string) => Promise<boolean>;
}

/** Why creating a new comment is unavailable, or null when it is allowed. */
export function getCommentCreationBlockReason(
  session: DocumentSession | null,
  readingMode: boolean,
  focusMode = false,
): string | null {
  if (!session) return "请先打开 Markdown 文档";
  if (session.editorKind !== "md") return "仅支持 Markdown 文档";
  if (!session.path) return "请先保存文档后再添加评论";
  if (session.isLargeFile) return "大文件只读保护模式下不启用评论";
  if (readingMode) return "阅读模式下不可添加评论";
  if (focusMode) return "沉浸专注模式下不可添加评论";
  return null;
}

function clampError(err: unknown): string {
  return rawErrorMessage(err);
}

function trimCommentBody(body: string): string | null {
  const trimmed = body.trim();
  const length = Array.from(trimmed).length;
  if (length < 1) return null;
  if (length > COMMENT_BODY_MAX) return null;
  return trimmed;
}

function isValidCommentBody(body: string): "ok" | "empty" | "too-long" {
  const trimmed = body.trim();
  if (trimmed.length === 0) return "empty";
  if (Array.from(trimmed).length > COMMENT_BODY_MAX) return "too-long";
  return "ok";
}

/** True when a cached doc key sits at or below a path (prefix on `/` boundary). */
function keyIsUnder(key: string, baseKey: string): boolean {
  return key === baseKey || key.startsWith(`${baseKey}/`);
}

function remapKey(key: string, oldKey: string, newKey: string | null): string | null {
  if (!keyIsUnder(key, oldKey)) return key;
  if (newKey === null) return null;
  const suffix = key.slice(oldKey.length);
  return `${newKey}${suffix}`;
}

function upsertRecord(
  prev: Record<string, CommentRecord[]>,
  record: CommentRecord,
): Record<string, CommentRecord[]> {
  const key = docPathKey(record.docPath);
  const list = prev[key];
  if (!list) return { ...prev, [key]: [record] };
  let found = false;
  const next = list.map((item) => {
    if (item.id !== record.id) return item;
    found = true;
    return record;
  });
  return { ...prev, [key]: found ? next : [...list, record] };
}

function sameResolutionMap(
  a: Map<string, AnchorResolution>,
  b: Map<string, AnchorResolution>,
): boolean {
  if (a.size !== b.size) return false;
  for (const [id, left] of a) {
    const right = b.get(id);
    if (!right) return false;
    if (left.status !== right.status) return false;
    if (left.status === "located" && right.status === "located") {
      if (
        left.from !== right.from ||
        left.to !== right.to ||
        left.match !== right.match ||
        left.confidence !== right.confidence
      ) {
        return false;
      }
    } else if (
      left.status === "unlocated" &&
      right.status === "unlocated" &&
      left.reason !== right.reason
    ) {
      return false;
    }
  }
  return true;
}

export function useComments(options: UseCommentsOptions) {
  const {
    activeSession,
    activeSessionRef,
    tabs,
    rightPanel,
    setRightPanel,
    readingMode,
    markdownSourceMode,
    focusMode,
    showToast,
    openPath,
  } = options;

  const [commentsByDoc, setCommentsByDoc] = useState<
    Record<string, CommentRecord[]>
  >({});
  const commentsByDocRef = useRef(commentsByDoc);
  commentsByDocRef.current = commentsByDoc;

  const [loadingByDoc, setLoadingByDoc] = useState<Record<string, boolean>>({});
  const [errorByDoc, setErrorByDoc] = useState<Record<string, string>>({});
  const [resolutionsByDoc, setResolutionsByDoc] = useState<
    Record<string, Map<string, AnchorResolution>>
  >({});

  const [activeByDoc, setActiveByDoc] = useState<Record<string, string>>({});
  const [draftByDoc, setDraftByDoc] = useState<Record<string, CommentDraft>>({});
  const draftByDocRef = useRef(draftByDoc);
  draftByDocRef.current = draftByDoc;
  const [draftFocusSeq, setDraftFocusSeq] = useState(0);
  const [relocatingCommentId, setRelocatingCommentId] = useState<string | null>(
    null,
  );
  const [pendingCommentFocus, setPendingCommentFocus] =
    useState<PendingCommentFocus | null>(null);
  const pendingFocusRef = useRef<PendingCommentFocus | null>(null);
  pendingFocusRef.current = pendingCommentFocus;
  const focusSeqRef = useRef(0);

  const [commentsOpenMode, setCommentsOpenModeState] = useState<CommentsOpenMode>(
    loadCommentsOpenMode,
  );
  const commentsOpenModeRef = useRef(commentsOpenMode);
  commentsOpenModeRef.current = commentsOpenMode;
  const rightPanelRef = useRef(rightPanel);
  rightPanelRef.current = rightPanel;

  const [folder, setFolder] = useState<FolderCommentsState>({
    root: null,
    loading: false,
    error: null,
    data: null,
  });
  const folderSeqRef = useRef(0);

  const activePath =
    activeSession &&
    activeSession.editorKind === "md" &&
    activeSession.path &&
    !activeSession.isLargeFile
      ? activeSession.path
      : null;
  const activeDocKey = activePath ? docPathKey(activePath) : null;

  // Keys for which a list request has already been launched, and a per-key
  // sequence so stale responses can never overwrite a newer load.
  const attemptedRef = useRef<Set<string>>(new Set());
  const loadingRef = useRef<Set<string>>(new Set());
  const loadSeqRef = useRef<Map<string, number>>(new Map());
  const activeDocKeyRef = useRef<string | null>(activeDocKey);
  activeDocKeyRef.current = activeDocKey;

  const loadComments = useCallback(
    async (docPath: string, force = false) => {
      const key = docPathKey(docPath);
      if (!force && loadingRef.current.has(key)) return;
      const seq = (loadSeqRef.current.get(key) ?? 0) + 1;
      loadSeqRef.current.set(key, seq);
      loadingRef.current.add(key);
      attemptedRef.current.add(key);
      setLoadingByDoc((prev) => ({ ...prev, [key]: true }));
      try {
        const rows = await ipc.listComments(docPath);
        if (loadSeqRef.current.get(key) !== seq) return;
        setCommentsByDoc((prev) => ({ ...prev, [key]: rows }));
        setErrorByDoc((prev) => {
          if (!(key in prev)) return prev;
          const next = { ...prev };
          delete next[key];
          return next;
        });
      } catch (err) {
        if (loadSeqRef.current.get(key) !== seq) return;
        const message = clampError(err);
        setCommentsByDoc((prev) => ({ ...prev, [key]: [] }));
        setErrorByDoc((prev) => ({ ...prev, [key]: message }));
        showToast(`评论加载失败：${message}`);
      } finally {
        if (loadSeqRef.current.get(key) === seq) {
          loadingRef.current.delete(key);
          setLoadingByDoc((prev) => {
            if (!prev[key]) return prev;
            const next = { ...prev };
            delete next[key];
            return next;
          });
        }
      }
    },
    [showToast],
  );

  const trackedPaths = useMemo(() => {
    const map = new Map<string, string>();
    for (const tab of tabs) {
      if (!tab.path || tab.editorKind !== "md" || tab.isLargeFile) continue;
      const key = docPathKey(tab.path);
      if (!map.has(key)) map.set(key, tab.path);
    }
    return map;
  }, [tabs]);

  useEffect(() => {
    for (const [key, path] of trackedPaths) {
      if (attemptedRef.current.has(key)) continue;
      void loadComments(path);
    }
  }, [trackedPaths, loadComments]);

  const retryActiveComments = useCallback(() => {
    const session = activeSessionRef.current;
    if (!session?.path || session.editorKind !== "md" || session.isLargeFile) {
      return;
    }
    attemptedRef.current.add(docPathKey(session.path));
    void loadComments(session.path, true);
  }, [activeSessionRef, loadComments]);

  // Close a relocation prompt when the active document changes.
  useEffect(() => {
    setRelocatingCommentId(null);
  }, [activeDocKey]);

  // Entering reading mode discards create drafts (new/reply/edit inputs in
  // cards also clear themselves when they receive readingMode); source view
  // drops any in-flight relocation prompt because ProseMirror is unmounted.
  useEffect(() => {
    if (readingMode) setDraftByDoc({});
  }, [readingMode]);

  useEffect(() => {
    if (readingMode || markdownSourceMode) setRelocatingCommentId(null);
  }, [readingMode, markdownSourceMode]);

  // Closing a tab drops its in-memory draft; other tabs keep theirs.
  useEffect(() => {
    const openKeys = new Set<string>();
    for (const tab of tabs) {
      if (tab.path) openKeys.add(docPathKey(tab.path));
    }
    setDraftByDoc((prev) => {
      let changed = false;
      const next: Record<string, CommentDraft> = {};
      for (const [key, draft] of Object.entries(prev)) {
        if (openKeys.has(key)) next[key] = draft;
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [tabs]);

  // "On demand" mode: switching to another document collapses the comments
  // panel. Rename/move of the active document keeps it open (same document).
  const prevActiveKeyRef = useRef<string | null | undefined>(undefined);
  const skipOnDemandKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const activeKey = activeSession?.key ?? null;
    const prev = prevActiveKeyRef.current;
    prevActiveKeyRef.current = activeKey;
    if (prev === undefined || prev === activeKey) return;
    if (commentsOpenModeRef.current !== "on-demand" || rightPanelRef.current !== "comments") {
      return;
    }
    const nextKey = activeSession?.path
      ? docPathKey(activeSession.path)
      : activeSession
        ? `session:${activeSession.key}`
        : null;
    if (nextKey && skipOnDemandKeyRef.current === nextKey) {
      skipOnDemandKeyRef.current = null;
      return;
    }
    const pending = pendingFocusRef.current;
    if (pending && nextKey && pending.docKey === nextKey) return;
    if (nextKey) setRightPanel("none");
  }, [activeSession, setRightPanel]);

  const handlePathChanged = useCallback(
    ({ oldAbs, newAbs }: { oldAbs: string; newAbs: string | null }) => {
      const oldKey = docPathKey(oldAbs);
      const newKey = newAbs ? docPathKey(newAbs) : null;
      const activeNow = activeSessionRef.current;
      if (
        newKey &&
        activeNow?.path &&
        pathIsUnder(activeNow.path, oldAbs)
      ) {
        skipOnDemandKeyRef.current = newKey;
      }
      // Invalidate outstanding loads and cached comment lists under the prefix.
      for (const key of Array.from(attemptedRef.current)) {
        if (!keyIsUnder(key, oldKey)) continue;
        attemptedRef.current.delete(key);
        loadSeqRef.current.set(key, (loadSeqRef.current.get(key) ?? 0) + 1);
        loadingRef.current.delete(key);
      }
      setCommentsByDoc((prev) => {
        let changed = false;
        const next: Record<string, CommentRecord[]> = {};
        for (const [key, list] of Object.entries(prev)) {
          if (keyIsUnder(key, oldKey)) {
            changed = true;
            continue;
          }
          next[key] = list;
        }
        return changed ? next : prev;
      });
      setLoadingByDoc((prev) => filterKeysUnder(prev, oldKey));
      setErrorByDoc((prev) => filterKeysUnder(prev, oldKey));
      setResolutionsByDoc((prev) => filterKeysUnder(prev, oldKey));
      setDraftByDoc((prev) => {
        let changed = false;
        const next: Record<string, CommentDraft> = {};
        for (const [key, draft] of Object.entries(prev)) {
          if (!pathIsUnder(draft.docPath, oldAbs)) {
            next[key] = draft;
            continue;
          }
          changed = true;
          if (!newAbs) continue;
          const remappedPath = replacePathPrefix(draft.docPath, oldAbs, newAbs);
          const remappedKey = docPathKey(remappedPath);
          next[remappedKey] = {
            ...draft,
            docKey: remappedKey,
            docPath: remappedPath,
          };
        }
        return changed ? next : prev;
      });
      setActiveByDoc((prev) => {
        let changed = false;
        const next: Record<string, string> = {};
        for (const [key, id] of Object.entries(prev)) {
          const remapped = remapKey(key, oldKey, newKey);
          if (remapped !== key) changed = true;
          if (remapped) next[remapped] = id;
        }
        return changed ? next : prev;
      });
      setPendingCommentFocus((prev) => {
        if (!prev) return prev;
        const remapped = remapKey(prev.docKey, oldKey, newKey);
        if (remapped === prev.docKey) return prev;
        return remapped ? { ...prev, docKey: remapped } : null;
      });
    },
    [activeSessionRef],
  );

  // Expose the path-sync handler to App via a ref so useNotevaApp can notify
  // after successful rename/move/trash IPC.
  const handlePathChangedRef = useRef(handlePathChanged);
  handlePathChangedRef.current = handlePathChanged;

  // Load comments for the newly active document if it was not among tabs
  // (defensive; normally covered by trackedPaths).
  useEffect(() => {
    if (!activePath || !activeDocKey) return;
    if (attemptedRef.current.has(activeDocKey)) return;
    void loadComments(activePath);
  }, [activePath, activeDocKey, loadComments]);

  const activeComments = activeDocKey
    ? (commentsByDoc[activeDocKey] ?? [])
    : [];
  const activeLoading = activeDocKey
    ? Boolean(loadingByDoc[activeDocKey]) ||
      (commentsByDoc[activeDocKey] === undefined && !errorByDoc[activeDocKey])
    : false;
  const activeError = activeDocKey ? (errorByDoc[activeDocKey] ?? null) : null;
  const activeDraft = activeDocKey ? (draftByDoc[activeDocKey] ?? null) : null;
  const activeCommentId = activeDocKey
    ? (activeByDoc[activeDocKey] ?? null)
    : null;
  const activeResolutions = activeDocKey
    ? resolutionsByDoc[activeDocKey]
    : undefined;

  const setActiveComment = useCallback(
    (id: string | null) => {
      const key = activeDocKeyRef.current;
      if (!key) return;
      setActiveByDoc((prev) => {
        if (id === null) {
          if (!(key in prev)) return prev;
          const next = { ...prev };
          delete next[key];
          return next;
        }
        if (prev[key] === id) return prev;
        return { ...prev, [key]: id };
      });
    },
    [],
  );

  const openCommentsPanel = useCallback(() => {
    setRightPanel("comments");
  }, [setRightPanel]);

  const closeCommentsPanel = useCallback(() => {
    setRightPanel("none");
  }, [setRightPanel]);

  const createDraft = useCallback(
    (payload: CreateCommentPayload) => {
      const session = activeSessionRef.current;
      if (
        !session ||
        session.editorKind !== "md" ||
        !session.path ||
        session.isLargeFile
      ) {
        showToast("请先保存 Markdown 文档后再添加评论", null, {
          type: "warning",
        });
        return;
      }
      if (readingMode) {
        showToast("阅读模式下不可添加评论", null, { type: "warning" });
        return;
      }
      if (markdownSourceMode) {
        showToast("请切回所见即所得视图以添加评论", null, {
          type: "warning",
        });
        return;
      }
      if (focusMode) {
        showToast("沉浸专注模式下不可添加评论", null, { type: "warning" });
        return;
      }
      const docKey = docPathKey(session.path);
      const draft: CommentDraft = {
        docKey,
        docPath: session.path,
        kind: payload.kind,
        anchor: payload.anchor,
        preview: payload.preview,
        body: "",
      };
      setRelocatingCommentId(null);
      setDraftByDoc((prev) => ({ ...prev, [docKey]: draft }));
      setRightPanel("comments");
      setDraftFocusSeq((seq) => seq + 1);
    },
    [
      activeSessionRef,
      focusMode,
      markdownSourceMode,
      readingMode,
      setRightPanel,
      showToast,
    ],
  );

  const createDocumentDraft = useCallback(() => {
    createDraft({
      kind: "document",
      anchor: createDocumentAnchor(),
      preview: "整篇文档",
    });
  }, [createDraft]);

  const updateDraftBody = useCallback((body: string) => {
    const key = activeDocKeyRef.current;
    if (!key) return;
    setDraftByDoc((prev) => {
      const draft = prev[key];
      if (!draft) return prev;
      return { ...prev, [key]: { ...draft, body } };
    });
  }, []);

  const cancelDraft = useCallback(() => {
    const key = activeDocKeyRef.current;
    if (!key) return;
    setDraftByDoc((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }, []);

  const submitDraft = useCallback(async (): Promise<boolean> => {
    const key = activeDocKeyRef.current;
    if (!key) return false;
    const draft = draftByDocRef.current[key];
    if (!draft) return false;
    const state = isValidCommentBody(draft.body);
    if (state === "empty") {
      showToast("请输入评论内容", null, { type: "warning" });
      return false;
    }
    if (state === "too-long") {
      showToast(`评论不能超过 ${COMMENT_BODY_MAX} 字`, null, { type: "warning" });
      return false;
    }
    const body = trimCommentBody(draft.body) as string;
    try {
      const record = await ipc.saveComment({
        docPath: draft.docPath,
        kind: draft.kind,
        anchor: draft.anchor,
        body,
      });
      setCommentsByDoc((prev) => upsertRecord(prev, record));
      setDraftByDoc((prev) => {
        if (!prev[key] || prev[key] !== draft) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
      setActiveByDoc((prev) => ({ ...prev, [key]: record.id }));
      return true;
    } catch (err) {
      showToast(`评论保存失败：${clampError(err)}`, null, { type: "error" });
      return false;
    }
  }, [showToast]);

  const findRecord = useCallback((id: string): CommentRecord | null => {
    for (const list of Object.values(commentsByDocRef.current)) {
      const hit = list.find((item) => item.id === id);
      if (hit) return hit;
    }
    return null;
  }, []);

  const replyComment = useCallback(
    async (rootId: string, rawBody: string): Promise<boolean> => {
      const state = isValidCommentBody(rawBody);
      if (state === "empty") {
        showToast("请输入回复内容", null, { type: "warning" });
        return false;
      }
      if (state === "too-long") {
        showToast(`回复不能超过 ${COMMENT_BODY_MAX} 字`, null, {
          type: "warning",
        });
        return false;
      }
      const root = findRecord(rootId);
      const docPath = root?.docPath ?? activeSessionRef.current?.path;
      if (!docPath) {
        showToast("找不到对应的文档", null, { type: "warning" });
        return false;
      }
      try {
        const record = await ipc.saveComment({
          docPath,
          body: trimCommentBody(rawBody) as string,
          parentId: rootId,
        });
        setCommentsByDoc((prev) => upsertRecord(prev, record));
        return true;
      } catch (err) {
        showToast(`回复保存失败：${clampError(err)}`, null, { type: "error" });
        return false;
      }
    },
    [activeSessionRef, findRecord, showToast],
  );

  const editComment = useCallback(
    async (id: string, rawBody: string): Promise<boolean> => {
      const state = isValidCommentBody(rawBody);
      if (state === "empty") {
        showToast("评论内容不能为空", null, { type: "warning" });
        return false;
      }
      if (state === "too-long") {
        showToast(`评论不能超过 ${COMMENT_BODY_MAX} 字`, null, {
          type: "warning",
        });
        return false;
      }
      const existing = findRecord(id);
      const docPath =
        existing?.docPath ?? activeSessionRef.current?.path ?? undefined;
      try {
        const record = await ipc.saveComment({
          id,
          docPath,
          body: trimCommentBody(rawBody) as string,
        });
        setCommentsByDoc((prev) => upsertRecord(prev, record));
        return true;
      } catch (err) {
        showToast(`评论保存失败：${clampError(err)}`, null, { type: "error" });
        return false;
      }
    },
    [activeSessionRef, findRecord, showToast],
  );

  const resolveComment = useCallback(
    async (id: string, resolved: boolean): Promise<boolean> => {
      try {
        const record = await ipc.resolveComment(id, resolved);
        setCommentsByDoc((prev) => upsertRecord(prev, record));
        if (resolved) {
          const key = docPathKey(record.docPath);
          setActiveByDoc((prev) => {
            if (prev[key] !== id) return prev;
            const next = { ...prev };
            delete next[key];
            return next;
          });
        }
        return true;
      } catch (err) {
        showToast(`评论操作失败：${clampError(err)}`, null, { type: "error" });
        return false;
      }
    },
    [showToast],
  );

  const deleteComment = useCallback(
    async (id: string): Promise<boolean> => {
      const record = findRecord(id);
      let replyCount = 0;
      if (record && record.parentId === null) {
        const docKey = docPathKey(record.docPath);
        replyCount = (commentsByDocRef.current[docKey] ?? []).filter(
          (item) => item.parentId === id,
        ).length;
      }
      const ok = await confirmAction({
        title: "删除评论？",
        message:
          replyCount > 0
            ? `删除这条评论及其 ${replyCount} 条回复？此操作不可撤销。`
            : "删除这条评论？此操作不可撤销。",
        confirmLabel: "删除",
        cancelLabel: "取消",
        destructive: true,
      });
      if (!ok) return false;
      const isReply = record ? record.parentId !== null : false;
      try {
        await ipc.deleteComment(id);
        setCommentsByDoc((prev) => {
          const next: Record<string, CommentRecord[]> = {};
          let changed = false;
          for (const [key, list] of Object.entries(prev)) {
            const filtered = isReply
              ? list.filter((item) => item.id !== id)
              : list.filter((item) => item.id !== id && item.parentId !== id);
            if (filtered.length !== list.length) changed = true;
            next[key] = filtered;
          }
          return changed ? next : prev;
        });
        setActiveByDoc((prev) => {
          let changed = false;
          const next: Record<string, string> = {};
          for (const [key, activeId] of Object.entries(prev)) {
            if (activeId === id && !isReply) {
              changed = true;
              continue;
            }
            next[key] = activeId;
          }
          return changed ? next : prev;
        });
        setPendingCommentFocus((prev) =>
          prev && prev.commentId === id ? null : prev,
        );
        return true;
      } catch (err) {
        showToast(`删除失败：${clampError(err)}`, null, { type: "error" });
        return false;
      }
    },
    [findRecord, showToast],
  );

  const startRelocate = useCallback(
    (id: string) => {
      if (markdownSourceMode) {
        showToast("请切回所见即所得视图以重新定位批注", null, {
          type: "info",
        });
        return;
      }
      if (readingMode) {
        showToast("阅读模式下不可重新定位批注", null, { type: "warning" });
        return;
      }
      setRelocatingCommentId(id);
      setRightPanel("comments");
      showToast("请在正文中选择文字或块，再点击「重新定位到此」", null, {
        type: "info",
      });
    },
    [markdownSourceMode, readingMode, setRightPanel, showToast],
  );

  const cancelRelocate = useCallback(() => {
    setRelocatingCommentId(null);
  }, []);

  const relocateComment = useCallback(
    async (id: string, anchor: CommentAnchor): Promise<boolean> => {
      try {
        const record = await ipc.relocateComment(id, anchor);
        setCommentsByDoc((prev) => upsertRecord(prev, record));
        setRelocatingCommentId(null);
        const key = docPathKey(record.docPath);
        setActiveByDoc((prev) => ({ ...prev, [key]: id }));
        showToast("已重新定位评论", null, { type: "success" });
        return true;
      } catch (err) {
        showToast(`重新定位失败：${clampError(err)}`, null, { type: "error" });
        return false;
      }
    },
    [showToast],
  );

  const copyQuote = useCallback(
    async (quote: string) => {
      if (!quote) return;
      try {
        await navigator.clipboard.writeText(quote);
        showToast("已复制引用", null, { type: "success" });
      } catch {
        showToast("复制失败，请重试", null, { type: "error" });
      }
    },
    [showToast],
  );

  const reportResolutions = useCallback(
    (docKey: string, resolutions: Map<string, AnchorResolution>) => {
      setResolutionsByDoc((prev) => {
        const current = prev[docKey];
        if (current && sameResolutionMap(current, resolutions)) return prev;
        return { ...prev, [docKey]: resolutions };
      });
    },
    [],
  );

  const consumePendingCommentFocus = useCallback((seq: number) => {
    setPendingCommentFocus((prev) =>
      prev && prev.seq === seq ? null : prev,
    );
  }, []);

  /** Ask the active rich editor to scroll to a comment without taking focus. */
  const requestLocateComment = useCallback((id: string) => {
    const key = activeDocKeyRef.current;
    if (!key) return;
    const seq = focusSeqRef.current + 1;
    focusSeqRef.current = seq;
    setPendingCommentFocus({ docKey: key, commentId: id, seq });
  }, []);

  const toggleCommentsOpenMode = useCallback(() => {
    setCommentsOpenModeState((prev) => {
      const next: CommentsOpenMode =
        prev === "standard" ? "on-demand" : "standard";
      saveCommentsOpenMode(next);
      showToast(
        next === "on-demand"
          ? "评论栏将在打开文档时自动收起"
          : "评论栏保持当前打开方式",
        null,
        { type: "info" },
      );
      return next;
    });
  }, [showToast]);

  const openFolderComments = useCallback(
    (rootPath: string) => {
      const seq = folderSeqRef.current + 1;
      folderSeqRef.current = seq;
      setFolder({ root: rootPath, loading: true, error: null, data: null });
      void ipc
        .listFolderComments(rootPath)
        .then((data) => {
          if (folderSeqRef.current !== seq) return;
          setFolder({ root: rootPath, loading: false, error: null, data });
        })
        .catch((err) => {
          if (folderSeqRef.current !== seq) return;
          const code = (err as { code?: string } | null)?.code;
          const message =
            code === "PATH_OUTSIDE_WORKSPACE"
              ? "该文件夹未授权，无法查看评论"
              : clampError(err);
          if (code === "PATH_OUTSIDE_WORKSPACE") {
            showToast("该文件夹未授权，无法查看评论", null, { type: "error" });
          }
          setFolder({
            root: rootPath,
            loading: false,
            error: message,
            data: null,
          });
        });
    },
    [showToast],
  );

  const closeFolderComments = useCallback(() => {
    folderSeqRef.current += 1;
    setFolder({ root: null, loading: false, error: null, data: null });
  }, []);

  const retryFolderComments = useCallback(() => {
    if (folder.root) openFolderComments(folder.root);
  }, [folder.root, openFolderComments]);

  const jumpToFolderComment = useCallback(
    async (comment: CommentRecord) => {
      const docPath = comment.docPath;
      const key = docPathKey(docPath);
      closeFolderComments();
      const seq = focusSeqRef.current + 1;
      focusSeqRef.current = seq;
      setPendingCommentFocus({ docKey: key, commentId: comment.id, seq });
      const opened = await openPath(docPath);
      if (!opened) {
        setPendingCommentFocus((prev) =>
          prev && prev.seq === seq ? null : prev,
        );
        return;
      }
      setRightPanel("comments");
    },
    [closeFolderComments, openPath, setRightPanel],
  );

  return {
    // state
    commentsByDoc,
    activeDocKey,
    activeComments,
    activeLoading,
    activeError,
    activeDraft,
    activeCommentId,
    activeResolutions,
    draftFocusSeq,
    relocatingCommentId,
    pendingCommentFocus,
    commentsOpenMode,
    folderComments: folder,
    handlePathChangedRef,
    // derived / share helpers
    setActiveComment,
    openCommentsPanel,
    closeCommentsPanel,
    retryActiveComments,
    reportResolutions,
    // drafts
    createDraft,
    createDocumentDraft,
    updateDraftBody,
    cancelDraft,
    submitDraft,
    // thread operations
    replyComment,
    editComment,
    resolveComment,
    deleteComment,
    copyQuote,
    // locate / relocate
    startRelocate,
    cancelRelocate,
    relocateComment,
    consumePendingCommentFocus,
    requestLocateComment,
    // modes
    toggleCommentsOpenMode,
    // folder aggregate
    openFolderComments,
    closeFolderComments,
    retryFolderComments,
    jumpToFolderComment,
  };
}

function filterKeysUnder<T>(
  prev: Record<string, T>,
  baseKey: string,
): Record<string, T> {
  let changed = false;
  const next: Record<string, T> = {};
  for (const [key, value] of Object.entries(prev)) {
    if (keyIsUnder(key, baseKey)) {
      changed = true;
      continue;
    }
    next[key] = value;
  }
  return changed ? next : prev;
}
