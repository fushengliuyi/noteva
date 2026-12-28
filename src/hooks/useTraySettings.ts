import { useCallback, useEffect, useRef, useState } from "react";
import type { MutableRefObject } from "react";
import type {
  TraySettingsPatch,
  TraySettingsView,
} from "../ipc/commands";
import { ipc } from "../ipc/bridge";
import {
  defaultTraySettings,
  formatTraySettingsError,
  isTraySettingsPatch,
  isTraySettingsView,
} from "../core/tray";

export interface TraySettingsController {
  traySettings: TraySettingsView;
  traySettingsRef: MutableRefObject<TraySettingsView>;
  setTraySettings(patch: TraySettingsPatch): Promise<boolean>;
}

export function useTraySettings(
  showToast: (message: string) => void,
): TraySettingsController {
  const [traySettings, setTraySettingsState] = useState<TraySettingsView>(
    defaultTraySettings,
  );
  const traySettingsRef = useRef<TraySettingsView>(traySettings);
  traySettingsRef.current = traySettings;
  const showToastRef = useRef(showToast);
  showToastRef.current = showToast;
  const revisionRef = useRef(0);
  const disposedRef = useRef(true);

  const applyTraySettings = useCallback((next: TraySettingsView) => {
    traySettingsRef.current = next;
    setTraySettingsState(next);
  }, []);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    disposedRef.current = false;
    const initialRevision = revisionRef.current;
    const applyInitial = (next: TraySettingsView) => {
      if (disposed || revisionRef.current !== initialRevision) return;
      applyTraySettings(next);
    };

    ipc
      .getTraySettings()
      .then((loaded) => {
        applyInitial(
          isTraySettingsView(loaded) ? loaded : defaultTraySettings(),
        );
      })
      .catch(() => {
        applyInitial(defaultTraySettings());
      });

    ipc
      .listenTraySettingsChanged((view) => {
        if (disposed || !isTraySettingsView(view)) return;
        revisionRef.current += 1;
        applyTraySettings(view);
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
  }, [applyTraySettings]);

  const setTraySettings = useCallback(
    async (patch: TraySettingsPatch): Promise<boolean> => {
      if (!isTraySettingsPatch(patch)) return false;
      try {
        const saved = await ipc.setTraySettings(patch);
        if (disposedRef.current) return false;
        if (!isTraySettingsView(saved)) {
          showToastRef.current("设置保存失败：响应无效");
          return false;
        }
        revisionRef.current += 1;
        applyTraySettings(saved);
        if (patch.enabled === true && saved.trayAvailable === false) {
          showToastRef.current("当前系统无法创建托盘图标，关闭窗口仍将直接退出");
        }
        return true;
      } catch (error) {
        if (disposedRef.current) return false;
        showToastRef.current(
          `设置保存失败：${formatTraySettingsError(error)}`,
        );
        return false;
      }
    },
    [applyTraySettings],
  );

  return { traySettings, traySettingsRef, setTraySettings };
}
