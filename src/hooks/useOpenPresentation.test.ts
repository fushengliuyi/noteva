// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenPresentation } from "../ipc/commands";
import {
  useOpenPresentation,
  type OpenPresentationController,
} from "./useOpenPresentation";

const mocks = vi.hoisted(() => ({
  showToast: vi.fn(),
  listener: null as ((value: OpenPresentation) => void) | null,
  unlisten: vi.fn(),
  ipc: {
    getOpenPresentation: vi.fn(),
    setOpenPresentation: vi.fn(),
    listenOpenPresentation: vi.fn(),
  },
}));

vi.mock("../ipc/bridge", () => ({ ipc: mocks.ipc }));

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let controller: OpenPresentationController | null = null;

async function flush(): Promise<void> {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

function Harness(props: { showToast: (message: string) => void }) {
  controller = useOpenPresentation(props.showToast);
  return null;
}

async function mountHook(
  showToast: (message: string) => void = mocks.showToast,
): Promise<OpenPresentationController> {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(createElement(Harness, { showToast }));
    await flush();
  });
  if (!controller) throw new Error("hook did not mount");
  return new Proxy({} as OpenPresentationController, {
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
  mocks.ipc.getOpenPresentation.mockReset();
  mocks.ipc.setOpenPresentation.mockReset();
  mocks.ipc.listenOpenPresentation.mockReset();
  mocks.ipc.getOpenPresentation.mockResolvedValue("otherScreen");
  mocks.ipc.setOpenPresentation.mockImplementation(
    async (value: OpenPresentation) => value,
  );
  mocks.ipc.listenOpenPresentation.mockImplementation(
    async (listener: (value: OpenPresentation) => void) => {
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

describe("useOpenPresentation loading and subscription", () => {
  it("loads the saved presentation on mount", async () => {
    mocks.ipc.getOpenPresentation.mockResolvedValue("currentScreen");
    const current = await mountHook();
    expect(mocks.ipc.getOpenPresentation).toHaveBeenCalledTimes(1);
    expect(mocks.ipc.listenOpenPresentation).toHaveBeenCalledTimes(1);
    expect(current.openPresentation).toBe("currentScreen");
  });

  it("falls back to otherScreen when loading fails", async () => {
    mocks.ipc.getOpenPresentation.mockRejectedValue(new Error("db down"));
    const current = await mountHook();
    expect(current.openPresentation).toBe("otherScreen");
  });

  it("applies valid listener updates and unsubscribes on unmount", async () => {
    const current = await mountHook();
    expect(mocks.listener).toBeTypeOf("function");
    await act(async () => {
      mocks.listener?.("backgroundOnly");
      await flush();
    });
    expect(current.openPresentation).toBe("backgroundOnly");

    await act(async () => {
      mocks.listener?.("bogus" as OpenPresentation);
      await flush();
    });
    expect(current.openPresentation).toBe("backgroundOnly");

    await act(async () => {
      root!.unmount();
      await flush();
    });
    root = null;
    expect(mocks.unlisten).toHaveBeenCalledTimes(1);
  });
});

describe("useOpenPresentation updates", () => {
  it("updates state from the value returned by setOpenPresentation", async () => {
    const current = await mountHook();
    mocks.ipc.setOpenPresentation.mockResolvedValue("currentScreen");
    await run(() => current.setOpenPresentation("backgroundOnly"));
    expect(mocks.ipc.setOpenPresentation).toHaveBeenCalledTimes(1);
    expect(mocks.ipc.setOpenPresentation).toHaveBeenCalledWith("backgroundOnly");
    expect(current.openPresentation).toBe("currentScreen");
  });

  it("does not call IPC when setting the current value", async () => {
    const current = await mountHook();
    mocks.ipc.setOpenPresentation.mockClear();
    await run(() => current.setOpenPresentation("otherScreen"));
    expect(mocks.ipc.setOpenPresentation).not.toHaveBeenCalled();
    expect(current.openPresentation).toBe("otherScreen");
  });

  it("toasts the error and keeps the previous value when saving fails", async () => {
    const showToast = vi.fn();
    const current = await mountHook(showToast);
    mocks.ipc.setOpenPresentation.mockRejectedValue(
      new Error("database locked"),
    );
    await run(() => current.setOpenPresentation("backgroundOnly"));
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith("设置保存失败：database locked");
    expect(current.openPresentation).toBe("otherScreen");
  });
});
