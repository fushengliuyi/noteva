import { useEffect, useId, useRef, useState, type JSX } from "react";
import { isKeyRecording } from "../core/keyRecording";

export type FirstHideHintChoice = "hide" | "exit" | "hideNoMore";
export type FirstHideHintResult = FirstHideHintChoice | "cancel";

interface PendingTrayHint {
  resolve: (result: FirstHideHintResult) => void;
}

let pending: PendingTrayHint | null = null;
let publish: ((request: PendingTrayHint | null) => void) | null = null;

function cancelPending() {
  if (!pending) return;
  const current = pending;
  pending = null;
  current.resolve("cancel");
  publish?.(null);
}

/**
 * Ask how Noteva should handle the first window close while the tray icon is
 * available. Resolves "cancel" when no host is mounted (safe default).
 */
export function showFirstHideHintDialog(): Promise<FirstHideHintResult> {
  if (!publish) return Promise.resolve("cancel");
  cancelPending();
  return new Promise((resolve) => {
    pending = { resolve };
    publish?.(pending);
  });
}

export function cancelFirstHideHintDialog(): void {
  cancelPending();
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])';

export function TrayHintDialogHost(): JSX.Element | null {
  const [request, setRequest] = useState<PendingTrayHint | null>(null);
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    publish = setRequest;
    return () => {
      publish = null;
      cancelPending();
    };
  }, []);

  const settle = (result: FirstHideHintResult) => {
    if (!pending) return;
    const current = pending;
    pending = null;
    setRequest(null);
    current.resolve(result);
  };

  useEffect(() => {
    if (!request) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (isKeyRecording()) return;
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Tab") {
        const dialog = dialogRef.current;
        if (!dialog) return;
        const focusables = Array.from(
          dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        );
        if (focusables.length === 0) {
          e.preventDefault();
          return;
        }
        const active = document.activeElement as HTMLElement | null;
        const index = active ? focusables.indexOf(active) : -1;
        const nextIndex = e.shiftKey
          ? index <= 0
            ? focusables.length - 1
            : index - 1
          : index === -1 || index >= focusables.length - 1
            ? 0
            : index + 1;
        e.preventDefault();
        focusables[nextIndex].focus();
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        settle("cancel");
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request]);

  if (!request) return null;

  return (
    <div
      className="modal-backdrop confirm-backdrop"
      onClick={() => settle("cancel")}
    >
      <div
        ref={dialogRef}
        className="modal-card confirm-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className="confirm-title" id={titleId}>
          Noteva 仍将在托盘中运行
        </h2>
        <p className="confirm-message">
          关闭窗口后，Noteva
          会继续在系统托盘中运行。点击托盘图标可重新打开窗口；要完全退出，请使用托盘菜单的「退出
          Noteva」或 Ctrl+Q（可在快捷键面板修改）。
        </p>
        <div className="confirm-actions">
          <button
            type="button"
            className="primary"
            autoFocus
            onClick={() => settle("hide")}
          >
            最小化到托盘
          </button>
          <button type="button" onClick={() => settle("exit")}>
            直接退出
          </button>
          <button type="button" onClick={() => settle("hideNoMore")}>
            不再提示
          </button>
        </div>
      </div>
    </div>
  );
}
