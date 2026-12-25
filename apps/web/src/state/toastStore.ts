import { create } from "zustand";

/**
 * Transient notifications (issue #274).
 *
 * A toast is a short, self-dismissing confirmation or error. The store is deliberately tiny: the
 * React side (`components/ToastHost.tsx`) only renders what this module holds, and every decision
 * that can be reasoned about without a browser — how many toasts may share the screen, which one a
 * new toast evicts, and how a countdown pauses and resumes — lives in a pure function here so it is
 * unit-tested in `tests/unit/toast-store.test.ts` rather than through a browser.
 *
 * Timing is `setTimeout`/`clearTimeout` (no dependency): a toast owns a {@link ToastTimer}, which
 * freezes `remainingMs` while a pointer or focus rests on it and resumes from that same value, so
 * hovering a toast never extends or shortens its life beyond the pause itself.
 */

/** How many toasts may share the screen. A fourth evicts the oldest, not the newest. */
export const MAX_VISIBLE_TOASTS = 3;

/** How long an informational/success toast stays without hover, in ms. */
export const TOAST_DURATION_MS = 3_000;

/** Errors linger longer: a reader may need the extra time to finish the sentence. */
export const TOAST_ERROR_DURATION_MS = 8_000;

/** `error` is announced assertively (`role="alert"`); the others politely (`role="status"`). */
export type ToastTone = "info" | "success" | "error";

export interface Toast {
  readonly id: string;
  readonly message: string;
  readonly tone: ToastTone;
  /** The unpaused lifetime this toast was created with, in ms. */
  readonly durationMs: number;
}

/** A countdown that can be frozen: `runningSince` is `null` exactly while paused. */
export interface ToastTimer {
  readonly durationMs: number;
  /** Milliseconds left when the timer was last looked at from a running state. */
  readonly remainingMs: number;
  /** `performance.now()`-style timestamp the current running stretch began; `null` while paused. */
  readonly runningSince: number | null;
}

/** The default lifetime for a tone. */
export function durationForTone(tone: ToastTone): number {
  return tone === "error" ? TOAST_ERROR_DURATION_MS : TOAST_DURATION_MS;
}

/** A timer that starts running at `now` with its full lifetime ahead of it. */
export function startTimer(durationMs: number, now: number): ToastTimer {
  const lifetime = Math.max(0, durationMs);
  return { durationMs: lifetime, remainingMs: lifetime, runningSince: now };
}

/** Milliseconds left at `now`, paused or running. Never negative. */
export function remainingAt(timer: ToastTimer, now: number): number {
  if (timer.runningSince === null) return Math.max(0, timer.remainingMs);
  return Math.max(0, timer.remainingMs - (now - timer.runningSince));
}

/** True once the countdown has run out at `now`. */
export function isExpired(timer: ToastTimer, now: number): boolean {
  return remainingAt(timer, now) <= 0;
}

/**
 * Freezes the countdown at `now`. Pausing a paused timer is a no-op, so a second `mouseenter`
 * (or a focus arriving during a hover) cannot double-count the elapsed stretch.
 */
export function pauseTimer(timer: ToastTimer, now: number): ToastTimer {
  if (timer.runningSince === null) return timer;
  const remainingMs = remainingAt(timer, now);
  return { durationMs: timer.durationMs, remainingMs, runningSince: null };
}

/**
 * Restarts the countdown from its frozen remainder at `now`. Resuming a running timer is a no-op,
 * and an expired timer stays expired rather than being revived.
 */
export function resumeTimer(timer: ToastTimer, now: number): ToastTimer {
  if (timer.runningSince !== null || timer.remainingMs <= 0) return timer;
  return { durationMs: timer.durationMs, remainingMs: timer.remainingMs, runningSince: now };
}

/**
 * Appends `toast`, evicting the oldest entries beyond {@link MAX_VISIBLE_TOASTS}. The newest toast
 * is always the one kept: a person who just acted should see the result of that action, so an older
 * toast is what leaves the screen.
 */
export function pushToast(toasts: readonly Toast[], toast: Toast): Toast[] {
  const next = [...toasts.filter((candidate) => candidate.id !== toast.id), toast];
  return next.slice(-MAX_VISIBLE_TOASTS);
}

/** Removes one toast by id; an unknown id leaves the list untouched. */
export function dropToast(toasts: readonly Toast[], id: string): Toast[] {
  return toasts.filter((toast) => toast.id !== id);
}

interface ToastStoreState {
  toasts: Toast[];
  /** Adds a toast and returns its id (the host uses it to dismiss one early). */
  show: (message: string, tone?: ToastTone, durationMs?: number) => string;
  dismiss: (id: string) => void;
  clear: () => void;
}

/** Monotonic per-session id source; a reload starts a fresh set of ids. */
let sequence = 0;

export const useToastStore = create<ToastStoreState>()((set) => ({
  toasts: [],

  show: (message, tone = "info", durationMs = durationForTone(tone)) => {
    sequence += 1;
    const toast: Toast = { id: `toast-${sequence}`, message, tone, durationMs };
    set((state) => ({ toasts: pushToast(state.toasts, toast) }));
    return toast.id;
  },

  dismiss: (id) => set((state) => ({ toasts: dropToast(state.toasts, id) })),

  clear: () => set({ toasts: [] }),
}));

/**
 * Shows a toast from anywhere — a component, a store action, an I/O helper — without subscribing
 * to the store. The `showToast` call is the whole API most callers need.
 */
export function showToast(message: string, tone: ToastTone = "info"): string {
  return useToastStore.getState().show(message, tone);
}
