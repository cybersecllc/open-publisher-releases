import { useCallback, useEffect, useRef } from "react";

import {
  pauseTimer,
  remainingAt,
  resumeTimer,
  startTimer,
  useToastStore,
  type Toast,
  type ToastTimer,
} from "../state/toastStore";

/**
 * The one place toasts are painted (issue #274).
 *
 * Rendered once by the app shell, above every panel, at the bottom centre where it does not cover
 * the canvas or the inspector. Each toast is a pill that announces itself through its own ARIA live
 * region (`role="status"` for confirmations, `role="alert"` for errors) — nothing moves focus, so a
 * save or an export never interrupts what the user was typing.
 *
 * Lifetimes are per-toast `setTimeout` handles. Hovering (or tabbing into) a toast clears its
 * handle and freezes the countdown through the store's pure `pauseTimer`; leaving it resumes from
 * that same remainder, so the pause neither shortens the toast nor extends it past the hover.
 */
export function ToastHost() {
  const toasts = useToastStore((state) => state.toasts);
  const dismiss = useToastStore((state) => state.dismiss);

  if (toasts.length === 0) return null;

  return (
    <div
      data-testid="toast-host"
      className="pointer-events-none fixed bottom-9 left-1/2 z-[60] flex w-full max-w-md -translate-x-1/2 flex-col items-center gap-2 px-4"
    >
      {toasts.map((toast) => (
        <ToastPill key={toast.id} toast={toast} onDismiss={dismiss} />
      ))}
    </div>
  );
}

/** Tone-specific accent: the rail colour and the icon-free label weight carry the meaning. */
const TONE_ACCENTS: Record<Toast["tone"], string> = {
  info: "border-neutral-600 text-neutral-100",
  success: "border-emerald-500/70 text-emerald-300",
  error: "border-red-500/70 text-red-300",
};

function ToastPill({
  toast,
  onDismiss,
}: {
  readonly toast: Toast;
  readonly onDismiss: (id: string) => void;
}) {
  // The countdown state and its pending handle outlive renders; a re-render (another toast
  // arriving) must not restart this toast's clock.
  const timerRef = useRef<ToastTimer>(startTimer(toast.durationMs, Date.now()));
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimeoutHandle = useCallback(() => {
    if (timeoutRef.current !== null) {
      clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }
  }, []);

  const arm = useCallback(
    (delayMs: number) => {
      clearTimeoutHandle();
      timeoutRef.current = setTimeout(() => {
        timeoutRef.current = null;
        onDismiss(toast.id);
      }, delayMs);
    },
    [clearTimeoutHandle, onDismiss, toast.id],
  );

  useEffect(() => {
    // Mount: the timer was seeded during render; arm the handle for whatever is left of it.
    arm(remainingAt(timerRef.current, Date.now()));
    return clearTimeoutHandle;
  }, [arm, clearTimeoutHandle]);

  const pause = useCallback(() => {
    clearTimeoutHandle();
    timerRef.current = pauseTimer(timerRef.current, Date.now());
  }, [clearTimeoutHandle]);

  const resume = useCallback(() => {
    timerRef.current = resumeTimer(timerRef.current, Date.now());
    arm(remainingAt(timerRef.current, Date.now()));
  }, [arm]);

  const dismissNow = () => {
    clearTimeoutHandle();
    onDismiss(toast.id);
  };

  return (
    <div
      data-testid="toast"
      data-toast-tone={toast.tone}
      role={toast.tone === "error" ? "alert" : "status"}
      onMouseEnter={pause}
      onMouseLeave={resume}
      onFocusCapture={pause}
      onBlurCapture={resume}
      className={`pointer-events-auto flex w-full items-start gap-3 rounded-lg border bg-neutral-800 px-4 py-2 text-xs shadow-2xl ${TONE_ACCENTS[toast.tone]}`}
    >
      <span data-testid="toast-message" className="min-w-0 flex-1 break-words">
        {toast.message}
      </span>
      <button
        type="button"
        data-testid="toast-dismiss"
        aria-label="Dismiss notification"
        onClick={dismissNow}
        className="shrink-0 rounded px-1 leading-4 text-neutral-400 hover:text-neutral-100"
      >
        ✕
      </button>
    </div>
  );
}
