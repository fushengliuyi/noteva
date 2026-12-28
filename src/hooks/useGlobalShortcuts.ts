import { useEffect } from "react";
import type { MutableRefObject } from "react";
import {
  selectPaneTabs,
  type PaneLayout,
} from "../core/paneLayout";
import { EDITOR_ZOOM_STEP } from "../app/appSupport";
import {
  chordFromEvent,
  chordHasModifier,
  DEFAULT_KEYMAP,
  getAction,
  lookupAction,
  type ResolvedKeymap,
} from "../core/keybindings";
import { isKeyRecording } from "../core/keyRecording";
import { ipc } from "../ipc/bridge";
import type { FolderRoot } from "../types/workspace";
import type { DocumentSession } from "../types/document";
import type { ToastType } from "../core/toastStore";
import type { SaveOutcome } from "../core/saveQueue";
import { isEditableTableCellTarget } from "../core/tableOps";

/** Overlays that own keyboard/mouse input; navigation shortcuts ignore them. */
const OVERLAY_SELECTOR =
  ".modal-backdrop, .slash-menu, .floating-toolbar, .status-menu, .editor-find-bar, .block-menu, .tab-menu, .comment-hover-card";

/** True when an element that owns keyboard/mouse input is present. */
export function hasBlockingOverlay(root: ParentNode = document): boolean {
  return Boolean(root.querySelector(OVERLAY_SELECTOR));
}

function overlayOpen(): boolean {
  return hasBlockingOverlay(document);
}

function isFormFieldTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName.toLowerCase();
  return tag === "input" || tag === "textarea" || tag === "select";
}

/**
 * `edit.toggleVim` follows PRD P-09=A: form fields stay excluded, and other
 * contenteditable regions (`.cm-content`, non-editor contenteditable) stay
 * excluded, while the ProseMirror WYSIWYG root and its descendants allow it.
 */
function isToggleVimExcludedTarget(target: EventTarget | null): boolean {
  if (isFormFieldTarget(target)) return true;
  if (!(target instanceof Element)) return false;
  const inContentEditable =
    target.closest('[contenteditable="true"], [contenteditable=""]') !== null;
  return inContentEditable && target.closest(".ProseMirror") === null;
}

function isAltOnly(e: KeyboardEvent | { altKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean }): boolean {
  return Boolean(e.altKey) && !e.ctrlKey && !e.metaKey && !e.shiftKey;
}

interface GlobalShortcutDeps {
  keymap: ResolvedKeymap;
  setParagraphFocus: React.Dispatch<React.SetStateAction<boolean>>;
  focusMode: boolean;
  setFocusMode: React.Dispatch<React.SetStateAction<boolean>>;
  paneLayoutRef: MutableRefObject<PaneLayout>;
  tabsRef: MutableRefObject<DocumentSession[]>;
  handleSelectPaneTab: (paneId: PaneLayout["activePane"], key: string) => void;
  handleNavigateBack: () => void;
  handleNavigateForward: () => void;
  adjustEditorZoom: (delta: number) => void;
  resetEditorZoom: () => void;
  activeSessionRef: MutableRefObject<DocumentSession | null>;
  saveAsSession: (target: DocumentSession) => Promise<DocumentSession | null>;
  flushActiveSave: () => Promise<SaveOutcome>;
  showToast: (
    msg: string,
    action?: { label: string; onClick: () => void } | null,
    options?: { type?: ToastType; detail?: string; duration?: number },
  ) => void;
  handleOpenFolderDialog: () => Promise<void>;
  handleOpenFileDialog: () => Promise<void>;
  handleNewUntitled: () => void;
  rootsRef: MutableRefObject<FolderRoot[]>;
  setSearchModal: React.Dispatch<React.SetStateAction<"closed" | "files" | "content">>;
  setCommandPaletteOpen: React.Dispatch<React.SetStateAction<boolean>>;
  handleCloseTabRef: MutableRefObject<(key: string | null) => void>;
  activeKeyRef: MutableRefObject<string | null>;
  cycleTab: (delta: number) => void;
  reopenClosedTab: () => void;
  setMarkdownSourceMode: React.Dispatch<React.SetStateAction<boolean>>;
  readingMode: boolean;
  setReadingMode: React.Dispatch<React.SetStateAction<boolean>>;
  toggleVimMode: () => void;
}

