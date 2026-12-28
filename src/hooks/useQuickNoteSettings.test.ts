// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  QuickNoteRuntimeStatus,
  QuickNoteSaved,
  QuickNoteSettings,
} from "../ipc/commands";
import {
  useQuickNoteSettings,
  type QuickNoteRefreshDeps,
  type QuickNoteSettingsController,
} from "./useQuickNoteSettings";

const mocks = vi.hoisted(() => ({
  ipc: {
    isDesktopRuntime: true,
    showToast: vi.fn(),
    getQuickNoteSettings: vi.fn(),
    setQuickNoteSettings: vi.fn(),
    getQuickNoteRuntimeStatus: vi.fn(),
    pickQuickNoteFolder: vi.fn(),
    useOpenFolderQuickNotes: vi.fn(),
    saveQuickNote: vi.fn(),
    getQuickNoteDraft: vi.fn(),
    saveQuickNoteDraft: vi.fn(),
    clearQuickNoteDraft: vi.fn(),
    showQuickNoteWindow: vi.fn(),
    hideQuickNoteWindow: vi.fn(),
    beginQuickNoteDrag: vi.fn(),
    onQuickNoteSettingsChanged: vi.fn(),
    onQuickNoteRuntimeStatusChanged: vi.fn(),
    onQuickNoteSaved: vi.fn(),
    onQuickNoteShow: vi.fn(),
  },
  settingsListener: null as ((settings: QuickNoteSettings) => void) | null,
  statusListener: null as ((status: QuickNoteRuntimeStatus) => void) | null,
  savedListener: null as ((saved: QuickNoteSaved) => void) | null,
  unsubSettings: vi.fn(),
  unsubStatus: vi.fn(),
  unsubSaved: vi.fn(),
}));

vi.mock("../ipc/bridge", () => ({ ipc: mocks.ipc }));

const baseSettings: QuickNoteSettings = {
  v: 1,
  enabled: false,
  shortcut: "Mod+Alt+N",
  targetDir: "F:/Notes",
  saveMode: "newFile",
};

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let controller: QuickNoteSettingsController | null = null;

async function flush(): Promise<void> {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

function Harness(props: {
  showToast: (message: string) => void;
  roots: { path: string }[];
  refresh?: QuickNoteRefreshDeps;
}) {
  controller = useQuickNoteSettings(
    props.showToast,
    props.roots,
    props.refresh,
  );
  return null;
}

interface MountOptions {
  showToast?: (message: string) => void;
  folder?: { path: string } | null;
  roots?: { path: string }[];
  refresh?: QuickNoteRefreshDeps;
}

async function mountHook(options: MountOptions = {}) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const showToast = options.showToast ?? mocks.ipc.showToast;
  const roots = options.roots ?? (options.folder ? [options.folder] : []);
  await act(async () => {
    root!.render(
      createElement(Harness, {
        showToast,
        roots,
        refresh: options.refresh,
      }),
    );
    await flush();
  });
  if (!controller) throw new Error("hook did not mount");
  return new Proxy({} as QuickNoteSettingsController, {
    get(_target, property) {
      return (controller as unknown as Record<PropertyKey, unknown>)[property];
    },
  });
}

