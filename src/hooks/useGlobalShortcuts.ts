import { useEffect } from "react";
import type { MutableRefObject } from "react";
import {
  selectPaneTabs,
  selectPaneTab,
  type PaneLayout,
} from "../core/paneLayout";
import { EDITOR_ZOOM_STEP } from "../app/appSupport";
import type { AuthorizedPath } from "../types/workspace";
import type { DocumentSession } from "../types/document";
import type { ToastType } from "../core/toastStore";
import type { SaveOutcome } from "../core/saveQueue";

interface GlobalShortcutDeps {
  setParagraphFocus: React.Dispatch<React.SetStateAction<boolean>>;
  focusMode: boolean;
  setFocusMode: React.Dispatch<React.SetStateAction<boolean>>;
  paneLayoutRef: MutableRefObject<PaneLayout>;
  tabsRef: MutableRefObject<DocumentSession[]>;
  applyPaneLayout: (updater: (layout: PaneLayout) => PaneLayout) => void;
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
    applyPaneLayout,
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
        const overlayOpen = document.querySelector(
          ".modal-backdrop, .slash-menu, .floating-toolbar, .status-menu, .editor-find-bar, .block-menu, .tab-menu",
        );
        if (!overlayOpen) {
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
            applyPaneLayout((prev) =>
              selectPaneTab(prev, prev.activePane, target.key),
            );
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
    applyPaneLayout,
    cycleTab,
    flushActiveSave,
    focusMode,
    handleNewUntitled,
    handleOpenFileDialog,
    handleOpenFolderDialog,
    readingMode,
    reopenClosedTab,
    resetEditorZoom,
    saveAsSession,
    showToast,
  ]);

}
