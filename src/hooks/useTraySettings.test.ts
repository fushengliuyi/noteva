// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TraySettingsPatch, TraySettingsView } from "../ipc/commands";
import { useTraySettings, type TraySettingsController } from "./useTraySettings";

const mocks = vi.hoisted(() => ({
  showToast: vi.fn(),
  listener: null as ((view: TraySettingsView) => void) | null,
  unlisten: vi.fn(),
  ipc: {
    getTraySettings: vi.fn(),
    setTraySettings: vi.fn(),
    listenTraySettingsChanged: vi.fn(),
  },
}));

vi.mock("../ipc/bridge", () => ({ ipc: mocks.ipc }));

const DEFAULT_SETTINGS: TraySettingsView = {
  enabled: true,
  firstHintShown: false,
  trayAvailable: false,
};

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let controller: TraySettingsController | null = null;

async function flush(): Promise<void> {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

function Harness(props: { showToast: (message: string) => void }) {
  controller = useTraySettings(props.showToast);
  return null;
}

async function mountHook(
  showToast: (message: string) => void = mocks.showToast,
): Promise<TraySettingsController> {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(createElement(Harness, { showToast }));
    await flush();
  });
  if (!controller) throw new Error("hook did not mount");
  return new Proxy({} as TraySettingsController, {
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
  mocks.showToast.mockReset();
  mocks.unlisten.mockReset();
  mocks.listener = null;
  mocks.ipc.getTraySettings.mockReset();
  mocks.ipc.setTraySettings.mockReset();
  mocks.ipc.listenTraySettingsChanged.mockReset();
  mocks.ipc.getTraySettings.mockResolvedValue(DEFAULT_SETTINGS);
  mocks.ipc.setTraySettings.mockImplementation(
    async (patch: TraySettingsPatch) => ({
      ...DEFAULT_SETTINGS,
      ...patch,
    }),
  );
  mocks.ipc.listenTraySettingsChanged.mockImplementation(
    async (listener: (view: TraySettingsView) => void) => {
      mocks.listener = listener;
      return mocks.unlisten;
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

describe("useTraySettings loading and subscription", () => {
  it("starts with default settings and loads the saved settings on mount", async () => {
    const loaded: TraySettingsView = {
      enabled: false,
      firstHintShown: true,
      trayAvailable: true,
    };
    mocks.ipc.getTraySettings.mockResolvedValue(loaded);
    const current = await mountHook();
    expect(mocks.ipc.getTraySettings).toHaveBeenCalledTimes(1);
    expect(mocks.ipc.listenTraySettingsChanged).toHaveBeenCalledTimes(1);
    expect(current.traySettings).toEqual(loaded);
    expect(current.traySettingsRef.current).toEqual(loaded);
  });

  it("falls back to defaults when loading fails or returns an invalid view", async () => {
    mocks.ipc.getTraySettings.mockRejectedValue(new Error("db down"));
    let current = await mountHook();
    expect(current.traySettings).toEqual(DEFAULT_SETTINGS);
    act(() => root!.unmount());
    root = null;

    mocks.ipc.getTraySettings.mockResolvedValue({
      enabled: "yes",
    } as unknown as TraySettingsView);
    current = await mountHook();
    expect(current.traySettings).toEqual(DEFAULT_SETTINGS);
  });

  it("applies valid listener updates and ignores invalid or late initial values", async () => {
    let resolveInitial!: (value: TraySettingsView) => void;
    mocks.ipc.getTraySettings.mockReturnValue(
      new Promise<TraySettingsView>((resolve) => {
        resolveInitial = resolve;
      }),
    );
    const current = await mountHook();
    expect(mocks.listener).toBeTypeOf("function");
    const fromEvent: TraySettingsView = {
      enabled: false,
      firstHintShown: true,
      trayAvailable: true,
    };
    await act(async () => {
      mocks.listener?.(fromEvent);
      await flush();
    });
    expect(current.traySettings).toEqual(fromEvent);

    await act(async () => {
      mocks.listener?.({ enabled: "yes" } as unknown as TraySettingsView);
      await flush();
    });
    expect(current.traySettings).toEqual(fromEvent);

    await act(async () => {
      resolveInitial({
        enabled: true,
        firstHintShown: false,
        trayAvailable: true,
      });
      await flush();
    });
    expect(current.traySettings).toEqual(fromEvent);

    await act(async () => {
      root!.unmount();
      await flush();
    });
    root = null;
    expect(mocks.unlisten).toHaveBeenCalledTimes(1);
  });
});

describe("useTraySettings updates", () => {
  it("updates state from the saved view and returns true", async () => {
    const current = await mountHook();
    const saved: TraySettingsView = {
      enabled: false,
      firstHintShown: false,
      trayAvailable: true,
    };
    mocks.ipc.setTraySettings.mockResolvedValue(saved);
    const result = await run(() => current.setTraySettings({ enabled: false }));
    expect(result).toBe(true);
    expect(mocks.ipc.setTraySettings).toHaveBeenCalledTimes(1);
    expect(mocks.ipc.setTraySettings).toHaveBeenCalledWith({ enabled: false });
    expect(current.traySettings).toEqual(saved);
    expect(current.traySettingsRef.current).toEqual(saved);
  });

  it("toasts an extra warning when enabling on a system without tray", async () => {
    const showToast = vi.fn();
    const current = await mountHook(showToast);
    mocks.ipc.setTraySettings.mockResolvedValue({
      enabled: true,
      firstHintShown: false,
      trayAvailable: false,
    });
    const result = await run(() => current.setTraySettings({ enabled: true }));
    expect(result).toBe(true);
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(
      "当前系统无法创建托盘图标，关闭窗口仍将直接退出",
    );
  });

  it("does not toast the warning when disabling on a system without tray", async () => {
    const showToast = vi.fn();
    const current = await mountHook(showToast);
    mocks.ipc.setTraySettings.mockResolvedValue({
      enabled: false,
      firstHintShown: false,
      trayAvailable: false,
    });
    const result = await run(() => current.setTraySettings({ enabled: false }));
    expect(result).toBe(true);
    expect(showToast).not.toHaveBeenCalled();
  });

  it("toasts 设置保存失败：响应无效 and keeps the previous state for invalid responses", async () => {
    const showToast = vi.fn();
    const current = await mountHook(showToast);
    const before = current.traySettings;
    mocks.ipc.setTraySettings.mockResolvedValue({
      enabled: true,
      firstHintShown: false,
    } as unknown as TraySettingsView);
    const result = await run(() => current.setTraySettings({ enabled: false }));
    expect(result).toBe(false);
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith("设置保存失败：响应无效");
    expect(current.traySettings).toEqual(before);
  });

  it("toasts the error and keeps the previous state when saving fails", async () => {
    const showToast = vi.fn();
    const current = await mountHook(showToast);
    const before = current.traySettings;
    mocks.ipc.setTraySettings.mockRejectedValue(
      new Error("database locked"),
    );
    const result = await run(() => current.setTraySettings({ enabled: false }));
    expect(result).toBe(false);
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith("设置保存失败：database locked");
    expect(current.traySettings).toEqual(before);
  });

  it("returns false without calling IPC for invalid patches", async () => {
    const current = await mountHook();
    mocks.ipc.setTraySettings.mockClear();
    const result = await run(() =>
      current.setTraySettings({
        enabled: "yes",
      } as unknown as TraySettingsPatch),
    );
    expect(result).toBe(false);
    const emptyResult = await run(() =>
      current.setTraySettings({} as unknown as TraySettingsPatch),
    );
    expect(emptyResult).toBe(false);
    expect(mocks.ipc.setTraySettings).not.toHaveBeenCalled();
  });

  it("does not update state after unmount", async () => {
    let resolveSave!: (value: TraySettingsView) => void;
    mocks.ipc.setTraySettings.mockReturnValue(
      new Promise<TraySettingsView>((resolve) => {
        resolveSave = resolve;
      }),
    );
    const current = await mountHook();
    const pending = current.setTraySettings({ enabled: false });
    await act(async () => {
      root!.unmount();
      await flush();
    });
    root = null;
    const saved: TraySettingsView = {
      enabled: false,
      firstHintShown: false,
      trayAvailable: true,
    };
    await act(async () => {
      resolveSave(saved);
      await flush();
    });
    await expect(pending).resolves.toBe(false);
    expect(controller?.traySettings).toEqual(DEFAULT_SETTINGS);
  });
});
