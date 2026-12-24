import { useEffect, useRef } from "react";
import { shouldRunDailyCleanup, trashLocalDay } from "../core/trashUtils";
import { ipc } from "../ipc/bridge";

const CLEANUP_DAY_KEY = "noteva.trash.lastCleanupDay";
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Automatic expiry sweep once per local calendar day. Rust already cleans at
 * startup; this catches long-running sessions that cross midnight. No UI or
 * toast on success, failures leave the marker unwritten and retry next cycle.
 */
export function useTrashCleanup(onPurged?: () => void) {
  const runningRef = useRef(false);
  const onPurgedRef = useRef(onPurged);
  onPurgedRef.current = onPurged;

  useEffect(() => {
    let disposed = false;

    const run = async () => {
      if (runningRef.current) return;
      const today = trashLocalDay();
      let lastDay: string | null = null;
      try {
        lastDay = localStorage.getItem(CLEANUP_DAY_KEY);
      } catch {
        lastDay = null;
      }
      if (!shouldRunDailyCleanup(lastDay, today)) return;
      runningRef.current = true;
      try {
        const result = await ipc.cleanupExpiredTrash();
        if (result.purgedCount > 0) onPurgedRef.current?.();
        try {
          localStorage.setItem(CLEANUP_DAY_KEY, today);
        } catch {
          // The sweep still succeeded; keep the in-memory interval cadence.
        }
      } catch (err) {
        console.warn("Noteva 回收站过期清理失败，将在下个周期重试", err);
      } finally {
        runningRef.current = false;
        if (disposed) return;
      }
    };

    const onFocus = () => {
      void run();
    };
    void run();
    const timer = window.setInterval(() => void run(), CLEANUP_INTERVAL_MS);
    window.addEventListener("focus", onFocus);

    return () => {
      disposed = true;
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, []);
}