async function run<T>(task: () => Promise<T>): Promise<T> {
  let result!: T;
  await act(async () => {
    result = await task();
    await flush();
  });
  return result;
}

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  for (const value of Object.values(mocks.ipc)) {
    if (typeof value === "function" && "mockReset" in value) {
      (value as ReturnType<typeof vi.fn>).mockReset();
    }
  }
  mocks.ipc.isDesktopRuntime = true;
  mocks.settingsListener = null;
  mocks.statusListener = null;
  mocks.savedListener = null;
  mocks.unsubSettings.mockReset();
  mocks.unsubStatus.mockReset();
  mocks.unsubSaved.mockReset();

  mocks.ipc.getQuickNoteSettings.mockResolvedValue(baseSettings);
  mocks.ipc.getQuickNoteRuntimeStatus.mockResolvedValue({
    hotkeyActive: false,
    lastError: null,
  });
  mocks.ipc.setQuickNoteSettings.mockImplementation(async (next) => next);
  mocks.ipc.onQuickNoteSettingsChanged.mockImplementation(
    async (listener: (settings: QuickNoteSettings) => void) => {
      mocks.settingsListener = listener;
      return mocks.unsubSettings;
    },
  );
  mocks.ipc.onQuickNoteRuntimeStatusChanged.mockImplementation(
    async (listener: (status: QuickNoteRuntimeStatus) => void) => {
      mocks.statusListener = listener;
      return mocks.unsubStatus;
    },
  );
  mocks.ipc.onQuickNoteSaved.mockImplementation(
    async (listener: (saved: QuickNoteSaved) => void) => {
      mocks.savedListener = listener;
      return mocks.unsubSaved;
    },
  );
});

afterEach(() => {
  if (root) {
    const current = root;
    act(() => current.unmount());
    root = null;
  }
  if (container) {
    container.remove();
    container = null;
  }
  document.body.innerHTML = "";
  controller = null;
  vi.restoreAllMocks();
});

describe("useQuickNoteSettings loading and subscriptions", () => {
  it("loads settings and runtime in parallel and exposes the desktop flag", async () => {
    const current = await mountHook();
    expect(mocks.ipc.getQuickNoteSettings).toHaveBeenCalledTimes(1);
    expect(mocks.ipc.getQuickNoteRuntimeStatus).toHaveBeenCalledTimes(1);
    expect(current.ready).toBe(true);
    expect(current.settings).toEqual(baseSettings);
    expect(current.runtime).toEqual({ hotkeyActive: false, lastError: null });
    expect(current.isDesktop).toBe(true);
  });

  it("falls back to defaults and keeps ready when loading fails", async () => {
    mocks.ipc.getQuickNoteSettings.mockRejectedValue(new Error("db down"));
    mocks.ipc.getQuickNoteRuntimeStatus.mockRejectedValue(new Error("db down"));
    mocks.ipc.isDesktopRuntime = false;
    const current = await mountHook();
    expect(current.ready).toBe(true);
    expect(current.isDesktop).toBe(false);
    expect(current.settings).toEqual({
      v: 1,
      enabled: false,
      shortcut: "Mod+Alt+N",
      targetDir: null,
      saveMode: "newFile",
    });
    expect(current.runtime).toEqual({ hotkeyActive: false, lastError: null });
  });

  it("subscribes to changes and unsubscribes all listeners on unmount", async () => {
    const current = await mountHook();
    expect(mocks.ipc.onQuickNoteSettingsChanged).toHaveBeenCalledTimes(1);
    expect(mocks.ipc.onQuickNoteRuntimeStatusChanged).toHaveBeenCalledTimes(1);
    expect(mocks.ipc.onQuickNoteSaved).toHaveBeenCalledTimes(1);

    await act(async () => {
      mocks.settingsListener?.({
        ...baseSettings,
        enabled: true,
        targetDir: "F:/Other",
      });
      mocks.statusListener?.({ hotkeyActive: true, lastError: null });
      await flush();
    });
    expect(current.settings.targetDir).toBe("F:/Other");
    expect(current.settings.enabled).toBe(true);
    expect(current.runtime).toEqual({ hotkeyActive: true, lastError: null });

    await act(async () => {
      root!.unmount();
      await flush();
    });
    root = null;
    expect(mocks.unsubSettings).toHaveBeenCalledTimes(1);
    expect(mocks.unsubStatus).toHaveBeenCalledTimes(1);
    expect(mocks.unsubSaved).toHaveBeenCalledTimes(1);
  });
});

