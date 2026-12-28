import { useCallback, useEffect, useRef, useState } from "react";
import type { OpenPresentation } from "../ipc/commands";
import { ipc } from "../ipc/bridge";

export interface OpenPresentationController {
  openPresentation: OpenPresentation;
  setOpenPresentation(value: OpenPresentation): Promise<void>;
}

function isOpenPresentationValue(value: unknown): value is OpenPresentation {
  return (
    value === "otherScreen" ||
    value === "currentScreen" ||
    value === "backgroundOnly"
  );
}

function formatOpenPresentationError(error: unknown): string {
  if (error instanceof Error) {
    return error.message.trim() || "未知错误";
  }
  if (typeof error === "string") return error.trim() || "未知错误";
  if (error && typeof error === "object" && "message" in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message.trim()) return message.trim();
  }
  const text = String(error);
  return text && text !== "[object Object]" ? text : "未知错误";
}

export function useOpenPresentation(
  showToast: (message: string) => void,
): OpenPresentationController {
  const [openPresentation, setOpenPresentationState] =
    useState<OpenPresentation>("otherScreen");
  const openPresentationRef = useRef<OpenPresentation>(openPresentation);
  openPresentationRef.current = openPresentation;
  const showToastRef = useRef(showToast);
  showToastRef.current = showToast;
  const revisionRef = useRef(0);
  const disposedRef = useRef(true);

  const applyOpenPresentation = useCallback((next: OpenPresentation) => {
    openPresentationRef.current = next;
    setOpenPresentationState(next);
  }, []);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    disposedRef.current = false;
    const initialRevision = revisionRef.current;
    const applyInitial = (next: OpenPresentation) => {
      if (disposed || revisionRef.current !== initialRevision) return;
      applyOpenPresentation(next);
    };

    ipc
      .getOpenPresentation()
      .then((loaded) => {
        applyInitial(
          isOpenPresentationValue(loaded) ? loaded : "otherScreen",
        );
      })
      .catch(() => {
        applyInitial("otherScreen");
      });

    ipc
      .listenOpenPresentation((value) => {
        if (disposed || !isOpenPresentationValue(value)) return;
        revisionRef.current += 1;
        applyOpenPresentation(value);
      })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});

    return () => {
      disposed = true;
      disposedRef.current = true;
      unlisten?.();
    };
  }, [applyOpenPresentation]);

  const setOpenPresentation = useCallback(
    async (value: OpenPresentation): Promise<void> => {
      if (value === openPresentationRef.current) return;
      try {
        const saved = await ipc.setOpenPresentation(value);
        if (disposedRef.current) return;
        revisionRef.current += 1;
        applyOpenPresentation(saved);
      } catch (error) {
        if (disposedRef.current) return;
        showToastRef.current(
          `设置保存失败：${formatOpenPresentationError(error)}`,
        );
      }
    },
    [applyOpenPresentation],
  );

  return { openPresentation, setOpenPresentation };
}
