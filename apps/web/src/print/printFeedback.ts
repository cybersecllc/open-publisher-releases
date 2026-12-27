/**
 * What the editor says after a print attempt (#589).
 *
 * Printing from the app goes through the platform dialog over the current DOM, which on Windows
 * WebView2 covers the window with its own spinner and gives no sign of what happened when it
 * closes. The two things a print-shop user needs to hear — "that finished" and "bleed, crop marks
 * and booklets are not something this route can do" — are one polite status toast each, written
 * here as pure values so the copy and the tone are asserted without a browser.
 *
 * Tones matter for accessibility: a finished print is `info`, which `ToastHost` announces through
 * `role="status"` (polite — it never interrupts typing); a failed one is `error`, announced through
 * `role="alert"`. Nothing here moves focus.
 */
import { showToast, type ToastTone } from "../state/toastStore.js";

/** The one pointer every print message ends with: the route that does have bleed and booklets. */
export const PRINT_EXPORT_HINT = "For bleed, crop marks or a booklet, use Export… → PDF instead.";

/** One toast, ready to show. */
export interface PrintAnnouncement {
  readonly message: string;
  readonly tone: ToastTone;
}

/** `showToast`-shaped, so a caller (or a test) can collect the message instead of painting it. */
export type PrintNotifier = (message: string, tone?: ToastTone) => string;

/** The toast after a print route returns: the dialog closed, the job is with the platform now. */
export function printFinishedAnnouncement(route: "native" | "browser"): PrintAnnouncement {
  // The two routes differ only in who owned the dialog; both hand the sheet to the same
  // platform pagination, so the promise is the same and only the sentence changes.
  const headline =
    route === "native"
      ? "Print dialog closed — the document went to the system printer."
      : "Print dialog closed — check the browser's print preview for the result.";
  return { message: `${headline} ${PRINT_EXPORT_HINT}`, tone: "info" };
}

/** The toast when the print request could not run at all. */
export function printFailedAnnouncement(error: unknown): PrintAnnouncement {
  const detail =
    error instanceof Error && error.name === "PrintUnavailableError"
      ? "this window has no print surface"
      : error instanceof Error
        ? error.message
        : String(error);
  return {
    message: `Printing didn’t start: ${detail}. ${PRINT_EXPORT_HINT}`,
    tone: "error",
  };
}

/** Paints one announcement; the default notifier is the app's toast store. */
export function announcePrint(
  announcement: PrintAnnouncement,
  notify: PrintNotifier = showToast,
): void {
  notify(announcement.message, announcement.tone);
}
