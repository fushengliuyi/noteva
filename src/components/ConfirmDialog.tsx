import { useEffect, useId, useRef, useState } from "react";
import { isKeyRecording } from "../core/keyRecording";

export interface ConfirmOptions {
  title: string;
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Styles the confirm button as destructive and focuses Cancel first. */
  destructive?: boolean;
}

export interface ChoiceOption<T extends string = string> {
  value: T;
  label: string;
  tone?: "primary" | "danger";
}

export interface ChoiceOptions<T extends string = string> {
  title: string;
  message?: string;
  actions: Array<ChoiceOption<T>>;
}

interface PendingConfirm {
  kind: "confirm";
  options: ConfirmOptions;
  resolve: (confirmed: boolean) => void;
}

interface PendingChoice {
  kind: "choice";
  options: ChoiceOptions;
  resolve: (value: string | null) => void;
}

type PendingDialog = PendingConfirm | PendingChoice;

let pending: PendingDialog | null = null;
let publish: ((request: PendingDialog | null) => void) | null = null;

function cancelPending() {
  if (!pending) return;
  const current = pending;
  pending = null;
  if (current.kind === "confirm") current.resolve(false);
  else current.resolve(null);
}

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
  cancelPending();
  return new Promise((resolve) => {
    pending = { kind: "confirm", options, resolve };
    publish?.(pending);
  });
}

export function chooseAction<T extends string>(
  options: ChoiceOptions<T>,
): Promise<T | null> {
  if (!publish) {
    const labels = options.actions
      .map((action, index) => `${index + 1}. ${action.label}`)
      .join("\n");
    const message = [options.title, options.message, labels]
      .filter(Boolean)
      .join("\n\n");
    const picked = window.prompt(message, "1");
    const index = Number(picked) - 1;
    return Promise.resolve(options.actions[index]?.value ?? null);
  }
  cancelPending();
  return new Promise((resolve) => {
    pending = {
      kind: "choice",
      options,
      resolve: (value) => resolve(value as T | null),
    };
    publish?.(pending);
  });
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])';

export function ConfirmHost() {
  const [request, setRequest] = useState<PendingDialog | null>(null);
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    publish = setRequest;
    return () => {
      publish = null;
      cancelPending();
    };
  }, []);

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
        settle(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request]);

  const settle = (result: boolean | string | null) => {
    if (!pending) return;
    const current = pending;
    pending = null;
    setRequest(null);
    if (current.kind === "confirm") current.resolve(result === true);
    else current.resolve(typeof result === "string" ? result : null);
  };

  if (!request) return null;

  if (request.kind === "choice") {
    const { options } = request;
    return (
      <div className="modal-backdrop confirm-backdrop" onClick={() => settle(false)}>
        <div
          ref={dialogRef}
          className="modal-card confirm-dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          onClick={(e) => e.stopPropagation()}
        >
          <h2 className="confirm-title" id={titleId}>
            {options.title}
          </h2>
          {options.message && (
            <p className="confirm-message">{options.message}</p>
          )}
          <div className="confirm-actions">
            {options.actions.map((action) => (
              <button
                key={action.value}
                type="button"
                className={
                  action.tone === "danger"
                    ? "primary danger"
                    : action.tone === "primary"
                      ? "primary"
                      : ""
                }
                onClick={() => settle(action.value)}
              >
                {action.label}
              </button>
            ))}
          </div>
        </div>
      </div>
    );
  }

  const { options } = request;

  return (
    <div className="modal-backdrop confirm-backdrop" onClick={() => settle(false)}>
      <div
        ref={dialogRef}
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
