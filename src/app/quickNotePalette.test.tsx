// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandPalette } from "../components/CommandPalette";
import { createQuickNotePaletteCommand } from "./quickNotePalette";

let container: HTMLDivElement | null = null;
let root: Root | null = null;

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

function setNativeValue(element: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )!.set!;
  setter.call(element, value);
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

describe("quick note palette command", () => {
  it("is discoverable by 速记 and opens quick-note settings from the command palette", async () => {
    const onOpen = vi.fn();
    const onClose = vi.fn();
    const command = createQuickNotePaletteCommand("未启用", onOpen);
    expect(command.id).toBe("palette.quick-note");
    expect(command.title).toBe("速记设置…");
    expect(command.keywords).toContain("速记");

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        createElement(CommandPalette, {
          open: true,
          commands: [command],
          onClose,
        }),
      );
      await flush();
    });

    const input = document.querySelector<HTMLInputElement>(
      ".command-palette-input input",
    )!;
    await act(async () => {
      setNativeValue(input, "速记");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await flush();
    });

    const row = document.querySelector<HTMLButtonElement>(
      ".command-palette-row",
    );
    expect(row).not.toBeNull();
    expect(row!.textContent).toContain("速记设置…");
    expect(row!.querySelector(".command-palette-state")?.textContent).toBe(
      "未启用",
    );

    await act(async () => {
      row!.click();
      await flush();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});
