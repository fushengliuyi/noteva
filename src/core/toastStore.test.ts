import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  TOAST_LIMIT,
  clearToasts,
  dismissToast,
  getToastsSnapshot,
  inferToastType,
  pauseToast,
  pushToast,
  resumeToast,
  subscribeToasts,
} from "./toastStore";

describe("toastStore", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    clearToasts();
  });

  afterEach(() => {
    clearToasts();
    vi.useRealTimers();
  });

  it("rolls off the oldest toast beyond the visible limit", () => {
    const ids = [1, 2, 3, 4].map((n) => pushToast({ message: `m${n}` }));
    expect(getToastsSnapshot().length).toBe(TOAST_LIMIT);
    expect(getToastsSnapshot().map((t) => t.id)).toEqual(ids.slice(1));
  });

  it("auto-dismisses after the duration and applies defaults", () => {
    const info = pushToast({ message: "a" });
    const withAction = pushToast({ message: "b", action: { label: "x", onClick: () => {} } });
    const error = pushToast({ message: "c", type: "error" });
    expect(getToastsSnapshot().find((t) => t.id === withAction)?.duration).toBe(7000);
    expect(getToastsSnapshot().find((t) => t.id === error)?.duration).toBe(5000);
    vi.advanceTimersByTime(2800);
    expect(getToastsSnapshot().map((t) => t.id)).toEqual([withAction, error]);
    expect(getToastsSnapshot().some((t) => t.id === info)).toBe(false);
    vi.advanceTimersByTime(2200);
    expect(getToastsSnapshot().map((t) => t.id)).toEqual([withAction]);
  });

  it("pauses on hover and resumes with the remaining time", () => {
    const id = pushToast({ message: "hover", duration: 2000 });
    vi.advanceTimersByTime(1000);
    pauseToast(id);
    vi.advanceTimersByTime(5000);
    expect(getToastsSnapshot().some((t) => t.id === id)).toBe(true);
    resumeToast(id);
    vi.advanceTimersByTime(900);
    expect(getToastsSnapshot().some((t) => t.id === id)).toBe(true);
    vi.advanceTimersByTime(200);
    expect(getToastsSnapshot().some((t) => t.id === id)).toBe(false);
  });

  it("notifies subscribers and clears timers on dismiss/clear", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeToasts(listener);
    const id = pushToast({ message: "x" });
    expect(listener).toHaveBeenCalledTimes(1);
    dismissToast(id);
    expect(listener).toHaveBeenCalledTimes(2);
    pushToast({ message: "y", duration: 500 });
    clearToasts();
    vi.advanceTimersByTime(1000);
    expect(getToastsSnapshot()).toEqual([]);
    unsubscribe();
  });

  it("infers semantic types from common status messages", () => {
    expect(inferToastType("打开失败")).toBe("warning");
    expect(inferToastType("请先打开文件夹")).toBe("warning");
    expect(inferToastType("已保存")).toBe("success");
    expect(inferToastType("已复制链接")).toBe("success");
    expect(inferToastType("当前为阅读模式")).toBe("info");
  });
});