export function useGlobalShortcuts(deps: GlobalShortcutDeps) {
  const {
    keymap,
    setParagraphFocus,
    focusMode,
    setFocusMode,
    paneLayoutRef,
    tabsRef,
    handleSelectPaneTab,
    handleNavigateBack,
    handleNavigateForward,
    adjustEditorZoom,
    resetEditorZoom,
    activeSessionRef,
    saveAsSession,
    flushActiveSave,
    showToast,
    handleOpenFolderDialog,
    handleOpenFileDialog,
    handleNewUntitled,
    rootsRef,
    setSearchModal,
    setCommandPaletteOpen,
    handleCloseTabRef,
    activeKeyRef,
    cycleTab,
    reopenClosedTab,
    setMarkdownSourceMode,
    readingMode,
    setReadingMode,
    toggleVimMode,
  } = deps;

  // Global keyboard shortcuts (bubble phase): global actions and fixed keys.
  useEffect(() => {
    const runGlobalBubbleAction = (actionId: string, e: KeyboardEvent) => {
      switch (actionId) {
        case "file.new":
          handleNewUntitled();
          break;
        case "file.open":
          void handleOpenFileDialog();
          break;
        case "file.openFolder":
          void handleOpenFolderDialog();
          break;
        case "file.save": {
          const current = activeSessionRef.current;
          if (!current) break;
          if (!current.path) {
            void saveAsSession(current);
          } else {
            void flushActiveSave().then((result) => {
              if (result.status === "saved") {
                showToast("已保存");
                return;
              }
              if (result.status === "skipped") {
                if (result.reason === "clean") {
                  showToast("没有需要保存的更改");
                }
                return;
              }
              if (result.status === "conflict") {
                showToast(
                  "保存失败：文件已在外部修改，未覆盖磁盘",
                  undefined,
                  { type: "error" },
                );
                return;
              }
              showToast(`保存失败：${result.message}`, undefined, {
                type: "error",
              });
            });
          }
          break;
        }
        case "file.saveAs": {
          const current = activeSessionRef.current;
          if (current) void saveAsSession(current);
          break;
        }
        case "app.quit":
          void ipc.quitApp().catch((err) => {
            const message =
              err instanceof Error
                ? err.message.trim() || "未知错误"
                : String(err);
            showToast("退出失败：" + message);
          });
          break;
        case "tabs.close":
          handleCloseTabRef.current(activeKeyRef.current);
          break;
        case "tabs.cycle":
          cycleTab(e.shiftKey ? -1 : 1);
          break;
        case "tabs.reopen":
          reopenClosedTab();
          break;
        case "view.commandPalette":
          setCommandPaletteOpen(true);
          break;
        case "view.quickOpen":
          setSearchModal("files");
          break;
        case "view.fullTextSearch":
          if (rootsRef.current.length > 0) setSearchModal("content");
          break;
        case "view.toggleSource":
          if (activeSessionRef.current?.editorKind === "md") {
            setMarkdownSourceMode((v) => !v);
          }
          break;
        case "view.toggleFocus":
          setFocusMode((v) => !v);
          break;
        case "view.toggleReading":
          if (activeSessionRef.current?.editorKind === "md") {
            setReadingMode((prev) => {
              const next = !prev;
              if (next) setMarkdownSourceMode(false);
              return next;
            });
          }
          break;
        case "view.paragraphFocus":
          setParagraphFocus((v) => !v);
          break;
        case "view.zoomIn":
          adjustEditorZoom(EDITOR_ZOOM_STEP);
          break;
        case "view.zoomOut":
          adjustEditorZoom(-EDITOR_ZOOM_STEP);
          break;
        case "view.resetZoom":
          resetEditorZoom();
          break;
        case "edit.toggleVim":
          toggleVimMode();
          break;
        default:
          break;
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (isKeyRecording()) return;
      if (e.isComposing || e.keyCode === 229) return;
      if (e.defaultPrevented) return;

      // Fixed key: Alt+1…9 jumps straight to the n-th tab of the active pane.
      // Other Alt-only chords are swallowed unless the effective table maps one.
      if (isAltOnly(e)) {
        const digit = Number(e.key);
        if (Number.isInteger(digit) && digit >= 1 && digit <= 9) {
          const layout = paneLayoutRef.current;
          const list = selectPaneTabs(tabsRef.current, layout[layout.activePane].keys);
          const target = list[digit - 1];
          if (target) {
            e.preventDefault();
            handleSelectPaneTab(layout.activePane, target.key);
          }
          return;
        }
        const altHit = lookupAction(keymap, e, "global", { stage: "bubble" });
        if (!altHit || !("actionId" in altHit)) return;
      }

      // Fixed key: Esc leaves immersive focus / reading mode only when no
      // overlay is consuming it; an open menu finds its own Escape handler first.
      if (e.key === "Escape" && (focusMode || readingMode)) {
        if (!overlayOpen()) {
          e.preventDefault();
          if (focusMode) setFocusMode(false);
          if (readingMode) setReadingMode(false);
        }
        return;
      }

      const hit = lookupAction(keymap, e, "global", { stage: "bubble" });
      if (!hit || !("actionId" in hit)) return;
      const chord = chordFromEvent(e);
      if (!chord) return;
      if (
        hit.actionId === "edit.toggleVim" &&
        isToggleVimExcludedTarget(e.target)
      ) {
        return;
      }
      if (!chordHasModifier(chord) && isFormFieldTarget(e.target)) return;
      e.preventDefault();
      const def = getAction(hit.actionId);
      if (!def) return;
      if (e.repeat && !def.allowRepeat) return;
      runGlobalBubbleAction(hit.actionId, e);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    activeKeyRef,
    activeSessionRef,
    adjustEditorZoom,
    cycleTab,
    flushActiveSave,
    focusMode,
    rootsRef,
    handleCloseTabRef,
    handleNewUntitled,
    handleNavigateForward,
    handleNavigateBack,
    handleOpenFileDialog,
    handleOpenFolderDialog,
    handleSelectPaneTab,
    keymap,
    paneLayoutRef,
    readingMode,
    toggleVimMode,
    reopenClosedTab,
    resetEditorZoom,
    saveAsSession,
    setCommandPaletteOpen,
    setFocusMode,
    setMarkdownSourceMode,
    setParagraphFocus,
    setReadingMode,
    setSearchModal,
    showToast,
    tabsRef,
  ]);

  // Capture-phase shortcuts: ghost blocking, back/forward navigation, and the
  // host WebView's own history navigation cancelled before it runs.
  useEffect(() => {
    const onKeyDownCapture = (e: KeyboardEvent) => {
      if (isKeyRecording()) return;
      if (e.isComposing || e.keyCode === 229) return;
      if (overlayOpen()) return;
      const chord = chordFromEvent(e);
      if (!chord) return;
      const target = e.target instanceof HTMLElement ? e.target : null;

      if (keymap.ghostBlocked.has(chord)) {
        if (target?.closest(".cm-editor")) return;
        if (isAltOnly(e) && isEditableTableCellTarget(target)) return;
        const ghostAction = DEFAULT_KEYMAP.globalIndex.get(chord);
        if (ghostAction === "edit.find" || ghostAction === "edit.replace") {
          if (
            target?.closest(".ProseMirror") &&
            keymap.markdownIndex.has(chord)
          ) {
            return;
          }
          if (target?.closest(".editor-find-bar")) return;
          if (target) {
            const tag = target.tagName.toLowerCase();
            if (
              tag === "input" ||
              tag === "textarea" ||
              tag === "select" ||
              target.isContentEditable
            ) {
              return;
            }
          }
        }
        e.preventDefault();
        return;
      }

      const hit = lookupAction(keymap, e, "global", { stage: "capture" });
      if (!hit || !("actionId" in hit)) return;
      if (hit.actionId !== "nav.back" && hit.actionId !== "nav.forward") return;
      if (isAltOnly(e) && isEditableTableCellTarget(e.target)) return;
      if (target?.closest(".ProseMirror") && keymap.markdownIndex.has(chord)) return;
      e.preventDefault();
      if (hit.actionId === "nav.back") handleNavigateBack();
      else handleNavigateForward();
    };
    window.addEventListener("keydown", onKeyDownCapture, true);
    return () => window.removeEventListener("keydown", onKeyDownCapture, true);
  }, [handleNavigateBack, handleNavigateForward, keymap]);

  // Mouse side buttons: X1 (button 3) = back, X2 (button 4) = forward. Both
  // mousedown and mouseup cancel the host's default navigation; only mouseup
  // triggers the action once. Overlays keep their own mouse handling.
  useEffect(() => {
    const isSideButton = (button: number) => button === 3 || button === 4;
    const onMouseDown = (e: MouseEvent) => {
      if (!isSideButton(e.button)) return;
      e.preventDefault();
      e.stopPropagation();
    };
    const onMouseUp = (e: MouseEvent) => {
      if (!isSideButton(e.button)) return;
      e.preventDefault();
      e.stopPropagation();
      if (isKeyRecording() || overlayOpen()) return;
      if (e.button === 3) handleNavigateBack();
      else handleNavigateForward();
    };
    window.addEventListener("mousedown", onMouseDown, true);
    window.addEventListener("mouseup", onMouseUp, true);
    return () => {
      window.removeEventListener("mousedown", onMouseDown, true);
      window.removeEventListener("mouseup", onMouseUp, true);
    };
  }, [handleNavigateBack, handleNavigateForward]);
}
