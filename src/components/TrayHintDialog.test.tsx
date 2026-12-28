// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  cancelFirstHideHintDialog,
  showFirstHideHintDialog,
  TrayHintDialogHost,
  type FirstHideHintResult,
} from "./TrayHintDialog";

let container: HTMLDivElement | null = null;
let root: Root | null = null;

async function flush(): Promise<void> {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

async function mountHost(): Promise<void> {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(createElement(TrayHintDialogHost));
    await flush();
  });
}

async function openDialog(): Promise<{
  promise: Promise<FirstHideHintResult>;
}> {
  let promise!: Promise<FirstHideHintResult>;
  await act(async () => {
    promise = showFirstHideHintDialog();
    await flush();
  });
  return { promise };
}

function dialog(): HTMLElement | null {
  return document.body.querySelector<HTMLElement>('[role="dialog"]');
}

function button(label: string): HTMLButtonElement {
  const found = Array.from(
    document.body.querySelectorAll<HTMLButtonElement>("button"),
  ).find((candidate) => candidate.textContent?.trim() === label);
  if (!found) throw new Error(`button not found: ${label}`);
  return found;
}

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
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
});

describe("TrayHintDialogHost", () => {
  it("renders the title, body and three buttons", async () => {
    await mountHost();
    const { promise } = await openDialog();
    const card = dialog();
    expect(card).toBeTruthy();
    expect(card!.querySelector(".confirm-title")?.textContent).toBe(
      "Noteva 仍将在托盘中运行",
    );
    expect(card!.querySelector(".confirm-message")?.textContent).toContain(
      "关闭窗口后，Noteva 会继续在系统托盘中运行。点击托盘图标可重新打开窗口；要完全退出，请使用托盘菜单的「退出 Noteva」或 Ctrl+Q（可在快捷键面板修改）。",
    );
    const buttons = Array.from(card!.querySelectorAll("button")).map(
      (candidate) => candidate.textContent?.trim(),
    );
    expect(buttons).toEqual(["最小化到托盘", "直接退出", "不再提示"]);
    expect(button("最小化到托盘").className).toBe("primary");
    await act(async () => {
      button("不再提示").dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await flush();
    });
    await expect(promise).resolves.toBe("hideNoMore");
    expect(dialog()).toBeNull();
  });

  it.each([
    ["最小化到托盘", "hide"],
    ["直接退出", "exit"],
    ["不再提示", "hideNoMore"],
  ] as const)("resolves %s as %s", async (label, expected) => {
    await mountHost();
    const { promise } = await openDialog();
    await act(async () => {
      button(label).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await flush();
    });
    await expect(promise).resolves.toBe(expected);
    expect(dialog()).toBeNull();
  });

  it("resolves cancel on Escape", async () => {
    await mountHost();
    const { promise } = await openDialog();
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
      await flush();
    });
    await expect(promise).resolves.toBe("cancel");
    expect(dialog()).toBeNull();
  });

  it("resolves cancel when the backdrop is clicked but not the card", async () => {
    await mountHost();
    const first = await openDialog();
    await act(async () => {
      dialog()!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await flush();
    });
    expect(dialog()).toBeTruthy();
    await act(async () => {
      dialog()!.parentElement!.dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      );
      await flush();
    });
    await expect(first.promise).resolves.toBe("cancel");
    expect(dialog()).toBeNull();
  });

  it("resolves cancel through cancelFirstHideHintDialog", async () => {
    await mountHost();
    const { promise } = await openDialog();
    await act(async () => {
      cancelFirstHideHintDialog();
      await flush();
    });
    await expect(promise).resolves.toBe("cancel");
    expect(dialog()).toBeNull();
  });

  it("cancels the previous request when a second request is made", async () => {
    await mountHost();
    const first = await openDialog();
    const second = await openDialog();
    await expect(first.promise).resolves.toBe("cancel");
    expect(dialog()).toBeTruthy();
    await act(async () => {
      button("最小化到托盘").dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      );
      await flush();
    });
    await expect(second.promise).resolves.toBe("hide");
  });

  it("resolves leftover requests as cancel when the host unmounts", async () => {
    await mountHost();
    const { promise } = await openDialog();
    await act(async () => {
      root!.unmount();
      await flush();
    });
    root = null;
    await expect(promise).resolves.toBe("cancel");
  });

  it("resolves cancel immediately when no host is mounted", async () => {
    await expect(showFirstHideHintDialog()).resolves.toBe("cancel");
  });
});
