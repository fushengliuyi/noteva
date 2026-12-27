/**
 * Migration import wizard (#58). A portal modal that walks through source
 * selection, read-only preview, target selection/conflict re-check, a running
 * progress view and a result summary. Every visible string comes from
 * `core/importWizard.ts`; disk work stays in the Rust commands bridged through
 * `ipc`, while this component owns focus, keyboard, IME and ARIA behavior.
 */
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type {
  KeyboardEvent as ReactKeyboardEvent,
  RefObject,
} from "react";
import { createPortal } from "react-dom";
import { isKeyRecording } from "../core/keyRecording";
import {
  AlertCircle,
  Check,
  FolderInput,
  FolderOpen,
  Loader2,
  X,
} from "lucide-react";
import { confirmAction } from "./ConfirmDialog";
import { pushToast } from "../core/toastStore";
import { joinFolderPath } from "../core/paths";
import {
  IMPORT_COPY,
  IMPORT_DEBOUNCE_MS,
  buildFailedDetailText,
  formatGroupedNumber,
  formatImportBytes,
  generateImportJobId,
  groupSkippedEntries,
  importConflictText,
  importErrorMessage,
  importFailureMessage,
  importFolderCreateErrorText,
  importKindBadge,
  importKindBasis,
  importOtherAttachmentCount,
  importPathBaseName,
  importResultHeading,
  importScanTruncatedText,
  importStepAnnouncement,
  importStepTitle,
  importSubfolderParentRelDir,
  importTargetAbsPath,
  importTargetDisplay,
  importTargetErrorMessage,
  listImportTargets,
  shortenMiddle,
  validateImportFolderName,
  type ImportTargetChoice,
  type ImportWizardStep,
} from "../core/importWizard";
import { ipc } from "../ipc/bridge";
import type {
  ImportAnalysis,
  ImportConflictPreview,
  ImportFailure,
  ImportProgress,
  ImportSkippedEntry,
  ImportSummary,
} from "../ipc/commands";
import type { AuthorizedPath, FileNode } from "../types/workspace";

export interface ImportWizardModalProps {
  folder: AuthorizedPath | null;
  tree: FileNode[];
  refreshFolder: (rootPath: string) => Promise<void>;
  openFolderPath: (picked: AuthorizedPath) => void | Promise<void>;
  onImported: (
    summary: ImportSummary,
    targetDir: string,
  ) => void | Promise<void>;
  onClose: () => void;
  /**
   * Fallback entry button when the element focused before opening (e.g. a
   * status-bar menu item or palette row) is unmounted before mount/close.
   */
  returnFocusRef?: RefObject<HTMLElement>;
}

const STEP_KEYS: Array<"source" | "preview" | "target"> = [
  "source",
  "preview",
  "target",
];
const EXTERNAL_SELECT_VALUE = "__import_external__";
const FOCUSABLE_SELECTOR =
  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])';

function stepIndexOf(step: ImportWizardStep): number {
  if (step === "source") return 0;
  if (step === "preview") return 1;
  if (step === "target") return 2;
  return -1;
}

function isComposingKey(
  event: KeyboardEvent | ReactKeyboardEvent<HTMLInputElement>,
): boolean {
  const native =
    "nativeEvent" in event
      ? (event.nativeEvent as KeyboardEvent)
      : (event as KeyboardEvent);
  return (
    native.isComposing === true ||
    native.keyCode === 229 ||
    ("keyCode" in event && event.keyCode === 229)
  );
}

function SourceCard({
  name,
  path,
  analysis,
}: {
  name: string;
  path: string;
  analysis: ImportAnalysis | null;
}) {
  const shownPath = shortenMiddle(path, 60);
  return (
    <div className="import-source-card">
      <div className="import-source-card-head">
        <FolderOpen size={16} aria-hidden="true" />
        <strong className="import-source-name">{name}</strong>
        {analysis && (
          <span className={`import-badge import-badge-${analysis.kind}`}>
            {importKindBadge(analysis.kind)}
          </span>
        )}
      </div>
      <div className="import-source-path" title={path}>
        {shownPath}
      </div>
      {analysis && (
        <>
          <p className="import-basis">
            {importKindBasis(analysis.kind, analysis.markers)}
          </p>
          {analysis.warnings.map((warning, index) => (
            <p key={`${index}:${warning}`} className="import-warning">
              {warning}
            </p>
          ))}
        </>
      )}
    </div>
  );
}

function ConflictRows({
  conflict,
}: {
  conflict: ImportConflictPreview | null;
}) {
  if (!conflict) {
    return (
      <div className="import-conflict-row">
        <p className="import-conflict-main">{IMPORT_COPY.conflict.needTarget}</p>
      </div>
    );
  }
  const text = importConflictText(conflict);
  return (
    <div className="import-conflict-row">
      <p className="import-conflict-main">{text.main}</p>
      {text.detail && <p className="import-conflict-detail">{text.detail}</p>}
    </div>
  );
}

