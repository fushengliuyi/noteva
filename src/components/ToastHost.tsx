import { isKeyRecording } from "../core/keyRecording";
import { useEffect, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  CheckCircle2,
  Info,
  X,
  XCircle,
} from "lucide-react";
import {
  dismissToast,
  getToastsSnapshot,
  pauseToast,
  resumeToast,
  subscribeToasts,
  type ToastType,
} from "../core/toastStore";

function ToastIcon({ type }: { type: ToastType }) {
  switch (type) {
    case "success":
      return <CheckCircle2 size={15} />;
    case "warning":
      return <AlertTriangle size={15} />;
    case "error":
      return <XCircle size={15} />;
    default:
      return <Info size={15} />;
  }
}

export function ToastHost() {
  const toasts = useSyncExternalStore(
    subscribeToasts,
    getToastsSnapshot,
    getToastsSnapshot,
  );

  useEffect(() => {
    if (toasts.length === 0) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (isKeyRecording()) return;
      if (e.key !== "Escape") return;
      // A modal open above the toasts owns Escape.
      if (document.querySelector(".modal-backdrop")) return;
      e.preventDefault();
      const latest = toasts[toasts.length - 1];
      if (latest) dismissToast(latest.id);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [toasts]);

  if (toasts.length === 0) return null;

  return createPortal(
    <div className="toast-host" aria-live="polite" aria-relevant="additions">
      {toasts.map((toast) => (
        <div
          key={toast.id}
          className={`toast-item toast-${toast.type}`}
          role={toast.type === "error" ? "alert" : "status"}
          onMouseEnter={() => pauseToast(toast.id)}
          onMouseLeave={() => resumeToast(toast.id)}
          onClick={() => dismissToast(toast.id)}
        >
          <span className="toast-icon">
            <ToastIcon type={toast.type} />
          </span>
          <div className="toast-body">
            <div className="toast-message">{toast.message}</div>
            {toast.detail && <div className="toast-detail">{toast.detail}</div>}
          </div>
          {toast.action && (
            <button
              type="button"
              className="toast-action-btn"
              onClick={(e) => {
                e.stopPropagation();
                toast.action?.onClick();
                dismissToast(toast.id);
              }}
            >
              {toast.action.label}
            </button>
          )}
          <button
            type="button"
            className="toast-close-btn"
            aria-label="关闭提示"
            onClick={(e) => {
              e.stopPropagation();
              dismissToast(toast.id);
            }}
          >
            <X size={13} />
          </button>
          <span
            className="toast-progress"
            style={{ animationDuration: `${toast.duration}ms` }}
          />
        </div>
      ))}
    </div>,
    document.body,
  );
}
