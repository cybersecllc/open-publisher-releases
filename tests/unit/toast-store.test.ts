/**
 * Toast store contract (issue #274).
 *
 * The toast system only has two behaviours a person can notice: at most three pills on screen with
 * the newest kept, and a countdown that freezes under the pointer instead of resetting. Both are
 * pure functions in `state/toastStore.ts`, so they are exercised here directly — no DOM, no fake
 * timers — and the React host (`components/ToastHost.tsx`) only arms `setTimeout` around them.
 */
import { beforeEach, describe, expect, it } from "vitest";

import {
  dropToast,
  durationForTone,
  isExpired,
  MAX_VISIBLE_TOASTS,
  pauseTimer,
  pushToast,
  remainingAt,
  resumeTimer,
  startTimer,
  TOAST_DURATION_MS,
  TOAST_ERROR_DURATION_MS,
  useToastStore,
  type Toast,
} from "../../apps/web/src/state/toastStore.js";

function toast(id: string, tone: Toast["tone"] = "info"): Toast {
  return { id, message: `message ${id}`, tone, durationMs: TOAST_DURATION_MS };
}

describe("toast store", () => {
  beforeEach(() => {
    useToastStore.getState().clear();
  });

  it("enqueues a toast with its tone and dismisses it by id", () => {
    const id = useToastStore.getState().show("Saved newsletter.opub", "success");

    const [added] = useToastStore.getState().toasts;
    expect(added).toMatchObject({ id, message: "Saved newsletter.opub", tone: "success" });
    expect(added?.durationMs).toBe(TOAST_DURATION_MS);

    useToastStore.getState().dismiss(id);
    expect(useToastStore.getState().toasts).toHaveLength(0);
    // Dismissing an id that is already gone is a no-op, not an error.
    useToastStore.getState().dismiss(id);
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it("keeps the newest three toasts and evicts the oldest", () => {
    for (const id of ["a", "b", "c", "d"]) {
      useToastStore.getState().show(`message ${id}`);
    }

    const ids = useToastStore.getState().toasts.map((entry) => entry.message);
    expect(ids).toEqual(["message b", "message c", "message d"]);
    expect(useToastStore.getState().toasts).toHaveLength(MAX_VISIBLE_TOASTS);
  });

  it("gives errors a longer lifetime by default", () => {
    expect(durationForTone("error")).toBe(TOAST_ERROR_DURATION_MS);
    expect(durationForTone("success")).toBe(TOAST_DURATION_MS);
    expect(TOAST_ERROR_DURATION_MS).toBeGreaterThan(TOAST_DURATION_MS);

    const id = useToastStore.getState().show("Export failed", "error");
    expect(useToastStore.getState().toasts.find((entry) => entry.id === id)?.durationMs).toBe(
      TOAST_ERROR_DURATION_MS,
    );
  });
});

describe("toast list helpers", () => {
  it("keeps the newest toast when a fourth arrives", () => {
    const start = [toast("a"), toast("b"), toast("c")];
    const next = pushToast(start, toast("d"));

    expect(next.map((entry) => entry.id)).toEqual(["b", "c", "d"]);
    // The input list is untouched: a store action never mutates what a render already holds.
    expect(start.map((entry) => entry.id)).toEqual(["a", "b", "c"]);
  });

  it("replaces a toast that reuses an id instead of showing it twice", () => {
    const next = pushToast([toast("a"), toast("b")], { ...toast("a"), message: "updated" });

    expect(next.map((entry) => entry.id)).toEqual(["b", "a"]);
    expect(next[1]?.message).toBe("updated");
  });

  it("drops only the named toast", () => {
    const next = dropToast([toast("a"), toast("b"), toast("c")], "b");
    expect(next.map((entry) => entry.id)).toEqual(["a", "c"]);
  });
});

describe("toast countdown", () => {
  it("counts down from its lifetime", () => {
    const timer = startTimer(5_000, 1_000);
    expect(remainingAt(timer, 1_000)).toBe(5_000);
    expect(remainingAt(timer, 3_500)).toBe(2_500);
    expect(isExpired(timer, 5_999)).toBe(false);
    expect(isExpired(timer, 6_000)).toBe(true);
  });

  it("freezes while paused and resumes from the same remainder", () => {
    const running = startTimer(5_000, 0);
    // 2 s of the 5 s elapsed, then the pointer arrives.
    const paused = pauseTimer(running, 2_000);
    expect(paused.runningSince).toBeNull();
    expect(remainingAt(paused, 2_000)).toBe(3_000);

    // Ten seconds of hover later, nothing has been consumed.
    expect(remainingAt(paused, 12_000)).toBe(3_000);
    expect(isExpired(paused, 12_000)).toBe(false);

    const resumed = resumeTimer(paused, 12_000);
    expect(remainingAt(resumed, 13_000)).toBe(2_000);
    expect(isExpired(resumed, 15_000)).toBe(true);
  });

  it("does not double-count a second pause (focus arriving during a hover)", () => {
    const paused = pauseTimer(startTimer(5_000, 0), 1_000);
    const pausedAgain = pauseTimer(paused, 4_000);
    expect(pausedAgain).toBe(paused);
    expect(remainingAt(pausedAgain, 9_000)).toBe(4_000);
  });

  it("ignores a resume while already running", () => {
    const running = startTimer(5_000, 0);
    expect(resumeTimer(running, 2_000)).toBe(running);
    expect(remainingAt(running, 2_000)).toBe(3_000);
  });

  it("never revives an expired timer", () => {
    const expired = pauseTimer(startTimer(1_000, 0), 2_000);
    expect(expired.remainingMs).toBe(0);
    expect(isExpired(resumeTimer(expired, 5_000), 5_000)).toBe(true);
  });
});
