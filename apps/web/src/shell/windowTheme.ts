/**
 * Native window theme sync (#465).
 *
 * The workspace theme is a *web* preference: `App.tsx` owns it, persists it to `opub.theme` and
 * applies it as `data-theme` on the shell and on `<html>`. The title bar of the desktop window is
 * painted by Windows from the window's own theme instead, so a dark editor sat under a bright
 * white caption — the shell was never told anything. This module is the one place that carries the
 * choice across: it maps the editor's two values onto the shell's spelling and asks
 * `apps/desktop/frontend/bridge.js` to apply it (`set_window_theme` in Rust, which does the
 * `WebviewWindow::set_theme` call).
 *
 * It deliberately holds no state and reads no storage: the preference stays in `App.tsx`, so the
 * two surfaces cannot disagree about which theme is current. Every call is total — a browser has
 * no bridge, an older shell may not have the command, and either one must leave the editor working
 * with a native title bar that simply follows the system.
 */

/** The shell's spelling of a workspace theme (the only two values `set_window_theme` accepts). */
export type NativeWindowTheme = "dark" | "light";

/**
 * Maps a workspace theme onto the shell's: anything that is not `"light"` is dark.
 *
 * Same rule as `App.tsx`'s stored-theme read, so a corrupt value cannot make the title bar
 * disagree with the chrome around it.
 */
export function nativeWindowTheme(theme: string): NativeWindowTheme {
  return theme === "light" ? "light" : "dark";
}

/** The slice of the desktop bridge this module touches; absent in a plain browser. */
interface DesktopThemeApi {
  setWindowTheme?: (theme: NativeWindowTheme) => unknown;
}

/** The bridge's theme call, when the page has one. A partial or throwing global degrades to none. */
function desktopThemeApi(): DesktopThemeApi | null {
  try {
    const bridge = (globalThis as { opubDesktop?: unknown }).opubDesktop;
    if (typeof bridge !== "object" || bridge === null) return null;
    const candidate = bridge as DesktopThemeApi;
    return typeof candidate.setWindowTheme === "function" ? candidate : null;
  } catch {
    return null;
  }
}

/**
 * Applies `theme` to the native window and returns the value it asked for.
 *
 * The returned mapping (not the bridge's answer) is what a caller or a test can assert on: the
 * shell applies asynchronously and a title bar that refuses the change is cosmetic, never a reason
 * to fail a theme switch the user already made on screen.
 */
export function syncWindowTheme(theme: string): NativeWindowTheme {
  const next = nativeWindowTheme(theme);
  const api = desktopThemeApi();
  if (api?.setWindowTheme) {
    try {
      void Promise.resolve(api.setWindowTheme(next)).catch(() => {
        // Title-bar colour is cosmetic; the document must keep working if the shell refuses it.
      });
    } catch {
      // Same: a synchronous throw from a narrowed bridge changes nothing on screen.
    }
  }
  return next;
}
