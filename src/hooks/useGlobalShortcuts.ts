import { useEffect } from "react";
import type { MutableRefObject } from "react";
import {
  selectPaneTabs,
  type PaneLayout,
} from "../core/paneLayout";
import { EDITOR_ZOOM_STEP } from "../app/appSupport";
import type { AuthorizedPath } from "../types/workspace";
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

interface GlobalShortcutDeps {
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
  folderRef: MutableRefObject<AuthorizedPath | null>;
  setSearchModal: React.Dispatch<React.SetStateAction<"closed" | "files" | "content">>;
  setCommandPaletteOpen: React.Dispatch<React.SetStateAction<boolean>>;
  handleCloseTabRef: MutableRefObject<(key: string | null) => void>;
  activeKeyRef: MutableRefObject<string | null>;
  cycleTab: (delta: number) => void;
  reopenClosedTab: () => void;
  setMarkdownSourceMode: React.Dispatch<React.SetStateAction<boolean>>;
  readingMode: boolean;
  setReadingMode: React.Dispatch<React.SetStateAction<boolean>>;
}

export function useGlobalShortcuts(deps: GlobalShortcutDeps) {
  const {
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
    folderRef,
    setSearchModal,
    setCommandPaletteOpen,
    handleCloseTabRef,
    activeKeyRef,
    cycleTab,
    reopenClosedTab,
    setMarkdownSourceMode,
    readingMode,
    setReadingMode,
  } = deps;
  // Global keyboard shortcuts.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // F8 toggles paragraph focus (写作模式), except while a form field such
      // as the find/replace input owns the keystroke.
      if (e.key === "F8") {
        const target = e.target instanceof HTMLElement ? e.target : null;
        const tag = target?.tagName.toLowerCase() ?? "";
        if (tag === "input" || tag === "textarea" || tag === "select") return;
        e.preventDefault();
        setParagraphFocus((v) => !v);
        return;
      }
      // Esc leaves immersive focus / reading mode only when no overlay is
      // consuming it; an open menu finds its own Escape handler first.
      if (e.key === "Escape" && (focusMode || readingMode)) {
        if (!overlayOpen()) {
          e.preventDefault();
          if (focusMode) setFocusMode(false);
          if (readingMode) setReadingMode(false);
        }
        return;
      }
      // Alt+1…Alt+9 jumps straight to the n-th tab of the active pane.
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        const digit = Number(e.key);
        if (Number.isInteger(digit) && digit >= 1 && digit <= 9) {
          const layout = paneLayoutRef.current;
          const list = selectPaneTabs(tabsRef.current, layout[layout.activePane].keys);
          const target = list[digit - 1];
          if (target) {
            e.preventDefault();
            handleSelectPaneTab(layout.activePane, target.key);
          }
        }
        return;
      }
      const mod = e.ctrlKey || e.metaKey;
      if (!mod) return;
      const key = e.key.toLowerCase();
      // Ctrl+=/- scale the reading text only; Ctrl+0 stays "plain paragraph",
      // so the zoom reset lives on Ctrl+Alt+0 (also in the status menu).
      if (key === "=" || key === "+") {
        e.preventDefault();
        adjustEditorZoom(EDITOR_ZOOM_STEP);
        return;
      }
      if (key === "-" || key === "_") {
        e.preventDefault();
        adjustEditorZoom(-EDITOR_ZOOM_STEP);
        return;
      }
      if (e.altKey && key === "0") {
        e.preventDefault();
        resetEditorZoom();
        return;
      }
      if (key === "s" && e.shiftKey) {
        e.preventDefault();
        const current = activeSessionRef.current;
        if (current) void saveAsSession(current);
      } else if (key === "s") {
        e.preventDefault();
        const current = activeSessionRef.current;
        if (!current) return;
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
      } else if (key === "o" && e.shiftKey) {
        e.preventDefault();
        void handleOpenFolderDialog();
      } else if (key === "o") {
        e.preventDefault();
        void handleOpenFileDialog();
      } else if (key === "n") {
        e.preventDefault();
        handleNewUntitled();
      } else if (key === "p" && e.shiftKey) {
        e.preventDefault();
        setCommandPaletteOpen(true);
      } else if (key === "p") {
        e.preventDefault();
        // Single-file mode can still switch between open tabs and recents.
        setSearchModal("files");
      } else if (key === "f" && e.shiftKey) {
        e.preventDefault();
        if (folderRef.current) setSearchModal("content");
      } else if (key === "r" && e.shiftKey) {
        e.preventDefault();
        if (activeSessionRef.current?.editorKind === "md") {
          setReadingMode((prev) => {
            const next = !prev;
            if (next) setMarkdownSourceMode(false);
            return next;
          });
        }
      } else if (key === "w" && !e.shiftKey) {
        e.preventDefault();
        handleCloseTabRef.current(activeKeyRef.current);
      } else if (key === "tab") {
        e.preventDefault();
        cycleTab(e.shiftKey ? -1 : 1);
      } else if (key === "t" && e.shiftKey) {
        e.preventDefault();
        reopenClosedTab();
      } else if (key === "/") {
        if (activeSessionRef.current?.editorKind === "md") {
          e.preventDefault();
          setMarkdownSourceMode((v) => !v);
        }
      } else if (key === "\\") {
        e.preventDefault();
        setFocusMode((v) => !v);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    adjustEditorZoom,
    cycleTab,
    flushActiveSave,
    focusMode,
    handleNewUntitled,
    handleOpenFileDialog,
    handleOpenFolderDialog,
    handleSelectPaneTab,
    readingMode,
    reopenClosedTab,
    resetEditorZoom,
    saveAsSession,
    showToast,
  ]);

  // Back/forward navigation shortcuts. Registered on the capture phase so the
  // host WebView's own history navigation is cancelled before it runs:
  // Alt+←/→ everywhere, Ctrl+[ / Ctrl+] as the Windows fallback, and ⌘[ / ⌘]
  // for macOS. Ignored while an overlay owns input or an IME composition runs.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (overlayOpen()) return;
      let direction: -1 | 1 | null = null;
      const altOnly = e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey;
      if (altOnly) {
        if (e.key === "ArrowLeft") direction = -1;
        else if (e.key === "ArrowRight") direction = 1;
      } else if (!e.altKey && !e.shiftKey && e.ctrlKey !== e.metaKey) {
        if (e.key === "[") direction = -1;
        else if (e.key === "]") direction = 1;
      }
      if (direction === null) return;
      if (altOnly && isEditableTableCellTarget(e.target)) return;
      e.preventDefault();
      if (direction < 0) handleNavigateBack();
      else handleNavigateForward();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [handleNavigateBack, handleNavigateForward]);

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
      if (overlayOpen()) return;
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
