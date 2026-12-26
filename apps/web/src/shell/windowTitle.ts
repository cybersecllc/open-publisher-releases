/**
 * Window title sync (#185).
 *
 * The window a person sees — the browser tab or the Tauri shell — names the open document, not the
 * application. The web layer owns the document, so this is the one place that decides the string
 * and mirrors it to both surfaces:
 *
 *   - `document.title` is the browser fallback (and what the page announces to assistive tech).
 *   - The desktop shell's native title is separate from the web document, so it is updated through
 *     Tauri's global window API when the shell provides it. A browser has no such API, and a
 *     missing or throwing bridge must not break the editor.
 */

/** Product name used when no document is open (or its title is blank). */
export const APP_TITLE = "Open Publisher";

/** Suffix appended to the document name while the session has unsaved changes (#203). */
export const UNSAVED_TITLE_MARK = " *";

export interface WindowTitleOptions {
  /** True while the document has edits no `.opub` file holds (`docs/SPEC.md` §3.7, #203). */
  readonly dirty?: boolean;
}

/**
 * `"<document title>[ *] — Open Publisher"`, or just the product name for a blank title.
 *
 * The document is the subject and the product is the suffix, so a task switcher can tell several
 * documents of the same app apart. Whitespace-only titles fall back to the product name. The
 * unsaved marker is part of the *name*, before the em dash, so a task switcher and the browser tab
 * both read "Q3 newsletter * — Open Publisher" rather than trailing the asterisk after the product.
 */
export function documentWindowTitle(title: string, options: WindowTitleOptions = {}): string {
  const trimmed = title.trim();
  const mark = options.dirty === true ? UNSAVED_TITLE_MARK : "";
  return trimmed.length > 0 ? `${trimmed}${mark} — ${APP_TITLE}` : `${APP_TITLE}${mark}`;
}

/** The slice of Tauri's global API this module touches; absent in a plain browser. */
interface TauriWindowApi {
  setTitle?: (title: string) => unknown;
}

interface TauriGlobal {
  window?: {
    getCurrentWindow?: () => TauriWindowApi;
  };
}

function desktopWindow(): TauriWindowApi | null {
  const shell = (globalThis as { __TAURI__?: TauriGlobal }).__TAURI__;
  try {
    const window = shell?.window?.getCurrentWindow?.();
    return window && typeof window.setTitle === "function" ? window : null;
  } catch {
    // A shell that exposes no window API is a browser; nothing to sync.
    return null;
  }
}

/**
 * Applies the document title to the browser tab and, when running in the desktop shell, the native
 * window. Returns the title it set so a caller (or a test) can see the decision.
 */
export function syncWindowTitle(title: string, options: WindowTitleOptions = {}): string {
  const next = documentWindowTitle(title, options);

  if (typeof document !== "undefined" && document.title !== next) {
    document.title = next;
  }

  const window = desktopWindow();
  if (window?.setTitle) {
    try {
      // `setTitle` answers with a promise that rejects when the capability grant is missing
      // (#459): Tauri v2 refuses `core:window:set-title` before it reaches the OS. The sync throw
      // below only covers a shell that is not a window API at all, so the rejection is handled
      // here — `void` marks the promise as deliberately detached and the title stays cosmetic,
      // exactly like a browser with no shell.
      void Promise.resolve(window.setTitle(next)).catch(() => undefined);
    } catch {
      // Title sync is cosmetic; the document must keep working if the shell refuses it.
    }
  }

  return next;
}