function SkippedGroups({
  skipped,
  total,
}: {
  skipped: readonly ImportSkippedEntry[];
  total: number;
}) {
  const groups = groupSkippedEntries(skipped);
  return (
    <section className="import-skipped-section">
      <h3 className="import-section-title">
        {IMPORT_COPY.skipped.heading(total)}
      </h3>
      {total === 0 ? (
        <p className="import-muted">{IMPORT_COPY.skipped.empty}</p>
      ) : (
        groups.map((group) => (
          <div key={group.reason} className="import-skip-group">
            <h4 className="import-skip-group-title">
              <span>{group.label}</span>
              <span className="import-skip-count">
                {formatGroupedNumber(group.total)}
              </span>
            </h4>
            <ul role="list" className="import-skip-list">
              {group.items.map((entry) => (
                <li
                  key={`${entry.reason}:${entry.relPath}`}
                  className="import-skip-item"
                >
                  {entry.relPath}
                </li>
              ))}
            </ul>
            {group.moreLabel && (
              <p className="import-skip-more">{group.moreLabel}</p>
            )}
          </div>
        ))
      )}
    </section>
  );
}

export function ImportWizardModal({
  folder,
  tree,
  refreshFolder,
  openFolderPath,
  onImported,
  onClose,
  returnFocusRef,
}: ImportWizardModalProps) {
  const titleId = useId();
  const subfolderInputId = useId();
  const cardRef = useRef<HTMLDivElement | null>(null);
  const modalTitleRef = useRef<HTMLHeadingElement | null>(null);
  const stepHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const selectRef = useRef<HTMLSelectElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const mountedRef = useRef(true);
  const confirmOpenRef = useRef(false);
  const progressUnlistenRef = useRef<(() => void) | null>(null);
  const sourceSeqRef = useRef(0);
  const targetSeqRef = useRef(0);
  const firstStepRenderRef = useRef(true);

  const [step, setStep] = useState<ImportWizardStep>("source");
  const [announcement, setAnnouncement] = useState(() =>
    importStepAnnouncement("source"),
  );
  const [source, setSource] = useState<AuthorizedPath | null>(null);
  const [analysis, setAnalysis] = useState<ImportAnalysis | null>(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [sourceError, setSourceError] = useState<string | null>(null);
  const [targetChoice, setTargetChoice] = useState<ImportTargetChoice | null>(
    () => (folder ? { kind: "in-folder", relDir: "" } : null),
  );
  const [targetPreview, setTargetPreview] = useState<ImportConflictPreview | null>(
    null,
  );
  const [targetChecking, setTargetChecking] = useState(false);
  const [targetError, setTargetError] = useState<string | null>(null);
  const [skipExisting, setSkipExisting] = useState(false);
  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [folderCreateError, setFolderCreateError] = useState<string | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const [progress, setProgress] = useState<ImportProgress | null>(null);
  const [cancelRequested, setCancelRequested] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [summary, setSummary] = useState<ImportSummary | null>(null);
  const [runError, setRunError] = useState<string | null>(null);

  const targetAbs = useMemo(
    () => importTargetAbsPath(folder, targetChoice),
    [folder, targetChoice],
  );
  const targetOptions = useMemo(() => listImportTargets(tree), [tree]);
  const canStart =
    !!source &&
    !!analysis &&
    analysis.hasImportable &&
    !!targetAbs &&
    !targetChecking &&
    targetError === null;

  // Mount/unmount: capture and restore focus, and release any progress
  // subscription left open when the modal closes mid-import.
  useEffect(() => {
    mountedRef.current = true;
    const active = document.activeElement;
    previousFocusRef.current =
      active instanceof HTMLElement &&
      active !== document.body &&
      active !== document.documentElement
        ? active
        : null;
    const timer = window.setTimeout(() => cardRef.current?.focus(), 0);
    return () => {
      mountedRef.current = false;
      window.clearTimeout(timer);
      const unlisten = progressUnlistenRef.current;
      progressUnlistenRef.current = null;
      try {
        unlisten?.();
      } catch {
        // Ignore a listener that is already detached.
      }
      const previous = previousFocusRef.current;
      if (previous && previous.isConnected) {
        previous.focus();
        return;
      }
      // The opener (e.g. a status-bar menu item or command-palette row) was
      // unmounted before capture: fall back to the entry button.
      const fallback = returnFocusRef?.current;
      if (fallback && fallback.isConnected) fallback.focus();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Move focus and announce every step change (the initial card focus stays).
  useEffect(() => {
    if (firstStepRenderRef.current) {
      firstStepRenderRef.current = false;
      return;
    }
    setAnnouncement(importStepAnnouncement(step));
    const target =
      step === "running" || step === "result"
        ? modalTitleRef.current
        : stepHeadingRef.current;
    target?.focus();
  }, [step]);

  // Debounced target re-analysis; stale responses are dropped by sequence.
  useEffect(() => {
    targetSeqRef.current += 1;
    const seq = targetSeqRef.current;
    if (step !== "target" || !source) return;
    if (!targetAbs) {
      setTargetPreview(null);
      setTargetChecking(false);
      setTargetError(null);
      return;
    }
    setTargetChecking(true);
    setTargetError(null);
    setTargetPreview(null);
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const result = await ipc.analyzeImportSource(source.path, targetAbs);
          if (!mountedRef.current || seq !== targetSeqRef.current) return;
          setTargetPreview(result.conflict);
          setTargetError(null);
          setTargetChecking(false);
        } catch (err) {
          if (!mountedRef.current || seq !== targetSeqRef.current) return;
          setTargetPreview(null);
          setTargetError(importTargetErrorMessage(err));
          setTargetChecking(false);
        }
      })();
    }, IMPORT_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [step, source, targetAbs]);

  // Focus the inline subfolder input when it opens.
  useEffect(() => {
    if (!newFolderOpen) return;
    const timer = window.setTimeout(() => folderInputRef.current?.focus(), 0);
    return () => window.clearTimeout(timer);
  }, [newFolderOpen]);

  const requestCancelConfirm = async () => {
    if (confirmOpenRef.current) return;
    if (step !== "running") return;
    confirmOpenRef.current = true;
    setConfirmOpen(true);
    const processed = progress?.processed ?? 0;
    const total = progress?.total ?? 0;
    let confirmed = false;
    try {
      confirmed = await confirmAction({
        title: IMPORT_COPY.cancelConfirm.title,
        message: IMPORT_COPY.cancelConfirm.message(processed, total),
        cancelLabel: IMPORT_COPY.buttons.continueImport,
        confirmLabel: IMPORT_COPY.buttons.cancelImport,
        destructive: true,
      });
    } finally {
      confirmOpenRef.current = false;
      if (mountedRef.current) setConfirmOpen(false);
    }
    if (!confirmed || !mountedRef.current) return;
    const activeJob = jobId;
    if (!activeJob) return;
    setCancelRequested(true);
    try {
      await ipc.cancelImport(activeJob);
    } catch {
      // The job may have finished just before the request landed.
    }
  };

  const requestClose = () => {
    if (step === "running") {
      void requestCancelConfirm();
      return;
    }
    onClose();
  };

  // Window-level keyboard: IME guard, Esc, and a focus loop inside the card.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isKeyRecording()) return;
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Tab") {
        // While the cancel confirmation is open, ConfirmDialog owns Tab so the
        // confirm dialog's two buttons loop instead of being pulled back into
        // the wizard card underneath.
        if (confirmOpenRef.current) return;
        const card = cardRef.current;
        if (!card) return;
        const focusables = Array.from(
          card.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        );
        if (focusables.length === 0) {
          event.preventDefault();
          card.focus();
          return;
        }
        const active = document.activeElement as HTMLElement | null;
        const index = active ? focusables.indexOf(active) : -1;
        if (event.shiftKey) {
          if (index <= 0) {
            event.preventDefault();
            focusables[focusables.length - 1].focus();
          }
        } else if (index === -1 || index === focusables.length - 1) {
          event.preventDefault();
          focusables[0].focus();
        }
        return;
      }
      if (event.key !== "Escape") return;
      if (confirmOpenRef.current || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      if (step === "running") {
        void requestCancelConfirm();
      } else {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  const runAnalyzeSource = async (picked: AuthorizedPath) => {
    sourceSeqRef.current += 1;
    const seq = sourceSeqRef.current;
    setAnalyzing(true);
    setSourceError(null);
    setAnalysis(null);
    try {
      const result = await ipc.analyzeImportSource(
        picked.path,
        folder ? folder.path : null,
      );
      if (!mountedRef.current || seq !== sourceSeqRef.current) return;
      setAnalysis(result);
    } catch (err) {
      if (!mountedRef.current || seq !== sourceSeqRef.current) return;
      setSourceError(importErrorMessage(err));
    } finally {
      if (mountedRef.current && seq === sourceSeqRef.current) {
        setAnalyzing(false);
      }
    }
  };

  const handlePickSource = async () => {
    if (analyzing) return;
    setSourceError(null);
    let picked: AuthorizedPath | null = null;
    try {
      picked = await ipc.pickImportSourceFolder();
    } catch (err) {
      if (mountedRef.current) setSourceError(importErrorMessage(err));
      return;
    }
    if (!picked || !mountedRef.current) return;
    setSource(picked);
    await runAnalyzeSource(picked);
  };

  const handlePickExternalTarget = async () => {
    try {
      const picked = await ipc.pickImportTargetFolder();
      if (!picked || !mountedRef.current) return;
      setTargetError(null);
      setTargetChoice({ kind: "external", auth: picked });
    } catch (err) {
      if (mountedRef.current) setTargetError(importTargetErrorMessage(err));
    }
  };

  const handleSelectTarget = (value: string) => {
    if (!folder) return;
    if (value === EXTERNAL_SELECT_VALUE) return;
    setFolderCreateError(null);
    setTargetChoice({ kind: "in-folder", relDir: value });
  };

  const closeSubfolderInput = () => {
    setNewFolderOpen(false);
    setNewFolderName("");
    setFolderCreateError(null);
    window.setTimeout(() => selectRef.current?.focus(), 0);
  };

  const handleCreateSubfolder = async () => {
    if (!folder || creatingFolder) return;
    const validation = validateImportFolderName(newFolderName);
    if (!validation.ok) {
      setFolderCreateError(validation.message);
      return;
    }
    const parentRel = importSubfolderParentRelDir(targetChoice);
    const parentDir = joinFolderPath(folder.path, parentRel);
    setFolderCreateError(null);
    setCreatingFolder(true);
    try {
      await ipc.createPathEntry({
        parentDir,
        name: validation.name,
        kind: "folder",
      });
      try {
        await refreshFolder(folder.path);
      } catch {
        // The tree refresh is best-effort; the folder already exists.
      }
      if (!mountedRef.current) return;
      const nextRel = parentRel
        ? `${parentRel}/${validation.name}`
        : validation.name;
      setTargetChoice({ kind: "in-folder", relDir: nextRel });
      setNewFolderOpen(false);
      setNewFolderName("");
      window.setTimeout(() => selectRef.current?.focus(), 0);
    } catch (err) {
      if (!mountedRef.current) return;
      setFolderCreateError(importFolderCreateErrorText(err));
    } finally {
      if (mountedRef.current) setCreatingFolder(false);
    }
  };

  const handleSubfolderKeyDown = (
    event: ReactKeyboardEvent<HTMLInputElement>,
  ) => {
    if (isComposingKey(event)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeSubfolderInput();
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      void handleCreateSubfolder();
    }
  };

  const handleStartImport = async () => {
    if (!canStart || !source || !targetAbs) return;
    const newJobId = generateImportJobId();
    let unlisten: (() => void) | null = null;
    const cleanup = () => {
      const active = unlisten;
      unlisten = null;
      if (progressUnlistenRef.current === active) {
        progressUnlistenRef.current = null;
      }
      try {
        active?.();
      } catch {
        // Ignore a listener that is already detached.
      }
    };
    setJobId(newJobId);
    setProgress(null);
    setSummary(null);
    setRunError(null);
    setCancelRequested(false);
    setStep("running");
    try {
      unlisten = await ipc.onImportProgress((incoming) => {
        if (!mountedRef.current) return;
        if (incoming.jobId !== newJobId) return;
        setProgress(incoming);
      });
      progressUnlistenRef.current = unlisten;
      if (!mountedRef.current) {
        cleanup();
        return;
      }
      const request = {
        jobId: newJobId,
        sourceDir: source.path,
        targetDir: targetAbs,
        skipExisting,
      };
      const result = await ipc.executeImport(request);
      if (!mountedRef.current) return;
      setSummary(result);
      setStep("result");
      void Promise.resolve(onImported(result, targetAbs)).catch(() => {});
    } catch (err) {
      if (!mountedRef.current) return;
      setSummary(null);
      setRunError(importErrorMessage(err));
      setStep("result");
    } finally {
      cleanup();
    }
  };

  const handleCopyFailures = async (failed: readonly ImportFailure[]) => {
    const sourceDir = summary?.sourceDir ?? source?.path ?? "";
    const targetDir = summary?.targetDir ?? targetAbs ?? "";
    const text = buildFailedDetailText(sourceDir, targetDir, failed);
    try {
      if (
        typeof navigator === "undefined" ||
        !navigator.clipboard ||
        typeof navigator.clipboard.writeText !== "function"
      ) {
        throw new Error("clipboard unavailable");
      }
      await navigator.clipboard.writeText(text);
      pushToast({ message: IMPORT_COPY.toasts.copiedFailedDetail, type: "success" });
    } catch {
      pushToast({
        message: IMPORT_COPY.toasts.copyFailedDetailFailed,
        type: "error",
      });
    }
  };

  const handleReveal = async (targetDir: string) => {
    try {
      await ipc.revealInFileManager(targetDir);
    } catch {
      pushToast({ message: IMPORT_COPY.toasts.revealUnavailable, type: "error" });
    }
  };

  const handleOpenTargetFolder = async (targetDir: string) => {
    try {
      await Promise.resolve(
        openFolderPath({
          path: targetDir,
          name: importPathBaseName(targetDir),
          isDir: true,
        }),
      );
    } catch {
      // Opening the folder is handled by the app shell.
    } finally {
      onClose();
    }
  };

  const headerTitle =
    step === "running"
      ? IMPORT_COPY.runningTitle
      : step === "result"
        ? IMPORT_COPY.resultHeader
        : IMPORT_COPY.title;
  const currentStepIndex = stepIndexOf(step);

  const selectValue =
    targetChoice?.kind === "external"
      ? EXTERNAL_SELECT_VALUE
      : targetChoice?.kind === "in-folder"
        ? targetChoice.relDir
        : "";

  const renderStepBody = () => {
    if (step === "source") {
      const sourcePath = analysis?.sourceDir ?? source?.path ?? "";
      return (
        <div
          className="import-step-panel"
          aria-busy={analyzing ? "true" : undefined}
        >
          {!source ? (
            <div className="import-dropzone" data-import-dropzone>
              <FolderInput size={30} aria-hidden="true" />
              <p className="import-dropzone-title">
                {IMPORT_COPY.dropzone.title}
              </p>
              <p className="import-dropzone-hint">
                {IMPORT_COPY.dropzone.hint}
              </p>
              <button
                type="button"
                className="primary-btn import-primary"
                onClick={() => void handlePickSource()}
                disabled={analyzing}
              >
                {IMPORT_COPY.buttons.selectFolder}
              </button>
            </div>
          ) : (
            <>
              <SourceCard
                name={source.name}
                path={sourcePath}
                analysis={analysis}
              />
              <div className="import-source-actions">
                <button
                  type="button"
                  className="import-secondary-btn"
                  onClick={() => void handlePickSource()}
                  disabled={analyzing}
                >
                  {IMPORT_COPY.buttons.reselect}
                </button>
              </div>
            </>
          )}
          {analyzing && (
            <div className="import-inline-status" role="status" aria-live="polite">
              <Loader2 size={14} className="import-spin" aria-hidden="true" />
              <span>{IMPORT_COPY.analyzing}</span>
            </div>
          )}
          {sourceError && (
            <div className="import-error" role="alert">
              <AlertCircle size={14} aria-hidden="true" />
              <span>{sourceError}</span>
            </div>
          )}
          {analysis && !analysis.hasImportable && (
            <div className="import-empty-hint">{IMPORT_COPY.emptySource}</div>
          )}
        </div>
      );
    }

    if (step === "preview") {
      if (!analysis) {
        return <div className="import-step-panel" />;
      }
      const otherCount = importOtherAttachmentCount(analysis);
      return (
        <div className="import-step-panel import-preview">
          <SourceCard
            name={source?.name ?? ""}
            path={analysis.sourceDir}
            analysis={analysis}
          />
          <div className="import-stats-grid">
            <div className="import-stat-card">
              <span className="import-stat-label">
                {IMPORT_COPY.stats.markdownFiles}
              </span>
              <span className="import-stat-value">
                {formatGroupedNumber(analysis.markdownCount)}
              </span>
              <span className="import-stat-sub">
                {formatImportBytes(analysis.markdownBytes)}
              </span>
            </div>
            <div className="import-stat-card">
              <span className="import-stat-label">
                {IMPORT_COPY.stats.images}
              </span>
              <span className="import-stat-value">
                {formatGroupedNumber(analysis.imageCount)}
              </span>
            </div>
            <div className="import-stat-card">
              <span className="import-stat-label">
                {IMPORT_COPY.stats.otherAttachments}
              </span>
              <span className="import-stat-value">
                {formatGroupedNumber(otherCount)}
              </span>
              <span className="import-stat-sub">
                {IMPORT_COPY.stats.attachmentsTotal}{" "}
                {formatImportBytes(analysis.attachmentBytes)}
              </span>
            </div>
            <div className="import-stat-card">
              <span className="import-stat-label">
                {IMPORT_COPY.stats.copyTotalSize}
              </span>
              <span className="import-stat-value">
                {formatImportBytes(analysis.totalBytes)}
              </span>
            </div>
            <div className="import-stat-card">
              <span className="import-stat-label">
                {IMPORT_COPY.stats.folders}
              </span>
              <span className="import-stat-value">
                {formatGroupedNumber(analysis.dirCount)}
              </span>
              <span className="import-stat-sub">
                {IMPORT_COPY.stats.folderCount(analysis.dirCount)}
              </span>
            </div>
          </div>
          {analysis.scanTruncated && (
            <div className="import-warning-bar">
              {importScanTruncatedText(analysis.scanLimit)}
            </div>
          )}
          <ConflictRows conflict={analysis.conflict} />
          <SkippedGroups
            skipped={analysis.skipped}
            total={analysis.skippedTotal}
          />
          {!analysis.hasImportable && (
            <div className="import-empty-hint">{IMPORT_COPY.emptySource}</div>
          )}
        </div>
      );
    }

    if (step === "target") {
      return (
        <div
          className="import-step-panel import-target"
          aria-busy={targetChecking ? "true" : undefined}
        >
          {folder ? (
            <div className="import-target-controls">
              <div className="import-target-row">
                <select
                  ref={selectRef}
                  className="import-target-select"
                  aria-label={IMPORT_COPY.target.selectLabel}
                  value={selectValue}
                  disabled={creatingFolder}
                  onChange={(event) => handleSelectTarget(event.target.value)}
                >
                  <option value="">
                    {IMPORT_COPY.target.rootOption(folder.name)}
                  </option>
                  {targetOptions.map((option) => (
                    <option key={option.relPath} value={option.relPath}>
                      {option.label}
                    </option>
                  ))}
                  {targetChoice?.kind === "external" && (
                    <option value={EXTERNAL_SELECT_VALUE}>
                      {IMPORT_COPY.target.otherOption(targetChoice.auth.path)}
                    </option>
                  )}
                </select>
                <div className="import-target-actions">
                  <button
                    type="button"
                    className="import-secondary-btn"
                    onClick={() => {
                      setNewFolderOpen(true);
                      setNewFolderName("");
                      setFolderCreateError(null);
                    }}
                    disabled={creatingFolder}
                  >
                    {IMPORT_COPY.buttons.createSubfolder}
                  </button>
                  <button
                    type="button"
                    className="import-secondary-btn"
                    onClick={() => void handlePickExternalTarget()}
                    disabled={creatingFolder}
                  >
                    {IMPORT_COPY.buttons.selectOtherFolder}
                  </button>
                </div>
              </div>
              {newFolderOpen && (
                <div className="import-subfolder-row">
                  <label
                    className="import-subfolder-label"
                    htmlFor={subfolderInputId}
                  >
                    {IMPORT_COPY.target.subfolderLabel}
                  </label>
                  <input
                    ref={folderInputRef}
                    id={subfolderInputId}
                    className="import-subfolder-input"
                    type="text"
                    value={newFolderName}
                    autoComplete="off"
                    spellCheck={false}
                    disabled={creatingFolder}
                    onChange={(event) => {
                      setNewFolderName(event.target.value);
                      setFolderCreateError(null);
                    }}
                    onKeyDown={handleSubfolderKeyDown}
                  />
                  <button
                    type="button"
                    className="primary-btn import-primary"
                    onClick={() => void handleCreateSubfolder()}
                    disabled={creatingFolder}
                    aria-busy={creatingFolder ? "true" : undefined}
                  >
                    {IMPORT_COPY.buttons.create}
                  </button>
                </div>
              )}
              {folderCreateError && (
                <div className="import-error" role="alert">
                  <AlertCircle size={14} aria-hidden="true" />
                  <span>{folderCreateError}</span>
                </div>
              )}
            </div>
          ) : (
            <div className="import-target-controls">
              <p className="import-no-folder-hint">
                {IMPORT_COPY.target.noFolderHint}
              </p>
              <button
                type="button"
                className="import-secondary-btn"
                onClick={() => void handlePickExternalTarget()}
              >
                {IMPORT_COPY.buttons.selectTargetFolder}
              </button>
            </div>
          )}
          {targetChecking && (
            <div className="import-inline-status" role="status" aria-live="polite">
              <Loader2 size={14} className="import-spin" aria-hidden="true" />
              <span>{IMPORT_COPY.target.checking}</span>
            </div>
          )}
          {targetError && (
            <div className="import-error" role="alert">
              <AlertCircle size={14} aria-hidden="true" />
              <span>{targetError}</span>
            </div>
          )}
          {!targetChecking && !targetError && targetPreview && (
            <ConflictRows conflict={targetPreview} />
          )}
          {targetAbs && (
            <p className="import-target-summary" title={targetAbs}>
              {importTargetDisplay(folder, targetChoice)}
            </p>
          )}
          {targetAbs && (
            <div className="import-skip-existing">
              <label className="import-checkbox-row">
                <input
                  type="checkbox"
                  checked={skipExisting}
                  onChange={(event) => setSkipExisting(event.target.checked)}
                />
                <span>{IMPORT_COPY.skipExisting.label}</span>
              </label>
              <p className="import-help">{IMPORT_COPY.skipExisting.help}</p>
            </div>
          )}
        </div>
      );
    }

    if (step === "running") {
      const copying = progress?.phase === "copying";
      const processed = progress?.processed ?? 0;
      const total = progress?.total ?? 0;
      const renamed = progress?.renamedCount ?? 0;
      const failed = progress?.failedCount ?? 0;
      const percent =
        total > 0 ? Math.min(100, Math.max(0, (processed / total) * 100)) : 0;
      return (
        <div
          className="import-step-panel import-running"
          aria-busy={cancelRequested ? "true" : undefined}
        >
          {copying ? (
            <>
              <div
                className="import-progress-track"
                role="progressbar"
                aria-label={IMPORT_COPY.running.progressLabel}
                aria-valuemin={0}
                aria-valuemax={total}
                aria-valuenow={processed}
                aria-live="off"
              >
                <div
                  className="import-progress-fill"
                  style={{ width: `${percent}%` }}
                />
              </div>
              <div className="import-progress-head" aria-live="off">
                <span className="import-progress-main">
                  {IMPORT_COPY.running.copyingFiles(processed, total)}
                </span>
                <span className="import-progress-bytes">
                  {formatImportBytes(progress?.bytesDone ?? 0)} /{" "}
                  {formatImportBytes(progress?.bytesTotal ?? 0)}
                </span>
              </div>
            </>
          ) : (
            <>
              <div
                className="import-progress-track is-indeterminate"
                aria-hidden="true"
                data-import-indeterminate=""
              >
                <div className="import-progress-fill" />
              </div>
              <p className="import-progress-main" aria-live="off">
                {IMPORT_COPY.running.scanning}
              </p>
              <p className="import-progress-sub" aria-live="off">
                {IMPORT_COPY.running.visitedEntries(processed)}
              </p>
            </>
          )}
          <div className="import-progress-secondary" aria-live="off">
            {progress?.currentRelPath && (
              <span
                className="import-progress-path"
                title={progress.currentRelPath}
              >
                {shortenMiddle(progress.currentRelPath, 56)}
              </span>
            )}
            {(renamed > 0 || failed > 0) && (
              <span className="import-progress-counts">
                {IMPORT_COPY.running.renamedFailed(renamed, failed)}
              </span>
            )}
          </div>
        </div>
      );
    }

    // step === "result"
    const heading = importResultHeading(summary, runError);
    return (
      <div className="import-step-panel import-result">
        <h2 className="import-result-title">{heading.title}</h2>
        {heading.description && (
          <p className="import-result-description">{heading.description}</p>
        )}
        {runError !== null || !summary ? (
          <div className="import-error" role="alert">
            <AlertCircle size={14} aria-hidden="true" />
            <span>{runError ?? IMPORT_COPY.errors.fallback}</span>
          </div>
        ) : (
          <>
            <p className="import-result-target" title={summary.targetDir}>
              {IMPORT_COPY.result.targetLinePrefix}
              {summary.targetDir}
            </p>
            <dl className="import-result-stats">
              <div className="import-result-stat">
                <dt>{IMPORT_COPY.result.stats.imported}</dt>
                <dd>
                  {formatGroupedNumber(summary.importedCount)}
                  <span className="import-stat-sub">
                    {IMPORT_COPY.result.stats.renamed}{" "}
                    {formatGroupedNumber(summary.renamedCount)}
                  </span>
                </dd>
              </div>
              {summary.skippedExistingCount > 0 && (
                <div className="import-result-stat">
                  <dt>{IMPORT_COPY.result.stats.skippedExisting}</dt>
                  <dd>{formatGroupedNumber(summary.skippedExistingCount)}</dd>
                </div>
              )}
              <div className="import-result-stat">
                <dt>{IMPORT_COPY.result.stats.skipped}</dt>
                <dd>{formatGroupedNumber(summary.skippedCount)}</dd>
              </div>
              <div className="import-result-stat">
                <dt>{IMPORT_COPY.result.stats.failed}</dt>
                <dd>{formatGroupedNumber(summary.failedCount)}</dd>
              </div>
              <div className="import-result-stat">
                <dt>{IMPORT_COPY.result.stats.bytesCopied}</dt>
                <dd>{formatImportBytes(summary.bytesCopied)}</dd>
              </div>
            </dl>
            <p className="import-result-dirs">
              {IMPORT_COPY.result.dirsLine(
                summary.createdDirCount,
                summary.mergedDirCount,
                summary.renamedDirCount,
              )}
            </p>
            <SkippedGroups
              skipped={summary.skipped}
              total={summary.skippedCount}
            />
            {summary.failedCount > 0 && (
              <section className="import-failures">
                <h3 className="import-section-title">
                  {IMPORT_COPY.result.failedDetailHeading(summary.failedCount)}
                </h3>
                <ul role="list" className="import-failure-list">
                  {summary.failed.map((failure, index) => (
                    <li
                      key={`${index}:${failure.relPath}`}
                      className="import-failure-item"
                    >
                      {failure.relPath} — {importFailureMessage(failure.code)}（
                      {failure.message}）
                    </li>
                  ))}
                </ul>
                {summary.failedTruncated && (
                  <p className="import-muted">
                    {IMPORT_COPY.result.failedTruncated(summary.failedCount)}
                  </p>
                )}
                <div className="import-failure-actions">
                  <button
                    type="button"
                    className="import-secondary-btn"
                    onClick={() => void handleCopyFailures(summary.failed)}
                  >
                    {IMPORT_COPY.buttons.copyFailedDetail}
                  </button>
                </div>
              </section>
            )}
          </>
        )}
      </div>
    );
  };

  const renderFooter = () => {
    if (step === "source") {
      return (
        <>
          <button type="button" className="import-footer-btn" onClick={onClose}>
            {IMPORT_COPY.buttons.cancel}
          </button>
          <button
            type="button"
            className="primary-btn import-primary"
            onClick={() => setStep("preview")}
            disabled={analyzing || !analysis || !analysis.hasImportable}
            aria-busy={analyzing ? "true" : undefined}
          >
            {IMPORT_COPY.buttons.next}
          </button>
        </>
      );
    }
    if (step === "preview") {
      return (
        <>
          <button
            type="button"
            className="import-footer-btn"
            onClick={() => setStep("source")}
          >
            {IMPORT_COPY.buttons.previous}
          </button>
          <button
            type="button"
            className="primary-btn import-primary"
            onClick={() => setStep("target")}
            disabled={!analysis || !analysis.hasImportable}
          >
            {IMPORT_COPY.buttons.next}
          </button>
        </>
      );
    }
    if (step === "target") {
      return (
        <>
          <button type="button" className="import-footer-btn" onClick={onClose}>
            {IMPORT_COPY.buttons.cancel}
          </button>
          <button
            type="button"
            className="import-footer-btn"
            onClick={() => setStep("preview")}
          >
            {IMPORT_COPY.buttons.previous}
          </button>
          <button
            type="button"
            className="primary-btn import-primary"
            onClick={() => void handleStartImport()}
            disabled={!canStart}
          >
            {IMPORT_COPY.buttons.startImport}
          </button>
        </>
      );
    }
    if (step === "running") {
      return (
        <button
          type="button"
          className="import-footer-btn"
          onClick={() => void requestCancelConfirm()}
          disabled={cancelRequested}
          aria-busy={cancelRequested ? "true" : undefined}
        >
          {cancelRequested
            ? IMPORT_COPY.buttons.cancelling
            : IMPORT_COPY.buttons.cancelImport}
        </button>
      );
    }
    if (runError !== null || !summary) {
      return (
        <button
          type="button"
          className="primary-btn import-primary"
          onClick={onClose}
        >
          {IMPORT_COPY.buttons.close}
        </button>
      );
    }
    const external = targetChoice?.kind === "external";
    return (
      <>
        <button type="button" className="import-footer-btn" onClick={onClose}>
          {IMPORT_COPY.buttons.close}
        </button>
        <button
          type="button"
          className="import-footer-btn"
          onClick={() => void handleReveal(summary.targetDir)}
        >
          {IMPORT_COPY.buttons.revealInFileManager}
        </button>
        {external ? (
          <button
            type="button"
            className="primary-btn import-primary"
            onClick={() => void handleOpenTargetFolder(summary.targetDir)}
          >
            {IMPORT_COPY.buttons.openTargetInTree}
          </button>
        ) : (
          <button
            type="button"
            className="primary-btn import-primary"
            onClick={onClose}
          >
            {IMPORT_COPY.buttons.done}
          </button>
        )}
      </>
    );
  };

  return createPortal(
    <div className="modal-backdrop" onClick={requestClose}>
      <div
        ref={cardRef}
        className="modal-card import-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-hidden={confirmOpen ? "true" : undefined}
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="import-header modal-header">
          <div className="import-title-row">
            <FolderInput size={16} aria-hidden="true" />
            <h3 id={titleId} ref={modalTitleRef} tabIndex={-1}>
              {headerTitle}
            </h3>
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={requestClose}
            aria-label={IMPORT_COPY.aria.close}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>

        {currentStepIndex >= 0 && (
          <ol className="import-steps" aria-label={IMPORT_COPY.aria.steps}>
            {STEP_KEYS.map((key, index) => {
              const current = step === key;
              const done = currentStepIndex > index;
              return (
                <li
                  key={key}
                  className={`import-step-item${current ? " is-current" : ""}${done ? " is-done" : ""}`}
                  aria-current={current ? "step" : undefined}
                >
                  <span className="import-step-index" aria-hidden="true">
                    {done ? <Check size={12} /> : index + 1}
                  </span>
                  <span className="import-step-long">
                    {IMPORT_COPY.steps[key]}
                  </span>
                  <span className="import-step-short">
                    {IMPORT_COPY.shortSteps[key]}
                  </span>
                </li>
              );
            })}
          </ol>
        )}

        <div className="import-body">
          <div
            className="import-sr-only"
            role="status"
            aria-live="polite"
            data-import-announcer=""
          >
            {announcement}
          </div>
          {currentStepIndex >= 0 && (
            <h2
              ref={stepHeadingRef}
              className="import-step-title"
              tabIndex={-1}
            >
              {importStepTitle(step)}
            </h2>
          )}
          {renderStepBody()}
        </div>

        <div className="import-footer">{renderFooter()}</div>
      </div>
    </div>,
    document.body,
  );
}