describe("useQuickNoteSettings updates", () => {
  it("applies the saved settings returned by IPC", async () => {
    const current = await mountHook();
    const canonical = {
      ...baseSettings,
      enabled: true,
      targetDir: "F:/Canonical",
    };
    mocks.ipc.setQuickNoteSettings.mockResolvedValue(canonical);
    const result = await run(() => current.update({ enabled: true }));
    expect(result).toEqual({ ok: true });
    expect(mocks.ipc.setQuickNoteSettings).toHaveBeenCalledWith({
      ...baseSettings,
      enabled: true,
    });
    expect(current.settings).toEqual(canonical);
    expect(current.saving).toBe(false);
  });

  it("rolls back to the snapshot and returns a formatted error on failure", async () => {
    const current = await mountHook();
    mocks.ipc.setQuickNoteSettings.mockRejectedValue({
      code: "QUICK_NOTE_SHORTCUT_TAKEN",
      message: "该快捷键已被其他应用占用，请换一个组合键",
    });
    const result = await run(() => current.update({ enabled: true }));
    expect(result).toEqual({
      ok: false,
      error: "该快捷键已被其他应用占用，请换一个组合键",
    });
    expect(current.settings).toEqual(baseSettings);
    expect(current.saving).toBe(false);
  });

  it("normalizes enabled to false when the patch clears the shortcut", async () => {
    const current = await mountHook();
    const result = await run(() =>
      current.update({ shortcut: null, enabled: true }),
    );
    expect(result).toEqual({ ok: true });
    expect(mocks.ipc.setQuickNoteSettings).toHaveBeenCalledWith({
      ...baseSettings,
      enabled: false,
      shortcut: null,
    });
    expect(current.settings.shortcut).toBeNull();
    expect(current.settings.enabled).toBe(false);
  });

  it("serializes concurrent updates so the second builds on the latest settings", async () => {
    const current = await mountHook();
    let resolveFirst!: (settings: QuickNoteSettings) => void;
    const firstPending = new Promise<QuickNoteSettings>((resolve) => {
      resolveFirst = resolve;
    });
    mocks.ipc.setQuickNoteSettings
      .mockReturnValueOnce(firstPending)
      .mockImplementationOnce(async (next) => next);

    let first!: Promise<{ ok: true } | { ok: false; error: string }>;
    let second!: Promise<{ ok: true } | { ok: false; error: string }>;
    await act(async () => {
      first = current.update({ enabled: true });
      second = current.update({ targetDir: "F:/Second" });
      await flush();
    });
    expect(mocks.ipc.setQuickNoteSettings).toHaveBeenCalledTimes(1);
    const firstCall = mocks.ipc.setQuickNoteSettings.mock.calls[0][0];
    expect(firstCall).toEqual({ ...baseSettings, enabled: true });

    let firstResult: unknown;
    await act(async () => {
      resolveFirst({ ...baseSettings, enabled: true });
      firstResult = await first;
      await flush();
    });
    expect(firstResult).toEqual({ ok: true });
    expect(mocks.ipc.setQuickNoteSettings).toHaveBeenCalledTimes(2);
    const secondCall = mocks.ipc.setQuickNoteSettings.mock.calls[1][0];
    expect(secondCall).toEqual({
      ...baseSettings,
      enabled: true,
      targetDir: "F:/Second",
    });
    const secondResult = await run(() => second);
    expect(secondResult).toEqual({ ok: true });
    expect(current.settings).toEqual({
      ...baseSettings,
      enabled: true,
      targetDir: "F:/Second",
    });
  });
});

