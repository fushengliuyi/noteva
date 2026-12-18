export type ToastType = "info" | "success" | "warning" | "error";

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface ToastOptions {
  message: string;
  type?: ToastType;
  detail?: string;
  action?: ToastAction;
  /** Auto-dismiss delay in ms; hover pauses the countdown. */
  duration?: number;
}

export interface ToastRecord {
  id: number;
  type: ToastType;
  message: string;
  detail?: string;
  action?: ToastAction;
  duration: number;
}

/** At most this many toasts are visible; older ones roll off the top. */
export const TOAST_LIMIT = 3;

let toasts: ToastRecord[] = [];
let nextId = 1;
const listeners = new Set<() => void>();
const timers = new Map<number, number>();
const startedAt = new Map<number, number>();
const remaining = new Map<number, number>();

function emit() {
  for (const listener of listeners) listener();
}

export function subscribeToasts(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getToastsSnapshot(): ToastRecord[] {
  return toasts;
}

function clearTimer(id: number) {
  const timer = timers.get(id);
  if (timer !== undefined) {
    window.clearTimeout(timer);
    timers.delete(id);
  }
}

function schedule(id: number) {
  const ms = remaining.get(id) ?? 0;
  startedAt.set(id, Date.now());
  timers.set(
    id,
    window.setTimeout(() => dismissToast(id), ms),
  );
}

export function dismissToast(id: number) {
  const before = toasts.length;
  toasts = toasts.filter((toast) => toast.id !== id);
  clearTimer(id);
  startedAt.delete(id);
  remaining.delete(id);
  if (toasts.length !== before) emit();
}

export function pushToast(options: ToastOptions): number {
  const id = nextId;
  nextId += 1;
  const type = options.type ?? "info";
  const duration =
    options.duration ??
    (options.action ? 7000 : type === "error" ? 5000 : 2800);
  const record: ToastRecord = {
    id,
    type,
    message: options.message,
    detail: options.detail,
    action: options.action,
    duration,
  };
  let next = [...toasts, record];
  while (next.length > TOAST_LIMIT) {
    const dropped = next[0];
    clearTimer(dropped.id);
    startedAt.delete(dropped.id);
    remaining.delete(dropped.id);
    next = next.slice(1);
  }
  toasts = next;
  remaining.set(id, duration);
  schedule(id);
  emit();
  return id;
}

/** Freeze a toast's countdown while the pointer rests on it. */
export function pauseToast(id: number) {
  const timer = timers.get(id);
  if (timer === undefined) return;
  window.clearTimeout(timer);
  timers.delete(id);
  const spent = Date.now() - (startedAt.get(id) ?? Date.now());
  remaining.set(id, Math.max(600, (remaining.get(id) ?? 0) - spent));
}

export function resumeToast(id: number) {
  if (!toasts.some((toast) => toast.id === id) || timers.has(id)) return;
  schedule(id);
}

export function clearToasts() {
  for (const timer of timers.values()) window.clearTimeout(timer);
  timers.clear();
  startedAt.clear();
  remaining.clear();
  if (toasts.length > 0) {
    toasts = [];
    emit();
  }
}

export function inferToastType(message: string): ToastType {
  if (/失败|无法|错误|未找到|请先/.test(message)) return "warning";
  if (/已(?:保存|复制|移动|重命名|切换|恢复|移入|导出|置顶|归档)/.test(message)) {
    return "success";
  }
  return "info";
}
