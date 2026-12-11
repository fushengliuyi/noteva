import { check, type Update } from "@tauri-apps/plugin-updater";
import { isTauriRuntime } from "../ipc/bridge";

/**
 * Thin wrapper around the Tauri updater plugin.
 *
 * Updates are signed with the Noteva release key and verified against the
 * public key in `tauri.conf.json`. The endpoint is the `latest.json` attached
 * to the newest GitHub release, so the only network request is a version
 * manifest fetch; no document data ever leaves the machine.
 */

export interface AvailableUpdate {
  currentVersion: string;
  version: string;
  date: string | null;
  notes: string | null;
}

export type UpdateStatus =
  | { phase: "downloading"; percent: number | null }
  | { phase: "installing"; percent: 100 };

let pending: Update | null = null;

/** Update checks only make sense inside the Tauri shell. */
export function updateChecksSupported(): boolean {
  return isTauriRuntime();
}

async function closePending(): Promise<void> {
  const update = pending;
  pending = null;
  if (!update) return;
  try {
    await update.close();
  } catch {
    // Releasing the backend resource is best-effort.
  }
}

export async function checkForUpdate(): Promise<AvailableUpdate | null> {
  if (!isTauriRuntime()) {
    throw new Error("更新检查仅在 Noteva 桌面版可用");
  }
  await closePending();
  const update = await check({ timeout: 15_000 });
  if (!update) return null;
  pending = update;
  return {
    currentVersion: update.currentVersion,
    version: update.version,
    date: update.date ?? null,
    notes: update.body ?? null,
  };
}

/**
 * Downloads and installs the update announced by the last `checkForUpdate`.
 *
 * On Windows the updater hands off to the NSIS installer, exits Noteva and the
 * installer (passive mode) restarts it on the new version.
 */
export async function downloadAndInstallUpdate(
  onStatus: (status: UpdateStatus) => void,
): Promise<void> {
  const update = pending;
  if (!update) {
    throw new Error("没有可安装的更新，请先检查更新");
  }

  let total = 0;
  let received = 0;

  await update.downloadAndInstall(
    (event) => {
      switch (event.event) {
        case "Started":
          total = event.data.contentLength ?? 0;
          onStatus({ phase: "downloading", percent: total > 0 ? 0 : null });
          break;
        case "Progress":
          received += event.data.chunkLength;
          onStatus({
            phase: "downloading",
            percent:
              total > 0
                ? Math.min(100, Math.round((received / total) * 100))
                : null,
          });
          break;
        case "Finished":
          onStatus({ phase: "installing", percent: 100 });
          break;
      }
    },
    { timeout: 600_000 },
  );

  pending = null;
}

/** Drops an update the user chose not to install. */
export async function discardPendingUpdate(): Promise<void> {
  await closePending();
}