describe("useQuickNoteSettings saved notifications", () => {
  it("refreshes recents, refreshes the folder only when inside it, and toasts the filename", async () => {
    const refreshRecents = vi.fn();
    const refreshFolder = vi.fn();
    const showToast = vi.fn();
    await mountHook({
      showToast,
      folder: { path: "F:/Notes" },
      refresh: { refreshRecents, refreshFolder },
    });

    const saved: QuickNoteSaved = {
      path: "F:/Notes/sub/a.md",
      fileName: "a.md",
      targetDir: "F:/Notes",
      mode: "newFile",
      created: true,
    };
    await act(async () => {
      mocks.savedListener?.(saved);
      await flush();
    });
    expect(refreshRecents).toHaveBeenCalledTimes(1);
    expect(refreshFolder).toHaveBeenCalledTimes(1);
    expect(refreshFolder).toHaveBeenCalledWith("F:/Notes");
    expect(showToast).toHaveBeenCalledWith("已保存速记：a.md");

    await act(async () => {
      mocks.savedListener?.({
        ...saved,
        path: "F:/Other/a.md",
        fileName: "other.md",
      });
      await flush();
    });
    expect(refreshRecents).toHaveBeenCalledTimes(2);
    expect(refreshFolder).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenLastCalledWith("已保存速记：other.md");
  });

  it("does not refresh a folder when none is open", async () => {
    const refreshRecents = vi.fn();
    const refreshFolder = vi.fn();
    const showToast = vi.fn();
    await mountHook({
      showToast,
      folder: null,
      refresh: { refreshRecents, refreshFolder },
    });
    await act(async () => {
      mocks.savedListener?.({
        path: "F:/Notes/a.md",
        fileName: "a.md",
        targetDir: "F:/Notes",
        mode: "append",
        created: true,
      });
      await flush();
    });
    expect(refreshRecents).toHaveBeenCalledTimes(1);
    expect(refreshFolder).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith("已保存速记：a.md");
  });

  it("refreshes the owning root by longest prefix across multiple roots", async () => {
    const refreshRecents = vi.fn();
    const refreshFolder = vi.fn();
    const showToast = vi.fn();
    await mountHook({
      showToast,
      roots: [
        { path: "F:/Notes" },
        { path: "F:/Notes/Sub" },
        { path: "F:/Work" },
      ],
      refresh: { refreshRecents, refreshFolder },
    });
    await act(async () => {
      mocks.savedListener?.({
        path: "F:/Notes/Sub/deep/a.md",
        fileName: "a.md",
        targetDir: "F:/Notes/Sub",
        mode: "newFile",
        created: true,
      });
      await flush();
    });
    expect(refreshFolder).toHaveBeenLastCalledWith("F:/Notes/Sub");
    await act(async () => {
      mocks.savedListener?.({
        path: "F:/Notes/b.md",
        fileName: "b.md",
        targetDir: "F:/Notes",
        mode: "newFile",
        created: true,
      });
      await flush();
    });
    expect(refreshFolder).toHaveBeenLastCalledWith("F:/Notes");
    await act(async () => {
      mocks.savedListener?.({
        path: "F:/Work/c.md",
        fileName: "c.md",
        targetDir: "F:/Work",
        mode: "newFile",
        created: true,
      });
      await flush();
    });
    expect(refreshFolder).toHaveBeenLastCalledWith("F:/Work");
    expect(refreshFolder).toHaveBeenCalledTimes(3);
    await act(async () => {
      mocks.savedListener?.({
        path: "F:/Notes2/d.md",
        fileName: "d.md",
        targetDir: "F:/Notes2",
        mode: "newFile",
        created: true,
      });
      await flush();
    });
    expect(refreshFolder).toHaveBeenCalledTimes(3);
  });
});

