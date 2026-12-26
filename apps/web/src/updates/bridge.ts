/**
 * The web layer's view of the shell's update controls.
 *
 * `apps/desktop/frontend/bridge.js` exposes `window.opubDesktop.updates` inside the Tauri
 * window; a plain browser has no such object, and a browser preview that loaded the bridge still
 * has it. Unlike the byte commands in `io/desktop.ts`, this needs no `isDesktop === true`: the
 * bridge itself refuses `check()` when there is no IPC, and a page that wants to ask "is there a
 * newer release?" only needs the update half to be present.
 *
 * Structural and unvalidated like `io/desktop.ts`: every method is checked before use, so a
 * partial or hostile global degrades to "no update API" instead of throwing during the startup
 * effect.
 */

/** The four calls the notice uses. All are optional to the page: `dismiss` exists in the bridge. */
export interface DesktopUpdates {
  /** True unless the user opted out (`localStorage` `opub.autoUpdate.enabled`). */
  isEnabled: () => boolean;
  /** Persists the opt-out; returns what it stored. */
  setEnabled: (enabled: boolean) => boolean;
  /** Read-only check. Resolves to `{ version, current_version, notes }` or `null`. */
  check: () => Promise<unknown>;
  /** Remembers a dismissed version so a re-check stays quiet about it. */
  dismiss?: (version: string) => unknown;
  /** Downloads and installs the offered update (#458); resolves to the version, or `null`. */
  install?: () => Promise<unknown>;
}

type Candidate = Partial<Record<keyof DesktopUpdates, unknown>>;

/**
 * Returns the update API when the page has one, `null` otherwise.
 *
 * All three required functions must be callable: a half-injected stub is treated as absent so
 * the app never gets as far as calling `undefined()` from a background effect.
 */
export function desktopUpdates(): DesktopUpdates | null {
  const bridge = (globalThis as { opubDesktop?: unknown }).opubDesktop;
  if (typeof bridge !== "object" || bridge === null) return null;
  const candidate = (bridge as { updates?: unknown }).updates;
  if (typeof candidate !== "object" || candidate === null) return null;
  const updates = candidate as Candidate;
  if (
    typeof updates.isEnabled !== "function" ||
    typeof updates.setEnabled !== "function" ||
    typeof updates.check !== "function"
  ) {
    return null;
  }
  return updates as unknown as DesktopUpdates;
}
