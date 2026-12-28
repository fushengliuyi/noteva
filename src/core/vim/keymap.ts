import type { VimKey } from "./types";
import { VIM_COUNT_CAP } from "./types";

export interface KeyboardEventLike {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  keyCode?: number;
  isComposing?: boolean;
  defaultPrevented?: boolean;
}

const MODIFIER_ONLY_KEYS = new Set([
  "Shift",
  "Control",
  "Alt",
  "Meta",
  "AltGraph",
  "CapsLock",
  "OS",
  "Super",
  "Hyper",
  "Fn",
  "FnLock",
  "NumLock",
  "ScrollLock",
  "Symbol",
  "SymbolLock",
]);

/**
 * True for standalone modifier/lock keydown events. Real keyboards deliver
 * an independent `Shift` keydown before the shifted character keydown (e.g.
 * `Shift` then `$`), so Vim must ignore it instead of treating it as an
 * unknown command or clearing pending state.
 */
export function isModifierOnlyKey(name: string): boolean {
  return MODIFIER_ONLY_KEYS.has(name);
}

export function normalizeVimKey(event: KeyboardEventLike): VimKey {
  const raw = event.key ?? "";
  let key = raw;
  if (raw === " " || raw === "Spacebar") key = "Space";
  else if (raw === "Esc") key = "Escape";
  else if (raw === "Del") key = "Delete";
  else if (raw === "Left") key = "ArrowLeft";
  else if (raw === "Right") key = "ArrowRight";
  else if (raw === "Up") key = "ArrowUp";
  else if (raw === "Down") key = "ArrowDown";
  return {
    key,
    ctrl: Boolean(event.ctrlKey),
    meta: Boolean(event.metaKey),
    alt: Boolean(event.altKey),
    shift: Boolean(event.shiftKey),
  };
}

export function hasCommandModifier(key: VimKey): boolean {
  return key.ctrl || key.meta || key.alt;
}

export function isPrintableKey(key: VimKey): boolean {
  return (
    key.key.length === 1 &&
    key.key !== " " &&
    key.key !== "\u0000" &&
    !key.ctrl &&
    !key.meta &&
    !key.alt
  );
}

export function isSpaceKey(key: VimKey): boolean {
  return key.key === "Space" || key.key === " ";
}

export function isDigitKey(key: VimKey): boolean {
  return /^[0-9]$/.test(key.key);
}

export function isAsciiLetter(key: string): boolean {
  return key.length === 1 && /[A-Za-z]/.test(key);
}

export function appendCountDigit(count: string, digit: string): string {
  if (!/^[0-9]$/.test(digit)) return count;
  if (count === "") {
    if (digit === "0") return "";
    return String(Math.min(Number(digit), VIM_COUNT_CAP));
  }
  const next = `${count}${digit}`.replace(/^0+/, "");
  if (next === "") return "";
  const value = Number(next);
  if (!Number.isFinite(value)) return String(VIM_COUNT_CAP);
  return String(Math.min(value, VIM_COUNT_CAP));
}

export function countValue(count: string): number {
  if (!count) return 1;
  const n = Number(count);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(Math.floor(n), VIM_COUNT_CAP);
}

export function multiplyCount(a: number, b: number): number {
  return Math.min(a * b, VIM_COUNT_CAP);
}

export function keyToString(key: VimKey): string {
  return key.key;
}

/** Whether the key toggles Vim (Mod+Alt+V) in the global shortcut layer. */
export function isVimToggleChord(key: VimKey): boolean {
  return (
    (key.ctrl || key.meta) &&
    key.alt &&
    key.key.toLowerCase() === "v"
  );
}

/** Whether the key is the redo shortcut reserved by the Vim plugin. */
export function isVimRedoChord(key: VimKey): boolean {
  return (
    (key.ctrl || key.meta) &&
    key.alt &&
    !key.shift &&
    key.key.toLowerCase() === "r"
  );
}
