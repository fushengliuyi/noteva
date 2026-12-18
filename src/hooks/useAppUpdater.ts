import { useCallback, useEffect, useRef, useState } from "react";
import {
  checkForUpdate,
  discardPendingUpdate,
  downloadAndInstallUpdate,
  updateChecksSupported,
  type AvailableUpdate,
} from "../core/updater";
import type { UpdatePhase } from "../components/UpdateModal";
import { AUTO_CHECK_UPDATES_KEY, UPDATE_CHECK_DELAY_MS } from "../app/appSupport";

export type ShowToast = (
  msg: string,
  action?: { label: string; onClick: () => void } | null,
) => void;

export function useAppUpdater(showToast: ShowToast) {
  const [autoCheckUpdates, setAutoCheckUpdates] = useState(
    () => localStorage.getItem(AUTO_CHECK_UPDATES_KEY) !== "0",
  );
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<AvailableUpdate | null>(null);
  const [updateOpen, setUpdateOpen] = useState(false);
  const [updatePhase, setUpdatePhase] = useState<UpdatePhase>("available");
  const [updateProgress, setUpdateProgress] = useState<number | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const updateCheckRef = useRef(false);

  const checkUpdates = useCallback(
    async (manual: boolean) => {
      if (!updateChecksSupported()) {
        if (manual) showToast("更新检查仅在桌面版可用");
        return;
      }
      if (updateCheckRef.current) {
        if (manual) showToast("正在检查更新…");
        return;
      }
      updateCheckRef.current = true;
      setCheckingUpdates(manual);
      try {
        const info = await checkForUpdate();
        if (info) {
          setUpdateInfo(info);
          setUpdatePhase("available");
          setUpdateProgress(null);
          setUpdateError(null);
          // Auto checks stay in the background: the status menu shows a quiet
          // "发现新版本" entry instead of interrupting with the modal.
          setUpdateOpen(manual);
        } else if (manual) {
          showToast("当前已是最新版本");
        }
      } catch (err) {
        if (manual) {
          showToast(`检查更新失败：${(err as Error)?.message ?? err}`);
        }
      } finally {
        updateCheckRef.current = false;
        setCheckingUpdates(false);
      }
    },
    [showToast],
  );

  // Opt-out auto check: one signed manifest fetch against GitHub Releases.
  useEffect(() => {
    if (!import.meta.env.PROD || !autoCheckUpdates) return;
    const timer = window.setTimeout(
      () => void checkUpdates(false),
      UPDATE_CHECK_DELAY_MS,
    );
    return () => window.clearTimeout(timer);
  }, [autoCheckUpdates, checkUpdates]);

  const handleInstallUpdate = useCallback(async () => {
    setUpdatePhase("downloading");
    setUpdateProgress(null);
    setUpdateError(null);
    try {
      await downloadAndInstallUpdate(({ phase, percent }) => {
        setUpdatePhase(phase);
        setUpdateProgress(percent);
      });
      // On Windows the updater exits during install and NSIS restarts Noteva.
    } catch (err) {
      setUpdatePhase("error");
      setUpdateError((err as Error)?.message ?? String(err));
    }
  }, []);

  const handleCloseUpdate = useCallback(() => {
    if (updatePhase === "downloading" || updatePhase === "installing") return;
    setUpdateOpen(false);
    setUpdateInfo(null);
    void discardPendingUpdate();
  }, [updatePhase]);

  const handleToggleAutoCheckUpdates = useCallback(() => {
    const next = !autoCheckUpdates;
    setAutoCheckUpdates(next);
    localStorage.setItem(AUTO_CHECK_UPDATES_KEY, next ? "1" : "0");
    showToast(next ? "已开启启动时自动检查更新" : "已关闭启动时自动检查更新");
  }, [autoCheckUpdates, showToast]);

  return {
    autoCheckUpdates,
    checkingUpdates,
    updateInfo,
    updateOpen,
    setUpdateOpen,
    updatePhase,
    updateProgress,
    updateError,
    checkUpdates,
    handleInstallUpdate,
    handleCloseUpdate,
    handleToggleAutoCheckUpdates,
  };
}
