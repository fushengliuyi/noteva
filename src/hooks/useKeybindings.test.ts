// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { KeybindingSettings } from "../core/keybindings";
import { useKeybindings, type KeybindingsController } from "./useKeybindings";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  handlers: [] as Array<(settings: KeybindingSettings) => void>,
  unlisten: vi.fn(),
  showToast: vi.fn(),
  ipc: {
    isDesktopRuntime: true,
    getKeybindingsOverrides: vi.fn(),
    setKeybindingsOverrides: vi.fn(),
    onKeybindingsChanged: vi.fn(),
  },
}));

vi.mock("../ipc/bridge", () => ({ ipc: mocks.ipc }));

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let current: KeybindingsController | null = null;

function api(): KeybindingsController {
  if (!current) throw new Error("hook not mounted");
  return current;
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

async function mount(): Promise<KeybindingsController> {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  function Harness() {
    current = useKeybindings(mocks.showToast);
    return null;
  }
  await act(async () => {
    root!.render(createElement(Harness));
    await flush();
  });
  return api();
}

beforeEach(() => {
  mocks.handlers.length = 0;
  mocks.unlisten.mockReset();
  mocks.showToast.mockReset();
  mocks.ipc.getKeybindingsOverrides.mockReset();
  mocks.ipc.setKeybindingsOverrides.mockReset();
  mocks.ipc.onKeybindingsChanged.mockReset();
  mocks.ipc.getKeybindingsOverrides.mockResolvedValue(null);
  mocks.ipc.setKeybindingsOverrides.mockImplementation(
    async (settings: KeybindingSettings) => settings,
  );
  mocks.ipc.onKeybindingsChanged.mockImplementation(
    async (handler: (settings: KeybindingSettings) => void) => {
      mocks.handlers.push(handler);
      return mocks.unlisten;
    },
  );
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  current = null;
});

describe("useKeybindings", () => {
  it("starts with defaults and reports ready after a null load", async () => {
    const kb = await mount();
    expect(kb.ready).toBe(true);
    expect(kb.overrides).toEqual({});
    expect(kb.keymap.effective["file.save"]).toBe("Mod+S");
    expect(kb.getShortcutLabel("file.save")).toBeTruthy();
  });

  it("loads saved overrides and sanitizes bad entries", async () => {
    mocks.ipc.getKeybindingsOverrides.mockResolvedValue({
      v: 1,
      overrides: {
        "file.save": "Mod+Alt+S",
        nope: "Mod+Q",
      },
    });
    const kb = await mount();
    expect(kb.ready).toBe(true);
    expect(kb.overrides).toEqual({ "file.save": "Mod+Alt+S" });
    expect(kb.keymap.effective["file.save"]).toBe("Mod+Alt+S");
  });

  it("falls back to defaults and warns when loading rejects", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.ipc.getKeybindingsOverrides.mockRejectedValue(new Error("ipc down"));
    const kb = await mount();
    expect(kb.ready).toBe(true);
    expect(kb.overrides).toEqual({});
    expect(kb.keymap.effective["file.save"]).toBe("Mod+S");
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("commits setChord, updates state and sends the whole layer", async () => {
    const kb = await mount();
    let result = false;
    await act(async () => {
      result = await kb.setChord("file.save", "Mod+Alt+S");
      await flush();
    });
    expect(result).toBe(true);
    expect(mocks.ipc.setKeybindingsOverrides).toHaveBeenCalledTimes(1);
    expect(mocks.ipc.setKeybindingsOverrides).toHaveBeenCalledWith({
      v: 1,
      overrides: { "file.save": "Mod+Alt+S" },
    });
    expect(mocks.showToast).not.toHaveBeenCalled();
    expect(api().keymap.effective["file.save"]).toBe("Mod+Alt+S");
  });

  it("restores default when assigning the default chord and clears to null", async () => {
    const kb = await mount();
    await act(async () => {
      await kb.setChord("file.save", "Mod+Alt+S");
      await flush();
    });
    await act(async () => {
      await kb.setChord("file.save", "Mod+S");
      await flush();
    });
    expect(mocks.ipc.setKeybindingsOverrides).toHaveBeenLastCalledWith({
      v: 1,
      overrides: {},
    });
    await act(async () => {
      await kb.clear("tabs.close");
      await flush();
    });
    expect(mocks.ipc.setKeybindingsOverrides).toHaveBeenLastCalledWith({
      v: 1,
      overrides: { "tabs.close": null },
    });
    expect(api().keymap.effective["tabs.close"]).toBeNull();
  });

  it("keeps state unchanged and toasts when saving fails", async () => {
    const kb = await mount();
    mocks.ipc.setKeybindingsOverrides.mockRejectedValueOnce(new Error("db locked"));
    let result = true;
    await act(async () => {
      result = await kb.setChord("file.save", "Mod+Alt+S");
      await flush();
    });
    expect(result).toBe(false);
    expect(mocks.showToast).toHaveBeenCalledWith("快捷键保存失败：db locked");
    expect(api().overrides).toEqual({});
    expect(api().keymap.effective["file.save"]).toBe("Mod+S");
  });

  it("clearConflictAndSet submits both overrides in one call and resolves atomically", async () => {
    const kb = await mount();
    let result = false;
    await act(async () => {
      result = await kb.clearConflictAndSet("file.save", "Mod+Shift+S", "file.saveAs");
      await flush();
    });
    expect(result).toBe(true);
    expect(mocks.ipc.setKeybindingsOverrides).toHaveBeenCalledTimes(1);
    expect(mocks.ipc.setKeybindingsOverrides).toHaveBeenCalledWith({
      v: 1,
      overrides: { "file.saveAs": null, "file.save": "Mod+Shift+S" },
    });
    expect(api().keymap.effective["file.save"]).toBe("Mod+Shift+S");
    expect(api().keymap.effective["file.saveAs"]).toBeNull();
    expect(api().keymap.globalIndex.get("Mod+Shift+S")).toBe("file.save");
  });

  it("resetAction reports restore-conflict when another same-scope action holds default", async () => {
    mocks.ipc.getKeybindingsOverrides.mockResolvedValue({
      v: 1,
      overrides: { "file.save": "Mod+Alt+S", "file.saveAs": "Mod+S" },
    });
    await mount();
    expect(api().keymap.effective["file.saveAs"]).toBe("Mod+S");
    const callsBefore = mocks.ipc.setKeybindingsOverrides.mock.calls.length;
    let result: Awaited<ReturnType<KeybindingsController["resetAction"]>> = { ok: true };
    await act(async () => {
      result = await api().resetAction("file.save");
      await flush();
    });
    expect(result).toEqual({
      ok: false,
      reason: "restore-conflict",
      conflictWith: "file.saveAs",
    });
    expect(mocks.ipc.setKeybindingsOverrides.mock.calls.length).toBe(callsBefore);
    expect(api().keymap.effective["file.save"]).toBe("Mod+Alt+S");
  });

  it("resetAction restores the default when there is no same-scope conflict", async () => {
    mocks.ipc.getKeybindingsOverrides.mockResolvedValue({
      v: 1,
      overrides: { "file.save": "Mod+Alt+S" },
    });
    await mount();
    let result: Awaited<ReturnType<KeybindingsController["resetAction"]>> = { ok: true };
    await act(async () => {
      result = await api().resetAction("file.save");
      await flush();
    });
    expect(result).toEqual({ ok: true });
    expect(api().keymap.effective["file.save"]).toBe("Mod+S");
    expect(mocks.ipc.setKeybindingsOverrides).toHaveBeenCalledWith({
      v: 1,
      overrides: {},
    });
  });

  it("resetAll sends an empty override layer", async () => {
    const kb = await mount();
    await act(async () => {
      await kb.setChord("file.save", "Mod+Alt+S");
      await flush();
    });
    let result = false;
    await act(async () => {
      result = await kb.resetAll();
      await flush();
    });
    expect(result).toBe(true);
    expect(mocks.ipc.setKeybindingsOverrides).toHaveBeenLastCalledWith({
      v: 1,
      overrides: {},
    });
    expect(api().overrides).toEqual({});
    expect(api().keymap.effective["file.save"]).toBe("Mod+S");
  });

  it("applies broadcasts with a version bump and ignores identical payloads", async () => {
    const kb = await mount();
    expect(kb.keymap.version).toBe(0);
    await act(async () => {
      mocks.handlers[0]({ v: 1, overrides: { "file.save": "Mod+Alt+S" } });
      await flush();
    });
    expect(api().keymap.effective["file.save"]).toBe("Mod+Alt+S");
    const bumped = api().keymap.version;
    expect(bumped).toBeGreaterThan(0);
    await act(async () => {
      mocks.handlers[0]({ v: 1, overrides: { "file.save": "Mod+Alt+S" } });
      await flush();
    });
    expect(api().keymap.version).toBe(bumped);
  });

  it("unsubscribes on unmount", async () => {
    await mount();
    expect(mocks.handlers).toHaveLength(1);
    act(() => root?.unmount());
    root = null;
    expect(mocks.unlisten).toHaveBeenCalledTimes(1);
  });

  it("returns false for a second commit while one is in flight", async () => {
    await mount();
    let resolveSet: ((settings: KeybindingSettings) => void) | null = null;
    mocks.ipc.setKeybindingsOverrides.mockImplementationOnce(
      () =>
        new Promise<KeybindingSettings>((resolve) => {
          resolveSet = resolve;
        }),
    );
    let first: Promise<boolean> | null = null;
    let second = true;
    await act(async () => {
      first = api().setChord("file.save", "Mod+Alt+S");
      await Promise.resolve();
      second = await api().setChord("tabs.close", "Mod+Alt+W");
    });
    expect(second).toBe(false);
    await act(async () => {
      resolveSet?.({ v: 1, overrides: { "file.save": "Mod+Alt+S" } });
      expect(await first).toBe(true);
      await flush();
    });
    expect(api().saving).toBe(false);
  });
});
