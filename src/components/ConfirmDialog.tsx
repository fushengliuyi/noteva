import { useEffect, useId, useState } from "react";

export interface ConfirmOptions {
  title: string;
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Styles the confirm button as destructive and focuses Cancel first. */
  destructive?: boolean;
}

interface PendingConfirm {
  options: ConfirmOptions;
  resolve: (confirmed: boolean) => void;
}

let pending: PendingConfirm | null = null;
let publish: ((request: PendingConfirm | null) => void) | null = null;

/**
 * Ask for confirmation in the app's themed dialog. Falls back to the native
 * prompt only when no host is mounted (e.g. unit-test renderers).
 */
export function confirmAction(options: ConfirmOptions): Promise<boolean> {
  if (!publish) {
    const text = options.message
      ? `${options.title}\n\n${options.message}`
      : options.title;
    return Promise.resolve(window.confirm(text));
  }
  // Only one confirmation can be on screen; a superseded request is cancelled
  // rather than left hanging.
  if (pending) pending.resolve(false);
  return new Promise((resolve) => {
    pending = { options, resolve };
    publish?.(pending);
  });
}

export function ConfirmHost() {
  const [request, setRequest] = useState<PendingConfirm | null>(null);
  const titleId = useId();

  useEffect(() => {
    publish = setRequest;
    return () => {
      publish = null;
      if (pending) {
        pending.resolve(false);
        pending = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!request) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        settle(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request]);

  const settle = (confirmed: boolean) => {
    if (!pending) return;
    const resolve = pending.resolve;
    pending = null;
    setRequest(null);
    resolve(confirmed);
  };

  if (!request) return null;

  const { options } = request;

  return (
    <div className="modal-backdrop" onClick={() => settle(false)}>
      <div
        className="modal-card confirm-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className="confirm-title" id={titleId}>
          {options.title}
        </h2>
        {options.message && <p className="confirm-message">{options.message}</p>}
        <div className="confirm-actions">
          <button
            type="button"
            autoFocus={options.destructive !== false}
            onClick={() => settle(false)}
          >
            {options.cancelLabel ?? "取消"}
          </button>
          <button
            type="button"
            className={`primary${options.destructive ? " danger" : ""}`}
            autoFocus={options.destructive === false}
            onClick={() => settle(true)}
          >
            {options.confirmLabel ?? "确定"}
          </button>
        </div>
      </div>
    </div>
  );
}