describe("useQuickNoteSettings folder and shortcut wrappers", () => {
  it("keeps settings unchanged when the folder picker is cancelled", async () => {
    const current = await mountHook();
    mocks.ipc.pickQuickNoteFolder.mockResolvedValue(null);
    const result = await run(() => current.pickTargetFolder());
    expect(result).toEqual({ ok: true });
    expect(mocks.ipc.setQuickNoteSettings).not.toHaveBeenCalled();
    expect(current.settings).toEqual(baseSettings);
  });

  it("sets the picked target folder and reports picker errors", async () => {
    const current = await mountHook();
    mocks.ipc.pickQuickNoteFolder.mockResolvedValue({
      path: "F:/Notes/速记",
      name: "速记",
      isDir: true,
    });
    await run(() => current.pickTargetFolder());
    expect(mocks.ipc.setQuickNoteSettings).toHaveBeenCalledWith({
      ...baseSettings,
      targetDir: "F:/Notes/速记",
    });
    expect(current.settings.targetDir).toBe("F:/Notes/速记");

    mocks.ipc.pickQuickNoteFolder.mockRejectedValue({
      code: "PATH_OUTSIDE_WORKSPACE",
      message: "outside",
    });
    const failed = await run(() => current.pickTargetFolder());
    expect(failed).toEqual({ ok: false, error: "尚未授权该文件夹，请重新选择" });
  });

  it("uses the open-folder 速记 subfolder through IPC", async () => {
    const current = await mountHook();
    mocks.ipc.useOpenFolderQuickNotes.mockResolvedValue({
      path: "F:/Notes/速记",
      name: "速记",
      isDir: true,
    });
    const result = await run(() => current.useOpenFolderSubfolder("F:/Notes"));
    expect(result).toEqual({ ok: true });
    expect(mocks.ipc.useOpenFolderQuickNotes).toHaveBeenCalledWith("F:/Notes");
    expect(current.settings.targetDir).toBe("F:/Notes/速记");
  });

  it("clears and resets shortcuts and retries enable with the expected payloads", async () => {
    const current = await mountHook();
    mocks.ipc.setQuickNoteSettings.mockClear();
    await run(() => current.clearShortcut());
    expect(mocks.ipc.setQuickNoteSettings).toHaveBeenLastCalledWith({
      ...baseSettings,
      shortcut: null,
      enabled: false,
    });

    await run(() => current.resetShortcut());
    expect(mocks.ipc.setQuickNoteSettings).toHaveBeenLastCalledWith({
      ...baseSettings,
      shortcut: "Mod+Alt+N",
    });

    // Enable once, then verify retryEnable re-submits the current value as-is.
    await run(() => current.update({ enabled: true }));
    mocks.ipc.setQuickNoteSettings.mockClear();
    await run(() => current.retryEnable());
    expect(mocks.ipc.setQuickNoteSettings).toHaveBeenCalledWith({
      ...baseSettings,
      enabled: true,
      shortcut: "Mod+Alt+N",
    });
  });

  it("rolls back and reports an error when resetting an enabled shortcut fails", async () => {
    mocks.ipc.getQuickNoteSettings.mockResolvedValue({
      ...baseSettings,
      enabled: true,
    });
    const current = await mountHook();
    mocks.ipc.setQuickNoteSettings.mockRejectedValue({
      code: "QUICK_NOTE_SHORTCUT_UNSUPPORTED",
      message: "该快捷键无法注册为全局快捷键，请换一个组合键",
    });
    const result = await run(() => current.resetShortcut());
    expect(result).toEqual({
      ok: false,
      error: "该快捷键无法注册为全局快捷键，请换一个组合键",
    });
    expect(current.settings).toEqual({
      ...baseSettings,
      enabled: true,
    });
  });

  it("opens the quick-note window and toasts on failure", async () => {
    const showToast = vi.fn();
    const current = await mountHook({ showToast });
    mocks.ipc.showQuickNoteWindow.mockResolvedValue(undefined);
    expect(await run(() => current.openWindow())).toEqual({ ok: true });
    expect(mocks.ipc.showQuickNoteWindow).toHaveBeenCalledTimes(1);

    mocks.ipc.showQuickNoteWindow.mockRejectedValue(
      new Error("速记与全局快捷键仅在桌面版可用"),
    );
    const result = await run(() => current.openWindow());
    expect(result).toEqual({
      ok: false,
      error: "速记与全局快捷键仅在桌面版可用",
    });
    expect(showToast).toHaveBeenCalledWith("速记与全局快捷键仅在桌面版可用");
  });
});
